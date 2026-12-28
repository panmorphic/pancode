// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { replySegment, userTurnStartIndex } from "../../core/answer-segments.js";
import type { CompletionDeclaration } from "../../core/completion.js";
import { type JobRecord, TURN_CONTINUATION_CAP } from "../../core/job-types.js";
import type { PendingSkillToolPolicy } from "../../core/skill-activation.js";
import { ToolNames } from "../../core/tool-names.js";
import { effectiveToolCall } from "../../core/tool-surface.js";
import { runCapStopCode } from "../../core/turn-constraints.js";
import {
	assessTurnEnd,
	type CompletionFact,
	newTurnEndId,
	type TurnEnd,
	type TurnEndClaim,
	type TurnEndOutstanding,
	type TurnEndReply,
	type TurnEndRunningHandle,
	type TurnEndTerminal,
} from "../../core/turn-end.js";
import { isRecord } from "../../core/type-guards.js";
import { standingFailedCheck } from "../../domains/safety/finish-contract.js";
import { capabilityEntries, stringFromFirst } from "../../domains/safety/finish-entries.js";
import { BUDGET_ROLL_REASON } from "../../domains/safety/index.js";
import type { SessionEntry } from "../../domains/session/entries.js";
import { foldTaskBoard } from "../../domains/session/index.js";
import { activePath } from "../../domains/session/tree/active-path.js";
import type { AgentMessage } from "../../engine/types.js";
import { reduceTurnOutcome } from "../../lib/turn-control/index.js";
import { finalizeAskUserInterviewForHost } from "../../tools/ask-user.js";
import { sealCompletion, unattendedTurn } from "../../tools/finish.js";
import type { AskUserToolPolicy } from "../../tools/registry/contract.js";
import type { ChatSubmitOptions, StepPipelineEnd } from "../chat-loop.js";
import { lastToolCallOf } from "../continuation-tool-call.js";
import type { SubmitEvidence } from "../run-evidence.js";
import { type StepRun, stepTurnOutcome } from "../step-start.js";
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
import { lastAssistantText } from "./steering.js";
import { isRedirectReason, type SubmitTurn } from "./submit-turn.js";
import { collectTurnEffects } from "./tool-options.js";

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

/** Extract the closing question line from a completed reply that ended with `?`. */
function closingQuestionLine(text: string): string | null {
	const trimmed = text.trim();
	if (!trimmed.endsWith("?")) return null;
	const line = trimmed
		.split(/\r?\n/u)
		.map((part) => part.trim())
		.filter((part) => part.length > 0)
		.at(-1);
	return line?.endsWith("?") ? line : trimmed;
}

/**
 * Resolve ONLY an accepted reply from THIS submit's evidence messages and its actual persisted ledger row id.
 * Rejected replies (such as a refused `finish` stamped `pancodeFinishRefused`) return null via `replySegment` and
 * never fall back to scanning raw persisted `payload.text`.
 */
function resolveAcceptedTurnReply(
	submitMessages: ReadonlyArray<AgentMessage>,
	rowIdOf: (message: unknown) => string | undefined,
): { text: string; turnId: string } | null {
	const start = userTurnStartIndex(submitMessages, submitMessages.length);
	for (let index = submitMessages.length - 1; index >= start; index -= 1) {
		const message = submitMessages[index];
		const text = replySegment(message);
		if (text === null) continue;
		const turnId = rowIdOf(message);
		if (turnId !== undefined) return { text, turnId };
	}
	return null;
}

interface TurnReceiptHandles {
	approvals: string[];
	shellIds: Set<string>;
	attachedOrMonitoredRunIds: Set<string>;
	detachedRunIds: Set<string>;
	/** Latest JobRecord snapshot per job id seen in this submit's tool results, in chronological order. */
	latestJobs: Map<string, { id: string; state: unknown; label?: string; dependedOn: boolean }>;
}

