// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { lastTurnReply } from "../../core/answer-segments.js";
import { TURN_CONTINUATION_CAP } from "../../core/job-types.js";
import type { PendingSkillToolPolicy } from "../../core/skill-activation.js";
import { ToolNames } from "../../core/tool-names.js";
import { runCapStopCode } from "../../core/turn-constraints.js";
import { newTurnEndId, type TurnEnd, type TurnEndTerminal } from "../../core/turn-end.js";
import { BUDGET_ROLL_REASON } from "../../domains/safety/index.js";
import { findLastEntry } from "../../domains/session/tree/active-path.js";
import { reduceTurnOutcome } from "../../lib/turn-control/index.js";
import { finalizeAskUserInterviewForHost } from "../../tools/ask-user.js";
import { sealCompletion, unattendedTurn } from "../../tools/finish.js";
import type { AskUserToolPolicy } from "../../tools/registry/contract.js";
import type { ChatSubmitOptions, StepPipelineEnd } from "../chat-loop.js";
import { lastToolCallOf } from "../continuation-tool-call.js";
import type { SubmitEvidence } from "../run-evidence.js";
import { type StepRun, stepTurnOutcome } from "../step-start.js";
import { turnCallFacts } from "../turn-middleware/turn-end.js";
import type { ChatLoopSubmitState } from "../turn-state.js";
import { type AgentRuntime, clearActiveInterrupt, takeInterruptedCall } from "../turn-state.js";
import { noOutcomeUsage } from "../worker-receipts.js";
import {
	classifyTurnEnding,
	detectTerminalFailureFromState,
	extractText,
	noticeMessage,
	sumRunUsage,
	terminalFailureFromAssistantMessage,
} from "./messages.js";
import type { ChatLoopScope } from "./scope.js";
import { turnOutstanding } from "./state-machine.js";
import { lastAssistantText } from "./steering.js";
import { isRedirectReason, type SubmitTurn } from "./submit-turn.js";

export function stepPipelineEnd(
	policy: { stepTool: string; template?: string },
	run: StepRun,
	capSpent: boolean,
	settledCleanly: boolean,
	ended: "cancel" | "failure" | null,
): StepPipelineEnd {
	// A cancel or a failure is what ended the pipeline, at the cap or below it.
	const stoppedBy =
		ended !== null
			? ended
			: !capSpent
				? ("turn" as const)
				: run.carried === true && settledCleanly
					? ("unreported" as const)
					: ("cap" as const);
	return {
		stepTool: policy.stepTool,
		...(policy.template === undefined ? {} : { template: policy.template }),
		done: run.pipelineDone,
		...(run.pipelineDone ? {} : { stoppedBy }),
	};
}

/** What `submit` hands its settlement: the turn's admission facts, fixed once its prompt has run. */
interface SubmitSettleInput {
	options: ChatSubmitOptions;
	owner: AbortController | null;
	generation: number;
	admissionCurrent: () => boolean;
	submittedAt: number;
	agentRuntime: AgentRuntime;
	askUserPolicy: AskUserToolPolicy | undefined;
	userTurnId: string | null;
	startTurnId: string | null;
	turnIndex: number;
	priorPendingSkillPolicy: PendingSkillToolPolicy | undefined;
	priorAskUserPolicy: AskUserToolPolicy | undefined;
	pendingSkillPolicy: PendingSkillToolPolicy | undefined;
	skillsLoadedBeforeTurn: Set<string>;
	evidence: SubmitEvidence;
}

/**
 * Settles one submitted turn on every exit path of its prompt run: the interrupt notice, the turn outcome, the
 * machine turn's result, the step pipeline and any continuation. Resolves true when a newer submit superseded
 * this one part way; `submit` then returns from its finally, so a superseded submit's error still belongs to a
 * turn nobody owns now.
 */
