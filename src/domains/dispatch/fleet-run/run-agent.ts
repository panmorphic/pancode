// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "../../../core/hash.js";
import { hostVerificationSandbox } from "../../../core/sandbox/host-verification-sandbox.js";
import { sumRunSpend } from "../../../core/telemetry/pricing.js";
import { renderPricing } from "../../../core/telemetry/render.js";
import { codeStepDir, runCodeStep } from "../code-step.js";
import type { DispatchContract, DispatchRequest } from "../contract.js";
import { buildDelegationProposalBriefing, validateDelegationPlan } from "../delegation-plan.js";
import type { ExecutionPlanAgentStep } from "../execution-plan.js";
import { gateAuthorContractKind } from "../execution-role.js";
import type { ExecutionStepResult } from "../execution-scheduler.js";
import { expectRedFailure, gateBaselineFailure } from "../fleet-gate.js";
import { fleetPlanWaveIndex, fleetStepIntent, stepRunOf } from "../fleet-step-run.js";
import type { RunResult } from "../types.js";
import { type FleetRunScope, stepRequestOrigin, verifyDispatchStepRoute } from "./scope.js";

export function fleetAgentRequest(
	fleet: Pick<
		FleetRunScope,
		"workspaceRoot" | "fleetWorktree" | "input" | "decisionRefs" | "fleetRootId" | "receiptsByStep"
	>,
	step: ExecutionPlanAgentStep,
): DispatchRequest {
	const { receiptsByStep, workspaceRoot, fleetWorktree, input, decisionRefs, fleetRootId } = fleet;
	// A loop repair is attempt n of the same logical work, so it enters
	// the run ledger as one: recovery evidence, not a fresh observation.
	const attempt = step.loop?.role === "repair" ? step.loop.attempt : 0;
	const parentReceipt = step.planParentId === undefined ? undefined : receiptsByStep.get(step.planParentId);
	// The fleet write boundary is deliberately enforced after the step. The enforcer in
	// write-boundary-enforcer.ts snapshots and verifies the step window. Pre-emptive
	// confinement for declared commands would require a command sandbox, which does not exist.
	//
	// That enforcement split is exactly why a step's declared `writes:` reaches
	// typed intent as `relevant_paths` rather than as `write_roots`. The
	// playbook already said what this position may change and the enforcer
	// already holds it; restating it as intent write roots would mint a second
	// grant enforced at the per-tool worker seam, which refuses outright on the
	// subprocess and ACP runtimes a fleet may legitimately route a step to.
	// Carrying it as declared scope changes no authority and gets the
	// playbook's own paths into project-rule selection and worker context,
	// where prose tokens scraped from the rendered prompt were standing in for
	// a declaration the playbook had already made.
	return {
		agentId: step.agentId,
		executionRole: step.executionRole,
		task: step.task,
		cwd: workspaceRoot,
		...(fleetWorktree !== undefined ? { fleetWorktree } : {}),
		...(input.approvedRoutes?.get(step.id)?.independentWorktree ? { worktree: true } : {}),
		...fleetStepIntent(step.writes, input.intent),
		...(input.turnConstraints !== undefined ? { turnConstraints: input.turnConstraints } : {}),
		...stepRequestOrigin(input),
		...(decisionRefs.length > 0 ? { decisionRefs } : {}),
		lineage: {
			parentRunId: parentReceipt?.runId ?? input.resume?.record.id ?? fleetRootId,
			rootRunId: fleetRootId,
			attempt,
			depth: parentReceipt === undefined ? 1 : 2,
		},
		...(step.scope === "readonly" ? { readOnly: true as const } : {}),
		...(step.route !== undefined ? { route: step.route } : {}),
		...(step.expect === "red" ? { expect: "red" as const } : {}),
		...(step.plan !== undefined
			? { resultContractOverride: { kind: "delegation-plan" as const } }
			: step.gate !== undefined
				? { resultContractOverride: { kind: gateAuthorContractKind(step.executionRole) } }
				: {}),
	};
}

type WorkerHandle = Awaited<ReturnType<DispatchContract["dispatch"]>>;

function drainEvents(handle: WorkerHandle): void {
	void (async () => {
		for await (const _event of handle.events) {
			/* Fleet progress is reported from receipts, but worker events still need a consumer. */
		}
	})().catch(() => {});
}