function jobSpecLabel(spec: unknown): string | undefined {
	if (!isRecord(spec) || !isRecord(spec.runner)) return undefined;
	if (spec.runner.kind === "command" && Array.isArray(spec.runner.argv)) {
		const cmd = spec.runner.argv.filter((part): part is string => typeof part === "string").join(" ");
		return cmd.length > 0 ? cmd : undefined;
	}
	if (spec.runner.kind === "main" && typeof spec.runner.prompt === "string") {
		const text = spec.runner.prompt.trim();
		return text.length > 0 ? text.slice(0, 80) : undefined;
	}
	if (
		spec.runner.kind === "mcp_event" &&
		typeof spec.runner.server === "string" &&
		typeof spec.runner.event === "string"
	) {
		return `${spec.runner.server}:${spec.runner.event}`;
	}
	return undefined;
}

function jobSpecDependedOn(spec: unknown): boolean {
	if (!isRecord(spec)) return true;
	const runnerKind = isRecord(spec.runner) ? spec.runner.kind : spec.runner;
	const onMatchKind = isRecord(spec.onMatch) ? spec.onMatch.kind : spec.onMatch;
	return runnerKind === "main" || onMatchKind === "main_turn";
}

function recordJobResult(
	latestJobs: TurnReceiptHandles["latestJobs"],
	details: Record<string, unknown> | null,
	isError: boolean,
): void {
	if (isError || !isRecord(details?.job) || typeof details.job.id !== "string") return;
	const id = details.job.id;
	const label = jobSpecLabel(details.job.spec);
	latestJobs.set(id, {
		id,
		state: details.job.state,
		...(label ? { label } : {}),
		dependedOn: jobSpecDependedOn(details.job.spec),
	});
}

function recordDispatchOrMonitorHandles(
	toolName: string,
	args: Record<string, unknown> | undefined,
	details: Record<string, unknown> | null,
	out: TurnReceiptHandles,
): void {
	if (details === null) return;
	if (typeof details.backgroundId === "string") out.shellIds.add(details.backgroundId);
	if (toolName === ToolNames.Monitor) {
		if (typeof args?.shell_id === "string") out.shellIds.add(args.shell_id);
		if (typeof args?.run_id === "string") out.attachedOrMonitoredRunIds.add(args.run_id);
		if (typeof details.runId === "string") out.attachedOrMonitoredRunIds.add(details.runId);
		if (Array.isArray(details.runs)) {
			for (const run of details.runs) {
				if (isRecord(run) && typeof run.runId === "string") out.attachedOrMonitoredRunIds.add(run.runId);
			}
		}
		return;
	}
	if (toolName === ToolNames.Dispatch && args?.list !== true) {
		const detached = args?.detach === true || details.detached === true;
		const target = detached ? out.detachedRunIds : out.attachedOrMonitoredRunIds;
		if (Array.isArray(details.runs)) {
			for (const run of details.runs) {
				if (typeof run === "string") target.add(run);
				else if (isRecord(run) && typeof run.runId === "string") target.add(run.runId);
			}
		}
	}
}

