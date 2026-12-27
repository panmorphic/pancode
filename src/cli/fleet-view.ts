// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `pancode fleet view <runId|fleetRootId> [--follow]`.
 *
 * Given a fleet root id it renders a step index instead; see the fleet root
 * index section below for why a root cannot be rendered as a run.
 *
 * A read-only viewer for one dispatched run, built from durable state only:
 * the run ledger envelope, the run's display feed
 * (src/domains/dispatch/run-feed.ts), and the run's sealed record once
 * it settles. It shares no memory with the orchestrator and works over a plain SSH
 * session.
 *
 * Without `--follow` the snapshot goes to stdout, printed by `renderRunView`, a pure function over what
 * `loadRunView` read, and the process exits. `--follow` opens the worker view on the run instead.
 *
 * Trust rules the render obeys:
 *   - The run record is checked through `readRunTrust` before any of
 *     its fields are shown. A record that fails integrity contributes its
 *     failure reason and nothing else.
 *   - Task text is operator-supplied and worker-adjacent, so it is sanitized
 *     and bounded before rendering, per the `DispatchRunIdentity` warning in
 *     src/core/telemetry/live-events.ts. Journal event details cross the same seam and
 *     get the same treatment.
 *
 * Terminal primitives come from src/engine/tui-primitives.ts, never from the
 * src/engine/tui.js barrel, and that is load-bearing. See the header of
 * tui-primitives.ts for why an edge from here to the barrel breaks the Stage 0
 * instant-shell chunk budget.
 */

import { spawn } from "node:child_process";
import { join } from "node:path";
import { resolvePackageRoot } from "../core/package-root.js";
import { pancodeStateDir } from "../core/xdg.js";
import { BLIND_RUNS_NOTE, blindRuns } from "../domains/agentives/index.js";
import { readLedgerSnapshot } from "../domains/dispatch/state.js";
import { PANTERM_CLOSE_AFTER_RUN_FLAG, PANTERM_LANE_FLAG, PANTERM_PARENT_TAB_FLAG } from "../lib/panterm/control.js";
import { viewOwner } from "../lib/panterm/view-owner.js";
import { applyCliDirs, type CliDirs, parseCliDirFlag } from "./dir-flags.js";
import { fleetInspectionScope, resolveFleetRootId } from "./fleet-project-scope.js";
import {
	isCollectiveIdToken,
	parseCollectiveTarget,
	resolveAgentLedgerId,
	runCollectiveView,
} from "./fleet-view-collective.js";
import { DEFAULT_WIDTH, loadRunView, MIN_WIDTH, resolveRunId } from "./fleet-view-model.js";
import { renderRunView } from "./fleet-view-render.js";
import {
	CODE_STEP_PREFIX,
	FLEET_ROOT_PREFIX,
	fleetRunsDir,
	loadCodeStepViewModel,
	loadFleetRunViewModel,
	renderCodeStepView,
	renderFleetRunView,
} from "./fleet-view-root.js";

const HELP = `pancode fleet view <runId|fleetRootId|ledgerId[:collectiveId]> [--follow] [--all]
pancode fleet view <ledgerId> --collective [<collectiveId>] [--follow | --json] [--all]
pancode fleet view <runId|fleetRootId> --json [--all]

Follow one dispatched run from its durable state: the run ledger entry, the
run's display feed, and the run's sealed record once it settles. Or read an
agentives ledger (session id or fleet root id) directly from disk to inspect
collectives, their task graph, seats, attempts, board, verdicts, directives
and grants.

Once the run's seal verifies, the snapshot also names the model the run
requested next to the models the providers reported, the cost with its pricing
provenance, and the label the route settled with.

A code step id (code-...) a fleet root lists shows the step's settled record
and its captured command output.

  --collective [cN]  read collectives from the ledger (optionally filtered to one collective id)
  --json       print the snapshot (or step index, or collective view) as JSON
  --follow     follow the run in the worker view: scroll, expand its task, q to close
  --all        allow inspection across every project (default: this project)

Without --follow the current snapshot is printed and the command exits.
The transcript comes from <state>/runs/<runId>/feed.jsonl, which the orchestrator
writes when fleet.history.journal is on (the default). A run dispatched with it
off shows its ledger and run record but no transcript.

Given the fleet root id that \`fleet run\` prints (fleet-<hex>), this prints the
run's step index instead: one line per step with its run id and outcome. Pass
one of those run ids back to see that step.
`;

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

