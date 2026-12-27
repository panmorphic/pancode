// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFileSync } from "node:fs";
import { startedUnderPancodeAgent } from "../core/agent-environment.js";
import { editTextExternally, resolveExternalEditor } from "../core/external-editor.js";
import { canOpenBrowser, openBrowser } from "../core/open-browser.js";
import { pancodeStateDir } from "../core/xdg.js";
import {
	attachBundle,
	type BundleRequest,
	bundleRequest,
	consentSentences,
	formatBundleSummary,
	printReportBundle,
	type ReportBundleIo,
	runReportSelftest,
} from "../domains/report/bundle-flow.js";
import {
	applyReportEdit,
	type BuiltBundle,
	checkLastAttempt,
	composeReportDraft,
	type DuplicateChoice,
	detectTransport,
	forgetReport,
	type IdentitySettings,
	type LocalIdentity,
	localIdentity,
	observeSession,
	outboxEntry,
	planHeadline,
	planReport,
	REPORT_ID,
	REPORT_SHARING_OFF,
	REPORT_THANKS,
	type ReportCommandRunner,
	type ReportDraft,
	type ReportKind,
	type ReportPlan,
	type ReportPlanTransport,
	type ReportTransport,
	readReportDraft,
	refreshReportStatus,
	relatedLine,
	rememberIdentity,
	reportBundlePath,
	reportDraftsDirectory,
	reportEditTemplate,
	reportMarkdownPath,
	reportRows,
	resultLine,
	routeFor,
	runReportSend,
	saveBuiltBundle,
	saveReportDraft,
	sentLine,
	sweepReportBundles,
	updateOutbox,
	upgradeHint,
} from "../domains/report/index.js";
import { type CommandFlags, readCommand } from "./lib/flags.js";
import { leafSpec } from "./lib/help.js";
import { jsonDocument } from "./lib/json-out.js";
import { canSelect, promptSelect, releaseRawMode } from "./select.js";
import { leaves as reportLeaves, spec as reportSpec } from "./specs/report.js";

const REPORT_HELP = `pancode ${reportSpec.usage}
pancode ${leafSpec(reportLeaves, "report status").usage}
pancode ${leafSpec(reportLeaves, "report show").usage}
pancode ${leafSpec(reportLeaves, "report send").usage}
pancode ${leafSpec(reportLeaves, "report forget").usage}
pancode ${leafSpec(reportLeaves, "report sweep").usage}
pancode ${leafSpec(reportLeaves, "report selftest").usage}
pancode ${leafSpec(reportLeaves, "report security").usage}

report files a bug, a feature request or a question with PanCode's
maintainers at github.com/panmorphic/pancode. It always prints the exact title
and body first, with what PanCode masked, and the numbered list of what
sending will do. Nothing is sent until you choose send in a terminal or
pass --yes.
--body-file (- reads stdin) supplies "What happened"; in a terminal without it,
$EDITOR opens a template. --last uses the newest session in this directory and
--session a named one, to add what PanCode observed. --dry-run stops after
the preview and makes no network call. When the search finds an open report of
the same problem, or a fixed one this would be a regression of, a terminal asks;
with --yes, --on-duplicate decides (default stop: an unattended script never
comments on someone's issue or files a regression). --reply-check lets an
attended session check the filed issue once a day for a maintainer's reply (off
unless asked).
status prints what this machine stored about each report and asks GitHub nothing;
status --refresh asks GitHub, through your gh, where each open report stands.
send accepts one draft id, multiple draft ids, or --all to preview and send all
pending drafts in chronological order after a single confirmation.
status and show never touch GitHub or delete anything.
Security problems go to a private advisory: pancode report security.
--bundle mechanics builds a diagnostic bundle of the session's telemetry and needs
--consent: debug lets the maintainers read it to fix this report; dataset also lets
its mechanics go into public datasets. The consent text prints with the bundle, and
the bundle is kept only once you send or save the report.
--transcript adds the last N turns (3, at most 10) scrubbed and without thinking;
tool arguments and output stay out unless --with-tool-output. The bundle stays on
this machine: show <id> --bundle prints every byte of it and forget deletes it,
also after the report was sent.
Report sharing is turned off in this build: --share prints so and exits 2, and no
bundle is uploaded. sweep deletes every expired bundle now and names them (--json:
one object).
selftest builds that bundle for the newest session here, writes nothing, and
says whether any of this machine's identifiers survived into it.
Exit codes: 0 sent, opened, written or previewed; 1 on a send failure or a refused
bundle; 2 on a usage error or a call outside a terminal without --yes; 3 when a
likely duplicate or a newer release stopped it and the draft was saved.
`;

/** Everything that reaches outside the process, injectable so a test never runs `gh` or opens a browser. */
interface ReportCliDeps {
	run?: ReportCommandRunner;
	findGh?: () => string | null;
	browserAvailable?: (env: NodeJS.ProcessEnv) => boolean;
	open?: (url: string) => boolean;
	env?: NodeJS.ProcessEnv;
	interactive?: boolean;
	stdout?: (text: string) => void;
	stderr?: (text: string) => void;
	cwd?: string;
	stateDir?: string;
	identitySettings?: IdentitySettings;
	changelog?: string | null;
	now?: () => Date;
}

type ComposeFlags = CommandFlags<typeof reportSpec>;
/** How a draft goes out, for a new report and a saved one. */
type SendFlags = Pick<ComposeFlags, "yes" | "dry-run" | "json" | "on-duplicate" | "reply-check">;

