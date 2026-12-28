// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { relative, resolve as resolvePath } from "node:path";
import { outputLimitCutOffToolCallIds } from "../../core/assistant-output.js";
import { boundedExternalDiagnostic } from "../../core/external-diagnostic.js";
import { sha256Hex } from "../../core/hash.js";
import { formatCheckCommand, MAX_REFUSED_PACKAGE_CHECKS } from "../../core/host-verification.js";
import { canonicalizePath } from "../../core/path-canonical.js";
import { isSameOrDescendant } from "../../core/path-containment.js";
import { isSkillActivation } from "../../core/skill-activation.js";
import { emitApproval } from "../../core/telemetry/approvals.js";
import { ToolNames } from "../../core/tool-names.js";
import { effectiveToolCall, gatewayChainReceipts } from "../../core/tool-surface.js";
import { isRecord } from "../../core/type-guards.js";
import { durableAssistantTextFromEvent } from "../../core/worker-output.js";
import { INTERNAL_HELPER_RESULT_TOOL } from "../../engine/worker-tools.js";
import { WORKER_REFUSAL_LIMIT_PREFIX } from "../../lib/worker-wire/spec-contract.js";
import { HUB_CONFIRM_RULE_ID, parseStandaloneExtensionCheckArgv, resolveVerifyJudgment } from "../safety/index.js";
import { isFlowRestrictionSet, mergeFlowRestrictions } from "../safety/information-flow.js";
import type { DriverSpawnedAttempt, DriverStream, SpawnedAttempt } from "./attempt-state.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import { createWorkerOutputCapture } from "./event-pump.js";
import { hostComponentRemedyEvent } from "./failure-classification.js";
import { TOOL_GUARD_REASON_CODE } from "./failure-headline.js";
import { compactDiagnosticText, MAX_WORKER_OUTCOME_DETAIL_BYTES } from "./run-outcome-detail.js";
import {
	recordCallFinish,
	recordCallStart,
	recordToolCompletion,
	recordToolFinish,
	recordToolStart,
	resultNotExecuted,
} from "./tool-stats.js";
import {
	isRunOutcomeCode,
	type RunResultUpstreamResponse,
	type RunSteeringProvenance,
	type SafetyBlockedAttempt,
	type ToolCallStat,
} from "./types.js";
import {
	appendDispatchFinishContractEntry,
	createWorkerFactFold,
	foldAssistantCall,
	foldModelCallEvent,
	foldToolDecision,
	type RunTokenMeter,
	readStringArrayOrNull,
	readStringOrNull,
	recordWorkerRunEffect,
} from "./worker-event-fold.js";

export type WorkerFoldEvent = {
	type?: string;
	message?: {
		role?: string;
		usage?: unknown;
		failure?: unknown;
		model?: unknown;
		responseModelIdObservation?: unknown;
		responseModel?: unknown;
		responseId?: unknown;
		stopReason?: unknown;
		errorMessage?: unknown;
		content?: unknown;
	};
	payload?: {
		callIndex?: number;
		model?: unknown;
		responseModel?: unknown;
		responseId?: unknown;
		usage?: unknown;
		tool?: string;
		toolCallId?: string;
		action?: unknown;
		sequence?: number;
		outcomeCode?: unknown;
		detail?: unknown;
		posture?: string;
		durationMs?: number;
		outcome?: "ok" | "error" | "blocked";
		decision?: unknown;
		actionClass?: string;
		ruleId?: string;
		reasonCode?: string;
		policySource?: string;
		reason?: string;
		skillActivation?: unknown;
		// Worker permission-escalation fields (pancode_permission_escalated /
		// pancode_permission_resolved escalate path).
		requestId?: string;
		summary?: string;
		target?: string;
		consequence?: unknown;
		axis?: string;
		timeoutMs?: number;
		source?: "operator" | "timeout" | "policy" | "remembered" | "main" | "binding";
		phase?: string;
	};
	toolName?: string;
	toolCallId?: string;
	args?: unknown;
	result?: unknown;
	isError?: boolean;
};

/**
 * Records the provider failure a call ended on. For native (`http`) workers, a later call the provider answered means
 * in-place recovery succeeded, so that failure is no longer the run's.
 */
