// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { type AcpDelegationRunHandle, type AcpPeerQuestion, acpDelegationCapabilities } from "../../acp/adapter.js";
import { claudeAuthEnvironment, withClaudeCredential } from "../../core/claude-environment.js";
import { boundedExternalDiagnostic } from "../../core/external-diagnostic.js";
import { resolveToolBudgetEnvelope } from "../../core/run-budget-envelope.js";
import { requirePricedRefusal } from "../../core/run-overrides.js";
import { isRecord } from "../../core/type-guards.js";
import type { AskUserQuestion, AskUserResult } from "../../tools/ask-user.js";
import { isBuiltinClaudeAcp, resolveClaudeLaunchCredential } from "../providers/auth/index.js";
import { recordOnlyAcpPermit } from "../safety/worker-permit.js";
import { resolveAcpContinuation } from "./acp-continuation.js";
import { resolveAcpDelegationLifecycle } from "./acp-delegation-lifecycle.js";
import { stopEvidence } from "./active-run-state.js";
import { DispatchAdmissionError } from "./admission-error.js";
import { acpToolActionClass } from "./admission-scope.js";
import { emitPermissionAudit, foldAttemptToolDecision, type WorkerFoldEvent } from "./attempt-fold.js";
import type {
	AttemptDriver,
	DriverAdmission,
	DriverExited,
	DriverRunningAttempt,
	DriverSettlement,
	DriverSpawned,
	DriverSpawnedAttempt,
	DriverStream,
	LaunchedAttempt,
	OpenedAttempt,
} from "./attempt-state.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import {
	attendedMergeNeedsLandCard,
	DEFAULT_ACP_STALL_TIMEOUT_MS,
	LOCAL_RUN_HOST,
	operatorContainedYolo,
	PEER_QUESTION_SCREEN_RETRY_MS,
	UNKNOWN_PRICING_ADMISSION_ESTIMATE_USD,
	withoutDelegationStandInModel,
} from "./bundle-support.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import { workerOutputCaptureBytes } from "./event-pump.js";
import { dispatchResultContract, withAttemptRole } from "./execution-role.js";
import { type GradeContract, type GradeFacts, grade } from "./grading.js";
import { sealedAnswerBudgetBytes } from "./handback.js";
import { assertAcpWorkerIsolationAdmitted } from "./model-route-binding.js";
import { resolveObligation } from "./obligation.js";
import { type RunTerminationEvidence, resolveRunOutcome } from "./outcome.js";
import { parseRouteOriginString, type RouteResolutionSummary } from "./route-decision.js";
import { createRunResultQuality, deriveRunVerification } from "./run-findings.js";
import { assessDispatchFinishContract, snapshotUnappliedTaskWorktree } from "./run-finish.js";
import { hasDurableFinalOutput, MAX_ACP_FAILURE_DETAIL_BYTES } from "./run-outcome-detail.js";
import { receiptPermitSummary } from "./run-receipt-summary.js";
import {
	blockedWriteAttempts,
	recordToolFinish,
	snapshotToolStats,
	snapshotUnfinishedTools,
	summarizeToolActivity,
} from "./tool-stats.js";
import type { RunResultDraft } from "./types.js";
import { foldAssistantCall } from "./worker-event-fold.js";
import { workerToolCallHardCap } from "./worker-spec.js";
import { applyTaskWorktree, settleTaskWorktree, withWorktreeLandingOutcome } from "./worktree/task-worktree.js";
import type { TaskWorktreePreview } from "./worktree/task-worktree-preview.js";
import { WORKTREE_COMMIT_REFUSED } from "./worktree/task-worktree-reasons.js";

interface AcpDriverState {
	lifecycle: ReturnType<typeof resolveAcpDelegationLifecycle>;
	continuation: ReturnType<typeof resolveAcpContinuation> | null;
	askPeerQuestion: (question: AcpPeerQuestion, signal: AbortSignal) => Promise<string | null>;
	peerQuestions: { open: number };
	steerSequence: number;
	acp?: AcpDelegationRunHandle;
}

