// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { AsyncLocalStorage } from "node:async_hooks";
import { finishReplyStands, userTurnStartIndex } from "../../core/answer-segments.js";
import type { PancodeSettings } from "../../core/config.js";
import { continuationCountsAgainstCap, TURN_CONTINUATION_CAP } from "../../core/job-types.js";
import { mainRoute } from "../../core/route-layers.js";
import { resourceLimitsFromSettings } from "../../core/sandbox/resource-limits.js";
import { findToolCallMessage, observedToolCallOrigin, toolCallBatch } from "../../core/telemetry/context.js";
import { ToolNames } from "../../core/tool-names.js";
import { effectiveToolCall } from "../../core/tool-surface.js";
import { routeCallsPerRound, turnBudgetWidthScale } from "../../core/turn-budget-width.js";
import type { TurnEndEffects } from "../../core/turn-end.js";
import { isRecord } from "../../core/type-guards.js";
import {
	acceptsImageInput,
	modelCandidatesForStatus,
	resolveModelCapabilities,
} from "../../domains/providers/index.js";
import { heredocDataWriteTargets } from "../../domains/safety/command-path-walks.js";
import {
	capabilityEntries,
	ranToNonzeroExitResultId,
	stringFromFirst,
	successfulToolResultId,
} from "../../domains/safety/finish-entries.js";
import { mutatingReceipts, mutationPathsForTool } from "../../domains/safety/finish-mutations.js";
import { isMutatingToolCall } from "../../domains/safety/mutating-call.js";
import type { SessionEntry } from "../../domains/session/entries.js";
import { absentOutputs, namedOutputs } from "../../domains/session/output-obligations.js";
import type { RetrySettings } from "../../domains/session/retry.js";
import { activePath } from "../../domains/session/tree/active-path.js";
import { cacheLifetimeMs } from "../../engine/cache-keepalive.js";
import { createHeadlessObservationPool } from "../../tools/observation.js";
import type { ToolInvokeOptions } from "../../tools/registry/contract.js";
import type { CreateChatLoopDeps } from "../chat-loop.js";
import type { ChatLoopToolOptionsState, TurnStop } from "../turn-state.js";
import { normalizeRetrySettings } from "./policy.js";
import type { ChatLoopScope } from "./scope.js";

/**
 * Whether a turn the per-turn tool budget ends now is continued without the operator, as `yoloContinuationDue`
 * decides when it settles: yolo, not a machine turn (its job decides), and the stop it settles on not capped. A plain
 * budget crossing never counts against the cap, so it continues past it; a turn whose tools the loop guard already
 * locked, or that failed, settles on a counted stop and does not once the cap is spent (CLI-H1).
 */
export function budgetCrossingContinues(input: {
	yolo: boolean;
	machineTurn: boolean;
	failure: TurnStop | null;
	locked: boolean;
	continuations: number;
}): boolean {
	const failure = input.failure;
	if (!input.yolo || input.machineTurn || failure?.cause === "wait_past_budget" || failure?.cause === "stream_stall")
		return false;
	const cause = failure !== null ? failure.cause : input.locked ? "loop_guard" : "tool_budget";
	return !(continuationCountsAgainstCap(cause) && input.continuations >= TURN_CONTINUATION_CAP);
}

/** The per-call bounds settings put on every tool invocation: the bash idle timeout and the main session's resource ceilings. */
function toolLimitOptions(safety: PancodeSettings["safety"]): Pick<ToolInvokeOptions, "bashIdleMs" | "resourceLimits"> {
	const resourceLimits = resourceLimitsFromSettings(safety.resources.main);
	return {
		...(safety.limits.bashIdleTimeoutMs > 0 ? { bashIdleMs: safety.limits.bashIdleTimeoutMs } : {}),
		...(resourceLimits === undefined ? {} : { resourceLimits }),
	};
}