/** A report id every verb that takes one accepts, or what is wrong with it. */
function reportIdFault(ids: ReadonlyArray<string>): string | null {
	const odd = ids.find((id) => !REPORT_ID.test(id));
	return odd === undefined ? null : `not a report id: ${odd} (they look like rpt_ and 26 letters and digits)`;
}

/** The diagnostic bundle the flags ask for, null for none, or what is wrong with them. */
function requestedBundle(
	bundle: string | undefined,
	flags: Pick<ComposeFlags, "consent" | "transcript" | "with-tool-output" | "anonymize-models">,
	requireConsent: boolean,
): BundleRequest | null | string {
	return bundleRequest({
		bundle,
		consent: flags.consent,
		transcript: flags.transcript === true ? "" : flags.transcript,
		withToolOutput: flags["with-tool-output"] === true,
		anonymizeModels: flags["anonymize-models"] === true,
		requireConsent,
	});
}

interface Io {
	out: (text: string) => void;
	err: (text: string) => void;
	interactive: boolean;
	env: NodeJS.ProcessEnv;
	stateDir: string;
	cwd: string;
	deps: ReportCliDeps;
}

/** An Enter typed while gh was being asked must not send: the prompt ignores keys for this long after it appears. */
const REPORT_PROMPT_SETTLE_MS = 400;

function fail(io: Io, message: string): void {
	io.err(`error: ${message}\n`);
}

const RULE = (label: string) => `----- ${label} -----\n`;

/** The plain preview: destination, title, the body byte for byte between two rules, masks, actions and gates. */
function formatReportPreview(plan: ReportPlan, bundled: boolean): string {
	const lines = [
		`${planHeadline(plan)}; nothing sent yet`,
		"",
		RULE("title"),
		`${plan.rendered.title}\n`,
		RULE("body, exactly as it will be sent"),
	];
	const after = [
		RULE("end of body"),
		plan.maskSummary,
		bundled
			? "The diagnostic bundle stays on this machine; sending does not upload it."
			: "No diagnostic bundle is attached.",
		...(plan.credit ? ["Credit: the report block asks for credit in the release notes (credit: yes)."] : []),
		"",
		"Sending will, in this order:",
		...plan.actions.map((action, index) => `  ${index + 1}. ${action}`),
		...(plan.rateWarning !== null ? ["", plan.rateWarning] : []),
		...(plan.gates.length > 0 ? ["", "Cannot send yet:", ...plan.gates.map((gate) => `  - ${gate}`)] : []),
	];
	return `${lines.join("\n")}${plan.rendered.body}${after.join("\n")}\n`;
}

/** The transport a dry run names without asking GitHub anything: a `gh` on PATH, else a browser, else a file. */
function offlineTransport(io: Io, findGh: () => string | null): ReportPlanTransport {
	if (findGh() !== null) return { kind: "gh", login: null };
	return (io.deps.browserAvailable ?? canOpenBrowser)(io.env) ? { kind: "browser" } : { kind: "file" };
}

async function loadFindGh(deps: ReportCliDeps): Promise<() => string | null> {
	if (deps.findGh !== undefined) return deps.findGh;
	const { resolveProgramBinary } = await import("../lib/programs/index.js");
	return () => resolveProgramBinary("gh").binaryPath;
}

async function identitySettingsFor(io: Io): Promise<IdentitySettings> {
	if (io.deps.identitySettings !== undefined) return io.deps.identitySettings;
	try {
		const { readSettings } = await import("../core/config.js");
		return { connections: readSettings().connections };
	} catch {
		// Unreadable settings mask no connection names; every other identity value still applies.
		return {};
	}
}

async function runtimeConnectionsFor(io: Io): Promise<IdentitySettings["connections"]> {
	if (io.deps.identitySettings !== undefined) return io.deps.identitySettings.connections;
	try {
		const { effectiveSettings } = await import("../core/settings-layers.js");
		return effectiveSettings(undefined, io.cwd).connections;
	} catch {
		// Fall back to user settings when layered project settings cannot be read.
		return (await identitySettingsFor(io)).connections;
	}
}

async function identityFor(io: Io): Promise<LocalIdentity> {
	const settings = await identitySettingsFor(io);
	return localIdentity(io.cwd, settings, {
		...(io.deps.run !== undefined ? { run: io.deps.run } : {}),
		env: io.env,
	});
}

function readBody(path: string): string {
	if (path === "-") return readFileSync(0, "utf8");
	return readFileSync(path, "utf8");
}

/** A `--session` selector (an exact id, a unique id prefix or a session name) resolved to one session id. */
async function resolveSession(io: Io, target: string): Promise<{ id: string } | { miss: string }> {
	const { resolveSessionSelector } = await import("./telemetry-target.js");
	return resolveSessionSelector(io.stateDir, target, io.cwd);
}

async function sessionFor(
	args: Pick<ComposeFlags, "last" | "session">,
	io: Io,
): Promise<
	| { id: string; observations: ReturnType<typeof observeSession>; facts: { model?: string; runtime?: string } }
	| null
	| string
> {
	if (!args.last && args.session === undefined) return null;
	const { listSessionsForCwd } = await import("../domains/session/history.js");
	const metas = listSessionsForCwd(io.cwd);
	let id: string | undefined;
	if (args.last) id = metas[0]?.id;
	else if (args.session !== undefined) {
		const resolved = await resolveSession(io, args.session);
		if ("miss" in resolved) return resolved.miss;
		id = resolved.id;
	}
	if (id === undefined) return "no session in this directory; start one or pass --session <id>";
	const meta = metas.find((candidate) => candidate.id === id);
	const observations = observeSession(io.stateDir, id);
	if (observations.length === 0 && meta === undefined) return `no session ${id} in this directory`;
	const runtime = meta?.connection
		? (await runtimeConnectionsFor(io))?.find((c) => c.id === meta.connection)?.runtime
		: undefined;
	return {
		id,
		observations,
		facts: {
			...(meta?.model ? { model: meta.model } : {}),
			...(runtime ? { runtime } : {}),
		},
	};
}