function fail(message: string): number {
	process.stderr.write(`pancode fleet view: ${message}\n`);
	return 2;
}

interface ParsedViewArgs {
	runId?: string;
	taskBoard?: true;
	agentsBoard?: true;
	collective: boolean;
	collectiveId?: string;
	dirs?: CliDirs;
	follow: boolean;
	all: boolean;
	json: boolean;
	help: boolean;
	pantermLane: boolean;
	closeAfterRun: boolean;
	parentTabId?: string;
}

function parseViewArgs(args: ReadonlyArray<string>): ParsedViewArgs | string {
	const parsed: ParsedViewArgs = {
		collective: false,
		follow: false,
		all: false,
		json: false,
		help: false,
		pantermLane: false,
		closeAfterRun: false,
	};
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg === undefined) continue;
		if (arg === "--task-board") {
			parsed.taskBoard = true;
			continue;
		}
		if (arg === "--agents-board") {
			parsed.agentsBoard = true;
			continue;
		}
		if (arg === "--collective") {
			parsed.collective = true;
			const next = args[i + 1];
			if (next !== undefined && isCollectiveIdToken(next)) {
				parsed.collectiveId = next;
				i += 1;
			}
			continue;
		}
		if (arg === "--follow") {
			parsed.follow = true;
			continue;
		}
		if (arg === "--json") {
			parsed.json = true;
			continue;
		}
		if (arg === "--all") {
			parsed.all = true;
			continue;
		}
		if (arg === PANTERM_LANE_FLAG) {
			parsed.pantermLane = true;
			continue;
		}
		if (arg === PANTERM_CLOSE_AFTER_RUN_FLAG) {
			parsed.closeAfterRun = true;
			continue;
		}
		if (arg === PANTERM_PARENT_TAB_FLAG) {
			const next = args[i + 1];
			if (next === undefined || next.length === 0 || next.startsWith("-")) {
				return `${PANTERM_PARENT_TAB_FLAG} requires a tab id`;
			}
			parsed.parentTabId = next;
			i += 1;
			continue;
		}
		const dirFlag = parseCliDirFlag(arg, args[i + 1]);
		if (dirFlag !== null) {
			if (typeof dirFlag === "string") return dirFlag;
			parsed.dirs ??= {};
			parsed.dirs[dirFlag.role] = dirFlag.value;
			i += 1;
			continue;
		}
		if (arg === "--help" || arg === "-h") {
			parsed.help = true;
			continue;
		}
		if (arg.startsWith("-")) return `unknown flag: ${arg}`;
		if (parsed.runId !== undefined) return `unexpected argument: ${arg}`;
		parsed.runId = arg;
	}
	if (parsed.json && parsed.follow) {
		return "--json prints one snapshot; drop --follow";
	}
	return parsed;
}

function terminalWidth(): number {
	const columns = process.stdout.columns;
	return typeof columns === "number" && columns >= MIN_WIDTH ? columns : DEFAULT_WIDTH;
}