function foldProviderFailure(
	attempt: SpawnedAttempt,
	message: Record<string, unknown>,
	errorMessage: string | null,
	inPlaceRecovery: boolean,
): void {
	delete attempt.providerWait;
	if (errorMessage !== null) {
		attempt.failureMessage = errorMessage;
		attempt.providerErrorMessage = errorMessage;
		const { retryAfterMs, retryWaitRemainingMs } = message;
		if (
			inPlaceRecovery &&
			typeof retryAfterMs === "number" &&
			retryAfterMs > 0 &&
			typeof retryWaitRemainingMs === "number"
		) {
			attempt.providerWait = { delayMs: retryAfterMs, remainingMs: retryWaitRemainingMs };
		}
		return;
	}
	if (!inPlaceRecovery || attempt.providerErrorMessage === null) return;
	const answered = message.stopReason === "stop" || message.stopReason === "toolUse" || message.stopReason === "length";
	if (!answered || (isRecord(message.usage) && message.usage.callInvoked === false)) return;
	if (attempt.failureMessage === attempt.providerErrorMessage) attempt.failureMessage = undefined;
	attempt.providerErrorMessage = null;
}

/** Confine a check's cwd and target path inside `baseCwd`, rejecting `~` home expansion and symlink escapes. */
export function confinePackageCheck(
	baseCwd: string,
	rawCwd: string | undefined,
	targetPath: string,
): { cwd: string; relCwd: string } | null {
	if (rawCwd?.startsWith("~")) return null;
	const realBase = canonicalizePath(baseCwd);
	const realCwd = canonicalizePath(rawCwd ? resolvePath(baseCwd, rawCwd) : baseCwd);
	const realTarget = realCwd ? canonicalizePath(resolvePath(realCwd, targetPath)) : null;
	if (!realBase || !realCwd || !realTarget) return null;
	if (!isSameOrDescendant(realCwd, realBase) || !isSameOrDescendant(realTarget, realBase)) return null;
	return { cwd: realCwd, relCwd: relative(realBase, realCwd) || "." };
}

function trackPackageCheckStart(attempt: SpawnedAttempt, callId: string, toolName: string, args: unknown): void {
	const eff = effectiveToolCall(toolName, args);
	attempt.pendingCapabilities.set(callId, eff.toolName);
	if ((eff.toolName === ToolNames.Bash || eff.toolName === ToolNames.Verify) && isRecord(eff.args)) {
		attempt.pendingBashCalls.set(callId, { tool: eff.toolName, args: eff.args });
	}
}

function captureRefusedPackageCheck(
	attempt: SpawnedAttempt,
	callId: string,
	payload: { outcome?: unknown; ruleId?: unknown },
): void {
	const pending = attempt.pendingBashCalls.get(callId);
	attempt.pendingBashCalls.delete(callId);
	if (!pending || payload.outcome !== "blocked" || payload.ruleId !== HUB_CONFIRM_RULE_ID) return;
	const base = attempt.req.taskWorktree?.path ?? attempt.req.candidateWorktree?.path ?? attempt.lifecycle.cwd;
	const argCwd = typeof pending.args.cwd === "string" && pending.args.cwd ? pending.args.cwd : undefined;
	let rawCommand: string;
	let rawCwd = argCwd;
	if (pending.tool === ToolNames.Bash) {
		if (typeof pending.args.command !== "string") return;
		rawCommand = pending.args.command;
	} else {
		const { verifyCommand, callCwd } = resolveVerifyJudgment({ tool: ToolNames.Verify, args: pending.args }, base);
		rawCommand =
			verifyCommand ??
			(typeof pending.args.check === "string" && pending.args.check ? `verify ${pending.args.check}` : "verify");
		if (!argCwd?.startsWith("~")) rawCwd = relative(base, callCwd) ? callCwd : undefined;
	}
	const parsed = parseStandaloneExtensionCheckArgv(rawCommand);
	const confined = parsed ? confinePackageCheck(base, rawCwd, parsed.targetPath) : null;
	const key = parsed
		? `${confined?.cwd ?? rawCwd ?? ""}\0${parsed.argv.join("\0")}`
		: `${rawCwd ?? ""}\0${rawCommand.trim()}`;
	if (attempt.refusedPackageCheckKeys.has(key)) return;
	attempt.refusedPackageCheckKeys.add(key);
	const list = attempt.refusedPackageChecks;
	if (list.length >= MAX_REFUSED_PACKAGE_CHECKS) {
		const count = (list[MAX_REFUSED_PACKAGE_CHECKS - 1]?.overflowCount ?? 1) + 1;
		list[MAX_REFUSED_PACKAGE_CHECKS - 1] = {
			command: `+${count} more refused hub-confirm commands`,
			eligible: null,
			ineligibleReason: "cap_exceeded",
			overflowCount: count,
		};
		return;
	}
	const command = formatCheckCommand(parsed ? parsed.argv : rawCommand, confined?.relCwd ?? rawCwd);
	list.push(
		parsed && confined
			? { command, eligible: { argv: parsed.argv, targetPath: parsed.targetPath, ...(rawCwd ? { rawCwd } : {}) } }
			: { command, eligible: null, ineligibleReason: parsed ? "outside_worktree" : "ineligible" },
	);
}