function boundDiagnosticBytes(input: string, maxBytes: number): string {
	const trimmed = input.trim();
	const bytes = Buffer.from(trimmed, "utf8");
	if (bytes.byteLength <= maxBytes) return trimmed;
	return `${bytes.subarray(0, Math.max(0, maxBytes - 32)).toString("utf8")}\n[diagnostic truncated]`;
}

async function admitAcp(
	rt: DispatchRuntime,
	attempt: OpenedAttempt,
): Promise<{ admission: DriverAdmission; state: AcpDriverState }> {
	const { agents, assertConnectionNotCoolingDown, getEffectiveSettings, projectContext, safety, withLiveAutonomy } =
		rt.core;
	const { options } = rt;
	const { preparation, probeClaims, protectedArtifactState, settings } = attempt;
	const signal = preparation?.signal;
	let req = attempt.req;
	const agentId = req.delegationAgentId;
	if (!agentId) throw new Error("dispatch: missing delegationAgentId");

	const limits = attempt.ledgerSeat?.ledger.collective(attempt.ledgerSeat.ref.collective)?.policy.limits;
	if (
		limits !== undefined &&
		(limits.deadlineAt !== undefined || limits.tokens !== undefined || limits.runs !== undefined)
	) {
		throw new DispatchAdmissionError(
			"dispatch: ACP delegation cannot join a collective with envelope limits (deadline_ms, tokens, or runs); use native workers",
		);
	}
	rt.preview.assertAcpDelegationAdmissible(req, agentId, protectedArtifactState, settings);
	const lifecycle = resolveAcpDelegationLifecycle(
		{ agents, ledgerAssignmentsFor: rt.runs.ledgerAssignmentsFor, projectContext, safety },
		req,
		settings,
	);
	const estimate = workerToolCallHardCap(settings);
	const budgetEnvelope = resolveToolBudgetEnvelope({
		recipeId: req.agentId,
		policy: { toolCalls: estimate, synthesis: true },
		...(req.budget === undefined ? {} : { request: req.budget }),
		hardCap: estimate,
		retry: (req.lineage?.attempt ?? 0) > 0,
		revision: false,
		enforcement: "external-one-shot",
	});
	rt.lifecycle.publishDispatchPathScope(req, lifecycle.pathScope);
	req = withoutDelegationStandInModel(req, lifecycle.agentConfig.id);
	const connectionId = `delegation:${lifecycle.agentConfig.id}`;
	// continue_run (Phase 3.2): judged before the run takes a slot, so a refusal costs nothing.
	const continuation =
		req.continueRunId === undefined
			? null
			: resolveAcpContinuation({
					runId: req.continueRunId,
					row: rt.runs.requireLedger().get(req.continueRunId),
					agentId: req.agentId,
					connectionId,
					ownerSessionId: req.ownerSessionId ?? null,
				});
	assertAcpWorkerIsolationAdmitted(settings?.safety.workerIsolation, lifecycle.agentConfig.id);
	const runtimeId = "acp";
	const wireModelId = req.model ?? lifecycle.agentConfig.id;
	assertConnectionNotCoolingDown(req, connectionId, runtimeId, wireModelId, probeClaims);
	// ACP delegation has no pricing, so `run --require-priced` refuses it here and the model hears why.
	const delegationUnpriced = requirePricedRefusal("none", `${connectionId}/${wireModelId}`);
	if (delegationUnpriced !== undefined) throw new Error(`dispatch: admission denied: ${delegationUnpriced}`);
	await rt.budget.assertBudgetAdmitsRoute(req, { rates: null, pricedBy: "none" }, settings, lifecycle, signal);
	const routeResolution: RouteResolutionSummary = req.routeResolution ?? {
		role: req.agentId,
		target: { connection: connectionId, model: wireModelId, thinkingLevel: req.thinkingLevel ?? null, host: "local" },
		origin: parseRouteOriginString(req.routeFrom),
		position: 0,
		order: "listed",
		reasons: [],
	};
	// A peer's fixed-choice question (agy interaction_*) goes through the operator's ask surface under worker-ask gates.
	const peerQuestions = { open: 0 };
	const askPeerQuestion = async (question: AcpPeerQuestion, questionSignal: AbortSignal): Promise<string | null> => {
		const operator = options?.operatorAsk;
		if (operator === undefined || !operator.available()) return null;
		const live = withLiveAutonomy(getEffectiveSettings());
		if (operatorContainedYolo(live)) return null;
		const mode = live?.fleet.permissions.mode;
		if (mode === "deny" || mode === "fail") return null;
		const byLabel = new Map<string, string>();
		for (const option of question.options) {
			let label = option.label;
			for (let n = 1; byLabel.has(label); n++)
				label = n === 1 ? `${option.label} (${option.optionId})` : `${option.label} (${option.optionId} ${n})`;
			byLabel.set(label, option.optionId);
		}
		const warning = question.securityWarning !== undefined ? `\n\nSecurity warning: ${question.securityWarning}` : "";
		const asked: AskUserQuestion = {
			question: `${req.agentId} asks: ${question.question}${warning}`,
			header: "Delegated agent",
			options: [...byLabel.keys()].map((label) => ({ label })),
			fixedChoices: true,
			operator_only: true,
		};
		peerQuestions.open += 1;
		try {
			let result: AskUserResult;
			for (;;) {
				if (questionSignal.aborted || !operator.available()) return null;
				result = await operator.ask([asked], { origin: "harness", signal: questionSignal });
				if (questionSignal.aborted) return null;
				if (result.unavailable !== true) break;
				await new Promise<void>((resolve) => {
					const done = (): void => {
						clearTimeout(wake);
						questionSignal.removeEventListener("abort", done);
						resolve();
					};
					const wake = setTimeout(done, PEER_QUESTION_SCREEN_RETRY_MS);
					wake.unref?.();
					questionSignal.addEventListener("abort", done, { once: true });
					if (questionSignal.aborted) done();
				});
			}
			const answer = result.answers[0];
			if (result.cancelled === true || answer === undefined || answer.auto === true) return null;
			return byLabel.get(answer.options?.[0] ?? answer.answer) ?? null;
		} finally {
			peerQuestions.open -= 1;
		}
	};

	return {
		admission: {
			req,
			routeResolution,
			lifecycle,
			connectionId,
			wireModelId,
			runtimeId,
			runtimeKind: "acp-delegation",
			...(req.routeFrom !== undefined ? { routeFrom: req.routeFrom } : {}),
			routeSkipped: req.routeSkipped ?? [],
			budgetEnvelope,
			answerBudgetBytes: sealedAnswerBudgetBytes(req.answerBudgetBytes),
			recipe: null,
			host: LOCAL_RUN_HOST,
			launchHost: null,
			launchEndpoint: null,
			admissionEstimateUsd: UNKNOWN_PRICING_ADMISSION_ESTIMATE_USD,
			budgetExempt: true,
			stallTimeoutMs: lifecycle.agentConfig.stallTimeoutMs ?? DEFAULT_ACP_STALL_TIMEOUT_MS,
		},
		state: { lifecycle, continuation, askPeerQuestion, peerQuestions, steerSequence: 0 },
	};
}