export async function prepareFleetAgent(
	fleet: Pick<
		FleetRunScope,
		| "refuseCanceledAdmission"
		| "receiptsByStep"
		| "input"
		| "fleetRootId"
		| "proposalMembers"
		| "dispatch"
		| "memberReceipts"
		| "recordMemberReceipts"
	>,
	step: ExecutionPlanAgentStep,
	request: DispatchRequest,
	signal?: AbortSignal,
): Promise<void> {
	const { input, fleetRootId, proposalMembers, dispatch, memberReceipts, recordMemberReceipts } = fleet;
	fleet.refuseCanceledAdmission();
	const { reservation } = request;
	if (!reservation) throw new Error("fleet whole-plan reservation is unavailable");
	if (step.planParentId !== undefined) {
		const parent = fleet.receiptsByStep.get(step.planParentId);
		if (!parent) throw new Error(`fleet dynamic step '${step.id}' has no terminal plan-step run`);
		request.lineage = { parentRunId: parent.runId, rootRunId: fleetRootId, attempt: 0, depth: 2 };
	}
	if (step.loop?.role === "check") {
		request.gate = {
			role: "reviewer",
			group: `${fleetRootId}:${step.loop.loopId}`,
			cycle: step.loop.attempt,
			subjects: (request.predecessorHandoffs ?? []).map((handoff) => ({
				runId: handoff.terminalRunId,
				digest: handoff.runDigest,
			})),
		};
	}
	if (step.plan?.proposals === true) {
		const members = await Promise.all(
			(proposalMembers.get(step.id) ?? []).map(async ({ memberId, request: proposalRequest }) => {
				try {
					// Each proposal owns capacity independently; hostRun preserves its published fleet lineage.
					const proposal = await dispatch.dispatch(
						{
							...proposalRequest,
							...(request.checkoutExposure ? { checkoutExposure: request.checkoutExposure } : {}),
							lineage: {
								parentRunId: fleetRootId,
								rootRunId: `${reservation.ownerId}:${memberId}`,
								attempt: 0,
								depth: 1,
							},
							reservation: { ownerId: reservation.ownerId, memberId },
						},
						undefined,
						{
							...(signal ? { signal } : {}),
							hostRun: {
								runId: fleetRootId,
								lineage: { parentRunId: null, rootRunId: fleetRootId, attempt: 0, depth: 0 },
							},
						},
					);
					const cancel = () => dispatch.abort(proposal.runId);
					signal?.addEventListener("abort", cancel, { once: true });
					if (signal?.aborted) cancel();
					drainEvents(proposal);
					try {
						const member = await memberReceipts(proposal.runId, await proposal.finalPromise);
						return { agent: proposalRequest.agentId, member };
					} finally {
						try {
							await dispatch.drainMember?.(proposal.runId);
						} finally {
							signal?.removeEventListener("abort", cancel);
						}
					}
				} catch {
					// A proposal is advisory; admission or worker failure must not cancel its siblings.
					return { agent: proposalRequest.agentId, member: null };
				}
			}),
		);
		const proposals: Array<{ agent: string; output: string }> = [];
		for (const { agent, member } of members) {
			const receipt = member === null ? null : await recordMemberReceipts(member);
			const output =
				receipt?.exitCode === 0 &&
				(receipt.outcome === undefined || receipt.outcome === "succeeded") &&
				receipt.output?.state === "final"
					? receipt.output.text
					: "[proposal failed]";
			proposals.push({ agent, output });
		}
		request.briefing = buildDelegationProposalBriefing(proposals);
	}
	signal?.throwIfAborted();
	verifyDispatchStepRoute(input, step.id, request);
}

export async function registerFleetAgent(
	fleet: Pick<FleetRunScope, "livePlan" | "stepDispatched" | "collectMemberReceipts">,
	step: ExecutionPlanAgentStep,
	handle: WorkerHandle,
) {
	const waveIndex = fleetPlanWaveIndex(fleet.livePlan, step.id);
	drainEvents(handle);
	fleet.stepDispatched({
		stepId: step.id,
		kind: "agent",
		waveIndex,
		assignmentId: handle.runId,
		agentId: step.agentId,
	});
	const receipt = await fleet.collectMemberReceipts(handle.runId, await handle.finalPromise, step.id);
	return { receipt, assignmentId: handle.runId, waveIndex };
}