export function createAttemptMeters(outputCaptureOptions: Parameters<typeof createWorkerOutputCapture>[0]) {
	return {
		tokenMeter: {} as RunTokenMeter,
		safetyDecisionCounts: { allowed: 0, blocked: 0, guardBlocked: 0, permissionRequested: 0 },
		blockedAttempts: [] as SafetyBlockedAttempt[],
		guardBlockedAttempts: [] as SafetyBlockedAttempt[],
		permissionRequestedAttempts: [] as SafetyBlockedAttempt[],
		toolStats: new Map<string, ToolCallStat>(),
		inFlightTools: new Map<string, number>(),
		upstreamResponses: [] as RunResultUpstreamResponse[],
		finishContractEntries: [] as unknown[],
		outputCapture: createWorkerOutputCapture(outputCaptureOptions),
	};
}

function emitPermissionAudit(
	bus: DispatchRuntime["context"]["bus"],
	attempt: { req: { ownerSessionId?: string | null }; runIdForPermissionAudit: string | null },
	input: {
		tool: string;
		actionClass: string;
		requestId: string | undefined;
		origin: string | undefined;
		reason: string;
		granted: boolean;
		decidedBy: Extract<Parameters<typeof emitApproval>, [unknown, "approval.resolved", unknown]>[2]["decidedBy"];
		emitRequest: boolean;
		fallback?: "deny" | "fail";
	},
): void {
	const common = {
		tool: input.tool,
		actionClass: input.actionClass,
		...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
		...(attempt.req.ownerSessionId ? { sessionId: attempt.req.ownerSessionId } : {}),
		...(input.origin !== undefined ? { origin: input.origin } : {}),
		...(attempt.runIdForPermissionAudit !== null ? { requestedBy: attempt.runIdForPermissionAudit } : {}),
	};
	if (input.emitRequest && input.requestId && input.origin) {
		emitApproval(bus, "approval.requested", {
			...common,
			requestId: input.requestId,
			origin: input.origin,
			rejection: { short: input.reason, detail: input.reason, hints: [] },
		});
	}
	emitApproval(bus, "approval.resolved", {
		...common,
		status: input.granted ? "granted" : "denied",
		decidedBy: input.decidedBy,
		reason: input.reason,
		...(input.fallback !== undefined ? { fallback: input.fallback } : {}),
	});
}

export function createAttemptSteering(send: ((text: string, sequence: number) => boolean) | undefined) {
	const entries: RunSteeringProvenance[] = [];
	let closed = false;
	return {
		steer: send
			? (text: string): boolean => {
					const canonicalText = text.trim();
					if (closed || canonicalText.length === 0) return false;
					const sequence = entries.length + 1;
					if (!send(canonicalText, sequence)) return false;
					entries.push({
						sequence,
						bytes: Buffer.byteLength(canonicalText, "utf8"),
						contentHash: sha256Hex(canonicalText),
						sentAt: new Date().toISOString(),
						acknowledged: false,
					});
					return true;
				}
			: undefined,
		acknowledgeSteer: (sequence: unknown): void => {
			if (closed || !Number.isSafeInteger(sequence) || Number(sequence) <= 0) return;
			const pending = entries.find((entry) => entry.sequence === sequence && !entry.acknowledged);
			if (!pending) return;
			pending.acknowledged = true;
			pending.acknowledgedAt = new Date().toISOString();
		},
		snapshotSteeringProvenance: (): ReadonlyArray<RunSteeringProvenance> => {
			closed = true;
			return entries.map((entry) => ({ ...entry }));
		},
	};
}

