// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
/**
 * Apply chat events synchronously in arrival order. Only render requests
 * coalesce, first across nested mutations and then on the TUI frame clock.
 */

import { existsSync } from "node:fs";
import { outputLimitCutOffToolCallIds } from "../core/assistant-output.js";
import { CONTEXT_OPERATION_CUSTOM_TYPE, readContextOperation } from "../core/context-operation.js";
import type { HubActivity } from "../core/hub-activity.js";
import { EXTENSION_ACTIVITY, PLUGIN_RESOURCE_USE, packageActivityText } from "../core/hub-activity.js";
import { isHubIdentity } from "../core/hub-identity.js";
import { toolResultPresentationText } from "../core/result-disposition.js";
import { isSkillSurfaceChange, SKILL_SURFACE_ENTRY } from "../core/skill-activation.js";
import { parseQueuedMembers } from "../core/views/steering-format.js";
import { foldWorkingSet } from "../domains/context/working-set/fold.js";
import type {
	BashExecutionEntry,
	CustomEntry,
	MessageEntry,
	ModelChangeEntry,
	ProtectedArtifactEntry,
	SessionEntry,
	ThinkingLevelChangeEntry,
	WorkerRunEntry,
} from "../domains/session/entries.js";
import { BUDGET_BLOCK_ENTRY, OPERATOR_COMMAND_ENTRY, OPERATOR_PAGE_ENTRY } from "../domains/session/entries.js";
import {
	HANDOFF_NOTE_CUSTOM_TYPE,
	HANDOFF_SEED_CUSTOM_TYPE,
	isHandoffNoteData,
	isHandoffSeedData,
} from "../domains/session/handoff.js";
import { stripInjectedPreamble } from "../domains/session/listing-scan.js";
import { foldOpenPoints, formatOpenPointsLine } from "../domains/session/open-points.js";
import { activePath } from "../domains/session/tree/active-path.js";
import { wrapTextWithAnsi } from "../engine/tui.js";
import type { AgentMessage } from "../engine/types.js";
import { hasStructuredToolCall, toolResultSummary } from "../session-control/chat-loop/messages.js";
import type { ChatLoopEvent, MovedRoute, RetryStatusPayload } from "../session-control/chat-loop.js";
import { isNoticeSource, type NoticeSource } from "../session-control/notice-source.js";
import type { RehydrateChatPanelOptions, ReplayToolResult } from "../session-control/session-replay-messages.js";
import {
	extractToolCall,
	extractToolResult,
	extractTurnText,
	makeTextMessage,
	messageFailure,
	messageInterruptClosure,
	payloadObject,
	richMessageFromEntry,
	selectReplayEntries,
	selfNoteText,
	stringifyPreview,
	timestampMillis,
	toolResultContent,
	truncateReplayText,
} from "../session-control/session-replay-messages.js";
import { recordedTurn } from "../session-control/turn-record.js";
import { readWorkerRunResultFactsForReplay } from "../session-control/worker-run-results.js";
import { readAwaySummary, renderAwayBlock } from "./away-summary.js";
import { budgetAlertNotice } from "./bus-notices.js";
import { userRowSpeaker } from "./chat-panel/prompts.js";
import type { ChatPanel, ReplayedRunFacts } from "./chat-panel.js";
import { turnDoubtLine } from "./chat-turn-receipt.js";
import { recordedTurnTimings, renderOperatorCommandRows } from "./command-output.js";
import { showsContextResult } from "./context-operation-view.js";
import { actionKeyLabel } from "./keybinding-manager.js";
import type { StreamIngress } from "./render-trace.js";
import { renderContextOperationResult } from "./renderers/context-operation.js";
import { type NoticeMark, renderNoticeRow, renderTranscriptNotice } from "./renderers/notice.js";
import { renderRetryStatus } from "./renderers/retry-status.js";
import { renderSkillSurfaceRow } from "./renderers/skill-rows.js";
import { renderBashTranscriptExecution, renderToolResultOnly } from "./renderers/tool-execution.js";
import { GLYPH } from "./theme/index.js";
import type { TranscriptDetailPolicy } from "./transcript-detail.js";
import {
	WORKER_SETTLED_ENTRY,
	type WorkerSettledFields,
	workerEntriesFromRunEntries,
	workerSettledFromData,
} from "./worker-replay.js";

/**
 * The panel consumes the derived text and thinking deltas, but reads
 * tool-call formation directly from the raw `message_update` wrapper.
 */
function isTransparentAssistantWrapper(event: ChatLoopEvent): boolean {
	if (event.type !== "message_update") return false;
	const inner = (event as { assistantMessageEvent?: { type?: unknown } }).assistantMessageEvent;
	return (
		inner?.type === "text_start" ||
		inner?.type === "text_delta" ||
		inner?.type === "text_end" ||
		inner?.type === "thinking_start" ||
		inner?.type === "thinking_delta" ||
		inner?.type === "thinking_end"
	);
}

export interface CreateCoalescingChatRendererDeps {
	chatPanel: ChatPanel;
	requestRender: () => void;
	onPanelApplied?: (eventSeq: StreamIngress) => void;
	commitFrame?: (reason?: string) => Promise<unknown>;
}

export interface CoalescingChatRenderer {
	applyEvent(event: ChatLoopEvent, ingress?: StreamIngress): void;
	mutate(mutation: () => void): void;
	reset(mutation: () => void): void;
	/** Await a committed frame containing the latest panel state. */
	flushAndCommit(reason?: string): Promise<void>;
	dispose(): void;
}