function editDraft(draft: ReportDraft, io: Io): ReportDraft | string {
	// The editor reads this terminal in its own mode, not the raw mode a Windows prompt held (#53).
	releaseRawMode();
	const edited = editTextExternally(
		reportEditTemplate(draft),
		resolveExternalEditor(io.env),
		".md",
		reportDraftsDirectory(io.stateDir),
	);
	if (!edited.ok || edited.text === undefined) return edited.error ?? "the editor did not return the text";
	return applyReportEdit(draft, edited.text);
}

function saveDraft(io: Io, draft: ReportDraft, title: string): void {
	saveReportDraft(io.stateDir, draft);
	// A `sending` entry stays so: its last create may have filed, and the next send checks for it first.
	const state = outboxEntry(io.stateDir, draft.id)?.state === "sending" ? "sending" : "draft";
	updateOutbox(io.stateDir, draft.id, { kind: draft.kind, title, state });
}

async function confirmAndSend(
	initial: ReportDraft,
	io: Io,
	/** `bundle` is one built for this report and not yet kept. */
	options: SendFlags & { bundle?: BuiltBundle | null },
): Promise<number> {
	// R-12 promises the agent drafts but never sends: a bash call has no terminal, and --yes skips the review the
	// footer claims, so an agent's draft goes only through the interactive review. Refused before gh is asked anything.
	// A command a PanCode session's bash ran is the agent's at yolo too, where no autonomy ceiling marks it.
	const fromSession = startedUnderPancodeAgent(io.env);
	if (
		!options["dry-run"] &&
		(initial.origin === "agent" || fromSession) &&
		(options.yes || !io.interactive || options.json)
	) {
		// Kept as the agent's, so the operator's own send of it opens the review.
		if (fromSession && readReportDraft(io.stateDir, initial.id) === null)
			saveDraft(io, { ...initial, origin: "agent" }, initial.title);
		io.err(
			`nothing sent: an agent's draft is reviewed in a terminal: run \`pancode report send ${initial.id}\` yourself\n`,
		);
		return 2;
	}
	// Set only in a command a PanCode session's bash started below yolo; --yes there would send text nobody reviewed.
	const ceiling = io.env.PANCODE_AUTONOMY_CEILING;
	if (!options["dry-run"] && options.yes && ceiling !== undefined && ceiling !== "") {
		io.err("nothing sent: --yes is refused in a command a PanCode session started; send it from your own terminal\n");
		return 2;
	}
	const pending = options.bundle ?? null;
	const keepBundle = () => {
		if (pending !== null) saveBuiltBundle(io.stateDir, draft, pending, io.deps.now?.() ?? new Date());
	};
	const identity = await identityFor(io);
	let transport: ReportTransport | null = null;
	const findGh = await loadFindGh(io.deps);
	// gh is asked nothing until the reporter consents: --yes is that consent up front, the prompt's send is it later.
	const detect = async (): Promise<ReportTransport> =>
		detectTransport(io.env, {
			findGh,
			...(io.deps.run !== undefined ? { run: io.deps.run } : {}),
			...(io.deps.browserAvailable !== undefined ? { browserAvailable: io.deps.browserAvailable } : {}),
		});
	/** For a report left `sending`, settles its last attempt; a number is the exit code to return now. */
	const settleLastAttempt = async (found: ReportTransport): Promise<number | null> => {
		if (found.kind !== "gh" || outboxEntry(io.stateDir, initial.id)?.state !== "sending") return null;
		const last = await checkLastAttempt(initial.id, found, {
			stateDir: io.stateDir,
			env: io.env,
			...(io.deps.run !== undefined ? { run: io.deps.run } : {}),
			...(io.deps.now !== undefined ? { now: io.deps.now } : {}),
		});
		if (last.status === "unknown") {
			fail(io, `nothing sent: ${last.reason}`);
			return 1;
		}
		if (last.status === "filed") {
			if (options.json)
				io.out(
					`${JSON.stringify({ result: { status: "sent", url: last.url, number: last.number, adopted: true } }, null, 2)}\n`,
				);
			else io.out(`${initial.id} was filed by its last attempt: ${last.url}\n`);
			return 0;
		}
		if (!options.json) io.out(`GitHub has nothing from the last attempt to send ${initial.id}; it is a draft again.\n`);
		return null;
	};
	let planTransport: ReportPlanTransport;
	if (!options["dry-run"] && options.yes) {
		transport = await detect();
		const settled = await settleLastAttempt(transport);
		if (settled !== null) return settled;
		planTransport = transport;
	} else planTransport = offlineTransport(io, findGh);
	const interactive = io.interactive && !options.json;
	let draft = rememberIdentity(initial, identity);
	// Only the prompt below is a review; --yes sends what the preview printed without one.
	const reviewed = !options.yes;
	let plan = planReport(draft, { identity, transport: planTransport, stateDir: io.stateDir, reviewed });
	const emit = (result?: unknown) =>
		io.out(
			`${JSON.stringify(
				{
					draft,
					rendered: plan.rendered,
					transport: planTransport,
					plan,
					...(pending !== null ? { bundle: bundleJson(pending) } : {}),
					...(result !== undefined ? { result } : {}),
				},
				null,
				2,
			)}\n`,
		);
	const bundled = pending !== null || Boolean(outboxEntry(io.stateDir, draft.id)?.bundle);
	if (!options.json) io.out(formatReportPreview(plan, bundled));
	if (options["dry-run"]) {
		if (options.json) emit();
		else io.out("dry run: nothing sent\n");
		return 0;
	}
	if (!options.yes && !interactive) {
		if (options.json) emit();
		io.err("nothing sent: add --yes to send this report\n");
		return 2;
	}
	if (plan.gates.length > 0 && (options.yes || !interactive)) {
		if (options.json) emit();
		io.err('nothing sent: fix what the preview lists under "Cannot send yet"\n');
		return 2;
	}
	if (!options.yes) {
		for (;;) {
			const sendable = plan.gates.length === 0;
			const choice = await promptSelect<"send" | "edit" | "save" | "cancel">({
				heading: sendable ? "Send this report?" : "This report cannot be sent yet",
				choices: [
					...(sendable ? [{ value: "send" as const, label: "send", hint: plan.actions.join("; ") }] : []),
					{ value: "edit", label: "edit", hint: "open the text in $EDITOR" },
					{ value: "save", label: "save as draft", hint: "keep it; pancode report send <id> later" },
					{ value: "cancel", label: "cancel", hint: "keep the draft, send nothing" },
				],
				backLabel: "cancel",
				clearOnExit: true,
				settleMs: REPORT_PROMPT_SETTLE_MS,
			});
			const picked = choice.kind === "selected" ? choice.value : "cancel";
			if (picked === "send") {
				// Consent given: only now is gh asked who is signed in, and about a last attempt left sending.
				const planned = planTransport.kind;
				transport = await detect();
				const settled = await settleLastAttempt(transport);
				if (settled !== null) return settled;
				planTransport = transport;
				plan = planReport(draft, { identity, transport, stateDir: io.stateDir, reviewed });
				if (transport.kind === planned && plan.gates.length === 0) break;
				// gh is not signed in, so the report would go another way than the preview said: review it again.
				io.out(formatReportPreview(plan, bundled));
				continue;
			}
			if (picked === "edit") {
				const edited = editDraft(draft, io);
				if (typeof edited === "string") io.err(`${edited}\n`);
				else {
					const before = plan.masks.reduce((sum, mask) => sum + mask.count, 0);
					draft = edited;
					plan = planReport(draft, { identity, transport: planTransport, stateDir: io.stateDir, reviewed });
					io.out(formatReportPreview(plan, bundled));
					const added = plan.masks.reduce((sum, mask) => sum + mask.count, 0) - before;
					if (added > 0) io.out(`PanCode masked ${added} more value${added === 1 ? "" : "s"} in your edit.\n`);
				}
				continue;
			}
			keepBundle();
			saveDraft(io, draft, plan.rendered.title);
			io.out(`nothing sent; saved as draft ${draft.id}. pancode report send ${draft.id} sends it later.\n`);
			return 0;
		}
	}
	if (transport === null) return 2;
	keepBundle();
	if (plan.rateWarning !== null && !options.json) io.err(`${plan.rateWarning}\n`);
	const outcome = await runReportSend(draft, plan.rendered, {
		stateDir: io.stateDir,
		identity,
		transport,
		...(io.deps.run !== undefined ? { run: io.deps.run } : {}),
		env: io.env,
		...(io.deps.open !== undefined ? { open: io.deps.open } : {}),
		...(io.deps.now !== undefined ? { now: io.deps.now } : {}),
		replyCheck: options["reply-check"] === true,
		reviewed,
		related: {
			...(io.deps.changelog !== undefined ? { changelog: io.deps.changelog } : {}),
			...(io.deps.now !== undefined ? { now: io.deps.now } : {}),
		},
		chooseDuplicate: async (verdict, choices) => {
			if (!options.json) {
				io.out(`\nThis may already be reported:\n  ${"issue" in verdict ? relatedLine(verdict.issue) : ""}\n`);
				if (verdict.kind === "upgrade")
					io.out(`  You are on ${verdict.installed}; the latest is ${verdict.latest}. pancode upgrade first may fix it.\n`);
			}
			const allowed = choices.map((choice) => choice.value);
			if (options.yes && options["on-duplicate"] !== undefined)
				return allowed.includes(options["on-duplicate"]) ? options["on-duplicate"] : "stop";
			if (!interactive) return "stop";
			const picked = await promptSelect<DuplicateChoice>({
				heading: "What should PanCode do?",
				choices: choices.map((choice) => ({ value: choice.value, label: choice.label })),
				backLabel: "cancel",
				clearOnExit: true,
				settleMs: REPORT_PROMPT_SETTLE_MS,
			});
			return picked.kind === "selected" ? picked.value : "stop";
		},
	});
	if (outcome.kind === "stopped") {
		if (options.json) emit({ status: "stopped", verdict: outcome.verdict });
		else
			io.out(
				`nothing sent; saved as draft ${outcome.draft.id}. Pass --on-duplicate comment or new with --yes, or run pancode report send ${outcome.draft.id} in a terminal.\n`,
			);
		return 3;
	}
	// Only new links are news.
	const relinked = outcome.draft.links.join() !== draft.links.join();
	draft = outcome.draft;
	if (relinked && !options.json)
		io.out(`The report now links #${outcome.draft.links.join(", #")}; its title is: ${outcome.rendered.title}\n`);
	if (options.json) {
		plan = { ...plan, rendered: outcome.rendered };
		emit(outcome.result);
	} else {
		io.out(`${sentLine(outcome)}\n`);
		if (outcome.result.status !== "failed")
			io.out(`${REPORT_THANKS}\npancode report status shows it; nothing more is sent without you.\n`);
	}
	if (outcome.result.status === "failed") {
		if (!options.json) fail(io, outcome.result.reason);
		return 1;
	}
	return 0;
}

