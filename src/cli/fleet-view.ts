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
 * Everything the viewer prints comes from `renderRunView`, a pure function over
 * a `RunViewModel`. `--follow` paints that same output into an alternate screen
 * and re-polls the feed at the monitor tool's `WAIT_POLL_MS` cadence until
 * the feed's terminal line lands; it then stays open until `q`. Without
 * `--follow` the snapshot goes to stdout and the process exits.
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

import { GLYPH } from "../core/glyphs.js";
import { runOutcomeView } from "../core/views/run-lifecycle.js";
import { runSurfaceState, type SurfaceState } from "../core/views/surface-state.js";
import { pancodeStateDir } from "../core/xdg.js";
import { BLIND_RUNS_NOTE, blindRuns } from "../domains/agentives/index.js";
import type { LedgerSnapshot } from "../domains/dispatch/state.js";
import { readLedgerSnapshot } from "../domains/dispatch/state.js";
import type { RunEnvelope } from "../domains/dispatch/types.js";
import { focusPantermTab } from "../lib/panterm/control.js";
import { createLaneAutoClose, type LaneMode, laneSelected, resolveLaneMode } from "../lib/panterm/lane-view.js";
import { createTabMarkPump, type TabMarkPump } from "../lib/panterm/tab-mark-pump.js";
import { pantermTabTitle } from "../lib/panterm/thread-tabs.js";
import { followViewOwner, type ViewOwner, viewOwner } from "../lib/panterm/view-owner.js";
import { applyCliDirs } from "./dir-flags.js";
import { fleetInspectionScope, resolveFleetRootId } from "./fleet-project-scope.js";
import { parseCollectiveTarget, resolveAgentLedgerId, runCollectiveView } from "./fleet-view-collective.js";
import { DEFAULT_WIDTH, loadRunViewModel, MIN_WIDTH, type RunViewModel, resolveRunId } from "./fleet-view-model.js";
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
import { readCommand } from "./lib/flags.js";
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
  --follow     keep tailing whole lines as they land, then stay open (q exits)
  --all        allow inspection across every project (default: this project)

Without --follow the current snapshot is printed and the command exits.
The transcript comes from <state>/runs/<runId>/feed.jsonl, which the orchestrator
writes when fleet.history.journal is on (the default). A run dispatched with it
off shows its ledger and run record but no transcript.

Given the fleet root id that \`fleet run\` prints (fleet-<hex>), this prints the
run's step index instead: one line per step with its run id and outcome. Pass
one of those run ids back to see that step.
`;

/** Journal poll cadence, matching WAIT_POLL_MS in src/tools/monitor.ts. */
const POLL_MS = 250;
/** Raw-mode Ctrl-C arrives as a byte, not as SIGINT, so the follow loop matches it. */
const QUIT_CTRL_C = String.fromCharCode(3);
const QUIT_ESCAPE = String.fromCharCode(27);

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
	const snapshot = loadRunViewModel(runId, { scope });
	if (snapshot === null) return fail(`unknown run '${runId}'; run 'pancode fleet status' to list runs`);
	if (json) {
		process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
		return 0;
	}

	// A non-TTY stdout has no alternate screen and no keypresses, so --follow
	// there would spin without ever being readable or quittable. Print the
	// snapshot and say why, rather than hanging a pipe.
	if (!follow || process.stdout.isTTY !== true || process.stdin.isTTY !== true) {
		if (follow) {
			process.stderr.write("pancode fleet view: --follow needs an interactive terminal; printing a snapshot\n");
		}
		process.stdout.write(`${renderRunView(snapshot, terminalWidth()).join("\n")}\n`);
		return 0;
	}
	const laneMode = resolveLaneMode(
		{
			pantermLane: flags["panterm-lane"] === true,
			parentTabId: flags["parent-tab"] ?? null,
			closeAfterRun: flags["close-after-run"] === true,
		},
		process.env,
	);
	return followRun(runId, scope, laneMode, owner);
}

function isCleanSuccess(model: RunViewModel): boolean {
	if (!model.terminal) return false;
	if (model.record === undefined) return false;
	if (model.outcome !== "succeeded" && model.outcome !== "completed") return false;
	if (model.gate !== undefined) return false;
	if (model.evidence.startsWith("RUN SEAL FAILED")) return false;
	return true;
}

function laneStatusOf(model: RunViewModel | null): SurfaceState {
	if (model === null) return "failed";
	const view = model.terminal || model.phase === "orphaned" ? runOutcomeView(model.outcome ?? "failed") : "running";
	return runSurfaceState(view, model.needsInput, isCleanSuccess(model));
}

function laneFooterHint(status: SurfaceState, lane: LaneMode): string {
	const panos = lane.parentTabId !== null ? `p to focus Panos ${GLYPH.sep} ` : "";
	const closes = lane.closeAfterRun ? `this tab closes when you leave it ${GLYPH.sep} ` : "";
	switch (status) {
		case "working":
			return `following${GLYPH.ellipsis} ${panos}q to quit`;
		case "waiting":
			return `approval needed in Panos. ${panos}q to quit`;
		case "done":
			return `run finished. ${closes}${panos}q or Enter to close`;
		case "failed":
			return `run failed or needs review. ${closes}${panos}q to close`;
		case "idle":
			return `run canceled. ${closes}${panos}q to close`;
	}
}

