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
import { hostUnavailableReason } from "./fleet-host-failure.js";
import { revisedStepRequest } from "./live-collectives.js";
import { requestedWriteNone } from "./obligation.js";
import type { RunResult } from "./types.js";

type Dispatch = Pick<DispatchContract, "dispatch" | "abort" | "reservations" | "preview" | "drainMember">;
type Handle = Awaited<ReturnType<Dispatch["dispatch"]>>;
type LaunchedMember<C> = {
	runId: string;
	finalPromise: Promise<unknown>;
	register(): Promise<C>;
};
type ReservationMember = { memberId: string; resolution: DispatchPlanTaskResolution };
export type UnavailableSeat = (stepId: string, reason?: string) => boolean;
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
	| "reserve"
	| "canLaunch"
	| "run"
	| "cancel"
	| "release"
	| "releaseUnconsumed"
	| "onEditAddStep"
	| "onEditRollbackStep"
	| "onEditReviseStep"
> & {
	requestForStep?(step: ExecutionPlanAgentStep): DispatchRequest;
	validateRoute?(step: ExecutionPlanAgentStep, resolution: DispatchPlanTaskResolution | undefined): void;
	reservationLayout?(
		plan: ExecutionPlan,
		steps: ReadonlyArray<ExecutionPlanAgentStep>,
		members: ReadonlyArray<ReservationMember>,
	): { members: ReadonlyArray<ReservationMember>; waves: ExecutionPlan["waves"] };
	hostStep?(id: string): boolean;
	unavailableSeat?: UnavailableSeat | undefined;
	runHost?(context: StepContext): Promise<Awaited<ReturnType<ExecutionSchedulerAdapter["run"]>> | string>;
	prepareStep?(context: StepContext, request: DispatchRequest): DispatchRequest | null;
	beforeDispatch?(context: StepContext, request: DispatchRequest): Promise<void>;
	preparation?(context: StepContext, request: DispatchRequest): DispatchPreparationOptions;
	observer?: DispatchAdmissionObserver | undefined;
	launchBatchMember?(request: DispatchRequest, preparation: DispatchPreparationOptions): Promise<LaunchedMember<C>>;
	register(handle: Handle, request: DispatchRequest, step: ExecutionPlanAgentStep): Promise<C>;
	onStarted?(step: ExecutionPlanAgentStep, request: DispatchRequest, runId: string): (() => void) | undefined;
	onFinished?(runId: string): void;
	onDispatchError?(context: StepContext, request: DispatchRequest, error: unknown): string;
	complete(context: StepContext, completion: C, succeeded: boolean): Verdict | Promise<Verdict>;
	cancelIfExpired?(runId: string): boolean;
};

/** A machine may go offline after approval. Never re-place a missing seat or excuse a policy refusal. */
export function previewDispatchStep(
	dispatch: Pick<Dispatch, "preview">,
	request: DispatchRequest,
	id: string,
	unavailableSeat?: UnavailableSeat,
	previewed?: DispatchPlanTaskResolution,
) {
	if (unavailableSeat?.(id)) return null;
	if (previewed) return previewed;
	try {
		return dispatch.preview?.(request);
	} catch (error) {
		const reason = hostUnavailableReason(error);
		if (reason && unavailableSeat?.(id, reason)) return null;
		throw error;
	}
}