async function compose(kind: ReportKind, args: ComposeFlags, request: BundleRequest | null, io: Io): Promise<number> {
	const session = await sessionFor(args, io);
	if (typeof session === "string") {
		fail(io, session);
		return 1;
	}
	let happened = "";
	let openEditor = false;
	if (args["body-file"] !== undefined) {
		try {
			happened = readBody(args["body-file"]);
		} catch (error) {
			fail(io, `cannot read ${args["body-file"]}: ${error instanceof Error ? error.message : String(error)}`);
			return 2;
		}
	} else openEditor = io.interactive && !args.json && !args["dry-run"];
	let draft = composeReportDraft({
		kind,
		surface: "headless",
		...(args.title !== undefined ? { title: args.title } : {}),
		happened,
		session,
	});
	if (args.credit) draft = { ...draft, credit: true };
	if (openEditor) {
		const edited = editDraft(draft, io);
		if (typeof edited === "string") {
			fail(io, `${edited}; pass --body-file <file> instead`);
			return 2;
		}
		draft = edited;
	}
	let bundle: BuiltBundle | null = null;
	if (request !== null) {
		// Built in memory: it is written, and its consent recorded, only once the reporter sends or saves the report.
		const built = await attachBundle(bundleIo(io), draft, request, { write: false });
		if (typeof built === "string") {
			fail(io, `no bundle was built: ${built}`);
			return 1;
		}
		(args.json ? io.err : io.out)(
			`${formatBundleSummary(built, args["dry-run"] ? null : reportBundlePath(io.stateDir, draft.id))}\n`,
		);
		bundle = built;
	}
	return confirmAndSend(draft, io, { ...args, bundle });
}

