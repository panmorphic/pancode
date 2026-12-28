// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { appendHostHandoffNotes } from "../core/host-verification.js";
import { readLayeredSettings } from "../core/settings-layers.js";
import { heldLedger, pendingGraphProposals } from "../domains/agentives/index.js";
import { dispatchJobRecipe } from "../domains/agents/dispatch-jobs.js";
import type { LedgerBoardRef } from "../domains/dispatch/agent-ledger.js";
import type {
	DispatchAdmissionObserver,
	DispatchPlanTaskResolution,
	DispatchPrefixGroup,
	DispatchPreparationOptions,
	DispatchRequest,
	DispatchSelectRule,
	WorkerGrantView,
} from "../domains/dispatch/contract.js";
import type { DetachedBatchRun } from "../domains/dispatch/detached-batches.js";
import { reportDispatchDiagnostic } from "../domains/dispatch/dispatch-diagnostic.js";
import type { ExecutionHandoff } from "../domains/dispatch/execution-handoff.js";
import {
	compileExecutionPlan,
	type ExecutionPlanAgentStep,
	type ExecutionPlanLoop,
	type ExecutionPlanStep,
} from "../domains/dispatch/execution-plan.js";
import {
	type ExecutionLoopDecision,
	type ExecutionLoopDecisionInput,
	type ExecutionPlanResult,
	type ExecutionSchedulerAdapter,
	executePlan,
} from "../domains/dispatch/execution-scheduler.js";
import type { PendingGateDecisionHandle } from "../domains/dispatch/gate-decisions.js";
import { type LiveCollectiveHandle, revisedStepRequest } from "../domains/dispatch/live-collectives.js";
import { dispatchOwnerOf } from "../domains/dispatch/ownership.js";
import type { RunResult } from "../domains/dispatch/types.js";
import { gitHeadCommit } from "../domains/dispatch/worktree/task-worktree.js";
import { WORKTREE_COMMIT_REFUSED } from "../domains/dispatch/worktree/task-worktree-reasons.js";
import {
	createDispatchAbortGuard,
	createStartupAbortScope,
	fallbackProgressBus,
	isAdmissionCancellation,
	newGateGroupId,
	type RegisteredDispatchToolDeps,
	sessionLedgerId,
} from "./dispatch-call.js";
import { isPipelineStepFailure, runGateSensitive } from "./dispatch-gate-runs.js";
import { type CompletedRun, completeRun, type EventSummary } from "./dispatch-output.js";
import { type DispatchEnvelopeSettings, type DispatchToolDeps, envelopeLimitsFor } from "./dispatch-types.js";
import { grantRequestLines } from "./grant-request-text.js";
import type { OperatorMailChannel } from "./registry/contract.js";
import type { ToolResult } from "./tool-spec.js";

export interface BackgroundSwitch {
	readonly requested: Promise<void>;
	fire(): void;
}

export function createBackgroundSwitch(): BackgroundSwitch {
	let signal!: () => void;
	const requested = new Promise<void>((resolve) => {
		signal = resolve;
	});
	return { requested, fire: () => signal() };
}

export type PlanSeatInfo = (LedgerBoardRef & { task: string }) | undefined;
type StepRuns = ReadonlyMap<string, CompletedRun>;

export interface DispatchPlanLaunchInput {
	deps: RegisteredDispatchToolDeps;
	requests: ReadonlyArray<DispatchRequest>;
	mode: "parallel" | "sequential" | "pipeline" | "review" | "compete";
	sessionId: string | null | undefined;
	ledgerId?: string | undefined;
	ledgerSettle?: ExecutionSchedulerAdapter["ledgerSettle"];
	ledgerRoot?: string | undefined;
	origin?: string | undefined;
	loops?: ReadonlyArray<ExecutionPlanLoop> | undefined;
	writers?: 1 | undefined;
	reservationOwnerId?: string | undefined;
	timeoutMs?: number | undefined;
	signal?: AbortSignal | undefined;
	envelope?: DispatchEnvelopeSettings | undefined;
	select?: DispatchSelectRule | undefined;
	onUpdate?: ((result: ToolResult) => void) | undefined;
	resume?: Pick<ExecutionSchedulerAdapter, "replayed" | "resumedFrom"> | undefined;
	hooks?: {
		stepSeat?: ExecutionSchedulerAdapter["stepSeat"];
		shouldRunStep?: ExecutionSchedulerAdapter["shouldRunStep"];
		onCollectiveOpened?: ExecutionSchedulerAdapter["onCollectiveOpened"];
		onLedgerUnavailable?: (reason: string) => void;
		onAdmitted?: (step: ExecutionPlanAgentStep, admission: Parameters<DispatchAdmissionObserver["onAdmitted"]>[0]) => void;
		onAdmissionError?: (step: ExecutionPlanAgentStep, error: unknown) => boolean;
		onRunSettled?: (step: ExecutionPlanAgentStep, runId: string) => void;
		prepareOptions?: (step: ExecutionPlanAgentStep, request: DispatchRequest) => DispatchPreparationOptions | undefined;
		prepareStep?: (
			step: ExecutionPlanAgentStep,
			request: DispatchRequest,
			handoffs: ReadonlyArray<ExecutionHandoff>,
			completed: StepRuns,
			restarted?: boolean,
		) => DispatchRequest;
		stageOutput?: (request: DispatchRequest, summary: EventSummary) => PendingGateDecisionHandle | undefined;
		decideLoop?: (
			input: ExecutionLoopDecisionInput,
			completed: StepRuns,
			seat: PlanSeatInfo,
		) => Promise<ExecutionLoopDecision>;
		onStepSettled?: (step: ExecutionPlanStep, run: CompletedRun, seat: PlanSeatInfo) => Promise<void>;
		beforeCollectiveClose?: ExecutionSchedulerAdapter["beforeCollectiveClose"];
	};
}