/** The chat loop's settings-derived helpers and the per-run context its tool invocations read. */
export function createChatLoopToolOptions(deps: CreateChatLoopDeps, state: ChatLoopToolOptionsState) {
	const visionModelOptions = (): string[] => {
		const options: string[] = [];
		for (const status of deps.providers.list()) {
			for (const candidate of modelCandidatesForStatus(status)) {
				const caps = resolveModelCapabilities(status, candidate.id, deps.providers.knowledgeBase);
				if (!acceptsImageInput({ runtimeId: status.runtime?.id ?? status.connection.runtime, vision: caps.vision }))
					continue;
				options.push(`${status.connection.id}/${candidate.id}`);
				if (options.length === 5) return options;
			}
		}
		return options;
	};

	/**
	 * Which of the two settings is actually missing when the runtime resolves to
	 * null. Both halves produce the same operator-facing notice, but a machine
	 * consumer of the reason (the ACP server reports it as `data.reason`) needs
	 * to tell "no orchestrator at all" from "a connection that names no model", and
	 * collapsing them sent a client with a configured connection to the wrong fix.
	 */
	const nullRuntimeAdmissionReason = (): string => {
		const main = mainRoute(deps.getSettings());
		const connection = main?.connection.trim() ?? "";
		const model = main?.model?.trim() ?? "";
		return connection.length > 0 && model.length === 0 ? "model-not-configured" : "orchestrator-not-configured";
	};

	const retrySettings = (): RetrySettings => normalizeRetrySettings(deps.getSettings().chat.retry);

	const hostRunContext = new AsyncLocalStorage<ToolInvokeOptions["hostRun"]>();
	// A headless run's observation pool rolls once spent instead of capping the run (CLI-P42); attended turns keep theirs.
	const headlessObservation = deps.headless === true ? createHeadlessObservationPool() : null;
	// M-4: the outputs this session's operator prompts named with an `output: <path>` line that do not exist now.
	const missingOutputs = (): string[] =>
		absentOutputs(
			namedOutputs(activePath(deps.readSessionEntries?.() ?? [], state.lastTurnId ?? undefined)),
			process.cwd(),
		);
	return {
		visionModelOptions,
		nullRuntimeAdmissionReason,
		retrySettings,
		hostRunContext,
		headlessObservation,
		missingOutputs,
	};
}

interface ChainWriteInfo {
	writingStepPaths: Map<string, string[]>;
	allPaths: string[];
}

function chainWriteInfoFromArgs(args: unknown): ChainWriteInfo | null {
	if (!isRecord(args) || args.op !== "chain") return null;
	const writingStepPaths = new Map<string, string[]>();
	const allPaths: string[] = [];
	if (Array.isArray(args.steps)) {
		const used = new Set<string>();
		for (const step of args.steps) {
			if (isRecord(step) && typeof step.id === "string" && step.id.trim().length > 0) used.add(step.id.trim());
		}
		for (let index = 0; index < args.steps.length; index += 1) {
			const step = args.steps[index];
			if (!isRecord(step) || typeof step.capability !== "string") continue;
			let id: string;
			if (typeof step.id === "string" && step.id.trim().length > 0) {
				id = step.id.trim();
			} else {
				id = `s${index + 1}`;
				for (let n = 2; used.has(id); n += 1) id = `s${index + 1}_${n}`;
				used.add(id);
			}
			const { toolName, args: stepArgs } = effectiveToolCall(step.capability, step.args);
			const paths = mutationPathsForTool(toolName, stepArgs);
			if (paths.length > 0) {
				writingStepPaths.set(id, paths);
				for (const path of paths) if (!allPaths.includes(path)) allPaths.push(path);
			}
		}
	}
	return { writingStepPaths, allPaths };
}