/** The bundle in `--json`: what it holds and the consent text the reporter agreed to, sentence by sentence. */
function bundleJson(built: BuiltBundle) {
	return {
		sha256: built.sha256,
		bytes: built.summary.bytes,
		scopes: built.summary.scopesGranted,
		content: built.summary.content,
		consent: { textVersion: built.envelope.consent.textVersion, sentences: consentSentences(built) },
	};
}

function bundleIo(io: Io): ReportBundleIo {
	return {
		out: io.out,
		err: io.err,
		stateDir: io.stateDir,
		cwd: io.cwd,
		identity: () => identityFor(io),
		...(io.deps.now !== undefined ? { now: io.deps.now } : {}),
	};
}

/** `report status`: the state stored on this machine; only `--refresh` asks GitHub first, through gh. */
async function status(io: Io, json: boolean, refresh: boolean): Promise<number> {
	const gh = refresh
		? await refreshReportStatus(io.stateDir, {
				findGh: await loadFindGh(io.deps),
				...(io.deps.run !== undefined ? { run: io.deps.run } : {}),
				env: io.env,
				...(io.deps.now !== undefined ? { now: io.deps.now } : {}),
			})
		: null;
	const rows = reportRows(io.stateDir);
	if (json) {
		io.out(`${JSON.stringify({ reports: rows }, null, 2)}\n`);
		return 0;
	}
	if (rows.length === 0) {
		io.out("no reports yet; pancode report bug starts one\n");
		return 0;
	}
	for (const row of rows) {
		io.out(`${row.id}  ${row.state.padEnd(9)}  ${row.kind.padEnd(8)}  ${row.title}${row.url ? `  ${row.url}` : ""}\n`);
		const facts = [
			row.bundle ? `bundle, consent ${row.consent}` : "no bundle",
			`credit ${row.credit ? "yes" : "no"}`,
			...(row.state === "sent" ? [`reply check ${row.replyCheck ? "on" : "off"}`] : []),
			...(row.lastSeen !== null ? [`GitHub: ${row.lastSeen}`] : []),
		];
		io.out(`    ${facts.join(" · ")}\n`);
	}
	if (gh === false && rows.some((row) => row.state === "sent"))
		io.out("gh is not on this machine, so this is the state stored when each report was sent.\n");
	else if (gh === null && rows.some((row) => row.state === "sent"))
		io.out("this is the state stored on this machine; pancode report status --refresh asks GitHub through gh.\n");
	return 0;
}

/** The body file written when the report went out; null when it is gone. */
function readSentBody(stateDir: string, id: string): string | null {
	try {
		return readFileSync(reportMarkdownPath(stateDir, id), "utf8");
	} catch {
		// Without the file, show renders the draft and does not call it the body as sent.
		return null;
	}
}

async function show(io: Io, id: string, bundle: boolean): Promise<number> {
	const entry = outboxEntry(io.stateDir, id);
	const draft = readReportDraft(io.stateDir, id);
	if (entry === null && draft === null) {
		fail(io, `no report ${id}; pancode report status lists them`);
		return 1;
	}
	if (entry !== null) io.out(`${id}  ${entry.state}${entry.url !== null ? `  ${entry.url}` : ""}\n`);
	if (bundle) return printReportBundle(bundleIo(io), id);
	const sentBody = entry !== null && entry.state === "sent" ? readSentBody(io.stateDir, id) : null;
	if (entry !== null && sentBody !== null) {
		io.out(`${RULE("title")}${entry.title}\n${RULE("body as sent")}${sentBody}${RULE("end of body")}`);
		return 0;
	}
	if (draft !== null) {
		const rendered = planReport(draft, { identity: await identityFor(io), transport: { kind: "file" } }).rendered;
		io.out(`${RULE("title")}${rendered.title}\n${RULE("body")}${rendered.body}${RULE("end of body")}`);
	}
	return 0;
}