function skippedStep(stepId: string, reason?: string) {
	const assignmentId = `canceled-${stepId}`;
	return {
		assignmentId,
		result: async () => ({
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

// In-place steps can name different subdirectories of the same plan checkout. Only a
// host-created tree separates them. A task tree can still land into that checkout.
function checkoutOf(request: DispatchRequest): string | undefined {
	if (request.candidateWorktree) return request.candidateWorktree.path;
	if (request.taskWorktree) return request.taskWorktree.path;
	return request.worktree ? undefined : "checkout";
}

function planCheckoutAccess(plan: ExecutionPlan) {
	const writers = new Map<string, Set<string>>();
	const network = new Set<string>();
	const runningWithGrant = new Map<string, string>();
	function writer(id: string, checkout: string) {
		const ids = writers.get(checkout) ?? new Set<string>();
		ids.add(id);
		writers.set(checkout, ids);
	}
	for (const step of plan.steps) {
		if (step.kind === "code" && step.scope === "workspace") writer(step.id, "checkout");
	}
	return {
		admit(id: string, request: DispatchRequest, resolution?: DispatchPlanTaskResolution) {
			if (resolution?.writeNone === undefined || resolution.mcpNetworkGranted) network.add(id);
			// Preview's envelope already applied requestedWriteNone to the actual recipe and contract.
			// A replay or unavailable preview cannot prove an implicit read-only recipe.
			if (
				resolution?.writeNone ??
				requestedWriteNone({
					readOnly: request.readOnly || request.turnConstraints?.readOnly,
					capabilityClass: undefined,
					hoareContract: false,
				})
			)
				return;
			const checkout = checkoutOf(request);
			if (checkout !== undefined) writer(id, checkout);
			if ((request.worktree || request.taskWorktree) && request.apply !== "preserve") writer(id, "checkout");
		},
		rollback(id: string) {
			network.delete(id);
			for (const ids of writers.values()) ids.delete(id);
		},
		revise(id: string) {
			// Narrowing a writer to a reader can restore a grant its original preview withheld.
			network.add(id);
		},
		canLaunch(id: string, active: ReadonlyMap<string, unknown>) {
			if (!writers.size) return true;
			// MCP discovery and reconnect are lazy. A newly added writer must wait for an
			// already-granted reader to drain; changing a request cannot revoke its permit.
			for (const [reader, checkout] of runningWithGrant) {
				if (active.has(reader) && writers.get(checkout)?.has(id)) return false;
			}
			return true;
		},
		launch(id: string, request: DispatchRequest): DispatchRequest {
			runningWithGrant.delete(id);
			const checkout = checkoutOf(request);
			if (checkout === undefined || request.checkoutExposure || request.fleetWorktree) return request;
			const peers = writers.get(checkout);
			if (peers && (peers.size > 1 || (peers.size === 1 && !peers.has(id)))) {
				return { ...request, checkoutExposure: "shared" };
			}
			if (network.has(id)) runningWithGrant.set(id, checkout);
			return request;
		},
	};
}

/** Bind trusted requests to a compiled plan. Only this layer translates scheduler steps into worker assignments. */
export function launchDispatchPlan<C extends { receipt: RunResult }>(input: {
	dispatch: Dispatch;
	plan: ExecutionPlan;
	requests?: Map<string, DispatchRequest>;
	previewed?: Map<string, DispatchPlanTaskResolution>;
	reservationOwnerId?: string | undefined;
	prepareReservation?: boolean;
	costCeilingUsd?: number;
	signal?: AbortSignal | undefined;
	hooks: PlanHooks<C>;
}) {
	const { dispatch, plan, requests = new Map<string, DispatchRequest>(), hooks, costCeilingUsd } = input;
	const checkout = planCheckoutAccess(plan);
	// A live addition or restart owns a separate reservation. A refused edit rolls back only
	// what it reserved; the approved ceiling includes attempts that the edit replaced.
	const owners = new Map<string, number>();
	const requestFor = (step: ExecutionPlanAgentStep) => {
		const existing = requests.get(step.id);
		if (existing) return existing;
		const request = hooks.requestForStep?.(step);
		if (!request) throw new Error(`dispatch plan step '${step.id}' has no trusted request`);
		requests.set(step.id, request);
		return request;
	};
	const adapter: ExecutionSchedulerAdapter = {
		...hooks,
		canLaunch: (step, active) => checkout.canLaunch(step.id, active),
		onEditAddStep(step, request) {
			if (request) requests.set(step.id, structuredClone(request));
		},
		onEditRollbackStep(id) {
			checkout.rollback(id);
			requests.delete(id);
		},
		onEditReviseStep(step, change) {
			requests.set(step.id, revisedStepRequest(requestFor(step), step, change));
			if (change.writes !== undefined) checkout.revise(step.id);
		},
		reserve(reserved, steps) {
			const initial = reserved === plan;
			if (initial && hooks.replayed?.size) {
				for (const step of plan.steps) {
					if (step.kind === "agent" && hooks.replayed.has(step.id) && !hooks.hostStep?.(step.id)) {
						checkout.admit(step.id, requestFor(step));
					}
				}
			}
			const prepare = !initial || input.prepareReservation;
			const members: ReservationMember[] = [];
			let cost = 0;
			for (const step of steps) {
				const request = requestFor(step);
				if (hooks.hostStep?.(step.id)) continue;
				const resolution = previewDispatchStep(
					dispatch,
					request,
					step.id,
					hooks.unavailableSeat,
					input.previewed?.get(step.id),
				);
				input.previewed?.delete(step.id);
				if (resolution === null) continue;
				hooks.validateRoute?.(step, resolution);
				checkout.admit(step.id, request, resolution);
				if (resolution) {
					cost += resolution.costUpperBoundUsd;
					if (prepare) members.push({ memberId: step.id, resolution });
				} else if (prepare && dispatch.reservations) {
					throw new Error(`dispatch plan step '${step.id}' cannot be preflighted`);
				}
			}
			if (costCeilingUsd !== undefined) {
				const held = [...owners.values()].reduce((sum, usd) => sum + usd, 0);
				if (!Number.isFinite(cost) || (costCeilingUsd > 0 && held + cost > costCeilingUsd)) {
					if (initial) throw new Error("dependency plan drifted above its approved cost ceiling");
					throw new Error(
						`dependency plan edit refused: the plan would hold ${renderUsdLimit(held + cost)} against its approved cost ceiling of ${renderUsdLimit(costCeilingUsd)}`,
					);
				}
			}
			let ownerId = initial ? input.reservationOwnerId : undefined;
			// Code-only plans and host votes do not hold worker capacity.
			if (members.length) {
				if (!dispatch.reservations && costCeilingUsd !== undefined)
					throw new Error("dependency plan edit refused: reservations are unavailable");
				const layout = hooks.reservationLayout?.(reserved, steps, members) ?? { members, waves: reserved.waves };
				const waveByMember = new Map<string, number>();
				for (const [index, wave] of layout.waves.entries()) {
					for (const id of wave) waveByMember.set(id, index);
				}
				ownerId = dispatch.reservations?.prepare({
					topology: plan.topology === "fleet" ? "parallel" : plan.topology,
					tasks: layout.members.map((member) => ({ ...member, wave: waveByMember.get(member.memberId) ?? 0 })),
				}).ownerId;
				if (!ownerId && plan.topology === "fleet") throw new Error("fleet whole-plan reservation is unavailable");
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
			const { reservation: _old, ...base } = requestFor(step);
			const prepared = hooks.prepareStep
				? hooks.prepareStep(context, base)
				: { ...base, predecessorHandoffs: handoffs, ...place };
			if (!prepared) return skippedStep(step.id);
			const request = checkout.launch(step.id, owners.has(reservation.ownerId) ? { ...prepared, reservation } : prepared);
			if (hooks.beforeDispatch) await hooks.beforeDispatch(context, request);
			const preparation = hooks.preparation?.(context, request) ?? (signal ? { signal } : {});
			let member: LaunchedMember<C>;
			try {
				if (hooks.launchBatchMember) {
					member = await hooks.launchBatchMember(request, preparation);
				} else {
					const handle = await dispatch.dispatch(request, hooks.observer, preparation);
					member = {
						runId: handle.runId,
						finalPromise: handle.finalPromise,
						register: () => hooks.register(handle, request, step),
					};
				}
			} catch (error) {
				if (!hooks.onDispatchError) throw error;
				return skippedStep(step.id, hooks.onDispatchError(context, request, error));
			}
			const { runId } = member;
			let completion: Promise<C> | undefined;
			let cleanup: (() => void) | undefined;
			return {
				assignmentId: runId,
				async result() {
					completion = member.register();
					cleanup = hooks.onStarted?.(step, request, runId);
					const completed = await completion;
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
				},
				async drainAfterFailure() {
					// Registration may have thrown before anyone observed the worker's own terminal promise.
					await Promise.allSettled([member.finalPromise, completion]);
					if (!hooks.drainMember) await dispatch.drainMember?.(runId);
				},
				finish() {
					cleanup?.();
					hooks.onFinished?.(runId);
				},
			};
		},
		cancel(id, reason) {
			if (!id.startsWith("canceled-") && !hooks.cancelIfExpired?.(id)) dispatch.abort(id, reason);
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