export async function completeFleetAgent(
	fleet: Pick<
		FleetRunScope,
		| "validationFresh"
		| "independentReviewFresh"
		| "receiptsByStep"
		| "input"
		| "workspaceRoot"
		| "fleetRootId"
		| "announceSettled"
		| "notice"
	>,
	step: ExecutionPlanAgentStep,
	{ receipt, assignmentId, waveIndex }: { receipt: RunResult; assignmentId: string; waveIndex: number },
	succeeded: boolean,
	signal = fleet.input.signal,
) {
	const { receiptsByStep, input, workspaceRoot, fleetRootId, announceSettled, notice } = fleet;
	if (step.scope === "workspace") {
		fleet.validationFresh = false;
		fleet.independentReviewFresh = false;
	}
	receiptsByStep.set(step.id, stepRunOf(receipt));
	// A test-first step that left no host-observed red hands on a test that states nothing.
	const redFailure = step.expect === "red" && succeeded ? expectRedFailure(receipt.verdict?.assurance) : null;
	let stepSucceeded = succeeded && redFailure === null;
	let failureReason: string | undefined = succeeded
		? (redFailure ?? undefined)
		: (receipt.outcomeDetail ?? receipt.outcomeCode ?? receipt.outcome ?? "worker failed");
	let gatePathHash: string | undefined;
	let delegationPlanHash: string | undefined;
	let delegationPlan: ExecutionStepResult["delegationPlan"];
	if (step.gate !== undefined && succeeded) {
		let gateBytes = "";
		try {
			gateBytes = readFileSync(join(workspaceRoot, step.gate.path), "utf8");
		} catch {
			gateBytes = "";
		}
		gatePathHash = sha256Hex(gateBytes);
		const command = input.commands?.commands.get(step.gate.commandId);
		if (signal?.aborted) {
			stepSucceeded = false;
			failureReason = "gate_baseline_canceled";
		} else if (gateBytes.length === 0 || command === undefined) {
			stepSucceeded = false;
			failureReason = gateBytes.length === 0 ? "gate_path_missing" : "gate_command_missing";
		} else {
			const shellSandbox = hostVerificationSandbox(input.settings, workspaceRoot);
			const baseline = await runCodeStep({
				stepId: `${step.id}.baseline`,
				command,
				workspaceRoot,
				artifactDir: codeStepDir(fleetRootId),
				substitutions: { path: step.gate.path },
				...(signal ? { signal } : {}),
				...(shellSandbox !== undefined ? { shellSandbox } : {}),
			});
			const baselineFailure = signal?.aborted ? "gate_baseline_canceled" : gateBaselineFailure(baseline);
			if (baselineFailure !== null) {
				stepSucceeded = false;
				failureReason = baselineFailure;
			}
		}
	}
	if (step.plan !== undefined && succeeded) {
		let value: unknown = null;
		try {
			value = JSON.parse(receipt.output?.state === "final" ? receipt.output.text : "");
		} catch {
			value = null;
		}
		const validated = validateDelegationPlan({
			value,
			roster: step.plan.roster,
			maxTasks: step.plan.maxTasks,
			writes: step.writes ?? [],
		});
		if (!validated.ok) {
			stepSucceeded = false;
			failureReason = validated.reason;
		} else {
			delegationPlanHash = validated.hash;
			delegationPlan = validated.plan;
		}
	}
	// Settle only after the gate baseline and the delegation-plan
	// validation have run: a receipt that succeeded on its own can
	// still fail the step, and the operator must see that reason.
	announceSettled(
		step,
		{
			stepId: step.id,
			kind: "agent",
			waveIndex,
			assignmentId,
			agentId: step.agentId,
			succeeded: stepSucceeded,
			terminalRunId: receipt.runId,
			pricing: sumRunSpend([receipt]),
			run: receipt,
			...(failureReason !== undefined ? { failureReason } : {}),
		},
		(settled) => {
			if (input.onStepSettled !== undefined) input.onStepSettled(settled);
			else
				notice(
					`step ${step.id} ${step.agentId}: ${settled.succeeded ? "succeeded" : "failed"}${settled.failureReason !== undefined ? ` reason=${settled.failureReason}` : ""} assignment=${assignmentId} terminal-run=${receipt.runId} cost=${renderPricing(receipt.spend.pricing)}`,
				);
		},
	);
	return {
		succeeded: stepSucceeded,
		...(receipt.decisionRefs !== undefined ? { decisionRefs: receipt.decisionRefs } : {}),
		...(failureReason !== undefined ? { failureReason } : {}),
		...(gatePathHash !== undefined ? { gatePathHash } : {}),
		...(delegationPlanHash !== undefined ? { delegationPlanHash } : {}),
		...(delegationPlan !== undefined ? { delegationPlan } : {}),
	};
}