/** Collect per-handle references and approvals touched by THIS submit from its durable receipts (or fallback messages). */
function collectTurnReceiptHandles(
	entries: ReadonlyArray<SessionEntry>,
	userTurnId: string,
	leafTurnId: string | null,
	fallbackMessages: ReadonlyArray<unknown>,
): TurnReceiptHandles {
	const out: TurnReceiptHandles = {
		approvals: [],
		shellIds: new Set(),
		attachedOrMonitoredRunIds: new Set(),
		detachedRunIds: new Set(),
		latestJobs: new Map(),
	};
	const branch = activePath(entries, leafTurnId ?? undefined);
	const startIdx = branch.findIndex((entry) => entry.turnId === userTurnId);
	const turnEntries = startIdx >= 0 ? branch.slice(startIdx + 1) : [];
	const hasDurable = turnEntries.some((entry) => entry.kind === "message" && entry.role === "tool_result");
	if (hasDurable) {
		const calls = new Map<string, { toolName: string; args: Record<string, unknown> | undefined }>();
		for (const entry of capabilityEntries(turnEntries)) {
			const record = isRecord(entry) ? entry : null;
			if (record?.kind !== "message") continue;
			const payload = isRecord(record.payload) ? record.payload : null;
			if (payload === null) continue;
			const callId = stringFromFirst(payload, ["toolCallId", "tool_call_id", "id"]);
			if (record.role === "tool_call" && callId !== null) {
				const rawName = stringFromFirst(payload, ["name", "toolName", "tool"]);
				if (rawName !== null) {
					calls.set(callId, effectiveToolCall(rawName, payload.args ?? payload.arguments ?? payload.input));
				}
				continue;
			}
			if (record.role !== "tool_result") continue;
			const result = isRecord(payload.result) ? payload.result : null;
			const details = isRecord(result?.details) ? result.details : null;
			const call = callId !== null ? calls.get(callId) : undefined;
			const rawToolName = typeof payload.toolName === "string" ? payload.toolName : (call?.toolName ?? "");
			const effective = call ?? effectiveToolCall(rawToolName, undefined, details ?? undefined);
			if (
				(payload.unresolved === true || details?.unresolved === true) &&
				(details?.reasonCode === "permission_required" || details?.decision === "ask" || payload.decision === "ask")
			) {
				const label = effective.toolName || "tool";
				if (!out.approvals.includes(label)) out.approvals.push(label);
			}
			const isError = payload.isError === true || payload.error === true || payload.outcome === "error";
			if (effective.toolName === ToolNames.Job) recordJobResult(out.latestJobs, details, isError);
			recordDispatchOrMonitorHandles(effective.toolName, effective.args, details, out);
		}
		return out;
	}
	const calls = new Map<string, { toolName: string; args: Record<string, unknown> | undefined }>();
	const start = userTurnStartIndex(fallbackMessages, fallbackMessages.length);
	for (let cursor = start; cursor < fallbackMessages.length; cursor += 1) {
		const message = fallbackMessages[cursor] as
			| {
					role?: unknown;
					content?: unknown;
					toolCallId?: unknown;
					toolName?: unknown;
					isError?: unknown;
					details?: unknown;
			  }
			| null
			| undefined;
		if (message?.role === "assistant" && Array.isArray(message.content)) {
			for (const block of message.content as Array<{
				type?: unknown;
				id?: unknown;
				name?: unknown;
				arguments?: unknown;
			}>) {
				if (block?.type === "toolCall" && typeof block.id === "string" && typeof block.name === "string") {
					calls.set(block.id, effectiveToolCall(block.name, block.arguments));
				}
			}
			continue;
		}
		if (message?.role !== "toolResult") continue;
		const details = isRecord(message.details) ? message.details : null;
		const call = typeof message.toolCallId === "string" ? calls.get(message.toolCallId) : undefined;
		const effective =
			call ??
			effectiveToolCall(typeof message.toolName === "string" ? message.toolName : "", undefined, details ?? undefined);
		if (details?.unresolved === true && (details.reasonCode === "permission_required" || details.decision === "ask")) {
			const label = effective.toolName || "tool";
			if (!out.approvals.includes(label)) out.approvals.push(label);
		}
		if (effective.toolName === ToolNames.Job) recordJobResult(out.latestJobs, details, message.isError === true);
		recordDispatchOrMonitorHandles(effective.toolName, effective.args, details, out);
	}
	return out;
}

/** Pre-yield immutable snapshot of the ending turn so an async receipt wait never reads a successor turn's live state. */
interface TurnEndSnapshot {
	readonly headless: boolean;
	readonly externalLoop: boolean;
	readonly finishAttached: boolean;
	readonly turnOrigin: string | undefined;
	readonly promptOrigin: string | null;
	readonly turnCompletion: CompletionDeclaration | null;
	readonly provisionalFacts: readonly CompletionFact[];
	readonly hostFacts: readonly CompletionFact[];
	readonly standingRedFacts: readonly CompletionFact[];
	readonly missingOutputs: readonly string[];
	readonly entries: ReadonlyArray<SessionEntry>;
	readonly submitMessages: ReadonlyArray<AgentMessage>;
	readonly userTurnId: string;
	readonly lastTurnId: string | null;
	readonly workspaceRoot: string;
	readonly sessionId: string | null;
	readonly acceptedReply: { text: string; turnId: string } | null;
	readonly askUserOpenQuestions: readonly string[];
	readonly runningShells: ReadonlyArray<{ id: string; command: string; operator?: "shared" | "private" }>;
	readonly liveJobs: ReadonlyArray<JobRecord> | null;
	readonly uncollectedDetachedRunIds: ReadonlySet<string>;
	readonly openTaskRunIds: ReadonlySet<string>;
}