function receiptHasChanges(receipt: RunResult): boolean {
	return (
		(receipt.checkoutChanges?.changedPaths.length ?? 0) > 0 ||
		(receipt.worktree?.changedPaths?.length ?? 0) > 0 ||
		receipt.worktree?.commit !== undefined
	);
}

function awaitCollectiveDecisions(handle: LiveCollectiveHandle, signal: AbortSignal): Promise<void> {
	const held = heldLedger(handle.ledgerId);
	const current = held?.collective(handle.collectiveId);
	if (
		signal.aborted ||
		!held ||
		!current ||
		current.close !== undefined ||
		pendingGraphProposals(current).length === 0
	) {
		return Promise.resolve();
	}
	const baselineTaskCount = current.tasks.length;
	const baselineRevs = new Map(current.tasks.map((task) => [task.id, task.rev]));
	const shouldWake = (view: ReturnType<typeof held.collective>): boolean =>
		view === undefined ||
		view.close !== undefined ||
		pendingGraphProposals(view).length === 0 ||
		view.tasks.length > baselineTaskCount ||
		view.tasks.some((task) => task.rev > (baselineRevs.get(task.id) ?? 0));
	return new Promise<void>((resolve) => {
		let settled = false;
		let unsubscribe = (): void => {};
		const finish = (): void => {
			if (settled) return;
			settled = true;
			unsubscribe();
			signal.removeEventListener("abort", finish);
			resolve();
		};
		signal.addEventListener("abort", finish, { once: true });
		unsubscribe = held.onAppend(() => {
			if (shouldWake(held.collective(handle.collectiveId))) finish();
		});
		if (shouldWake(held.collective(handle.collectiveId))) finish();
	});
}

// Host checks must see the same settled checkout and the same batch attribution as dispatchBatch.
function checkedLaunch(deps: RegisteredDispatchToolDeps, preparation: DispatchPreparationOptions) {
	const requests: DispatchRequest[] = [];
	const registered = Promise.resolve().then(async () => {
		const handle = await deps.dispatch.dispatchBatch(requests, preparation);
		return deps.runEvents.registerBatch(
			handle,
			requests.map((req) => req.agentId),
			fallbackProgressBus(deps),
		);
	});
	return async (request: DispatchRequest) => {
		const index = requests.push(request) - 1;
		const batch = await registered;
		const runId = batch.assignmentIds[index] as string;
		const completion = batch.completion.then(({ receipts, summaries }) => {
			const receipt = receipts[index] as RunResult;
			const summary = summaries.get(receipt.runId) ?? {
				count: 0,
				lastAssistantText: "",
				terminalAttemptRunId: receipt.runId,
			};
			return { receipt, summary };
		});
		return { runId, completion };
	};
}

