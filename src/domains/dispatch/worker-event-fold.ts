// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Folds a dispatched worker's event stream into its run record: the token meter, model-call and tool-decision
 * folds, finish-contract entries, run effects and verify calls. Live dispatch and SSH replay use the same
 * per-attempt observation state.
 */

import { isDeepStrictEqual } from "node:util";
import { outputLimitCutOffToolCallIds } from "../../core/assistant-output.js";
import { type CallFact, type CallFactStartToken, isCallFact, unsettledCheck } from "../../core/call-fact.js";
import { readCallFailure } from "../../core/call-failure.js";
import { modelRoutingObservationFromRecord } from "../../core/model-router-routing.js";
import { differingResponseModelId, responseModelIdObservationFromRecord } from "../../core/response-model-id.js";
import { factKnownValue } from "../../core/telemetry/known.js";
import { type RunSpendSums, spendSumsOf } from "../../core/telemetry/pricing.js";
import { CALL_STOP_REASONS } from "../../core/telemetry/run-vocabulary.js";
import { ToolNames } from "../../core/tool-names.js";
import { effectiveToolCall, gatewayChainReceipts } from "../../core/tool-surface.js";
import { isRecord } from "../../core/type-guards.js";
import type { ToolRoundRecord } from "../../engine/types.js";
import { INTERNAL_HELPER_RESULT_TOOL } from "../../engine/worker-tools.js";
import { createToolCallFacts } from "../safety/index.js";
import {
	createRunEffectsRecorder,
	type RunEffectsRecorder,
	recordToolExecutionEffects,
} from "../safety/run-effects.js";
import { callSettlementFromMessage } from "../telemetry/call-facts.js";
import { TOOL_GUARD_REASON_CODE } from "./failure-headline.js";
import { type RunCallUsage, type RunUsageFacts, unobservedRunUsageFacts } from "./run-call-usage.js";
import { type VerifiedCallFact, verifyCheckIdentity } from "./run-findings.js";
import { type RunResultUpstreamResponse, readToolRounds, type SafetyBlockedAttempt } from "./types.js";

/**
 * What a running worker has spent, as its own call telemetry folds it. Absent until the first frame reaches the
 * host: a run whose telemetry never arrives stays unknown, never zero (R1, #434).
 */
export interface RunTokenMeter {
	usage?: RunCallUsage;
	toolRounds?: ToolRoundRecord[];
}

export function meterSpend(meter: RunTokenMeter): RunUsageFacts {
	return meter.usage?.facts ?? unobservedRunUsageFacts();
}

/** The same spend as sums over the meter's calls, so a total across runs keeps a partly priced run's subtotal. */
export function meterSums(meter: RunTokenMeter): RunSpendSums {
	return meter.usage?.sums ?? spendSumsOf(unobservedRunUsageFacts());
}

/** The priced part of a running worker's spend; a budget counts it even while other calls are unpriced. */
export function meterKnownUsd(meter: RunTokenMeter): number {
	return meter.usage ? factKnownValue(meter.usage.sums.usd) : 0;
}

