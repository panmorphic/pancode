// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { appendHostHandoffNotes } from "../core/host-verification.js";
import { ownerIdentity } from "../core/process-identity.js";
import { readLayeredSettings } from "../core/settings-layers.js";
import { factKnownValue } from "../core/telemetry/known.js";
import { getTerminationCoordinator } from "../core/termination.js";
import type { TurnConstraints } from "../core/turn-constraints.js";
import { pancodeStateDir } from "../core/xdg.js";
import { heldLedger, pendingGraphProposals } from "../domains/agentives/index.js";
import { dispatchJobRecipe } from "../domains/agents/dispatch-jobs.js";
import type { LedgerBoardRef } from "../domains/dispatch/agent-ledger.js";
import type {
	DispatchContract,
	DispatchPlanTaskResolution,
	DispatchPrefixGroup,
	DispatchPreparationOptions,
	DispatchRequest,
	DispatchSelectRule,
	WorkerGrantView,
} from "../domains/dispatch/contract.js";
import type { DetachedBatchRun } from "../domains/dispatch/detached-batches.js";
import { reportDispatchDiagnostic } from "../domains/dispatch/dispatch-diagnostic.js";
import { compileExecutionPlan, type ExecutionPlanAgentStep } from "../domains/dispatch/execution-plan.js";
import { type ExecutionSchedulerAdapter, executePlan } from "../domains/dispatch/execution-scheduler.js";
import {
	type DispatchPlanRecord,
	formatInterruptedPlanSummary,
	type InterruptedDispatchPlan,
	inspectInterruptedDispatchPlans,
	writeDispatchPlanRecord,
} from "../domains/dispatch/fleet-resume.js";
import { type LiveCollectiveHandle, revisedStepRequest } from "../domains/dispatch/live-collectives.js";
import { dispatchOwnerOf } from "../domains/dispatch/ownership.js";
import type { RunResult } from "../domains/dispatch/types.js";
import { gitHeadCommit } from "../domains/dispatch/worktree/task-worktree.js";
import { WORKTREE_COMMIT_REFUSED } from "../domains/dispatch/worktree/task-worktree-reasons.js";
import { readVerifiedRun } from "../domains/telemetry/index.js";
import {
	createDispatchAbortGuard,
	createStartupAbortScope,
	fallbackProgressBus,
	isAdmissionCancellation,
	mergeDispatchPreparation,
	newGateGroupId,
	type RegisteredDispatchToolDeps,
	sessionLedgerId,
} from "./dispatch-call.js";
import { isPipelineStepFailure } from "./dispatch-gate-runs.js";
import { type CompletedRun, completeRun } from "./dispatch-output.js";
import { createDispatchRunEventRegistry } from "./dispatch-run-events.js";
import {
	type DispatchEnvelopeSettings,
	type DispatchToolDeps,
	effectiveDispatchTimeoutMs,
	envelopeLimitsFor,
} from "./dispatch-types.js";
import { grantRequestLines } from "./grant-request-text.js";
import type { OperatorMailChannel } from "./registry/contract.js";
import type { ToolResult } from "./tool-spec.js";

/**
 * One-shot latch an attached executor races against its runs. Firing it never
 * aborts anything: the registry drain that meters the runs was never owned by
 * the awaiting code path, so unwinding the await leaves token metering, run
 * tails, and bus progress flowing.
 */
export interface BackgroundSwitch {
	/** Resolves when the operator fires the control; never rejects. */
	readonly requested: Promise<void>;
	fire(): void;
	/** Bind the stop hook of the underlying detached plan so a second Esc stops it too. */
	bindStop(stop: () => void): void;
	/** Stop the underlying plan and its live/queued workers. */
	stop(): void;
}

export function createBackgroundSwitch(): BackgroundSwitch {
	let fired = false;
	let stopped = false;
	let stopPlan: (() => void) | null = null;
	let signal = (): void => {};
	const requested = new Promise<void>((resolve) => {
		signal = resolve;
	});
	return {
		requested,
		fire: () => {
			if (fired) return;
			fired = true;
			signal();
		},
		bindStop: (fn) => {
			stopPlan = fn;
			if (stopped) fn();
		},
		stop: () => {
			if (stopped) return;
			stopped = true;
			stopPlan?.();
		},
	};
}

/**
 * Resolves when a worker in this call parks an ask for the main agent (Phase
 * D). The attached call then yields: the main agent cannot decide while it is
 * still inside this call, so waiting would only run the request out.
 */
interface GrantYieldWatch {
	requested: Promise<{ kind: "yield"; views: WorkerGrantView[] }>;
	check(): void;
	dispose(): void;
}

