// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { AcpDelegationRunHandle, AcpPeerQuestion } from "../../acp/adapter.js";
import { claudeAuthEnvironment, withClaudeCredential } from "../../core/claude-environment.js";
import { resolveToolBudgetEnvelope } from "../../core/run-budget-envelope.js";
import { requirePricedRefusal } from "../../core/run-overrides.js";
import { emitApproval } from "../../core/telemetry/approvals.js";
import { isRecord } from "../../core/type-guards.js";
import type { AskUserQuestion, AskUserResult } from "../../tools/ask-user.js";
import { isBuiltinClaudeAcp, resolveClaudeLaunchCredential } from "../providers/auth/index.js";
import { openAcpRun } from "./acp-attempt-run.js";
import { settleAcpRun } from "./acp-attempt-settle.js";
import type { AcpDelegationState, AdmittedDelegation } from "./acp-attempt-state.js";
import { resolveAcpContinuation } from "./acp-continuation.js";
import { resolveAcpDelegationLifecycle } from "./acp-delegation-lifecycle.js";
import { DispatchAdmissionError } from "./admission-error.js";
import { createAttemptMeters, createAttemptSteering, foldSharedAttemptEvent } from "./attempt-fold.js";
import type { DriverAdmission, LaunchedAttempt, OpenedAttempt } from "./attempt-state.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import {
	LOCAL_RUN_HOST,
	operatorContainedYolo,
	PEER_QUESTION_SCREEN_RETRY_MS,
	UNKNOWN_PRICING_ADMISSION_ESTIMATE_USD,
	withoutDelegationStandInModel,
} from "./bundle-support.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import { workerOutputCaptureBytes } from "./event-pump.js";
import { dispatchResultContract } from "./execution-role.js";
import { assertAcpWorkerIsolationAdmitted } from "./model-route-binding.js";
import { parseRouteOriginString, type RouteResolutionSummary } from "./route-decision.js";
import { recordToolFinish } from "./tool-stats.js";
import type { RunResult } from "./types.js";
import { appendDispatchFinishContractEntry, foldAssistantCall, foldToolDecision } from "./worker-event-fold.js";
import { workerToolCallHardCap } from "./worker-spec.js";

export type AcpAdmittedPayload = Awaited<ReturnType<ReturnType<typeof createAcpDelegation>["admit"]>>["acp"];
export type AcpSpawnedPayload = Awaited<ReturnType<ReturnType<typeof createAcpDelegation>["spawn"]>>;