export function createCoalescingChatRenderer(deps: CreateCoalescingChatRendererDeps): CoalescingChatRenderer {
	let mutationDepth = 0;
	let transactionNeedsRender = false;
	let disposed = false;

	const transaction = (operation: () => void): void => {
		if (disposed) return;
		mutationDepth += 1;
		try {
			operation();
			transactionNeedsRender = true;
		} finally {
			mutationDepth -= 1;
			if (mutationDepth === 0 && transactionNeedsRender) {
				transactionNeedsRender = false;
				deps.requestRender();
			}
		}
	};

	return {
		applyEvent(event, ingress) {
			if (disposed) return;
			if (isTransparentAssistantWrapper(event)) {
				// Paint the tail before turn settlement can occupy the event loop.
				if (
					event.type === "message_update" &&
					(event.assistantMessageEvent.type === "text_end" || event.assistantMessageEvent.type === "thinking_end") &&
					deps.chatPanel.finishText?.()
				)
					void deps.commitFrame?.("stream-end");
				return;
			}
			transaction(() => {
				deps.chatPanel.applyEvent(event);
				if (ingress !== undefined) deps.onPanelApplied?.(ingress);
			});
		},
		mutate: transaction,
		reset: transaction,
		async flushAndCommit(reason = "final-frame") {
			if (disposed) return;
			deps.chatPanel.finishText?.();
			if (deps.commitFrame) await deps.commitFrame(reason);
			else if (mutationDepth > 0) transactionNeedsRender = true;
			else deps.requestRender();
		},
		dispose() {
			deps.chatPanel.finishText?.();
			disposed = true;
		},
	};
}

function displayReplayToolResult(result: unknown, unbounded = false): unknown {
	const presentationText = toolResultPresentationText(result);
	const content =
		presentationText === null
			? toolResultContent(result, unbounded)
			: [{ type: "text", text: unbounded ? presentationText : truncateReplayText(presentationText) }];
	// Preserve the details record (observation envelope, exec records) so the
	// replayed ledger line carries the same outcome facts as the live one.
	const details = payloadObject(result)?.details;
	return details !== null && details !== undefined && typeof details === "object" ? { content, details } : content;
}

function chatMessageText(entry: MessageEntry): string {
	return extractTurnText(entry.payload);
}

/**
 * What the operator typed for a replayed user turn. The persisted text is the
 * composed prompt (a system-reminder block and any skill preamble ride ahead of
 * the operator's words, as visible text the model receives), and the live
 * transcript only ever showed the typed part. Entries written since the
 * operator text was persisted carry it directly; older entries drop the
 * leading reminder and skill-request scaffolding so a /fork or /resume redraw
 * does not attribute it to the operator (#81).
 */
function replayedUserText(entry: MessageEntry): string {
	const obj = payloadObject(entry.payload);
	if (typeof obj?.displayText === "string" && obj.displayText.length > 0) return obj.displayText;
	if (typeof obj?.operatorText === "string") return obj.operatorText;
	return stripInjectedPreamble(extractTurnText(entry.payload));
}

/** The expected-cold reasons an assistant entry's prompt-cache record carries. */
function persistedColdReasons(entry: MessageEntry): string[] {
	const promptCache = payloadObject(payloadObject(entry.payload)?.promptCache);
	const reasons = promptCache?.expectedColdReasons;
	return Array.isArray(reasons) ? reasons.filter((reason): reason is string => typeof reason === "string") : [];
}

/**
 * Resolve a replayed offload pointer once, when the ledger row becomes a
 * display event. Terminal repaints consume the recorded fact and never touch
 * the filesystem.
 */
function replayResultSummary(result: ReplayToolResult): Record<string, unknown> | undefined {
	const summary = result.resultSummary ?? toolResultSummary(result.result);
	const offloadPath =
		typeof summary.offloadPath === "string" && summary.offloadPath.length > 0 ? summary.offloadPath : null;
	if (offloadPath === null) return result.resultSummary;
	return { ...summary, offloadFileMissing: !existsSync(offloadPath) };
}

/** Middleware reminder severities as notice marks: advice informs, a warning or a hard stop warns. */
function reminderMark(severity: unknown): NoticeMark {
	return severity === "warn" || severity === "hard-block" ? "warning" : "info";
}

function renderBashExecutionEntry(
	entry: BashExecutionEntry,
	width: number,
	detail: TranscriptDetailPolicy,
	unbounded: boolean,
): string[] {
	const normalizedOutput = entry.output.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\s+$/g, "");
	return renderBashTranscriptExecution(
		{
			command: entry.command,
			output: normalizedOutput,
			outputEndsOpen: /\S$/u.test(entry.output),
			running: false,
			exitCode: entry.exitCode,
			cancelled: entry.cancelled,
			truncated: entry.truncated,
			fullOutputPath: entry.fullOutputPath,
			excludeFromContext: entry.excludeFromContext,
		},
		width,
		undefined,
		{ unbounded, detail },
	);
}

