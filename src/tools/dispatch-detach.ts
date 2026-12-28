// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { appendHostHandoffNotes } from "../core/host-verification.js";
import { readLayeredSettings } from "../core/settings-layers.js";
import { factKnownValue } from "../core/telemetry/known.js";
import { getTerminationCoordinator } from "../core/termination.js";
import { ToolNames } from "../core/tool-names.js";
import { narrowTurnConstraints, type TurnConstraints, turnAllowsTool } from "../core/turn-constraints.js";
import { heldLedger, pendingGraphProposals, readCollective } from "../domains/agentives/index.js";
import { dispatchJobRecipe } from "../domains/agents/dispatch-jobs.js";
import type { LedgerBoardRef } from "../domains/dispatch/agent-ledger.js";
import { collectiveRunsUsed } from "../domains/dispatch/attempt-admit.js";
import { endAttemptSeat, joinAttemptSeat, seatRequest } from "../domains/dispatch/attempt-ledger.js";
import type {
	DispatchAdmissionObserver,
	DispatchContract,
	DispatchPlanTaskResolution,
	DispatchPrefixGroup,
	DispatchPreparationOptions,
	DispatchRequest,
	WorkerGrantView,
} from "../domains/dispatch/contract.js";
import type { DetachedBatchRun } from "../domains/dispatch/detached-batches.js";
import { reportDispatchDiagnostic } from "../domains/dispatch/dispatch-diagnostic.js";
import { createDispatchRunEventRegistry } from "../domains/dispatch/dispatch-run-events.js";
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
import { findResumablePlans, openDispatchPlan, type ResumableDispatchPlan } from "../domains/dispatch/fleet-resume.js";
import type { PendingGateDecisionHandle } from "../domains/dispatch/gate-decisions.js";
import { type LiveCollectiveHandle, revisedStepRequest } from "../domains/dispatch/live-collectives.js";
import { dispatchOwnerOf } from "../domains/dispatch/ownership.js";
import type { DispatchPlanOptions } from "../domains/dispatch/state.js";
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
import { type DispatchToolDeps, envelopeLimitsFor } from "./dispatch-types.js";
import { grantRequestLines } from "./grant-request-text.js";
import type { OperatorMailChannel } from "./registry/contract.js";
import type { ToolResult } from "./tool-spec.js";

