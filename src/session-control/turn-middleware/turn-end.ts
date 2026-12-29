// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { resolve } from "node:path";
import { lastTurnReply } from "../../core/answer-segments.js";
import { type CallFact, isCallFact, turnAuthoredChecks } from "../../core/call-fact.js";
import { runtimeModelField } from "../../core/model-tier.js";
import { normalizeTokenUsage } from "../../core/token-split.js";
import { ToolNames } from "../../core/tool-names.js";
import { effectiveToolCall } from "../../core/tool-surface.js";
import { turnAllowsContinuation } from "../../core/turn-constraints.js";
import { type CompletionFact, summarizeTurnCalls } from "../../core/turn-end.js";
import { turnOriginMetadata } from "../../core/turn-origin.js";
import { isRecord } from "../../core/type-guards.js";
import type { MiddlewareEffect, MiddlewareHookInput, MiddlewareMetadataValue } from "../../domains/middleware/index.js";
import { MIDDLEWARE_HOOK_TEXT_MAX_CHARS } from "../../domains/middleware/index.js";
import { STALLED_TURN_REQUEST_CONTINUATION_MESSAGE } from "../../domains/middleware/stalled-turn.js";
import type { SessionEntry } from "../../domains/session/entries.js";
import { foldTaskBoard } from "../../domains/session/task-board.js";
import { activePath, findLastEntry } from "../../domains/session/tree/active-path.js";
import { sealCompletion, unattendedTurn } from "../../tools/finish.js";
import { extractText, hasStructuredToolCall, toolNamesFromAgentState } from "../chat-loop/messages.js";
import type { TurnMiddleware } from "../turn-middleware.js";
import { turnEntryIndex } from "../turn-record.js";
import type { AgentRuntime } from "../turn-state.js";
import type { createReminderBuffer } from "./buffer.js";
import type { createEffectAppliers } from "./effects.js";
import { type createHookRunners, NO_HOOK_RESULT } from "./hooks.js";
import type { PendingReminder, TurnMiddlewareScope } from "./scope.js";

function cleanDoubtText(value: unknown): string {
	return typeof value === "string" ? value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim() : "";
}

function callTarget(
	args: Record<string, unknown> | undefined,
	cwd: string,
): { display: string; key: string; hasPath: boolean } | null {
	const path = typeof args?.path === "string" ? args.path.trim() : "";
	if (path) return { display: cleanDoubtText(path), key: `path:${resolve(cwd, path)}`, hasPath: true };
	const agent = typeof args?.agent === "string" ? args.agent.trim() : "";
	if (agent) return { display: cleanDoubtText(agent), key: `agent:${agent}`, hasPath: false };
	return null;
}

/** Tasks blocked at the turn's end that were not blocked when the turn began; intermediate changes are ignored. */
function newlyBlockedDoubts(branch: readonly SessionEntry[], start: number, end: number): string[] {
	if (start < 0 || end < start) return [];
	const before = foldTaskBoard(branch.slice(0, start));
	const after = foldTaskBoard(branch.slice(0, end + 1));
	if (!after) return [];
	const wasBlocked = new Set(
		before && before.boardId === after.boardId
			? before.tasks.filter((task) => task.status === "blocked").map((task) => task.id)
			: [],
	);
	return after.tasks
		.filter((task) => task.status === "blocked" && !wasBlocked.has(task.id))
		.map((task) => {
			const reason = cleanDoubtText(task.reason);
			return `blocked ${task.id} ${cleanDoubtText(task.title)}${reason ? `: ${reason}` : ""}`;
		});
}

