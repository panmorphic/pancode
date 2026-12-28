// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { readSettings } from "../core/config.js";
import { EXIT_CODES } from "../core/exit-codes.js";
import { pancodeProjectRoot } from "../core/project-root.js";
import { resolveSafeCwd, SAFE_EXEC_DEFAULT_TIMEOUT_MS } from "../core/safe-exec.js";
import { hostVerificationSandbox } from "../core/sandbox/host-verification-sandbox.js";
import {
	BROWSER_CHECK_ASSERTIONS,
	type BrowserCheckAssertion,
	loadProjectVerifierCatalog,
	PROJECT_VERIFIER_CATALOG_RELATIVE_PATH,
} from "../domains/safety/checks/catalog.js";
import { discoverDeclaredChecksAtRoot } from "../domains/safety/checks/discovery.js";
import { normalizeNumericTolerance } from "../domains/safety/checks/numeric.js";
import { type DeclaredReproduce, normalizeReproduce } from "../domains/safety/checks/reproduce.js";
import { verifyTool } from "../tools/verify/index.js";
import { recordPerfBaseline } from "../tools/verify/scripts.js";
import { printError, printOk } from "./argv.js";
import { type CommandFlags, readCommand } from "./lib/flags.js";
import { helpRequested, leafSpec } from "./lib/help.js";
import { jsonDocument, writeCliFailure } from "./lib/json-out.js";
import type { ErrorSlug } from "./lib/slugs.js";
import { leaves as verifierLeaves } from "./specs/verifiers.js";
import {
	createVerifierDraft,
	discoverVerifierAuthoring,
	previewVerifierDraft,
	runVerifierAuthoringWorkflow,
	type VerifierRevision,
} from "./verifier-authoring.js";
import { verifiersInspectSnapshot } from "./verifiers-inspect.js";

const VERIFIER_HELP_ORDER = [
	"verifiers discover",
	"verifiers inspect",
	"verifiers author",
	"verifiers validate",
	"verifiers dry-run",
	"verifiers add",
	"verifiers edit",
	"verifiers rename",
	"verifiers remove",
	"verifiers baseline",
] as const;

const HELP = `Project verifier authoring

Usage:
${VERIFIER_HELP_ORDER.map((path) => `  pancode ${leafSpec(verifierLeaves, path).usage}`).join("\n")}

Fields:
  --check-cwd <path>      repository-relative directory the check runs in (default .)
  --timeout <duration>    bounded timeout, e.g. 30s, 2m, 500ms (default 120s; bare number: seconds)
  --tags <a,b>            comma-separated catalog tags
  --kind <kind>           command (default), numeric-compare, perf-budget, reproduce, or browser
  --reference <path>      numeric-compare: repository-relative reference JSON of string -> number | number[];
                          reproduce: reference metrics JSON in the command's own output format
  --tolerance <json>      numeric-compare: {"relative"?,"absolute"?,"ulp"?,"combine"?:all|any,"nonFinite"?:fail|match,"keys"?:{<key>:{bounds,"combine"?}}}, at least one numeric bound;
                          perf-budget with --baseline: {"relative"} headroom over the baseline
  --budget <duration>     perf-budget: wall-time bound, e.g. 500ms, 2s (bare number: seconds)
  --budget-relative <r>   perf-budget with --budget: fractional headroom over the bound
  --baseline <path>       perf-budget: repository-relative baseline JSON written by 'verifiers baseline <id>'
  --input <path>[=<sha>]  reproduce, repeatable: pinned input file; without =<sha> the current file's sha256 is pinned
  --compare twice         reproduce: run twice in two clean environments instead of --reference
  --environment <env>     reproduce: worktree (default, detached worktree of HEAD) or copy (only the inputs)
  --seed <NAME>=<value>   reproduce: environment variable set for every run
  --units <json>          reproduce: {"metric": "units"} each metric must report beside its value
  --shapes <json>         reproduce: {"metric": [dims]} nested-array shape each metric must have
  --url <url>             browser: loopback page to load once --command (the dev server) answers
  --ready <url>           browser: loopback URL that answers once the server is up (default --url)
  --steps <path>          browser: repository-relative step module run against the page
  --assert <a,b>          browser: console, exceptions, requests, axe (default console,exceptions,requests)

baseline runs a perf-budget check once and records its wall time at the check's
baseline path; a failing or timed-out command records nothing.

Discovery and every preview are read-only. Mutating commands write only with
--yes after printing the exact argv, cwd, timeout, tags, source provenance, and
effective execution authority. dry-run invokes the production verify path.

inspect is the fixed machine-readable read a GUI host may run. It takes no other
argument, runs no check, and carries no argv, cwd, source path, or diagnostic
text: the toolchain each check drives is classified, and the arguments stay here.
`;

