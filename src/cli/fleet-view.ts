// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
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
import { applyCliDirs } from "./dir-flags.js";
import { fleetInspectionScope, resolveFleetRootId } from "./fleet-project-scope.js";
import { parseCollectiveTarget, resolveAgentLedgerId, runCollectiveView } from "./fleet-view-collective.js";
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
import { type CommandFlags, readCommand } from "./lib/flags.js";
import { leafSpec } from "./lib/help.js";
import { leaves as fleetLeaves } from "./specs/fleet.js";

const VIEW = leafSpec(fleetLeaves, "fleet view");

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

function terminalWidth(): number {
	const columns = process.stdout.columns;
	return typeof columns === "number" && columns >= MIN_WIDTH ? columns : DEFAULT_WIDTH;
}

export async function runFleetView(args: ReadonlyArray<string>): Promise<number> {
	const owner = viewOwner(args);
	const command = readCommand(VIEW, owner ? args.slice(0, -1) : args, HELP);
	if (typeof command === "number") return command;
	const { flags } = command;
	const { follow = false, json = false } = flags;
	const [target] = command.positional;
	applyCliDirs(flags);
	const scope = fleetInspectionScope(flags.all === true);
	if (flags["task-board"]) {
		if (!follow || flags.collective || flags["agents-board"] || !owner || target !== owner.id)
			return fail("the task board follows its opening session");
		return (await import("./fleet-view-tasks.js")).followTaskBoard(owner);
	}
	if (flags["agents-board"]) {
		if (!follow || flags.collective || !owner || target !== owner.id)
			return fail("the agents board follows its opening session");
		return (await import("./fleet-view-agents.js")).followAgentsBoard(owner);
	}
	const collectiveTarget = parseCollectiveTarget(target);
	const requestedCollectiveId = typeof flags.collective === "string" ? flags.collective : collectiveTarget.collectiveId;
	if (flags.collective || collectiveTarget.collectiveId !== undefined) {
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
			follow,
			json,
			width: terminalWidth(),
		});
	}
	// A fleet root names a whole run, not a dispatched one, so it renders as the
	// step index rather than as a run. When an agentives ledger exists for the
	// fleet root, `--follow` follows its whole lines directly.
	if (target.startsWith(FLEET_ROOT_PREFIX)) {
		const root = resolveFleetRootId(target, scope);
		if (!("rootId" in root)) {
			const fallbackLedger = resolveAgentLedgerId(target);
			if ("ledgerId" in fallbackLedger) {
				return runCollectiveView({
					owner,
					ledgerId: fallbackLedger.ledgerId,
					follow,
					json,
					width: terminalWidth(),
				});
			}
			return root.candidates.length === 0
				? fail(`unknown fleet run '${target}' (no record under ${fleetRunsDir()}); run 'pancode fleet list' to list roots`)
				: fail(`fleet root id '${target}' is ambiguous: ${root.candidates.slice(0, 8).join(", ")}`);
		}
		if (follow) {
			const ledgerForRoot = resolveAgentLedgerId(root.rootId);
			if ("ledgerId" in ledgerForRoot) {
				return runCollectiveView({
					owner,
					ledgerId: ledgerForRoot.ledgerId,
					follow: true,
					json,
					width: terminalWidth(),
				});
			}
		}
		const fleetModel = loadFleetRunViewModel(root.rootId, { scope });
		if (fleetModel === null) return fail(`unknown fleet run '${root.rootId}'; run 'pancode fleet list' to list roots`);
		if (json) {
			process.stdout.write(`${JSON.stringify(fleetModel, null, 2)}\n`);
			return 0;
		}
		if (follow) {
			process.stderr.write("pancode fleet view: --follow applies to a run id, not a fleet root; printing the index\n");
		}
		process.stdout.write(`${renderFleetRunView(fleetModel, terminalWidth()).join("\n")}\n`);
		return 0;
	}
	let resolved = resolveRunId(target, scope);
	if (!("runId" in resolved) && resolved.candidates.length === 0 && flags["panterm-lane"]) {
		// Background ledger persistence after run.started can lag tab launch by a moment; retry briefly.
		for (let attempt = 0; attempt < 20; attempt += 1) {
			await new Promise<void>((resolveDelay) => {
				setTimeout(resolveDelay, 100);
			});
			resolved = resolveRunId(target, scope);
			if ("runId" in resolved || resolved.candidates.length > 0) break;
		}
	}
	if (!("runId" in resolved) && target.startsWith(CODE_STEP_PREFIX)) {
		const step = loadCodeStepViewModel(target, scope);
		if (step !== null) {
			if (follow) return fail("a code step has settled; drop --follow");
			if (json) process.stdout.write(`${JSON.stringify(step, null, 2)}\n`);
			else process.stdout.write(`${renderCodeStepView(step, terminalWidth()).join("\n")}\n`);
			return 0;
		}
	}
	if (!("runId" in resolved)) {
		const resolvedLedger = resolveAgentLedgerId(target);
		if ("ledgerId" in resolvedLedger) {
			return runCollectiveView({
				owner,
				ledgerId: resolvedLedger.ledgerId,
				follow,
				json,
				width: terminalWidth(),
			});
		}
		if (resolvedLedger.candidates.length > 0) {
			return fail(`agent ledger id '${target}' is ambiguous: ${resolvedLedger.candidates.slice(0, 8).join(", ")}`);
		}
		return resolved.candidates.length === 0
			? fail(
					`unknown run '${target}' (not in the run ledger under ${pancodeStateDir()}); run 'pancode fleet status' to list runs`,
				)
			: fail(`run id '${target}' is ambiguous: ${resolved.candidates.slice(0, 8).join(", ")}`);
	}
	const runId = resolved.runId;
	if (blindRuns(() => readLedgerSnapshot(null).runs).has(runId)) return fail(`run '${runId}': ${BLIND_RUNS_NOTE}`);
	// A pipe has no alternate screen and no keypresses, so a follow there could neither be read nor quit.
	const interactive = process.stdout.isTTY === true && process.stdin.isTTY === true;
	if (follow && interactive) return followRun(runId, flags, owner ? args.at(-1) : undefined);
	const snapshot = loadRunView(runId, scope);
	if (snapshot === null) return fail(`unknown run '${runId}'; run 'pancode fleet status' to list runs`);
	if (json) {
		process.stdout.write(`${JSON.stringify(snapshot.model, null, 2)}\n`);
		return 0;
	}
	if (follow) {
		process.stderr.write("pancode fleet view: --follow needs an interactive terminal; printing a snapshot\n");
	}
	process.stdout.write(`${renderRunView(snapshot, terminalWidth()).join("\n")}\n`);
	return 0;
}

/**
 * A run is followed in the worker tab's own view, so both look and behave alike. It is a separate built entry and
 * starts as its own process: imported here, its renderers would split the instant shell's Stage 0 chunks (rule6).
 */
function followRun(runId: string, flags: CommandFlags<typeof VIEW>, ownerArg: string | undefined): Promise<number> {
	const args = [
		join(resolvePackageRoot(), "dist", "interactive", "worker-view", "entry.js"),
		runId,
		...(flags.all ? ["--all"] : []),
		...(flags["panterm-lane"] ? [PANTERM_LANE_FLAG] : []),
		...(flags["close-after-run"] ? [PANTERM_CLOSE_AFTER_RUN_FLAG] : []),
		...(flags["parent-tab"] !== undefined ? [PANTERM_PARENT_TAB_FLAG, flags["parent-tab"]] : []),
		...(ownerArg !== undefined ? [ownerArg] : []),
	];
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, args, { stdio: "inherit" });
		child.on("error", reject);
		child.on("exit", (code) => resolve(code ?? 1));
	});
}