/** Non-read tool calls refused during this turn that no later successful call cleared. */
function standingRefusedDoubts(branch: readonly SessionEntry[], start: number, end: number, cwd: string): string[] {
	if (start < 0 || end < start) return [];
	const toolCalls = new Map<string, { name: string; args: unknown }>();
	const standing = new Map<string, { tool: string; targetKey: string | null; hasPath: boolean; label: string }>();
	const observe = (
		toolName: string,
		args: Record<string, unknown> | undefined,
		fact: CallFact | undefined,
		actionClass: unknown,
		blockReason: unknown,
		isError: boolean,
	) => {
		if (!fact) return;
		const target = callTarget(args, cwd);
		if (fact.delivery === "refused") {
			if (typeof actionClass !== "string" || actionClass.length === 0 || actionClass === "read") return;
			const reason = cleanDoubtText(blockReason);
			standing.set(`${toolName}\0${target?.key ?? ""}`, {
				tool: toolName,
				targetKey: target?.key ?? null,
				hasPath: target?.hasPath === true,
				label: `refused ${toolName}${target ? ` ${target.display}` : ""}${reason ? `: ${reason}` : ""}`,
			});
			return;
		}
		if (fact.delivery !== "ran" || (fact.outcome !== "passed" && fact.outcome !== "none") || isError) return;
		const changedFiles = fact.changes.kind !== "none" && (fact.changes.paths?.length ?? 0) > 0;
		for (const [key, item] of standing) {
			if (
				(item.targetKey !== null && item.tool === toolName && item.targetKey === target?.key) ||
				(!item.hasPath && changedFiles)
			) {
				standing.delete(key);
			}
		}
	};
	for (let index = start + 1; index <= end; index++) {
		const row = branch[index];
		if (row?.kind !== "message" || !isRecord(row.payload)) continue;
		if (row.role === "tool_call" && typeof row.payload.toolCallId === "string" && typeof row.payload.name === "string") {
			toolCalls.set(row.payload.toolCallId, { name: row.payload.name, args: row.payload.args });
			continue;
		}
		if (row.role !== "tool_result" || typeof row.payload.toolName !== "string") continue;
		const fact = isCallFact(row.payload.fact) ? row.payload.fact : undefined;
		const call = typeof row.payload.toolCallId === "string" ? toolCalls.get(row.payload.toolCallId) : undefined;
		const details = isRecord(row.payload.result) ? row.payload.result.details : undefined;
		const effective = effectiveToolCall(row.payload.toolName, call?.args, details);
		observe(
			effective.toolName,
			effective.args,
			fact,
			row.payload.actionClass,
			row.payload.blockReason,
			row.payload.isError === true,
		);
	}
	return [...standing.values()].map((item) => item.label);
}

/** Read only host facts anchored to this submit, never the projected (possibly compacted) model context. */
export function turnCallFacts(
	entries: readonly SessionEntry[],
	userTurnId: string | null,
	leaf: string | null,
	cwd: string,
) {
	const branch = activePath(entries, leaf ?? undefined);
	const start = turnEntryIndex(branch, userTurnId);
	const leafIndex = leaf ? turnEntryIndex(branch, leaf) : -1;
	const end = leafIndex >= 0 ? leafIndex : branch.length - 1;
	const calls: CallFact[] = [];
	if (start >= 0) {
		for (let index = start + 1; index <= end; index++) {
			const row = branch[index];
			if (row?.kind !== "message" || row.role !== "tool_result") continue;
			if (isRecord(row.payload) && isCallFact(row.payload.fact)) calls.push(row.payload.fact);
		}
	}
	const row = branch[start];
	const payload = row?.kind === "message" && isRecord(row.payload) ? row.payload : null;
	const request = payload?.operatorText ?? payload?.text;
	const summary = summarizeTurnCalls(calls);
	const blocked = newlyBlockedDoubts(branch, start, end);
	const refused = standingRefusedDoubts(branch, start, end, cwd);
	const facts: CompletionFact[] = [
		...summary.facts,
		...(blocked.length > 0 ? (["blocked_task"] as const) : []),
		...(refused.length > 0 ? (["refused_change"] as const) : []),
	];
	const factNotes: Partial<Record<CompletionFact, readonly string[]>> = {
		...(blocked.length > 0 ? { blocked_task: blocked } : {}),
		...(refused.length > 0 ? { refused_change: refused } : {}),
	};
	return {
		userTurnId,
		leaf,
		calls,
		request: typeof request === "string" ? request : "",
		seal: turnAuthoredChecks(calls, cwd),
		effects: summary.effects,
		facts,
		factNotes,
	};
}