export async function runFleetView(args: ReadonlyArray<string>): Promise<number> {
	const owner = viewOwner(args);
	const parsed = parseViewArgs(owner ? args.slice(0, -1) : args);
	if (typeof parsed === "string") {
		process.stderr.write(`pancode fleet view: ${parsed}\n`);
		process.stderr.write(HELP);
		return 2;
	}
	if (parsed.help) {
		process.stdout.write(HELP);
		return 0;
	}
	applyCliDirs(parsed.dirs);
	const scope = fleetInspectionScope(parsed.all);
	if (parsed.runId === undefined) {
		process.stderr.write(HELP);
		return 2;
	}
	if (parsed.taskBoard) {
		if (!parsed.follow || parsed.json || parsed.collective || parsed.agentsBoard || !owner || parsed.runId !== owner.id)
			return fail("the task board follows its opening session");
		return (await import("./fleet-view-tasks.js")).followTaskBoard(owner);
	}
	if (parsed.agentsBoard) {
		if (!parsed.follow || parsed.json || parsed.collective || parsed.taskBoard || !owner || parsed.runId !== owner.id)
			return fail("the agents board follows its opening session");
		return (await import("./fleet-view-agents.js")).followAgentsBoard(owner);
	}
	const collectiveTarget = parseCollectiveTarget(parsed.runId);
	const requestedCollectiveId = parsed.collectiveId ?? collectiveTarget.collectiveId;
	if (parsed.collective || collectiveTarget.collectiveId !== undefined) {
		const resolvedLedger = resolveAgentLedgerId(collectiveTarget.ledgerInput);
		if (!("ledgerId" in resolvedLedger)) {
			return resolvedLedger.candidates.length === 0
				? fail(`unknown agent ledger '${collectiveTarget.ledgerInput}' (none under ${pancodeStateDir()}/agentives)`)
				: fail(
						`agent ledger id '${collectiveTarget.ledgerInput}' is ambiguous: ${resolvedLedger.candidates.slice(0, 8).join(", ")}`,
					);
		}
		return runCollectiveView({
			owner,
			ledgerId: resolvedLedger.ledgerId,
			...(requestedCollectiveId !== undefined ? { collectiveId: requestedCollectiveId } : {}),
			follow: parsed.follow,
			json: parsed.json,
			width: terminalWidth(),
		});
	}
	// A fleet root names a whole run, not a dispatched one, so it renders as the
	// step index rather than as a run. When an agentives ledger exists for the
	// fleet root, `--follow` follows its whole lines directly.
	if (parsed.runId.startsWith(FLEET_ROOT_PREFIX)) {
		const root = resolveFleetRootId(parsed.runId, scope);
		if (!("rootId" in root)) {
			const fallbackLedger = resolveAgentLedgerId(parsed.runId);
			if ("ledgerId" in fallbackLedger) {
				return runCollectiveView({
					owner,
					ledgerId: fallbackLedger.ledgerId,
					follow: parsed.follow,
					json: parsed.json,
					width: terminalWidth(),
				});
			}
			return root.candidates.length === 0
				? fail(
						`unknown fleet run '${parsed.runId}' (no record under ${fleetRunsDir()}); run 'pancode fleet list' to list roots`,
					)
				: fail(`fleet root id '${parsed.runId}' is ambiguous: ${root.candidates.slice(0, 8).join(", ")}`);
		}
		if (parsed.follow) {
			const ledgerForRoot = resolveAgentLedgerId(root.rootId);
			if ("ledgerId" in ledgerForRoot) {
				return runCollectiveView({
					owner,
					ledgerId: ledgerForRoot.ledgerId,
					follow: true,
					json: parsed.json,
					width: terminalWidth(),
				});
			}
		}
		const fleetModel = loadFleetRunViewModel(root.rootId, { scope });
		if (fleetModel === null) return fail(`unknown fleet run '${root.rootId}'; run 'pancode fleet list' to list roots`);
		if (parsed.json) {
			process.stdout.write(`${JSON.stringify(fleetModel, null, 2)}\n`);
			return 0;
		}
		if (parsed.follow) {
			process.stderr.write("pancode fleet view: --follow applies to a run id, not a fleet root; printing the index\n");
		}
		process.stdout.write(`${renderFleetRunView(fleetModel, terminalWidth()).join("\n")}\n`);
		return 0;
	}
	let resolved = resolveRunId(parsed.runId, scope);
	if (!("runId" in resolved) && resolved.candidates.length === 0 && parsed.pantermLane) {
		// Background ledger persistence after run.started can lag tab launch by a moment; retry briefly.
		for (let attempt = 0; attempt < 20; attempt += 1) {
			await new Promise<void>((resolveDelay) => {
				setTimeout(resolveDelay, 100);
			});
			resolved = resolveRunId(parsed.runId, scope);
			if ("runId" in resolved || resolved.candidates.length > 0) break;
		}
	}
	if (!("runId" in resolved) && parsed.runId.startsWith(CODE_STEP_PREFIX)) {
		const step = loadCodeStepViewModel(parsed.runId, scope);
		if (step !== null) {
			if (parsed.follow) return fail("a code step has settled; drop --follow");
			if (parsed.json) process.stdout.write(`${JSON.stringify(step, null, 2)}\n`);
			else process.stdout.write(`${renderCodeStepView(step, terminalWidth()).join("\n")}\n`);
			return 0;
		}
	}
	if (!("runId" in resolved)) {
		const resolvedLedger = resolveAgentLedgerId(parsed.runId);
		if ("ledgerId" in resolvedLedger) {
			return runCollectiveView({
				owner,
				ledgerId: resolvedLedger.ledgerId,
				follow: parsed.follow,
				json: parsed.json,
				width: terminalWidth(),
			});
		}
		if (resolvedLedger.candidates.length > 0) {
			return fail(`agent ledger id '${parsed.runId}' is ambiguous: ${resolvedLedger.candidates.slice(0, 8).join(", ")}`);
		}
		return resolved.candidates.length === 0
			? fail(
					`unknown run '${parsed.runId}' (not in the run ledger under ${pancodeStateDir()}); run 'pancode fleet status' to list runs`,
				)
			: fail(`run id '${parsed.runId}' is ambiguous: ${resolved.candidates.slice(0, 8).join(", ")}`);
	}
	const runId = resolved.runId;
	if (blindRuns(() => readLedgerSnapshot(null).runs).has(runId)) return fail(`run '${runId}': ${BLIND_RUNS_NOTE}`);
	// A pipe has no alternate screen and no keypresses, so a follow there could neither be read nor quit.
	const interactive = process.stdout.isTTY === true && process.stdin.isTTY === true;
	if (parsed.follow && interactive) return followRun(runId, parsed, owner ? args.at(-1) : undefined);
	const snapshot = loadRunView(runId, scope);
	if (snapshot === null) return fail(`unknown run '${runId}'; run 'pancode fleet status' to list runs`);
	if (parsed.json) {
		process.stdout.write(`${JSON.stringify(snapshot.model, null, 2)}\n`);
		return 0;
	}
	if (parsed.follow) {
		process.stderr.write("pancode fleet view: --follow needs an interactive terminal; printing a snapshot\n");
	}
	process.stdout.write(`${renderRunView(snapshot, terminalWidth()).join("\n")}\n`);
	return 0;
}

/**
 * A run is followed in the worker tab's own view, so both look and behave alike. It is a separate built entry and
 * starts as its own process: imported here, its renderers would split the instant shell's Stage 0 chunks (rule6).
 */
function followRun(runId: string, parsed: ParsedViewArgs, ownerArg: string | undefined): Promise<number> {
	const args = [
		join(resolvePackageRoot(), "dist", "interactive", "worker-view", "entry.js"),
		runId,
		...(parsed.all ? ["--all"] : []),
		...(parsed.pantermLane ? [PANTERM_LANE_FLAG] : []),
		...(parsed.closeAfterRun ? [PANTERM_CLOSE_AFTER_RUN_FLAG] : []),
		...(parsed.parentTabId !== undefined ? [PANTERM_PARENT_TAB_FLAG, parsed.parentTabId] : []),
		...(ownerArg !== undefined ? [ownerArg] : []),
	];
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, args, { stdio: "inherit" });
		child.on("error", reject);
		child.on("exit", (code) => resolve(code ?? 1));
	});
}