export function launchDispatchPlan(
	input: DispatchPlanLaunchInput,
	detached: boolean,
	beforeCollectiveClose?: ExecutionSchedulerAdapter["beforeCollectiveClose"],
) {
	const { deps, requests, mode, writers, sessionId, reservationOwnerId, hooks } = input;
	const { dispatch } = deps;
	const specs = new Map(deps.getAgentSpecs().map((spec) => [spec.id, spec]));
	const byStep = new Map<string, DispatchRequest>();
	const resolutions = new Map<string, DispatchPlanTaskResolution>();
	const steps: ExecutionPlanAgentStep[] = [];
	const parallel = mode === "parallel";
	const compete = mode === "compete";
	const batch = parallel && (requests.length > 1 || input.envelope !== undefined || input.select !== undefined);
	const origin =
		input.origin ??
		(parallel ? `dispatch ${writers ? "writer-limited" : detached ? "detached" : "parallel"} batch` : `dispatch ${mode}`);
	const candidateIds = compete
		? requests
				.map((req, i) => ({ req, id: req.reservation?.memberId ?? `task-${i + 1}` }))
				.filter(({ req }) => req.gate?.role !== "judge")
				.map(({ id }) => id)
		: [];
	for (const [index, request] of requests.entries()) {
		const id = request.reservation?.memberId ?? `task-${index + 1}`;
		const capability = specs.get(request.agentId)?.capabilityClass;
		const writer =
			request.readOnly !== true &&
			((request.intent?.writeRoots.length ?? 0) > 0 ||
				(writers === 1 ? capability !== "read-only" : capability === "workspace-edit" || capability === "artifact-write"));
		let resolution: DispatchPlanTaskResolution | undefined;
		try {
			if (!input.resume?.replayed?.has(id)) resolution = dispatch.preview?.(request);
		} catch (error) {
			if (reservationOwnerId) dispatch.reservations?.rollbackUnconsumed(reservationOwnerId);
			throw error;
		}
		if (resolution) resolutions.set(id, resolution);
		byStep.set(id, request);
		const previous = steps.at(-1);
		const authority = writer ? "workspace-edit" : "read-only";
		const loop = input.loops?.flatMap<NonNullable<ExecutionPlanAgentStep["loop"]>>((l) => {
			const ci = l.checkStepIds.indexOf(id);
			if (ci !== -1) return [{ loopId: l.id, role: "check", attempt: ci + 1 }];
			const ri = l.repairStepIds.indexOf(id);
			return ri !== -1 ? [{ loopId: l.id, role: "repair", attempt: ri + 1 }] : [];
		})[0];
		steps.push({
			kind: "agent",
			id,
			agentId: request.agentId,
			task: request.task,
			executionRole: request.executionRole ?? (writer ? "builder" : "explorer"),
			dependencies: compete
				? request.gate?.role === "judge"
					? candidateIds
					: []
				: !parallel && previous
					? [previous.id]
					: [],
			scope: writer ? "workspace" : "readonly",
			expectedResultContract:
				specs.get(request.agentId)?.resultContract?.kind ?? (writer ? "code-report" : "scout-report"),
			...(mode === "pipeline" && request.agentId === dispatchJobRecipe("add-tests") ? { acceptsPartial: true } : {}),
			requestedAuthority: authority,
			approvedAuthority: authority,
			...(loop ? { loop } : {}),
			...(resolution?.endpoint ? { endpoint: { key: resolution.endpoint.key, limit: resolution.endpoint.limit } } : {}),
		});
	}
	const width = compete ? Math.max(1, candidateIds.length) : steps.length;
	const plan = compileExecutionPlan({
		topology: mode,
		rootTask: origin,
		steps,
		...(input.loops ? { loops: input.loops } : {}),
		maxWorkers: parallel || compete ? Math.max(1, Math.min(width, dispatch.maxWorkers?.() ?? width)) : 1,
		...(writers ? { writers } : {}),
		...((mode === "sequential" || mode === "pipeline") && steps.length > 1 ? { edgePolicy: mode } : {}),
		onFailure: parallel || compete ? "continue" : "stop",
	});
	const live = new Map<string, DetachedBatchRun>();
	const completed = new Map<string, CompletedRun>();
	const seats = new Map<string, PlanSeatInfo>();
	const launched = new Set<string>();
	let resolveStartup!: () => void;
	let rejectStartup!: (error: unknown) => void;
	const startup = detached
		? new Promise<void>((resolve, reject) => {
				resolveStartup = resolve;
				rejectStartup = reject;
			})
		: undefined;
	let initial: string[] | undefined;
	const started = new Map<string, DetachedBatchRun>();
	const canceled = new Map<string, unknown>();
	let collective: LedgerBoardRef | null = null;
	let unavailable: string | undefined;
	let background = detached;
	let nextRun = createBackgroundSwitch();
	const turn = createStartupAbortScope(detached ? undefined : input.signal);
	const guard = createDispatchAbortGuard(dispatch, () => live.keys(), input.timeoutMs, turn.signal);
	const envelope = envelopeLimitsFor(input.envelope, Date.now());
	const sharedVerification = batch && writers === undefined && requests.some((req) => req.resolvedVerification?.length);
	const prefixGroups =
		batch && !sharedVerification && readLayeredSettings(process.cwd()).settings.fleet.staggerSharedPrefix
			? new Map<string, DispatchPrefixGroup>()
			: undefined;
	let checked: ReturnType<typeof checkedLaunch> | undefined;
	const owners = new Set<string>();
	const markInitial = (id: string, run?: DetachedBatchRun, error?: unknown) => {
		if (!startup || !initial?.includes(id)) return;
		if (run) started.set(id, run);
		else canceled.set(id, error);
		if (started.size + canceled.size === initial.length) {
			if (started.size) resolveStartup();
			else
				rejectStartup(canceled.values().next().value ?? new Error("detached collective canceled before any run started"));
		}
	};
	const { decideLoop: decideHook, onStepSettled: settledHook, stageOutput: stageHook } = hooks ?? {};
	const closeHook = beforeCollectiveClose ?? hooks?.beforeCollectiveClose;
	const adapter: ExecutionSchedulerAdapter = {
		...input.resume,
		...(dispatch.collectives ? { collectives: dispatch.collectives } : {}),
		ownerSessionId: sessionId ?? dispatch.owner?.().sessionId ?? null,
		ledgerId: input.ledgerId ?? sessionLedgerId(dispatch, sessionId),
		ledgerOrigin: origin,
		forcePeerBoard: batch,
		...(input.ledgerSettle ? { ledgerSettle: input.ledgerSettle } : {}),
		...(input.ledgerRoot ? { ledgerRoot: input.ledgerRoot } : {}),
		...(hooks?.stepSeat ? { stepSeat: hooks.stepSeat } : {}),
		...(hooks?.shouldRunStep ? { shouldRunStep: hooks.shouldRunStep } : {}),
		sharedVerification,
		...(envelope ? { ledgerEnvelope: envelope } : {}),
		ledgerIsolation: deps.getSandboxIsolation?.() ?? "unenforced",
		...(closeHook ? { beforeCollectiveClose: closeHook } : {}),
		...(decideHook ? { decideLoop: (d) => decideHook(d, completed, seats.get(d.step.id)) } : {}),
		onStepSettled(step) {
			const run = completed.get(step.id);
			if (run) return settledHook?.(step, run, seats.get(step.id));
		},
		initialStepWrites(step) {
			const roots = byStep.get(step.id)?.intent?.writeRoots;
			return roots?.length ? roots : undefined;
		},
		onCollectiveOpened(handle) {
			collective = { ledger: handle.ledgerId, collective: handle.collectiveId };
			hooks?.onCollectiveOpened?.(handle);
		},
		onLedgerUnavailable(reason) {
			unavailable = reason;
			input.onUpdate?.({ kind: "ok", output: `[dispatch] ${reason}` });
			hooks?.onLedgerUnavailable?.(reason);
		},
		awaitPendingDecisions: (handle) => (background ? awaitCollectiveDecisions(handle, guard.signal) : Promise.resolve()),
		onEditAddStep(step, request) {
			if (request) byStep.set(step.id, structuredClone(request));
		},
		onEditRollbackStep(id) {
			resolutions.delete(id);
			byStep.delete(id);
		},
		onEditReviseStep(step, change) {
			const existing = byStep.get(step.id);
			if (existing) byStep.set(step.id, revisedStepRequest(existing, step, change));
		},
		preflight(step) {
			const request = byStep.get(step.id);
			if (!request) throw new Error(`dispatch plan step '${step.id}' has no request`);
			const resolution = resolutions.get(step.id) ?? dispatch.preview?.(request);
			if (resolution) resolutions.set(step.id, resolution);
			return { step, costUpperBoundUsd: resolution?.costUpperBoundUsd ?? 0, hostId: resolution?.host?.id ?? "local" };
		},
		reserve(reserved, admissions) {
			// Admission already reserved the original call. A live addition or restart needs its own members.
			let ownerId = reservationOwnerId;
			if (reserved !== plan) {
				ownerId = dispatch.reservations?.prepare({
					topology: mode,
					tasks: admissions.map(({ step }) => {
						const resolution = resolutions.get(step.id);
						if (!resolution) throw new Error(`dispatch plan step '${step.id}' cannot be preflighted`);
						return { memberId: step.id, wave: reserved.waves.findIndex((wave) => wave.includes(step.id)), resolution };
					}),
				}).ownerId;
			}
			for (const { step } of admissions) resolutions.delete(step.id);
			if (ownerId) owners.add(ownerId);
			return { ownerId: ownerId ?? "unreserved" };
		},
		beforeLaunch(group) {
			initial ??= group.map((step) => step.id);
			checked = undefined;
		},
		async run(step, handoffs, reservation, place, signal, upstream) {
			const seatTask = (place.seat ?? place.ledger)?.task;
			if (hooks && seatTask && collective) seats.set(step.id, { ...collective, task: seatTask });
			const { reservation: _old, runIdHint, ...rawBase } = byStep.get(step.id) as DispatchRequest;
			const restarted = launched.has(step.id);
			const base = hooks?.prepareStep ? hooks.prepareStep(step, rawBase, handoffs, completed, restarted) : rawBase;
			const request: DispatchRequest = {
				...base,
				...(base.ledger ? {} : place),
				...(base.worktree ? upstream?.chainBase : {}),
				...(!hooks?.prepareStep && handoffs.length ? { predecessorHandoffs: handoffs } : {}),
				...(!restarted && runIdHint ? { runIdHint } : {}),
				...(owners.has(reservation.ownerId) ? { reservation } : {}),
			};
			launched.add(step.id);
			if (plan.edgePolicy === "pipeline" && upstream) {
				const ids = [...byStep.keys()];
				const prefix =
					upstream.partialWork === undefined
						? ""
						: `[partial upstream result: step ${ids.indexOf(upstream.stepId) + 1}/${ids.length} (${byStep.get(upstream.stepId)?.agentId}, run ${upstream.terminalRunId}) ended worker_partial_work: ${upstream.partialWork}]\n\n`;
				request.pipelineInput = {
					fromRunId: upstream.terminalRunId,
					position: ids.indexOf(step.id) + 1,
					text: prefix + upstream.output,
				};
			}
			const landBase =
				upstream?.chainBase?.taskWorktreeLandBase ??
				(plan.edgePolicy && base.worktree ? gitHeadCommit(base.cwd ?? process.cwd()) : undefined);
			const extraPrep = hooks?.prepareOptions?.(step, request);
			const baseSignal = signal ? AbortSignal.any([guard.signal, signal]) : guard.signal;
			const preparation: DispatchPreparationOptions = {
				...extraPrep,
				signal: extraPrep?.signal ? AbortSignal.any([baseSignal, extraPrep.signal]) : baseSignal,
				...(background ? { detached: true } : {}),
				...(batch ? { batched: true } : {}),
				...(prefixGroups ? { prefixGroups } : {}),
			};
			let runId: string;
			let completion: Promise<{ receipt: RunResult; summary: EventSummary; pendingGate?: PendingGateDecisionHandle }>;
			try {
				if (sharedVerification) {
					checked ??= checkedLaunch(deps, preparation);
					({ runId, completion } = await checked(request));
				} else {
					const observer = hooks?.onAdmitted
						? { onAdmitted: (admission: Parameters<DispatchAdmissionObserver["onAdmitted"]>[0]) => hooks.onAdmitted?.(step, admission) }
						: undefined;
					const handle = await dispatch.dispatch(request, observer, preparation);
					if (stageHook) {
						runId = handle.runId;
						completion = runGateSensitive(deps, handle, request.agentId, (summary) => stageHook(request, summary));
					} else {
						({ runId, completion } = deps.runEvents.registerSingle(handle, request.agentId, fallbackProgressBus(deps)));
					}
				}
			} catch (error) {
				const handled = hooks?.onAdmissionError?.(step, error) === true;
				if (!handled && ((!background && !signal?.aborted) || !isAdmissionCancellation(error))) throw error;
				markInitial(step.id, undefined, error);
				const assignmentId = `canceled-${step.id}`;
				return {
					assignmentId,
					result: Promise.resolve({
						stepId: step.id,
						assignmentId,
						terminalRunId: "",
						runDigest: "",
						output: "",
						succeeded: false,
						integrityValid: true,
						failureReason: error instanceof Error ? error.message : String(error),
					}),
				};
			}
			const member = { runId, assignmentId: runId, agentId: request.agentId };
			live.set(runId, member);
			guard.adopt(runId);
			nextRun.fire();
			nextRun = createBackgroundSwitch();
			markInitial(step.id, member);
			return {
				assignmentId: runId,
				result: completion
					.then(({ receipt, summary, pendingGate }) => {
						completed.set(step.id, completeRun(deps, receipt, summary, pendingGate));
						const wt = receipt.worktree;
						const refused = !!plan.edgePolicy && wt?.reason === WORKTREE_COMMIT_REFUSED;
						const partial = !refused && receipt.outcomeCode === "worker_partial_work" && receiptHasChanges(receipt);
						const chainBase = wt?.applied
							? undefined
							: wt?.commit
								? {
										taskWorktreeBase: wt.commit,
										...(landBase ? { taskWorktreeLandBase: landBase } : {}),
									}
								: upstream?.chainBase;
						const stepFailed = isPipelineStepFailure(receipt);
						return {
							stepId: step.id,
							assignmentId: runId,
							terminalRunId: receipt.runId,
							runDigest: receipt.digest,
							output: appendHostHandoffNotes(receipt),
							integrityValid: true,
							succeeded:
								!refused &&
								!stepFailed &&
								!(plan.edgePolicy === "pipeline" && receipt.quality?.resultContract?.quality === "fail"),
							...(step.loop?.role === "check" && stepFailed ? { unrepairable: true as const } : {}),
							...(chainBase ? { chainBase } : {}),
							...(partial ? { partialWork: receipt.outcomeDetail ?? receipt.failureMessage ?? "worker_partial_work" } : {}),
						};
					})
					.finally(() => {
						live.delete(runId);
						hooks?.onRunSettled?.(step, runId);
					}),
			};
		},
		cancel(id, reason) {
			if (!guard.isExpired() && !id.startsWith("canceled-")) dispatch.abort(id, reason);
		},
		release(owner) {
			if (owners.delete(owner)) dispatch.reservations?.release(owner);
		},
		releaseUnconsumed(owner) {
			if (owners.has(owner)) dispatch.reservations?.rollbackUnconsumed(owner);
		},
	};
	const done = executePlan(plan, adapter, guard.signal).finally(() => {
		guard.dispose();
		turn.detach();
		for (const group of prefixGroups?.values() ?? []) group.release();
	});
	if (startup) {
		done.then(
			() => rejectStartup(new Error("detached collective closed before its runs started")),
			(error) => {
				if (started.size && started.size + canceled.size === initial?.length)
					reportDispatchDiagnostic("detached collective scheduler", error);
				else rejectStartup(error);
			},
		);
	}
	return {
		plan,
		done,
		live,
		started,
		canceled,
		startup,
		nextRun: () => nextRun.requested,
		collective: () => collective,
		unavailable: () => unavailable,
		expired: guard.isExpired,
		background() {
			background = true;
			turn.detach();
			done.catch((error) => reportDispatchDiagnostic("backgrounded collective scheduler", error));
		},
		runs: () => [...byStep.keys()].flatMap((id) => completed.get(id) ?? []),
		stepIds: () => [...byStep.keys()],
	};
}