export function createAcpDelegation(rt: DispatchRuntime) {
	async function admit(attempt: OpenedAttempt) {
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
		await rt.capacity.rebindReservationSlot(req, "local", null, UNKNOWN_PRICING_ADMISSION_ESTIMATE_USD, settings);
		const routeResolution: RouteResolutionSummary = req.routeResolution ?? {
			role: req.agentId,
			target: {
				connection: connectionId,
				model: wireModelId,
				thinkingLevel: req.thinkingLevel ?? null,
				host: "local",
			},
			origin: parseRouteOriginString(req.routeFrom),
			position: 0,
			order: "listed",
			reasons: [],
		};
		const queuedIdentity =
			req.lineage === undefined && req.runIdHint !== undefined
				? {
						runId: req.runIdHint,
						sessionId: req.ownerSessionId ?? null,
						agentId: req.agentId,
						task: req.task,
						requestOrigin: lifecycle.requestOrigin,
						connectionId,
						wireModelId,
						runtimeId,
						runtimeKind: "acp-delegation" as const,
					}
				: null;

		// A peer's fixed-choice question (agy interaction_*) goes to a person through the operator's ask surface, the TUI
		// card or an ACP client's interview, under the same gate as worker asks: nobody attached, contained yolo, or
		// fleet.permissions.mode deny or fail answers it cancelled. Only the operator's own pick goes back.
		const peerQuestions = { open: 0 };
		const askPeerQuestion = async (question: AcpPeerQuestion, questionSignal: AbortSignal): Promise<string | null> => {
			const operator = options?.operatorAsk;
			if (operator === undefined || !operator.available()) return null;
			const live = withLiveAutonomy(getEffectiveSettings());
			if (operatorContainedYolo(live)) return null;
			const mode = live?.fleet.permissions.mode;
			if (mode === "deny" || mode === "fail") return null;
			// Labels are what the card returns, so a repeated one is told apart by its optionId, and by a counter when that
			// suffix is itself another option's label; no option is dropped.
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
				// A harness card, as the merge card asks: the run's end dismisses it, Esc answers only it, and nothing enters
				// the main transcript. A screen another card holds is retried until it frees or the run ends.
				let result: AskUserResult;
				for (;;) {
					if (questionSignal.aborted || !operator.available()) return null;
					result = await operator.ask([asked], { origin: "harness", signal: questionSignal });
					if (questionSignal.aborted) return null;
					if (result.unavailable !== true) break;
					await new Promise<void>((resolve) => {
						const settle = (): void => {
							clearTimeout(wake);
							questionSignal.removeEventListener("abort", settle);
							resolve();
						};
						const wake = setTimeout(settle, PEER_QUESTION_SCREEN_RETRY_MS);
						wake.unref?.();
						questionSignal.addEventListener("abort", settle, { once: true });
						if (questionSignal.aborted) settle();
					});
				}
				const answer = result.answers[0];
				if (result.cancelled === true || answer === undefined || answer.auto === true) return null;
				return byLabel.get(answer.options?.[0] ?? answer.answer) ?? null;
			} finally {
				peerQuestions.open -= 1;
			}
		};

		const driverAdmission: DriverAdmission = {
			req,
			routeResolution,
			readOnly: lifecycle.readOnly,
			host: LOCAL_RUN_HOST,
			launchHost: null,
			launchEndpoint: null,
			queuedIdentity,
		};
		return {
			driverAdmission,
			acp: {
				lifecycle,
				budgetEnvelope,
				continuation,
				connectionId,
				runtimeId,
				wireModelId,
				askPeerQuestion,
				peerQuestions,
			},
		};
	}

	async function spawn(delegation: AdmittedDelegation, signal?: AbortSignal) {
		const { agents, monotonicNow, now, safety, startAcpRun } = rt.core;
		const { context } = rt;
		const {
			askPeerQuestion,
			closeRunJournal,
			connectionId,
			continuation,
			launch,
			lifecycle,
			req,
			runtimeId,
			telemetryContext,
			timing,
			wireModelId,
		} = delegation;
		let acp: AcpDelegationRunHandle;
		try {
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
			acp = startAcpRun({
				...(telemetryContext
					? {
							telemetry: {
								context: telemetryContext,
								connection: {
									connectionId,
									runtimeId,
									api: "acp",
									requestedModel: req.model ?? wireModelId,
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
		} catch (error) {
			await closeRunJournal();
			launch.fail();
			throw error;
		}
		timing.workerSpawnedAt = new Date(now()).toISOString();

		const meters = createAttemptMeters({
			maxBytes: workerOutputCaptureBytes(dispatchResultContract(req, req.agentId ? agents.getSpec(req.agentId) : null)),
		});
		const peerSteer = acp.steer;
		const steering = createAttemptSteering(peerSteer ? (text) => peerSteer(text) : undefined);
		delegation.toolTelemetryIngestionErrors = 0;
		delegation.finishContractAssistantText = "";
		delegation.finishContractAssistantTurnId = null;
		delegation.outcomeCode = null;
		delegation.runIdForPermissionAudit = null;
		let reportedSpoofedOutcome = false;

		const foldAcpDriverEvent = (raw: unknown): void => {
			const event = raw as {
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
				};
				payload?: {
					tool?: string;
					posture?: string;
					durationMs?: number;
					outcome?: "ok" | "error" | "blocked";
					decision?: "allowed" | "blocked" | "permission_requested";
					actionClass?: string;
					ruleId?: string;
					reasonCode?: string;
					policySource?: string;
					reason?: string;
					requestId?: string;
				};
			};
			// ACP is an external protocol peer, never an authority for PanCode's deterministic terminal taxonomy.
			if (event.type === "pancode_run_outcome" && !reportedSpoofedOutcome) {
				reportedSpoofedOutcome = true;
				reportDispatchDiagnostic("ACP outcome event", new Error("ignored untrusted pancode_run_outcome assertion"));
			}
			if (isRecord(event)) {
				const finishEntry = appendDispatchFinishContractEntry(meters.finishContractEntries, event);
				if (finishEntry !== null) {
					delegation.finishContractAssistantText = finishEntry.assistantText;
					delegation.finishContractAssistantTurnId = finishEntry.assistantTurnId;
				}
			}
			if (event.type === "message_end" && event.message?.role === "assistant") {
				const errorMessage = foldAssistantCall(event.message, meters.tokenMeter, meters.upstreamResponses, null);
				if (errorMessage !== null) delegation.failureMessage = errorMessage;
			}
			if (event.type === "pancode_permission_resolved" && event.payload && typeof event.payload.tool === "string") {
				const requestId =
					typeof event.payload.requestId === "string" ? event.payload.requestId : `delegation-permission-${Date.now()}`;
				const origin =
					delegation.runIdForPermissionAudit !== null
						? `delegation:${delegation.runIdForPermissionAudit}`
						: "delegation:unknown";
				const actionClass = typeof event.payload.actionClass === "string" ? event.payload.actionClass : "unknown";
				const reason =
					typeof event.payload.reason === "string" ? event.payload.reason : `${event.payload.tool} requires approval`;
				emitApproval(context.bus, "approval.requested", {
					tool: event.payload.tool,
					actionClass,
					requestId,
					...(req.ownerSessionId ? { sessionId: req.ownerSessionId } : {}),
					origin,
					...(delegation.runIdForPermissionAudit !== null ? { requestedBy: delegation.runIdForPermissionAudit } : {}),
					rejection: { short: reason, detail: reason, hints: [] },
				});
				emitApproval(context.bus, "approval.resolved", {
					status: "denied",
					tool: event.payload.tool,
					requestId,
					...(req.ownerSessionId ? { sessionId: req.ownerSessionId } : {}),
					origin,
					decidedBy: "policy:no-operator",
					actionClass,
					reason,
					...(delegation.runIdForPermissionAudit !== null ? { requestedBy: delegation.runIdForPermissionAudit } : {}),
				});
			}
			if (event.type === "pancode_tool_finish" && event.payload && typeof event.payload.tool === "string") {
				recordToolFinish(meters.toolStats, event.payload);
				foldToolDecision(
					event.payload,
					event.payload.tool,
					meters.safetyDecisionCounts,
					meters.blockedAttempts,
					meters.guardBlockedAttempts,
					meters.permissionRequestedAttempts,
				);
			}
		};

		const foldAcpEvent = (raw: unknown): void =>
			foldSharedAttemptEvent(
				rt,
				{
					runJournal: delegation.runJournal,
					callUsage: delegation.callUsage,
					tokenMeter: meters.tokenMeter,
					outputCapture: meters.outputCapture,
					acknowledgeSteer: steering.acknowledgeSteer,
					inFlightTools: meters.inFlightTools,
					upstreamResponses: meters.upstreamResponses,
				},
				raw,
				foldAcpDriverEvent,
			);

		delegation.acp = acp;
		return {
			...meters,
			...steering,
			foldAcpEvent,
		};
	}

	async function runAdmitted(
		attempt: LaunchedAttempt,
		acpAdmitted: AcpAdmittedPayload,
	): Promise<{
		runId: string;
		events: AsyncIterableIterator<unknown>;
		finalPromise: Promise<RunResult>;
	}> {
		const delegation = {} as AcpDelegationState;
		delegation.req = attempt.req;
		delegation.ledgerSeat = attempt.ledgerSeat;
		delegation.timing = attempt.timing;
		delegation.routeResolution = attempt.routeResolution;
		delegation.observer = attempt.observer;
		delegation.hostRun = attempt.hostRun;
		delegation.runJournal = attempt.runJournal;
		delegation.peerQuestions = acpAdmitted.peerQuestions;
		const admitted: AdmittedDelegation = Object.assign(delegation, acpAdmitted, {
			launch: attempt.launch,
			runRegistryRef: attempt.runRegistryRef,
			telemetryContext: attempt.telemetryContext,
			callUsage: attempt.callUsage,
			closeRunJournal: attempt.closeRunJournal,
		});
		const spawned = Object.assign(admitted, await spawn(admitted, attempt.preparation?.signal));
		const running = Object.assign(spawned, await openAcpRun(rt, spawned));
		const settled = await settleAcpRun(rt, running);
		// An ACP member never runs host verification, so it can only ever leave
		// the barrier. It still edits the checkout, so the barrier has to wait
		// for it; dispatch() releases it when its finalPromise settles.
		attempt.settlement?.live(settled.runId);
		return settled;
	}

	return {
		admit,
		spawn,
		runAdmitted,
	};
}