/** Build the single host-owned TurnEnd record purely from a pre-yield snapshot; mutates no live state. */
function buildSettledTurnEnd(
	snapshot: TurnEndSnapshot,
	outcome: {
		workerRunIds: ReadonlyArray<string>;
		runningWorkers: ReadonlyMap<string, { agentId: string }>;
		stopReason: string;
		canceled: boolean;
		interviewDismissed: boolean;
		jobClockStopped: boolean;
		autonomyStopped: boolean;
		guardStoppedAtSettle: boolean;
		synthesisLockAtSettle: boolean;
		toolBudgetLockAtSettle: boolean;
		failure: { stage?: string; errorClass?: string } | undefined;
		terminalFailureAtSettle: { errorMessage: string } | null;
		continuationStopAtSettle: { reason: string; retryAfterMs?: number } | null;
		noAnswer: string | undefined;
	},
): TurnEnd {
	const capCode = outcome.terminalFailureAtSettle
		? runCapStopCode(outcome.terminalFailureAtSettle.errorMessage)
		: undefined;
	const terminal: TurnEndTerminal = outcome.canceled
		? { kind: "cancelled", cause: "operator_cancel" }
		: outcome.interviewDismissed
			? { kind: "cancelled", cause: "interview_dismissed" }
			: outcome.jobClockStopped
				? { kind: "deadline", cause: "job_clock" }
				: outcome.autonomyStopped
					? { kind: "limit", cause: "autonomy_stop" }
					: outcome.guardStoppedAtSettle || outcome.synthesisLockAtSettle
						? { kind: "limit", cause: "loop_guard" }
						: outcome.toolBudgetLockAtSettle
							? { kind: "limit", cause: "tool_budget" }
							: outcome.stopReason === "length"
								? { kind: "limit", cause: "output_limit" }
								: outcome.failure?.stage === "budget"
									? { kind: "limit", cause: outcome.failure.errorClass || "budget" }
									: outcome.failure?.stage === "harness" && outcome.failure.errorClass === "oversized_tool_result"
										? { kind: "limit", cause: "oversized_tool_result" }
										: capCode !== undefined
											? { kind: "limit", cause: capCode }
											: outcome.failure?.errorClass === "deadline" || outcome.failure?.errorClass === "timeout"
												? { kind: "deadline", cause: outcome.failure.errorClass }
												: outcome.failure !== undefined
													? { kind: "error", cause: outcome.failure.errorClass || "error" }
													: outcome.continuationStopAtSettle !== null
														? {
																kind: outcome.continuationStopAtSettle.reason.includes("budget") ? "limit" : "error",
																cause: outcome.continuationStopAtSettle.reason,
															}
														: outcome.stopReason === "aborted"
															? { kind: "cancelled", cause: "aborted" }
															: outcome.stopReason === "error"
																? { kind: "error", cause: "provider_error" }
																: { kind: "completed" };
	const reply: TurnEndReply =
		terminal.kind === "cancelled"
			? { kind: "none", reason: terminal.cause ?? "cancelled" }
			: outcome.noAnswer !== undefined
				? { kind: "none", reason: outcome.noAnswer }
				: snapshot.acceptedReply !== null
					? { kind: "ref", turnId: snapshot.acceptedReply.turnId }
					: { kind: "none", reason: terminal.kind === "completed" ? "empty" : (terminal.cause ?? terminal.kind) };
	const effects = collectTurnEffects({
		entries: snapshot.entries,
		userTurnId: snapshot.userTurnId,
		leafTurnId: snapshot.lastTurnId,
		workspaceRoot: snapshot.workspaceRoot,
		fallbackMessages: snapshot.submitMessages,
	});
	const unwatched = unattendedTurn({
		headless: snapshot.headless,
		origin: snapshot.turnOrigin,
		promptOrigin: snapshot.promptOrigin,
	});
	const claim: TurnEndClaim =
		snapshot.turnCompletion !== null
			? { kind: "declared", ...snapshot.turnCompletion }
			: {
					kind: "none",
					reason: snapshot.externalLoop
						? "unavailable"
						: snapshot.finishAttached
							? "not_given"
							: unwatched
								? "fixed_surface"
								: "watched",
				};
	const settledFacts = [...snapshot.provisionalFacts, ...snapshot.standingRedFacts, ...snapshot.hostFacts];
	const assessment = assessTurnEnd(claim, settledFacts, snapshot.missingOutputs, "settled");
	const receiptHandles = collectTurnReceiptHandles(
		snapshot.entries,
		snapshot.userTurnId,
		snapshot.lastTurnId,
		snapshot.submitMessages,
	);
	const questions: string[] = [...snapshot.askUserOpenQuestions];
	if (terminal.kind === "completed" && reply.kind === "ref" && snapshot.acceptedReply !== null) {
		const q = closingQuestionLine(snapshot.acceptedReply.text);
		if (q !== null && !questions.includes(q)) questions.push(q);
	}
	const handles: TurnEndRunningHandle[] = [];
	const seenJobs = new Set<string>();
	if (snapshot.liveJobs !== null) {
		const liveById = new Map(snapshot.liveJobs.map((job) => [job.id, job]));
		for (const [jobId, touched] of receiptHandles.latestJobs) {
			const live = liveById.get(jobId);
			const actualState = live !== undefined ? live.state : touched.state;
			if (actualState !== "active") continue;
			seenJobs.add(jobId);
			const label = (live !== undefined ? jobSpecLabel(live.spec) : undefined) ?? touched.label;
			const dependedOn = live !== undefined ? jobSpecDependedOn(live.spec) : touched.dependedOn;
			handles.push({ kind: "job", id: jobId, ...(label ? { label } : {}), dependedOn });
		}
		for (const live of snapshot.liveJobs) {
			if (live.state !== "active" || seenJobs.has(live.id)) continue;
			if (snapshot.sessionId !== null && live.owner.sessionId !== snapshot.sessionId) continue;
			seenJobs.add(live.id);
			const label = jobSpecLabel(live.spec);
			handles.push({
				kind: "job",
				id: live.id,
				...(label ? { label } : {}),
				dependedOn: false,
			});
		}
	} else {
		for (const touched of receiptHandles.latestJobs.values()) {
			if (touched.state !== "active") continue;
			handles.push({
				kind: "job",
				id: touched.id,
				...(touched.label ? { label: touched.label } : {}),
				dependedOn: touched.dependedOn,
			});
		}
	}
	for (const shell of snapshot.runningShells) {
		if (shell.operator === "private") continue;
		// Only a shell started or awaited by THIS turn makes this turn `waiting`; an unrelated turn sees it as `dependedOn: false`.
		const dependedOn = shell.operator === undefined && receiptHandles.shellIds.has(shell.id);
		handles.push({ kind: "shell", id: shell.id, label: shell.command, dependedOn });
	}
	const seenDispatch = new Set<string>();
	for (const runId of [
		...outcome.workerRunIds,
		...receiptHandles.attachedOrMonitoredRunIds,
		...receiptHandles.detachedRunIds,
	]) {
		if (seenDispatch.has(runId)) continue;
		seenDispatch.add(runId);
		const running = outcome.runningWorkers.get(runId);
		if (!running) continue;
		// Per-handle dependency: attached/monitored by this turn, tied to an open board task, or an uncollected detached
		// run in a headless process that ends with this turn.
		const dependedOn =
			receiptHandles.attachedOrMonitoredRunIds.has(runId) ||
			snapshot.openTaskRunIds.has(runId) ||
			(snapshot.headless && receiptHandles.detachedRunIds.has(runId) && snapshot.uncollectedDetachedRunIds.has(runId));
		handles.push({ kind: "dispatch", id: runId, label: running.agentId, dependedOn });
	}
	const outstanding: TurnEndOutstanding = { questions, approvals: receiptHandles.approvals, handles };
	return { id: newTurnEndId(), terminal, reply, effects, claim, assessment, outstanding };
}