function retryStatusFromEntry(entry: CustomEntry): RetryStatusPayload | null {
	const data = payloadObject(entry.data);
	if (!data) return null;
	const rawPhase = data.phase;
	if (
		rawPhase !== "scheduled" &&
		rawPhase !== "waiting" &&
		rawPhase !== "retrying" &&
		rawPhase !== "moved" &&
		rawPhase !== "cancelled" &&
		rawPhase !== "exhausted" &&
		rawPhase !== "recovered"
	) {
		return null;
	}
	const attempt = typeof data.attempt === "number" ? data.attempt : null;
	const maxAttempts = typeof data.maxAttempts === "number" ? data.maxAttempts : null;
	if (attempt === null || maxAttempts === null) return null;
	return {
		phase: rawPhase,
		attempt,
		maxAttempts,
		...(typeof data.errorMessage === "string" && data.errorMessage.length > 0 ? { errorMessage: data.errorMessage } : {}),
		...(typeof data.delayMs === "number" ? { delayMs: data.delayMs } : {}),
		...(typeof data.seconds === "number" ? { seconds: data.seconds } : {}),
		...(typeof data.retryAfterMs === "number" ? { retryAfterMs: data.retryAfterMs } : {}),
		...(typeof data.waitBudgetMs === "number" ? { waitBudgetMs: data.waitBudgetMs } : {}),
		...(typeof data.waitedMs === "number" ? { waitedMs: data.waitedMs } : {}),
		...(movedRouteFrom(data.movedFrom) ? { movedFrom: movedRouteFrom(data.movedFrom) as MovedRoute } : {}),
		...(movedRouteFrom(data.movedTo) ? { movedTo: movedRouteFrom(data.movedTo) as MovedRoute } : {}),
		...(typeof data.movedAborted === "boolean" ? { movedAborted: data.movedAborted } : {}),
		...(typeof data.providerWaits === "number" ? { providerWaits: data.providerWaits } : {}),
		...(data.onProviderWait === true ? { onProviderWait: true } : {}),
	};
}

function isPromptRecompile(entry: SessionEntry | undefined): boolean {
	return entry?.kind === "custom" && entry.customType === "promptRecompiled";
}

function movedRouteFrom(value: unknown): MovedRoute | null {
	const route = payloadObject(value);
	return route && typeof route.connectionId === "string" && typeof route.modelId === "string"
		? { connectionId: route.connectionId, modelId: route.modelId }
		: null;
}

function renderRetryStatusEntry(
	entry: CustomEntry,
	width: number,
	detail: TranscriptDetailPolicy,
	unbounded: boolean,
	terminalRows: number,
): string[] {
	const status = retryStatusFromEntry(entry);
	if (!status) return renderNoticeRow("provider retry", "retry", width);
	return renderRetryStatus(status, width, detail, unbounded, terminalRows);
}

/**
 * Custom entries the replay renders. A custom entry is an extension point: some
 * carry operator-facing text, and the rest are diagnostics the live transcript
 * never shows. `promptRecompiled` is the latter, and replay dumped it as the
 * literal type name plus a JSON blob of hashes in the middle of a resumed
 * conversation, so a fork or resume showed a line the session itself never did.
 * Rendering is opt-in: a known type, or `display: true` from a writer that means
 * the entry to be seen.
 */
function rendersCustomEntry(entry: CustomEntry): boolean {
	if (entry.customType === CONTEXT_OPERATION_CUSTOM_TYPE) {
		// The live card and the resumed one follow one policy, so a resume never shows a block the session did not.
		const operation = readContextOperation(entry.data);
		return operation !== null && showsContextResult(operation);
	}
	if (entry.display === false) return false;
	if (entry.customType === BUDGET_BLOCK_ENTRY) return budgetAlertNotice(entry.data) !== null;
	if (entry.customType === "retryStatus") return true;
	if (entry.customType === SKILL_SURFACE_ENTRY) return isSkillSurfaceChange(entry.data) && entry.data.state !== "loaded";
	if (entry.customType === OPERATOR_COMMAND_ENTRY) return operatorCommandText(entry.data) !== null;
	if (entry.customType === "middlewareReminder") return true;
	if (entry.customType === HANDOFF_SEED_CUSTOM_TYPE || entry.customType === HANDOFF_NOTE_CUSTOM_TYPE) return true;
	return entry.display === true;
}

function renderCustomEntry(
	entry: CustomEntry,
	width: number,
	detail: TranscriptDetailPolicy,
	unbounded: boolean,
	terminalRows: number,
): string[] {
	if (entry.customType === CONTEXT_OPERATION_CUSTOM_TYPE) {
		const operation = readContextOperation(entry.data);
		return operation ? renderContextOperationResult(operation, width) : [];
	}
	if (entry.customType === EXTENSION_ACTIVITY || entry.customType === PLUGIN_RESOURCE_USE) {
		const activity = entry.data as HubActivity | null;
		return activity && isHubIdentity(activity.owner) && typeof activity.kind === "string"
			? renderNoticeRow(packageActivityText(activity), "info", width)
			: [];
	}
	if (entry.customType === BUDGET_BLOCK_ENTRY) {
		const notice = budgetAlertNotice(entry.data);
		return notice
			? renderNoticeRow(notice.text, notice.level === "warn" ? "warning" : "error", width, notice.source)
			: [];
	}
	if (entry.customType === "retryStatus") return renderRetryStatusEntry(entry, width, detail, unbounded, terminalRows);
	if (entry.customType === SKILL_SURFACE_ENTRY && isSkillSurfaceChange(entry.data)) {
		return renderSkillSurfaceRow(entry.data, width);
	}
	const command = entry.customType === OPERATOR_COMMAND_ENTRY ? operatorCommandText(entry.data) : null;
	if (command !== null) return renderOperatorCommandRows(command, width);
	if (entry.customType === OPERATOR_PAGE_ENTRY) {
		const text = payloadObject(entry.data)?.text;
		return typeof text === "string" ? renderNoticeRow(text, "info", width) : [];
	}
	if (entry.customType === HANDOFF_SEED_CUSTOM_TYPE && isHandoffSeedData(entry.data)) {
		return renderNoticeRow(`[handoff] carried from session ${entry.data.fromSessionId}`, "info", width);
	}
	if (entry.customType === HANDOFF_NOTE_CUSTOM_TYPE && isHandoffNoteData(entry.data)) {
		return renderNoticeRow(`[handoff] handed off to session ${entry.data.toSessionId}`, "info", width);
	}
	if (entry.customType === "middlewareReminder") {
		return renderReminderMessageEntry(entry, width, unbounded);
	}
	if (entry.display !== true) return [];
	const body = stringifyPreview(entry.data);
	const suffix = body.length > 0 ? ` ${body}` : "";
	return wrapTextWithAnsi(`custom:${entry.customType}${suffix}`, width);
}

