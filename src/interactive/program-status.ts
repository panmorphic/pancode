// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
/**
 * Program status: the terminal tab PanCode's TUI owns shows whether PanCode is working, idle, or blocked on a
 * permission. The PanCode window is told over its control channel and marks the tab itself, adding how the last turn
 * ended; every other terminal gets OSC 7501.
 *
 * pi-tui sends the support query and writes a status only after the terminal answers it, so a terminal without OSC
 * 7501 gets nothing. PanCode narrows that further. Under a multiplexer (herdr, tmux, screen, Zellij)
 * the multiplexer owns the tab, and over SSH the tab belongs to the client machine, so there the
 * query is not even sent. `PANCODE_PROGRAM_STATUS=0` turns the status off and `=1` skips the query where it is
 * allowed; pi-tui's own `PI_PROGRAM_STATUS` is not honoured. Headless runs, ACP and workers start no TUI, so they
 * never report.
 */

import { selfStateFor } from "../core/agent-self-state.js";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import type { AgentStatusChangedPayload } from "../core/telemetry/live-events.js";
import type { Terminal } from "../engine/tui.js";
import type { LiveSessionActivity } from "../lib/heartbeat/heartbeat.js";
import { isPantermControlAvailable, PANTERM_PANE_ENV, PANTERM_TAB_ENV } from "../lib/panterm/control.js";
import type { PantermTabStatus } from "../lib/panterm/control-types.js";
import { createTabMarkPump } from "../lib/panterm/tab-mark-pump.js";
import { programStatusMode } from "./program-status-policy.js";

/** How long idle must hold before the tab says so, so the gap between turns does not flicker it. */
const IDLE_SETTLE_MS = 250;

interface ProgramStatusReportDeps {
	bus: Pick<TelemetryHub, "subscribe">;
	terminal: Pick<Terminal, "setProgramStatus">;
	/** The session name is the only text sent through OSC 7501. */
	sessionName: () => string | undefined;
	env?: NodeJS.ProcessEnv;
}

interface ProgramStatusReport {
	activity?(activity: LiveSessionActivity): void;
	dispose(): void;
}

/** The tab this PanCode marks: its own in the PanCode window, when the control channel reaches it and status is on. */
export function windowTab(env: NodeJS.ProcessEnv = process.env): string | undefined {
	if (programStatusMode(env) === "off" || !isPantermControlAvailable(env)) return undefined;
	return env[PANTERM_TAB_ENV]?.trim() || undefined;
}

function subscribeStatus(
	bus: ProgramStatusReportDeps["bus"],
	shouldWait: (payload: AgentStatusChangedPayload) => boolean,
	report: (payload: AgentStatusChangedPayload) => void,
	onDispose?: () => void,
): { dispose(): void } {
	let settling: ReturnType<typeof setTimeout> | undefined;
	const unsubscribe = bus.subscribe("agent.status_changed", (payload) => {
		clearTimeout(settling);
		if (!shouldWait(payload)) return report(payload);
		settling = setTimeout(() => report(payload), IDLE_SETTLE_MS);
		settling.unref?.();
	});
	return {
		dispose: () => {
			clearTimeout(settling);
			unsubscribe();
			onDispose?.();
		},
	};
}

/**
 * The mark for this PanCode's tab. A finished turn leaves `done` or `failed` on the tab until the next one starts;
 * a turn the person stopped leaves none, and idle never erases what the turn's end left.
 */
function tabStatusFor(payload: AgentStatusChangedPayload, shown: PantermTabStatus): PantermTabStatus {
	if (payload.phase === "idle") return shown === "working" || shown === "waiting" ? "idle" : shown;
	if (payload.phase === "ended") {
		const reason = payload.metadata?.reason;
		if (reason === "error" || reason === "no_answer" || reason === "generation_guard") return "failed";
		return reason === undefined || reason === "aborted" || reason === "cancelled" ? "idle" : "done";
	}
	return selfStateFor(payload.phase, payload.metadata?.toolName) === "blocked" ? "waiting" : "working";
}

/**
 * Marks this PanCode in the PanCode window's strip (#67). The mark goes on this PanCode's own pane, so a tab of several
 * panes shows each one's state and the window rolls them up to the tab; a window that only marks whole tabs refuses a
 * pane, and from then the tab is marked. One request is in flight at a time, latest wins.
 */
function createWindowTabReport(
	bus: ProgramStatusReportDeps["bus"],
	tabId: string,
	env: NodeJS.ProcessEnv,
): ProgramStatusReport {
	const target = env[PANTERM_PANE_ENV]?.trim() || tabId;
	let wanted: PantermTabStatus = "idle";
	let waitingOn: string | undefined;
	const pump = createTabMarkPump(target, env, { reassertAfterUncertain: true });
	const publish = (): void => pump.set(waitingOn !== undefined ? "waiting" : wanted, waitingOn);
	pump.set("idle");
	const subscription = subscribeStatus(
		bus,
		(payload) => payload.phase === "idle",
		(payload) => {
			const next = tabStatusFor(payload, wanted);
			if (next === wanted) return;
			wanted = next;
			publish();
		},
		// The shell PanCode was started from can live on in this tab.
		() => pump.drain("idle"),
	);
	return {
		...subscription,
		activity(activity) {
			const line = activity.waitingOn?.text;
			if (line === waitingOn) return;
			waitingOn = line;
			// The live card and agent status arrive independently, in either order.
			if (line === undefined && wanted === "waiting") wanted = activity.state === "working" ? "working" : "idle";
			publish();
		},
	};
}

export function createProgramStatusReport(deps: ProgramStatusReportDeps): ProgramStatusReport {
	const tabId = windowTab(deps.env);
	if (tabId !== undefined) return createWindowTabReport(deps.bus, tabId, deps.env ?? process.env);
	if (programStatusMode(deps.env) === "off") return { dispose: () => undefined };
	let reported: string | null = null;
	const report = (state: ReturnType<typeof selfStateFor>): void => {
		const message = deps.sessionName();
		const key = `${state}\0${message ?? ""}`;
		if (key === reported) return;
		reported = key;
		deps.terminal.setProgramStatus({
			state,
			app: "pancode",
			...(state === "blocked" ? { kind: "permission" as const } : {}),
			...(message ? { message } : {}),
		});
	};
	report("idle");
	const stateFor = ({ phase, metadata }: AgentStatusChangedPayload) => selfStateFor(phase, metadata?.toolName);
	return subscribeStatus(
		deps.bus,
		(payload) => stateFor(payload) === "idle",
		(payload) => report(stateFor(payload)),
	);
}