/** Await a foreground plan launch, yielding to background on Ctrl+B, main permission ask, or pending operator mail. */
export async function waitDispatchPlan(
	deps: RegisteredDispatchToolDeps,
	launch: ReturnType<typeof launchDispatchPlan>,
	options?: { background?: BackgroundSwitch | undefined; operatorMail?: OperatorMailChannel | undefined },
): Promise<ExecutionPlanResult> {
	type Interrupt = { kind: "yield"; views: WorkerGrantView[] } | { kind: "mail" } | { kind: "background" };
	let fire!: (e: Interrupt) => void;
	const interrupt = new Promise<Interrupt>((r) => {
		fire = r;
	});
	const grants = deps.dispatch.grants;
	const isMainAsk = (v: WorkerGrantView) => !v.reviewer && v.approvalAuthority === "main" && v.state === "pending";
	const checkGrants = () => {
		const ids = [...launch.live.keys()];
		// A judge-reviewed ask settles on the safety judge's verdict; the call need not yield for it.
		const views = grants
			?.list({ pendingOnly: true })
			.filter((v) => isMainAsk(v) && (ids.includes(v.rootRunId) || ids.includes(v.runId)));
		if (views?.length) fire({ kind: "yield", views });
	};
	const onMail = () => options?.operatorMail?.hasPendingSteer() && fire({ kind: "mail" });
	const unsub = [grants?.onPending(checkGrants), options?.operatorMail?.subscribe(onMail)];
	onMail();
	void options?.background?.requested.then(() => fire({ kind: "background" }));
	const done = launch.done.then((result) => ({ kind: "completed" as const, result }));
	try {
		for (;;) {
			const live = launch.live.size > 0;
			if (live) checkGrants();
			const s = await Promise.race([done, launch.nextRun(), ...(live ? [interrupt] : [])]);
			if (!s) continue;
			if (s.kind === "completed") return s.result;
			if (!launch.live.size) continue;
			launch.background();
			const ref = launch.collective();
			const id = ref ? `${ref.ledger}/${ref.collective}` : newGateGroupId("batch");
			const liveRuns = [...launch.live.values()];
			const views = s.kind === "yield" ? s.views : [];
			throw new DispatchBackgroundedError(id, liveRuns, launch.runs(), ref, views, s.kind === "mail");
		}
	} finally {
		for (const fn of unsub) fn?.();
	}
}