export interface BackgroundSwitch {
	readonly requested: Promise<void>;
	stop?: () => void;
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

export interface DispatchPlanLaunchInput extends Omit<DispatchPlanOptions, "mode"> {
	deps: RegisteredDispatchToolDeps;
	requests: ReadonlyArray<DispatchRequest>;
	mode: DispatchPlanOptions["mode"] | "review";
	sessionId: string | null | undefined;
	origin?: string | undefined;
	loops?: ReadonlyArray<ExecutionPlanLoop> | undefined;
	stepDependencies?: ReadonlyMap<string, ReadonlyArray<string>> | undefined;
	reservationOwnerId?: string | undefined;
	timeoutMs?: number | undefined;
	signal?: AbortSignal | undefined;
	onUpdate?: ((result: ToolResult) => void) | undefined;
	resume?: Pick<ExecutionSchedulerAdapter, "replayed" | "resumedFrom"> | ResumableDispatchPlan | undefined;
	adapter?: Pick<ExecutionSchedulerAdapter, "ledgerId" | "ledgerSettle" | "shouldRunJudge" | "beforeCollectiveClose">;
	hooks?: {
		observer?: DispatchAdmissionObserver;
		onRunSettled?: (runId: string) => void;
		candidateAdmission?: AbortSignal | undefined;
		prepareStep?: (
			step: ExecutionPlanAgentStep,
			request: DispatchRequest,
			handoffs: ReadonlyArray<ExecutionHandoff>,
			completed: StepRuns,
		) => DispatchRequest | null;
		seatMember?: (step: ExecutionPlanAgentStep, request: DispatchRequest) => string | undefined;
		onDispatchError?: (step: ExecutionPlanAgentStep, request: DispatchRequest, error: unknown) => string | null;
		onStepStarted?: (step: ExecutionPlanAgentStep, request: DispatchRequest, runId: string) => void;
		stepDeadline?: (
			step: ExecutionPlanAgentStep,
			request: DispatchRequest,
		) => { ms: number; onTimeout: () => void } | undefined;
		stageOutput?: (request: DispatchRequest, summary: EventSummary) => PendingGateDecisionHandle | undefined;
		decideLoop?: (
			input: ExecutionLoopDecisionInput,
			completed: StepRuns,
			seat: PlanSeatInfo,
		) => Promise<ExecutionLoopDecision>;
		onStepSettled?: (step: ExecutionPlanStep, run: CompletedRun | undefined, seat: PlanSeatInfo) => Promise<void>;
		onCollectiveOpened?: (ref: LedgerBoardRef) => void;
		synthesize?: () => Promise<CompletedRun>;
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
	const prior = input.resume && "record" in input.resume ? input.resume : undefined;
	const specs = new Map(deps.getAgentSpecs().map((spec) => [spec.id, spec]));
	const byStep = new Map(Object.entries(prior?.record.dispatch.requests ?? {}));
	const resolutions = new Map<string, DispatchPlanTaskResolution>();
	const steps: ExecutionPlanAgentStep[] = [];
	const parallel = mode === "parallel";
	const concurrent = parallel || mode === "council" || mode === "compete";
	const hostStep = (id: string) => mode === "council" && id === "synthesis-1" && input.council?.synthesis !== "judge";
	const batch = parallel && (requests.length > 1 || input.envelope !== undefined || input.select !== undefined);
	const origin =
		prior?.record.fleet ??
		input.origin ??
		(parallel ? `dispatch ${writers ? "writer-limited" : detached ? "detached" : "parallel"} batch` : `dispatch ${mode}`);
	for (const [index, request] of requests.entries()) {
		if (prior) break;
		const id = request.reservation?.memberId ?? `task-${index + 1}`;
		const capability = specs.get(request.agentId)?.capabilityClass;
		const writer =
			request.readOnly !== true &&
			((request.intent?.writeRoots.length ?? 0) > 0 ||
				(writers === 1 ? capability !== "read-only" : capability === "workspace-edit" || capability === "artifact-write"));
		let resolution: DispatchPlanTaskResolution | undefined;
		try {
			if (!hostStep(id) && !input.resume?.replayed?.has(id)) resolution = dispatch.preview?.(request);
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
			dependencies: input.stepDependencies?.get(id) ?? (!concurrent && previous ? [previous.id] : []),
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
	const plan =
		prior?.plan ??
		compileExecutionPlan({
			topology: mode,
			rootTask: origin,
			steps,
			...(input.loops ? { loops: input.loops } : {}),
			maxWorkers: concurrent ? Math.max(1, Math.min(steps.length, dispatch.maxWorkers?.() ?? steps.length)) : 1,
			...(writers ? { writers } : {}),
			...((mode === "sequential" || mode === "pipeline") && steps.length > 1 ? { edgePolicy: mode } : {}),
			onFailure: concurrent ? "continue" : "stop",
		});
	const live = new Map<string, DetachedBatchRun>();
	const completed = new Map<string, CompletedRun>();
	const seats = new Map<string, PlanSeatInfo>();
	const { sessionId: ownerSessionId, cwd } = dispatchOwnerOf(dispatch, sessionId);
	const startedIds: Record<string, string> = {};
	const needsBase = mode !== "review" && mode !== "council" && requests.length > 1 && requests.some((r) => r.worktree);
	const baseCommit = prior
		? prior.record.dispatch.baseCommit
		: (requests[0]?.candidateWorktree?.base ?? (needsBase ? gitHeadCommit(cwd) : undefined));
	const { turnId, envelope: limits, select, deadlineAt, turnConstraints, hostRun, council, compete } = input;
	const members = { requests: Object.fromEntries(byStep), started: startedIds };
	const saved = { sessionId: ownerSessionId, maxWorkers: plan.maxWorkers, baseCommit, ...members };
	const options = { turnId, writers, envelope: limits, select, deadlineAt, turnConstraints, hostRun, council, compete };
	const resume = prior ? { replayed: prior.replayed, resumedFrom: prior.record.id } : input.resume;
	const fleet =
		mode === "review"
			? null
			: openDispatchPlan(plan, compete?.contest ? compete.root : cwd, { ...saved, ...options, mode }, resume);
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
	const stop = new AbortController();
	const turn = createStartupAbortScope(detached && !prior ? undefined : input.signal);
	const signal = turn.signal ? AbortSignal.any([turn.signal, stop.signal]) : stop.signal;
	const guard = createDispatchAbortGuard(dispatch, () => live.keys(), input.timeoutMs, signal);
	const envelope = envelopeLimitsFor(input.envelope, Date.now());
	if (envelope?.deadlineAt && deadlineAt) envelope.deadlineAt = deadlineAt;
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
	const adapter: ExecutionSchedulerAdapter = {
		...input.adapter,
		...resume,
		...(fleet ? { fleetRoot: fleet.root } : {}),
		...(dispatch.collectives ? { collectives: dispatch.collectives } : {}),
		ownerSessionId,
		ledgerId: input.adapter?.ledgerId ?? sessionLedgerId(dispatch, sessionId),
		ledgerOrigin: origin,
		forcePeerBoard: batch,
		sharedVerification,
		...(envelope ? { ledgerEnvelope: envelope } : {}),
		ledgerIsolation: deps.getSandboxIsolation?.() ?? "unenforced",
		...(beforeCollectiveClose ? { beforeCollectiveClose } : {}),
		...(decideHook ? { decideLoop: (d) => decideHook(d, completed, seats.get(d.step.id)) } : {}),
		async onStepSettled(step, result) {
			// A completed judge step must never precede its authenticated decision on disk.
			if (mode === "compete" && !guard.signal.aborted)
				await settledHook?.(step, completed.get(step.id), seats.get(step.id));
			if (fleet && result.terminalRunId) await fleet.settle(step.id, result);
			if (mode !== "compete" && (mode !== "council" || !guard.signal.aborted))
				await settledHook?.(step, completed.get(step.id), seats.get(step.id));
		},
		initialStepWrites(step) {
			const roots = byStep.get(step.id)?.intent?.writeRoots;
			return roots?.length ? roots : undefined;
		},
		onCollectiveOpened(handle) {
			collective = { ledger: handle.ledgerId, collective: handle.collectiveId };
			hooks?.onCollectiveOpened?.(collective);
			fleet?.save(collective);
			nextRun.fire();
			nextRun = createBackgroundSwitch();
		},
		onLedgerUnavailable(reason) {
			if (envelope || mode === "compete") throw new Error(reason);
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
			if (hostStep(step.id)) return { step, costUpperBoundUsd: 0, hostId: "local" };
			const resolution = resolutions.get(step.id) ?? dispatch.preview?.(request);
			if (resolution) resolutions.set(step.id, resolution);
			return { step, costUpperBoundUsd: resolution?.costUpperBoundUsd ?? 0, hostId: resolution?.host?.id ?? "local" };
		},
		reserve(reserved, admissions) {
			// Admission already reserved the original call. A live addition or restart needs its own members.
			let ownerId = reservationOwnerId;
			const workers = admissions.filter(({ step }) => !hostStep(step.id));
			if ((reserved !== plan || prior) && workers.length) {
				ownerId = dispatch.reservations?.prepare({
					topology: mode,
					tasks: workers.map(({ step }) => {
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
			// A vote has a real terminal run and ledger seat, but never reserves or starts another model.
			if (hostStep(step.id) && dispatch.sealCouncilSynthesis) {
				if (!hooks?.synthesize) throw new Error("Missing council synthesis");
				signal?.throwIfAborted();
				const run = await hooks.synthesize();
				const { runId, agentId, digest, connectionId, wireModelId } = run.receipt;
				const seat = await seatRequest(place);
				if (seat) {
					joinAttemptSeat(seat, {
						run: runId,
						agent: agentId,
						role: "synthesis",
						host: "local",
						route: { connection: connectionId, model: wireModelId },
						capabilities: {
							hostFacts: true,
							readBoard: false,
							propose: false,
							peerData: false,
							directive: false,
							abort: false,
						},
					});
					endAttemptSeat(seat, run.receipt, true);
				}
				completed.set(step.id, run);
				startedIds[step.id] = runId;
				markInitial(step.id, { runId, assignmentId: runId, agentId });
				const result = {
					stepId: step.id,
					assignmentId: runId,
					terminalRunId: runId,
					runDigest: digest,
					output: run.summary.lastAssistantText,
					succeeded: true,
					integrityValid: true,
				};
				return { assignmentId: runId, result: Promise.resolve(result) };
			}
			const seatTask = (place.seat ?? place.ledger)?.task;
			if (hooks && seatTask && collective) seats.set(step.id, { ...collective, task: seatTask });
			const { reservation: _old, runIdHint, ...rawBase } = byStep.get(step.id) as DispatchRequest;
			const skipStep = (reason?: string) => {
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
						...(reason ? { failureReason: reason } : {}),
					}),
				};
			};
			if (hostStep(step.id)) return skipStep("council sealing unavailable");
			const base = hooks?.prepareStep ? hooks.prepareStep(step, rawBase, handoffs, completed) : rawBase;
			if (base === null) {
				markInitial(step.id);
				return skipStep();
			}
			const seatMember = hooks?.seatMember?.(step, base);
			const slot = base.gate?.role === "candidate" ? base.gate.cycle : undefined;
			const seated =
				slot && place.seat
					? { seat: { ...place.seat, member: `m${slot}`, slot } }
					: seatMember && place.seat
						? { seat: { ...place.seat, member: seatMember } }
						: place;
			const request: DispatchRequest = {
				...base,
				...(slot && base.ledger ? {} : seated),
				...(base.worktree && baseCommit ? { taskWorktreeBase: base.taskWorktreeBase ?? baseCommit } : {}),
				...(base.worktree ? upstream?.chainBase : {}),
				...(!hooks?.prepareStep && handoffs.length ? { predecessorHandoffs: handoffs } : {}),
				...(!prior && !startedIds[step.id] && runIdHint ? { runIdHint } : {}),
				...(owners.has(reservation.ownerId) ? { reservation } : {}),
			};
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
				upstream?.chainBase?.taskWorktreeLandBase ?? (plan.edgePolicy && base.worktree ? baseCommit : undefined);
			const signals = [guard.signal];
			if (signal) signals.push(signal);
			if (slot && hooks?.candidateAdmission) signals.push(hooks.candidateAdmission);
			const preparation: DispatchPreparationOptions = {
				signal: AbortSignal.any(signals),
				...(background ? { detached: true } : {}),
				...(batch ? { batched: true } : {}),
				...(prefixGroups ? { prefixGroups } : {}),
				...(prior && turnConstraints ? { turnConstraints } : {}),
				...(prior && hostRun ? { hostRun } : {}),
				...(deadlineAt !== undefined ? { deadlineAt } : {}),
			};
			let runId: string;
			let completion: Promise<{ receipt: RunResult; summary: EventSummary; pendingGate?: PendingGateDecisionHandle }>;
			try {
				if (sharedVerification) {
					checked ??= checkedLaunch(deps, preparation);
					({ runId, completion } = await checked(request));
				} else {
					const handle = await dispatch.dispatch(request, hooks?.observer, preparation);
					if (stageHook) {
						runId = handle.runId;
						completion = runGateSensitive(deps, handle, request.agentId, (summary) =>
							mode === "compete" && guard.signal.aborted ? undefined : stageHook(request, summary),
						);
					} else {
						({ runId, completion } = deps.runEvents.registerSingle(handle, request.agentId, fallbackProgressBus(deps)));
					}
				}
			} catch (error) {
				const skipped = hooks?.onDispatchError?.(step, request, error);
				if (skipped !== undefined && skipped !== null) {
					fleet?.save(collective);
					markInitial(step.id, undefined, error);
					return skipStep(skipped);
				}
				if ((!background && !signal?.aborted) || !isAdmissionCancellation(error)) throw error;
				markInitial(step.id, undefined, error);
				return skipStep(error instanceof Error ? error.message : String(error));
			}
			const member = { runId, assignmentId: runId, agentId: request.agentId };
			live.set(runId, member);
			startedIds[step.id] = runId;
			fleet?.save(collective);
			guard.adopt(runId);
			hooks?.onStepStarted?.(step, request, runId);
			const deadline = hooks?.stepDeadline?.(step, request);
			let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
			if (deadline && (input.timeoutMs === undefined || deadline.ms < input.timeoutMs)) {
				deadlineTimer = setTimeout(() => {
					deadline.onTimeout();
					dispatch.abort(runId, { cause: "timeout", detail: `member deadline of ${deadline.ms}ms passed` });
				}, deadline.ms);
			}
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
						if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
						live.delete(runId);
						hooks?.onRunSettled?.(runId);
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
	const execute = () => executePlan(plan, adapter, guard.signal);
	const done = (fleet ? fleet.ready.then(execute) : execute()).finally(() => {
		guard.dispose();
		turn.detach();
		for (const group of prefixGroups?.values() ?? []) group.release();
		return fleet?.close(getTerminationCoordinator().getExitCode() === 129 && !stop.signal.aborted);
	});
	if (startup) {
		done.then(
			() =>
				prior && mode === "compete"
					? resolveStartup()
					: rejectStartup(new Error("detached collective closed before its runs started")),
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
			stop.abort();
			if (!collective) return;
			const id = `${collective.ledger}/${collective.collective}`;
			void dispatch.detached?.markCollected(id, ownerSessionId).catch(() => null);
		},
		background() {
			background = true;
			turn.detach();
			done.catch((error) => reportDispatchDiagnostic("backgrounded collective scheduler", error));
		},
		runs: () => [...byStep.keys()].flatMap((id) => completed.get(id) ?? []),
		stepIds: () => [...byStep.keys()],
		pending: () => [...byStep.keys()].filter((id) => !startedIds[id] && !input.resume?.replayed?.has(id)),
	};
}

/** Esc and Ctrl+B release the wait, as do a main permission ask and pending operator mail. */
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
	if (options?.background) options.background.stop = launch.stop;
	const background = options?.background?.requested.then(() => ({ kind: "background" as const }));
	const done = launch.done.then((result) => ({ kind: "completed" as const, result }));
	try {
		for (;;) {
			const live = launch.live.size > 0;
			if (live) checkGrants();
			const waits = live ? [interrupt] : [];
			if (background && (live || launch.collective())) waits.push(background);
			const s = await Promise.race([done, launch.nextRun(), ...waits]);
			if (!s) continue;
			if (s.kind === "completed") return s.result;
			if (s.kind !== "background" && !launch.live.size) continue;
			launch.background();
			const ref = launch.collective();
			const id = ref ? `${ref.ledger}/${ref.collective}` : newGateGroupId("batch");
			const liveRuns = [...launch.live.values()];
			const views = s.kind === "yield" ? s.views : [];
			throw new DispatchBackgroundedError(id, liveRuns, launch.runs(), ref, views, s.kind === "mail", launch.pending());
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
): Promise<ToolResult | null> {
	try {
		await deps.dispatch.assignments?.flushWrites?.();
		const cwd = dispatchOwnerOf(deps.dispatch, sessionId).cwd;
		await deps.dispatch.detached?.register({ batchId, runs, sessionId, cwd, ...(collective ? { collective } : {}) });
		return null;
	} catch (err) {
		const assignmentIds = runs.map((r) => r.assignmentId);
		const msg = err instanceof Error ? err.message : String(err);
		return {
			kind: "error",
			message: `dispatch: detached assignments started (batch=${batchId}, assignments=${assignmentIds.join(", ")}) but the durable batch record failed: ${msg}`,
			details: { mode: "detached", batchId, assignmentIds },
		};
	}
}

export async function runDetached(input: DispatchPlanLaunchInput, onStarted?: () => void): Promise<ToolResult> {
	const { deps } = input;
	if (!deps.dispatch.detached) return { kind: "error", message: "dispatch: detach is not supported in this context" };
	const launch = launchDispatchPlan(input, true);
	await launch.startup;
	const collective = launch.collective();
	const batchId = collective ? `${collective.ledger}/${collective.collective}` : `batch-${Date.now().toString(36)}`;
	const stepIds = launch.stepIds().filter((id) => launch.started.has(id));
	const runs = stepIds.map((id) => launch.started.get(id) as DetachedBatchRun);
	const prior = input.resume && "record" in input.resume ? input.resume : undefined;
	if (prior)
		for (const [id, { terminalRunId: runId, assignmentId }] of prior.replayed)
			runs.push({ runId, assignmentId, agentId: prior.record.dispatch.requests[id]?.agentId ?? "agent" });
	const assignmentIds = runs.map((run) => run.assignmentId);
	const canceledStepIds = [...launch.canceled.keys()];
	const ledgerUnavailable = launch.unavailable();
	const failed = await registerBatchRecord(deps, batchId, runs, input.sessionId ?? null, collective);
	if (failed) return failed;
	if (prior) {
		onStarted?.();
		await launch.done;
		return { kind: "ok", output: batchId };
	}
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
	`Runs continue in the background, and PanCode names the batch at your next tool call once it finishes: keep working, do not poll. monitor(action="collect", target="${batchId}") returns the results and waits if you have nothing else to do; monitor(action="guide" or "cancel", target=<id>) redirects a run.`;

// Runs with unconfined write roots lose bash/verify; tell the caller up front (CLI-H2).
const CHECKS_WITHHELD_DETACHED =
	"Runs whose [withheld] list names bash or verify have write roots with neither an OS sandbox nor a task worktree binding commands to them, so they cannot run checks: they report edits, and you run the checks after collect. worktree: true, or no write roots, keeps bash and verify.";

/** Ctrl+B explains a refusal, but only a convertible wait gets an Esc stop handle. */
export function registerBackgroundControl(
	deps: DispatchToolDeps,
	toolCallId: string | undefined,
	plan: { label: string; refusal: string | null; fire: () => void; stop?: () => void },
): () => void {
	const registry = deps.backgroundWork;
	if (registry === undefined || toolCallId === undefined || toolCallId.length === 0) return () => {};
	const release = registry.register({
		toolCallId,
		level: "dispatch",
		label: plan.label,
		...(plan.refusal === null && plan.stop ? { stop: plan.stop } : {}),
		convert: () => {
			if (plan.refusal !== null) {
				return { ok: false, message: `${plan.label} cannot be backgrounded: ${plan.refusal}` };
			}
			release();
			plan.fire();
			return { ok: true, message: `${plan.label} is moving to the background as a detached batch` };
		},
	});
	return release;
}

export class DispatchBackgroundedError extends Error {
	constructor(
		readonly batchId: string,
		readonly live: ReadonlyArray<DetachedBatchRun>,
		readonly settled: ReadonlyArray<CompletedRun>,
		readonly collective: LedgerBoardRef | null,
		readonly yielded: ReadonlyArray<WorkerGrantView> = [],
		readonly operatorMailPending: boolean = false,
		readonly pending: readonly string[] = [],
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

/** Converted and initially detached plans use the same durable batch for collection and wake. */
export async function backgroundedDispatchResult(
	deps: RegisteredDispatchToolDeps,
	converted: DispatchBackgroundedError,
	mode: string,
	sessionId: string | null,
): Promise<ToolResult> {
	const { batchId, live, collective, yielded, operatorMailPending, settled } = converted;
	const liveIds = live.map((run) => run.assignmentId);
	if (!deps.dispatch.detached) {
		const msg = `dispatch: the operator moved this call to the background, but detached batch records are unavailable in this context; ${liveIds.join(", ")} keep running and can only be reached with monitor(action="wait", target=<id>)`;
		return { kind: "error", message: msg, details: { mode: "detached", assignmentIds: liveIds } };
	}
	const failed = await registerBatchRecord(deps, batchId, live, sessionId, collective);
	if (failed) return failed;
	const tail = `batch=${batchId} holds ${live.length} still-running assignment(s)`;
	const head = yielded.length
		? `dispatch (${mode}) yielded to you: a worker is waiting for your permission decision. ${tail}`
		: operatorMailPending
			? `dispatch (${mode}) yielded early because an operator message is pending; background runs continue independently. ${tail}`
			: `dispatch (${mode}): the wait ended; workers keep running in the background. ${tail}`;
	const lines = [
		head,
		...live.map((run) => `- ${run.assignmentId} agent=${run.agentId}`),
		...converted.pending.map((id) => `- ${id} (waiting)`),
		...(yielded.length ? ["", ...yielded.flatMap(grantRequestLines)] : []),
		...(settled.length
			? [
					`${settled.length} earlier ${mode} step(s) had already finished: ${settled.map((r) => r.receipt.runId).join(", ")}. Read them with monitor(action="record", target=<id>).`,
				]
			: []),
		"",
		yielded.length || operatorMailPending
			? detachedNextStep(batchId)
			: "Results will arrive automatically. Do not start the same work again, poll or wait on it.",
	];
	return {
		kind: "ok",
		output: lines.join("\n"),
		details: {
			mode: "detached",
			conversion: yielded.length ? "permission-yield" : operatorMailPending ? "operator-mail" : "operator-backgrounded",
			...(yielded.length ? { pendingPermissions: yielded.map((v) => ({ ...v })) } : {}),
			...(operatorMailPending ? { operatorMailPending: true } : {}),
			batchId,
			assignmentIds: liveIds,
			runs: live,
			settledRunIds: settled.map((r) => r.receipt.runId),
			undispatchedAgentIds: [],
		},
	};
}

type ResumeOptions = {
	bus: NonNullable<DispatchToolDeps["bus"]>;
	signal?: AbortSignal;
	onNotice?: (line: string) => void;
	onStarted?: () => void;
	turns?: readonly string[];
	constraints?: TurnConstraints | undefined;
};

export async function resumeDispatchPlan(dispatch: DispatchContract, item: ResumableDispatchPlan, opts: ResumeOptions) {
	const saved = item.record.dispatch;
	const { collective, deadlineAt } = saved;
	const timeoutMs = deadlineAt === undefined ? undefined : deadlineAt - Date.now();
	const envelope = saved.envelope && { ...saved.envelope };
	if (collective) {
		const view = readCollective(collective.ledger, collective.collective);
		if (!view || view.policy.root !== item.record.id || view.tasks.some((t) => t.rev > 1 || t.state === "cancelled"))
			throw new Error("The recorded collective is unavailable or its graph changed.");
		if (envelope?.runs !== undefined) envelope.runs -= collectiveRunsUsed(view.attempts);
		if (envelope?.tokens !== undefined)
			for (const attempt of view.attempts) {
				if (!attempt.run) continue;
				const usage = dispatch.getRun(attempt.run)?.spendSums.usage;
				if (!usage) throw new Error(`Missing usage for ${attempt.run}.`);
				envelope.tokens -= factKnownValue(usage.input) + factKnownValue(usage.output);
			}
	}
	if ((timeoutMs ?? 1) <= 0 || (envelope?.runs ?? 1) <= 0 || (envelope?.tokens ?? 1) <= 0)
		throw new Error("The original dispatch budget is exhausted.");
	const requests = item.plan.steps.map((step) => {
		const req = saved.requests[step.id];
		if (!req || step.kind !== "agent" || req.agentId !== step.agentId || req.task !== step.task)
			throw new Error(`Missing or inconsistent request for ${step.id}.`);
		return req;
	});
	const turnConstraints = narrowTurnConstraints(saved.turnConstraints, opts.constraints);
	if (!turnAllowsTool(turnConstraints, ToolNames.Dispatch)) throw new Error("Dispatch is not permitted in this turn.");
	const ceiling = requests[0]?.plan?.costCeilingUsd;
	const current = dispatch.costCeilingUsd?.();
	if (ceiling && (!current || current > ceiling))
		throw new Error("Restore the original session cost ceiling to resume.");
	const deps = { dispatch, runEvents: createDispatchRunEventRegistry(), getAgentSpecs: () => [], bus: opts.bus };
	const input: DispatchPlanLaunchInput = {
		...saved,
		deps,
		requests,
		timeoutMs,
		envelope,
		turnConstraints,
		resume: item,
		signal: opts.signal,
	};
	if (saved.mode === "council") {
		if (!saved.council) throw new Error("Missing council roster for the interrupted plan.");
		input.hooks = (await import("./dispatch-council.js")).councilResumeHooks(deps, saved.council, item.replayed);
	}
	let result: ToolResult;
	if (saved.mode === "compete") {
		const meta = saved.compete;
		const first = saved.requests["candidate-1"];
		if (!meta || !first || !saved.baseCommit || first.candidateWorktree?.root !== meta.root)
			throw new Error("Missing or inconsistent compete plan.");
		const { runCompete } = await import("./dispatch-compete.js");
		result = await runCompete({
			...input,
			deps,
			base: { ...first, cwd: meta.root },
			compete: { candidates: meta.candidates, team: meta.team, ...(saved.select ? { select: saved.select } : {}) },
			autonomy: meta.autonomy,
			detach: true,
			resume: item,
			onStarted: opts.onStarted,
		});
	} else result = await runDetached(input, opts.onStarted);
	if (result.kind === "error") throw new Error(result.message);
	return result.output;
}

export async function resumeInterruptedPlans(
	dispatch: DispatchContract,
	sid: string | null,
	cwd: string,
	options: ResumeOptions,
) {
	await dispatch.awaitStartupRecovery?.();
	const resumed: string[] = [];
	for (const item of await findResumablePlans(sid, cwd)) {
		if (options.signal?.aborted) break;
		if (options.turns && !options.turns.includes(item.record.dispatch.turnId ?? "")) continue;
		options.onNotice?.(`Resuming ${item.summary}`);
		resumed.push(await resumeDispatchPlan(dispatch, item, options));
	}
	return resumed.length
		? `\n\n[PanCode] The interrupted dispatch already ran. Recovery finished batch(es) ${resumed.join(", ")}. The missing tool reply does not mean the work is missing. Use the collected results; do not dispatch these tasks again.`
		: "";
}