async function sendSaved(io: Io, id: string, args: SendFlags): Promise<number> {
	const entry = outboxEntry(io.stateDir, id);
	if (entry !== null && (entry.state === "sent" || entry.state === "withdrawn")) {
		io.out(`${id} is already ${entry.state}${entry.url !== null ? `: ${entry.url}` : ""}\n`);
		return 0;
	}
	const draft = readReportDraft(io.stateDir, id);
	if (draft === null) {
		fail(io, `no saved draft ${id}; pancode report status lists them`);
		return 1;
	}
	return confirmAndSend(draft, io, args);
}

function resolveBatchDrafts(io: Io, ids: string[] | null, json: boolean): ReportDraft[] | number {
	const drafts: ReportDraft[] = [];
	if (ids === null) {
		const rows = reportRows(io.stateDir);
		for (const row of rows) {
			if (row.state === "sending") {
				io.err(`skipping ${row.id} (state "sending"; run \`pancode report send ${row.id}\` to check its last attempt)\n`);
			}
		}
		for (const row of rows) {
			if (row.state !== "draft") continue;
			const saved = readReportDraft(io.stateDir, row.id);
			if (saved !== null) drafts.push(saved);
		}
		drafts.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
		return drafts;
	}
	for (const id of ids) {
		const entry = outboxEntry(io.stateDir, id);
		if (entry !== null && (entry.state === "sent" || entry.state === "withdrawn")) {
			if (!json) io.out(`${id} is already ${entry.state}${entry.url !== null ? `: ${entry.url}` : ""}\n`);
			continue;
		}
		if (entry?.state === "sending") {
			io.err(`skipping ${id} (state "sending"; run \`pancode report send ${id}\` to check its last attempt)\n`);
			continue;
		}
		const saved = readReportDraft(io.stateDir, id);
		if (saved === null) {
			fail(io, `no saved draft ${id}; pancode report status lists them`);
			return 1;
		}
		drafts.push(saved);
	}
	return drafts;
}

function printBatchPreview(io: Io, items: ReadonlyArray<{ draft: ReportDraft; plan: ReportPlan }>): void {
	items.forEach((item, index) => {
		const bundled = Boolean(outboxEntry(io.stateDir, item.draft.id)?.bundle);
		io.out(`=== Report ${index + 1} of ${items.length}: ${item.draft.id} (${item.draft.kind}) ===\n`);
		io.out(formatReportPreview(item.plan, bundled));
		if (index < items.length - 1) io.out("\n");
	});
}