export function watchGrantYield(dispatch: DispatchContract, runIds: () => ReadonlyArray<string>): GrantYieldWatch {
	const grants = dispatch.grants;
	if (grants === undefined) return { requested: new Promise(() => {}), check: () => {}, dispose: () => {} };
	const matches = (view: WorkerGrantView): boolean => {
		// A judge-reviewed ask settles on the safety judge's verdict; the call need not yield for it.
		if (view.approvalAuthority !== "main" || view.state !== "pending" || view.reviewer !== undefined) return false;
		const ids = runIds();
		return ids.includes(view.rootRunId) || ids.includes(view.runId);
	};
	let resolveYield: (value: { kind: "yield"; views: WorkerGrantView[] }) => void = () => {};
	const requested = new Promise<{ kind: "yield"; views: WorkerGrantView[] }>((resolve) => {
		resolveYield = resolve;
	});
	const settle = (): void => {
		const views = grants.list({ pendingOnly: true }).filter(matches);
		if (views.length > 0) resolveYield({ kind: "yield", views: [...views] });
	};
	const unsubscribe = grants.onPending((view) => {
		if (matches(view)) settle();
	});
	// A request parked before the watch started is found by this first check.
	settle();
	return { requested, check: settle, dispose: unsubscribe };
}

/**
 * Resolves when pending unheld operator `steer` mail wakes a detachable attached dispatch
 * so the model can read the message while live workers keep running untouched.
 */
interface MailYieldWatch {
	requested: Promise<{ kind: "mail" }>;
	dispose(): void;
}

export function watchOperatorMailYield(operatorMail: OperatorMailChannel | undefined): MailYieldWatch {
	if (operatorMail === undefined) return { requested: new Promise(() => {}), dispose: () => {} };
	let settled = false;
	let resolveMail: (value: { kind: "mail" }) => void = () => {};
	const requested = new Promise<{ kind: "mail" }>((resolve) => {
		resolveMail = resolve;
	});
	const wake = (): void => {
		if (settled) return;
		if (!operatorMail.hasPendingSteer()) return;
		settled = true;
		resolveMail({ kind: "mail" });
	};
	const unsubscribe = operatorMail.subscribe(wake);
	if (operatorMail.hasPendingSteer()) wake();
	return {
		requested,
		dispose: () => {
			settled = true;
			unsubscribe();
		},
	};
}

export interface DispatchPlanLaunchInput {
	deps: RegisteredDispatchToolDeps;
	requests: ReadonlyArray<DispatchRequest>;
	mode: "parallel" | "sequential" | "pipeline";
	sessionId: string | null | undefined;
	writers?: 1 | undefined;
	reservationOwnerId?: string | undefined;
	timeoutMs?: number | undefined;
	signal?: AbortSignal | undefined;
	envelope?: DispatchEnvelopeSettings | undefined;
	select?: DispatchSelectRule | undefined;
	explicitPreserve?: boolean | undefined;
	turnConstraints?: TurnConstraints | undefined;
	hostRun?: DispatchPreparationOptions["hostRun"] | undefined;
	resume?: InterruptedDispatchPlan | undefined;
	onUpdate?: ((result: ToolResult) => void) | undefined;
}

function serializableRequest(request: DispatchRequest): DispatchRequest {
	const { reservation: _res, ledger: _ledger, seat: _seat, heldAttempt: _held, ...rest } = request;
	return structuredClone(rest);
}

function remainingResumeEnvelope(
	envelope: DispatchEnvelopeSettings | undefined,
	resume: InterruptedDispatchPlan | undefined,
): DispatchEnvelopeSettings | undefined {
	if (envelope === undefined || resume === undefined) return envelope;
	let spentTokens = 0;
	if (envelope.tokens !== undefined) {
		for (const step of resume.replayed.values()) {
			const usage = readVerifiedRun(pancodeStateDir(), step.terminalRunId)?.settled.usage;
			if (usage !== undefined) spentTokens += factKnownValue(usage.input) + factKnownValue(usage.output);
		}
	}
	return {
		...(envelope.deadlineMs !== undefined ? { deadlineMs: envelope.deadlineMs } : {}),
		...(envelope.tokens !== undefined ? { tokens: Math.max(1, envelope.tokens - Math.round(spentTokens)) } : {}),
		...(envelope.runs !== undefined ? { runs: Math.max(1, envelope.runs - resume.replayed.size) } : {}),
	};
}

/**
 * The dispatch contract one invocation uses: every call carries the invocation's admission bounds merged with its own.
 * A detached invocation's members hear the turn's cancel only until startup settles, so Escape releases members still
 * queued for a slot while workers already running, and steps added later by graph edits, outlive the turn (#425).
 */