async function spawnAcp(rt: DispatchRuntime, attempt: LaunchedAttempt, state: AcpDriverState): Promise<DriverSpawned> {
	const { agents, monotonicNow, now, safety, startAcpRun } = rt.core;
	const { admission, launch, req, telemetryContext } = attempt;
	const { askPeerQuestion, continuation, lifecycle, peerQuestions } = state;
	const signal = attempt.preparation?.signal;
	let environment: Record<string, string> | undefined;
	let credentialExpiresAt: number | undefined;
	if (isBuiltinClaudeAcp(lifecycle.agentConfig)) {
		const selected = { ...claudeAuthEnvironment(), ...lifecycle.agentConfig.env };
		const credential = await resolveClaudeLaunchCredential(undefined, selected, signal ? { signal } : undefined);
		environment = withClaudeCredential(selected, credential?.apiKey) as Record<string, string>;
		credentialExpiresAt = credential?.expiresAt;
	}
	signal?.throwIfAborted();
	rt.control.cancellationFor(launch.lease.assignmentId).signal.throwIfAborted();
	const acp = startAcpRun({
		...(telemetryContext
			? {
					telemetry: {
						context: telemetryContext,
						connection: {
							connectionId: admission.connectionId,
							runtimeId: admission.runtimeId,
							api: "acp",
							requestedModel: req.model ?? admission.wireModelId,
							reportedModel: { kind: "unknown" as const, reason: "not-observed" as const },
						},
					},
				}
			: {}),
		agent: lifecycle.agentConfig,
		...(environment ? { environment } : {}),
		...(credentialExpiresAt !== undefined ? { credentialExpiresAt } : {}),
		task: req.task,
		...(req.model !== undefined ? { model: req.model } : {}),
		...(req.thinkingLevel !== undefined ? { thinkingLevel: req.thinkingLevel } : {}),
		systemPrompt: lifecycle.systemPrompt,
		dynamicPromptMessages: lifecycle.dynamicPromptMessages,
		cwd: lifecycle.cwd,
		safety,
		...(lifecycle.readOnly ? { readOnly: true } : {}),
		now,
		monotonicNow,
		askPeerQuestion,
		...(continuation?.kind === "reopen" ? { reopen: { sessionId: continuation.acpSessionId } } : {}),
	});
	state.acp = acp;
	return {
		pid: acp.pid,
		processCommand: JSON.stringify([lifecycle.agentConfig.command, ...(lifecycle.agentConfig.args ?? [])]),
		done: acp.promise,
		abort: acp.abort,
		kill: acp.kill,
		killOnSetupFailure: acp.kill,
		heartbeatAt: acp.heartbeatAt,
		canSteer: acp.steer !== undefined,
		peerQuestionOpen: () => peerQuestions.open > 0,
		heldFollower: false,
		activeHost: null,
		seatRole: withAttemptRole(req.executionRole, req.lineage?.attempt ?? 0),
		get seatCapabilities() {
			return acp.capabilities?.() ?? acpDelegationCapabilities(lifecycle.agentConfig);
		},
		ledgerAgent: (runId) =>
			continuation?.kind === "reopen"
				? continuation.agent
				: { instanceId: runId, revisionHash: lifecycle.recipeRevisionHash },
		outputCaptureOptions: {
			maxBytes: workerOutputCaptureBytes(dispatchResultContract(req, req.agentId ? agents.getSpec(req.agentId) : null)),
		},
	};
}

