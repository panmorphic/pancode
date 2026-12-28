// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * An agent build's continuation hooks: what lands between a tool batch and the next request of the same run (host
 * inserts, a required-tool reminder, an in-run continuation, the post-tool guard), and whether the run's turn ends or
 * carries on at finishTurn.
 */

import path from "node:path";
import { performance } from "node:perf_hooks";
import { lastTurnReply } from "../../core/answer-segments.js";
import { ToolNames } from "../../core/tool-names.js";
import { effectiveToolCall } from "../../core/tool-surface.js";
import { turnAllowsContinuation } from "../../core/turn-constraints.js";
import { formatDoubtReturnMessage, type TurnEnd } from "../../core/turn-end.js";
import { isRecord } from "../../core/type-guards.js";
import type { HostInsertSource, SessionEntry, TurnCollection } from "../../domains/session/entries.js";
import { activePath } from "../../domains/session/tree/active-path.js";
import type { AgentMessage } from "../../engine/types.js";
import { unattendedTurn } from "../../tools/finish.js";
import {
	claimToolMarkupReprompt,
	classifyTurnEnding,
	endedOnCancelledInterview,
	extractText,
	hasStructuredToolCall,
	noAnswerReprompt,
	type ToolMarkupRepromptBudget,
} from "../chat-loop/messages.js";
import { withSettledHistory } from "../message-list-digest.js";
import { OVERSIZED_RESULT_STOP } from "../turn-context.js";
import { type AgentRuntime, beginRound } from "../turn-state.js";
import { type AgentBuildScope, settleTerminalToolTurn } from "./scope.js";

function branchDoubtSpent(branch: readonly SessionEntry[], noWrites: boolean, mailTask?: string | null): boolean {
	let crossedPrompt = false;
	for (let i = branch.length - 1; i >= 0; i--) {
		const e = branch[i];
		if (e?.kind === "message" && e.role === "user" && isRecord(e.payload) && !e.payload.synthetic && !e.payload.queued) {
			if (!noWrites && !mailTask) return false;
			crossedPrompt = true;
		}
		if (e?.kind !== "custom" || !isRecord(e.data)) continue;
		if (!crossedPrompt && e.customType === "pancode.host-insert" && e.data.rule === "doubt-return") return true;
		const end =
			e.customType === "turnOutcome" && isRecord(e.data.turnEnd) ? (e.data.turnEnd as unknown as TurnEnd) : null;
		if (!end) continue;
		if (mailTask && end.mailTask === mailTask && (end.doubtReturned || end.review)) return true;
		if ((!crossedPrompt || noWrites) && (end.doubtReturned || end.review)) return true;
	}
	return false;
}

type AgentHook<K extends "prepareNextTurnWithContext" | "finishTurn"> = NonNullable<AgentRuntime["agent"][K]>;