function chainResultPaths(details: unknown, info: ChainWriteInfo | undefined): string[] {
	const paths: string[] = [];
	const push = (list: ReadonlyArray<string>) => {
		for (const item of list) if (item.length > 0 && !paths.includes(item)) paths.push(item);
	};
	if (isRecord(details)) {
		if (Array.isArray(details.chainResults)) {
			for (const child of details.chainResults.slice(0, 16)) {
				if (!isRecord(child) || child.isError === true || typeof child.capability !== "string") continue;
				if (isRecord(child.args)) {
					const { toolName, args } = effectiveToolCall(child.capability, child.args);
					push(mutationPathsForTool(toolName, args));
				}
				if (typeof child.id === "string") {
					const stepPaths = info?.writingStepPaths.get(child.id);
					if (stepPaths) push(stepPaths);
				}
			}
			return paths;
		}
		if (Array.isArray(details.steps)) {
			for (const row of details.steps.slice(0, 16)) {
				if (!isRecord(row) || row.isError === true) continue;
				if (row.kind !== "ok" && !(row.kind === undefined && row.isError === false)) continue;
				if (typeof row.id === "string") {
					const stepPaths = info?.writingStepPaths.get(row.id);
					if (stepPaths) push(stepPaths);
				}
			}
			return paths;
		}
	}
	if (info) push(info.allPaths);
	return paths;
}

function collectDispatchRunEffects(
	details: unknown,
	addPath: (target: string) => void,
	noteUnknown: (reason: string) => void,
): void {
	if (!isRecord(details) || !Array.isArray(details.runs)) return;
	for (const run of details.runs) {
		const placement = isRecord(run) && isRecord(run.placement) ? run.placement : null;
		if (placement?.mode === "current" && Array.isArray(placement.changedPaths)) {
			for (const item of placement.changedPaths) if (typeof item === "string") addPath(item);
		} else if (placement?.mode === "worktree" && placement.apply === "merge" && placement.applied === true) {
			noteUnknown("merged_worktree");
		}
	}
}

function collectTurnEffectsFromMessages(
	messages: ReadonlyArray<unknown>,
	addPath: (target: string) => void,
	noteUnknown: (reason: string) => void,
): void {
	const writing = new Map<string, string[]>();
	const heredocs = new Map<string, string[]>();
	const unknownMutating = new Set<string>();
	const dispatchCalls = new Set<string>();
	const chainCalls = new Map<string, ChainWriteInfo>();
	const start = userTurnStartIndex(messages, messages.length);
	for (let cursor = start; cursor < messages.length; cursor += 1) {
		const message = messages[cursor] as
			| { role?: unknown; content?: unknown; toolCallId?: unknown; isError?: unknown; details?: unknown }
			| null
			| undefined;
		if (message?.role === "assistant" && Array.isArray(message.content)) {
			for (const block of message.content as Array<{
				type?: unknown;
				id?: unknown;
				name?: unknown;
				arguments?: unknown;
			}>) {
				if (block?.type !== "toolCall" || typeof block.id !== "string" || typeof block.name !== "string") continue;
				const { toolName, args } = effectiveToolCall(block.name, block.arguments);
				const targets = mutationPathsForTool(toolName, args);
				if (targets.length > 0) {
					writing.set(block.id, targets);
				} else if (toolName === ToolNames.Gateway) {
					const chainInfo = chainWriteInfoFromArgs(args);
					if (chainInfo !== null) chainCalls.set(block.id, chainInfo);
				} else if (toolName === ToolNames.Dispatch && args?.list !== true) {
					dispatchCalls.add(block.id);
				} else if (toolName === ToolNames.Bash && isMutatingToolCall(toolName, args)) {
					unknownMutating.add(block.id);
				}
				if (toolName === ToolNames.Bash && typeof args?.command === "string") {
					const settled = heredocDataWriteTargets(args.command);
					if (settled.length > 0) heredocs.set(block.id, settled);
				}
			}
		} else if (message?.role === "toolResult" && typeof message.toolCallId === "string") {
			const details = isRecord(message.details) ? message.details : null;
			// A failed dispatch batch can still carry succeeded siblings' edits in the workspace.
			if (dispatchCalls.has(message.toolCallId) && details?.outcome !== "blocked") {
				collectDispatchRunEffects(details, addPath, noteUnknown);
				continue;
			}
			if (message.isError === true) {
				// A heredoc written ahead of a failing command is still on disk.
				if (typeof details?.exitCode === "number" && details.exitCode !== 0) {
					for (const target of heredocs.get(message.toolCallId) ?? []) addPath(target);
					if (unknownMutating.has(message.toolCallId)) noteUnknown("shell_mutation");
				}
				continue;
			}
			const targets = writing.get(message.toolCallId);
			if (targets !== undefined) {
				for (const target of targets) addPath(target);
				continue;
			}
			const chainInfo = chainCalls.get(message.toolCallId);
			if (chainInfo !== undefined || details?.op === "chain") {
				for (const target of chainResultPaths(details, chainInfo)) addPath(target);
				continue;
			}
			if (unknownMutating.has(message.toolCallId)) noteUnknown("shell_mutation");
		}
	}
}