function streamAcp(rt: DispatchRuntime, attempt: DriverSpawnedAttempt, state: AcpDriverState): DriverStream {
	const acp = state.acp;
	if (acp === undefined) throw new Error("ACP peer has not spawned");
	let reportedSpoofedOutcome = false;
	return {
		events: acp.events,
		progress: (event) => (isRecord(event) && event.type === "heartbeat" ? null : event),
		fold: (raw) => {
			const event = raw as WorkerFoldEvent;
			// ACP is an external protocol peer, never an authority for PanCode's deterministic terminal taxonomy.
			if (event.type === "pancode_run_outcome" && !reportedSpoofedOutcome) {
				reportedSpoofedOutcome = true;
				reportDispatchDiagnostic("ACP outcome event", new Error("ignored untrusted pancode_run_outcome assertion"));
			}
			if (event.type === "message_end" && event.message?.role === "assistant") {
				const errorMessage = foldAssistantCall(event.message, attempt.tokenMeter, attempt.upstreamResponses, null);
				if (errorMessage !== null) attempt.failureMessage = errorMessage;
			}
			const { payload } = event;
			if (typeof payload?.tool !== "string") return;
			if (event.type === "pancode_tool_finish") {
				recordToolFinish(attempt.toolStats, payload);
				foldAttemptToolDecision(attempt, payload, payload.tool);
			}
			if (event.type === "pancode_permission_resolved") {
				emitPermissionAudit(rt.context.bus, attempt, {
					tool: payload.tool,
					actionClass: typeof payload.actionClass === "string" ? payload.actionClass : "unknown",
					requestId: typeof payload.requestId === "string" ? payload.requestId : `delegation-permission-${Date.now()}`,
					origin: `delegation:${attempt.envelope.id}`,
					reason: typeof payload.reason === "string" ? payload.reason : `${payload.tool} requires approval`,
					granted: false,
					decidedBy: "policy:no-operator",
					emitRequest: true,
				});
			}
		},
	};
}

