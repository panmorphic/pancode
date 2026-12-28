// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { turnAuthoredChecks } from "../../core/call-fact.js";
import { readPancodeVersion } from "../../core/package-root.js";
import { runtimeSpeaksResponseSchemaDialect } from "../../core/response-schema.js";
import { workerSandboxReceipt } from "../../core/sandbox/worker-policy.js";
import { readPiMonoVersion } from "../../engine/pi-mono-names.js";
import { runtimeConnectionSnapshot } from "../providers/index.js";
import { classify as classifyAction } from "../safety/action-classifier.js";
import type { RunningAttempt } from "./attempt-state.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import { routeMoveFields, runProvenanceFields } from "./bundle-support.js";
import { envelopeForPermit } from "./envelope.js";
import { defaultRoutingIntent } from "./routing-intent.js";
import {
	callFactsPassRetired,
	createRunResultQuality,
	deriveRunVerification,
	typedValidationFactsFromCallFacts,
	unclassifiedAfterLastCheck,
} from "./run-findings.js";
import { type FinalizingRun, publishedLineage } from "./run-finish.js";
import {
	malformedWorkerStdoutLineCount,
	mergeRouteWarningDetail,
	mergeWorkerDiagnosticDetail,
	mergeWorkerDiagnosticFailure,
} from "./run-outcome-detail.js";
import {
	protectedArtifactReceiptSummary,
	receiptEnvelopeSummary,
	receiptGrantAudit,
	receiptPermitSummary,
} from "./run-receipt-summary.js";
import {
	countToolCalls,
	recordToolFinish,
	snapshotToolStats,
	snapshotUnfinishedTools,
	summarizeToolActivity,
	zeroSuccessfulToolNote,
} from "./tool-stats.js";
import type {
	RunOutcome,
	RunResultContractFact,
	RunResultDraft,
	RunResultOutput,
	RunStatus,
	RunSteeringProvenance,
	RunValidationGrounding,
} from "./types.js";
import { meterSpend, meterSums } from "./worker-event-fold.js";
import type { SpawnedWorkerResult } from "./worker-spawn.js";

const MAX_RECEIPT_READ_PATHS = 64;