/** The command line an `operatorCommand` entry recorded; null when it holds none. */
function operatorCommandText(data: unknown): string | null {
	const text = payloadObject(data)?.text;
	return typeof text === "string" && text.trim().length > 0 ? text : null;
}

function renderReminderMessageEntry(entry: CustomEntry, width: number, full: boolean): string[] {
	const data = payloadObject(entry.data);
	const message = typeof data?.message === "string" && data.message.length > 0 ? data.message : "middleware reminder";
	const source: NoticeSource = isNoticeSource(data?.source) ? data.source : "reminder";
	return renderTranscriptNotice(message, reminderMark(data?.severity), width, source, full);
}

function renderModelChangeEntry(entry: ModelChangeEntry, width: number): string[] {
	// The same spelling as the line a reply carries and the rail: the provider is only the wire protocol.
	const route = entry.connection
		? `${entry.connection} ${GLYPH.sep} ${entry.modelId}`
		: `${entry.provider}/${entry.modelId}`;
	// A sentence, not a label: `Model mock · mock/judge-model` read as two names and no event.
	return renderNoticeRow(`Now using ${route}`, "info", width);
}

function renderThinkingChangeEntry(entry: ThinkingLevelChangeEntry, width: number): string[] {
	// The words the hint row uses for the same setting; `[thinking] low` was the session record talking.
	return renderNoticeRow(`Thinking effort ${entry.thinkingLevel}`, "info", width);
}

function renderProtectedArtifactEntry(entry: ProtectedArtifactEntry, width: number): string[] {
	const validation =
		entry.artifact.validationCommand === undefined
			? ""
			: ` after ${entry.artifact.validationCommand}${entry.artifact.validationExitCode === undefined ? "" : ` exit ${entry.artifact.validationExitCode}`}`;
	return renderNoticeRow(`[protected] ${entry.artifact.path}${validation}: ${entry.artifact.reason}`, "info", width);
}

/**
 * Rehydrate a chat panel from a persisted session's turn list. The
 * interactive layer calls this after /resume or /fork so the user sees the
 * prior transcript instead of a blank pane; without it, swapping the
 * session contract updated meta but left the visible chat untouched.
 *
 * Replays a structured SessionEntry stream. Bash executions,
 * custom entries, and metadata entries are rendered explicitly. Tool call/result entries are best-effort: when a
 * result can be paired to a prior call id it updates that tool segment,
 * otherwise it falls back to a standalone transcript line.
 *
 * Worker blocks are rebuilt from their `workerRun` entries plus the sealed
 * receipts those entries name, so a resumed session shows the answer a `/run`
 * produced rather than a header with nothing under it. The block is applied
 * through the same panel call the live reducer uses, which is what makes an
 * agent-origin card land under the tool segment that spawned it here too.
 *
 * Callers read turns via `openSession(id).turns()` and pass them in explicitly.
 * The receipt reader is the one thing this touches beyond the panel; it is a
 * parameter with a disk-backed default, and it never throws.
 */
export function rehydrateChatPanelFromTurns(
	chatPanel: ChatPanel,
	turns: ReadonlyArray<SessionEntry>,
	options: RehydrateChatPanelOptions = {},
): void {
	try {
		replayEntries(chatPanel, turns, options);
	} finally {
		chatPanel.replayAt?.(undefined);
	}
}