export function invocationDispatch(
	dispatch: RegisteredDispatchToolDeps["dispatch"],
	basePreparation: DispatchPreparationOptions,
	detachedTurnSignal: AbortSignal | undefined,
): { dispatch: RegisteredDispatchToolDeps["dispatch"]; settleStartup(): void } {
	const startupAbort = createStartupAbortScope(detachedTurnSignal);
	let startupSettled = false;
	const preparation = (): DispatchPreparationOptions =>
		!startupSettled && startupAbort.signal !== undefined
			? { ...basePreparation, signal: startupAbort.signal }
			: basePreparation;
	return {
		dispatch: {
			...dispatch,
			dispatch: (request, observer, callPreparation) =>
				dispatch.dispatch(request, observer, mergeDispatchPreparation(preparation(), callPreparation)),
			dispatchBatch: (requests, callPreparation) =>
				dispatch.dispatchBatch(requests, mergeDispatchPreparation(preparation(), callPreparation)),
		},
		settleStartup: () => {
			startupSettled = true;
			startupAbort.detach();
		},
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
	const { deps, requests, mode, writers, sessionId, reservationOwnerId } = input;
	const { dispatch } = deps;
	const specs = new Map(deps.getAgentSpecs().map((spec) => [spec.id, spec]));
	const byStep = new Map<string, DispatchRequest>();
	const resolutions = new Map<string, DispatchPlanTaskResolution>();
	const steps: ExecutionPlanAgentStep[] = [];
	const parallel = mode === "parallel";
	const batch = parallel && (requests.length > 1 || input.envelope !== undefined || input.select !== undefined);
	const origin =
		input.resume?.record.origin ??
		(parallel
			? `dispatch ${writers ? "writer-limited" : detached ? "detached" : "parallel"} batch`
			: `dispatch ${mode}`);
	const plan = input.resume
		? (() => {
				for (const [id, request] of Object.entries(input.resume.record.requests)) {
					const cloned = structuredClone(request);
					byStep.set(id, cloned);
					if (!input.resume.replayed.has(id)) {
						try {
							const resolution = dispatch.preview?.(cloned);
							if (resolution) resolutions.set(id, resolution);
						} catch (error) {
							if (reservationOwnerId) dispatch.reservations?.rollbackUnconsumed(reservationOwnerId);
							throw error;
						}
					}
				}
				return input.resume.record.plan;
			})()
		: (() => {
				for (const [index, request] of requests.entries()) {
					const id = request.reservation?.memberId ?? `task-${index + 1}`;
					const capability = specs.get(request.agentId)?.capabilityClass;
					const writer =
						request.readOnly !== true &&
						((request.intent?.writeRoots.length ?? 0) > 0 ||
							(writers === 1 ? capability !== "read-only" : capability === "workspace-edit" || capability === "artifact-write"));
					let resolution: DispatchPlanTaskResolution | undefined;
					try {
						resolution = dispatch.preview?.(request);
					} catch (error) {
						if (reservationOwnerId) dispatch.reservations?.rollbackUnconsumed(reservationOwnerId);
						throw error;
					}
					if (resolution) resolutions.set(id, resolution);
					byStep.set(id, request);
					const previous = steps.at(-1);
					const authority = writer ? "workspace-edit" : "read-only";
					steps.push({
						kind: "agent",
						id,
						agentId: request.agentId,
						task: request.task,
						executionRole: request.executionRole ?? (writer ? "builder" : "explorer"),
						dependencies: !parallel && previous ? [previous.id] : [],
						scope: writer ? "workspace" : "readonly",
						expectedResultContract:
							specs.get(request.agentId)?.resultContract?.kind ?? (writer ? "code-report" : "scout-report"),
						...(mode === "pipeline" && request.agentId === dispatchJobRecipe("add-tests") ? { acceptsPartial: true } : {}),
						requestedAuthority: authority,
						approvedAuthority: authority,
						...(resolution?.endpoint ? { endpoint: { key: resolution.endpoint.key, limit: resolution.endpoint.limit } } : {}),
					});
				}
				return compileExecutionPlan({
					topology: mode,
					rootTask: origin,
					steps,
					maxWorkers: parallel ? Math.max(1, Math.min(steps.length, dispatch.maxWorkers?.() ?? steps.length)) : 1,
					...(writers ? { writers } : {}),
					...(!parallel && steps.length > 1 ? { edgePolicy: mode } : {}),
					onFailure: parallel ? "continue" : "stop",
				});
			})();
	const planId = newGateGroupId("dplan");
	const planCwd = input.resume?.record.cwd ?? requests[0]?.cwd ?? dispatchOwnerOf(dispatch, sessionId ?? null).cwd;
	const baseCommit = input.resume?.record.baseCommit ?? gitHeadCommit(planCwd);
	const brokenBases = new Map(
		(input.resume?.broken ?? []).flatMap((step) => (step.base !== undefined ? [[step.stepId, step.base]] : [])),
	);
	const effectiveEnvelope = remainingResumeEnvelope(input.envelope, input.resume);
	const record: DispatchPlanRecord = {
		version: 1,
		id: planId,
		sessionId: sessionId ?? dispatch.owner?.().sessionId ?? null,
		cwd: planCwd,
		mode,
		...(writers ? { writers } : {}),
		origin,
		plan,
		requests: Object.fromEntries([...byStep].map(([id, req]) => [id, serializableRequest(req)])),
		steps: Object.fromEntries(input.resume?.replayed ?? []),
		activeSteps: {},
		...(input.resume?.record.keptWorktrees ? { keptWorktrees: { ...input.resume.record.keptWorktrees } } : {}),
		...(input.envelope ? { envelope: structuredClone(input.envelope) } : {}),
		...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
		...(input.select ? { select: structuredClone(input.select) } : {}),
		...(input.explicitPreserve !== undefined ? { explicitPreserve: input.explicitPreserve } : {}),
		...(input.turnConstraints ? { turnConstraints: structuredClone(input.turnConstraints) } : {}),
		...(input.hostRun ? { hostRun: structuredClone(input.hostRun) } : {}),
		...(baseCommit !== undefined ? { baseCommit } : {}),
		collective: null,
		owner: ownerIdentity(),
		startedAt: new Date().toISOString(),
		endedAt: null,
		status: "running",
		...(input.resume ? { resumedFrom: input.resume.record.id } : {}),
	};
	const persistRecord = (): void => {
		try {
			writeDispatchPlanRecord(record);
		} catch (error) {
			reportDispatchDiagnostic(`persist dispatch plan ${planId}`, error);
		}
	};
	persistRecord();
	const live = new Map<string, DetachedBatchRun>();
	const liveSteps = new Map<string, string>();
	const completed = new Map<string, CompletedRun>();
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
	const planAbort = new AbortController();
	const turn = createStartupAbortScope(detached ? undefined : input.signal);
	const guardSignal = turn.signal ? AbortSignal.any([turn.signal, planAbort.signal]) : planAbort.signal;
	const guard = createDispatchAbortGuard(dispatch, () => live.keys(), input.timeoutMs, guardSignal);
	const envelope = envelopeLimitsFor(effectiveEnvelope, Date.now());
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
	const adapter: ExecutionSchedulerAdapter = {
		...(input.resume ? { replayed: input.resume.replayed } : {}),
		...(dispatch.collectives ? { collectives: dispatch.collectives } : {}),
		ownerSessionId: sessionId ?? dispatch.owner?.().sessionId ?? null,
		ledgerId: sessionLedgerId(dispatch, sessionId),
		ledgerOrigin: origin,
		forcePeerBoard: batch,
		sharedVerification,
		...(envelope ? { ledgerEnvelope: envelope } : {}),
		ledgerIsolation: deps.getSandboxIsolation?.() ?? "unenforced",
		...(beforeCollectiveClose ? { beforeCollectiveClose } : {}),
		initialStepWrites(step) {
			const roots = byStep.get(step.id)?.intent?.writeRoots;
			return roots?.length ? roots : undefined;
		},
		onCollectiveOpened(handle) {
			collective = { ledger: handle.ledgerId, collective: handle.collectiveId };
			record.collective = collective;
			persistRecord();
			nextRun.fire();
			nextRun = createBackgroundSwitch();
		},
		onStepSettled(step, result) {
			delete record.activeSteps[step.id];
			record.steps[step.id] = result;
			persistRecord();
		},
		onLedgerUnavailable(reason) {
			unavailable = reason;
			input.onUpdate?.({ kind: "ok", output: `[dispatch] ${reason}` });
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
			return { step, costUpperBoundUsd: resolution?.costUpperBoundUsd ?? 0, hostId: resolution?.host.id ?? "local" };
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
			const { reservation: _old, runIdHint, ...base } = byStep.get(step.id) as DispatchRequest;
			const recordedBase = brokenBases.get(step.id);
			const request: DispatchRequest = {
				...base,
				...place,
				...(base.worktree
					? {
							...(recordedBase ? { taskWorktreeBase: recordedBase } : {}),
							...upstream?.chainBase,
						}
					: {}),
				...(handoffs.length ? { predecessorHandoffs: handoffs } : {}),
				...(!input.resume && !launched.has(step.id) && runIdHint ? { runIdHint } : {}),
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
				(plan.edgePolicy && base.worktree ? (baseCommit ?? gitHeadCommit(base.cwd ?? process.cwd())) : undefined);
			const stepBase = request.taskWorktreeBase ?? gitHeadCommit(base.cwd ?? process.cwd());
			const preparation: DispatchPreparationOptions = {
				signal: signal ? AbortSignal.any([guard.signal, signal]) : guard.signal,
				...(background ? { detached: true } : {}),
				...(batch ? { batched: true } : {}),
				...(prefixGroups ? { prefixGroups } : {}),
			};
			let registered: ReturnType<typeof deps.runEvents.registerSingle>;
			try {
				if (sharedVerification) {
					checked ??= checkedLaunch(deps, preparation);
					registered = await checked(request);
				} else {
					const handle = await dispatch.dispatch(request, undefined, preparation);
					registered = deps.runEvents.registerSingle(handle, request.agentId, fallbackProgressBus(deps));
				}
			} catch (error) {
				if ((!background && !signal?.aborted) || !isAdmissionCancellation(error)) throw error;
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
			const { runId, completion } = registered;
			const member = { runId, assignmentId: runId, agentId: request.agentId };
			live.set(runId, member);
			liveSteps.set(runId, step.id);
			record.activeSteps[step.id] = {
				runId,
				...(stepBase !== undefined ? { base: stepBase } : {}),
				...(landBase !== undefined ? { landBase } : {}),
				startedAt: new Date().toISOString(),
			};
			persistRecord();
			guard.adopt(runId);
			nextRun.fire();
			nextRun = createBackgroundSwitch();
			markInitial(step.id, member);
			return {
				assignmentId: runId,
				result: completion
					.then(({ receipt, summary }) => {
						completed.set(step.id, completeRun(deps, receipt, summary));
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
						return {
							stepId: step.id,
							assignmentId: runId,
							terminalRunId: receipt.runId,
							runDigest: receipt.digest,
							output: appendHostHandoffNotes(receipt),
							integrityValid: true,
							succeeded:
								!refused &&
								!isPipelineStepFailure(receipt) &&
								!(plan.edgePolicy === "pipeline" && receipt.quality?.resultContract?.quality === "fail"),
							...(chainBase ? { chainBase } : {}),
							...(partial ? { partialWork: receipt.outcomeDetail ?? receipt.failureMessage ?? "worker_partial_work" } : {}),
						};
					})
					.finally(() => {
						live.delete(runId);
						liveSteps.delete(runId);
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
	const closePlanRecord = (status: DispatchPlanRecord["status"]): void => {
		const term = getTerminationCoordinator();
		const windowClosed =
			term.getPhase() !== "idle" && !planAbort.signal.aborted && (background || term.getExitCode() === 129);
		if (windowClosed) return;
		record.status = status;
		record.endedAt = new Date().toISOString();
		record.activeSteps = {};
		persistRecord();
	};
	const done = executePlan(plan, adapter, guard.signal)
		.then(
			(result) => {
				closePlanRecord(
					planAbort.signal.aborted || guard.isExpired() ? "canceled" : result.haltedAt ? "halted" : "completed",
				);
				return result;
			},
			(error) => {
				closePlanRecord(planAbort.signal.aborted || guard.isExpired() ? "canceled" : "failed");
				throw error;
			},
		)
		.finally(() => {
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
		stop() {
			if (!planAbort.signal.aborted) planAbort.abort();
		},
		background() {
			background = true;
			turn.detach();
			done.catch((error) => reportDispatchDiagnostic("backgrounded collective scheduler", error));
		},
		runs: () => [...byStep.keys()].flatMap((id) => completed.get(id) ?? []),
		stepIds: () => [...byStep.keys()],
		pendingSteps: () => {
			const runningSteps = new Set(liveSteps.values());
			return [...byStep.keys()].filter(
				(id) => !completed.has(id) && !runningSteps.has(id) && !input.resume?.replayed.has(id),
			);
		},
	};
}

export async function runDetached(input: DispatchPlanLaunchInput): Promise<ToolResult> {
	const { deps } = input;
	const detached = deps.dispatch.detached;
	if (!detached) return { kind: "error", message: "dispatch: detach is not supported in this context" };
	const launch = launchDispatchPlan(input, true);
	await launch.startup;
	const collective = launch.collective();
	const batchId = collective ? `${collective.ledger}/${collective.collective}` : `batch-${Date.now().toString(36)}`;
	const stepIds = launch.stepIds().filter((id) => launch.started.has(id));
	const runs = stepIds.map((id) => launch.started.get(id) as DetachedBatchRun);
	const assignmentIds = runs.map((run) => run.assignmentId);
	const canceledStepIds = [...launch.canceled.keys()];
	const ledgerUnavailable = launch.unavailable();
	const sessionId = input.sessionId ?? null;
	// The runs are live; make their assignment records durable before returning
	// so an immediate collect resolves the logical assignment (and any queued
	// retry) instead of falling back to a bare, possibly-failed first attempt.
	await deps.dispatch.assignments?.flushWrites?.();
	try {
		await detached.register({
			batchId,
			runs,
			sessionId,
			cwd: dispatchOwnerOf(deps.dispatch, sessionId).cwd,
			...(collective !== null ? { collective } : {}),
		});
	} catch (err) {
		// The runs are already live; report the durability gap instead of
		// pretending the batch does not exist.
		const message = err instanceof Error ? err.message : String(err);
		return {
			kind: "error",
			message: `dispatch: detached assignments started (batch=${batchId}, assignments=${assignmentIds.join(", ")}) but the durable batch record failed: ${message}`,
			details: { mode: "detached", batchId, assignmentIds },
		};
	}
	const collectiveTag = collective !== null ? ` collective=${collective.collective}` : "";
	const canceledTag =
		canceledStepIds.length > 0 ? ` (${canceledStepIds.length} queued canceled: ${canceledStepIds.join(", ")})` : "";
	const lines = [
		...(ledgerUnavailable !== undefined ? [`[warning] ${ledgerUnavailable}`] : []),
		`dispatch (detached) batch=${batchId}${collectiveTag} started ${runs.length} run(s)${canceledTag}`,
		...runs.map((run, index) => {
			const withheld = deps.dispatch.getRun(run.runId)?.projection?.withheld ?? [];
			const stepTag = ` task=${stepIds[index]}`;
			return `- ${run.assignmentId}${stepTag} agent=${run.agentId}${withheld.length > 0 ? ` [withheld: ${withheld.map((entry) => entry.capability).join(", ")}]` : ""}`;
		}),
		...(runs.some((run) =>
			(deps.dispatch.getRun(run.runId)?.projection?.withheld ?? []).some(
				(entry) => entry.reason === "write-roots-unconfined",
			),
		)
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
			...(collective !== null ? { ledgerId: collective.ledger, collectiveId: collective.collective } : {}),
			...(canceledStepIds.length > 0 ? { canceledStepIds } : {}),
			assignmentIds,
			runs: runs.map((run, index) => ({
				runId: run.runId,
				assignmentId: run.assignmentId,
				agentId: run.agentId,
				stepId: stepIds[index],
			})),
		},
	};
}

/** What a detached start tells the model to do next: keep working, because the settle notice finds it at a tool boundary. */
const detachedNextStep = (batchId: string): string =>
	`Runs continue in the background, and PanCode names the batch at your next tool call once it finishes: keep working, do not poll. monitor(mode="collect", batch_id="${batchId}") returns the results and waits if you have nothing else to do; steer(action="guide" or "cancel", run_id=<id>) redirects a run.`;

/**
 * Runs started with write roots no OS sandbox enforces have no bash or verify.
 * The parent learned that only after collect and briefed checks the workers
 * could not run (CLI-H2), so the start result says it per run.
 */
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
	plan: { label: string; refusal: string | null; fire: () => void; stop?: () => void },
): () => void {
	const registry = deps.backgroundWork;
	if (registry === undefined || toolCallId === undefined || toolCallId.length === 0) return () => {};
	let release = (): void => {};
	release = registry.register({
		toolCallId,
		level: "dispatch",
		label: plan.label,
		canConvert: plan.refusal === null,
		convert: () => {
			if (plan.refusal !== null) {
				return { ok: false, message: `${plan.label} cannot be backgrounded: ${plan.refusal}` };
			}
			// Drop the control before firing so a second keypress reaches the next
			// attached dispatch instead of re-firing a converted one.
			release();
			plan.fire();
			return {
				ok: true,
				message: `${plan.label} is moving to the background as a detached batch`,
				...(plan.stop ? { stop: plan.stop } : {}),
			};
		},
	});
	return () => release();
}

/**
 * Thrown out of an attached executor when the operator converts the call to a
 * detached batch. The scheduler continues driving the same collective.
 */
export class DispatchBackgroundedError extends Error {
	constructor(
		readonly batchId: string,
		readonly live: ReadonlyArray<DetachedBatchRun>,
		readonly settled: ReadonlyArray<CompletedRun>,
		readonly collective: LedgerBoardRef | null,
		/** Set when the call yielded to the main agent for a worker's permission request (Phase D). */
		readonly yielded: ReadonlyArray<WorkerGrantView> = [],
		/** Set when the call yielded cleanly for pending unheld operator `steer` mail. */
		readonly operatorMailPending: boolean = false,
		/** Steps in the plan still waiting to launch after the wait ended. */
		readonly pending: ReadonlyArray<string> = [],
	) {
		super(
			yielded.length > 0
				? "dispatch: yielded for a worker permission request"
				: operatorMailPending
					? "dispatch: yielded for pending operator message"
					: "dispatch: backgrounded by operator",
		);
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
	const detached = deps.dispatch.detached;
	if (!detached) {
		return {
			kind: "error",
			message: `dispatch: the operator moved this call to the background, but detached batch records are unavailable in this context; ${liveIds.join(", ")} keep running and can only be reached with monitor(mode="wait", run_id=<id>)`,
			details: { mode: "detached", assignmentIds: liveIds },
		};
	}
	// Same ordering as runDetached: the runs are already live, so their
	// assignment records must land before the batch record an immediate collect
	// would resolve through.
	await deps.dispatch.assignments?.flushWrites?.();
	try {
		await detached.register({
			batchId: converted.batchId,
			runs: converted.live,
			sessionId,
			cwd: dispatchOwnerOf(deps.dispatch, sessionId).cwd,
			...(converted.collective !== null ? { collective: converted.collective } : {}),
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			kind: "error",
			message: `dispatch: the operator moved this call to the background (batch=${converted.batchId}, assignments=${liveIds.join(", ")}) but the durable batch record failed: ${message}`,
			details: { mode: "detached", batchId: converted.batchId, assignmentIds: liveIds },
		};
	}
	const yielded = converted.yielded;
	const pendingNote = converted.pending.length > 0 ? ` and ${converted.pending.length} queued step(s)` : "";
	const lines =
		yielded.length > 0
			? [
					`dispatch (${mode}) yielded to you: a worker is waiting for your permission decision. batch=${converted.batchId} holds ${converted.live.length} still-running assignment(s)`,
					...converted.live.map((run) => `- ${run.assignmentId} agent=${run.agentId}`),
					"",
					...yielded.flatMap((view) => grantRequestLines(view)),
				]
			: converted.operatorMailPending
				? [
						`dispatch (${mode}) yielded early because an operator message is pending; background runs continue independently. batch=${converted.batchId} holds ${converted.live.length} still-running assignment(s)`,
						...converted.live.map((run) => `- ${run.assignmentId} agent=${run.agentId}`),
					]
				: [
						`dispatch (${mode}): the wait ended at the operator's request; you are free while the workers continue in the background. batch=${converted.batchId} holds ${converted.live.length} still-running assignment(s)${pendingNote}:`,
						...converted.live.map((run) => `- ${run.assignmentId} agent=${run.agentId} (running)`),
						...converted.pending.map((stepId) => `- ${stepId} (waiting)`),
					];
	if (converted.settled.length > 0) {
		lines.push(
			`${converted.settled.length} earlier ${mode} step(s) already finished: ${converted.settled.map((run) => run.receipt.runId).join(", ")}.`,
		);
	}
	if (yielded.length > 0 || converted.operatorMailPending) {
		lines.push("", detachedNextStep(converted.batchId));
	} else {
		lines.push(
			"",
			"Their results will arrive automatically when ready. Do not start the same work again, do not re-dispatch these tasks, and do not poll or block waiting on them — respond to the operator or continue with other work.",
		);
	}
	return {
		kind: "ok",
		output: lines.join("\n"),
		details: {
			mode: "detached",
			conversion:
				yielded.length > 0 ? "permission-yield" : converted.operatorMailPending ? "operator-mail" : "operator-backgrounded",
			...(yielded.length > 0 ? { pendingPermissions: yielded.map((view) => ({ ...view })) } : {}),
			...(converted.operatorMailPending ? { operatorMailPending: true } : {}),
			batchId: converted.batchId,
			assignmentIds: liveIds,
			runs: converted.live.map((run) => ({ runId: run.runId, assignmentId: run.assignmentId, agentId: run.agentId })),
			settledRunIds: converted.settled.map((run) => run.receipt.runId),
			...(converted.pending.length > 0 ? { pendingStepIds: [...converted.pending] } : {}),
			undispatchedAgentIds: [],
		},
	};
}

/**
 * Resume an interrupted dispatch plan from its durable record: verified finished steps are replayed without
 * re-running, broken-off steps restart from their recorded base while keeping their preserved worktrees, and
 * original budgets, write roots, and turn constraints are enforced.
 */
export async function resumeDispatchPlan(input: {
	deps: DispatchToolDeps;
	interrupted: InterruptedDispatchPlan;
	signal?: AbortSignal | undefined;
	onNotice?: ((line: string) => void) | undefined;
}): Promise<{ batchId: string; done: Promise<void>; stop: () => void }> {
	const { interrupted } = input;
	const { record } = interrupted;
	await input.deps.dispatch.awaitStartupRecovery?.();
	const effectiveTimeoutMs = effectiveDispatchTimeoutMs(record.timeoutMs, record.envelope);
	const deadlineAt = effectiveTimeoutMs === undefined ? undefined : Date.now() + effectiveTimeoutMs;
	const invocation = invocationDispatch(
		input.deps.dispatch,
		{
			detached: true,
			...(record.turnConstraints !== undefined ? { turnConstraints: structuredClone(record.turnConstraints) } : {}),
			...(record.hostRun !== undefined ? { hostRun: structuredClone(record.hostRun) } : {}),
			...(deadlineAt !== undefined ? { deadlineAt } : {}),
		},
		input.signal,
	);
	const deps: RegisteredDispatchToolDeps = {
		...input.deps,
		dispatch: invocation.dispatch,
		runEvents: input.deps.runEvents ?? createDispatchRunEventRegistry(),
	};
	for (const step of interrupted.broken) {
		if (step.keptWorktree) {
			input.onNotice?.(
				`Kept worktree for broken-off ${step.stepId}: ${step.keptWorktree.branch} at ${step.keptWorktree.path}`,
			);
		}
	}
	const launch = launchDispatchPlan(
		{
			deps,
			requests: Object.values(record.requests),
			mode: record.mode,
			sessionId: record.sessionId,
			writers: record.writers,
			timeoutMs: effectiveTimeoutMs,
			envelope: record.envelope,
			select: record.select,
			explicitPreserve: record.explicitPreserve,
			turnConstraints: record.turnConstraints,
			hostRun: record.hostRun,
			resume: interrupted,
		},
		true,
	);
	const onAbort = (): void => launch.stop();
	if (input.signal?.aborted) launch.stop();
	else input.signal?.addEventListener("abort", onAbort, { once: true });
	try {
		await launch.startup;
	} finally {
		invocation.settleStartup();
	}
	const collective = launch.collective();
	const batchId = collective ? `${collective.ledger}/${collective.collective}` : newGateGroupId("batch");
	const replayedRuns: DetachedBatchRun[] = [...interrupted.replayed.entries()].map(([stepId, res]) => ({
		runId: res.terminalRunId,
		assignmentId: res.assignmentId,
		agentId: record.requests[stepId]?.agentId ?? "agent",
	}));
	const runs = [...replayedRuns, ...launch.started.values()];
	await deps.dispatch.assignments?.flushWrites?.();
	await deps.dispatch.detached?.register({
		batchId,
		runs,
		sessionId: record.sessionId,
		cwd: record.cwd,
		...(collective !== null ? { collective } : {}),
	});
	const done = launch.done
		.then(() => undefined)
		.finally(() => {
			input.signal?.removeEventListener("abort", onAbort);
		});
	return { batchId, done, stop: launch.stop };
}

/** Auto-resume every crashed dispatch plan of a session (used by headless runs and jobs). */
export async function resumeInterruptedSessionPlans(input: {
	deps: DispatchToolDeps;
	sessionId: string | null;
	cwd: string;
	signal?: AbortSignal | undefined;
	onNotice?: ((line: string) => void) | undefined;
}): Promise<number> {
	await input.deps.dispatch.awaitStartupRecovery?.();
	const plans = inspectInterruptedDispatchPlans(input.sessionId, input.cwd);
	let resumedCount = 0;
	for (const interrupted of plans) {
		if (input.signal?.aborted) break;
		input.onNotice?.(`Resuming interrupted ${formatInterruptedPlanSummary(interrupted)}`);
		const active = await resumeDispatchPlan({
			deps: input.deps,
			interrupted,
			signal: input.signal,
			onNotice: input.onNotice,
		});
		resumedCount += 1;
		await active.done.catch((error) => {
			input.onNotice?.(
				`Resumed plan ${interrupted.record.id} ended with error: ${error instanceof Error ? error.message : String(error)}`,
			);
		});
	}
	return resumedCount;
}