export function readStringOrNull(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Row for an assistant reply that reports no usage. Usage stays absent rather than a fabricated zero. A reply
 * the engine marked `pancodeSyntheticFault` (an ACP delegation error, for one) never reached a provider and so
 * yields no row. Every other usage-less reply is a real call, even when it names no model, so its row falls
 * back to the dispatch's requested model when the message carries none.
 */
function usagelessUpstreamResponse(
	message: Record<string, unknown>,
	callIndex: number,
	fallbackModelId: string | null,
): RunResultUpstreamResponse | null {
	if (message.pancodeSyntheticFault === true) return null;
	const { usage: _usage, usageScope: _usageScope, ...row } = upstreamResponse(message, callIndex, "call");
	return row.requestedModelId === null && fallbackModelId !== null ? { ...row, requestedModelId: fallbackModelId } : row;
}

function upstreamResponse(
	message: Record<string, unknown>,
	callIndex: number,
	usageScope: "call" | "run-aggregate",
): RunResultUpstreamResponse {
	// The row states the call's usage the way its call.settled does, one fact per field (#434).
	const usage = callSettlementFromMessage(message, "none").usage;
	const gatewayRouting = modelRoutingObservationFromRecord(message);
	return {
		...(usageScope === "call" ? { callIndex } : {}),
		...(usage ? { usage } : {}),
		usageScope,
		requestedModelId: readStringOrNull(message.model),
		responseModelIdObservation: responseModelIdObservationFromRecord(message),
		differingResponseModelId: differingResponseModelId(message.model, message.responseModel),
		providerResponseId: readStringOrNull(message.responseId),
		...(gatewayRouting !== null ? { gatewayRouting } : {}),
		...callOutcome(message),
	};
}

/** Folds a worker's per-call model report into the receipt's upstream rows. */
export function foldModelCallEvent(
	event: { type?: string; payload?: unknown },
	upstreamResponses: RunResultUpstreamResponse[],
): void {
	if (event.type !== "pancode_model_call" || !isRecord(event.payload)) return;
	const payload = event.payload;
	if (typeof payload.callIndex !== "number") return;
	upstreamResponses.push(
		upstreamResponse(
			{ ...payload, ...(payload.responseModel ? { servedModel: payload.responseModel } : {}) },
			payload.callIndex,
			"call",
		),
	);
}

/**
 * Folds an assistant reply into the run's tool rounds and upstream rows. Returns the provider's error text when the
 * call ended in error, else null.
 */
export function foldAssistantCall(
	message: Record<string, unknown>,
	meter: RunTokenMeter,
	upstreamResponses: RunResultUpstreamResponse[],
	fallbackModelId: string | null,
): string | null {
	const toolRounds = readToolRounds(message);
	if (toolRounds.length > 0) {
		meter.toolRounds ??= [];
		meter.toolRounds.push(...toolRounds);
	}
	// A final ACP reply can omit usage, and an ACP delegation fault never has any. Only the metering and the
	// per-call usage row are skipped then: counting such a message would inflate apiCalls and falsely flag token
	// usage as missing, while its failure text and served-model observations remain real.
	const u = isRecord(message.usage) ? message.usage : null;
	const failure = readCallFailure(message.failure);
	if (failure?.invoked === false || (u !== null && u.callInvoked === false)) {
		// A message PanCode wrote into the loop (a result-contract repair, a
		// synthesis reprompt) never reached a provider and is not a call.
	} else if (u !== null) {
		upstreamResponses.push(
			upstreamResponse(message, upstreamResponses.length + 1, u.pancodeSdkAggregate === true ? "run-aggregate" : "call"),
		);
	} else {
		const row = usagelessUpstreamResponse(message, upstreamResponses.length + 1, fallbackModelId);
		if (row !== null) upstreamResponses.push(row);
	}
	return message.stopReason === "error" ? readStringOrNull(message.errorMessage) : null;
}

/**
 * Counts one finished tool call's safety decision, a tool guard's block apart from a safety refusal, and records it as
 * a blocked attempt when it was refused, in the list of the counter that counted it (bt-15 c12b, c13a). A parked ask
 * the registry denied (`deniedPark`, as when no operator can answer a worker's ask) arrives as a block but is a
 * permission request, as the headless main run counts it.
 */
export function foldToolDecision(
	payload: {
		decision?: unknown;
		outcome?: unknown;
		actionClass?: string;
		ruleId?: string;
		reasonCode?: string;
		policySource?: string;
		reason?: string;
		deniedPark?: unknown;
	},
	tool: string,
	counts: { allowed: number; blocked: number; guardBlocked: number; permissionRequested: number },
	blockedAttempts: SafetyBlockedAttempt[],
	guardBlockedAttempts: SafetyBlockedAttempt[],
	permissionRequestedAttempts: SafetyBlockedAttempt[],
): void {
	const deniedAsk = payload.decision === "blocked" && payload.deniedPark === true;
	const permissionAsk = payload.decision === "permission_requested" || deniedAsk;
	const guardBlock = payload.decision === "blocked" && !deniedAsk && payload.reasonCode === TOOL_GUARD_REASON_CODE;
	if (payload.decision === "allowed") counts.allowed += 1;
	else if (permissionAsk) counts.permissionRequested += 1;
	else if (guardBlock) counts.guardBlocked += 1;
	else if (payload.decision === "blocked") counts.blocked += 1;
	if (payload.outcome !== "blocked" && payload.decision !== "blocked") return;
	const attempt: SafetyBlockedAttempt = { tool };
	if (payload.actionClass !== undefined) attempt.actionClass = payload.actionClass;
	if (payload.ruleId !== undefined) attempt.ruleId = payload.ruleId;
	if (payload.reasonCode !== undefined) attempt.reasonCode = payload.reasonCode;
	if (payload.policySource !== undefined) attempt.policySource = payload.policySource;
	if (payload.reason !== undefined) attempt.reason = payload.reason;
	if (deniedAsk) attempt.permissionRequired = true;
	(guardBlock ? guardBlockedAttempts : permissionAsk ? permissionRequestedAttempts : blockedAttempts).push(attempt);
}

const STOP_REASONS: ReadonlySet<string> = new Set(CALL_STOP_REASONS);

const CALL_ERROR_MESSAGE_MAX_CHARS = 512;

/**
 * How the call ended, as the engine reported it. A call that failed or was
 * aborted before its first chunk has no response id or response model, and
 * without this the receipt row could not say why.
 */
function callOutcome(message: Record<string, unknown>): Pick<RunResultUpstreamResponse, "stopReason" | "errorMessage"> {
	const stopReason = typeof message.stopReason === "string" ? message.stopReason : null;
	if (stopReason === null || !STOP_REASONS.has(stopReason)) return {};
	const errorMessage = readStringOrNull(message.errorMessage);
	return {
		stopReason: stopReason as NonNullable<RunResultUpstreamResponse["stopReason"]>,
		...((stopReason === "error" || stopReason === "aborted") && errorMessage !== null
			? { errorMessage: errorMessage.slice(0, CALL_ERROR_MESSAGE_MAX_CHARS) }
			: {}),
	};
}

export function readStringArrayOrNull(value: unknown): ReadonlyArray<string> | null {
	if (!Array.isArray(value)) return null;
	const strings = value.filter((entry): entry is string => typeof entry === "string");
	return strings.length === value.length ? strings : null;
}

function messageText(value: unknown): string {
	const record = isRecord(value) ? value : null;
	if (record === null) return "";
	const content = record.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) => {
				if (typeof part === "string") return part;
				if (!isRecord(part)) return "";
				const text = part.text;
				return typeof text === "string" ? text : "";
			})
			.join("");
	}
	const text = record.text;
	return typeof text === "string" ? text : "";
}

