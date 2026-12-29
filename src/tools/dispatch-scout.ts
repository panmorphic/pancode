// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Authenticated two-call Scout continuation protocol and the dependency plan runner it shares with model-authored DAGs. */

import type { ScoutResult } from "../domains/agents/result-contract-types.js";
import type { AgentSpec } from "../domains/agents/spec.js";
import type { DispatchContract, DispatchPlanTaskResolution, DispatchRequest } from "../domains/dispatch/contract.js";
import type { ExecutionPlan } from "../domains/dispatch/execution-plan.js";
import { launchDispatchPlan } from "../domains/dispatch/launch-dispatch-plan.js";
import type { RunEnvelope, RunResult } from "../domains/dispatch/types.js";
import { sessionLedgerId } from "./dispatch-call.js";
import type { ResolvedDispatchPlanArtifact } from "./dispatch-plan.js";
import { validateScoutSource } from "./dispatch-scout-admission.js";
import { finishedRun } from "./worker-evidence.js";

type ScoutTransitionDetail =
	| {
			kind: "settled";
			sourceRunId: string;
			sourceRunDigest: string;
			findings: ScoutResult["findings"];
	  }
	| {
			kind: "proposed";
			sourceRunId: string;
			sourceRunDigest: string;
			subtaskCount: number;
			continueWith: { from_scout: { run_id: string; run_digest: string } };
	  };

export function scoutTransitionDetail(input: {
	receipt: RunResult;
	envelope: RunEnvelope;
	agentSpecs: ReadonlyArray<AgentSpec>;
}): ScoutTransitionDetail | null {
	try {
		const source = validateScoutSource(finishedRun(input.receipt), input.envelope, input.agentSpecs);
		return source.scout.needsSplit
			? {
					kind: "proposed",
					sourceRunId: source.run.runId,
					sourceRunDigest: source.run.digest,
					subtaskCount: source.scout.proposedSubtasks.length,
					continueWith: {
						from_scout: { run_id: source.run.runId, run_digest: source.run.digest },
					},
				}
			: {
					kind: "settled",
					sourceRunId: source.run.runId,
					sourceRunDigest: source.run.digest,
					findings: source.scout.findings.map((finding) => ({ ...finding })),
				};
	} catch {
		return null;
	}
}

/** Every step of a sealed dependency plan, Scout continuation or model-authored batch, holds the grant it was approved under. */
export function dependencyPlanAuthorityGranted(
	artifact: ResolvedDispatchPlanArtifact,
	operatorApproved: boolean,
	yolo: boolean,
): boolean {
	return artifact.tasks.every(
		(task) =>
			task.authorityGrant !== null &&
			((task.authorityGrant.basis === "operator-plan-approval" && operatorApproved) ||
				(task.authorityGrant.basis === "yolo-policy" && yolo)),
	);
}

/** Live preview must still resolve to the task's approved host (id, kind, sshHost), agent, connection and model. */
function approvedRouteHolds(
	task: ResolvedDispatchPlanArtifact["tasks"][number],
	resolution: DispatchPlanTaskResolution,
): boolean {
	const host = resolution.host;
	if (host.kind !== task.hostKind || host.host !== task.sshHost) return false;
	return (
		resolution.agentId === task.agent &&
		resolution.connectionId === task.connection &&
		resolution.wireModelId === task.model &&
		host.id === task.host
	);
}

/** Execute one already-authenticated dependency plan through the shared scheduler. */
export async function runDependencyPlan<T, S>(input: {
	dispatch: Pick<DispatchContract, "abort" | "collectives" | "dispatch" | "owner" | "preview" | "reservations">;
	plan: ExecutionPlan;
	artifact: ResolvedDispatchPlanArtifact;
	requests: ReadonlyArray<DispatchRequest>;
	reservationOwnerId: string;
	ownerSessionId?: string | null;
	signal?: AbortSignal;
	register(
		handle: Awaited<ReturnType<DispatchContract["dispatch"]>>,
		agentId: string,
	): Promise<{ receipt: RunResult; summary: S }>;
	complete(receipt: RunResult, summary: S): { value: T; integrityValid: boolean };
}): Promise<{ runs: T[]; skipped: ReadonlyArray<string>; collectiveId?: string; ledgerId?: string }> {
	const assignmentDeadlineAt = input.artifact.deadlineMs === null ? undefined : Date.now() + input.artifact.deadlineMs;
	const completedByStep = new Map<string, T>();
	let collectiveId: string | undefined;
	let ledgerId: string | undefined;
	const approved = new Map(
		input.artifact.tasks.map((task, index) => [task.stepId, { task, request: input.requests[index] }]),
	);
	const requests = new Map<string, DispatchRequest>();
	for (const step of input.plan.steps) {
		const request = approved.get(step.id)?.request;
		if (!request) throw new Error(`plan step '${step.id}' has no trusted request`);
		requests.set(step.id, request);
	}
	const result = await launchDispatchPlan<{ receipt: RunResult; summary: S }>({
		dispatch: input.dispatch,
		plan: input.plan,
		requests,
		reservationOwnerId: input.reservationOwnerId,
		costCeilingUsd: input.artifact.costCeilingUsd,
		signal: input.signal,
		hooks: {
			...(input.dispatch.collectives !== undefined ? { collectives: input.dispatch.collectives } : {}),
			ownerSessionId: input.ownerSessionId ?? input.dispatch.owner?.().sessionId ?? null,
			ledgerId: sessionLedgerId(input.dispatch, null),
			onCollectiveOpened(handle) {
				collectiveId = handle.collectiveId;
				ledgerId = handle.ledgerId;
			},
			validateRoute(step, resolution) {
				if (resolution === undefined) throw new Error(`plan step '${step.id}' cannot be preflighted`);
				const task = approved.get(step.id)?.task;
				if (task && !approvedRouteHolds(task, resolution)) {
					throw new Error(`plan step '${step.id}' drifted from its approved route`);
				}
			},
			prepareStep: ({ handoffs, place }, request) => ({
				...request,
				predecessorHandoffs: handoffs,
				...place,
				...(assignmentDeadlineAt === undefined ? {} : { assignmentDeadlineAt }),
			}),
			register: (handle, request) => input.register(handle, request.agentId),
			complete({ step }, { receipt, summary }) {
				const completed = input.complete(receipt, summary);
				completedByStep.set(step.id, completed.value);
				return { integrityValid: completed.integrityValid };
			},
		},
	});
	return {
		runs: [...requests.keys()].flatMap((id) => {
			const completed = completedByStep.get(id);
			return completed === undefined ? [] : [completed];
		}),
		skipped: result.skipped,
		...(collectiveId === undefined ? {} : { collectiveId }),
		...(ledgerId === undefined ? {} : { ledgerId }),
	};
}