function foldSharedAttemptEvent(
	rt: DispatchRuntime,
	attempt: DriverSpawnedAttempt,
	stream: DriverStream,
	raw: unknown,
): void {
	if (isRecord(raw) && raw.type === "pancode_telemetry") {
		attempt.runJournal?.worker(raw);
		if (attempt.callUsage && !attempt.callUsage.observe(raw)) attempt.callUsage.gap();
		const usage = attempt.callUsage?.snapshot();
		if (usage) {
			attempt.tokenMeter.usage = usage;
			rt.budget.stopRunsAtCostCeiling();
		}
		return;
	}
	attempt.outputCapture.observe(raw);
	const event = raw as WorkerFoldEvent;
	if (event.type === "pancode_steer_received") attempt.acknowledgeSteer(event.payload?.sequence);
	if (event.type === "pancode_tool_start" && event.payload && typeof event.payload.tool === "string") {
		recordToolStart(attempt.inFlightTools, event.payload);
	}
	if (isRecord(event)) {
		const finishEntry = appendDispatchFinishContractEntry(
			attempt.finishContractEntries,
			event,
			stream.observeFinishFact?.(event) as Parameters<typeof appendDispatchFinishContractEntry>[2],
		);
		if (finishEntry !== null) {
			attempt.finishContractAssistantText = finishEntry.assistantText;
			attempt.finishContractAssistantTurnId = finishEntry.assistantTurnId;
		}
	}
	foldModelCallEvent(event, attempt.upstreamResponses);
	if (event.type === "pancode_tool_finish" && event.payload && typeof event.payload.tool === "string") {
		recordToolCompletion(attempt.inFlightTools, event.payload);
		if (!stream.handlesToolAndPermissionFold) {
			recordToolFinish(attempt.toolStats, event.payload);
			foldToolDecision(
				event.payload,
				event.payload.tool,
				attempt.safetyDecisionCounts,
				attempt.blockedAttempts,
				attempt.guardBlockedAttempts,
				attempt.permissionRequestedAttempts,
			);
		}
	}
	if (
		!stream.handlesToolAndPermissionFold &&
		event.type === "pancode_permission_resolved" &&
		event.payload &&
		typeof event.payload.tool === "string"
	) {
		const auditId = attempt.runIdForPermissionAudit;
		emitPermissionAudit(rt.context.bus, attempt, {
			tool: event.payload.tool,
			actionClass: typeof event.payload.actionClass === "string" ? event.payload.actionClass : "unknown",
			requestId:
				typeof event.payload.requestId === "string" ? event.payload.requestId : `delegation-permission-${Date.now()}`,
			origin: auditId !== null ? `delegation:${auditId}` : "delegation:unknown",
			reason: typeof event.payload.reason === "string" ? event.payload.reason : `${event.payload.tool} requires approval`,
			granted: false,
			decidedBy: "policy:no-operator",
			emitRequest: true,
		});
	}
	stream.fold(raw);
}

const announcedThinkingWarnings = new Set<string>();

export function createAttemptFold(rt: DispatchRuntime, attempt: DriverSpawnedAttempt, stream: DriverStream) {
	return { foldEvent: (raw: unknown): void => foldSharedAttemptEvent(rt, attempt, stream, raw) };
}