async function sendBatch(io: Io, ids: string[] | null, args: SendFlags): Promise<number> {
	const resolved = resolveBatchDrafts(io, ids, args.json === true);
	if (typeof resolved === "number") return resolved;
	const drafts = resolved;
	if (drafts.length === 0) {
		if (args.json) io.out(`${JSON.stringify({ reports: [] }, null, 2)}\n`);
		else io.out("no unsent drafts to send; pancode report status lists them\n");
		return 0;
	}

	const fromSession = startedUnderPancodeAgent(io.env);
	const hasAgentDraft = drafts.some((draft) => draft.origin === "agent");
	if (!args["dry-run"] && (hasAgentDraft || fromSession) && (args.yes || !io.interactive || args.json)) {
		const target = ids === null ? "--all" : drafts.map((draft) => draft.id).join(" ");
		io.err(`nothing sent: agent drafts are reviewed in a terminal: run \`pancode report send ${target}\` yourself\n`);
		return 2;
	}
	const ceiling = io.env.PANCODE_AUTONOMY_CEILING;
	if (!args["dry-run"] && args.yes && ceiling !== undefined && ceiling !== "") {
		io.err("nothing sent: --yes is refused in a command a PanCode session started; send it from your own terminal\n");
		return 2;
	}

	const identity = await identityFor(io);
	const findGh = await loadFindGh(io.deps);
	const detect = async (): Promise<ReportTransport> =>
		detectTransport(io.env, {
			findGh,
			...(io.deps.run !== undefined ? { run: io.deps.run } : {}),
			...(io.deps.browserAvailable !== undefined ? { browserAvailable: io.deps.browserAvailable } : {}),
		});

	let transport: ReportTransport | null = null;
	let planTransport: ReportPlanTransport;
	if (!args["dry-run"] && args.yes) {
		transport = await detect();
		planTransport = transport;
	} else {
		planTransport = offlineTransport(io, findGh);
	}

	const interactive = io.interactive && !args.json;
	const reviewed = !args.yes;
	const planAll = (nextTransport: ReportPlanTransport) =>
		drafts.map((initial) => {
			const draft = rememberIdentity(initial, identity);
			const plan = planReport(draft, { identity, transport: nextTransport, stateDir: io.stateDir, reviewed });
			return { draft, plan };
		});
	let items = planAll(planTransport);

	const emitJson = (results?: ReadonlyArray<unknown>): void => {
		io.out(
			`${JSON.stringify(
				{
					reports: items.map((item, index) => ({
						draft: item.draft,
						rendered: item.plan.rendered,
						transport: planTransport,
						plan: item.plan,
						...(results?.[index] !== undefined ? { result: results[index] } : {}),
					})),
				},
				null,
				2,
			)}\n`,
		);
	};

	if (!args.json) printBatchPreview(io, items);
	if (args["dry-run"]) {
		if (args.json) emitJson();
		else io.out("dry run: nothing sent\n");
		return 0;
	}
	const blocked = items.filter((item) => item.plan.gates.length > 0);
	if (blocked.length > 0) {
		if (args.json) emitJson();
		io.err(
			`nothing sent: ${blocked.length} draft${blocked.length === 1 ? "" : "s"} cannot be sent yet (${blocked.map((item) => item.draft.id).join(", ")}); fix what the preview lists under "Cannot send yet"\n`,
		);
		return 2;
	}
	if (!args.yes && !interactive) {
		if (args.json) emitJson();
		io.err("nothing sent: add --yes to send these reports\n");
		return 2;
	}
	if (!args.yes) {
		for (;;) {
			const choice = await promptSelect<"send" | "cancel">({
				heading: `Send all ${items.length} reports?`,
				choices: [
					{ value: "send", label: `send all (${items.length})`, hint: items[0]?.plan.actions.join("; ") ?? "" },
					{ value: "cancel", label: "cancel", hint: "keep all drafts, send nothing" },
				],
				backLabel: "cancel",
				clearOnExit: true,
				settleMs: REPORT_PROMPT_SETTLE_MS,
			});
			const picked = choice.kind === "selected" ? choice.value : "cancel";
			if (picked !== "send") {
				io.out(`nothing sent; kept ${items.length} drafts.\n`);
				return 0;
			}
			const planned = planTransport.kind;
			transport = await detect();
			planTransport = transport;
			items = planAll(planTransport);
			if (items.some((item) => item.plan.gates.length > 0)) {
				printBatchPreview(io, items);
				io.err('nothing sent: fix what the preview lists under "Cannot send yet"\n');
				return 2;
			}
			if (transport.kind === planned) break;
			printBatchPreview(io, items);
		}
	}
	if (transport === null) return 2;

	let anyFailed = false;
	let anyStopped = false;
	let anySucceeded = false;
	let hint: string | null = null;
	const jsonResults: unknown[] = [];

	for (let i = 0; i < items.length; i += 1) {
		const item = items[i];
		if (item === undefined) continue;
		if (!args.json) io.out(`\n[${i + 1}/${items.length}] Sending ${item.draft.id}: ${item.plan.rendered.title}\n`);
		if (item.plan.rateWarning !== null && !args.json) io.err(`${item.plan.rateWarning}\n`);
		try {
			const outcome = await runReportSend(item.draft, item.plan.rendered, {
				stateDir: io.stateDir,
				identity,
				transport,
				...(io.deps.run !== undefined ? { run: io.deps.run } : {}),
				env: io.env,
				...(io.deps.open !== undefined ? { open: io.deps.open } : {}),
				...(io.deps.now !== undefined ? { now: io.deps.now } : {}),
				replyCheck: args["reply-check"] === true,
				reviewed,
				related: {
					...(io.deps.changelog !== undefined ? { changelog: io.deps.changelog } : {}),
					...(io.deps.now !== undefined ? { now: io.deps.now } : {}),
				},
				chooseDuplicate: async (verdict, choices) => {
					if (!args.json) {
						io.out(
							`\n[${i + 1}/${items.length}] ${item.draft.id} may already be reported:\n  ${"issue" in verdict ? relatedLine(verdict.issue) : ""}\n`,
						);
						if (verdict.kind === "upgrade")
							io.out(
								`  You are on ${verdict.installed}; the latest is ${verdict.latest}. pancode upgrade first may fix it.\n`,
							);
					}
					const allowed = choices.map((choice) => choice.value);
					if (args.yes && args["on-duplicate"] !== undefined)
						return allowed.includes(args["on-duplicate"]) ? args["on-duplicate"] : "stop";
					if (!interactive) return "stop";
					const picked = await promptSelect<DuplicateChoice>({
						heading: `What should PanCode do for ${item.draft.id}?`,
						choices: choices.map((choice) => ({ value: choice.value, label: choice.label })),
						backLabel: "cancel",
						clearOnExit: true,
						settleMs: REPORT_PROMPT_SETTLE_MS,
					});
					return picked.kind === "selected" ? picked.value : "stop";
				},
			});
			if (outcome.kind === "stopped") {
				anyStopped = true;
				jsonResults.push({ status: "stopped", verdict: outcome.verdict });
				if (!args.json)
					io.out(
						`nothing sent; saved as draft ${outcome.draft.id}. Pass --on-duplicate comment or new with --yes, or run pancode report send ${outcome.draft.id} in a terminal.\n`,
					);
			} else if (outcome.result.status === "failed") {
				anyFailed = true;
				jsonResults.push(outcome.result);
				if (!args.json) {
					io.out(`${resultLine(outcome.result)}\n`);
					fail(io, outcome.result.reason);
				}
			} else {
				anySucceeded = true;
				item.plan = { ...item.plan, rendered: outcome.rendered };
				hint ??= upgradeHint(outcome);
				jsonResults.push(outcome.result);
				if (!args.json) io.out(`${resultLine(outcome.result)}\n`);
			}
		} catch (error) {
			anyFailed = true;
			const message = error instanceof Error ? error.message : String(error);
			jsonResults.push({ status: "failed", reason: message });
			if (!args.json) fail(io, `${item.draft.id}: ${message}`);
		}
	}

	if (args.json) emitJson(jsonResults);
	else if (anySucceeded)
		io.out(
			`${hint === null ? "" : `${hint}\n`}\n${REPORT_THANKS}\npancode report status shows them; nothing more is sent without you.\n`,
		);

	if (anyFailed) return 1;
	if (anyStopped) return 3;
	return 0;
}

function forget(io: Io, id: string): number {
	const result = forgetReport(io.stateDir, id);
	if (!result.ok) {
		fail(io, `${result.reason}${result.reason.startsWith("no report") ? "; pancode report status lists them" : ""}`);
		return 1;
	}
	io.out(`${result.message}\n`);
	return 0;
}

