// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { appendHostHandoffNotes } from "../../core/host-verification.js";
import { renderUsdLimit } from "../../core/telemetry/render.js";
import type {
	DispatchAdmissionObserver,
	DispatchContract,
	DispatchPlanTaskResolution,
	DispatchPreparationOptions,
	DispatchRequest,
} from "./contract.js";
import type { ExecutionHandoff } from "./execution-handoff.js";
import type { ExecutionPlan, ExecutionPlanAgentStep } from "./execution-plan.js";
import {
	type ExecutionSchedulerAdapter,
	type ExecutionStepResult,
	executePlan,
	type PlanSeat,
} from "./execution-scheduler.js";
import { revisedStepRequest } from "./live-collectives.js";
import type { RunResult } from "./types.js";

type Dispatch = Pick<DispatchContract, "dispatch" | "abort" | "reservations" | "preview">;
type Handle = Awaited<ReturnType<Dispatch["dispatch"]>>;
type StepContext = {
	step: ExecutionPlanAgentStep;
	handoffs: ReadonlyArray<ExecutionHandoff>;
	place: PlanSeat;
	signal: AbortSignal | undefined;
	upstream: ExecutionStepResult | undefined;
};
type Verdict = Partial<Omit<ExecutionStepResult, keyof ExecutionHandoff>>;
type PlanHooks<C> = Omit<
	ExecutionSchedulerAdapter,
	| "preflight"
	| "reserve"
	| "run"
	| "cancel"
	| "release"
	| "releaseUnconsumed"
	| "onEditAddStep"
	| "onEditRollbackStep"
	| "onEditReviseStep"
> & {
	validateRoute?(step: ExecutionPlanAgentStep, resolution: DispatchPlanTaskResolution | undefined): void;
	hostStep?(id: string): boolean;
	runHost?(context: StepContext): Promise<Awaited<ReturnType<ExecutionSchedulerAdapter["run"]>> | string>;
	prepareStep?(context: StepContext, request: DispatchRequest): DispatchRequest | null;
	preparation?(context: StepContext, request: DispatchRequest): DispatchPreparationOptions;
	observer?: DispatchAdmissionObserver | undefined;
	launchBatchMember?(
		request: DispatchRequest,
		preparation: DispatchPreparationOptions,
	): Promise<{ runId: string; completion: Promise<C> }>;
	register(handle: Handle, request: DispatchRequest, step: ExecutionPlanAgentStep): Promise<C>;
	onStarted?(step: ExecutionPlanAgentStep, request: DispatchRequest, runId: string): () => void;
	onDispatchError?(context: StepContext, request: DispatchRequest, error: unknown): string;
	complete(context: StepContext, completion: C, succeeded: boolean): Verdict | Promise<Verdict>;
	alreadyCanceled?(): boolean;
};

function skippedStep(stepId: string, reason?: string) {
	const assignmentId = `canceled-${stepId}`;
	return {
		assignmentId,
		result: Promise.resolve({
			stepId,
			assignmentId,
			terminalRunId: "",
			runDigest: "",
			output: "",
			succeeded: false,
			integrityValid: true,
			...(reason ? { failureReason: reason } : {}),
		}),
	};
}