/**
 * What the settled submit changed: none, concrete paths, or unknown. Reads the submit's durable session receipts on
 * the active branch (surviving mid-turn compaction, heredoc writes before nonzero exit, and failed dispatch batches'
 * succeeded sibling edits), falling back to submit evidence messages only when no durable tool rows were written.
 */
export function collectTurnEffects(input: {
	entries: ReadonlyArray<SessionEntry>;
	userTurnId: string;
	leafTurnId: string | null;
	workspaceRoot: string;
	fallbackMessages?: ReadonlyArray<unknown>;
}): TurnEndEffects {
	const paths: string[] = [];
	const seen = new Set<string>();
	const addPath = (target: string): void => {
		if (target.length === 0 || seen.has(target)) return;
		seen.add(target);
		paths.push(target);
	};
	let unknownReason: string | null = null;
	const noteUnknown = (reason: string): void => {
		unknownReason ??= reason;
	};
	const branch = activePath(input.entries, input.leafTurnId ?? undefined);
	const startIdx = branch.findIndex((entry) => entry.turnId === input.userTurnId);
	const turnEntries = startIdx >= 0 ? branch.slice(startIdx + 1) : [];
	const hasDurableReceipts = turnEntries.some(
		(entry) => entry.kind === "bashExecution" || (entry.kind === "message" && entry.role === "tool_result"),
	);
	if (hasDurableReceipts) {
		const { paths: receiptPaths } = mutatingReceipts(turnEntries, { workspaceRoot: input.workspaceRoot });
		for (const target of receiptPaths) addPath(target);
		const dispatchCalls = new Set<string>();
		const unknownShellCalls = new Set<string>();
		for (const entry of capabilityEntries(turnEntries)) {
			const record = isRecord(entry) ? entry : null;
			if (record?.kind !== "message") continue;
			const payload = isRecord(record.payload) ? record.payload : null;
			if (payload === null) continue;
			if (record.role === "tool_call") {
				const rawName = stringFromFirst(payload, ["name", "toolName", "tool"]);
				if (rawName === null) continue;
				const { toolName, args } = effectiveToolCall(rawName, payload.args ?? payload.arguments ?? payload.input);
				const callId = stringFromFirst(payload, ["toolCallId", "tool_call_id", "id"]);
				if (callId === null) continue;
				if (toolName === ToolNames.Dispatch && args?.list !== true) {
					dispatchCalls.add(callId);
				} else if (
					toolName === ToolNames.Bash &&
					mutationPathsForTool(toolName, args).length === 0 &&
					isMutatingToolCall(toolName, args)
				) {
					unknownShellCalls.add(callId);
				}
				continue;
			}
			if (record.role === "tool_result") {
				const callId = stringFromFirst(payload, ["toolCallId", "tool_call_id", "id"]);
				if (callId === null) continue;
				if (dispatchCalls.has(callId) && payload.outcome !== "blocked") {
					const result = isRecord(payload.result) ? payload.result : null;
					collectDispatchRunEffects(result?.details, addPath, noteUnknown);
					continue;
				}
				if (
					unknownShellCalls.has(callId) &&
					(successfulToolResultId(entry) !== null || ranToNonzeroExitResultId(entry) !== null)
				) {
					noteUnknown("shell_mutation");
				}
			}
		}
	} else if (input.fallbackMessages !== undefined) {
		collectTurnEffectsFromMessages(input.fallbackMessages, addPath, noteUnknown);
	}
	if (paths.length > 0) return { kind: "paths", paths };
	if (unknownReason !== null) return { kind: "unknown", reason: unknownReason };
	return { kind: "none" };
}

