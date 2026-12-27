// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolve } from "node:path";
import { pancodeStateDir } from "../core/xdg.js";
import {
	grantTelemetryConsent,
	readTelemetryConsent,
	resolveConsentWorkspace,
	revokeTelemetryConsent,
} from "../domains/telemetry/consent.js";
import { applyTelemetryPrune, DEFAULT_PRUNE_POLICY, planTelemetryPrune } from "../domains/telemetry/retention.js";
import { printError } from "./argv.js";
import { formatBytes } from "./install-presenter.js";
import { readCommand } from "./lib/flags.js";
import { helpRequested, leafSpec } from "./lib/help.js";
import { leaves as telemetryLeaves } from "./specs/telemetry.js";

const HELP = `pancode ${leafSpec(telemetryLeaves, "telemetry consent").usage}
pancode ${leafSpec(telemetryLeaves, "telemetry prune").usage}
pancode ${leafSpec(telemetryLeaves, "telemetry verify").usage}
pancode ${leafSpec(telemetryLeaves, "telemetry doctor").usage}
pancode ${leafSpec(telemetryLeaves, "telemetry quota").usage}
pancode ${leafSpec(telemetryLeaves, "telemetry health").usage}
pancode ${leafSpec(telemetryLeaves, "telemetry runs").usage}

consent records, for this operator, that research content capture may run in a
project (default: the current directory) and everything under it. Capture also
needs telemetry.mode: research and telemetry.research.content: true. The record
lives in PanCode's state directory, never in the project. --revoke deletes
it; content captured before that stays in the sessions that recorded it. --list
shows every consent.

prune lists the telemetry it would remove: journals and their objects past
--days (90) or over --max-gib (1) in total (process journals first, then runs
no kept session references, sessions last, oldest first within each), objects
no record cites, and research content past --research-days (30) or over
--research-max-gib (4). It never touches a live or locked session or run, a
fork parent a kept child reads, or a run a kept journal references, and a
session it cannot fully read keeps its objects. Research content expires
before the records that cite it, which then read as missing.
The run ledger is not a telemetry journal and stays. Nothing
is deleted without --apply, which re-checks each owner first and prints every
file it removed.

verify checks a sealed scope directory (a session, run or process directory under
the telemetry root) with nothing but its own files: every segment and object
bundle.json lists against its size and sha256, the journal hash chain from the
first segment header, and the seal record's head, line count and file lists. It
prints verified, unsealed (live or never sealed) or failed with the first
mismatch, and exits 0 only when the scope verifies, 2 on a usage error. Given a share
archive, it verifies the archive's manifest and every bundle in it the same way.

doctor shows the effective capture mode for the current directory against what
settings request, the research content consent that covers it, the newest
session journal's health through the read model (records, skipped and damaged
lines, gaps, duplicates), and the seal state of every session, run and process
scope: a scope with bundle.json is verified as verify does, any other counts as
unsealed. It exits 1 when a seal fails, the consent store is unreadable or the
newest journal has damaged lines.

quota, health and runs print the DTO ACP's telemetry methods return, read from
the state directory: quota from the readings this host journaled (no provider is
polled), health for this process, runs for the worker runs a session referenced.
`;