export function createNativeAttemptStream(rt: DispatchRuntime, attempt: SpawnedAttempt): DriverStream {
	const { context } = rt;
	const { escalationCounts, grantAttempt, lifecycle, req, toolStats } = attempt;
	const { holdPermission, resolvePermission } = attempt.spawned;
	const workerFacts = createWorkerFactFold(lifecycle.cwd, lifecycle.settings?.safety.scratchRoots ?? []);
	attempt.workerFacts = workerFacts;

	const foldNativeDriverEvent = (raw: unknown): void => {
		if (
			attempt.refusalLimit === "reached" &&
			(durableAssistantTextFromEvent(raw).trim().length > 0 || (isRecord(raw) && raw.type === "pancode_helper_result"))
		)
			attempt.refusalLimit = "reported";
		if (
			attempt.prefixLeader &&
			raw !== null &&
			typeof raw === "object" &&
			"type" in raw &&
			(raw.type === "message_update" ||
				(raw.type === "message_end" &&
					"message" in raw &&
					(raw.message as { role?: unknown } | null)?.role === "assistant"))
		)
			attempt.prefixLeader.release();
		const event = raw as WorkerFoldEvent;
		if (event.type === "pancode_tool_start" && event.payload && typeof event.payload.tool === "string") {
			recordCallStart(attempt.inFlightCalls, event.payload);
			if (typeof event.payload.toolCallId === "string") attempt.reachedTool.add(event.payload.toolCallId);
			else attempt.startsCarryIds = false;
		}
		if (event.type === "message_end" && event.message?.role === "assistant") {
			for (const id of outputLimitCutOffToolCallIds(event.message)) attempt.outputLimitCalls.add(id);
		}
		if (event.type === "tool_execution_start" && event.toolCallId && event.toolName) {
			trackPackageCheckStart(attempt, event.toolCallId, event.toolName, event.args);
		}
		if (event.type === "pancode_steer_received") {
			const sequence = event.payload?.sequence;
			if (Number.isSafeInteger(sequence)) attempt.directives?.applied(Number(sequence));
		}
		if (event.type === "pancode_steer_rejected") {
			const { sequence, reason } = event.payload ?? {};
			if (Number.isSafeInteger(sequence))
				attempt.directives?.rejected(Number(sequence), typeof reason === "string" ? reason : "rejected by the worker");
		}
		if (event.type === "pancode_repository_instructions") {
			const context = lifecycle.projectContext;
			if (context?.peerInstructions?.delivery === "single-source") {
				lifecycle.projectContext = {
					...context,
					peerInstructions: { ...context.peerInstructions, delivery: "coexist", reason: "switch-unsupported" },
				};
			}
		}
		if (event.type === "pancode_flow_restrictions" && attempt.acceptsOutcomeCodeEvents) {
			const reported = (event.payload as { set?: unknown } | undefined)?.set;
			if (isFlowRestrictionSet(reported)) attempt.trustedFlow = mergeFlowRestrictions(attempt.trustedFlow, reported);
		}
		if (event.type === "pancode_repair_rounds_started" && lifecycle.runtimeKind === "http") {
			const started = (event.payload as { started?: unknown } | undefined)?.started;
			if (typeof started === "number" && Number.isSafeInteger(started) && started >= 0)
				attempt.reportedRepairRounds = Math.max(attempt.reportedRepairRounds ?? 0, started);
		}
		if (
			event.type === "pancode_run_outcome" &&
			isRunOutcomeCode(event.payload?.outcomeCode) &&
			event.payload.outcomeCode !== "result_contract_invalid" &&
			event.payload.outcomeCode !== "host_verification_rejected" &&
			event.payload.outcomeCode !== "merge_withheld"
		) {
			if (attempt.acceptsOutcomeCodeEvents) {
				attempt.trustedOutcomeCodes.add(event.payload.outcomeCode);
				const detail = event.payload.detail;
				if (
					typeof detail === "string" &&
					detail.trim().length > 0 &&
					!attempt.trustedOutcomeDetails.has(event.payload.outcomeCode)
				)
					attempt.trustedOutcomeDetails.set(
						event.payload.outcomeCode,
						compactDiagnosticText(boundedExternalDiagnostic(detail, MAX_WORKER_OUTCOME_DETAIL_BYTES)),
					);
			} else if (!attempt.reportedUntrustedOutcome) {
				attempt.reportedUntrustedOutcome = true;
				reportDispatchDiagnostic(
					`run ${attempt.runIdForPermissionAudit ?? "pending"}`,
					new Error(`ignored untrusted outcome assertion from ${lifecycle.runtimeKind} runtime`),
				);
			}
		}
		if (isRecord(event)) {
			recordWorkerRunEffect(attempt.runEffects, event, attempt.spec.helperResult === true);
			if (
				event.type === "tool_execution_end" &&
				lifecycle.runtimeKind === "http" &&
				attempt.startsCarryIds &&
				event.isError === true &&
				event.toolCallId &&
				!attempt.reachedTool.has(event.toolCallId) &&
				!attempt.outputLimitCalls.has(event.toolCallId) &&
				event.toolName !== INTERNAL_HELPER_RESULT_TOOL
			) {
				recordToolFinish(toolStats, {
					tool: attempt.pendingCapabilities.get(event.toolCallId) ?? String(event.toolName),
					outcome: "error",
				});
				attempt.pendingCapabilities.delete(event.toolCallId);
			}
			if (event.type === "tool_execution_end") {
				const children = gatewayChainReceipts(String(event.toolName), event.result);
				const wrapper = attempt.gatewayFinishes.get(event.toolCallId ?? "");
				attempt.gatewayFinishes.delete(event.toolCallId ?? "");
				if (wrapper !== undefined && children.length === 0) recordToolFinish(toolStats, wrapper);
				for (const child of children) {
					recordToolFinish(toolStats, {
						tool: child.capability,
						outcome: child.admission.outcome,
						...(child.admission.unresolved ? { unresolved: true } : {}),
						notExecuted: resultNotExecuted(child.result),
					});
					const guardBlock = child.admission.decision === "blocked" && child.admission.reasonCode === TOOL_GUARD_REASON_CODE;
					const asked = child.admission.decision !== "allowed" && child.admission.decision !== "blocked";
					if (child.admission.decision === "allowed") attempt.safetyDecisionCounts.allowed += 1;
					else if (guardBlock) attempt.safetyDecisionCounts.guardBlocked += 1;
					else if (asked) attempt.safetyDecisionCounts.permissionRequested += 1;
					else attempt.safetyDecisionCounts.blocked += 1;
					if (child.admission.outcome === "blocked") {
						(guardBlock
							? attempt.guardBlockedAttempts
							: asked
								? attempt.permissionRequestedAttempts
								: attempt.blockedAttempts
						).push({
							tool: child.capability,
							actionClass: child.admission.actionClass,
							...(child.admission.ruleId ? { ruleId: child.admission.ruleId } : {}),
							...(child.admission.reasonCode ? { reasonCode: child.admission.reasonCode } : {}),
							...(child.admission.blockReason ? { reason: child.admission.blockReason } : {}),
						});
					}
				}
			}
		}
		if (
			event.type === "pancode_permission_grant_execution" &&
			grantAttempt !== undefined &&
			event.payload &&
			typeof event.payload.requestId === "string" &&
			attempt.runIdForPermissionAudit !== null
		) {
			const phase = event.payload.phase;
			if (phase === "start" || phase === "end" || phase === "not_executed") {
				const detail =
					phase === "end"
						? `the granted call ran (${typeof event.payload.outcome === "string" ? event.payload.outcome : "ok"})`
						: typeof event.payload.detail === "string"
							? event.payload.detail.slice(0, 500)
							: undefined;
				rt.grants.grantBroker.markExecution(attempt.runIdForPermissionAudit, event.payload.requestId, phase, detail);
			}
		}
		if (
			event.type === "pancode_permission_escalated" &&
			event.payload &&
			typeof event.payload.requestId === "string" &&
			grantAttempt !== undefined
		) {
			// A main-routed ask is presented by the grant broker from the control
			// lane; this display event only counts it.
			escalationCounts.requested += 1;
		} else if (
			event.type === "pancode_permission_escalated" &&
			event.payload &&
			typeof event.payload.requestId === "string"
		) {
			escalationCounts.requested += 1;
			// Opened before the card is told, so its first frame already reads this window.
			const windowMs = attempt.spec.escalation?.timeoutMs;
			if (attempt.spec.escalation?.backstopMs !== undefined && windowMs !== undefined && resolvePermission !== undefined) {
				const requestId = event.payload.requestId;
				rt.grants.workerApprovalWindows.open({
					runId: attempt.runIdForPermissionAudit,
					agentId: req.agentId,
					requestId,
					windowMs,
					fallback: attempt.spec.escalation.fallback,
					deny: () => resolvePermission(requestId, "deny", undefined, "timeout"),
					...(holdPermission !== undefined ? { extend: (holdMs: number) => holdPermission(requestId, holdMs) } : {}),
				});
			}
			const ctx = isRecord(event.payload.decision) ? event.payload.decision : null;
			const classification = ctx !== null && isRecord(ctx.classification) ? ctx.classification : null;
			const policy = ctx !== null && isRecord(ctx.policy) ? ctx.policy : null;
			const actionClass =
				readStringOrNull(classification?.actionClass) ??
				readStringOrNull(ctx?.actionClass) ??
				readStringOrNull(event.payload.actionClass) ??
				"unknown";
			const reasons = readStringArrayOrNull(ctx?.reasons) ?? readStringArrayOrNull(classification?.reasons);
			const consequence = readStringArrayOrNull(event.payload.consequence);
			const reasonCode = readStringOrNull(ctx?.reasonCode) ?? readStringOrNull(policy?.reasonCode);
			const ruleId = readStringOrNull(ctx?.ruleId) ?? readStringOrNull(policy?.ruleId);
			const policySource = readStringOrNull(ctx?.policySource) ?? readStringOrNull(policy?.policySource);
			const policyKind = readStringOrNull(policy?.kind);
			const axis =
				readStringOrNull(event.payload.axis) ??
				(ruleId !== null ? `net:${ruleId}` : policyKind === "ask" && reasonCode !== null ? `net:${reasonCode}` : null);
			emitApproval(context.bus, "approval.requested", {
				tool: typeof event.payload.tool === "string" ? event.payload.tool : "unknown",
				actionClass,
				...(req.ownerSessionId ? { sessionId: req.ownerSessionId } : {}),
				requestedBy: attempt.runIdForPermissionAudit ?? undefined,
				requestId: event.payload.requestId,
				...(attempt.runIdForPermissionAudit !== null ? { origin: `worker:${attempt.runIdForPermissionAudit}` } : {}),
				...(axis !== null ? { axis } : {}),
				agentId: req.agentId,
				...(typeof event.payload.summary === "string" ? { summary: event.payload.summary } : {}),
				...(typeof event.payload.target === "string" && event.payload.target.length > 0
					? { target: event.payload.target }
					: {}),
				...(consequence !== null ? { consequence } : {}),
				...(reasons !== null ? { reasons } : {}),
				...(reasonCode !== null ? { reasonCode } : {}),
				...(ruleId !== null ? { ruleId } : {}),
				...(policySource !== null ? { policySource } : {}),
				...(typeof event.payload.timeoutMs === "number" ? { timeoutMs: event.payload.timeoutMs } : {}),
				fallback: attempt.spec.escalation?.fallback ?? "deny",
				escalation: true,
			});
		}
		if (event.type === "message_end" && event.message?.role === "assistant") {
			if (lifecycle.runtimeKind === "subprocess") {
				const u = isRecord(event.message.usage) ? event.message.usage : null;
				const evidence = u !== null && isRecord(u.pancodeExternal) ? u.pancodeExternal : null;
				const stopReason = event.message.stopReason;
				attempt.externalTelemetry = {
					tokenUsage:
						evidence?.tokenUsage === "provider-reported" || evidence?.tokenUsage === "missing"
							? evidence.tokenUsage
							: "unverified",
					cost:
						evidence?.cost === "provider-reported" || evidence?.cost === "peer-estimated" || evidence?.cost === "missing"
							? evidence.cost
							: "unverified",
					sessionId: readStringOrNull(evidence?.sessionId),
					exitReason: stopReason === "stop" || stopReason === "error" || stopReason === "aborted" ? stopReason : "unknown",
					toolTelemetry: "unavailable",
				};
			}
			const { wireModelId } = lifecycle.connection;
			const errorMessage = foldAssistantCall(event.message, attempt.tokenMeter, attempt.upstreamResponses, wireModelId);
			foldProviderFailure(attempt, event.message, errorMessage, lifecycle.runtimeKind === "http");
		}
		if (event.type === "pancode_permission_resolved" && typeof event.payload?.requestId === "string") {
			rt.grants.workerApprovalWindows.settle(event.payload.requestId);
			rt.grants.adoptedAsks.delete(event.payload.requestId);
		}
		if (
			event.type === "pancode_permission_resolved" &&
			// An escalation that timed out under fallback fail ends the run for this reason too; without
			// it the receipt could say only `exit code 3`.
			(event.payload?.source === "policy" ||
				(event.payload?.source === "timeout" && (event.payload as { mode?: unknown }).mode === "fail")) &&
			typeof event.payload.reason === "string"
		) {
			attempt.permissionDenialDetail = event.payload.reason;
		}
		if (
			event.type === "pancode_permission_resolved" &&
			typeof event.payload?.reason === "string" &&
			event.payload.reason.startsWith(WORKER_REFUSAL_LIMIT_PREFIX)
		) {
			attempt.permissionDenialDetail = event.payload.reason;
			attempt.refusalLimit ??= "reached";
		}
		const brokered =
			event.type === "pancode_permission_resolved" &&
			grantAttempt !== undefined &&
			attempt.runIdForPermissionAudit !== null &&
			typeof event.payload?.requestId === "string"
				? rt.grants.grantBroker.findByWorker(attempt.runIdForPermissionAudit, event.payload.requestId)
				: null;
		if (brokered !== null && event.payload && attempt.runIdForPermissionAudit !== null) {
			// The broker owns the audit rows of a brokered request; the worker's
			// resolution only settles a record it has not settled itself.
			const source = event.payload.source;
			const approved = event.payload.decision === "approved";
			if (source === "timeout") escalationCounts.timedOut += 1;
			else if (source === "main" || source === "operator") {
				if (approved) escalationCounts.approved += 1;
				else {
					escalationCounts.denied += 1;
					// A judge or main-agent denial must not read as the person's on the receipt.
					attempt.escalationDeniedBy =
						source === "operator" ? "operator" : brokered.reviewer === "safety-judge" ? "safety judge" : "main agent";
				}
			}
			rt.grants.grantBroker.workerResolved(
				attempt.runIdForPermissionAudit,
				brokered.workerRequestId,
				approved ? "approved" : "denied",
				typeof event.payload.reason === "string" ? event.payload.reason.slice(0, 500) : "resolved by the worker",
			);
		} else if (event.type === "pancode_permission_resolved" && event.payload && typeof event.payload.tool === "string") {
			// Escalation resolutions already have a request event. Policy
			// deny/fail is non-stalling, so dispatch mints the adjacent pair.
			const source = event.payload.source;
			const granted = (source === "operator" || source === "main") && event.payload.decision === "approved";
			// An answer another PanCode process gave through the run's grant records names that process.
			const elsewhere =
				source === "operator" && typeof event.payload.requestId === "string"
					? rt.grants.answeredElsewhere.get(event.payload.requestId)
					: undefined;
			if (elsewhere !== undefined) rt.grants.answeredElsewhere.delete(event.payload.requestId as string);
			const decidedBy =
				elsewhere !== undefined
					? "operator:another-process"
					: source === "operator"
						? "operator"
						: source === "main"
							? "main"
							: source === "remembered"
								? "remembered-denial"
								: source === "timeout"
									? "timeout"
									: source === "binding"
										? "policy:grant-binding"
										: "policy:no-operator";
			const requestId =
				typeof event.payload.requestId === "string"
					? event.payload.requestId
					: source === "operator" || source === "timeout" || source === "remembered" || source === "main"
						? undefined
						: `worker-permission-${++attempt.workerPolicyPermissionCounter}`;
			const origin = attempt.runIdForPermissionAudit !== null ? `worker:${attempt.runIdForPermissionAudit}` : undefined;
			const actionClass = typeof event.payload.actionClass === "string" ? event.payload.actionClass : "unknown";
			const reason =
				elsewhere !== undefined
					? rt.grants.answeredElsewhereReason(granted ? "approve" : "deny", elsewhere)
					: typeof event.payload.reason === "string"
						? event.payload.reason
						: `${event.payload.tool} requires approval`;
			if (source === "operator") {
				if (granted) escalationCounts.approved += 1;
				else escalationCounts.denied += 1;
			} else if (source === "timeout") {
				escalationCounts.timedOut += 1;
			}
			emitPermissionAudit(context.bus, attempt, {
				tool: event.payload.tool,
				actionClass,
				requestId,
				origin,
				reason,
				granted,
				decidedBy,
				emitRequest: decidedBy === "policy:no-operator" || decidedBy === "policy:grant-binding" || source === "remembered",
				...(source === "timeout" ? { fallback: attempt.spec.escalation?.fallback ?? "deny" } : {}),
			});
		}
		if (event.type === "pancode_tool_finish" && event.payload && typeof event.payload.tool === "string") {
			recordCallFinish(attempt.inFlightCalls, event.payload);
			const callId = event.payload.toolCallId ?? "";
			const tool = attempt.pendingCapabilities.get(callId) ?? event.payload.tool;
			attempt.pendingCapabilities.delete(callId);
			captureRefusedPackageCheck(attempt, callId, event.payload);
			if (tool === ToolNames.Gateway && event.payload.toolCallId)
				attempt.gatewayFinishes.set(event.payload.toolCallId, { ...event.payload, tool });
			else recordToolFinish(toolStats, { ...event.payload, tool });
			if (isSkillActivation(event.payload.skillActivation)) attempt.skillActivations.push(event.payload.skillActivation);
			foldToolDecision(
				event.payload,
				tool,
				attempt.safetyDecisionCounts,
				attempt.blockedAttempts,
				attempt.guardBlockedAttempts,
				attempt.permissionRequestedAttempts,
			);
		}
	};
	const sessionKey = req.ownerSessionId ?? "default";
	const rawWarnings = [
		...(lifecycle.connection.routeWarning !== undefined ? [lifecycle.connection.routeWarning] : []),
		...(lifecycle.connection.resolutionWarnings ?? []),
	];
	const routeWarnings = rawWarnings.filter((message) => {
		if (!/^thinking\s+\S+\s+resolved to\s+/u.test(message)) return true;
		const key = `${sessionKey}:${message}`;
		if (announcedThinkingWarnings.has(key)) return false;
		if (announcedThinkingWarnings.size >= 128) announcedThinkingWarnings.clear();
		announcedThinkingWarnings.add(key);
		return true;
	});
	const remoteHostId =
		attempt.placement?.host && attempt.placement.host.kind !== "local" ? attempt.placement.host.id : null;
	return {
		events: attempt.worker.events,
		...(routeWarnings.length > 0
			? { prelude: routeWarnings.map((message) => ({ type: "route_warning", level: "warning", message })) }
			: {}),
		fold: foldNativeDriverEvent,
		handlesToolAndPermissionFold: true,
		observeFinishFact: (event) =>
			attempt.acceptsOutcomeCodeEvents
				? workerFacts.observe(event, attempt.reachedTool, attempt.outputLimitCalls)
				: undefined,
		...(remoteHostId !== null ? { progress: (ev: unknown) => hostComponentRemedyEvent(ev, remoteHostId) } : {}),
	};
}