/** The turn_end hook: the host's seal of the ended turn, and the effects that carry the turn on or close it. */
export function createTurnEnd(
	scope: Pick<TurnMiddlewareScope, "deps" | "state" | "pendingReminders" | "armed" | "owedEnd">,
	buffer: ReturnType<typeof createReminderBuffer>,
	hooks: ReturnType<typeof createHookRunners>,
	appliers: ReturnType<typeof createEffectAppliers>,
	activeCapabilityNames: (runtime: AgentRuntime) => string,
) {
	const { deps, state, pendingReminders, armed } = scope;
	const { entryFirings, releaseFirings, suppressUnentered } = buffer;
	const { runMiddlewareTurnHook, runMiddlewareTurnHookAsync } = hooks;
	const { applyTurnEndReminder, pairedReminderPersists, announceAssessment, notifyOperator, applyRequestContinuation } =
		appliers;

	/** The last declared hooks' run, which a stopped turn leaves going and the next turn's start waits for. */
	let ending: Promise<unknown> = Promise.resolve();
	const runOwedHooks = async (priorEffects: ReadonlyArray<MiddlewareEffect>): Promise<typeof NO_HOOK_RESULT> => {
		const owed = scope.owedEnd;
		if (owed === null) return NO_HOOK_RESULT;
		scope.owedEnd = null;
		const run = runMiddlewareTurnHookAsync(owed.input, priorEffects, true);
		ending = run;
		return run;
	};

	const endTurn: TurnMiddleware["endTurn"] = async (token) => {
		if (token === undefined) await ending;
		else if (scope.owedEnd?.token !== token) return;
		// No run is left to apply an effect to.
		suppressUnentered((await runOwedHooks([])).firings, new Set());
	};

	const fireTurnEnd: TurnMiddleware["fireTurnEnd"] = async (
		agentRuntime,
		messages,
		terminalToolResult,
		pinFinishRound,
	): Promise<boolean> => {
		const observed = turnCallFacts(
			deps.session?.readEntries?.() ?? [],
			state.activeUserTurnId,
			state.lastTurnId,
			deps.session?.current()?.cwd ?? process.cwd(),
		);
		const collectAssessment = (facts: CompletionFact[] = []) => {
			const sealed = sealCompletion(
				state.turnCompletion,
				[...facts, ...observed.facts, ...(deps.hostCompletionFacts?.() ?? [])],
				deps.missingOutputs?.() ?? [],
				observed.seal,
				state.turnReview,
				observed.factNotes,
			);
			state.turnSealedCompletion = { ...sealed, observed };
		};
		collectAssessment();
		if (!deps.middleware) return false;
		const declared = terminalToolResult?.toolName === ToolNames.Finish;
		const assistant = findLastEntry(messages, (message) => message?.role === "assistant") ?? null;
		const message = terminalToolResult === undefined ? assistant : null;
		if (message === null && terminalToolResult === undefined) return false;
		const text = declared ? (lastTurnReply(messages)?.text ?? "") : message === null ? "" : extractText(message);
		// Empty error/abort completions still close a tool-bearing turn. Let
		// lifecycle observers settle their state even without final prose.
		const stopReason = message === null ? "stop" : (message as { stopReason?: unknown }).stopReason;
		const metadata: Record<string, MiddlewareMetadataValue> = {
			hasStructuredToolCall: terminalToolResult !== undefined || (message !== null && hasStructuredToolCall(message)),
			runtimeId: agentRuntime.runtimeId,
			runtimeTier: agentRuntime.runtimeResolution.runtimeTier ?? "",
			activeToolNames: toolNamesFromAgentState(agentRuntime.agent.state.tools).join(","),
			activeCapabilityNames: activeCapabilityNames(agentRuntime),
			turnToolCalls: state.turnToolCalls,
			turnToolNames: state.turnToolNames.join(","),
			sharedWorkerNote: state.turnSharedWorkerNote,
			collectedDetachedBatch: state.turnCollectedDetachedBatch,
			turnMode: state.currentTurnConstraints?.mode ?? "",
			toolsLocked: state.synthesisToolLock || state.toolBudgetLock,
			// An unattended turn's one pinned `finish` round is spent: the stalled-turn nudge does not fall back to prose (MD14).
			...(state.finishRoundSpent ? { finishRoundSpent: true } : {}),
			...turnOriginMetadata(state.currentTurnOrigin),
			...(state.turnCompletion !== null ? { completionState: state.turnCompletion.state } : {}),
			// Metadata carries scalars, so the declaration's `remaining` items ride one per line (memory design MD14).
			...(state.turnCompletion?.remaining?.length
				? {
						completionRemaining: state.turnCompletion.remaining.map((item) => item.replace(/\s+/gu, " ").trim()).join("\n"),
					}
				: {}),
		};
		// The final call's input includes cache tokens and measures the context
		// a plan-close continuation would repeat (#431).
		const contextMessage = assistant;
		if (contextMessage !== null && "usage" in contextMessage && contextMessage.usage) {
			const usage = normalizeTokenUsage(contextMessage.usage as unknown as Record<string, unknown>);
			if (usage.observed) metadata.contextTokens = usage.input + usage.cacheRead + usage.cacheWrite;
		}
		if (terminalToolResult !== undefined) {
			metadata.terminalToolResult = true;
			metadata.terminalToolCallId = terminalToolResult.toolCallId;
			metadata.terminalToolName = terminalToolResult.toolName;
		}
		// turnId intentionally identifies the final assistant ledger entry (the
		// finish contract needs that evidence boundary). Registrations that span
		// tool hooks and turn_end correlate through the initiating user turn.
		if (state.activeUserTurnId) metadata.userTurnId = state.activeUserTurnId;
		if (typeof stopReason === "string") metadata.stopReason = stopReason;
		const step = deps.stepTurnEnd?.() ?? null;
		if (step?.continues === true) metadata.stepContinues = true;
		if (step?.startTurnId !== undefined) metadata.stepPipelineStartTurnId = step.startTurnId;
		const sessionId = deps.session?.current()?.id;
		const input: MiddlewareHookInput = {
			hook: "turn_end",
			...(sessionId ? { sessionId } : {}),
			...(state.lastTurnId ? { turnId: state.lastTurnId } : {}),
			modelId: agentRuntime.wireModelId,
			...runtimeModelField(agentRuntime.runtimeResolution),
			text: text.slice(0, MIDDLEWARE_HOOK_TEXT_MAX_CHARS),
			metadata,
		};
		const sync = runMiddlewareTurnHook(input);
		const later = await runMiddlewareTurnHookAsync(input, sync.effects);
		const allEffects = [...sync.effects, ...later.effects];
		// A board item can be the very work we detached. Do not ask to close it before its answer arrives.
		const openTasks = new Set(
			allEffects.flatMap((effect) =>
				(effect.kind === "inject_reminder" || effect.kind === "request_continuation") && effect.fact === "open_task"
					? [effect.message]
					: [],
			),
		);
		const effects =
			openTasks.size && deps.hasBackgroundWork?.(sessionId)
				? allEffects.filter((effect) => {
						if (effect.kind === "request_continuation") return effect.fact !== "open_task";
						if (effect.kind !== "inject_reminder" || effect.severity === "hard-block") return true;
						if (effect.fact !== undefined) return effect.fact !== "open_task";
						return effect.audience !== "model" || !openTasks.has(effect.message);
					})
				: allEffects;
		const firings = new Map([...sync.firings, ...later.firings]);
		/** The settling firings an effect of which entered the reminder buffer, so the next request carries it. */
		const entered = new Set<string>();
		const enter = (effect: MiddlewareEffect, carried: boolean): void => {
			const firingId = firings.get(effect);
			if (carried && firingId !== undefined) entered.add(firingId);
		};
		// The four coordinator obligations come from the producers that already watch them, as typed tags.
		const facts = effects.flatMap((effect) =>
			(effect.kind === "inject_reminder" || effect.kind === "request_continuation") && effect.fact !== undefined
				? [effect.fact]
				: [],
		);
		collectAssessment(facts);
		const declaredTurn = state.turnCompletion !== null;
		const watched =
			deps.headless === false &&
			!unattendedTurn({ headless: false, origin: state.currentTurnOrigin?.origin, promptOrigin: state.promptOrigin });
		const reviewOwed =
			observed.seal.allPassingSelfWritten &&
			!state.turnSealedCompletion?.facts.includes("failed_check") &&
			!state.turnReview;
		const suppressesDoubtContinuation = (effect: MiddlewareEffect) =>
			effect.kind === "request_continuation" &&
			effect.fact !== undefined &&
			(watched ||
				(reviewOwed && effect.fact === "unvalidated_mutation") ||
				(state.finishRoundSpent && !(effect.reserved === "verification" && state.continuation.verificationNudgeSpent)));
		/** Esc can arrive while a hook is running, after the assistant already reported a normal stop. */
		const cutShort = (): boolean => {
			const interrupted = stopReason === "aborted" || state.activeInterruptReason !== null;
			if (interrupted) {
				const removed: PendingReminder[] = [];
				for (let index = pendingReminders.length - 1; index >= 0; index--) {
					if (pendingReminders[index]?.deferred) removed.push(...pendingReminders.splice(index, 1));
				}
				releaseFirings(entryFirings(removed));
			}
			if (stopReason !== "error" && !interrupted) return false;
			suppressUnentered(firings, entered);
			return true;
		};
		const owed = scope.owedEnd;
		if (owed !== null) owed.input = input;
		if (cutShort()) return false;
		// FX-38: a declared turn is over, so a finish-gate reminder from any producer (one that tags a completion fact,
		// footer advisories included, or voices a continuation the turn drops) is sealed, not delivered: the operator
		// reads the assessment in one footer line and the model is not reminded. A model-only fact is context for the
		// next turn and still rides its request; a factless advisory the footer already carries stays there.
		const watchedDoubt = watched && (state.turnSealedCompletion?.doubts?.length ?? 0) > 0;
		if (declaredTurn && !watchedDoubt) announceAssessment(effects);
		let yieldedToFinish: string | null = null;
		const apply = (effects: ReadonlyArray<MiddlewareEffect>): void => {
			// A continuation paired with a reminder of the same text is written to the ledger by the reminder alone.
			const paired = new Set(
				effects.flatMap((effect) =>
					effect.kind === "inject_reminder" && pairedReminderPersists(effect) ? [effect.message] : [],
				),
			);
			const voiced = new Set(
				effects.flatMap((effect) =>
					effect.kind === "request_continuation" && (declaredTurn || suppressesDoubtContinuation(effect))
						? [effect.message]
						: [],
				),
			);
			const sealedOnly = (effect: MiddlewareEffect): boolean =>
				(declaredTurn || watchedDoubt) &&
				effect.kind === "inject_reminder" &&
				effect.audience !== "model" &&
				effect.severity !== "hard-block" &&
				(effect.fact !== undefined || (pairedReminderPersists(effect) && voiced.has(effect.message)));
			// The stalled-turn nudge yields only when nothing else carries the turn on: another continuation, already asked or
			// asked in this pass, goes out instead of the pinned round, so the nudge then takes its own path (MD14).
			const otherContinuation =
				state.continuation.requested ||
				effects.some(
					(effect) =>
						effect.kind === "request_continuation" &&
						effect.message !== STALLED_TURN_REQUEST_CONTINUATION_MESSAGE &&
						!suppressesDoubtContinuation(effect) &&
						!sealedOnly(effect) &&
						turnAllowsContinuation(state.currentTurnConstraints) &&
						(effect.toolFree === true || !(state.synthesisToolLock || state.toolBudgetLock)),
				);
			for (const effect of effects) {
				if (sealedOnly(effect)) continue;
				if (effect.kind === "inject_reminder") {
					const carried = applyTurnEndReminder(
						agentRuntime,
						effect.message,
						effect.severity ?? "info",
						effect.source === "memory" ? "memory" : "reminder",
						effect.audience === "model",
						firings.get(effect),
						effect.failedChecks,
						effect.retired,
					);
					enter(effect, carried);
					continue;
				}
				if (effect.kind === "request_continuation" && (declaredTurn || suppressesDoubtContinuation(effect))) continue;
				// Memory design 4.6 (MD14): on an unattended turn the stalled-turn nudge yields to the turn's pinned `finish`
				// round, which asks for the typed declaration instead of prose. Its firing rides that round's request. Where no
				// pinned round can go out (an attended turn, a spent round, locked tools, no `finish`), the nudge stands.
				if (
					effect.kind === "request_continuation" &&
					effect.message === STALLED_TURN_REQUEST_CONTINUATION_MESSAGE &&
					!declaredTurn &&
					!otherContinuation &&
					turnAllowsContinuation(state.currentTurnConstraints) &&
					pinFinishRound?.() === true
				) {
					const firingId = firings.get(effect);
					yieldedToFinish = firingId ?? "";
					if (firingId !== undefined) armed.add(firingId);
					enter(effect, true);
					continue;
				}
				if (effect.kind === "request_continuation" && turnAllowsContinuation(state.currentTurnConstraints)) {
					// A locked request cannot call the tool a nudge asks for: a plan close
					// here reasoned over that conflict for 131k tokens until max_tokens.
					if (effect.toolFree === true || !(state.synthesisToolLock || state.toolBudgetLock)) {
						const requested = applyRequestContinuation(
							effect.message,
							effect.note,
							effect.reserved,
							paired.has(effect.message),
							firings.get(effect),
						);
						if (requested && effect.fact && !effect.toolFree) state.finishRoundSpent = true;
						enter(effect, requested);
					}
					continue;
				}
				if (effect.kind === "notify_operator") notifyOperator(effect.message, effect.key);
			}
		};
		apply(effects);
		// The declared hooks run once, here where nothing carries the turn on; the pinned `finish` round only declares
		// what already ended. A hook that asks to continue keeps the turn going, so its end is still to come.
		if (!state.continuation.requested && agentRuntime.agent.hasQueuedMessages?.() !== true) {
			const declared = await runOwedHooks(effects);
			for (const [effect, firingId] of declared.firings) firings.set(effect, firingId);
			if (cutShort()) return false;
			apply(declared.effects);
			if (state.continuation.requested) scope.owedEnd = owed;
		}
		// The yielded firing is armed only for the pinned round: if a continuation was asked after all, that request is not
		// the round's, and the firing never enters it.
		if (yieldedToFinish !== null && state.continuation.requested) {
			if (yieldedToFinish !== "") {
				armed.delete(yieldedToFinish);
				entered.delete(yieldedToFinish);
			}
			yieldedToFinish = null;
		}
		// A declared turn, a locked request or a spent nudge left these firings nothing to carry.
		suppressUnentered(firings, entered);
		return yieldedToFinish !== null;
	};

	return { fireTurnEnd, endTurn };
}