async function settleAcp(
	rt: DispatchRuntime,
	attempt: DriverRunningAttempt,
	state: AcpDriverState,
	exited: DriverExited,
): Promise<DriverSettlement> {
	const { req, toolStats } = attempt;
	const { continuation, lifecycle } = state;
	const acp = state.acp;
	if (acp === undefined) throw new Error("ACP peer has not spawned");
	const result = exited.rawResult as Awaited<AcpDelegationRunHandle["promise"]>;
	if (result.delegation.acpSessionId !== null) {
		attempt.runRegistryRef.update(attempt.envelope.id, {
			acpSession: {
				sessionId: result.delegation.acpSessionId,
				...(result.delegation.nonResumable !== undefined ? { nonResumable: result.delegation.nonResumable } : {}),
			},
		});
	}
	const evidence: RunTerminationEvidence = {
		exitCode: result.exitCode,
		...stopEvidence(attempt.activeRun.state),
		timedOut: result.timedOut === true,
		permissionFailure: false,
		policyDenied: null,
		stopReason: result.stopReason ?? null,
	};
	const { outcome, detail } = resolveRunOutcome(evidence);
	const adapterCode = outcome === "failed" ? (result.failureCode ?? null) : null;
	const rawDetail =
		adapterCode !== null && result.failureMessage !== undefined
			? [detail, result.failureMessage].filter(Boolean).join("; ")
			: null;
	const terminationDetail =
		rawDetail !== null
			? adapterCode === "acp_account_verification_required"
				? boundDiagnosticBytes(rawDetail, MAX_ACP_FAILURE_DETAIL_BYTES)
				: boundedExternalDiagnostic(rawDetail, MAX_ACP_FAILURE_DETAIL_BYTES)
			: detail;
	const finishContract = assessDispatchFinishContract(
		{ safety: rt.core.safety },
		{
			req,
			runId: attempt.envelope.id,
			cwd: lifecycle.cwd,
			entries: attempt.finishContractEntries,
			assistantText: attempt.finishContractAssistantText,
			assistantTurnId: attempt.finishContractAssistantTurnId,
		},
	);
	const acpRole = lifecycle.readOnly ? "explorer" : "builder";
	const gradeContract: GradeContract = {
		role: acpRole,
		obligation: resolveObligation(acpRole, null, req.intent?.readRoots ?? []),
		contractKind: null,
		toolLaneObserved: false,
	};
	const gradeFacts: GradeFacts = {
		termination: { outcome, detail: terminationDetail },
		workerCode: { code: adapterCode },
		finishGateEngaged: finishContract?.rigor === "high" && finishContract.assessment.kind === "engage",
		blockedWrites: blockedWriteAttempts(toolStats, acpToolActionClass),
		handback: { finalOutput: hasDurableFinalOutput(exited.capturedOutput), resultContract: null },
		work: {
			activity: null,
			mutatedPathCount: finishContract?.assessment.mutatedPaths.length ?? null,
			blockedStateChanging: 0,
			escalations: { denied: 0, timedOut: 0 },
			recordedLimitations: [],
			writeRootRequest: null,
			completion: null,
			ungroundedChecks: [],
			gateVerdict: null,
		},
	};
	let graded = grade(gradeContract, gradeFacts);
	let finalOutcome = graded.outcome;
	let finalDetail = graded.detail;
	const applyGrade = (next: typeof graded): void => {
		graded = next;
		if (next.qualityGateFailure) evidence.qualityGateFailure = true;
		finalOutcome = next.outcome;
		finalDetail = next.detail;
		attempt.outcomeCode = next.outcomeCode;
		if (next.messageChanged && next.detail !== null) attempt.failureMessage = next.detail;
	};
	applyGrade(graded);
	let worktreeReceipt: RunResultDraft["worktree"];
	let accounted: TaskWorktreePreview | undefined;
	if (req.taskWorktree !== undefined && finalOutcome === "succeeded") {
		const needsCard = attendedMergeNeedsLandCard(
			req.apply,
			rt.options?.operatorAsk?.available() === true,
			rt.core.withLiveAutonomy(rt.core.getEffectiveSettings()),
		);
		const acpRecipe = acpRole === "builder" ? rt.core.agents.get(req.agentId) : null;
		const commitAgentId =
			acpRecipe !== null && acpRecipe.capabilityClass !== "verification" && acpRecipe.capabilityClass !== "read-only"
				? acpRecipe.id
				: undefined;
		worktreeReceipt = await applyTaskWorktree({
			worktree: req.taskWorktree,
			apply: needsCard ? "preserve" : (req.apply ?? "merge"),
			protectedPaths: rt.core.getProtectedArtifactState().artifacts.map((artifact) => artifact.path),
			...(commitAgentId !== undefined ? { agentId: commitAgentId } : {}),
			authoredPaths: null,
			onAccounted: (entry) => {
				accounted = entry;
			},
		});
		if (
			needsCard &&
			worktreeReceipt.reason === undefined &&
			worktreeReceipt.commit !== undefined &&
			(worktreeReceipt.changedPaths?.length ?? 0) > 0
		) {
			if (accounted !== undefined) settleTaskWorktree(req.taskWorktree, accounted);
			worktreeReceipt = withWorktreeLandingOutcome(
				worktreeReceipt,
				await rt.grants.landKeptTask({
					ref: req.taskWorktree.branch,
					cwd: req.taskWorktree.root,
					...(commitAgentId !== undefined ? { agentId: commitAgentId } : {}),
				}),
			);
		}
		gradeFacts.landing = {
			failure:
				worktreeReceipt.reason === undefined || worktreeReceipt.reason === WORKTREE_COMMIT_REFUSED
					? null
					: { code: null, detail: worktreeReceipt.detail ?? worktreeReceipt.reason },
		};
		applyGrade(grade(gradeContract, gradeFacts));
		if (worktreeReceipt.reason === WORKTREE_COMMIT_REFUSED)
			finalDetail = [finalDetail, worktreeReceipt.detail].filter(Boolean).join("; ");
	}
	if (req.taskWorktree !== undefined && worktreeReceipt === undefined) {
		worktreeReceipt = snapshotUnappliedTaskWorktree(req.taskWorktree, req.apply ?? "merge");
		if (worktreeReceipt.detail !== undefined) {
			finalDetail = [finalDetail, worktreeReceipt.detail].filter(Boolean).join("; ");
			attempt.failureMessage = finalDetail;
		}
	}
	const init = result.delegation.initialize;
	const agentInfo = init?.agentInfo;
	const finalToolStats = snapshotToolStats(toolStats);
	const toolGovernance = lifecycle.agentConfig.toolGovernance ?? "pancode-policy";
	const trustedUnmediated = toolGovernance === "agent-managed" && lifecycle.agentConfig.trustedUnmediated === true;
	return {
		evidence,
		classifiedResult: {
			exitCode: result.exitCode,
			signal: null,
			...(attempt.failureMessage ? { stderrTail: attempt.failureMessage } : {}),
		},
		finalOutcome,
		finalDetail,
		obligation: gradeContract.obligation,
		gradedRules: graded.rules,
		worktreeReceipt,
		accounted,
		persistLedgerSync: true,
		receipt: () => ({
			rawExitCode: result.exitCode,
			outcomeDetail: finalDetail,
			failureMessage: result.failureMessage ?? attempt.failureMessage,
			finalToolStats,
			toolActivity: summarizeToolActivity(toolStats, acpToolActionClass),
			verification: deriveRunVerification({ toolStats: finalToolStats }, { acpDelegation: true }),
			quality: createRunResultQuality({ runtimeEnforceable: false, enforcementPassed: null, resultContract: null }),
			safetyPermit: receiptPermitSummary(
				recordOnlyAcpPermit({ readOnly: lifecycle.readOnly, toolGovernance, trustedUnmediated }),
			),
			toolTelemetry: {
				coverage: "unavailable",
				ingestionErrors: attempt.toolTelemetryIngestionErrors,
				unfinished: snapshotUnfinishedTools(attempt.inFlightTools),
				workspaceMutationPossible: true,
			},
			extras: {
				delegation: {
					agentConfigId: lifecycle.agentConfig.id,
					...(result.delegation.selectedModelId !== undefined ? { selectedModelId: result.delegation.selectedModelId } : {}),
					command: lifecycle.agentConfig.command,
					args: [...(lifecycle.agentConfig.args ?? [])],
					acpSessionId: result.delegation.acpSessionId,
					acpProtocolVersion: typeof init?.protocolVersion === "number" ? init.protocolVersion : null,
					acpAgentName: agentInfo?.title ?? agentInfo?.name ?? null,
					acpAgentVersion: agentInfo?.version ?? null,
					agentCapabilities: init?.agentCapabilities ?? {},
					toolCallsRequested: result.delegation.toolCallsRequested,
					toolCallsApproved: result.delegation.toolCallsApproved,
					toolCallsDenied: result.delegation.toolCallsDenied,
					toolGovernance,
					...(trustedUnmediated ? { trustedUnmediated: true as const } : {}),
					toolCallLog: acp.toolCallLog(),
					opened: result.delegation.opened,
					...(result.delegation.replayedUpdates !== undefined ? { replayedUpdates: result.delegation.replayedUpdates } : {}),
					...(result.delegation.postSettle !== undefined ? { postSettle: { ...result.delegation.postSettle } } : {}),
					...(continuation !== null
						? {
								continuedFrom: {
									runId: continuation.fromRunId,
									acpSessionId: continuation.acpSessionId,
									...(continuation.kind === "fresh" ? { freshReason: continuation.reason } : {}),
								},
							}
						: {}),
					...(result.delegation.nonResumable !== undefined ? { nonResumable: result.delegation.nonResumable } : {}),
				},
			},
		}),
		journalMeta: (terminal) => ({
			terminal,
			processExitCode: result.exitCode,
			frameType: null,
			usage: attempt.callUsage?.snapshot()?.facts,
		}),
		seatTainted: (receipt) => (receipt.safety?.flowRestrictions?.restrictions.length ?? 0) > 0,
	};
}

export function createAcpDelegation(rt: DispatchRuntime): AttemptDriver<AcpDriverState> {
	return {
		admit: (attempt) => admitAcp(rt, attempt),
		spawn: (attempt, state) => spawnAcp(rt, attempt, state),
		stream: (attempt, state) => streamAcp(rt, attempt, state),
		steer: (_attempt, state, text) => (state.acp?.steer?.(text) ? ++state.steerSequence : null),
		settle: (attempt, state, exited) => settleAcp(rt, attempt, state, exited),
	};
}
