// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { resolvePackageRoot } from "../core/package-root.js";
import type { SegmentHeader } from "../core/telemetry/envelope.js";
import { pancodeStateDir } from "../core/xdg.js";
import { fleetRootStepRunIds } from "../domains/dispatch/fleet-root-seal.js";
import { REPORT_SHARING_OFF } from "../domains/report/index.js";
import type { SharePlan, ShareProfile, ShareScopeKind, ShareSelection } from "../domains/telemetry/share.js";
import {
	freshShareSource,
	importShareArchive,
	listShareCandidates,
	planShare,
	resolveShareScopes,
	SHARE_PROFILE_NAMES,
	SHARE_PROFILES,
	telemetryShareSource,
	writeShare,
} from "../domains/telemetry/share.js";
import { printError } from "./argv.js";
import { formatBytes } from "./install-presenter.js";
import { type CommandFlags, readCommand } from "./lib/flags.js";
import { leafSpec } from "./lib/help.js";
import { canSelect, promptMultiSelect, promptSelect } from "./select.js";
import { leaves as telemetryLeaves } from "./specs/telemetry.js";
import { isoArg } from "./telemetry-target.js";

const SHARE = leafSpec(telemetryLeaves, "telemetry share");
const IMPORT = leafSpec(telemetryLeaves, "telemetry import");
export const SHARE_HELP = `pancode ${SHARE.usage}
pancode ${IMPORT.usage}

share packs sealed telemetry scopes into one tar.gz for the maintainer; nothing is
uploaded. Pick sessions, runs, a repository's sessions or a seal-time range; a
session brings the runs it references and a fleet root its step runs, and a
scope that is live or fails verification is skipped and named. --live shares a
named scope that is still live as a snapshot of what is on disk, without
sealing or touching it; a process scope (boot, health, domain loads, exit) is
reachable by --process, and the running process's own only with --live. In a
terminal with no scope flags it asks which scopes and which profile. Profiles:
  content-free  ${SHARE_PROFILES["content-free"].summary} (default)
  report        ${SHARE_PROFILES.report.summary}
  structural    ${SHARE_PROFILES.structural.summary}
  research      ${SHARE_PROFILES.research.summary}
Every profile redacts secrets again in every record and object it keeps. Each
scope is resealed with share.sealed over exactly what the archive carries, and
the archive's manifest names the profile, this installation's random install id
and the PanCode version, never a hostname or path; a report archive gets an
install id and anonymization key of its own, so no anonymous id links it to
another share, though a settings fingerprint matches across shares of unchanged
settings. It previews scope, record and object counts and what the profile drops
before writing, and for report every name left readable; --dry-run stops there.
--out defaults to a timestamped file in the current directory and is never
overwritten.

Report sharing is turned off in this build: --send prints so and exits 2, and no
archive is uploaded.

import verifies every bundle in an archive as telemetry verify does, then places
the scopes under the state directory's telemetry/imported/<install-id>/,
keeping any scope already there. Read them with --imported <install-id> on the
read commands; they never enter your own totals.
`;

function packageWriter(): SegmentHeader["writer"] {
	const pkg = JSON.parse(readFileSync(join(resolvePackageRoot(), "package.json"), "utf8")) as {
		version: string;
		dependencies: Record<string, string>;
	};
	return { pancodeVersion: pkg.version, piVersion: pkg.dependencies["@earendil-works/pi-ai"] ?? "unknown" };
}

function tally(counts: Record<string, number>): string {
	const entries = Object.entries(counts).sort(([a], [b]) => a.localeCompare(b));
	return entries.length === 0 ? "none" : entries.map(([name, count]) => `${name} ${count}`).join(", ");
}