async function registerBatchRecord(
	deps: RegisteredDispatchToolDeps,
	batchId: string,
	runs: ReadonlyArray<DetachedBatchRun>,
	sessionId: string | null,
	collective: LedgerBoardRef | null,
	prefix: string,
): Promise<ToolResult | null> {
	await deps.dispatch.assignments?.flushWrites?.();
	try {
		const cwd = dispatchOwnerOf(deps.dispatch, sessionId).cwd;
		await deps.dispatch.detached?.register({ batchId, runs, sessionId, cwd, ...(collective ? { collective } : {}) });
		return null;
	} catch (err) {
		const assignmentIds = runs.map((r) => r.assignmentId);
		const msg = err instanceof Error ? err.message : String(err);
		return {
			kind: "error",
			message: `${prefix} (batch=${batchId}, assignments=${assignmentIds.join(", ")}) but the durable batch record failed: ${msg}`,
			details: { mode: "detached", batchId, assignmentIds },
		};
	}
}

export async function runDetached(input: DispatchPlanLaunchInput): Promise<ToolResult> {
	const { deps } = input;
	if (!deps.dispatch.detached) return { kind: "error", message: "dispatch: detach is not supported in this context" };
	const launch = launchDispatchPlan(input, true);
	await launch.startup;
	const collective = launch.collective();
	const batchId = collective ? `${collective.ledger}/${collective.collective}` : `batch-${Date.now().toString(36)}`;
	const stepIds = launch.stepIds().filter((id) => launch.started.has(id));
	const runs = stepIds.map((id) => launch.started.get(id) as DetachedBatchRun);
	const assignmentIds = runs.map((run) => run.assignmentId);
	const canceledStepIds = [...launch.canceled.keys()];
	const ledgerUnavailable = launch.unavailable();
	const failed = await registerBatchRecord(
		deps,
		batchId,
		runs,
		input.sessionId ?? null,
		collective,
		"dispatch: detached assignments started",
	);
	if (failed) return failed;
	const withheldOf = (run: DetachedBatchRun) => deps.dispatch.getRun(run.runId)?.projection?.withheld ?? [];
	const head = `dispatch (detached) batch=${batchId}${collective ? ` collective=${collective.collective}` : ""} started ${runs.length} run(s)${canceledStepIds.length ? ` (${canceledStepIds.length} queued canceled: ${canceledStepIds.join(", ")})` : ""}`;
	const lines = [
		...(ledgerUnavailable !== undefined ? [`[warning] ${ledgerUnavailable}`] : []),
		head,
		...runs.map((run, i) => {
			const w = withheldOf(run);
			return `- ${run.assignmentId} task=${stepIds[i]} agent=${run.agentId}${w.length ? ` [withheld: ${w.map((e) => e.capability).join(", ")}]` : ""}`;
		}),
		...(runs.some((r) => withheldOf(r).some((e) => e.reason === "write-roots-unconfined"))
			? [CHECKS_WITHHELD_DETACHED]
			: []),
		"",
		detachedNextStep(batchId),
	];
	return {
		kind: "ok",
		output: lines.join("\n"),
		details: {
			mode: "detached",
			batchId,
			...(collective ? { ledgerId: collective.ledger, collectiveId: collective.collective } : {}),
			...(canceledStepIds.length ? { canceledStepIds } : {}),
			assignmentIds,
			runs: runs.map((r, i) => ({ runId: r.runId, assignmentId: r.assignmentId, agentId: r.agentId, stepId: stepIds[i] })),
		},
	};
}