function replayEntries(
	chatPanel: ChatPanel,
	turns: ReadonlyArray<SessionEntry>,
	options: RehydrateChatPanelOptions,
): void {
	chatPanel.replayRoute?.(options.routeConnection ?? null);
	const pendingToolIds: string[] = [];
	// The calls of replies the output limit cut off; their rows read as not run, as they did live (bt-39 a).
	const cutOffToolIds = new Set<string>();
	let runAssistantMessages: AgentMessage[] = [];
	// What the live receipt measured, recovered from the ledger: the run's
	// duration from its prompt's timestamp to its last answer's, and the reasons
	// its first call recorded for an expected cold prompt cache.
	let runStartedAtMs: number | undefined;
	let runColdReasons: string[] = [];
	let runTurnId: string | undefined;
	const selected = selectReplayEntries(turns, options);
	const runStarts = new Map<string, number>();
	// The operator turn each answer belongs to, which its calls journal under (#434 §11.3).
	const runTurns = new Map<string, string>();
	let userStartedAt: number | undefined;
	let userTurnId: string | undefined;
	const activeEntries = activePath(turns, options.activeLeafTurnId ?? options.uptoTurnId);
	const activeUserIndex = new Map<string, { index: number; before: number }>();
	let promptCount = 0;
	for (const [index, entry] of activeEntries.entries()) {
		if (entry.kind !== "message") continue;
		if (entry.role === "user") {
			activeUserIndex.set(entry.turnId, { index, before: promptCount });
			const payload = payloadObject(entry.payload);
			const queued = payload?.queued;
			if (payload?.synthetic !== true) {
				const members = parseQueuedMembers(payload?.queuedMembers);
				if (members?.length) promptCount += members.filter((member) => userRowSpeaker(member.origin) === "You").length;
				else if (userRowSpeaker(typeof payload?.origin === "string" ? payload.origin : undefined) === "You") promptCount++;
			}
			if (userTurnId === undefined || (queued !== "steer" && queued !== "follow-up")) {
				const at = Date.parse(entry.timestamp);
				userStartedAt = Number.isFinite(at) ? at : undefined;
				userTurnId = entry.turnId;
			}
		} else if (entry.role === "assistant") {
			if (userStartedAt !== undefined) runStarts.set(entry.turnId, userStartedAt);
			if (userTurnId !== undefined) runTurns.set(entry.turnId, userTurnId);
		}
	}

	// The transcript shows the ledger, never the projection: an evicted result
	// still renders its full body here, tagged with the reason it left the
	// model's working set. Folded once over the same active path the replay
	// uses, so a /tree switch cannot tag a row from an abandoned branch.
	const workingSet = foldWorkingSet(turns, options.activeLeafTurnId ?? options.uptoTurnId);
	// One block per assignment, drawn where its first attempt started. Later
	// attempts of the same assignment fold into that block as `↻` rail lines, so
	// a failover replays as the one run it was rather than as two.
	// What a settled run's live stream knew and its receipt does not.
	const settledRuns = new Map<string, WorkerSettledFields>();
	const workerRuns: WorkerRunEntry[] = [];
	const turnDoubts = new Map<string, string>();
	const turnAssessed = new Map<string, "partly_done">();
	for (const entry of selected) {
		if (entry.kind === "workerRun") workerRuns.push(entry);
		const record = recordedTurn(entry);
		if (record) {
			const doubt = turnDoubtLine(record.end.doubts);
			if (doubt !== null) turnDoubts.set(record.turnId, doubt);
			else turnDoubts.delete(record.turnId);
			const lowered =
				(record.end.claim.kind === "none" || record.end.claim.state === "done") &&
				(record.end.assessment.facts.includes("blocked_task") || record.end.assessment.facts.includes("refused_change"));
			if (lowered) turnAssessed.set(record.turnId, "partly_done");
			else turnAssessed.delete(record.turnId);
		}
		if (entry.kind !== "custom" || entry.customType !== WORKER_SETTLED_ENTRY) continue;
		const settled = workerSettledFromData(entry.data);
		if (settled !== null) settledRuns.set(settled.runId, settled);
	}
	const workerStates = workerEntriesFromRunEntries(
		workerRuns,
		options.readWorkerRunResult ?? readWorkerRunResultFactsForReplay,
		settledRuns,
	);
	// When each worker ended, from its start entry and its receipt's duration, so a replayed turn end can say which ran past
	// it as the live one did. A run whose receipt states no duration is left out rather than guessed.
	const workerEnds = new Map<string, number>();
	for (const entry of workerRuns) {
		const state = workerStates.get(entry.assignmentId);
		const startedAtMs = Date.parse(entry.timestamp);
		// The receipt is the assignment's last attempt's, so only that attempt's start dates it.
		if (state?.result === undefined || state.runId !== entry.runId || !Number.isFinite(startedAtMs)) continue;
		const { stillRunning, durationMs } = state.result;
		if (stillRunning === true) workerEnds.set(entry.runId, Number.POSITIVE_INFINITY);
		else if (durationMs !== undefined) workerEnds.set(entry.runId, startedAtMs + durationMs);
	}
	const placedAssignments = new Set<string>();
	// A settled run's duration and operator wait as the live clocks measured them, which ledger rows only approximate.
	const turnTimings = recordedTurnTimings(selected);
	const turnOpenPoints = new Map<string, string>();
	const openPointsKey = actionKeyLabel("pancode.openpoints.open") ?? undefined;
	for (const row of foldOpenPoints(selected)) {
		const line = formatOpenPointsLine(row.items, openPointsKey);
		if (line !== null) turnOpenPoints.set(row.userTurnId, line);
	}
	// A run's settle waits for the next operator row or the end of the replay.
	let pendingSettle: (() => void) | null = null;
	// An attempt the ledger shows being retried reads as it did live: a turn still underway, not a failed one.
	const retriedAttempts = new Set<SessionEntry>();
	const movedRouteMarkers = new Set<SessionEntry>();
	for (const [index, entry] of selected.entries()) {
		const next = selected[index + 1];
		if (entry.kind !== "message" || entry.role !== "assistant") continue;
		// A move files the route change and its recompile between the attempt it stopped and the row that says so.
		let following = next;
		for (let ahead = index + 2; following?.kind === "modelChange" || isPromptRecompile(following); ahead += 1)
			following = selected[ahead];
		if (following?.kind !== "custom") continue;
		const retry = following.customType === "retryStatus" ? retryStatusFromEntry(following) : null;
		if (retry?.phase === "moved") {
			retriedAttempts.add(entry);
			// Its row names the route, as it did live, so the marker beneath the attempt would only say it twice.
			if (next?.kind === "modelChange") movedRouteMarkers.add(next);
		} else if (retry?.phase === "scheduled" && following === next) retriedAttempts.add(entry);
	}
	let replayedThinkingLevel: string | undefined;
	const closePendingToolCalls = (): void => {
		for (const pendingId of pendingToolIds) {
			chatPanel.applyEvent({
				type: "tool_execution_end",
				toolCallId: pendingId,
				toolName: "tool",
				result: "missing result; session ended before the tool completed",
				isError: true,
			});
		}
		pendingToolIds.length = 0;
	};
	const settleReplayedRun = (): void => {
		const settle = pendingSettle;
		pendingSettle = null;
		closePendingToolCalls();
		if (settle !== null) {
			settle();
			return;
		}
		// An interrupted run (e.g. a kill -9 mid-tool or before a terminal assistant row)
		// never emits `agent_end`. Close its open entries and clear any interim receipt so
		// a later turn's settlement cannot reveal a spurious `✓ Done`.
		chatPanel.closeInterruptedReplay?.();
	};
	const scheduleSettle = (timestamp: string, interruptClosure: ReturnType<typeof messageInterruptClosure>): void => {
		const endedAt = Date.parse(timestamp);
		const timing = runTurnId === undefined ? undefined : turnTimings.get(runTurnId);
		const elapsedMs =
			timing?.elapsedMs ??
			(runStartedAtMs !== undefined && Number.isFinite(endedAt) && endedAt >= runStartedAtMs
				? endedAt - runStartedAtMs
				: undefined);
		const replayed: ReplayedRunFacts = {
			...(elapsedMs === undefined ? {} : { elapsedMs }),
			...(Number.isFinite(endedAt) ? { endedAtMs: endedAt } : {}),
			...(runColdReasons.length > 0 ? { coldReasons: [...runColdReasons] } : {}),
		};
		if (workerEnds.size > 0) replayed.workerEnds = workerEnds;
		if (timing?.humanWaitMs !== undefined) replayed.humanWaitMs = timing.humanWaitMs;
		const assessed = timing?.assessed ?? (runTurnId === undefined ? undefined : turnAssessed.get(runTurnId));
		if (assessed !== undefined) replayed.assessed = assessed;
		if (timing?.commandsLeft !== undefined) replayed.commandsLeft = timing.commandsLeft;
		const doubt = runTurnId === undefined ? undefined : turnDoubts.get(runTurnId);
		if (doubt !== undefined) replayed.doubt = doubt;
		const openPoints = runTurnId === undefined ? undefined : turnOpenPoints.get(runTurnId);
		if (openPoints !== undefined) replayed.openPoints = openPoints;
		const messages = runAssistantMessages;
		const turnId = runTurnId;
		pendingSettle = () => {
			chatPanel.applyEvent({
				type: "agent_end",
				messages,
				replayed,
				...(turnId === undefined ? {} : { turnId }),
			} as ChatLoopEvent);
			if (interruptClosure !== null) {
				chatPanel.applyEvent({
					type: "notice",
					level: "warning",
					surface: "transcript",
					text: interruptClosure.text,
					...(interruptClosure.operatorCancel ? { operatorCancel: true } : {}),
				});
			}
		};
	};
	// A compaction's split-turn checkpoint keeps an answer and hides the prompt it answered, so the replay would open
	// on a reply to nothing. One notice says the session is older than what is drawn.
	const firstMessage = selected.find(
		(entry) => entry.kind === "message" && (entry.role === "user" || entry.role === "assistant"),
	);
	if (
		firstMessage?.kind === "message" &&
		firstMessage.role === "assistant" &&
		selected.some((entry) => entry.kind === "compactionSummary")
	)
		chatPanel.appendReplayBlock((width, _detail, unbounded) =>
			renderTranscriptNotice(
				`earlier turns were summarized ${GLYPH.sep} /tree shows them`,
				"info",
				width,
				undefined,
				unbounded === true,
			),
		);
	for (const entry of selected) {
		// What this entry appends carries the time the ledger recorded it.
		chatPanel.replayAt?.(timestampMillis(entry.timestamp));
		switch (entry.kind) {
			case "message": {
				if (entry.role === "user") {
					const payload = payloadObject(entry.payload);
					const active = activeUserIndex.get(entry.turnId);
					chatPanel.replayPrompt?.(active?.before ?? 0, entry.turnId, payload?.synthetic === true);
					const queued = payload?.queued;
					const inRunQueued = runTurnId !== undefined && (queued === "steer" || queued === "follow-up");
					if (!inRunQueued) {
						settleReplayedRun();
						runAssistantMessages = [];
						runColdReasons = [];
						runTurnId = entry.turnId;
						const startedAt = Date.parse(entry.timestamp);
						runStartedAtMs = Number.isFinite(startedAt) ? startedAt : undefined;
					}
					const text = replayedUserText(entry);
					const origin = payload?.origin;
					// A framed batch replays its members as the live view drew them, in-run or as a fresh prompt.
					const members = parseQueuedMembers(payload?.queuedMembers);
					if (members !== null && members.length > 0) {
						chatPanel.applyEvent({
							type: "queued_user_turn",
							kind: inRunQueued ? queued : "interrupt",
							text,
							members,
							clientOwnedPrompt: false,
						});
					} else if (text.length > 0) {
						if (inRunQueued) {
							chatPanel.applyEvent({
								type: "queued_user_turn",
								kind: queued,
								text,
								clientOwnedPrompt: false,
								...(typeof origin === "string" ? { origin } : {}),
							});
						} else {
							chatPanel.appendUser(text, undefined, typeof origin === "string" ? origin : undefined);
						}
					}
					chatPanel.replayedTurn?.(entry.turnId);
					if (!inRunQueued) {
						const away = readAwaySummary(activeEntries, entry.turnId, active?.index);
						if (away !== null) chatPanel.appendReplayBlock((width) => renderAwayBlock(away, width));
					}
					break;
				}
				if (entry.role === "assistant") {
					// A split-turn checkpoint can hide the user row while retaining its
					// answer; its original timestamp still owns the duration (flywheel r4/5).
					runStartedAtMs = runStarts.get(entry.turnId) ?? runStartedAtMs;
					runTurnId = runTurns.get(entry.turnId) ?? runTurnId;
					for (const id of outputLimitCutOffToolCallIds(entry.payload)) cutOffToolIds.add(id);
					const text = chatMessageText(entry);
					const failure = messageFailure(entry);
					const richMessage = richMessageFromEntry(entry, Number.POSITIVE_INFINITY);
					if (richMessage || text.length > 0 || failure) {
						const message = richMessage ?? makeTextMessage("assistant", text, entry.timestamp);
						if (failure) {
							(message as { stopReason?: string; errorMessage?: string }).stopReason = failure.stopReason;
							(message as { stopReason?: string; errorMessage?: string }).errorMessage = failure.errorMessage;
							const failureRoute = payloadObject(entry.payload)?.failureRoute;
							if (failureRoute !== undefined) Object.assign(message, { failureRoute });
						}
						const stopReason = (message as { stopReason?: string }).stopReason;
						const terminalFailure = stopReason === "error" || stopReason === "aborted" || stopReason === "length";
						const continues = !terminalFailure && (stopReason === "toolUse" || hasStructuredToolCall(message));
						// Every message starts before it ends, as it did live: the start marks
						// where this message's reasoning goes, ahead of its text rather than
						// lost behind the reasoning an earlier message of the run left. A
						// tool-use message continues the run, so its entry stays pending until
						// a terminal assistant arrives; settling before its tool rows exist
						// could attach a Done receipt to an earlier visible failure.
						const interruptClosure = messageInterruptClosure(entry);
						// The receipt has no answer text; settlement still uses the original aborted call (#430).
						// A row with no recorded stop reason reads as `stop` for the model, but the panel must not release a
						// hold on that assumption: only a recorded reason says the text ended on purpose (#446).
						const recordedStop = (entry.payload as { stopReason?: unknown } | null | undefined)?.stopReason;
						const displayMessage =
							interruptClosure !== null && message.role === "assistant"
								? { ...message, content: [], stopReason: "stop" as const }
								: message.role === "assistant" && recordedStop === undefined
									? ({ ...message, stopReason: undefined } as unknown as typeof message)
									: message;
						chatPanel.applyEvent({ type: "message_start", message: displayMessage });
						const retried = retriedAttempts.has(entry);
						chatPanel.applyEvent({
							type: "message_end",
							message: displayMessage,
							...(retried ? { retryPending: { attempt: 1, maxAttempts: 1 } } : {}),
						});
						chatPanel.replayedTurn?.(entry.turnId);
						runAssistantMessages.push(message);
						for (const reason of persistedColdReasons(entry)) {
							if (!runColdReasons.includes(reason)) runColdReasons.push(reason);
						}
						// Another assistant row before the next operator row means the run
						// went on through a middleware continuation, and live it settled
						// once, at its end.
						pendingSettle = null;
						if (!continues && !retried) scheduleSettle(entry.timestamp, interruptClosure);
					} else if (payloadObject(entry.payload)?.terminalToolResult === true && runAssistantMessages.length > 0) {
						// A terminating tool (finish, dismissed ask_user) closes the run with a synthetic empty assistant row.
						scheduleSettle(entry.timestamp, null);
					}
					break;
				}
				if (entry.role === "tool_call") {
					const call = extractToolCall(entry);
					pendingToolIds.push(call.id);
					chatPanel.applyEvent({
						type: "tool_execution_start",
						toolCallId: call.id,
						toolName: call.name,
						args: call.args,
					});
					break;
				}
				if (entry.role === "tool_result") {
					const result = extractToolResult(entry);
					const cutOff = result.id !== null && cutOffToolIds.delete(result.id);
					// The settlement reads the run's work as it did live.
					runAssistantMessages.push({
						role: "toolResult",
						...(result.id !== null ? { toolCallId: result.id } : {}),
						toolName: result.name,
						isError: result.isError,
						details: (result.result as { details?: unknown } | null)?.details,
					} as unknown as AgentMessage);
					const resultSummary = replayResultSummary(result);
					const evictedReason = workingSet.evicted.get(entry.turnId)?.reason;
					const fallbackId = result.id ?? pendingToolIds.pop() ?? null;
					if (fallbackId) {
						const pendingIndex = pendingToolIds.indexOf(fallbackId);
						if (pendingIndex >= 0) pendingToolIds.splice(pendingIndex, 1);
						chatPanel.applyEvent({
							type: "tool_execution_end",
							toolCallId: fallbackId,
							toolName: result.name,
							result: displayReplayToolResult(result.result, true),
							isError: result.isError,
							...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
							...(resultSummary !== undefined ? { resultSummary } : {}),
							...(result.outcome !== undefined ? { outcome: result.outcome } : {}),
							...(result.blockReason !== undefined ? { blockReason: result.blockReason } : {}),
							...(result.actionClass !== undefined ? { actionClass: result.actionClass } : {}),
							...(result.autoApproved !== undefined ? { autoApproved: result.autoApproved } : {}),
							...(evictedReason !== undefined ? { evictedReason } : {}),
							...(cutOff ? { notRun: "output_limit" } : {}),
							...(result.protocolRetry === true ? { protocolRetry: true } : {}),
							...(result.fact !== undefined ? { fact: result.fact } : {}),
						} as ChatLoopEvent);
					} else {
						chatPanel.appendReplayBlock((width, detail, unbounded) =>
							renderToolResultOnly(
								{
									toolCallId: result.id ?? "",
									toolName: result.name,
									result: displayReplayToolResult(result.result, true),
									isError: result.isError,
									...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
									...(resultSummary !== undefined ? { resultSummary } : {}),
									...(result.outcome === "blocked" ? { outcome: "blocked" as const } : {}),
									...(result.blockReason !== undefined ? { blockReason: result.blockReason } : {}),
									...(result.actionClass !== undefined ? { actionClass: result.actionClass } : {}),
									...(result.autoApproved !== undefined ? { autoApproved: result.autoApproved } : {}),
									...(evictedReason !== undefined ? { evictedReason } : {}),
									...(result.fact !== undefined ? { fact: result.fact } : {}),
								},
								width,
								{ unbounded: unbounded || options.unboundedToolBodies === true, detail },
							),
						);
					}
					break;
				}
				break;
			}
			case "bashExecution": {
				chatPanel.appendReplayBlock((width, detail, unbounded) =>
					renderBashExecutionEntry(entry, width, detail, unbounded || options.unboundedToolBodies === true),
				);
				break;
			}
			case "custom":
				if (entry.customType === "retryStatus" && options.unboundedToolBodies !== true) {
					const status = retryStatusFromEntry(entry);
					if (status) {
						chatPanel.applyEvent({ type: "retry_status", status });
						break;
					}
				}
				if (rendersCustomEntry(entry))
					chatPanel.appendReplayBlock((width, detail, unbounded, terminalRows = 40) =>
						renderCustomEntry(entry, width, detail, unbounded === true || options.unboundedToolBodies === true, terminalRows),
					);
				break;
			case "modelChange":
				if (entry.connection) chatPanel.replayRoute?.(entry.connection);
				if (!movedRouteMarkers.has(entry)) chatPanel.appendReplayBlock((width) => renderModelChangeEntry(entry, width));
				break;
			case "thinkingLevelChange":
				// A compaction re-records the level as the new generation's baseline; it changed nothing the operator saw.
				if (!entry.configurationInitial || entry.thinkingLevel !== replayedThinkingLevel)
					chatPanel.appendReplayBlock((width) => renderThinkingChangeEntry(entry, width));
				replayedThinkingLevel = entry.thinkingLevel;
				break;
			case "protectedArtifact":
				chatPanel.appendReplayBlock((width) => renderProtectedArtifactEntry(entry, width));
				break;
			// The load's own row states the skill and who asked for it; the
			// activation record is provenance, not a second transcript line.
			case "skillActivation":
				break;
			// The summary is the model's checkpoint; the context operation entry beside it redraws the card the live
			// session showed, so a resume reads the same rows. A transcript that opens at the cut lost the call that holds
			// the model's own note, so the note shows here under its label.
			case "compactionSummary":
				if (entry.selfNote && !options.includePreCompaction)
					for (const line of selfNoteText(entry.selfNote.text).split("\n"))
						chatPanel.appendReplayBlock((width) => wrapTextWithAnsi(truncateReplayText(line), width));
				break;
			case "sessionInfo":
				if (entry.name) chatPanel.appendReplayBlock((width) => renderNoticeRow(`[session] ${entry.name}`, "info", width));
				break;
			case "workerRun": {
				if (placedAssignments.has(entry.assignmentId)) break;
				const state = workerStates.get(entry.assignmentId);
				if (state === undefined) break;
				placedAssignments.add(entry.assignmentId);
				chatPanel.applyWorkerState(state);
				break;
			}
			case "label":
			case "taskLedger":
			case "decisionLedger":
			case "contextEviction":
			case "contextRecall":
			case "openPoints":
				break;
		}
	}
	settleReplayedRun();
	chatPanel.replayPrompt?.(promptCount);
	// A rehydrated transcript starts from the transcript detail policy alone:
	// whatever the operator had opened or folded before the switch belonged to
	// the transcript they left. /export reaches the same policy with a verbose
	// panel, so nothing here is terminal-only.
}