function preview(plan: SharePlan): string {
	const lines = [
		`share preview: ${plan.scopes.length} scope(s), profile ${plan.profile}, source ${plan.installId}, PanCode ${plan.pancodeVersion}`,
	];
	const byTier: Record<string, number> = {};
	const byEvent: Record<string, number> = {};
	const dropped = {
		tier: 0,
		contentClass: 0,
		unreadable: 0,
		seals: 0,
		objects: 0,
		missingObjects: 0,
		unlisted: 0,
		projected: 0,
	};
	let objects = 0;
	let objectBytes = 0;
	let redactions = 0;
	const downgraded: string[] = [];
	for (const scope of plan.scopes) {
		const live = scope.snapshotAt === undefined ? "" : `live, snapshot at ${scope.snapshotAt}, `;
		lines.push(
			`  ${scope.kind} ${scope.id}: ${live}${scope.profile}, ${scope.records} record(s), ${scope.objects.length} object(s) (${formatBytes(scope.objectBytes)}), ${scope.redactions} secret(s) redacted`,
		);
		for (const [tier, count] of Object.entries(scope.byTier)) byTier[tier] = (byTier[tier] ?? 0) + count;
		for (const [event, count] of Object.entries(scope.byEvent)) byEvent[event] = (byEvent[event] ?? 0) + count;
		for (const key of Object.keys(dropped) as Array<keyof typeof dropped>) dropped[key] += scope.dropped[key];
		objects += scope.objects.length;
		objectBytes += scope.objectBytes;
		redactions += scope.redactions;
		if (scope.profile !== plan.profile) downgraded.push(`${scope.kind} ${scope.id}`);
	}
	lines.push(`records by tier: ${tally(byTier)}`);
	lines.push(`records by event: ${tally(byEvent)}`);
	lines.push(`objects: ${objects} (${formatBytes(objectBytes)}); secrets redacted: ${redactions}`);
	lines.push(`archive: ${formatBytes(plan.archiveBytes)} uncompressed`);
	lines.push(
		`the profile drops: ${dropped.tier} record(s) by tier, ${dropped.contentClass} by content class, ${dropped.unreadable} unreadable line(s), ${dropped.unlisted} of an event its projection does not admit, ${dropped.objects} object(s); ${dropped.projected} kept record(s) have prose withheld or identities and paths anonymized; ${dropped.seals} source seal(s) are replaced by share seals; ${dropped.missingObjects} cited object(s) were already missing`,
	);
	if (downgraded.length > 0)
		lines.push(`captured without research consent, so shared as structural: ${downgraded.join(", ")}`);
	if (plan.inventory) {
		const { readable, anonymized, withheld } = plan.inventory;
		const named = (
			[
				["models", readable.model],
				["runtimes", readable.runtime],
				["tools", readable.tool],
				["tokens", readable.token],
			] as const
		)
			.filter(([, values]) => values.length > 0)
			.map(([label, values]) => `${label} ${values.join(", ")}`);
		lines.push(`readable names: ${named.length === 0 ? "none" : named.join("; ")}`);
		const counts = Object.entries(anonymized)
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([kind, count]) => `${count} ${kind}${count === 1 ? "" : "s"}`);
		lines.push(`anonymized: ${counts.length === 0 ? "none" : counts.join(", ")}; withheld: ${withheld} string(s)`);
	}
	return `${lines.join("\n")}\n`;
}

/** The scopes the flags name, or what is wrong with them. */
function shareSelection(flags: CommandFlags<typeof SHARE>): ShareSelection | string {
	const since = isoArg(flags.since, "since");
	const until = isoArg(flags.until, "until");
	if (since instanceof Error) return since.message;
	if (until instanceof Error) return until.message;
	return {
		sessions: flags.session ?? [],
		// A fleet root brings the step runs it settled, as a session brings the runs it references.
		runs: (flags.run ?? []).flatMap((run) => [run, ...(fleetRootStepRunIds(run) ?? [])]),
		processes: flags.process ?? [],
		repo: flags.repo === undefined ? null : resolve(flags.repo),
		since: since ?? null,
		until: until ?? null,
		live: flags.live ? "snapshot" : "refuse",
	};
}

function selectsNothing(selection: ShareSelection): boolean {
	return (
		selection.sessions.length === 0 &&
		selection.runs.length === 0 &&
		(selection.processes ?? []).length === 0 &&
		selection.repo === null &&
		selection.since === null &&
		selection.until === null
	);
}

/** What `telemetry share` reaches outside itself; tests replace it. */
interface TelemetryShareDeps {
	stateDir?: string;
	interactive?: boolean;
	stdout?: (text: string) => void;
	stderr?: (text: string) => void;
}

interface ShareIo {
	stateDir: string;
	out: (text: string) => void;
	fail: (message: string) => void;
}

function shareIo(deps: TelemetryShareDeps): ShareIo {
	const stderr = deps.stderr;
	return {
		stateDir: deps.stateDir ?? pancodeStateDir(),
		out: deps.stdout ?? ((text) => process.stdout.write(text)),
		fail: stderr === undefined ? (message) => printError(message) : (message) => stderr(`error: ${message}\n`),
	};
}