export function appendDispatchFinishContractEntry(
	entries: unknown[],
	event: Record<string, unknown>,
	fact?: CallFact,
): { assistantText: string; assistantTurnId: string } | null {
	const eventType = event.type;
	if (eventType === "tool_execution_start" || eventType === "tool_execution_end") {
		const toolCallId = readStringOrNull(event.toolCallId) ?? `worker-tool-${entries.length + 1}`;
		const toolName = readStringOrNull(event.toolName) ?? readStringOrNull(event.tool) ?? "tool";
		entries.push({
			kind: "message",
			role: eventType === "tool_execution_start" ? "tool_call" : "tool_result",
			turnId: toolCallId,
			payload:
				eventType === "tool_execution_start"
					? { name: toolName, toolCallId, args: event.args ?? {} }
					: {
							toolName,
							toolCallId,
							isError: event.isError === true,
							result: event.result ?? null,
							...(fact !== undefined ? { fact } : {}),
						},
		});
		return null;
	}
	if (eventType !== "message_end") return null;
	const message = isRecord(event.message) ? event.message : null;
	if (message === null) return null;
	const role = readStringOrNull(message.role);
	if (role !== "user" && role !== "assistant") return null;
	const text = messageText(message);
	const turnId = `${role}-${entries.length + 1}`;
	const payload: Record<string, unknown> = { text };
	const stopReason = message.stopReason;
	if (typeof stopReason === "string") payload.stopReason = stopReason;
	entries.push({
		kind: "message",
		role,
		turnId,
		payload,
	});
	return role === "assistant" && text.trim().length > 0 ? { assistantText: text, assistantTurnId: turnId } : null;
}