export function createAttemptReceiptDraft(rt: DispatchRuntime, attempt: RunningAttempt) {
	const { collectReproducibility, safety } = rt.core;
	const {
		blockedAttempts,
		envelope,
		escalationCounts,
		gatewayFinishes,
		grantAttempt,
		guardBlockedAttempts,
		hostRun,
		identity,
		inFlightTools,
		lifecycle,
		permissionRequestedAttempts,
		placement,
		req,
		runEffects,
		safetyDecisionCounts,
		skillActivations,
		startedAt,
		tokenMeter,
		toolStats,
		upstreamResponses,
		workerFacts,
	} = attempt;

	const toolTelemetryCoverageOf = (
		ingestionErrors: number,
		unfinishedCount: number,
	): "complete" | "partial" | "unavailable" =>
		lifecycle.runtimeKind === "subprocess"
			? "unavailable"
			: ingestionErrors > 0 || unfinishedCount > 0
				? "partial"
				: "complete";
	const telemetryIngestionErrorsOf = (result: SpawnedWorkerResult): number =>
		attempt.toolTelemetryIngestionErrors +
		malformedWorkerStdoutLineCount(result) +
		(result.evidenceIncomplete !== undefined ? 1 : 0);

	// The merge gate and the sealed receipt must agree about freshness and independent validation.
	const workerVerification = (baselineFailures?: ReadonlyMap<string, string>) => {
		const finalRevision = workerFacts.host.revision();
		const passRetired = callFactsPassRetired(workerFacts.calls, finalRevision);
		const checks = turnAuthoredChecks(attempt.finishContractEntries, envelope.cwd);
		const typedValidations = typedValidationFactsFromCallFacts(workerFacts.calls, finalRevision, baselineFailures).filter(
			(fact) => !fact.passed || !checks.passingChecks || checks.independent,
		);
		const finalToolStats = snapshotToolStats(toolStats);
		const verification = deriveRunVerification(
			{ toolStats: finalToolStats, typedValidations },
			{ capabilityClass: lifecycle.capabilityClass, checkFreshness: { passRetired }, checks },
		);
		return { checks, typedValidations, finalToolStats, verification };
	};

	const buildReceiptDraft = (
		result: SpawnedWorkerResult,
		endedAt: string,
		status: RunStatus,
		outcome: RunOutcome,
		outcomeDetail: string | null,
		capturedOutput: RunResultOutput | undefined,
		steering: ReadonlyArray<RunSteeringProvenance>,
		resultContract: RunResultContractFact | null,
		validationGrounding: RunValidationGrounding | null,
		effectsSnapshot: ReturnType<typeof runEffects.snapshot>,
	): RunResultDraft => {
		// A canceled run seals status "interrupted" and must not report exit 0:
		// the terminal state disagrees with a success code. This mirrors the ACP
		// receipt builder, which already coerces "interrupted" to nonzero.
		const receiptExitCode =
			status === "dead" || status === "interrupted" || (status === "failed" && result.exitCode === 0)
				? 1
				: (result.exitCode ?? 1);
		// A wrapper whose result never arrived still counts once.
		for (const wrapper of gatewayFinishes.values()) recordToolFinish(toolStats, wrapper);
		gatewayFinishes.clear();
		const rawToolActivity = summarizeToolActivity(toolStats, (tool) => safety.classify({ tool }).actionClass);
		const toolActivity =
			!rawToolActivity.mutatingSucceeded && effectsSnapshot.mutatedPaths.size > 0
				? { ...rawToolActivity, mutatingSucceeded: true }
				: rawToolActivity;
		// A run that exits 0 with zero successful tool calls keeps its
		// succeeded outcome (the harness cannot judge semantic completion),
		// but the receipt must not stay silent about the empty trail.
		const activityNote = outcome === "succeeded" ? zeroSuccessfulToolNote(toolActivity) : null;
		// An operator cancel already names its reason; the abort the worker logged on its way out is not a diagnosis.
		const includeDiagnostics = outcome !== "succeeded" && outcome !== "canceled";
		const routeOutcomeDetail = mergeRouteWarningDetail(lifecycle.connection.routeWarning, outcomeDetail ?? activityNote);
		const finalOutcomeDetail = mergeWorkerDiagnosticDetail(routeOutcomeDetail, result, includeDiagnostics);
		const finalFailureMessage = mergeWorkerDiagnosticFailure(attempt.failureMessage, result, includeDiagnostics);
		const safetyMetadata = safety.policy?.metadata() ?? null;
		const protectedArtifacts = protectedArtifactReceiptSummary(attempt.spec.protectedArtifactState);
		const { checks, typedValidations, finalToolStats, verification } = workerVerification(
			effectsSnapshot.baselineFailures,
		);
		const unclassified = unclassifiedAfterLastCheck(effectsSnapshot);
		const observedReads =
			(lifecycle.readOnly || req.council !== undefined) && effectsSnapshot.readPaths.size > 0
				? [...effectsSnapshot.readPaths].sort()
				: [];
		const unfinished = snapshotUnfinishedTools(inFlightTools);
		const telemetryIngestionErrors = telemetryIngestionErrorsOf(result);
		const workspaceMutationPossible =
			lifecycle.runtimeKind === "subprocess"
				? !["claude-code", "codex-cli", "pi-cli"].includes(lifecycle.connection.runtime.id) || !lifecycle.readOnly
				: lifecycle.admission.allowedTools.some((tool) => classifyAction({ tool }).actionClass !== "read");
		const toolTelemetryCoverage = toolTelemetryCoverageOf(telemetryIngestionErrors, unfinished.length);
		return {
			runId: envelope.id,
			cwd: envelope.cwd,
			agentId: req.agentId,
			executionRole: envelope.executionRole,
			agentAudience: lifecycle.agentAudience,
			requestOrigin: lifecycle.requestOrigin,
			task: req.task,
			budget: lifecycle.budgetEnvelope,
			answerBudgetBytes: lifecycle.answerBudgetBytes,
			connectionId: lifecycle.connection.connection.id,
			wireModelId: lifecycle.connection.wireModelId,
			runtimeId: lifecycle.connection.runtime.id,
			runtimeKind: lifecycle.runtimeKind,
			routeFrom: lifecycle.connection.routeFrom,
			...(lifecycle.connection.routeSkipped.length > 0 ? { routeSkipped: [...lifecycle.connection.routeSkipped] } : {}),
			...routeMoveFields(req, lifecycle.connection.connection.id, lifecycle.connection.wireModelId),
			outcome,
			outcomeCode: attempt.outcomeCode,
			lineage: publishedLineage(attempt.lineage, hostRun),
			...(req.intent !== undefined ? { intent: structuredClone(req.intent) } : {}),
			identity,
			host: attempt.host,
			...(placement?.reroutes !== undefined && placement.reroutes.length > 0 ? { reroutes: [...placement.reroutes] } : {}),
			...runProvenanceFields(req, lifecycle, steering),
			projectContext: lifecycle.projectContext,
			rulesApplied: lifecycle.rulesApplied,
			operatorProfileApplied: lifecycle.operatorProfileApplied,
			...(validationGrounding !== null ? { validationGrounding } : {}),
			...(unclassified !== null ? { unclassifiedAfterLastCheck: unclassified } : {}),
			...(checks.doubt ? { authoredCheckNotice: checks.doubt } : {}),
			...(lifecycle.capabilityMismatch !== null
				? {
						capabilityMismatch: {
							agentId: lifecycle.capabilityMismatch.agentId,
							capabilityClass: lifecycle.capabilityMismatch.capabilityClass,
							taskType: lifecycle.capabilityMismatch.taskType,
							suggestedAgentId: lifecycle.capabilityMismatch.suggestedAgentId,
						},
					}
				: {}),
			startedAt,
			endedAt,
			exitCode: receiptExitCode,
			outcomeDetail: finalOutcomeDetail,
			...(finalFailureMessage !== undefined ? { failureMessage: finalFailureMessage } : {}),
			spend: meterSpend(tokenMeter),
			spendSums: meterSums(tokenMeter),
			...(tokenMeter.toolRounds ? { toolRounds: tokenMeter.toolRounds } : {}),
			...(upstreamResponses.length > 0 ? { upstreamResponses: [...upstreamResponses] } : {}),
			...(capturedOutput !== undefined ? { output: capturedOutput } : {}),
			...(observedReads.length > 0
				? { readPaths: { count: observedReads.length, paths: observedReads.slice(0, MAX_RECEIPT_READ_PATHS) } }
				: {}),
			...(attempt.externalTelemetry ? { externalTelemetry: attempt.externalTelemetry } : {}),
			compiledPromptHash: lifecycle.compiledPromptHash,
			staticCompositionHash: lifecycle.staticCompositionHash,
			sessionShellHash: lifecycle.sessionShellHash,
			dynamicHash: lifecycle.dynamicHash,
			promptSignature: lifecycle.promptSignature,
			toolSignature: lifecycle.toolSignature,
			pancodeVersion: readPancodeVersion(),
			piMonoVersion: readPiMonoVersion(),
			platform: process.platform,
			nodeVersion: process.version,
			toolCalls: countToolCalls(toolStats),
			toolStats: finalToolStats,
			toolActivity,
			verification,
			routingIntent: req.routingIntent ?? defaultRoutingIntent(),
			effectiveFailover: rt.retry.failoverModeFor(req),
			quality: createRunResultQuality({
				...(req.responseSchema === undefined ? {} : { responseSchema: req.responseSchema }),
				runtimeEnforceable:
					runtimeSpeaksResponseSchemaDialect(lifecycle.connection.runtime) &&
					lifecycle.connection.modelCapabilities?.structuredOutputs === "json-schema",
				enforcementPassed:
					req.responseSchema === undefined ? null : outcome === "succeeded" && capturedOutput?.state === "final",
				typedValidations,
				resultContract,
			}),
			...(skillActivations.length > 0 ? { skillActivations: [...skillActivations] } : {}),
			autonomy: "default",
			safety: {
				// Escalation tallies fold in only when an ask escalated, so deny and fail receipts stay byte-identical.
				decisions:
					escalationCounts.requested > 0
						? {
								...safetyDecisionCounts,
								escalationRequested: escalationCounts.requested,
								escalationApproved: escalationCounts.approved,
								escalationDenied: escalationCounts.denied,
								escalationTimedOut: escalationCounts.timedOut,
							}
						: safetyDecisionCounts,
				blockedAttempts,
				...(guardBlockedAttempts.length > 0 ? { guardBlockedAttempts } : {}),
				...(permissionRequestedAttempts.length > 0 ? { permissionRequestedAttempts } : {}),
				...(grantAttempt !== undefined
					? receiptGrantAudit(rt.grants.grantBroker.list({ runId: envelope.id }), envelope.id)
					: {}),
				requestedActions: lifecycle.admission.requestedActions,
				...(lifecycle.admission.toolProfile !== undefined ? { toolProfile: lifecycle.admission.toolProfile } : {}),
				...(lifecycle.readOnly ? { readOnly: true as const } : {}),
				...(req.externalReadApproval !== undefined ? { externalReadApproval: { ...req.externalReadApproval } } : {}),
				permit: receiptPermitSummary(lifecycle.permit, lifecycle.admission.mcpNetworkWithheld),
				envelope: receiptEnvelopeSummary(envelopeForPermit(lifecycle.envelope, lifecycle.permit)),
				toolTelemetry: {
					coverage: toolTelemetryCoverage,
					ingestionErrors: telemetryIngestionErrors,
					unfinished,
					workspaceMutationPossible,
				},
				...(protectedArtifacts !== undefined ? { protectedArtifacts } : {}),
				...(attempt.trustedFlow !== null ? { flowRestrictions: attempt.trustedFlow } : {}),
				runtimeLimitations: lifecycle.runtimeLimitations,
				// A remote worker reports its host's recorded sandbox; this host's answer would
				// be a claim about the wrong machine.
				...(lifecycle.connection.runtime.kind === "http"
					? {
							sandbox: {
								...workerSandboxReceipt(attempt.spec.sandbox, lifecycle.placedSandbox, attempt.spec.limits.resources),
								...(attempt.runJournal !== undefined ? { observed: attempt.runJournal.sandboxLaunches() } : {}),
							},
						}
					: {}),
			},
			reproducibility: collectReproducibility(lifecycle.cwd, safetyMetadata),
			runtimeResolution: runtimeConnectionSnapshot(lifecycle.connection.runtimeResolution),
			sessionId: req.ownerSessionId ?? null,
		};
	};

	const finalizing: FinalizingRun = {
		runId: envelope.id,
		req,
		agentAudience: lifecycle.agentAudience,
		requestOrigin: lifecycle.requestOrigin,
		connectionId: lifecycle.connection.connection.id,
		wireModelId: lifecycle.connection.wireModelId,
		runtimeId: lifecycle.connection.runtime.id,
		runtimeKind: lifecycle.runtimeKind,
		lineage: attempt.lineage,
		hostRun,
	};

	return {
		buildReceiptDraft,
		finalizing,
		workerVerification,
		toolTelemetryCoverageOf,
		telemetryIngestionErrorsOf,
	};
}