const detachedNextStep = (batchId: string): string =>
	`Runs continue in the background, and PanCode names the batch at your next tool call once it finishes: keep working, do not poll. monitor(mode="collect", batch_id="${batchId}") returns the results and waits if you have nothing else to do; steer(action="guide" or "cancel", run_id=<id>) redirects a run.`;

// Runs with unconfined write roots lose bash/verify; tell the caller up front (CLI-H2).
const CHECKS_WITHHELD_DETACHED =
	"Runs whose [withheld] list names bash or verify have write roots with neither an OS sandbox nor a task worktree binding commands to them, so they cannot run checks: they report edits, and you run the checks after collect. worktree: true, or no write roots, keeps bash and verify.";

/**
 * Publish this call's conversion control for as long as its topology branch
 * runs. A refusing control still registers: the operator who pressed the key
 * needs the topology's reason, and an unregistered call would answer with the
 * "nothing running" no-op instead.
 */
export function registerBackgroundControl(
	deps: DispatchToolDeps,
	toolCallId: string | undefined,
	plan: { label: string; refusal: string | null; fire: () => void },
): () => void {
	const registry = deps.backgroundWork;
	if (registry === undefined || toolCallId === undefined || toolCallId.length === 0) return () => {};
	let release = (): void => {};
	release = registry.register({
		toolCallId,
		level: "dispatch",
		label: plan.label,
		convert: () => {
			if (plan.refusal !== null) {
				return { ok: false, message: `${plan.label} cannot be backgrounded: ${plan.refusal}` };
			}
			// Drop the control before firing so a second keypress reaches the next
			// attached dispatch instead of re-firing a converted one.
			release();
			plan.fire();
			return { ok: true, message: `${plan.label} is moving to the background as a detached batch` };
		},
	});
	return () => release();
}