/** The options one tool call is invoked with, read from the running turn when the call starts. */
export function toolInvokeOptions(
	loop: Pick<ChatLoopScope, "deps" | "requestBudgetRoll" | "hostRunContext" | "headlessObservation" | "queues">,
	state: ChatLoopToolOptionsState,
	toolCallId?: string,
): Partial<ToolInvokeOptions> {
	const { deps, requestBudgetRoll, hostRunContext, headlessObservation } = loop;
	const messages: ReadonlyArray<unknown> = state.runtime?.agent.state.messages ?? [];
	const callMatch = findToolCallMessage(messages, toolCallId);
	const options: Partial<ToolInvokeOptions> = {
		toolResultMaxBytes: deps.getSettings().context.toolResultMaxBytes,
		abortCause: () => state.activeInterruptReason ?? state.toolProseAbortReason,
		operatorMail: loop.queues.operatorMail,
		commandInterrupt: loop.queues.commandInterrupt,
		...(deps.backgroundWork !== undefined ? { backgroundWork: deps.backgroundWork } : {}),
		...(callMatch?.toolCall.name === ToolNames.Finish
			? (() => {
					const index = messages.lastIndexOf(callMatch.message);
					return { finishReplied: finishReplyStands(messages, index) };
				})()
			: {}),
		...toolLimitOptions(deps.getSettings().safety),
		...observedToolCallOrigin(messages, toolCallId),
	};
	const batch = toolCallBatch(messages, toolCallId);
	if (batch !== undefined) {
		options.correlationId = batch.id;
		options.batchSize = batch.size;
	}
	const yolo = (deps.getAutonomy?.() ?? deps.getSettings().safety.autonomy) === "yolo";
	options.turnBudgetContinues = budgetCrossingContinues({
		yolo,
		machineTurn: state.machineTurnRunning !== null,
		failure: state.continuation.stop,
		locked: state.synthesisToolLock,
		continuations: state.continuation.yoloContinuations,
	});
	if (options.turnBudgetContinues) options.observationBudgetRoll = () => requestBudgetRoll("observation");
	// Yolo keeps XR-6 exactly, its stops included; the headless roll is never its fallback (CLI-P42).
	else if (!yolo && headlessObservation !== null) Object.assign(options, headlessObservation.invokeOptions(batch?.id));
	// The per-turn budgets follow this route's measured calls per round (CLI-P26).
	const scale = turnBudgetWidthScale(
		routeCallsPerRound(state.runtime?.agent.state.messages ?? [], state.runtime?.agent.state.model?.id),
	);
	if (scale > 1) options.turnBudgetScale = scale;
	const model = state.runtime?.agent.state.model;
	if (model !== undefined) {
		try {
			const ttl = cacheLifetimeMs(model, undefined);
			if (typeof ttl === "number" && Number.isFinite(ttl) && ttl > 0) {
				options.promptCacheTtlMs = ttl;
			}
		} catch {
			/* invalid retention override surfaces on provider call; tool options never throw */
		}
	}
	const hostRun = hostRunContext.getStore();
	if (hostRun !== undefined) options.hostRun = hostRun;
	const sessionId = deps.session?.current()?.id ?? null;
	if (sessionId) options.sessionId = sessionId;
	const turnId = state.activeUserTurnId ?? state.lastTurnId;
	if (turnId) options.turnId = turnId;
	if (state.currentPendingSkillPolicy) options.pendingSkillPolicy = state.currentPendingSkillPolicy;
	if (state.currentTurnConstraints) options.turnConstraints = state.currentTurnConstraints;
	if (state.currentAskUserPolicy) options.askUserPolicy = state.currentAskUserPolicy;
	return options;
}