export async function settleSubmittedTurn(
	loop: ChatLoopScope,
	state: ChatLoopSubmitState,
	turn: SubmitTurn,
	input: SubmitSettleInput,
): Promise<boolean> {
	const {
		armSkillSurface,
		context,
		continueStoppedTurn,
		currentToolInvokeOptions,
		currentTurnFailure,
		deps,
		emit,
		emitNotice,
		middleware,
		outcomeCollector,
		persistence,
		queues,
		recordStepPipelineSettled,
		recovery,
		stepPipeline,
		stepStarts,
		workerReceipts,
		writeTurnOutcome,
		yoloContinuationDue,
	} = loop;
	const {
		options,
		owner,
		generation,
		admissionCurrent,
		submittedAt,
		agentRuntime,
		askUserPolicy,
		userTurnId,
		startTurnId,
		turnIndex,
		priorPendingSkillPolicy,
		priorAskUserPolicy,
		pendingSkillPolicy,
		skillsLoadedBeforeTurn,
		evidence,
	} = input;
	const sameSession = (): boolean => generation === state.submitGeneration;
	const ownsLiveState = (): boolean => sameSession() && state.submitOwner === owner;
	const overtaken = ownsLiveState() ? state.routeMove : null;
	if (ownsLiveState()) {
		state.routeMove = null;
		state.routeMoveSeat = false;
		state.moveForeground = null;
	}
	if (overtaken !== null) {
		state.streamStallReason = null;
		// The stop lost the race to the reply it was stopping, and that reply is the one on screen.
		if (sameSession() && state.activeInterruptReason === null && !owner?.signal.aborted)
			emitNotice(
				`The answer arrived before the request could move, so ${overtaken.wireModelId} takes over from the next turn.`,
				"info",
				"route-move.overtaken",
			);
	}
	recovery.settleOpenForecast();
	const interruptSource = state.activeInterruptReason !== null ? state.activeInterruptSource : null;
	const canceled = interruptSource === "stream_cancel";
	const autonomyStopped = interruptSource === "autonomy";
	const jobClockStopped = interruptSource === "job_clock";
	// Esc on an interview resolves it as cancelled and the tool ends the turn
	// itself, so no interrupt is raised and `canceled` stays false. The turn
	// still ended on the operator's say-so, which the outcome has to show.
	const interviewDismissed = askUserPolicy?.status === "cancelled";
	turn.releaseForeground();
	deps.autonomy?.turnSettled();
	// An egress approval card never outlives its turn; cancel any still parked for it as unasked so the next command asks again.
	if (startTurnId !== null) {
		deps.toolRegistry?.cancelParkedCalls("turn settled before the operator decided", {
			turnId: startTurnId,
			unaskedEgress: true,
		});
	}
	if (!sameSession()) return true;
	if (askUserPolicy) {
		try {
			await finalizeAskUserInterviewForHost(
				askUserPolicy,
				"turn_finished",
				currentToolInvokeOptions(),
				deps.onAskUserFinalized,
			);
		} catch (error) {
			emitNotice(
				`[PanCode] interview decisions could not be persisted: ${error instanceof Error ? error.message : String(error)}`,
				"warning",
				`decision-ledger:${askUserPolicy.id}`,
			);
		}
	}
	if (!sameSession()) return true;
	// Only a submit that still owns live state hands its interview on, so a turn superseded while the
	// decisions persisted never answers another session's or successor turn's continuation (C-25).
	if (ownsLiveState() && askUserPolicy?.status === "complete" && askUserPolicy.rounds.length > 0)
		state.promptInterview = askUserPolicy;
	// A turn that ended without its turn_end hook (a throw or an abort before any reply) ended here, while this
	// submit still owns the stream and its lease: a resubmit below can take ownership and return before its turn_start.
	if (turn.promptStarted && ownsLiveState()) outcomeCollector.endTurn();
	if (ownsLiveState()) {
		loop.moveTurn("run_ended");
		// A run that ended without reaching its tool boundary has nothing left to stop.
		state.boundaryStop = null;
		if (state.activeInterruptReason !== null) {
			const reason = state.activeInterruptReason;
			const byOperator = state.activeInterruptSource === "stream_cancel";
			state.activeInterruptReason = null;
			// A partial response already closed with the cancellation reason.
			// Only a hollow abort needs a synthetic assistant, after all tool
			// results have landed. Publish its notice after settlement too, so
			// it cannot split the entry the provider's message_end finalizes.
			if (state.interruptedAssistantMessage === null) {
				const closing = noticeMessage(reason);
				const interrupted = takeInterruptedCall(state);
				if (interrupted !== null) {
					Object.assign(closing, interrupted.message, noticeMessage(reason));
					delete (closing as { errorMessage?: string }).errorMessage;
				}
				if (state.activeInterruptAbortReason !== null) {
					Object.assign(closing, { pancodeAbortReason: state.activeInterruptAbortReason });
				}
				persistence.appendAssistantTurn(closing, interrupted?.timing, {
					operatorCancel: byOperator,
				});
				emit({
					type: "notice",
					level: "warning",
					surface: "transcript",
					text: reason,
					key: "turn.interrupted",
					...(byOperator ? { operatorCancel: true as const } : {}),
					...(isRedirectReason(reason) ||
					(state.budgetRoll !== null && state.activeInterruptAbortReason === BUDGET_ROLL_REASON && !byOperator)
						? { redirect: true as const }
						: {}),
				});
			}
			state.interruptedAssistantMessage = null;
			state.interruptedCall = null;
			clearActiveInterrupt(state);
		}
	}
	// This turn's own accounting, read after the interrupt's closing message landed and before the first await below
	// lets a successor turn commit in this session.
	const retryAttempts = state.turnRetryAttempts + state.providerRetryAttempts;
	const activeUserTurnIdAtSettle = state.activeUserTurnId;
	const lastTurnIdAtSettle = state.lastTurnId;
	const failureAtSettle = currentTurnFailure();
	const guardStoppedAtSettle = owner !== null && owner === state.guardStoppedOwner;
	const continuationStopAtSettle = state.continuation.stop as { reason: string; retryAfterMs?: number } | null;
	const synthesisLockAtSettle = state.synthesisToolLock;
	const toolBudgetLockAtSettle = state.toolBudgetLock;
	const terminalFailureAtSettle = detectTerminalFailureFromState(agentRuntime.agent);
	// A continuation writes its outcome too: the streak that gates the next
	// turn's direction workflow resets on a turn that used a tool, and a
	// continuation is exactly where an answered interview does. Without its
	// row the streak stayed at the operator turn's value, in memory and on
	// resume. Even if a second prompt starts in this same session while receipts
	// seal, this turn still ended here and writes its own record.
	if (userTurnId !== null && deps.session?.current()) {
		try {
			const continuation = options.requestContinuation === true;
			const collected = outcomeCollector.take(userTurnId, activeUserTurnIdAtSettle);
			const submitMessages = evidence.messages();
			const finalMessage = findLastEntry(submitMessages, (message) => message.role === "assistant");
			const entriesAtSettle = deps.readSessionEntries?.() ?? deps.session.readEntries();
			const finalEntry = entriesAtSettle.find((entry) => entry.turnId === lastTurnIdAtSettle);
			const finalPayload =
				finalEntry?.kind === "message" && finalEntry.role === "assistant"
					? (finalEntry.payload as { text?: unknown; stopReason?: unknown })
					: undefined;
			const acceptedReply = lastTurnReply(submitMessages);
			const replyId = persistence.rowIdOf(acceptedReply?.message);
			const finalAssistantText = acceptedReply?.text ?? (finalMessage ? extractText(finalMessage) : "");
			const workerRunIds = [...collected.dispatches.flatMap((item) => item.runIds), ...collected.harness.runIds];
			const coordinatorTokensAtSettle = persistence.turnUsage(userTurnId) ?? noOutcomeUsage();
			const taskEstablishedAtSettle = deps.getTaskEstablished?.() ?? false;
			const failure = terminalFailureFromAssistantMessage(finalMessage)?.failure ?? failureAtSettle;
			// The reading every surface fails the run on, so turnOutcome (replayed by ACP) and turn.settled share one fact.
			const ending = canceled ? null : classifyTurnEnding(submitMessages);
			const noAnswer = ending?.kind === "no_answer" ? ending.cause : undefined;
			const stopReason =
				typeof finalPayload?.stopReason === "string"
					? finalPayload.stopReason
					: typeof finalMessage?.stopReason === "string"
						? finalMessage.stopReason
						: canceled
							? "aborted"
							: "error";
			const terminal = (): TurnEndTerminal => {
				if (canceled || interviewDismissed)
					return { kind: "cancelled", cause: canceled ? "operator_cancel" : "interview_dismissed" };
				if (jobClockStopped) return { kind: "deadline", cause: "job_clock" };
				if (autonomyStopped) return { kind: "limit", cause: "autonomy_stop" };
				if (guardStoppedAtSettle || synthesisLockAtSettle) return { kind: "limit", cause: "loop_guard" };
				if (toolBudgetLockAtSettle) return { kind: "limit", cause: "tool_budget" };
				if (stopReason === "length") return { kind: "limit", cause: "output_limit" };
				const cap = terminalFailureAtSettle && runCapStopCode(terminalFailureAtSettle.errorMessage);
				if (cap) return { kind: "limit", cause: cap };
				if (failure?.stage === "budget" || failure?.errorClass === "oversized_tool_result")
					return { kind: "limit", cause: failure.errorClass };
				if (failure?.errorClass === "timeout" || failure?.errorClass === "deadline")
					return { kind: "deadline", cause: failure.errorClass };
				if (continuationStopAtSettle) {
					const cause = continuationStopAtSettle.reason;
					return { kind: cause.includes("budget") ? "limit" : "error", cause };
				}
				if (stopReason === "aborted") return { kind: "cancelled", cause: "aborted" };
				if (failure || terminalFailureAtSettle) return { kind: "error", cause: failure?.errorClass ?? "provider_error" };
				if (!finalMessage && !finalPayload) return { kind: "crash", cause: "no_terminal_message" };
				if (stopReason === "error") return { kind: "error", cause: "provider_error" };
				return { kind: "completed" };
			};
			const end = terminal();
			const cached = state.turnSealedCompletion?.observed;
			const observed =
				cached?.leaf === lastTurnIdAtSettle && cached.userTurnId === userTurnId
					? cached
					: turnCallFacts(entriesAtSettle, userTurnId, lastTurnIdAtSettle, deps.session.current()?.cwd ?? process.cwd());
			const { seal } = observed;
			const origin = deps.session.current();
			const capture = origin !== null && deps.telemetry?.telemetryCapture?.(origin).capture.content === true;
			const strip = ({ reason: _r, findings: _f, ...rest }: NonNullable<typeof state.turnReview>) => rest;
			const storedReview = state.turnReview && !capture ? strip(state.turnReview) : state.turnReview;
			const missing = loop.missingOutputs();
			const settledSealed = sealCompletion(
				state.turnCompletion,
				[
					...(state.turnSealedCompletion?.facts ?? []),
					...observed.facts,
					...(loop.headlessObservation?.stopped() ? ["observation_budget" as const] : []),
					...(deps.hostCompletionFacts?.() ?? []),
				],
				missing,
				seal,
				storedReview,
				capture,
			);
			const external = agentRuntime.runtimeResolution.runtime.externalAgentLoop !== undefined;
			const attached = agentRuntime.agent.state.tools.some((tool) => tool.name === ToolNames.Finish);
			const unattended = unattendedTurn({
				headless: deps.headless === true,
				origin: state.currentTurnOrigin?.origin,
				promptOrigin: state.promptOrigin,
			});
			const reason = external ? "unavailable" : attached ? "not_given" : unattended ? "fixed_surface" : "watched";
			const question = end.kind === "completed" ? acceptedReply?.text.trimEnd().split(/\r?\n/u).at(-1)?.trim() : null;
			const questions = question?.endsWith("?") ? [question] : [];
			const turnEnd: TurnEnd = {
				id: newTurnEndId(),
				terminal: end,
				reply:
					replyId && !noAnswer
						? { kind: "ref", turnId: replyId }
						: { kind: "none", reason: noAnswer ?? end.cause ?? "empty" },
				effects: observed.effects,
				claim: state.turnCompletion ? { kind: "declared", ...state.turnCompletion } : { kind: "none", reason },
				assessment: {
					status: "settled",
					facts: settledSealed.facts,
					verdict: settledSealed.assessed,
					...(missing.length ? { missingOutputs: missing } : {}),
				},
				outstanding: turnOutstanding(deps, lastTurnIdAtSettle, userTurnId, submittedAt, workerRunIds, questions),
				...(settledSealed.doubts?.length ? { doubts: settledSealed.doubts } : {}),
				...(state.finishRoundSpent ? { doubtReturned: true as const } : {}),
				...(storedReview !== null ? { review: storedReview } : {}),
				...(state.activeMailTask ? { mailTask: state.activeMailTask } : {}),
			};
			const missingReceipts = canceled ? await workerReceipts.awaitSeal(workerRunIds) : [];
			if (!sameSession()) return true;
			const record = reduceTurnOutcome({
				...collected,
				seal,
				turnId: userTurnId,
				turnIndex,
				continuation,
				finalAssistantText,
				taskEstablished: taskEstablishedAtSettle,
				canceled,
				interviewDismissed,
				...(failure ? { failure: { ...failure, retryAttempts } } : {}),
				...(noAnswer !== undefined ? { noAnswer } : {}),
				tokens: {
					coordinator: coordinatorTokensAtSettle,
					workers: workerReceipts.usage(workerRunIds),
				},
				stopReason,
				durationMs: Math.max(0, performance.now() - submittedAt),
				turnEnd,
			});
			await writeTurnOutcome(record, {
				parentTurnId: lastTurnIdAtSettle,
				stopReason: record.stopReason,
				retries: retryAttempts,
				// The post-tool guard stops between calls, so no call carries its cause; the ledger reply does (CLI-3).
				// A loop-guard or turn-budget-roll stop is the guard's, read off the owner it aborted (C-10).
				cause: canceled
					? "operator_cancel"
					: autonomyStopped
						? "autonomy_stop"
						: jobClockStopped
							? "job_clock"
							: guardStoppedAtSettle
								? "loop_guard"
								: failure?.stage === "harness" && failure.errorClass === "oversized_tool_result"
									? "oversized_tool_result"
									: undefined,
				noAnswer,
				runIds: workerRunIds,
				missing: missingReceipts,
			});
			if (ownsLiveState()) state.turnSealedCompletion = settledSealed;
		} catch (error) {
			emitNotice(
				`[PanCode] turn end could not be stored: ${error instanceof Error ? error.message : String(error)}`,
				"warning",
				"turn-end.write-failed",
			);
		}
	}
	if (!sameSession()) return true;
	if (ownsLiveState()) {
		state.currentPendingSkillPolicy = priorPendingSkillPolicy;
		state.currentAskUserPolicy = priorAskUserPolicy;
		armSkillSurface(pendingSkillPolicy, skillsLoadedBeforeTurn);
		// Safety net for thrown paths where agent_end never delivered;
		// no-op when the agent_end flush already ran.
		context.flushReconciledSnapshot();
	}
	// The guard, not a person and not a newer submit, aborted this owner.
	const guardStopped = guardStoppedAtSettle && !state.disposed && options.isAdmissionCurrent?.() !== false;
	// Runs on every exit path in the same session so a machine turn always receives its real status, even when
	// another prompt already took over live state while receipts sealed.
	if (options.machineTurn !== undefined) {
		const messages = evidence.messages();
		const finalMessage = [...messages].reverse().find((message) => message.role === "assistant");
		const failure = terminalFailureAtSettle;
		const usage = sumRunUsage(messages);
		// An exhausted ladder prunes its failure, so an earlier round's text must not read as success (#445).
		const stop = continuationStopAtSettle;
		// A failure stop outranks a budget crossing in the same turn, so a failing turn cannot escape the cap on one.
		const guardStop =
			stop !== null
				? undefined
				: guardStopped || synthesisLockAtSettle
					? "loop_guard"
					: toolBudgetLockAtSettle
						? "tool_budget"
						: undefined;
		options.machineTurn.onSettled({
			status:
				(!admissionCurrent() && !guardStopped) || canceled || interviewDismissed
					? "canceled"
					: failure || stop || guardStopped || !finalMessage
						? "failed"
						: "succeeded",
			turnId: userTurnId,
			...(failure || stop ? { reason: failure?.errorMessage ?? stop?.reason ?? "" } : {}),
			...(guardStop === undefined ? {} : { stoppedBy: guardStop }),
			...(stop?.retryAfterMs === undefined ? {} : { retryAfterMs: stop.retryAfterMs }),
			...(finalMessage ? { text: extractText(finalMessage) } : {}),
			usage: { tokens: usage.totals.totalTokens, cost: usage.cost },
		});
	}
	if (!ownsLiveState()) return false;
	state.activeUserTurnId = null;
	state.continuation.clearActiveRequestContinuation();
	const guardFailure = state.loopGuardFailure;
	state.loopGuardFailure = null;
	const stepStop = state.stepPolicyStop;
	state.stepPolicyStop = null;
	const stepPolicy = state.currentTurnConstraints?.turnPolicy;
	state.stepTurnScope = null;
	const stepRun = stepPipeline.settle(
		stepPolicy?.stepTool,
		stepPolicy ? stepTurnOutcome(evidence.messages(), stepPolicy.stepTool) : null,
		options.yoloContinuation === true,
		userTurnId,
	);
	// Only a step turn that ended on its own text, or that its step policy ended, leaves a state summary
	// the next step can start from. A failed turn, a loop-guard stop or a real budget crossing stopped
	// mid-step, so its continuation keeps the full history (WTF-P 0.8.3 C5).
	// A submit a session reset or successor turn superseded settles nothing: the chain now belongs to the new owner.
	if (ownsLiveState())
		stepStarts.settle(
			state.currentTurnConstraints,
			lastAssistantText(evidence.messages()),
			!canceled &&
				!interviewDismissed &&
				state.continuation.stop === null &&
				!guardStopped &&
				!state.synthesisToolLock &&
				(!state.toolBudgetLock || stepStop !== null) &&
				detectTerminalFailureFromState(agentRuntime.agent) === null,
			{ sessionId: deps.session?.current()?.id ?? null, leafTurnId: state.lastTurnId },
			userTurnId,
		);
	const continuation =
		options.machineTurn === undefined && !canceled && !interviewDismissed && (admissionCurrent() || guardStopped)
			? yoloContinuationDue(guardStopped, guardFailure, stepStop, stepRun)
			: null;
	state.budgetRoll = null;
	if (options.machineTurn === undefined && ownsLiveState() && continuation === null) {
		const capSpent = state.continuation.yoloContinuations >= TURN_CONTINUATION_CAP;
		// A last turn that made no step call and ended on its own summary did not stop mid-pipeline (N1).
		const settledCleanly =
			!canceled &&
			!interviewDismissed &&
			state.continuation.stop === null &&
			!guardStopped &&
			!state.synthesisToolLock &&
			!state.toolBudgetLock;
		state.lastStepPipeline =
			stepPolicy && stepRun !== null
				? stepPipelineEnd(
						stepPolicy,
						stepRun,
						capSpent,
						settledCleanly,
						canceled ? "cancel" : detectTerminalFailureFromState(agentRuntime.agent) !== null ? "failure" : null,
					)
				: null;
		const named = state.lastStepPipeline?.template
			? `prompt template ${state.lastStepPipeline.template}`
			: "this template";
		if (state.lastStepPipeline?.stoppedBy === "cap")
			emitNotice(
				`The step pipeline of ${named} stopped at the continuation cap (${TURN_CONTINUATION_CAP}) with a step still running, before ${state.lastStepPipeline.stepTool} said it was done.`,
				"warning",
				"step.incomplete",
			);
		else if (state.lastStepPipeline?.stoppedBy === "unreported")
			emitNotice(
				`The step pipeline of ${named} ended on a turn that made no ${state.lastStepPipeline.stepTool} call; the step tool never reported pipelineDone, so whether every step ran is not known.`,
				"info",
				"step.unreported",
			);
		if (state.lastStepPipeline !== null && userTurnId !== null)
			await recordStepPipelineSettled(userTurnId, state.lastStepPipeline);
	}
	// Before a waiting message starts the next turn, or the countdown to a continuation of this one.
	if (!state.continuation.requested) await middleware.endTurn();
	if (
		!state.disposed &&
		ownsLiveState() &&
		options.machineTurn === undefined &&
		!(await queues.resubmitStranded()) &&
		ownsLiveState()
	) {
		if (state.continuation.requested) await queues.resubmitRequestContinuation();
		else if (continuation !== null) {
			// Read before the resubmit appends anything: the stopped turn's own last call.
			const lastToolCall = lastToolCallOf(evidence.messages());
			await continueStoppedTurn(continuation, generation, options.constraints, lastToolCall, userTurnId);
		}
	}
	return false;
}