export class DispatchBackgroundedError extends Error {
	constructor(
		readonly batchId: string,
		readonly live: ReadonlyArray<DetachedBatchRun>,
		readonly settled: ReadonlyArray<CompletedRun>,
		readonly collective: LedgerBoardRef | null,
		readonly yielded: ReadonlyArray<WorkerGrantView> = [],
		readonly operatorMailPending: boolean = false,
	) {
		const why = yielded.length
			? "yielded for a worker permission request"
			: operatorMailPending
				? "yielded for pending operator message"
				: "backgrounded by operator";
		super(`dispatch: ${why}`);
		this.name = "DispatchBackgroundedError";
	}
}

/**
 * Finish an operator-initiated conversion: persist the same durable batch
 * record a `detach: true` call would have written, so monitor collect, the
 * completion nudge, and resume all attach to it exactly as they do for a
 * model-initiated detach, then answer the model in the detached shape.
 */
export async function backgroundedDispatchResult(
	deps: RegisteredDispatchToolDeps,
	converted: DispatchBackgroundedError,
	mode: string,
	sessionId: string | null,
): Promise<ToolResult> {
	const liveIds = converted.live.map((run) => run.assignmentId);
	if (!deps.dispatch.detached) {
		const msg = `dispatch: the operator moved this call to the background, but detached batch records are unavailable in this context; ${liveIds.join(", ")} keep running and can only be reached with monitor(mode="wait", run_id=<id>)`;
		return { kind: "error", message: msg, details: { mode: "detached", assignmentIds: liveIds } };
	}
	const failed = await registerBatchRecord(
		deps,
		converted.batchId,
		converted.live,
		sessionId,
		converted.collective,
		"dispatch: the operator moved this call to the background",
	);
	if (failed) return failed;
	const { yielded, operatorMailPending, settled } = converted;
	const tail = `batch=${converted.batchId} holds ${converted.live.length} still-running assignment(s)`;
	const head = yielded.length
		? `dispatch (${mode}) yielded to you: a worker is waiting for your permission decision. ${tail}`
		: operatorMailPending
			? `dispatch (${mode}) yielded early because an operator message is pending; background runs continue independently. ${tail}`
			: `dispatch (${mode}) was moved to the background by the operator: ${tail}`;
	const lines = [
		head,
		...converted.live.map((run) => `- ${run.assignmentId} agent=${run.agentId}`),
		...(yielded.length ? ["", ...yielded.flatMap(grantRequestLines)] : []),
		...(settled.length
			? [
					`${settled.length} earlier ${mode} step(s) had already finished: ${settled.map((r) => r.receipt.runId).join(", ")}. Read them with monitor(mode="record", run_id=<id>).`,
				]
			: []),
		"",
		detachedNextStep(converted.batchId),
	];
	return {
		kind: "ok",
		output: lines.join("\n"),
		details: {
			mode: "detached",
			conversion: yielded.length ? "permission-yield" : operatorMailPending ? "operator-mail" : "operator-backgrounded",
			...(yielded.length ? { pendingPermissions: yielded.map((v) => ({ ...v })) } : {}),
			...(operatorMailPending ? { operatorMailPending: true } : {}),
			batchId: converted.batchId,
			assignmentIds: liveIds,
			runs: converted.live.map(({ runId, assignmentId, agentId }) => ({ runId, assignmentId, agentId })),
			settledRunIds: settled.map((r) => r.receipt.runId),
			undispatchedAgentIds: [],
		},
	};
}
