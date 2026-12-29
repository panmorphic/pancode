// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
/**
 * What PanCode's footer says: the session's facts as the words of `stone.ts` and, opened, of `open-stone.ts`, each in
 * the one place it has there. The left end holds the most urgent thing PanCode has to say while there is one.
 */

import { formatCount } from "../../core/format-time.js";
import { LONG_TOOL_DURATION_MS, tierPolicy } from "../../core/presentation-tier.js";
import { renderCalls } from "../../core/telemetry/render.js";
import { terminalBackground } from "../../core/terminal-background.js";
import { asciiOnly, colorDepth, screenReaderMode } from "../../core/terminal-preferences.js";
import { ToolNames } from "../../core/tool-names.js";
import { describeMissing } from "../../domains/install/setup-status.js";
import { autonomyModeReadout, autonomyWindowReadout } from "../../domains/safety/autonomy-readout.js";
import { taskBoardCounts } from "../../domains/session/task-board.js";
import { getKeybindings, stripTerminalSequences } from "../../engine/tui.js";
import { describeCallAction, sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import { redactSecretString } from "../../lib/secrets/redaction.js";
import { tokensPerSecondText } from "../../session-control/assistant-generation-timing.js";
import { rowNeedsInput } from "../activity-marks.js";
import { contextActivityWords } from "../context-activity.js";
import type { DispatchBoardRow } from "../dispatch-row-model.js";
import { ACTIVE_DISPATCH_STATUSES } from "../footer-panel.js";
import { actionKeyLabel, formatKeyLabel } from "../keybinding-manager.js";
import { continuousMotionAllowed, MOTION_FLOW_MS } from "../motion.js";
import { routeWeeklyQuota } from "../quota-view.js";
import type { AgentStatus } from "../status/index.js";
import { GLYPH } from "../theme/index.js";
import { modelNames } from "../theme/labels.js";
import { drawOpenStone, LEAST_OPEN_ROWS, type OpenStoneFacts } from "../theme/open-stone.js";
import { cut, drawStone, type StoneAsk, type StoneColours, type StoneFacts } from "../theme/stone.js";
import { approvalWaitWords, dockedWorkerApprovalRun } from "../worker-activity.js";
import type { ContextOccupancyFacts } from "./context-rail.js";
import type { FooterDashboardRenderState } from "./dashboard.js";
import { extensionFactLine } from "./extension-facts.js";
import type { Notification } from "./notifications.js";

/** A yolo window with less than this left is nearly used up. */
const WINDOW_ENDING_MS = 5 * 60_000;
/** The header, the input box and the least of the chat above the opened footer, and the width its words need. */
const ROWS_ABOVE = 9;
const LEAST_OPEN_COLS = 60;
/** The first of several statuses, cut so that 80 columns still say how many more there are. */
const SHORT_STATUS = 20;

const cleanCache = new Map<string, string>();
const clean = (value: string): string => {
	const hit = cleanCache.get(value);
	if (hit !== undefined) return hit;
	const sanitized = sanitizeCallTargetText(redactSecretString(value));
	if (cleanCache.size >= 64) cleanCache.clear();
	cleanCache.set(value, sanitized);
	return sanitized;
};

function isMainBusy(status: AgentStatus): boolean {
	return status.phase !== "idle" && status.phase !== "ended";
}

function contextOccupancyFrom(
	state: FooterDashboardRenderState,
): Pick<ContextOccupancyFacts, "used" | "contextWindow"> {
	const ledger = state.context.ledger;
	const hasLedgerTotal = ledger != null && (ledger.usedTokens > 0 || state.context.used !== null);
	return {
		used: hasLedgerTotal ? ledger.usedTokens : state.context.used,
		contextWindow: ledger && ledger.contextWindow > 0 ? ledger.contextWindow : state.context.contextWindow,
	};
}

function newestFirst(notices: ReadonlyArray<Notification>): Notification[] {
	return [...notices].sort((a, b) => b.addedAt - a.addedAt);
}

/** The folders before a file's name. */
const FOLDERS = /(?<![^\s("'`])(?:~|\.{1,2}|[A-Za-z]:)?(?:[/\\][^\s/\\:;,"'`()]+)+[/\\](?=[^\s/\\])/gu;

/**
 * A notice from its whole text down to its first clause, without its tag and the folders of a file; the command or the
 * file it leads with says enough where not even that clause fits. The opened footer has it in full.
 */
function noticeForms(notice: Notification | undefined): string[] {
	const whole = (notice?.text ?? "").replace(/^\s*\[[^\]/]+\]\s*/u, "").replace(FOLDERS, "");
	const clauses = [...whole.matchAll(/; |\. | · /gu)].map(({ index }) => whole.slice(0, index)).reverse();
	const command = /^\/\S+ \S+/u.exec(whole)?.[0] ?? "";
	const file = /^([\w.-]+\.\w+)[:\d]*: /u.exec(whole)?.[1];
	return [whole, ...clauses, command, file ? `check ${file}` : ""];
}

/** The time of a turn in words: `42 s`, `3 min 05 s`, `1 h 05 min`. */
function turnClock(ms: number): string {
	const seconds = Math.floor(Math.max(0, ms) / 1000);
	const minutes = Math.floor(seconds / 60);
	const two = (value: number): string => String(value).padStart(2, "0");
	if (minutes === 0) return `${seconds} s`;
	return minutes < 60
		? `${minutes} min ${two(seconds % 60)} s`
		: `${Math.floor(minutes / 60)} h ${two(minutes % 60)} min`;
}

/** What keeps the next prompt from an answer. */
function routeFault(state: FooterDashboardRenderState): string | null {
	const { readiness, status } = state;
	if (readiness?.missing !== undefined) return clean(describeMissing(readiness.missing, { inSession: true }).sentence);
	if (readiness && !readiness.available) {
		const why = clean(readiness.reason).trim();
		return why ? `route unavailable: ${why}` : "route unavailable";
	}
	if (readiness?.health === "down") return `cannot reach ${clean(readiness.connectionId)}`;
	const failed = status.phase === "ended" && status.summary?.stopReason === "error";
	return !isMainBusy(status) && (failed || readiness?.lastStop === "error") ? "last turn failed" : null;
}

/** What a key just pressed waits for: a second Ctrl+C, the leader's next key, or dictation. */
function pendingKey(state: FooterDashboardRenderState): string | null {
	const { shutdownArmed, leaderArmed, voice } = state.session;
	if (shutdownArmed) return typeof shutdownArmed === "string" ? shutdownArmed : "Ctrl+C again to quit";
	if (voice) {
		if (voice.phase === "listening") return `Listening, ${clean(voice.stopLabel)} inserts`;
		return voice.phase === "preparing" ? clean(voice.detail ?? "Preparing voice") : "Transcribing";
	}
	if (!leaderArmed) return null;
	const leader = formatKeyLabel(getKeybindings().getKeys("pancode.leader")[0], "");
	return `${leader} then a key`.trim();
}

/** What owns the turn, with a shorter reading for a narrow wing. */
function activityWords(state: FooterDashboardRenderState, workers: number, ask: StoneAsk | null): readonly string[] {
	const { status, session } = state;
	const { phase, retry, activeTools = [] } = status;
	if (phase === "cancelling") return ["Stopping"];
	const current = phase === "stuck" ? status.resumePhase : phase;
	if (ask || current === "tool_blocked" || status.humanWaitSince !== undefined) return ["Waiting for you", "Waiting"];
	switch (current) {
		case "idle":
		case "ended":
			return ["Your turn"];
		case "preparing":
			return [status.preparingSubmission ? "Preparing your message" : "Preparing next step", "Preparing"];
		case "waiting_model": {
			const model = status.modelRequest?.modelId ?? session.modelId;
			const wait = phase === "stuck" ? "No reply from" : "Waiting for";
			return [`${wait} ${model ? clean(modelNames(model)[0] ?? model) : "the model"}`, `${wait} model`, "Model wait"];
		}
		case "thinking":
		case "writing":
			if (phase === "stuck") return ["Waiting for output", "Waiting"];
			if (status.preparingToolCall) return ["Preparing a tool call", "Preparing tool", "Tool prep"];
			return [current === "thinking" ? "Thinking" : "Writing"];
		case "tool_running": {
			if (status.tool?.toolName === ToolNames.AskUser || activeTools.some((call) => call.toolName === ToolNames.AskUser))
				return ["Waiting for you", "Waiting"];
			const calls = activeTools.filter((call) => !call.judging);
			if (calls.length > 1) return [`Running ${calls.length} tools`, `${calls.length} tools`];
			const call = calls[0] ?? status.tool ?? activeTools[0];
			if (!call) return ["Running a tool"];
			const name = clean(call.toolName);
			if (call.judging) return [`Checking permission for ${name}`, "Checking permission", "Safety check"];
			if (call.toolName === ToolNames.Dispatch && workers) {
				const queued = state.dispatchRows.filter((row) => row.status === "enqueued" && !row.plan).length;
				if (queued) return [`${workers - queued} running, ${queued} queued`, `${queued} queued`];
				return [`Waiting for ${workers} worker${workers === 1 ? "" : "s"}`, `Workers: ${workers}`];
			}
			if (phase === "stuck") return [`${name} silent`, "No tool output"];
			const target = clean(call.target);
			const verb =
				call.toolName === ToolNames.Verify && target !== "checks"
					? "checking"
					: describeCallAction(call.toolName, undefined)?.verb;
			if (!verb || !target || target === name) return [`Running ${name}`, name];
			const action = verb.charAt(0).toUpperCase() + verb.slice(1);
			return [`${action} ${target}`, `Running ${name}`, action];
		}
		case "compacting":
			return ["Compacting context", "Compacting"];
		case "retrying":
			if (retry?.onProviderWait) return ["Waiting for provider", "Provider wait"];
			return retry
				? [`Retrying ${retry.attempt - (retry.providerWaits ?? 0)} of ${retry.maxAttempts}`, "Retrying"]
				: ["Retrying"];
		default:
			return ["Waiting"];
	}
}

/** The operator reads older text while new text arrives below; the key that returns stands beside it. */
function scrolledWords(): readonly string[] {
	const key = actionKeyLabel("tui.altScreen.bottom");
	return key === null ? ["scrolled up"] : [`scrolled up, ${key} returns`, `${key} returns`, `${GLYPH.down} ${key}`];
}

/** Every extension's status, then fewer and how many more there are; a long first one is cut to leave room for that. */
function statusForms({ extensionFacts = [] }: FooterDashboardRenderState): string[] {
	const lines = extensionFacts.map(extensionFactLine).filter(Boolean);
	const [first = "", ...others] = lines;
	if (others.length === 0) return lines;
	const row = (...parts: string[]): string => parts.join(` ${GLYPH.sep} `);
	return [
		row(...lines),
		...others.map((_, at) => row(...lines.slice(0, others.length - at), `+${at + 1} more`)),
		row(cut(first, SHORT_STATUS), `+${others.length} more`),
	];
}

/**
 * The one thing said at the left end, the most urgent first; null leaves it to the tasks. The opened footer has the
 * tasks and the week elsewhere and the loops there, which only a warning, an error or what is under way displaces.
 */
function leftNotice(state: FooterDashboardRenderState, hasTasks: boolean, opened: boolean): StoneFacts["notice"] {
	const say = (words: string | readonly string[] | null | undefined, alarm = false): StoneFacts["notice"] => {
		const forms = (typeof words === "string" ? [words] : (words ?? []))
			.map((text) => clean(stripTerminalSequences(text)).split("\n")[0]?.trim() ?? "")
			.filter(Boolean);
		return forms.length > 0 ? { forms, alarm } : null;
	};
	const live = newestFirst(state.notices);
	const weekly = state.quotaRoute ? routeWeeklyQuota(state.quotaRoute, state.quota ?? []) : null;
	const weekSaid = opened && weekly?.used != null;
	const urgent =
		say(pendingKey(state)) ??
		say(noticeForms(live.find((entry) => entry.level === "error")), true) ??
		say(routeFault(state), true) ??
		say(weekly?.severity === "critical" && !weekSaid ? weekly.label : null, true);
	if (urgent || (!opened && tierPolicy().footerRows === 1)) return urgent;
	const operation = state.agent.contextActivity;
	const passes = (entry: Notification): boolean =>
		entry.presentation === "setting" || tierPolicy().noticeFloor === "info";
	const passing =
		say(state.silenceNotes) ??
		say(state.scrolledAway ? scrolledWords() : null) ??
		say(noticeForms(live.find((entry) => entry.level === "warning") ?? (opened ? undefined : live.find(passes)))) ??
		say(operation && operation.completedAtMs === null ? contextActivityWords(operation) : null);
	// A waiting update and an extension's own line stand there for good, so the tasks come before them.
	if (passing !== null || hasTasks || opened) return passing;
	return say(state.updateHint) ?? say(state.workspaceLine) ?? say(statusForms(state));
}

/** The yolo cap that is nearly used up or that the window has paused, and what yolo runs without. */
function yoloFacts(state: FooterDashboardRenderState): NonNullable<StoneFacts["yolo"]> & { paused: boolean } {
	const window = state.session.autonomyWindow;
	const { word, tone } = autonomyModeReadout({
		confinement: state.session.yoloConfinement,
		osSandbox: window?.osSandbox,
		narrow: true,
		dot: "",
	});
	const exposed = tone === "error" || window?.osSandbox === false ? word : null;
	if (!window) return { limit: null, exposed, paused: false };
	// A settled turn's tool count is history once the turn ends.
	const { turn, ...settled } = window;
	const readout = autonomyWindowReadout(isMainBusy(state.status) && turn !== undefined ? window : settled, {
		narrow: true,
		dot: GLYPH.sep,
		resumeHint: "",
	});
	const leftMs =
		window.caps.minutes > 0 ? window.caps.minutes * 60_000 - window.usage.activeMs : Number.POSITIVE_INFINITY;
	const near = readout !== null && !readout.halted && (readout.tone === "warning" || leftMs < WINDOW_ENDING_MS);
	return { limit: near ? readout.text : null, exposed, paused: readout?.halted === true };
}

const PAUSED: StoneAsk = {
	who: "paused",
	wants: "",
	brief: "",
	keys: [{ key: GLYPH.enterKey, long: "continues", short: "continues" }],
};

/** The worker that waits for the operator's answer and has the least time left; one with its card open says so there. */
function workerAsk(state: FooterDashboardRenderState): StoneAsk | null {
	const ends = (row: DispatchBoardRow): number => row.progress?.approvalWindow?.expiresAt ?? Number.POSITIVE_INFINITY;
	const [row] = state.dispatchRows
		.filter((entry) => rowNeedsInput(entry) && dockedWorkerApprovalRun() !== entry.runId)
		.sort((a, b) => ends(a) - ends(b));
	if (row === undefined) return null;
	const words = (room: number): string => approvalWaitWords(row.progress ?? {}, { now: state.now, room });
	const key = actionKeyLabel("pancode.panel.agents") ?? "/fleet";
	return {
		who: clean(row.council?.label ?? row.agentId),
		wants: words(60),
		brief: words(24),
		keys: [{ key, long: "answers", short: "answers" }],
	};
}

const LEVEL_WORDS: Readonly<Record<string, string>> = { off: "no thinking", on: "thinks" };

function runningWork(state: FooterDashboardRenderState) {
	return {
		workers: state.dispatchRows.filter((row) => row.plan === undefined && ACTIVE_DISPATCH_STATUSES.has(row.status)),
		shells: (state.backgroundShells ?? []).filter((shell) => shell.state === "running"),
	};
}

/**
 * The command the turn itself runs; one that is over at once would only flicker. Of several it is the first, so a short
 * one beside it moves no row. A dispatch stands there as its workers.
 */
function turnCommand({ now, status }: FooterDashboardRenderState) {
	const { phase, resumePhase, activeTools = [], tool } = status;
	// A command silent for minutes reads as stuck and still runs.
	if ((phase === "stuck" ? resumePhase : phase) !== "tool_running") return [];
	const call = [...activeTools, tool].find(
		(at) =>
			at && !at.judging && at.toolName !== ToolNames.Dispatch && now - (at.startedAt ?? now) >= LONG_TOOL_DURATION_MS,
	);
	return call ? [{ id: "", command: call.target, startedAt: call.startedAt ?? now }] : [];
}

/** How long the turn at work has run. */
const turnMs = ({ now, status }: FooterDashboardRenderState): number => (status.since > 0 ? now - status.since : 0);

const windowSize = (state: FooterDashboardRenderState): string => {
	const { contextWindow } = contextOccupancyFrom(state);
	return contextWindow ? formatCount(contextWindow).replace(".0", "") : "";
};

/** What Detailed adds to the closed footer; a fact nobody knows is left out. */
function detailRows(state: FooterDashboardRenderState, work: ReturnType<typeof runningWork>): StoneFacts["rows"] {
	const { session, status, telemetry } = state;
	const { used } = contextOccupancyFrom(state);
	const [first] = runningThings(state, work);
	const [loops, every] = lastWords(state) ?? [isMainBusy(status) ? "Nothing else is running" : "Nothing is running", ""];
	const said = (...words: Array<string | false | null>): string => words.filter(Boolean).join(", ");
	const window = windowSize(state);
	return {
		runs: first ? [first.name, first.time] : [loops, every],
		spent: said(
			telemetry.calls && renderCalls(telemetry.calls, "call"),
			telemetry.tokens && `${telemetry.tokens} tokens`,
		),
		route: said(session.connection && clean(session.connection), window !== "" && `window of ${window}`),
		context: said(
			used !== null && `${formatCount(used)} in use`,
			telemetry.cached && `${telemetry.cached} from the cache`,
		),
	};
}

function stoneFacts(
	state: FooterDashboardRenderState,
	work: ReturnType<typeof runningWork>,
	opened: boolean,
): StoneFacts {
	const { status, session, thinking } = state;
	const board = state.agent.taskBoard ? taskBoardCounts(state.agent.taskBoard) : null;
	const tasks = board !== null && board.open > 0 ? { done: board.completed, total: board.total } : null;
	const { used, contextWindow } = contextOccupancyFrom(state);
	const yolo = session.autonomy === "yolo" ? yoloFacts(state) : null;
	const ask = state.ask ?? (yolo?.paused ? PAUSED : workerAsk(state));
	return {
		tasks,
		inbox: state.agent.operatorInboxWaiting ?? 0,
		notice: leftNotice(state, tasks !== null, opened),
		activity: activityWords(state, work.workers.length, ask),
		running: work.workers.length + work.shells.length + (opened ? (state.loops?.length ?? 0) : 0),
		clock: isMainBusy(status) ? turnClock(turnMs(state)) : null,
		ask,
		model: modelNames(session.modelId),
		level: !session.modelId || !thinking || thinking.quiet ? "" : (LEVEL_WORDS[thinking.label] ?? thinking.label),
		autonomy: session.modelId ? "asks first" : "",
		yolo,
		used: used === null || !contextWindow ? null : Math.min(1, used / contextWindow),
		rows: !opened && tierPolicy().provenance ? detailRows(state, work) : null,
	};
}

export function footerFacts(state: FooterDashboardRenderState): StoneFacts {
	return stoneFacts(state, runningWork(state), false);
}

/** What Up and Down go through in the opened footer. */
export interface FooterChoice {
	readonly kind: "tasks" | "worker" | "shell" | "loop";
	readonly id: string;
}

/** The turn's own command, workers and shells: the one that waits for the operator first, then the newest. */
function runningThings(
	state: FooterDashboardRenderState,
	work: ReturnType<typeof runningWork>,
): Array<OpenStoneFacts["things"][number] & FooterChoice> {
	const { now } = state;
	const things = [
		...work.workers.map((row) => ({
			id: row.runId,
			name: clean(row.council?.label ?? row.agentId),
			does: clean(row.taskSummary ?? ""),
			kind: "worker" as const,
			waits: rowNeedsInput(row),
			ms: row.status === "enqueued" ? 0 : row.startedAtMs === undefined ? row.elapsedMs : now - row.startedAtMs,
			queued: row.status === "enqueued",
		})),
		...[...turnCommand(state), ...work.shells].map((shell) => ({
			id: shell.id,
			name: clean(shell.command),
			does: "",
			kind: "shell" as const,
			waits: false,
			ms: now - shell.startedAt,
			queued: false,
		})),
	].sort((a, b) => Number(b.waits) - Number(a.waits) || a.ms - b.ms);
	const longest = Math.max(1, isMainBusy(state.status) ? turnMs(state) : 0, ...things.map(({ ms }) => ms));
	return things.map(({ ms, queued, ...thing }) => ({
		...thing,
		time: queued ? "queued" : turnClock(ms),
		share: ms / longest,
	}));
}

/** `loop 1 of 2, every 5 min: check the build`. */
function chosenLoop(loops: NonNullable<FooterDashboardRenderState["loops"]>, at: number): string {
	const spec = loops[at]?.spec;
	if (spec === undefined) return "";
	const { runner } = spec;
	const does = runner.kind === "main" ? runner.prompt : runner.kind === "command" ? runner.argv.join(" ") : runner.event;
	const which = loops.length === 1 ? "loop" : `loop ${at + 1} of ${loops.length}`;
	return `${which}, every ${turnClock(spec.intervalMs).replace(/ 00 \w+$/u, "")}: ${clean(does)}`;
}

/** The loops and how often they run, `every 5, 30 min`. */
function lastWords({ loops = [] }: FooterDashboardRenderState): OpenStoneFacts["foot"] {
	const every = [...new Set(loops.map(({ spec }) => spec.intervalMs))]
		.sort((a, b) => a - b)
		.map((ms) => turnClock(ms).replace(/ 00 \w+$/u, ""))
		.join(", ")
		.replace(/ (\w+)(?=, \d+ \1(?:,|$))/gu, "");
	return every ? [loops.length === 1 ? "loop" : `${loops.length} loops`, `every ${every}`] : null;
}

export function openFooterFacts(
	state: FooterDashboardRenderState,
	chosenId?: string | null,
): OpenStoneFacts & { choices: FooterChoice[] } {
	const work = runningWork(state);
	const facts = stoneFacts(state, work, true);
	const rate = state.throughput?.tokensPerSecond ?? 0;
	const things = runningThings(state, work);
	const weekly = state.quotaRoute ? routeWeeklyQuota(state.quotaRoute, state.quota ?? []) : null;
	const opens = `${GLYPH.enterKey} opens`;
	const loops = state.loops ?? [];
	// The turn's own command has no id: Esc stops it.
	const choices: FooterChoice[] = [];
	for (const thing of things) if (thing.id !== "") choices.push(thing);
	if (facts.tasks) choices.push({ kind: "tasks", id: "tasks" });
	for (const { id } of loops) choices.push({ kind: "loop", id });
	const chosen = chosenId == null ? undefined : choices.find(({ id }) => id === chosenId);
	const loop = chosen?.kind === "loop" ? loops.findIndex(({ id }) => id === chosen.id) : -1;
	const keys =
		chosen?.kind === "shell" ? ["x stops"] : [`${opens}, x stops`, `${GLYPH.enterKey} open, x stop`, "x stops"];
	return {
		...facts,
		choices,
		...(loop >= 0 ? { notice: null, footChosen: true } : {}),
		...(chosen?.kind === "tasks" ? { tasksKey: opens } : {}),
		things: things.map((thing) => (thing.id === chosen?.id ? { ...thing, keys } : thing)),
		foot: loop >= 0 ? [chosenLoop(loops, loop), "x stops"] : lastWords(state),
		speed: Number.isFinite(rate) && rate > 0 ? tokensPerSecondText(rate, state.throughput?.estimated === true) : null,
		window: windowSize(state),
		week: weekly?.used ?? null,
		cost: state.telemetry.cost,
	};
}

/** The rows a screen gives the opened footer; null where it is too small for it. */
export function openFooterRoom(cols: number, rows: number): number | null {
	const room = Math.min(Math.ceil(rows / 2), rows - ROWS_ABOVE);
	return cols < LEAST_OPEN_COLS || room < LEAST_OPEN_ROWS ? null : room;
}

/** The light crosses the finished part once per flow; without motion it stands. */
export function footerMoves(facts: StoneFacts): boolean {
	return facts.clock !== null && facts.ask === null && (facts.tasks?.done ?? 0) > 0 && continuousMotionAllowed();
}

function footerColours(): StoneColours {
	const depth = colorDepth();
	const shape = !asciiOnly() && !screenReaderMode() && (depth === "truecolor" || depth === "256");
	return { light: terminalBackground() === "light", ground: null, depth, shape };
}

export const renderOpenFooterRows = (facts: OpenStoneFacts, width: number, room: number): string[] =>
	drawOpenStone(facts, width, room, footerColours());

export function renderFooterRows(facts: StoneFacts, now: number, width: number): string[] {
	// It enters and leaves dark, so the start of the next crossing is no jump.
	const glint = footerMoves(facts) ? ((now % MOTION_FLOW_MS) / MOTION_FLOW_MS) * 1.8 - 0.4 : undefined;
	const compact = tierPolicy().footerRows === 1;
	const rows = drawStone(facts, Math.max(1, Math.floor(width)), footerColours(), glint, compact);
	return compact ? rows.slice(1, 2) : rows;
}