/**
 * Fold one worker tool event into the run's observed effects. The worker
 * records the same events on its own side for its bounded repair round; this
 * is the orchestrator's copy, so the sealed validation measures a mutation
 * report against the run rather than re-reading the model's word for it.
 */
function recordWorkerRunEffect(
	recorder: RunEffectsRecorder,
	event: Record<string, unknown>,
	helperResult: boolean,
	endedFact?: CallFact,
): void {
	// In a run that holds the helper result contract, the result submission is the worker's handoff to this process,
	// never a workspace capability, so it neither writes nor opens the write record. A tool of that name in any other
	// run, like any other unknown name, stays opaque (C-14).
	if (helperResult && (event.toolName === INTERNAL_HELPER_RESULT_TOOL || event.tool === INTERNAL_HELPER_RESULT_TOOL))
		return;
	if (event.type === "tool_execution_start" || event.type === "tool_execution_end")
		recordToolExecutionEffects(recorder, { ...event, type: event.type, fact: endedFact });
}

/** The parent checks the wire observation against the same producer, never a second classifier. */
export function createWorkerFactFold(
	cwd: string,
	scratchRoots: readonly string[],
	effects: RunEffectsRecorder,
	{ helperResult, acceptsFacts }: { helperResult: boolean; acceptsFacts: boolean },
) {
	const host = createToolCallFacts(cwd, scratchRoots);
	const calls: VerifiedCallFact[] = [];
	const reached = new Set<string>();
	const cut = new Set<string>();
	let startsCarryIds = true;
	const pending = new Map<
		string,
		{ name: string; tool: string; token: CallFactStartToken; finish?: Record<string, unknown> }
	>();

	function leaf(
		tool: string,
		token: CallFactStartToken,
		finish: Record<string, unknown>,
		result: unknown,
		error: boolean,
		claimed?: CallFact,
	) {
		const details = isRecord(result) && isRecord(result.details) ? result.details : {};
		const blocked = finish.outcome === "blocked" || finish.decision === "blocked";
		const failed =
			error || finish.outcome === "error" || details.kind === "error" || (isRecord(result) && result.isError === true);
		const observed = host.settle(blocked ? undefined : token, {
			tool,
			args: token.args,
			verdictOutcome: blocked ? "blocked" : failed ? "error" : "ok",
			result: {
				kind: failed ? "error" : "ok",
				details: finish.unresolved === true ? { ...details, unresolved: true } : details,
			},
			...(finish.notExecuted === "observation_budget" || details.notExecuted === "observation_budget"
				? { notExecuted: "observation_budget" }
				: {}),
			...(finish.redundantRepeat === true ? { blocked: "redundant-repeat" } : {}),
		});
		// Even a missing or contradictory claim cannot hide a mutation from the parent's revision counter.
		if (!claimed || (finish.outcome !== "ok" && finish.outcome !== "error" && !blocked)) return undefined;
		const fact = isDeepStrictEqual(claimed, observed)
			? claimed
			: observed.outcome === "passed"
				? { ...observed, outcome: "none" as const, ...(observed.check && { check: unsettledCheck(observed.check) }) }
				: observed;
		calls.push({ tool, fact, ...(tool === ToolNames.Verify ? { checkIdentity: verifyCheckIdentity(token.args) } : {}) });
		return fact;
	}

	function finishFact(event: Record<string, unknown>): CallFact | undefined {
		if (event.type === "pancode_tool_finish" && isRecord(event.payload) && typeof event.payload.toolCallId === "string") {
			const start = pending.get(event.payload.toolCallId);
			if (start && start.name === event.payload.tool && !start.finish) start.finish = event.payload;
			return;
		}
		const id = readStringOrNull(event.toolCallId);
		if (!id || typeof event.toolName !== "string") return;
		if (event.type === "tool_execution_start") {
			const { toolName: tool, args } = effectiveToolCall(event.toolName, event.args);
			pending.set(id, { name: event.toolName, tool, token: host.start(tool, args ?? {}) });
			return;
		}
		if (event.type !== "tool_execution_end") return;
		const start = pending.get(id);
		pending.delete(id);
		if (!start || event.toolName !== start.name) return;
		const { tool, token, finish } = start;
		const wire = finish ? finish.fact : event.fact;
		// A gateway plan cannot nest another chain. Bound depth before recursive schema validation.
		const nested =
			isRecord(wire) &&
			Array.isArray(wire.steps) &&
			(wire.steps.length > 16 || wire.steps.some((s) => isRecord(s) && s.steps !== undefined));
		const claimed = !nested && isCallFact(wire) ? wire : undefined;
		if (!reached.has(id) || cut.has(id)) {
			if (!claimed) return;
			const delivery = claimed.delivery === "held" || claimed.delivery === "refused" ? claimed.delivery : "not_started";
			return host.settlePreExecution(id, tool, token.args, delivery);
		}
		const plan = token.args.steps;
		if (
			tool !== ToolNames.Gateway ||
			token.args.op !== "chain" ||
			!Array.isArray(plan) ||
			plan.length > 16 ||
			finish?.outcome === "blocked" ||
			finish?.decision === "blocked"
		)
			return leaf(tool, token, finish ?? {}, event.result, event.isError === true, finish && claimed);

		const steps = plan.map(() => host.settlePreExecution(undefined, ToolNames.Gateway, undefined, "not_started"));
		for (const child of gatewayChainReceipts(tool, event.result, claimed)) {
			const slot = child.stepIndex;
			const planned = slot === undefined ? undefined : plan[slot];
			const args = isRecord(planned) && isRecord(planned.args) ? planned.args : undefined;
			const matches =
				finish &&
				args &&
				planned.capability === child.capability &&
				claimed?.delivery === "ran" &&
				Object.keys(args).length === Object.keys(child.args).length &&
				Object.entries(args).every(
					([key, value]) =>
						(isRecord(value) && typeof value.$from === "string" && Object.hasOwn(child.args, key)) ||
						isDeepStrictEqual(value, child.args[key]),
				);
			const fact = leaf(
				child.capability,
				host.start(child.capability, child.args),
				child.admission,
				child.result,
				child.isError === true,
				matches ? child.fact : undefined,
			);
			if (slot !== undefined && fact) steps[slot] = fact;
		}
		if (!finish || !claimed?.steps) return;
		return host.settleChain(
			token.startRevision,
			steps,
			event.isError === true ||
				finish.outcome !== "ok" ||
				claimed.outcome !== "passed" ||
				steps.some((step) => step.delivery === "ran" && step.outcome !== "passed"),
		);
	}
	function observe(event: Record<string, unknown>): CallFact | undefined {
		if (event.type === "pancode_tool_start" && isRecord(event.payload) && typeof event.payload.tool === "string") {
			if (typeof event.payload.toolCallId === "string") reached.add(event.payload.toolCallId);
			else startsCarryIds = false;
		}
		if (event.type === "message_end" && isRecord(event.message) && event.message.role === "assistant") {
			for (const id of outputLimitCutOffToolCallIds(event.message)) cut.add(id);
		}
		const fact = acceptsFacts ? finishFact(event) : undefined;
		recordWorkerRunEffect(effects, event, helperResult, fact);
		return fact;
	}

	// Schema refusals have no PanCode start. A cut-off call never ran, and an id-less stream cannot prove absence.
	function refusedBeforeStart(id: string): boolean {
		return startsCarryIds && !reached.has(id) && !cut.has(id);
	}
	return { host, calls, observe, refusedBeforeStart };
}

export function replayHelperEffects(cwd: string, options: { scratchRoots: readonly string[]; gitHelpers: boolean }) {
	const effects = createRunEffectsRecorder(cwd, options);
	const facts = createWorkerFactFold(cwd, options.scratchRoots, effects, { helperResult: true, acceptsFacts: true });
	return { observe: facts.observe, snapshot: effects.snapshot };
}

/** A shell can run a check outside the detector's vocabulary. A verify listing cannot. */
export function countCheckingCalls(calls: readonly VerifiedCallFact[]): number {
	return calls.filter(
		({ tool, fact }) =>
			fact.delivery === "ran" && fact.outcome === "passed" && (tool === ToolNames.Bash || fact.check?.settled === true),
	).length;
}