/** `telemetry share`: exit 0 written or previewed, 1 nothing to share or a failure, 2 on usage errors (#434). */
export async function runTelemetryShare(argv: ReadonlyArray<string>, deps: TelemetryShareDeps = {}): Promise<number> {
	const stderr = deps.stderr ?? ((text: string) => void process.stderr.write(text));
	if (argv.includes("--send")) {
		stderr(`${REPORT_SHARING_OFF}\n`);
		return 2;
	}
	const io = shareIo(deps);
	const read = readCommand(SHARE, argv, SHARE_HELP, { stdout: { write: io.out }, stderr: { write: stderr } });
	if (typeof read === "number") return read;
	const { flags } = read;
	const chosen = shareSelection(flags);
	if (typeof chosen === "string") return read.usageError(chosen);
	let selection = chosen;
	const stateDir = io.stateDir;
	const interactive = deps.interactive ?? canSelect();
	if (selectsNothing(selection)) {
		if (!interactive)
			return read.usageError("name a --session, --run, --process, --repo, --since or --until outside a terminal");
		const candidates = listShareCandidates(stateDir);
		if (candidates.length === 0) {
			io.fail("no sealed session or run scope to share");
			return 1;
		}
		const picked = await promptMultiSelect<{ kind: ShareScopeKind; id: string }>({
			heading: "Telemetry scopes to share (a session brings the runs it references)",
			choices: candidates.map(({ kind, id, sealedAt }) => ({
				value: { kind, id },
				label: `${kind} ${id}`,
				hint: sealedAt,
			})),
			searchable: true,
			confirmLabel: "share",
			backLabel: "cancel",
			clearOnExit: true,
		});
		if (picked.kind !== "selected" || picked.values.length === 0) {
			io.out("nothing shared\n");
			return 1;
		}
		selection = {
			...selection,
			sessions: picked.values.filter((scope) => scope.kind === "session").map((scope) => scope.id),
			runs: picked.values.filter((scope) => scope.kind === "run").map((scope) => scope.id),
		};
	}
	let profile: ShareProfile = flags.profile ?? "content-free";
	if (flags.profile === undefined && interactive) {
		const picked = await promptSelect<ShareProfile>({
			heading: "Share profile",
			choices: SHARE_PROFILE_NAMES.map((name) => ({
				value: name,
				label: name,
				hint: SHARE_PROFILES[name].summary,
			})),
			backLabel: "cancel",
			clearOnExit: true,
		});
		if (picked.kind !== "selected") {
			io.out("nothing shared\n");
			return 1;
		}
		profile = picked.value;
	}
	try {
		const { scopes, skipped } = resolveShareScopes(stateDir, selection);
		for (const skip of skipped) io.out(`skipped ${skip.kind} ${skip.id}: ${skip.reason}\n`);
		if (scopes.length === 0) {
			io.fail("nothing to share: no selected scope is sealed and verified");
			return 1;
		}
		const plan = planShare({
			scopes,
			skipped,
			profile,
			// A report archive shares no anonymous id with another share; every other profile names this installation (R-16).
			source: profile === "report" ? freshShareSource() : telemetryShareSource(stateDir),
			writer: packageWriter(),
			...(profile === "report" ? { inventory: true as const } : {}),
		});
		io.out(preview(plan));
		if (flags["dry-run"]) {
			io.out("dry run: nothing written\n");
			return 0;
		}
		const out = resolve(
			flags.out ?? `pancode-telemetry-${plan.createdAt.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}.tar.gz`,
		);
		if (interactive) {
			const confirm = await promptSelect<boolean>({
				heading: `Write ${out}?`,
				choices: [
					{ value: true, label: "write the archive" },
					{ value: false, label: "cancel" },
				],
				clearOnExit: true,
			});
			if (confirm.kind !== "selected" || !confirm.value) {
				io.out("nothing written\n");
				return 1;
			}
		}
		const bytes = await writeShare(plan, out);
		io.out(`wrote ${out} (${formatBytes(bytes)})\n`);
		return 0;
	} catch (error) {
		io.fail(`cannot share telemetry: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
}

/** `telemetry import <archive>`: exit 0 placed or already present, 1 on a failed verify or a differing or damaged scope. */
export async function runTelemetryImport(argv: ReadonlyArray<string>): Promise<number> {
	const read = readCommand(IMPORT, argv, SHARE_HELP);
	if (typeof read === "number") return read;
	const path = resolve(read.positional[0]);
	try {
		const imported = await importShareArchive(pancodeStateDir(), await readFile(path));
		for (const scope of imported.placed)
			process.stdout.write(`imported ${scope.kind} ${scope.id} to ${scope.directory}\n`);
		for (const scope of imported.existing)
			process.stdout.write(
				scope.damaged !== null
					? `kept the existing ${scope.kind} ${scope.id} at ${scope.directory}, which fails verification: ${scope.damaged}\n`
					: `${scope.identical ? "already imported" : "kept the existing, different"} ${scope.kind} ${scope.id} at ${scope.directory}\n`,
			);
		process.stdout.write(
			`verified ${imported.manifest.scopes.length} scope(s) from ${imported.installId} (${imported.manifest.profile}, PanCode ${imported.manifest.pancodeVersion}); read them with --imported ${imported.installId}\n`,
		);
		return imported.existing.every((scope) => scope.identical) ? 0 : 1;
	} catch (error) {
		printError(`cannot import ${path}: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
}