/**
 * Alternate-screen follow loop on the PanCode terminal-engine primitives. The
 * component is a plain line source over the same pure renderer the snapshot
 * path uses, so the two surfaces cannot drift.
 */
async function followRun(
	runId: string,
	scope: ReturnType<typeof fleetInspectionScope>,
	laneMode: LaneMode | null,
	owner: ViewOwner | undefined,
): Promise<number> {
	const { PassiveProcessTerminal, TuiAltScreen } = await import("../engine/tui-primitives.js");
	const terminal = new PassiveProcessTerminal();
	const tui = new TuiAltScreen(terminal, undefined, undefined, {
		// #437: confirm copies through a system clipboard tool instead of a bare OSC 52.
		copySelection: (text) =>
			import("../engine/clipboard.js")
				.then(({ copyToSystemClipboard }) => copyToSystemClipboard(text, (sequence) => terminal.write(sequence)))
				.catch(() => "Copy failed: clipboard module did not load"),
	});
	// A follow polls every POLL_MS; runs.json is parsed again only when it changed, so an idle follow stays off the CPU
	// at the 1000-row cap (FL-24).
	let ledger: LedgerSnapshot | null = null;
	const rows = (): ReadonlyArray<RunEnvelope> => {
		ledger = readLedgerSnapshot(ledger);
		return ledger.runs;
	};
	let model = loadRunViewModel(runId, { scope, ledger: rows });
	let following = model?.terminal !== true;
	let currentLaneStatus: SurfaceState = laneStatusOf(model);

	const view = {
		render(width: number): string[] {
			if (model === null) return [`run ${runId} left the ledger.`];
			const lines = renderRunView(model, width);
			lines.push("");
			lines.push(
				laneMode !== null
					? laneFooterHint(currentLaneStatus, laneMode)
					: following
						? `following${GLYPH.ellipsis} q to quit`
						: "run finished. q to quit",
			);
			return lines;
		},
		invalidate(): void {},
	};
	tui.addChild(view);

	return await new Promise<number>((resolve) => {
		let settled = false;
		let lastEmittedTitle: string | null = null;
		let wasAwaitingApproval = false;
		const tabMarkPump: TabMarkPump | null =
			laneMode !== null ? createTabMarkPump(laneMode.selfId, process.env, { reassertAfterUncertain: true }) : null;

		const emitTitle = (): void => {
			if (laneMode === null) return;
			const nextTitle = pantermTabTitle(model?.task || "Worker view");
			if (nextTitle.length === 0 || nextTitle === lastEmittedTitle) return;
			lastEmittedTitle = nextTitle;
			terminal.write(`\u001B]0;${nextTitle}\u0007`);
		};

		const focusParentIfSelected = (): void => {
			if (laneMode === null || laneMode.parentTabId === null) return;
			const parentTabId = laneMode.parentTabId;
			void laneSelected(laneMode.selfId).then((selected) => {
				if (selected && !settled) void focusPantermTab(parentTabId);
			});
		};

		/** Ended, or gone from the ledger: either way nothing more will show here. */
		const runEnded = (): boolean => model === null || model.terminal;

		const autoClose = createLaneAutoClose(laneMode, runEnded, () => finish());

		const syncLaneState = (): void => {
			if (laneMode === null) return;
			const nextStatus = laneStatusOf(model);
			currentLaneStatus = nextStatus;
			emitTitle();
			// Best effort: a window that does not answer leaves the tab unmarked, never the view broken.
			tabMarkPump?.set(nextStatus);
			if (nextStatus === "waiting" && !wasAwaitingApproval) {
				wasAwaitingApproval = true;
				focusParentIfSelected();
			} else if (nextStatus !== "waiting") {
				wasAwaitingApproval = false;
			}
			if (runEnded()) autoClose.schedule();
			else autoClose.cancel();
		};

		const timer = setInterval(() => {
			model = loadRunViewModel(runId, { scope, ledger: rows });
			if (model?.terminal === true) following = false;
			syncLaneState();
			tui.requestRender();
		}, POLL_MS);

		const finish = (): void => {
			if (settled) return;
			settled = true;
			clearInterval(timer);
			stopOwner();
			autoClose.stop();
			tabMarkPump?.stop();
			removeInput();
			tui.stop();
			resolve(0);
		};

		const removeInput = tui.addInputListener((data: string) => {
			// The terminal is in raw mode, so Ctrl-C arrives as a byte rather than
			// as SIGINT and has to be honored here.
			if (data === "q" || data === QUIT_CTRL_C || data === QUIT_ESCAPE) {
				finish();
				return { consume: true };
			}
			if (laneMode !== null) {
				if ((data === "\r" || data === "\n") && currentLaneStatus === "done") {
					finish();
					return { consume: true };
				}
				if ((data === "p" || data === "P") && laneMode.parentTabId !== null) {
					void focusPantermTab(laneMode.parentTabId).catch(() => {});
					return { consume: true };
				}
			}
			return undefined;
		});

		const stopOwner = followViewOwner(owner, finish);
		tui.start();
		syncLaneState();
		tui.requestRender();
	});
}