/** Build the pre-yield snapshot of the ending turn's state, entries, handles, and standing check facts. */
function snapshotTurnEndForSettle(input: {
	loop: ChatLoopScope;
	state: ChatLoopSubmitState;
	agentRuntime: AgentRuntime;
	askUserPolicy: AskUserToolPolicy | undefined;
	userTurnId: string;
	lastTurnIdAtSettle: string | null;
	entriesAtSettle: ReadonlyArray<SessionEntry>;
	submitMessages: ReadonlyArray<AgentMessage>;
	acceptedReply: { text: string; turnId: string } | null;
}): TurnEndSnapshot {
	const { loop, state, agentRuntime, askUserPolicy, userTurnId, lastTurnIdAtSettle, entriesAtSettle, submitMessages } =
		input;
	const { deps } = loop;
	const sessionMeta = deps.session?.current();
	const sessionId = sessionMeta?.id ?? null;
	const workspaceRoot = sessionMeta?.cwd || process.cwd();
	const standingRedFacts: CompletionFact[] = (() => {
		try {
			return entriesAtSettle.length > 0 &&
				standingFailedCheck({
					sessionEntries: entriesAtSettle,
					workspaceRoot,
					assistantTurnId: lastTurnIdAtSettle,
				})
				? ["failed_check"]
				: [];
		} catch {
			// Standing check read never blocks turn settlement.
			return [];
		}
	})();
	const openTaskRunIds = new Set<string>();
	const boardAtSettle = foldTaskBoard(activePath(entriesAtSettle, lastTurnIdAtSettle ?? undefined));
	for (const task of boardAtSettle?.tasks ?? []) {
		if (task.status !== "pending" && task.status !== "active") continue;
		for (const run of task.runs ?? []) openTaskRunIds.add(run.id);
	}
	const uncollectedDetachedRunIds = new Set<string>();
	try {
		for (const batch of deps.outcomeDispatch?.detached?.list() ?? []) {
			if (batch.collectedAt !== null) continue;
			for (const item of batch.runs) uncollectedDetachedRunIds.add(item.runId);
		}
	} catch {
		// Detached batch read is best-effort.
	}
	const askUserOpenQuestions: string[] = [];
	if (askUserPolicy && askUserPolicy.status === "active") {
		for (const round of askUserPolicy.rounds) {
			for (const item of round.questions) {
				if (!askUserOpenQuestions.includes(item.question)) askUserOpenQuestions.push(item.question);
			}
		}
	}
	return {
		headless: deps.headless === true,
		externalLoop: agentRuntime.runtimeResolution.runtime.externalAgentLoop !== undefined,
		finishAttached: agentRuntime.agent.state.tools.some((tool) => tool.name === ToolNames.Finish),
		turnOrigin: state.currentTurnOrigin?.origin,
		promptOrigin: state.promptOrigin,
		turnCompletion: state.turnCompletion ? structuredClone(state.turnCompletion) : null,
		provisionalFacts: [...(state.turnEndAssessment?.facts ?? state.turnSealedCompletion?.facts ?? [])],
		hostFacts: [
			...(loop.headlessObservation?.stopped() === true ? (["observation_budget"] as const) : []),
			...(deps.hostCompletionFacts?.() ?? []),
		],
		standingRedFacts,
		missingOutputs: loop.missingOutputs(),
		entries: entriesAtSettle,
		submitMessages,
		userTurnId,
		lastTurnId: lastTurnIdAtSettle,
		workspaceRoot,
		sessionId,
		acceptedReply: input.acceptedReply,
		askUserOpenQuestions,
		runningShells: (deps.backgroundWork?.list(sessionId) ?? [])
			.filter((shell) => shell.state === "running")
			.map((shell) => ({
				id: shell.id,
				command: shell.command,
				...(shell.operator !== undefined ? { operator: shell.operator } : {}),
			})),
		liveJobs: deps.jobOperations ? [...deps.jobOperations.list()] : null,
		uncollectedDetachedRunIds,
		openTaskRunIds,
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
			const messagesAtSettle = [...agentRuntime.agent.state.messages];
			const finalMessage = [...(submitMessages.length > 0 ? submitMessages : messagesAtSettle)]
				.reverse()
				.find((message) => message.role === "assistant");
			const entriesAtSettle = [...(deps.readSessionEntries?.() ?? [])];
			const finalEntry = entriesAtSettle.find((entry) => entry.turnId === lastTurnIdAtSettle);
			const finalPayload =
				finalEntry?.kind === "message" && finalEntry.role === "assistant"
					? (finalEntry.payload as { text?: unknown; stopReason?: unknown })
					: undefined;
			const acceptedReply = resolveAcceptedTurnReply(
				submitMessages.length > 0 ? submitMessages : messagesAtSettle,
				(message) => persistence.rowIdOf(message),
			);
			const finalAssistantText =
				acceptedReply !== null
					? acceptedReply.text
					: finalMessage
						? extractText(finalMessage)
						: typeof finalPayload?.text === "string"
							? finalPayload.text
							: "";
			const workerRunIds = [...collected.dispatches.flatMap((item) => item.runIds), ...collected.harness.runIds];
			const snapshot = snapshotTurnEndForSettle({
				loop,
				state,
				agentRuntime,
				askUserPolicy,
				userTurnId,
				lastTurnIdAtSettle,
				entriesAtSettle,
				submitMessages: submitMessages.length > 0 ? submitMessages : messagesAtSettle,
				acceptedReply,
			});
			const coordinatorTokensAtSettle = persistence.turnUsage(userTurnId) ?? noOutcomeUsage();
			const taskEstablishedAtSettle = deps.getTaskEstablished?.() ?? false;
			const missingReceipts = canceled ? await workerReceipts.awaitSeal(workerRunIds) : [];
			if (!sameSession()) return true;
			const failure = terminalFailureFromAssistantMessage(finalMessage)?.failure ?? failureAtSettle;
			// The reading every surface fails the run on, so turnOutcome (replayed by ACP) and turn.settled share one fact.
			const ending = canceled ? null : classifyTurnEnding(snapshot.submitMessages);
			const noAnswer = ending?.kind === "no_answer" ? ending.cause : undefined;
			const stopReason =
				typeof finalPayload?.stopReason === "string"
					? finalPayload.stopReason
					: typeof finalMessage?.stopReason === "string"
						? finalMessage.stopReason
						: canceled
							? "aborted"
							: "error";
			const receiptHandlesAtSettle = collectTurnReceiptHandles(
				snapshot.entries,
				snapshot.userTurnId,
				snapshot.lastTurnId,
				snapshot.submitMessages,
			);
			const runningWorkers = new Map<string, { agentId: string }>();
			for (const runId of [
				...workerRunIds,
				...receiptHandlesAtSettle.attachedOrMonitoredRunIds,
				...receiptHandlesAtSettle.detachedRunIds,
			]) {
				if (runningWorkers.has(runId)) continue;
				const run = deps.outcomeDispatch?.getRun(runId);
				if (run && (run.status === "queued" || run.status === "running")) {
					runningWorkers.set(runId, { agentId: run.agentId });
				}
			}
			const turnEnd = buildSettledTurnEnd(snapshot, {
				workerRunIds,
				runningWorkers,
				stopReason,
				canceled,
				interviewDismissed,
				jobClockStopped,
				autonomyStopped,
				guardStoppedAtSettle,
				synthesisLockAtSettle,
				toolBudgetLockAtSettle,
				failure,
				terminalFailureAtSettle,
				continuationStopAtSettle,
				noAnswer,
			});
			const settledSealed = sealCompletion(snapshot.turnCompletion, turnEnd.assessment.facts, snapshot.missingOutputs);
			const record = reduceTurnOutcome({
				...collected,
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
			// Publish live state only after the turnOutcome row persisted and only if no successor submit took ownership.
			if (ownsLiveState()) {
				state.turnEndAssessment = turnEnd.assessment;
				state.turnSealedCompletion = settledSealed;
				state.lastTurnEnd = turnEnd;
			}
			// A continuation extends the operator turn it followed, so the gap the
			// next operator message reports runs from the end of the whole chain.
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