export function createContinuation(scope: AgentBuildScope) {
	const { deps, state, context, persistence, middleware, middlewareToolChoice } = scope.rt;
	let doubtStored: string | null = null;

	const prepareNextTurnWithContext: AgentHook<"prepareNextTurnWithContext"> = async (
		completed,
		signal?: AbortSignal,
	) => {
		scope.stallSuspendDepth += 1;
		scope.guardStopCause = null;
		// Host messages queued during the tool batch (X6). Taken now, so a cancel, a throw or an early return below
		// drops them unrecorded; they enter the ledger only where they enter the outgoing context.
		const hostMessages = deps.queueHandOver?.takeHostMessages?.() ?? [];
		try {
			if (!scope.currentRun() || signal?.aborted || state.activeInterruptReason !== null) return undefined;
			const noteCompacted = await compactOnSavedNote(completed.toolResults, signal);
			if (!scope.currentRun() || signal?.aborted || state.activeInterruptReason !== null) return undefined;
			const continued = await deliverInRunContinuation(signal);
			const requirementChanged = scope.requiredToolReminder !== null;
			if (scope.requiredToolReminder !== null) {
				const msg: AgentMessage = { role: "user", content: scope.requiredToolReminder, timestamp: Date.now() };
				scope.requiredToolReminder = null;
				const stored = doubtStored;
				doubtStored = null;
				const opts = stored !== null ? { rule: "doubt-return" } : undefined;
				if (stored && stored !== msg.content && deps.hostInserts) {
					deps.hostInserts.record("required-tool", [{ ...msg, content: stored }], opts);
					scope.localRuntime.agent.state.messages.push(msg);
				} else pushHostInsert("required-tool", msg, opts);
			}
			const contextChanged =
				(await middleware.prepareToolContinuation(scope.localRuntime, signal)) ||
				noteCompacted ||
				continued ||
				requirementChanged;
			// Retracting or installing only replaces or appends messages, so the install's publications read the history the
			// guard's last publication checked: the guard runs it in that settled stretch (SC-6).
			let restored = false as boolean;
			const update = await context
				.postToolContinuationGuard(scope.localRuntime, signal, contextChanged, () => {
					if (!scope.currentRun() || signal?.aborted || state.activeInterruptReason !== null) return;
					restored = withSettledHistory(() => context.installMemoryRestoration(scope.localRuntime));
				})
				.catch((error: unknown) => {
					// PanCode's guard, not the route, ended the turn (CLI-3).
					if (error instanceof Error && error.name === OVERSIZED_RESULT_STOP) scope.guardStopCause = "oversized_tool_result";
					throw error;
				});
			if (!scope.currentRun() || signal?.aborted || state.activeInterruptReason !== null) return undefined;
			// A tool hook changed a pinned block, or the guard's compaction dropped one: it rides the next request.
			const pinned = context.appendPinnedContext(scope.localRuntime);
			// Last, nearest the next request, and recorded as they are pushed, so a rebuild replays the order sent.
			for (const host of hostMessages)
				pushHostInsert(
					host.source,
					{ role: "user", content: host.text, timestamp: Date.now() },
					host.rule !== undefined ? { rule: host.rule } : undefined,
				);
			const tail = pinned || hostMessages.length > 0;
			// Preparation can be long (compaction). A message typed during it is
			// handed over now so the loop's poll right after this hook takes it.
			deps.queueHandOver?.afterPrepareNextTurn();
			// Compaction owns any replacement snapshot. Without one, publish the
			// already-accounted reminder through context, not message events that
			// would manufacture a new operator turn and reset task authority.
			const messages = {
				messages: [...scope.localRuntime.agent.state.messages],
				tools: [...scope.localRuntime.agent.state.tools],
			};
			const folded = update !== undefined && !noteCompacted && !continued && !requirementChanged ? { folded: true } : {};
			if (!restored && update !== undefined) return { ...(tail ? { ...update, context: messages } : update), ...folded };
			return contextChanged || restored || tail ? { context: messages, ...folded } : undefined;
		} finally {
			scope.stallSuspendDepth -= 1;
			scope.lastActivityAt = performance.now();
		}
	};

	/**
	 * A saved `self_compact` note asks for the compaction `/context compact` runs. Nothing else records the request: until
	 * a summary cuts the call, the call holds the note, so a compaction that fails or cuts nothing loses nothing.
	 */
	const compactOnSavedNote = async (
		results: ReadonlyArray<Extract<AgentMessage, { role: "toolResult" }>>,
		signal: AbortSignal | undefined,
	): Promise<boolean> => {
		const saved = results.some(
			(result) =>
				!result.isError && effectiveToolCall(result.toolName, undefined, result.details).toolName === ToolNames.SelfCompact,
		);
		if (!saved) return false;
		try {
			return await context.runAutoCompact(scope.localRuntime, true, undefined, "force", undefined, undefined, signal);
		} catch (error) {
			if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
			const reason = error instanceof Error ? error.message : String(error);
			deps.emitNotice(
				`[PanCode] self_compact could not compact: ${reason.replace(/[.\s]+$/u, "")}. The note stays in the conversation and this turn goes on.`,
			);
			return false;
		}
	};

	// The run's final turn is where turn_end fires, so a middleware
	// request_continuation (stalled turn, open tasks, finish contract,
	// detached batches, skill wait) carries the run on inside it instead of
	// resubmitting a fresh prompt after the turn rendered Done, which showed
	// the operator two completions for one request. agent_end fires turn_end
	// only for a final message this hook never saw: an engine that does not
	// call finishTurn, or its thrown-failure path.
	const finishTurn: AgentHook<"finishTurn"> = async (turn) => {
		const final =
			!hasStructuredToolCall(turn.message) || (turn.batchTerminated ?? scope.pendingTerminalToolResult !== null);
		const abortedOrErrored = turn.message.stopReason === "error" || turn.message.stopReason === "aborted";
		const stopAtBoundary = (turnFinished: boolean) =>
			scope.currentRun() && deps.stopAtToolBoundary?.({ turnFinished }) === true;
		if (!abortedOrErrored && stopAtBoundary(final)) return { action: "end" };
		if (!abortedOrErrored && state.activeInterruptReason === null) deps.queueHandOver?.atFinishTurn(final);
		if (!final || (scope.localRuntime.agent.hasQueuedMessages?.() === true && state.turnCompletion === null))
			return undefined;
		if (state.turnCompletion !== null) scope.requiredToolReminder = null;
		if (scope.requiredToolReminder !== null && scope.currentRun() && state.activeInterruptReason === null)
			return stopAtBoundary(false) ? { action: "end" } : { action: "continue" };
		const priorMessages = scope.localRuntime.agent.state.messages.filter((message) => message !== turn.message);
		const reprompt =
			state.turnCompletion === null && turn.message.stopReason === "stop" && !endedOnCancelledInterview(priorMessages)
				? noAnswerReprompt(classifyTurnEnding([...priorMessages, turn.message]), state.turnCallsDone)
				: null;
		const repromptBudget: ToolMarkupRepromptBudget | null =
			reprompt !== null &&
			scope.currentRun() &&
			state.activeInterruptReason === null &&
			!state.synthesisToolLock &&
			!state.toolBudgetLock &&
			state.activeUserTurnId !== null
				? claimToolMarkupReprompt(state.toolMarkupReprompt, state.activeUserTurnId, state.turnToolCalls)
				: null;
		if (repromptBudget !== null && reprompt !== null) {
			if (stopAtBoundary(false)) return { action: "end" };
			state.toolMarkupReprompt = repromptBudget;
			scope.requiredToolReminder = reprompt.reminder;
			deps.emitNotice(reprompt.notice, "warning", reprompt.noticeKey);
			return { action: "continue" };
		}
		const terminal = settleTerminalToolTurn(scope);
		context.flushReconciledSnapshot();
		scope.turnEndFiredFor = turn.message;
		scope.stallSuspendDepth += 1;
		const locked =
			state.synthesisToolLock || state.toolBudgetLock || !turnAllowsContinuation(state.currentTurnConstraints);
		const finishAttached = scope.localRuntime.agent.state.tools.some((tool) => tool.name === ToolNames.Finish);
		const unattended = unattendedTurn({
			headless: deps.headless === true,
			origin: state.currentTurnOrigin?.origin,
			promptOrigin: state.promptOrigin,
		});
		let stalledYield = false;
		try {
			stalledYield = await middleware.fireTurnEnd(
				scope.localRuntime,
				scope.localRuntime.agent.state.messages,
				terminal ?? undefined,
				() => unattended && !state.finishRoundSpent && !locked && finishAttached && state.turnReplied && !terminal,
			);
		} finally {
			scope.stallSuspendDepth -= 1;
			scope.lastActivityAt = performance.now();
		}
		if (!scope.currentRun() || state.activeInterruptReason !== null || abortedOrErrored) return undefined;
		if (state.continuation.requested) {
			if (state.turnCompletion !== null) return undefined;
			if (stopAtBoundary(false)) return { action: "end" };
			state.continuation.carryIntoRun();
			return { action: "continue" };
		}
		const obs = state.turnSealedCompletion?.observed;
		const branch = activePath(deps.readSessionEntries?.() ?? [], obs?.leaf ?? undefined);
		const claimState = state.turnCompletion?.state ?? null;
		const facts = state.turnSealedCompletion?.facts ?? obs?.facts ?? [];
		const closed = claimState === "partly_done" || claimState === "not_done" || facts.includes("observation_budget");
		const noReturn =
			!unattended || state.finishRoundSpent || locked || closed || scope.localRuntime.agent.hasQueuedMessages?.();
		if (noReturn || branchDoubtSpent(branch, obs?.effects.kind === "none", state.activeMailTask)) return undefined;
		const seal = obs?.seal;
		const reviewDue =
			seal?.allPassingSelfWritten && !facts.includes("failed_check") && !state.turnReview && state.turnCalledWork;
		if (reviewDue && deps.reviewSelfWrittenChecks) {
			const cwd = deps.sessionCwd?.() ?? process.cwd();
			const signal = scope.localRuntime.agent.signal;
			const msgs = scope.localRuntime.agent.state.messages;
			const row = branch.find((r) => r.turnId === state.activeUserTurnId);
			const reqText = row?.kind === "message" && isRecord(row.payload) ? row.payload.text : "";
			const reply = lastTurnReply(msgs)?.text ?? extractText(turn.message);
			const checks = (obs?.calls ?? []).flatMap((f) => (f.check ? [`${f.check.name}: ${f.outcome}`] : []));
			const basePaths = obs?.effects.kind !== "none" ? (obs?.effects.paths ?? []) : [];
			scope.stallSuspendDepth += 1;
			try {
				state.turnReview = await deps.reviewSelfWrittenChecks({
					cwd,
					request: typeof reqText === "string" ? reqText : "",
					claim: `${claimState ? `Declared: ${claimState}` : "Undeclared"}${reply ? `\n${reply}` : ""}`,
					facts: [...(state.turnSealedCompletion?.doubts ?? []), ...checks],
					changedPaths: [...basePaths, ...seal.files.map((f) => path.resolve(cwd, f))],
					author: { connection: scope.localRuntime.connectionId, model: scope.localRuntime.wireModelId },
					...(signal ? { signal } : {}),
				});
			} finally {
				scope.stallSuspendDepth -= 1;
				scope.lastActivityAt = performance.now();
			}
			const st = state.turnReview.status;
			if (!scope.currentRun() || state.activeInterruptReason || signal?.aborted || (st !== "passed" && st !== "failed"))
				return { action: "end" };
		}
		const rev = state.turnReview;
		const base = (state.turnSealedCompletion?.doubts ?? []).filter(
			(d) => !(rev?.status === "passed" && d === seal?.doubt),
		);
		const why = rev?.status === "failed" ? rev.findings?.join("; ") || rev.reason : undefined;
		const live =
			rev?.status === "failed" ? [...base, why ? `reviewer flagged: ${why}` : "reviewer flagged defects"] : base;
		const ready =
			(state.turnCalledWork || stalledYield) && (state.turnCompletion !== null || (state.turnReplied && !terminal));
		if (!live.length || !ready) return undefined;
		if (stopAtBoundary(false)) return { action: "end" };
		const origin = deps.sessionOrigin?.();
		const capture = !!origin && deps.telemetry?.telemetryCapture?.(origin).capture.content === true;
		[state.finishRoundSpent, state.turnCompletion] = [true, null];
		const host = finishAttached && !claimState ? "finish" : "return";
		scope.requiredToolReminder = formatDoubtReturnMessage(live, host);
		const stored = !capture && rev?.status === "failed" ? [...base, "reviewer flagged defects"] : live;
		doubtStored = formatDoubtReturnMessage(stored, host);
		return { action: "continue" };
	};
	// What the post-settle resubmit did between runs, done inside this one:
	// a fresh per-turn tool count, the turn controller's collection, a
	// turn_start marked as a continuation, and the buffered continuation
	// reminders as model-only context.
	const pushHostInsert = (
		source: HostInsertSource,
		message: AgentMessage,
		options?: { rule?: string; collection?: TurnCollection },
	): boolean => {
		if (deps.hostInserts) return deps.hostInserts.insert(scope.localRuntime, source, [message], options) !== null;
		scope.localRuntime.agent.state.messages.push(message);
		return false;
	};
	const deliverInRunContinuation = async (signal?: AbortSignal): Promise<boolean> => {
		if (!state.continuation.takeInRun()) return false;
		beginRound(state);
		middlewareToolChoice.reset();
		let prepared: Awaited<ReturnType<NonNullable<typeof deps.prepareInRunContinuation>>> = null;
		try {
			prepared = (await deps.prepareInRunContinuation?.(signal)) ?? null;
		} catch {
			// Collection is best effort; the continuation reminder still goes out.
		}
		if (!scope.currentRun() || signal?.aborted || state.activeInterruptReason !== null) return false;
		middleware.fireTurnStart(scope.localRuntime, "", 0, true);
		// The reminder block leads: only a block opening the message is host
		// framing, and the orientation block quotes scout findings.
		// Buffered reminders wait for the next unlocked request: they may ask for a tool.
		const locked = state.synthesisToolLock || state.toolBudgetLock;
		const content = [locked ? "" : middleware.flushPendingReminders(), prepared?.block ?? null]
			.filter((part): part is string => part !== null && part.length > 0)
			.join("\n\n");
		if (content.length === 0) return false;
		const message: AgentMessage = { role: "user", content, timestamp: Date.now() };
		const written = pushHostInsert("continuation", message, prepared?.delivery ? { collection: prepared.delivery } : {});
		if (written) void prepared?.acknowledge?.();
		prepared?.committed();
		persistence.appendInRunContinuation();
		return true;
	};

	return { prepareNextTurnWithContext, finishTurn };
}