/** Bind trusted requests to a compiled plan. Only this layer translates scheduler steps into worker assignments. */
export function launchDispatchPlan<C extends { receipt: RunResult }>(input: {
	dispatch: Dispatch;
	plan: ExecutionPlan;
	requests: Map<string, DispatchRequest>;
	previewed?: Map<string, DispatchPlanTaskResolution>;
	reservationOwnerId?: string | undefined;
	prepareReservation?: boolean;
	costCeilingUsd?: number;
	signal?: AbortSignal | undefined;
	hooks: PlanHooks<C>;
}) {
	const { dispatch, plan, requests, hooks, costCeilingUsd } = input;
	// A live addition or restart owns a separate reservation. A refused edit rolls back only
	// what it reserved; the approved ceiling includes attempts that the edit replaced.
	const owners = new Map<string, number>();
	const requestFor = (id: string) => {
		const request = requests.get(id);
		if (!request) throw new Error(`dispatch plan step '${id}' has no trusted request`);
		return request;
	};
	const adapter: ExecutionSchedulerAdapter = {
		...hooks,
		onEditAddStep(step, request) {
			if (request) requests.set(step.id, structuredClone(request));
		},
		onEditRollbackStep(id) {
			requests.delete(id);
		},
		onEditReviseStep(step, change) {
			requests.set(step.id, revisedStepRequest(requestFor(step.id), step, change));
		},
		preflight(step) {
			const request = requestFor(step.id);
			if (hooks.hostStep?.(step.id)) return { step, costUpperBoundUsd: 0, hostId: "local" };
			const resolution = input.previewed?.get(step.id) ?? dispatch.preview?.(request);
			input.previewed?.delete(step.id);
			hooks.validateRoute?.(step, resolution);
			return {
				step,
				costUpperBoundUsd: resolution?.costUpperBoundUsd ?? 0,
				hostId: resolution?.host?.id ?? "local",
				...(resolution ? { resolution } : {}),
			};
		},
		reserve(reserved, admissions) {
			const initial = reserved === plan;
			let cost = 0;
			if (costCeilingUsd !== undefined) {
				cost = admissions.reduce((sum, admission) => sum + admission.costUpperBoundUsd, 0);
				const held = [...owners.values()].reduce((sum, usd) => sum + usd, 0);
				if (!Number.isFinite(cost) || (costCeilingUsd > 0 && held + cost > costCeilingUsd)) {
					if (initial) throw new Error("dependency plan drifted above its approved cost ceiling");
					throw new Error(
						`dependency plan edit refused: the plan would hold ${renderUsdLimit(held + cost)} against its approved cost ceiling of ${renderUsdLimit(costCeilingUsd)}`,
					);
				}
			}
			let ownerId = initial ? input.reservationOwnerId : undefined;
			if (!initial || input.prepareReservation) {
				const workers = admissions.filter(({ step }) => !hooks.hostStep?.(step.id));
				if (workers.length) {
					if (!dispatch.reservations && costCeilingUsd !== undefined)
						throw new Error("dependency plan edit refused: reservations are unavailable");
					ownerId = dispatch.reservations?.prepare({
						topology: plan.topology === "fleet" ? "parallel" : plan.topology,
						tasks: workers.map(({ step, resolution }) => {
							if (!resolution) throw new Error(`dispatch plan step '${step.id}' cannot be preflighted`);
							return { memberId: step.id, wave: reserved.waves.findIndex((wave) => wave.includes(step.id)), resolution };
						}),
					}).ownerId;
				}
			}
			if (ownerId) owners.set(ownerId, cost);
			return { ownerId: ownerId ?? "unreserved" };
		},
		async run(step, handoffs, reservation, place, signal, upstream) {
			const context = { step, handoffs, place, signal, upstream };
			if (hooks.hostStep?.(step.id)) {
				if (!hooks.runHost) throw new Error(`dispatch plan step '${step.id}' has no host runner`);
				const host = await hooks.runHost(context);
				return typeof host === "string" ? skippedStep(step.id, host) : host;
			}
			const { reservation: _old, ...base } = requestFor(step.id);
			const prepared = hooks.prepareStep
				? hooks.prepareStep(context, base)
				: { ...base, predecessorHandoffs: handoffs, ...place };
			if (!prepared) return skippedStep(step.id);
			const request = owners.has(reservation.ownerId) ? { ...prepared, reservation } : prepared;
			const preparation = hooks.preparation?.(context, request) ?? (signal ? { signal } : {});
			let runId: string;
			let completion: Promise<C>;
			try {
				if (hooks.launchBatchMember) {
					({ runId, completion } = await hooks.launchBatchMember(request, preparation));
				} else {
					const handle = await dispatch.dispatch(request, hooks.observer, preparation);
					runId = handle.runId;
					completion = hooks.register(handle, request, step);
				}
			} catch (error) {
				if (!hooks.onDispatchError) throw error;
				return skippedStep(step.id, hooks.onDispatchError(context, request, error));
			}
			const cleanup = hooks.onStarted?.(step, request, runId);
			const result = completion.then(async (completed) => {
				const { receipt } = completed;
				const succeeded = receipt.exitCode === 0 && (receipt.outcome === undefined || receipt.outcome === "succeeded");
				const verdict = await hooks.complete(context, completed, succeeded);
				return {
					stepId: step.id,
					assignmentId: runId,
					terminalRunId: receipt.runId,
					runDigest: receipt.digest,
					output: appendHostHandoffNotes(receipt),
					integrityValid: true,
					succeeded,
					...verdict,
				};
			});
			return { assignmentId: runId, result: cleanup ? result.finally(cleanup) : result };
		},
		cancel(id, reason) {
			if (!hooks.alreadyCanceled?.() && !id.startsWith("canceled-")) dispatch.abort(id, reason);
		},
		release(owner) {
			if (owners.delete(owner)) dispatch.reservations?.release(owner);
		},
		releaseUnconsumed(owner) {
			if (owners.has(owner)) dispatch.reservations?.rollbackUnconsumed(owner);
		},
	};
	return executePlan(plan, adapter, input.signal);
}