function security(io: Io): number {
	const route = routeFor("security");
	const url = route.name === "security" ? route.url : "";
	io.out(`Security problems go to a private advisory, not a public issue. Only the maintainers see it:\n${url}\n`);
	const open = io.deps.open ?? ((link: string) => openBrowser(link, io.env));
	if (io.interactive && (io.deps.browserAvailable ?? canOpenBrowser)(io.env) && open(url))
		io.out("opened it in your browser\n");
	return 0;
}

/** `report sweep [--json]`: run the bundle expiry sweep now and name what it deleted. */
function sweep(io: Io, json: boolean): number {
	const bundles = sweepReportBundles(io.stateDir, io.deps.now?.() ?? new Date());
	if (json) {
		io.out(`${JSON.stringify(jsonDocument({ bundles }))}\n`);
		return 0;
	}
	if (bundles.length === 0) {
		io.out("nothing deleted: no bundle has expired\n");
		return 0;
	}
	for (const id of bundles) io.out(`deleted the diagnostic bundle of ${id}\n`);
	return 0;
}

/**
 * `pancode report`: exit 0 sent, opened, written or previewed; 1 on a send failure; 2 on usage or without --yes;
 * 3 when a likely duplicate stopped it.
 */
export async function runReport(argv: ReadonlyArray<string>, deps: ReportCliDeps = {}): Promise<number> {
	const out = deps.stdout ?? ((text: string) => void process.stdout.write(text));
	const err = deps.stderr ?? ((text: string) => void process.stderr.write(text));
	const io: Io = {
		out,
		err,
		interactive: deps.interactive ?? canSelect(),
		env: deps.env ?? process.env,
		stateDir: deps.stateDir ?? pancodeStateDir(),
		cwd: deps.cwd ?? process.cwd(),
		deps,
	};
	try {
		return await runVerb(argv, io);
	} catch (error) {
		err(`error: report: ${error instanceof Error ? error.message : String(error)}\n`);
		return 1;
	}
}

async function runVerb(argv: ReadonlyArray<string>, io: Io): Promise<number> {
	const streams = { stdout: { write: io.out }, stderr: { write: io.err } };
	const [verb, ...args] = argv;
	// The expiry sweep runs first on the verbs that compose, send or forget, as the consent text says (C15).
	const expire = () => sweepReportBundles(io.stateDir, io.deps.now?.() ?? new Date());
	switch (verb) {
		case "sweep": {
			const read = readCommand(leafSpec(reportLeaves, "report sweep"), args, REPORT_HELP, streams);
			return typeof read === "number" ? read : sweep(io, read.flags.json === true);
		}
		case "status": {
			const read = readCommand(leafSpec(reportLeaves, "report status"), args, REPORT_HELP, streams);
			if (typeof read === "number") return read;
			return status(io, read.flags.json === true, read.flags.refresh === true);
		}
		case "show": {
			const read = readCommand(leafSpec(reportLeaves, "report show"), args, REPORT_HELP, streams);
			if (typeof read === "number") return read;
			const fault = reportIdFault(read.positional);
			return fault !== null ? read.usageError(fault) : show(io, read.positional[0], read.flags.bundle === true);
		}
		case "forget": {
			const read = readCommand(leafSpec(reportLeaves, "report forget"), args, REPORT_HELP, streams);
			if (typeof read === "number") return read;
			const fault = reportIdFault(read.positional);
			if (fault !== null) return read.usageError(fault);
			expire();
			return forget(io, read.positional[0]);
		}
		case "security": {
			const read = readCommand(leafSpec(reportLeaves, "report security"), args, REPORT_HELP, streams);
			return typeof read === "number" ? read : security(io);
		}
		case "send": {
			const read = readCommand(leafSpec(reportLeaves, "report send"), args, REPORT_HELP, streams);
			if (typeof read === "number") return read;
			const { flags, positional: ids } = read;
			const fault = reportIdFault(ids);
			if (fault !== null) return read.usageError(fault);
			if (flags.share) return sharingOff(io);
			expire();
			if (ids.length === 1) return sendSaved(io, ids[0] as string, flags);
			return sendBatch(io, flags.all ? null : [...new Set(ids)], flags);
		}
		case "selftest": {
			const read = readCommand(leafSpec(reportLeaves, "report selftest"), args, REPORT_HELP, streams);
			if (typeof read === "number") return read;
			// selftest writes nothing and keeps no consent, so only a kept bundle needs --consent named.
			const request = requestedBundle("mechanics", read.flags, false);
			if (typeof request === "string") return read.usageError(request);
			const { session: selector } = read.flags;
			const session = selector === undefined ? null : await resolveSession(io, selector);
			if (session !== null && "miss" in session) {
				fail(io, session.miss);
				return 1;
			}
			return runReportSelftest(bundleIo(io), { request, session: session?.id ?? null });
		}
	}
	const read = readCommand(reportSpec, argv, REPORT_HELP, streams);
	if (typeof read === "number") return read;
	const { flags } = read;
	const request = requestedBundle(flags.bundle, flags, flags.bundle !== undefined);
	if (typeof request === "string") return read.usageError(request);
	if (request !== null && flags.session === undefined && !flags.last)
		return read.usageError("--bundle mechanics bundles a session: pass --last or --session <id>");
	if (flags.share) return sharingOff(io);
	expire();
	return compose(read.positional[0] ?? "bug", flags, request, io);
}

function sharingOff(io: Io): number {
	io.err(`${REPORT_SHARING_OFF}\n`);
	return 2;
}