async function runPrune(argv: ReadonlyArray<string>): Promise<number> {
	const read = readCommand(leafSpec(telemetryLeaves, "telemetry prune"), argv, HELP);
	if (typeof read === "number") return read;
	const {
		apply,
		days,
		"max-gib": maxGib,
		"research-days": researchDays,
		"research-max-gib": researchMaxGib,
	} = read.flags;
	const policy = {
		...DEFAULT_PRUNE_POLICY,
		...(days !== undefined ? { days: Number(days) } : {}),
		...(maxGib !== undefined ? { maxBytes: Number(maxGib) * 1024 ** 3 } : {}),
		...(researchDays !== undefined ? { researchDays: Number(researchDays) } : {}),
		...(researchMaxGib !== undefined ? { researchMaxBytes: Number(researchMaxGib) * 1024 ** 3 } : {}),
	};
	const stateDir = pancodeStateDir();
	let plan: Awaited<ReturnType<typeof planTelemetryPrune>>;
	try {
		plan = await planTelemetryPrune(stateDir, policy);
	} catch (error) {
		printError(`cannot plan telemetry prune: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
	for (const hold of plan.held) process.stdout.write(`kept ${hold.path} (${hold.reason})\n`);
	const total = plan.remove.reduce((sum, action) => sum + action.bytes, 0);
	if (!apply) {
		for (const action of plan.remove)
			process.stdout.write(`would remove ${action.path} (${formatBytes(action.bytes)}, ${action.reason})\n`);
		process.stdout.write(
			`dry run: ${plan.remove.length} file(s), ${formatBytes(total)} of ${formatBytes(plan.standardBytes)} standard and ${formatBytes(plan.researchBytes)} research telemetry; nothing removed (pass --apply)\n`,
		);
		return 0;
	}
	const result = await applyTelemetryPrune(plan);
	for (const action of result.removed)
		process.stdout.write(`removed ${action.path} (${formatBytes(action.bytes)}, ${action.reason})\n`);
	for (const skipped of result.skipped) process.stdout.write(`skipped ${skipped.path} (${skipped.reason})\n`);
	const removed = result.removed.reduce((sum, action) => sum + action.bytes, 0);
	process.stdout.write(
		`removed ${result.removed.length} file(s), ${formatBytes(removed)}; skipped ${result.skipped.length}\n`,
	);
	return 0;
}

function runConsent(argv: ReadonlyArray<string>): number {
	const read = readCommand(leafSpec(telemetryLeaves, "telemetry consent"), argv, HELP);
	if (typeof read === "number") return read;
	const { project: requested = process.cwd(), revoke, list } = read.flags;
	const stateDir = pancodeStateDir();
	if (list) {
		const read = readTelemetryConsent(stateDir);
		if (read.error) {
			printError(`telemetry consent store is unreadable: ${read.error}`);
			return 1;
		}
		if (read.entries.length === 0) process.stdout.write("no project has research content consent\n");
		for (const entry of read.entries)
			process.stdout.write(
				`${entry.workspace}  granted ${entry.grantedAt} by ${entry.grantedBy.user}@${entry.grantedBy.host}\n`,
			);
		return 0;
	}
	let workspace: string;
	try {
		workspace = resolveConsentWorkspace(requested);
	} catch (error) {
		// A project that no longer exists can still be revoked by the path it was granted under.
		if (!revoke) {
			printError(`cannot resolve project ${requested}: ${error instanceof Error ? error.message : String(error)}`);
			return 1;
		}
		workspace = resolve(requested);
	}
	try {
		if (revoke) {
			const removed = revokeTelemetryConsent(stateDir, workspace);
			process.stdout.write(
				removed
					? `revoked research content consent for ${workspace} (granted ${removed.grantedAt} by ${removed.grantedBy.user}@${removed.grantedBy.host}); content already captured stays in the sessions that recorded it\n`
					: `no research content consent is recorded for ${workspace}\n`,
			);
			return 0;
		}
		const granted = grantTelemetryConsent(stateDir, workspace);
		process.stdout.write(
			`${granted.existed ? "research content consent already recorded" : "recorded research content consent"} for ${workspace} (${granted.entry.grantedAt}); capture runs there only with telemetry.mode: research and telemetry.research.content: true\n`,
		);
		return 0;
	} catch (error) {
		printError(`cannot update telemetry consent: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
}

export async function runTelemetryCommand(argv: ReadonlyArray<string>): Promise<number> {
	const [command, ...args] = argv;
	switch (command) {
		// The read model, its folds and the session loader load only for the commands that read through it.
		case "inspect":
		case "calls":
		case "cost":
		case "cache":
		case "timeline":
		case "why-stopped":
		case "explain":
			return (await import("./telemetry-read.js")).runTelemetryReadCommand(command, args);
		case "quota":
		case "health":
		case "runs":
			return (await import("./telemetry-snapshot.js")).runTelemetrySnapshot(command, args, HELP);
		case "consent":
			return runConsent(args);
		case "prune":
			return runPrune(args);
		case "share":
			return (await import("./telemetry-share.js")).runTelemetryShare(args);
		case "import":
			return (await import("./telemetry-share.js")).runTelemetryImport(args);
		case "verify":
			return (await import("./telemetry-verify.js")).runTelemetryVerify(args, HELP);
		case "doctor":
			return (await import("./telemetry-doctor.js")).runTelemetryDoctor(args, HELP);
		case "insights":
			return (await import("./telemetry-insights.js")).runTelemetryInsights(args);
		case "tokens":
			return (await import("./telemetry-tokens.js")).runTelemetryTokens(args);
		case "surfaces":
			return (await import("./telemetry-surfaces.js")).runTelemetrySurfaces(args);
	}
	if (helpRequested(argv)) {
		process.stdout.write(await fullHelp());
		return 0;
	}
	if (command !== undefined && !command.startsWith("-")) printError(`unknown telemetry command: ${command}`);
	process.stderr.write(await fullHelp());
	return 2;
}

async function fullHelp(): Promise<string> {
	const sections = [
		(await import("./telemetry-read.js")).READ_HELP,
		HELP,
		(await import("./telemetry-share.js")).SHARE_HELP,
		(await import("./telemetry-insights.js")).INSIGHTS_HELP,
		(await import("./telemetry-tokens.js")).TOKENS_HELP,
		(await import("./telemetry-surfaces.js")).SURFACES_HELP,
	];
	// Each subcommand's usage block starts after a blank line, not straight under the previous paragraph.
	return `${sections.map((section) => section.trimEnd()).join("\n\n")}\n`;
}