type CheckFields = CommandFlags<ReturnType<typeof editSpec>>;
const addSpec = () => leafSpec(verifierLeaves, "verifiers add");
const editSpec = () => leafSpec(verifierLeaves, "verifiers edit");

function parseCommand(value: string): string[] | Error {
	let parsed: unknown;
	try {
		parsed = JSON.parse(value) as unknown;
	} catch (error) {
		return new Error(`--command must be valid JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!Array.isArray(parsed) || parsed.length === 0 || parsed.some((entry) => typeof entry !== "string")) {
		return new Error("--command must be a non-empty JSON string array");
	}
	return parsed as string[];
}

function tags(value: string | undefined): string[] {
	return value === undefined
		? []
		: value
				.split(",")
				.map((tag) => tag.trim())
				.filter((tag) => tag.length > 0);
}

type KindFields = Pick<
	Extract<VerifierRevision, { kind: "add" }>["check"],
	"kind" | "numeric" | "perf" | "reproduce" | "browser"
>;

const REPRODUCE_FIELDS = ["input", "compare", "environment", "seed", "units", "shapes"] as const;
const BROWSER_FIELDS = ["url", "ready", "steps", "assert"] as const;

/** Those of `names` that were given, as printed. */
function given(fields: CheckFields, names: ReadonlyArray<keyof CheckFields>): string {
	return names
		.filter((name) => fields[name] !== undefined)
		.map((name) => `--${name}`)
		.join(", ");
}

/** SHA-256 of a repository file, read in chunks so a large data file is never held whole. */
function pinnedDigest(relative: string): string | Error {
	const catalogRoot = pancodeProjectRoot(process.cwd(), "verifiers.yaml");
	let resolved: string;
	try {
		resolved = resolveSafeCwd(relative, catalogRoot);
	} catch (error) {
		return new Error(`--input ${relative}: ${error instanceof Error ? error.message : String(error)}`);
	}
	let fd: number;
	try {
		fd = openSync(resolved, "r");
	} catch (error) {
		return new Error(`--input ${relative} cannot be read: ${error instanceof Error ? error.message : String(error)}`);
	}
	try {
		if (!fstatSync(fd).isFile()) return new Error(`--input ${relative} is not a regular file`);
		const hash = createHash("sha256");
		const buffer = Buffer.alloc(1024 * 1024);
		for (;;) {
			const read = readSync(fd, buffer, 0, buffer.length, null);
			if (read === 0) break;
			hash.update(buffer.subarray(0, read));
		}
		return hash.digest("hex");
	} finally {
		closeSync(fd);
	}
}

/** The reproduce declaration from the option set, through the catalog's own normalizer. */
function reproduceFromArgs(fields: CheckFields): DeclaredReproduce | Error {
	const inputs: Array<{ path: string; sha256: string }> = [];
	for (const entry of fields.input ?? []) {
		const separator = entry.lastIndexOf("=");
		const pinPath = separator > 0 ? entry.slice(0, separator) : entry;
		const digest = separator > 0 ? entry.slice(separator + 1) : pinnedDigest(entry);
		if (digest instanceof Error) return digest;
		inputs.push({ path: pinPath, sha256: digest });
	}
	const record: Record<string, unknown> = { inputs };
	const compare = fields.compare;
	const reference = fields.reference;
	if ((compare === undefined) === (reference === undefined)) {
		return new Error("--kind reproduce requires exactly one of --compare twice or --reference <path>");
	}
	if (compare !== undefined) {
		record.compare = "twice";
	} else {
		record.compare = { reference };
	}
	const toleranceValue = fields.tolerance;
	if (toleranceValue === undefined) return new Error("--tolerance is required for --kind reproduce");
	const tolerance = parseJsonObject(toleranceValue, "--tolerance");
	if (tolerance instanceof Error) return tolerance;
	record.tolerance = tolerance;
	const environment = fields.environment;
	if (environment !== undefined) record.environment = environment;
	const seed = fields.seed;
	if (seed !== undefined) {
		const separator = seed.indexOf("=");
		if (separator <= 0) return new Error("--seed must be NAME=value");
		record.seed = { env: seed.slice(0, separator), value: seed.slice(separator + 1) };
	}
	for (const [option, field] of [
		["--units", "units"],
		["--shapes", "shapes"],
	] as const) {
		const value = fields[field];
		if (value === undefined) continue;
		const json = parseJsonObject(value, option);
		if (json instanceof Error) return json;
		record[field] = json;
	}
	const spec = normalizeReproduce(record, "reproduce", (value, location) =>
		typeof value === "string" && value.length > 0 ? value : new Error(`${location} must be a non-empty path`),
	);
	return spec instanceof Error ? new Error(`--kind reproduce: ${spec.message}`) : spec;
}

function parseJsonObject(value: string, option: string): Record<string, unknown> | Error {
	try {
		const parsed = JSON.parse(value) as unknown;
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
			return new Error(`${option} must be a JSON object`);
		}
		return parsed as Record<string, unknown>;
	} catch (error) {
		return new Error(`${option} must be valid JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/**
 * The kind and its parameters from the option set. Returns `{}` when no kind
 * option was given so a plain command check keeps the version-1 shape, and an
 * Error when the options disagree with the kind the way the catalog parser
 * would refuse them, so the operator reads one message here instead of a
 * rejected preview.
 */
function kindFieldsFromArgs(fields: CheckFields): KindFields | Error {
	const kind = fields.kind ?? "command";
	const reference = fields.reference;
	const toleranceValue = fields.tolerance;
	const budgetValue = fields.budget;
	const budgetRelative = fields["budget-relative"];
	const baseline = fields.baseline;
	const reproduceFields = given(fields, REPRODUCE_FIELDS);
	const browserFields = given(fields, BROWSER_FIELDS);
	if (kind === "browser") {
		const stray = given(fields, [...REPRODUCE_FIELDS, "reference", "tolerance", "budget", "budget-relative", "baseline"]);
		if (stray !== "") return new Error(`${stray} do not belong to --kind browser`);
		const url = fields.url;
		if (url === undefined) return new Error("--url is required for --kind browser");
		const ready = fields.ready;
		const steps = fields.steps;
		const assert = fields.assert;
		const assertions = assert === undefined ? undefined : tags(assert);
		if (
			assertions !== undefined &&
			!assertions.every((a) => (BROWSER_CHECK_ASSERTIONS as ReadonlyArray<string>).includes(a))
		)
			return new Error(`--assert takes ${BROWSER_CHECK_ASSERTIONS.join(", ")}`);
		return {
			kind,
			browser: {
				url,
				...(ready !== undefined ? { ready } : {}),
				...(steps !== undefined ? { steps } : {}),
				...(assertions !== undefined ? { assert: assertions as BrowserCheckAssertion[] } : {}),
			},
		};
	}
	if (browserFields !== "") return new Error(`${browserFields} belong to --kind browser`);
	if (kind === "reproduce") {
		if (budgetValue !== undefined || budgetRelative !== undefined || baseline !== undefined) {
			return new Error("--budget, --budget-relative, and --baseline belong to --kind perf-budget");
		}
		const reproduce = reproduceFromArgs(fields);
		return reproduce instanceof Error ? reproduce : { kind, reproduce };
	}
	if (reproduceFields !== "") return new Error(`${reproduceFields} belong to --kind reproduce`);
	if (kind === "command") {
		const stray = given(fields, ["reference", "tolerance", "budget", "budget-relative", "baseline"]);
		if (stray !== "") return new Error(`${stray} require --kind numeric-compare, perf-budget, or reproduce`);
		return {};
	}
	if (kind === "numeric-compare") {
		if (budgetValue !== undefined || budgetRelative !== undefined || baseline !== undefined) {
			return new Error("--budget, --budget-relative, and --baseline belong to --kind perf-budget");
		}
		if (reference === undefined) return new Error("--reference is required for --kind numeric-compare");
		if (toleranceValue === undefined) return new Error("--tolerance is required for --kind numeric-compare");
		const toleranceJson = parseJsonObject(toleranceValue, "--tolerance");
		if (toleranceJson instanceof Error) return toleranceJson;
		const tolerance = normalizeNumericTolerance(toleranceJson);
		if (tolerance instanceof Error) return new Error(`--tolerance ${tolerance.message}`);
		return { kind, numeric: { reference, tolerance } };
	}
	if (reference !== undefined) return new Error("--reference belongs to --kind numeric-compare");
	if ((budgetValue === undefined) === (baseline === undefined)) {
		return new Error("--kind perf-budget requires exactly one of --budget or --baseline");
	}
	if (budgetValue !== undefined) {
		if (toleranceValue !== undefined) return new Error("use --budget-relative for headroom over --budget");
		const budget: NonNullable<KindFields["perf"]>["budget"] = { wallTimeMs: budgetValue };
		if (budgetRelative !== undefined) {
			const relative = Number(budgetRelative);
			if (!Number.isFinite(relative) || relative < 0) return new Error("--budget-relative must be a non-negative number");
			budget.tolerance = { relative };
		}
		return { kind, perf: { budget } };
	}
	if (budgetRelative !== undefined)
		return new Error("--budget-relative belongs with --budget; use --tolerance with --baseline");
	const perf: NonNullable<KindFields["perf"]> = { baseline: baseline as string };
	if (toleranceValue !== undefined) {
		const toleranceJson = parseJsonObject(toleranceValue, "--tolerance");
		if (toleranceJson instanceof Error) return toleranceJson;
		const relative = toleranceJson.relative;
		if (typeof relative !== "number" || !Number.isFinite(relative) || relative < 0) {
			return new Error('--tolerance for a baseline must be {"relative": <non-negative number>}');
		}
		perf.tolerance = { relative };
	}
	return { kind, perf };
}

function addRevision(
	fields: CommandFlags<ReturnType<typeof addSpec>>,
): Extract<VerifierRevision, { kind: "add" }> | Error {
	const command = parseCommand(fields.command);
	if (command instanceof Error) return command;
	const kindFields = kindFieldsFromArgs(fields);
	if (kindFields instanceof Error) return kindFields;
	return {
		kind: "add",
		check: {
			id: fields.id,
			description: fields.description,
			command,
			cwd: fields["check-cwd"] ?? ".",
			timeoutMs: fields.timeout ?? SAFE_EXEC_DEFAULT_TIMEOUT_MS,
			tags: tags(fields.tags),
			...kindFields,
		},
	};
}

function editRevision(id: string, fields: CheckFields): VerifierRevision | Error {
	const changes: Extract<VerifierRevision, { kind: "edit" }>["changes"] = {};
	if (fields.description !== undefined) changes.description = fields.description;
	if (fields.command !== undefined) {
		const command = parseCommand(fields.command);
		if (command instanceof Error) return command;
		changes.command = command;
	}
	if (fields["check-cwd"] !== undefined) changes.cwd = fields["check-cwd"];
	if (fields.timeout !== undefined) changes.timeoutMs = fields.timeout;
	if (fields.tags !== undefined) changes.tags = tags(fields.tags);
	if (fields.kind !== undefined) {
		const kindFields = kindFieldsFromArgs(fields);
		if (kindFields instanceof Error) return kindFields;
		Object.assign(changes, { kind: "command" }, kindFields);
	}
	if (Object.keys(changes).length === 0) return new Error("edit requires at least one changed field");
	return { kind: "edit", id, changes };
}

/**
 * A check's command runs project code, which a model may have written, so it runs in the sandbox host verification uses
 * for the project.
 */
function checkSandbox(): Pick<NonNullable<Parameters<typeof verifyTool.run>[1]>, "shellSandbox"> {
	const shellSandbox = hostVerificationSandbox(readSettings(), process.cwd());
	return shellSandbox !== undefined ? { shellSandbox } : {};
}

/** Run a check as the verify tool does in a session. */
function dryRunCheck(id: string): ReturnType<typeof verifyTool.run> {
	return verifyTool.run({ check: id }, checkSandbox());
}

function printDryRun(id: string, result: Awaited<ReturnType<typeof verifyTool.run>>, json = false): number {
	if (json) {
		const outcome = result.kind === "error" ? { ok: false, error: result.message } : { ok: true, output: result.output };
		const judgement = (result.details as { judgement?: unknown } | undefined)?.judgement;
		process.stdout.write(
			`${JSON.stringify(jsonDocument({ check: id, ...outcome, ...(judgement !== undefined ? { judgement } : {}) }))}\n`,
		);
		return result.kind === "error" ? 1 : 0;
	}
	if (result.kind === "error") {
		printError(`dry-run '${id}' failed: ${result.message}`);
		return 1;
	}
	process.stdout.write(`Dry run '${id}':\n${result.output}${result.output.endsWith("\n") ? "" : "\n"}`);
	return 0;
}

async function executeWorkflow(
	yes: boolean,
	options: { includeProposals: boolean; revisions: VerifierRevision[]; dryRun?: readonly string[] },
): Promise<number> {
	let printedPreview = false;
	const result = await runVerifierAuthoringWorkflow({
		includeProposals: options.includeProposals,
		initialRevisions: options.revisions,
		runCheck: dryRunCheck,
		confirmed: yes,
		decide(context) {
			process.stdout.write(`${context.preview}\n`);
			printedPreview = true;
			if (!yes || (context.draft.checks.length === 0 && options.revisions.length === 0)) {
				return { kind: "reject" };
			}
			return { kind: "confirm", dryRunCheckIds: [...(options.dryRun ?? [])] };
		},
	});
	if (result.status === "invalid") {
		if (!printedPreview && result.preview !== undefined) process.stdout.write(`${result.preview}\n`);
		printError(result.reason);
		if (result.wrote && result.path !== undefined) {
			process.stderr.write(`  ${result.path} was written; repair or remove it before running a check.\n`);
		}
		return 1;
	}
	if (result.status === "rejected") {
		if (!yes) {
			process.stdout.write("Review complete. Nothing changed; rerun the same command with --yes to write this preview.\n");
		} else {
			process.stdout.write(
				"Nothing changed because the preview contains no catalog checks. Package checks remain active; unsupported commands can be added with `pancode verifiers add`.\n",
			);
		}
		return 0;
	}
	printOk(`wrote ${result.path}; production parser accepted the catalog`);
	let code = 0;
	for (const dryRun of result.dryRuns) code = Math.max(code, printDryRun(dryRun.id, dryRun.result));
	return code;
}

async function baselineCommand(id: string, json: boolean): Promise<number> {
	const fail = (slug: ErrorSlug, message: string, code: number): number => {
		writeCliFailure({ path: ["verifiers", "baseline"], slug, message, json });
		return code;
	};
	const catalogRoot = pancodeProjectRoot(process.cwd(), "verifiers.yaml");
	const loaded = loadProjectVerifierCatalog(catalogRoot);
	if (!loaded.ok) return fail("not_configured", `production catalog parser rejected ${loaded.reason}`, 1);
	const check = loaded.source?.checks.find((candidate) => candidate.id === id);
	if (check === undefined)
		return fail("not_found", `no catalog check '${id}' in ${PROJECT_VERIFIER_CATALOG_RELATIVE_PATH}`, 1);
	const recorded = await recordPerfBaseline(check, checkSandbox());
	if (!recorded.ok) return fail("io", `baseline '${id}' not recorded: ${recorded.message}`, 1);
	if (json) {
		process.stdout.write(
			`${JSON.stringify(jsonDocument({ check: id, wallTimeMs: recorded.wallTimeMs, path: recorded.path }))}\n`,
		);
		return 0;
	}
	printOk(`recorded baseline for '${id}': ${Math.round(recorded.wallTimeMs)}ms at ${recorded.path}`);
	return 0;
}

async function discoverCommand(json: boolean): Promise<number> {
	const discovery = discoverVerifierAuthoring();
	if (!discovery.ok) {
		if (json)
			writeCliFailure({ path: ["verifiers", "discover"], slug: "not_configured", message: discovery.reason, json });
		else printError(discovery.reason);
		process.stderr.write(`${discovery.manualEntry}\n`);
		return 1;
	}
	if (json) {
		process.stdout.write(`${JSON.stringify(jsonDocument({ ok: true, draft: createVerifierDraft(discovery) }))}\n`);
		return 0;
	}
	process.stdout.write(`${previewVerifierDraft(createVerifierDraft(discovery))}\n`);
	return 0;
}

function validateCommand(json: boolean): number {
	const cwd = process.cwd();
	const catalogRoot = pancodeProjectRoot(cwd, "verifiers.yaml");
	const loaded = loadProjectVerifierCatalog(catalogRoot);
	if (json) {
		// The verdict is the document (C19); the exit stays what the text form returns.
		const path = PROJECT_VERIFIER_CATALOG_RELATIVE_PATH;
		const discovery =
			loaded.ok && loaded.source !== null ? discoverDeclaredChecksAtRoot(cwd, undefined, catalogRoot) : null;
		const document = !loaded.ok
			? { ok: false, path, exists: true, reason: `production catalog parser rejected ${loaded.reason}` }
			: loaded.source === null
				? { ok: true, path, exists: false, checks: 0 }
				: discovery !== null && !discovery.ok
					? { ok: false, path, exists: true, reason: `check discovery is blocked: ${discovery.reason}` }
					: { ok: true, path, exists: true, checks: loaded.source.checks.length };
		process.stdout.write(`${JSON.stringify(jsonDocument(document))}\n`);
		return document.ok ? 0 : 1;
	}
	if (!loaded.ok) {
		printError(`production catalog parser rejected ${loaded.reason}`);
		return 1;
	}
	if (loaded.source === null) {
		process.stdout.write(`No ${PROJECT_VERIFIER_CATALOG_RELATIVE_PATH} exists. Run \`pancode verifiers author\`.\n`);
		return 0;
	}
	// A catalog the parser accepts can still leave dispatch with no checks: production
	// discovery merges it with package.json scripts and refuses the whole plane on a
	// duplicate id. Report what dispatch will actually see, not only what parsed.
	const discovery = discoverDeclaredChecksAtRoot(cwd, undefined, catalogRoot);
	if (!discovery.ok) {
		printError(
			`production catalog parser accepted ${PROJECT_VERIFIER_CATALOG_RELATIVE_PATH}, but check discovery is blocked: ${discovery.reason}`,
		);
		return 1;
	}
	printOk(
		`production catalog parser accepted ${PROJECT_VERIFIER_CATALOG_RELATIVE_PATH} (${loaded.source.checks.length} check${loaded.source.checks.length === 1 ? "" : "s"})`,
	);
	return 0;
}

export async function runVerifiersCommand(argv: string[]): Promise<number> {
	const [verb, ...args] = argv;
	if (verb === undefined || helpRequested(argv)) {
		process.stdout.write(HELP);
		return EXIT_CODES.success;
	}
	const read = <const P extends string>(path: P) => readCommand(leafSpec(verifierLeaves, path), args, HELP);
	switch (verb) {
		case "inspect": {
			const command = read("verifiers inspect");
			if (typeof command === "number") return command;
			process.stdout.write(`${JSON.stringify(verifiersInspectSnapshot(), null, 2)}\n`);
			return EXIT_CODES.success;
		}
		case "discover":
		case "validate": {
			const command = read(`verifiers ${verb}`);
			if (typeof command === "number") return command;
			const { json = false } = command.flags;
			return verb === "discover" ? discoverCommand(json) : validateCommand(json);
		}
		case "baseline":
		case "dry-run": {
			const command = read(`verifiers ${verb}`);
			if (typeof command === "number") return command;
			const [id] = command.positional;
			const { json = false } = command.flags;
			return verb === "baseline" ? baselineCommand(id, json) : printDryRun(id, await dryRunCheck(id), json);
		}
		case "author": {
			const command = read("verifiers author");
			if (typeof command === "number") return command;
			const { exclude = [], rename = [], "dry-run": dryRun, yes = false } = command.flags;
			const revisions: VerifierRevision[] = exclude.map((id) => ({ kind: "remove", id }));
			for (const pair of rename) {
				const separator = pair.indexOf("=");
				if (separator <= 0 || separator === pair.length - 1) return command.usageError("--rename must use <old>=<new>");
				revisions.push({ kind: "rename", id: pair.slice(0, separator), newId: pair.slice(separator + 1) });
			}
			return executeWorkflow(yes, { includeProposals: true, revisions, ...(dryRun !== undefined ? { dryRun } : {}) });
		}
		case "add":
		case "edit": {
			const command = verb === "add" ? readCommand(addSpec(), args, HELP) : readCommand(editSpec(), args, HELP);
			if (typeof command === "number") return command;
			const [id] = command.positional;
			const revision = "id" in command.flags ? addRevision(command.flags) : editRevision(id as string, command.flags);
			if (revision instanceof Error) return command.usageError(revision.message);
			return executeWorkflow(command.flags.yes === true, { includeProposals: false, revisions: [revision] });
		}
		case "rename": {
			const command = read("verifiers rename");
			if (typeof command === "number") return command;
			const [id, newId] = command.positional;
			const revisions: VerifierRevision[] = [{ kind: "rename", id, newId }];
			return executeWorkflow(command.flags.yes === true, { includeProposals: false, revisions });
		}
		case "remove": {
			const command = read("verifiers remove");
			if (typeof command === "number") return command;
			const revisions: VerifierRevision[] = [{ kind: "remove", id: command.positional[0] }];
			return executeWorkflow(command.flags.yes === true, { includeProposals: false, revisions });
		}
	}
	const message = `unknown verifiers command: ${verb}`;
	writeCliFailure({ path: ["verifiers"], slug: "unknown_command", message, json: argv.includes("--json") });
	return EXIT_CODES.notStarted;
}
