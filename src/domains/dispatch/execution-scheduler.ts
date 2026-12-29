// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import type { BodyOf } from "../../lib/worker-wire/agentives.js";
import {
	closeCollective,
	heldLedger,
	type LedgerSeatRef,
	openCollective,
	pendingGraphProposals,
	skipTasks,
} from "../agentives/index.js";
import { endAttemptSeat, failAttemptSeat, joinAttemptSeat, seatAttempt } from "./attempt-ledger.js";
import { newCodeRunId } from "./code-step.js";
import type { AbortReason, DispatchRequest } from "./contract.js";
import type { DelegationPlan } from "./delegation-plan.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import type { ExecutionHandoff } from "./execution-handoff.js";
import {
	type ExecutionPlan,
	type ExecutionPlanAgentStep,
	type ExecutionPlanCodeStep,
	type ExecutionPlanLoop,
	type ExecutionPlanStep,
	endpointWaveLimit,
	executionPlanAncestors,
} from "./execution-plan.js";
import type { LiveCollectiveHandle, LiveCollectiveRegistry, WaitingStep } from "./live-collectives.js";
import { closeBoundary, dependencyBlocks, handoffsFor, openBoundary } from "./scheduler/edges.js";
import {
	createLiveCollectiveController,
	type LiveCollectiveController,
	type MutablePlanLedger,
} from "./scheduler/live-edits.js";
import {
	isPlanFailure,
	isUnneeded,
	loopOf,
	loopOutcomes,
	loopResolved,
	replayPrefix,
	settleCheck,
} from "./scheduler/loops.js";
import { isWorkspaceMutator, recordCompletion, type SchedulerRun } from "./scheduler/run.js";

export interface ExecutionStepResult extends ExecutionHandoff {
	/** Coordinator-owned immutable recovery reference captured before loop repair. */
	workspaceCheckpoint?: string;
	succeeded: boolean;
	integrityValid: boolean;
	/** Decision refs the step's sealed receipt was made under; absent for code steps and decision-free runs. */
	decisionRefs?: ReadonlyArray<string>;
	/**
	 * The step changed the workspace outside its declared boundary. Sealed by
	 * the orchestrator after the fact, never by the step: a run that reports on
	 * its own writes is not a witness.
	 */
	boundaryViolated?: boolean;
	/** A failed check that no repair edit can change, such as a changed test whose runner needs provisioning. */
	unrepairable?: true;
	failureReason?: string;
	/** A code step's command record: the run journal holding its `code_step.settled` and that record's report digest. */
	commandRecord?: { journal: string; digest: string };
	gatePathHash?: string;
	delegationPlanHash?: string;
	/** Coordinator-validated tasks that the scheduler may splice after this step settles. */
	delegationPlan?: DelegationPlan;
	/** A failed pipeline stage's changed, committed (or in-checkout) work that a reviewer can still inspect. */
	partialWork?: string;
	chainBase?: Pick<DispatchRequest, "taskWorktreeBase" | "taskWorktreeLandBase">;
}

/**
 * The verdict on one scheduling window's write boundary, projected for the
 * scheduler. The full record, with the offending paths and everything rolled
 * back, is written durably by whoever performs the check.
 */
export interface ExecutionWriteBoundaryOutcome {
	/** `wave-<n>` or `revalidate-<stepId>-<n>`; matches the durable record. */
	window: string;
	violated: boolean;
	/** Steps that fail because of it. More than one means concurrent authorship. */
	failedStepIds: ReadonlyArray<string>;
	/** Operator-facing message naming the paths and the declaration. */
	detail: string | null;
}

/**
 * How a loop ended.
 *
 * `loop_bound_exhausted` is the declared bound spent without a passing
 * verification: every attempt ran and the answer was still no. It is a typed
 * outcome rather than a generic step failure because the operator's question
 * ("did it converge?") is different from "did something break", and because
 * the bound is the number they get to change.
 */
export type ExecutionLoopReason =
	| "resolved"
	| "loop_bound_exhausted"
	| "loop_step_failed"
	| "loop_not_reached"
	| "loop_canceled";

export interface ExecutionLoopOutcome {
	loopId: string;
	resolved: boolean;
	/** Verifications that actually ran, including staleness revalidations. */
	attempts: number;
	repairs: number;
	reason: ExecutionLoopReason;
}

/** One coordinator continuation decision for a loop whose check is an agent. */
export interface ExecutionLoopDecision {
	/** Whether the verification passed and the loop is done. */
	resolved: boolean;
	/** Structured findings threaded to the repair attempt, or null. */
	findings: string | null;
	/** Operator-facing reason the gate produced no usable verdict. */
	needsDecision?: string | null;
}

export interface ExecutionLoopDecisionInput {
	loop: ExecutionPlanLoop;
	step: ExecutionPlanStep;
	/** 1-based verification ordinal. */
	attempt: number;
	/** True when the declared bound leaves no further repair. */
	terminalAttempt: boolean;
	result: ExecutionStepResult;
	/** Results the loop has produced so far, by step id. */
	priorResults: ReadonlyMap<string, ExecutionStepResult>;
}

/** Where a step's request sits on the plan's collective: a peer seat with a board, or a host-recorded seat. */
export interface PlanSeat {
	ledger?: LedgerSeatRef;
	seat?: LedgerSeatRef;
}

export interface ExecutionSchedulerAdapter {
	/** Successful prefix results that retain their original receipt references. */
	replayed?: ReadonlyMap<string, ExecutionStepResult>;
	/** The ledger the plan's collective sits on (spec D1): its session's, or the fleet root's when it has none. */
	ledgerId?: string;
	/** Human-readable origin written to `collective.open`; defaults to `plan <hash>`. */
	ledgerOrigin?: string;
	/** Optional collective envelope limits recorded on `collective.open`. */
	ledgerEnvelope?: Pick<BodyOf<"collective.open">["limits"], "deadlineAt" | "tokens" | "runs">;
	/** Sandbox isolation recorded on `collective.open`. */
	ledgerIsolation?: "enforced" | "unenforced";
	/** Force a `peers` collective (with board) even for a single-step parallel batch carrying envelope/select. */
	forcePeerBoard?: boolean;
	ledgerSettle?: BodyOf<"collective.open">["settle"];
	shouldRunJudge?(signal: AbortSignal): Promise<boolean>;
	/** The fleet root the plan runs, and the root it resumes, which its collective names so either id finds it. */
	fleetRoot?: { id: string; resumedFrom: string | null };
	/** Prior collective or root this resumed plan continues when not owned by a fleet root. */
	resumedFrom?: string;
	reserve(plan: ExecutionPlan, steps: ReadonlyArray<ExecutionPlanAgentStep>): { ownerId: string };
	/** The initial whole-plan reservation is held; later splices do not announce a new run. */
	onReserved?(): void;
	run(
		step: ExecutionPlanAgentStep,
		handoffs: ReadonlyArray<ExecutionHandoff>,
		reservation: { ownerId: string; memberId: string },
		/**
		 * The step's seat on the plan's collective, empty when it has none. The
		 * adapter spreads it onto the request it builds; the scheduler owns the
		 * collective's lifetime.
		 */
		place: PlanSeat,
		/** Aborted when the plan stops, including while nested work is launching. */
		signal?: AbortSignal,
		upstream?: ExecutionStepResult,
	): Promise<{
		assignmentId: string;
		/** Registration and start callbacks run only after the scheduler owns the assignment. */
		result(): Promise<ExecutionStepResult>;
		drainAfterFailure?(): Promise<void>;
		finish?(): void;
	}>;
	/**
	 * Execute a deterministic step. It takes no reservation because it holds no
	 * worker capacity lease. Required only for plans that contain code steps.
	 * `priorResults` is what a commit node reads its message from: the message
	 * belongs to the agent that produced the work, not to the committer.
	 */
	runCode?(
		step: ExecutionPlanCodeStep,
		handoffs: ReadonlyArray<ExecutionHandoff>,
		signal: AbortSignal,
		priorResults: ReadonlyMap<string, ExecutionStepResult>,
		/** The step's run id, minted before it runs so its seat names the run while it is in flight. */
		runId: string,
	): Promise<ExecutionStepResult>;
	/**
	 * Decide whether an agent verification resolved its loop. Required only for
	 * plans with an agent-checked loop: a worker that merely ran successfully
	 * has not said whether the work passes, and the scheduler refuses to guess.
	 */
	decideLoop?(input: ExecutionLoopDecisionInput): Promise<ExecutionLoopDecision>;
	/** The writing steps about to start side by side, before any of them does. */
	beforeWriters?(stepIds: ReadonlyArray<string>): void;
	/** An edit can introduce a writer after a peer already received a non-revocable permit. */
	canLaunch?(step: ExecutionPlanStep, active: ReadonlyMap<string, ExecutionPlanStep>): boolean;
	beforeLaunch?(steps: ReadonlyArray<ExecutionPlanStep>): void;
	/** Shared checkout checks settle together; a new writer cannot enter that checkout mid-check. */
	sharedVerification?: boolean;
	/**
	 * Record the workspace as it stands before a window's steps run. Required
	 * only for plans whose steps declare a boundary; a plan that declares one
	 * and a scheduler that cannot check it is refused rather than run
	 * unenforced.
	 */
	beginWriteBoundary?(window: string, stepIds: ReadonlyArray<string>): void;
	/**
	 * Compare the workspace against that snapshot, roll back what the window was
	 * not allowed to change, and return the verdict. Runs before any result
	 * crosses an edge: a step that wrote outside its boundary must not hand its
	 * output to a dependent as though it had passed.
	 */
	verifyWriteBoundary?(window: string, stepIds: ReadonlyArray<string>): Promise<ExecutionWriteBoundaryOutcome>;
	cancel(assignmentId: string, reason?: AbortReason): void;
	/** Wait for owned continuations, including retry admission, before release. */
	drainMember?(assignmentId: string): Promise<void>;
	release(ownerId: string): void;
	releaseUnconsumed(ownerId: string): void;
	/** Persist a settled result after boundary enforcement and before a dependent starts. */
	onStepSettled?(step: ExecutionPlanStep, result: ExecutionStepResult): void | Promise<void>;
	/** Recompile the live plan after a successful dynamic plan step settles. */
	spliceAfter?(
		plan: ExecutionPlan,
		step: ExecutionPlanAgentStep,
		result: ExecutionStepResult,
	): ExecutionPlan | null | Promise<ExecutionPlan | null>;
	/** In-process registry where this running collective publishes its R3 live edit handle. */
	collectives?: LiveCollectiveRegistry;
	/** Owning session id for R3 live edit authorization. */
	ownerSessionId?: string | null;
	/** Optional initial ledger `writes` roots for steps without scheduler-enforced boundary verification. */
	initialStepWrites?(step: ExecutionPlanStep): ReadonlyArray<string> | undefined;
	/** Called once the collective and its live edit handle are open, before the first step launches. */
	onCollectiveOpened?(handle: LiveCollectiveHandle): void;
	/** Called before the first step launches when opening the plan ledger failed and the plan cannot be resumed. */
	onLedgerUnavailable?(reason: string): void;
	/** Runs right before `closeCollective` so adapters can record final submissions and compute envelope spend. */
	beforeCollectiveClose?(ref: { ledger: string; collective: string }): Promise<BodyOf<"collective.close">["envelope"]>;
	/** Register a dynamically added step's dispatch request before preflight/reserve. */
	onEditAddStep?(step: ExecutionPlanAgentStep, request?: DispatchRequest): void;
	/** Roll back a dynamically added step if preflight/reserve/ledger commit fails. */
	onEditRollbackStep?(stepId: string): void;
	/** Update an existing step's dispatch request when an R3 edit revises it. */
	onEditReviseStep?(
		step: ExecutionPlanAgentStep,
		change: {
			task?: string;
			dependencies?: ReadonlyArray<string>;
			writes?: ReadonlyArray<string>;
			checks?: ReadonlyArray<string>;
		},
	): void;
	/** Wait for main or operator to settle pending `graph.propose` decisions before closing. */
	awaitPendingDecisions?(handle: LiveCollectiveHandle): Promise<void>;
}
export interface ExecutionPlanResult {
	planHash: string;
	results: ReadonlyMap<string, ExecutionStepResult>;
	skipped: ReadonlyArray<string>;
	/** Nodes a resolved loop made unnecessary; declared, never run, not failures. */
	unneeded: ReadonlyArray<string>;
	loops: ReadonlyArray<ExecutionLoopOutcome>;
	/** Each loop check's verdict: a check that ran cleanly can still reject the change. */
	checkPassed: ReadonlyMap<string, boolean>;
	/** Verifications re-run because a later workspace step invalidated their green. */
	revalidated: ReadonlyArray<string>;
	needsDecision: ReadonlyArray<string>;
	/** Every enforced window, in scheduling order, violated or not. */
	writeBoundaries: ReadonlyArray<ExecutionWriteBoundaryOutcome>;
	ledgerUnavailable?: string;
	haltedAt?: string;
}

function acceptsPartial(step: ExecutionPlanStep): boolean {
	return (
		step.kind === "agent" &&
		(step.executionRole === "checker" || step.executionRole === "reviewer" || step.acceptsPartial === true)
	);
}

function stepBlocksDependent(run: SchedulerRun, depId: string, step: ExecutionPlanStep): boolean {
	const result = run.results.get(depId);
	if (
		run.plan.edgePolicy === "pipeline" &&
		result?.partialWork !== undefined &&
		result.integrityValid &&
		!result.boundaryViolated &&
		acceptsPartial(step)
	)
		return false;
	return dependencyBlocks(run, depId, step);
}

/** A token writer either declares a non-empty agent boundary or may mutate workspace state. */
function isExecutionPlanWriter(step: ExecutionPlanStep): boolean {
	return (step.writes?.length ?? 0) > 0 || isWorkspaceMutator(step);
}

/** The compiled waves are a record, not a queue. Only a shared checkout snapshot needs a closed window. */
function availableSteps(
	run: SchedulerRun,
	ready: ExecutionPlanStep[],
	active: ReadonlyMap<string, ExecutionPlanStep>,
): ExecutionPlanStep[] {
	const selected: ExecutionPlanStep[] = [];
	const occupied = [...active.values()];
	const activeWriter = occupied.some(isExecutionPlanWriter);
	const boundedActive = occupied.some((step) => step.writes !== undefined);
	if (active.size && (run.adapter.sharedVerification || (boundedActive && activeWriter))) return [];
	const measuresTree = (step: ExecutionPlanStep) =>
		step.kind === "code" && (step.verification || step.commitFrom !== undefined);
	const hasVerification = run.plan.steps.some((step) => step.kind === "code" && step.verification);
	for (const step of ready) {
		if (active.size && run.adapter.canLaunch?.(step, active) === false) continue;
		const bounded = step.writes !== undefined;
		if (active.size && (bounded !== boundedActive || (bounded && isExecutionPlanWriter(step)))) continue;
		if (selected.length && bounded !== (selected[0]?.writes !== undefined)) continue;
		// A fleet task worktree keeps a single recovery snapshot until all its writers settle.
		if (activeWriter && run.plan.isolation === "worktree" && isExecutionPlanWriter(step)) continue;
		if (isExecutionPlanWriter(step)) {
			if ((bounded || run.plan.writers === 1) && occupied.some(isExecutionPlanWriter)) continue;
			if (occupied.some(measuresTree)) continue;
		}
		if (measuresTree(step) && occupied.some(isExecutionPlanWriter)) continue;
		if (
			hasVerification &&
			activeWriter &&
			[...executionPlanAncestors(run.plan, step.id)].some((id) => {
				const source = run.stepsById.get(id);
				return source?.kind === "code" && source.verification;
			})
		)
			continue;
		if (step.kind === "agent") {
			const agents = occupied.filter((other) => other.kind === "agent");
			if (agents.length >= run.plan.maxWorkers) continue;
			if (step.endpoint) {
				const peers = agents.filter((other) => other.endpoint?.key === step.endpoint?.key);
				const cap = Math.min(endpointWaveLimit(step.endpoint), ...peers.map((peer) => endpointWaveLimit(peer.endpoint)));
				if (peers.length >= cap) continue;
			}
		}
		selected.push(step);
		occupied.push(step);
	}
	return selected;
}

/** Whether two agent steps can be in flight together: workers allow it and neither depends on the other. */
export function hasConcurrentAgentSteps(
	plan: ExecutionPlan,
	agentSteps: ReadonlyArray<ExecutionPlanAgentStep> = plan.steps.filter((step) => step.kind === "agent"),
): boolean {
	if (plan.maxWorkers < 2) return false;
	const ancestors = new Map(agentSteps.map((step) => [step.id, executionPlanAncestors(plan, step.id)]));
	return agentSteps.some((a, index) =>
		agentSteps
			.slice(index + 1)
			.some((b) => !(ancestors.get(a.id)?.has(b.id) ?? false) && !(ancestors.get(b.id)?.has(a.id) ?? false)),
	);
}

/**
 * The agent steps this run admits, after refusing a plan the adapter cannot carry out: code steps, agent-checked
 * loops and write boundaries each need their adapter hook, and every agent step needs its approved authority.
 */
function schedulableAgentSteps(
	plan: ExecutionPlan,
	adapter: ExecutionSchedulerAdapter,
	replayed: ReadonlyMap<string, ExecutionStepResult>,
): ExecutionPlanAgentStep[] {
	const agentSteps: ExecutionPlanAgentStep[] = [];
	for (const step of plan.steps) {
		if (step.kind === "code") {
			if (adapter.runCode === undefined) {
				throw new Error(`execution plan: step '${step.id}' is a code step and this scheduler cannot run one`);
			}
			continue;
		}
		if (step.approvedAuthority === null || step.approvedAuthority !== step.requestedAuthority) {
			throw new Error(`execution plan: step '${step.id}' lacks its requested authority grant`);
		}
		if (!replayed.has(step.id)) agentSteps.push(step);
	}
	for (const loop of plan.loops) {
		if (loop.checkKind === "agent" && adapter.decideLoop === undefined) {
			throw new Error(`execution plan: loop '${loop.id}' is agent-checked and this scheduler cannot decide one`);
		}
	}
	// A declared boundary that nothing checks is worse than no boundary: the
	// contract reads as confinement and the run has none. Fail closed.
	const enforcesBoundaries = plan.steps.some((step) => step.writes !== undefined);
	if (enforcesBoundaries && (adapter.beginWriteBoundary === undefined || adapter.verifyWriteBoundary === undefined)) {
		throw new Error("execution plan: steps declare write boundaries and this scheduler cannot verify them");
	}
	return agentSteps;
}

/**
 * Open the collective a plan's steps sit on, code steps included. Agent steps that can run at the same time share a
 * board as peers. A build and its loop repairs are ordered, so on build-test a board only made every worker spend a
 * round posting a claim nobody would read; such a plan is serialized and its seats are host-recorded. A ledger that
 * cannot be opened leaves the steps unseated and reports before launch that the plan cannot be resumed.
 */
async function openPlanLedger(
	plan: ExecutionPlan,
	agentSteps: ReadonlyArray<ExecutionPlanAgentStep>,
	replayed: ReadonlyMap<string, ExecutionStepResult>,
	adapter: ExecutionSchedulerAdapter,
): Promise<PlanLedger | string | undefined> {
	const { ledgerId, ledgerOrigin, ledgerEnvelope, ledgerIsolation, forcePeerBoard, fleetRoot, initialStepWrites } =
		adapter;
	const resumedFrom = adapter.resumedFrom ?? fleetRoot?.resumedFrom ?? null;
	// A winner can name a replayed slot, so its task must exist on the resumed board.
	const compete = plan.topology === "compete";
	const steps = compete
		? plan.steps
		: plan.steps.filter((step) => (step.kind === "agent" ? agentSteps.includes(step) : !replayed.has(step.id)));
	if (steps.length === 0) return undefined;
	const council = plan.topology === "council";
	const board = !council && !compete && (forcePeerBoard === true || hasConcurrentAgentSteps(plan, agentSteps));
	const index = new Map(steps.map((step, at) => [step.id, at]));
	const input = {
		ledger: ledgerId ?? `ledger-plan-${plan.hash.slice(0, 12)}-${Date.now().toString(36)}`,
		origin: ledgerOrigin ?? `plan ${plan.hash.slice(0, 12)}`,
		plan: plan.hash,
		...(council ? { writers: 0 } : plan.writers === undefined ? {} : { writers: plan.writers }),
		...(ledgerEnvelope === undefined ? {} : { envelope: ledgerEnvelope }),
		...(ledgerIsolation === undefined ? {} : { isolation: ledgerIsolation }),
		...(fleetRoot === undefined ? {} : { root: fleetRoot.id }),
		...(resumedFrom === null
			? {}
			: {
					resumes: {
						root: resumedFrom,
						replayed: [...replayed].flatMap(([step, result]) =>
							result.terminalRunId.length > 0 ? [{ step, run: result.terminalRunId }] : [],
						),
					},
				}),
		tasks: steps.map((step) => {
			const resolvedWrites =
				step.writes !== undefined
					? [...step.writes]
					: step.kind === "agent"
						? (initialStepWrites?.(step) ?? (step.scope === "workspace" ? ["."] : undefined))
						: undefined;
			return {
				title: `${step.id}: ${step.kind === "code" ? step.commandId : step.agentId}`,
				brief: step.kind === "code" ? [step.commandId, ...(step.args ?? [])].join(" ") : step.task,
				...(resolvedWrites === undefined ? {} : { writes: [...resolvedWrites] }),
				// The judge waits on the DAG, not on cross-slot ledger edges.
				dependsOn: compete
					? []
					: step.dependencies.flatMap((id) => {
							const at = index.get(id);
							return at === undefined ? [] : [at];
						}),
			};
		}),
	};
	try {
		const opened = await openCollective({
			...input,
			policy: {
				form: compete ? "competitors" : board || council ? "peers" : "serialized",
				audience: compete ? "slot" : council ? "round" : "all",
				carry: compete || board || plan.edgePolicy === "sequential" ? "none" : "output",
				failure: plan.edgePolicy === "pipeline" || plan.topology === "review" ? "halt-on-quality" : plan.onFailure,
				settle: adapter.ledgerSettle ?? { kind: "all" },
				workers: Math.max(1, plan.maxWorkers),
			},
		});
		const taskByStep = new Map(steps.map((step, at) => [step.id, opened.tasks[at] as string]));
		const stepByTask = new Map(steps.map((step, at) => [opened.tasks[at] as string, step.id]));
		return { ledger: opened.ledger, collective: opened.collective, board, taskByStep, stepByTask };
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		const reason = `plan ${plan.hash.slice(0, 12)} cannot be resumed: agent ledger failed to open (${detail})`;
		reportDispatchDiagnostic(`open the plan ${plan.hash.slice(0, 12)} collective (plan cannot be resumed)`, error);
		return reason;
	}
}

type PlanLedger = MutablePlanLedger;

/** The step's task on the collective; a step added after the collective opened has none. */
function planTask(ledger: PlanLedger | undefined, stepId: string): LedgerSeatRef | undefined {
	const task = ledger?.taskByStep.get(stepId);
	return ledger === undefined || task === undefined
		? undefined
		: { id: ledger.ledger, collective: ledger.collective, task };
}

function planSeat(ledger: PlanLedger | undefined, stepId: string): PlanSeat {
	const ref = planTask(ledger, stepId);
	if (ref === undefined) return {};
	return ledger?.board === true ? { ledger: ref } : { seat: ref };
}

async function runCodeStepWithSeat(
	run: SchedulerRun,
	ledger: PlanLedger | undefined,
	step: ExecutionPlanCodeStep,
	handoffs: ReadonlyArray<ExecutionHandoff>,
	codeAbort: AbortController,
): Promise<ExecutionStepResult> {
	const runCode = run.adapter.runCode;
	if (runCode === undefined) throw new Error(`execution plan: no runner for code step '${step.id}'`);
	const ref = planTask(ledger, step.id);
	const seat = ref === undefined ? null : await seatAttempt(ref, false);
	const runId = newCodeRunId();
	// A code step has no worker: its seat joins as the command it runs, so recovery after its owner dies can name the run.
	if (seat !== null)
		joinAttemptSeat(seat, {
			agent: `code ${step.commandId}`,
			role: "code",
			run: runId,
			host: "local",
			route: { connection: "code", model: step.commandId },
			capabilities: {
				hostFacts: false,
				readBoard: false,
				propose: false,
				peerData: false,
				directive: false,
				abort: false,
			},
		});
	let result: ExecutionStepResult;
	try {
		result = await runCode(step, handoffs, codeAbort.signal, run.results, runId);
	} catch (error) {
		failAttemptSeat(seat, error, codeAbort.signal.aborted);
		throw error;
	}
	const canceled = codeAbort.signal.aborted;
	if (canceled) {
		run.canceledSteps.add(step.id);
		result = {
			...result,
			succeeded: false,
			failureReason: result.failureReason ?? "execution plan cancelled this step",
		};
	}
	if (seat !== null) {
		if (result.terminalRunId.length > 0) seat.run = result.terminalRunId;
		const succeeded = result.succeeded && result.integrityValid;
		endAttemptSeat(
			seat,
			{
				outcome: canceled ? "canceled" : succeeded ? "succeeded" : "failed",
				outcomeDetail: result.failureReason ?? `code step ${step.id} passed`,
				...(result.commandRecord === undefined ? {} : { command: result.commandRecord }),
			},
			false,
		);
	}
	return result;
}

/**
 * Scheduler-enforced staleness. A green verification measured the workspace
 * as it stood; a workspace step that finishes afterwards makes that green a
 * statement about a tree nobody has now. Before any dependent may treat the
 * verification as satisfied, the verification runs again.
 */
async function revalidateVerifications(
	run: SchedulerRun,
	ledger: PlanLedger | undefined,
	ready: ReadonlyArray<ExecutionPlanStep>,
	codeAbort: AbortController,
	revalidations: Map<string, number>,
	revalidated: string[],
	onStop: () => void,
): Promise<boolean> {
	const candidates = new Set<string>();
	for (const { id } of ready) {
		for (const ancestor of executionPlanAncestors(run.plan, id)) {
			const source = run.stepsById.get(ancestor);
			if (source?.kind !== "code" || source.verification !== true) continue;
			const result = run.results.get(ancestor);
			if (result === undefined || !result.succeeded || !result.integrityValid) continue;
			if ((run.completedAt.get(ancestor) ?? 0) >= run.lastMutationSeq) continue;
			candidates.add(ancestor);
		}
	}
	for (const id of [...candidates].sort()) {
		if (codeAbort.signal.aborted) return true;
		const step = run.stepsById.get(id);
		if (step?.kind !== "code") continue;
		const spent = revalidations.get(id) ?? 0;
		revalidations.set(id, spent + 1);
		revalidated.push(id);
		const window = `revalidate-${id}-${spent + 1}`;
		const enforced = openBoundary(run, window, [step]);
		const ran = await runCodeStepWithSeat(run, ledger, step, handoffsFor(run, step), codeAbort);
		const [checked] = await closeBoundary(run, window, enforced, [{ step, result: ran }]);
		const result = checked?.result ?? ran;
		recordCompletion(run, step, result);
		// A revalidation is a settle of its step like any other, so the record
		// and every surface reading it hold the verdict the dependents will see.
		await run.adapter.onStepSettled?.(step, result);
		const loop = loopOf(run, step);
		if (step.loop?.role === "check") {
			run.checkPassed.set(step.id, result.succeeded && result.integrityValid);
			if (loop !== null) run.attemptsRun.set(loop.id, (run.attemptsRun.get(loop.id) ?? 0) + 1);
		}
		// A revalidation that comes back red is terminal: the loop that
		// produced the original green has no attempts left to spend on it.
		if ((!result.succeeded || !result.integrityValid) && run.plan.onFailure === "stop") onStop();
	}
	return candidates.size > 0;
}

async function cleanupExecutionRun(options: {
	adapter: ExecutionSchedulerAdapter;
	memberIds: Set<string>;
	reservationOwners: Set<string>;
	stopped: boolean;
	signal: AbortSignal | undefined;
	ledger: PlanLedger | undefined;
	liveController: LiveCollectiveController | undefined;
	cleanupErrors: unknown[];
}): Promise<void> {
	const { adapter, memberIds, reservationOwners, stopped, signal, ledger, liveController, cleanupErrors } = options;
	for (const id of memberIds) {
		try {
			await adapter.drainMember?.(id);
			adapter.collectives?.unbindRun(id);
		} catch (error) {
			cleanupErrors.push(error);
		}
	}

	// Every started launch and terminal is settled before capacity or the
	// shared ledger is released, including late handles after cancellation.
	for (const ownerId of reservationOwners) {
		if (stopped || signal?.aborted) {
			try {
				adapter.releaseUnconsumed(ownerId);
			} catch (error) {
				cleanupErrors.push(error);
			}
		}
		try {
			adapter.release(ownerId);
		} catch (error) {
			cleanupErrors.push(error);
		}
	}
	if (ledger !== undefined) {
		if (liveController !== undefined) {
			await liveController.markClosing();
			adapter.collectives?.unregister(ledger.collective, ledger.ledger);
		}
		let closeEnvelope: BodyOf<"collective.close">["envelope"];
		try {
			closeEnvelope = await adapter.beforeCollectiveClose?.({ ledger: ledger.ledger, collective: ledger.collective });
		} catch (error) {
			cleanupErrors.push(error);
		}
		try {
			await closeCollective(ledger.ledger, ledger.collective, signal?.aborted === true, undefined, closeEnvelope);
		} catch (error) {
			cleanupErrors.push(error);
		}
	}
}

const LIVE_EDIT_CANCEL: AbortReason = {
	cause: "steer",
	detail: "canceled through live graph edit by the dispatching session",
};

function createSchedulerRun(initialPlan: ExecutionPlan, adapter: ExecutionSchedulerAdapter): SchedulerRun {
	return {
		plan: initialPlan,
		adapter,
		replayed: adapter.replayed ?? new Map<string, ExecutionStepResult>(),
		stepsById: new Map(initialPlan.steps.map((step) => [step.id, step])),
		loopsById: new Map(initialPlan.loops.map((loop) => [loop.id, loop])),
		results: new Map(),
		skipped: new Set(),
		unneeded: new Set(),
		needsDecision: [],
		canceledSteps: new Set(),
		checkPassed: new Map(),
		loopFindings: new Map(),
		attemptsRun: new Map(),
		repairsRun: new Map(),
		writeBoundaries: [],
		sequence: 0,
		completedAt: new Map(),
		lastMutationSeq: 0,
	};
}

export async function executePlan(
	initialPlan: ExecutionPlan,
	adapter: ExecutionSchedulerAdapter,
	signal?: AbortSignal,
): Promise<ExecutionPlanResult> {
	const run = createSchedulerRun(initialPlan, adapter);
	const { replayed, stepsById, results, skipped, unneeded, needsDecision, canceledSteps } = run;
	const { attemptsRun, repairsRun, writeBoundaries } = run;
	const agentSteps = schedulableAgentSteps(run.plan, adapter, replayed);
	// Resolve every hard admission fact before reservation or spawn. Code steps
	// are outside admission entirely: they reserve nothing and spawn no worker.
	// Loop attempts are admitted up front too, because the bound is the ceiling
	// an operator approved and a repair must never be admitted mid-run.
	const reservation = adapter.reserve(run.plan, agentSteps);
	const reservationOwners = new Set([reservation.ownerId]);
	const reservationByStep = new Map(agentSteps.map((step) => [step.id, reservation.ownerId]));
	const running = new Map<string, { assignmentId: string | null; canceled: boolean }>();
	const cleanupErrors: unknown[] = [];
	const memberIds = new Set<string>();
	const revalidations = new Map<string, number>();
	const revalidated: string[] = [];
	let stopped = signal?.aborted === true;
	let haltedAt: string | undefined;
	let wake = (): void => {};
	// Code steps carry no assignment id, so `cancel` cannot reach them. They are
	// aborted through this signal, which the runner turns into a process-group
	// kill on the whole command tree.
	const codeAbort = new AbortController();
	const cancelOne = (owned: { assignmentId: string | null; canceled: boolean }, reason?: AbortReason): void => {
		if (owned.assignmentId === null || owned.canceled) return;
		owned.canceled = true;
		try {
			adapter.cancel(owned.assignmentId, reason);
		} catch (error) {
			cleanupErrors.push(error);
		}
	};
	const cancelOwned = (): void => {
		stopped = true;
		codeAbort.abort();
		for (const owned of running.values()) cancelOne(owned);
		wake();
	};
	signal?.addEventListener("abort", cancelOwned, { once: true });

	let ledger: PlanLedger | undefined;
	let ledgerUnavailable: string | undefined;
	let liveController: LiveCollectiveController | undefined;
	let liveHandle: LiveCollectiveHandle | undefined;
	let waiting: WaitingStep[] = [];
	let outcome: ExecutionPlanResult | undefined;
	let primaryError: unknown;
	let failed = false;
	const editedCancelledSteps = new Set<string>();
	const restartingSteps = new Set<string>();
	const skippedOnLedger = new Set<string>();

	const recordLedgerSkip = (stepId: string, reason: "unneeded" | "upstream-failed" | "upstream-cancelled"): void => {
		if (ledger === undefined || skippedOnLedger.has(stepId)) return;
		const taskId = ledger.taskByStep.get(stepId);
		if (taskId === undefined) return;
		skippedOnLedger.add(stepId);
		try {
			skipTasks(ledger.ledger, ledger.collective, [taskId], reason);
		} catch (error) {
			reportDispatchDiagnostic(`record task.skip(${reason}) for step ${stepId}`, error);
		}
	};

	const skipReasonForStep = (step: ExecutionPlanStep): "upstream-cancelled" | "upstream-failed" => {
		for (const dep of step.dependencies) {
			if (!stepBlocksDependent(run, dep, step)) continue;
			if (canceledSteps.has(dep) || editedCancelledSteps.has(dep)) return "upstream-cancelled";
			for (const ancestor of executionPlanAncestors(run.plan, dep)) {
				if (canceledSteps.has(ancestor) || editedCancelledSteps.has(ancestor)) return "upstream-cancelled";
			}
		}
		return "upstream-failed";
	};

	/** The single splice path shared by `adapter.spliceAfter` and R3 live graph edits. */
	const applySplice = (
		spliced: ExecutionPlan,
		additions: ReadonlyArray<ExecutionPlanAgentStep>,
		preReserved?: { ownerId: string | undefined; stepIds: ReadonlyArray<string> },
	): void => {
		for (const entry of spliced.steps) stepsById.set(entry.id, entry);
		if (preReserved !== undefined) {
			if (preReserved.ownerId !== undefined) {
				reservationOwners.add(preReserved.ownerId);
				for (const id of preReserved.stepIds) reservationByStep.set(id, preReserved.ownerId);
			}
		} else if (additions.length > 0) {
			const additionalReservation = adapter.reserve(spliced, additions);
			reservationOwners.add(additionalReservation.ownerId);
			for (const addition of additions) reservationByStep.set(addition.id, additionalReservation.ownerId);
		}
		run.plan = spliced;
		liveController?.syncPlan(spliced);
	};

	const active = new Map<string, ExecutionPlanStep>();
	const drainSafePoint = (): boolean => {
		let changed = false;
		for (const splice of liveController?.drainPendingSplices() ?? []) {
			applySplice(splice.plan, splice.additions, {
				ownerId: splice.reservationOwnerId,
				stepIds: splice.reservedStepIds,
			});
			changed = true;
		}
		for (const stepId of [...restartingSteps]) {
			if (active.has(stepId)) continue;
			results.delete(stepId);
			canceledSteps.delete(stepId);
			restartingSteps.delete(stepId);
			changed = true;
		}
		return changed;
	};

	const pending = new Set<Promise<void>>();
	const finished: Array<{ step: ExecutionPlanStep; result: ExecutionStepResult }> = [];
	const failures: unknown[] = [];
	const fail = (error: unknown) => {
		if (!failures.includes(error)) failures.push(error);
		cancelOwned();
	};
	const stopOnFailure = (step: ExecutionPlanStep, result: ExecutionStepResult) => {
		if (stopped || run.plan.onFailure !== "stop" || restartingSteps.has(step.id) || editedCancelledSteps.has(step.id))
			return;
		if (!isPlanFailure(run, step, result)) return;
		if (
			run.plan.edgePolicy === "pipeline" &&
			result.partialWork !== undefined &&
			result.integrityValid &&
			!result.boundaryViolated
		) {
			const next = run.plan.steps.filter((s) => !editedCancelledSteps.has(s.id) && s.dependencies.includes(step.id));
			if (next.length && next.every(acceptsPartial)) return;
		}
		haltedAt ??= step.id;
		cancelOwned();
	};

	const runStep = async (step: ExecutionPlanStep) => {
		const [dep] = step.dependencies;
		const chain = run.plan.edgePolicy !== undefined && step.dependencies.length === 1;
		const handoffs = chain ? [] : handoffsFor(run, step);
		if (step.kind === "code") return runCodeStepWithSeat(run, ledger, step, handoffs, codeAbort);
		const owned = { assignmentId: null as string | null, canceled: false };
		running.set(step.id, owned);
		const handle = await adapter.run(
			step,
			handoffs,
			{ ownerId: reservationByStep.get(step.id) ?? reservation.ownerId, memberId: step.id },
			planSeat(ledger, step.id),
			codeAbort.signal,
			chain && dep !== undefined ? results.get(dep) : undefined,
		);
		const id = handle.assignmentId;
		owned.assignmentId = id;
		const synthetic = id.startsWith("canceled-");
		try {
			if (!synthetic) {
				memberIds.add(id);
				if (ledger) adapter.collectives?.bindRun(`${ledger.ledger}:${ledger.collective}`, id);
			}
			if (stopped) cancelOne(owned);
			else if (editedCancelledSteps.has(step.id) || restartingSteps.has(step.id)) cancelOne(owned, LIVE_EDIT_CANCEL);
			const result = await handle.result();
			if (!owned.canceled) return result;
			canceledSteps.add(step.id);
			return { ...result, succeeded: false, failureReason: result.failureReason ?? "execution plan cancelled this step" };
		} catch (error) {
			// Abort all peers before awaiting a shared batch or a worker whose registration failed.
			fail(error);
			await handle.drainAfterFailure?.();
			throw error;
		} finally {
			try {
				if (!synthetic) {
					await adapter.drainMember?.(id);
					memberIds.delete(id);
					adapter.collectives?.unbindRun(id);
				}
			} finally {
				handle.finish?.();
			}
		}
	};

	let windowIndex = 0;
	const launch = (steps: ExecutionPlanStep[]) => {
		const writers = steps.filter(isExecutionPlanWriter);
		if (writers.length) adapter.beforeWriters?.(writers.map((step) => step.id));
		const window = `wave-${windowIndex++}`;
		const boundary = openBoundary(run, window, steps);
		adapter.beforeLaunch?.(steps);
		const track = (work: Promise<void>) => {
			pending.add(work);
			void work.catch(fail).finally(() => {
				pending.delete(work);
				wake();
			});
		};
		const members = steps.map(async (step) => {
			active.set(step.id, step);
			try {
				const result = await runStep(step);
				running.delete(step.id);
				stopOnFailure(step, result);
				return [{ step, result }];
			} catch (error) {
				running.delete(step.id);
				fail(error);
				return [];
			}
		});
		if (boundary === null) {
			for (const member of members)
				track(
					member.then((outcomes) => {
						finished.push(...outcomes);
					}),
				);
		} else {
			// Shared snapshots cannot attribute a change until every participant has drained.
			track(
				Promise.all(members).then(async (outcomes) => {
					finished.push(...(await closeBoundary(run, window, boundary, outcomes.flat())));
				}),
			);
		}
	};

	const settle = async (step: ExecutionPlanStep, result: ExecutionStepResult) => {
		active.delete(step.id);
		if (restartingSteps.has(step.id)) return;
		recordCompletion(run, step, result);
		if (result.boundaryViolated) stopOnFailure(step, result);
		await adapter.onStepSettled?.(step, result);
		if (step.loop?.role === "repair") repairsRun.set(step.loop.loopId, (repairsRun.get(step.loop.loopId) ?? 0) + 1);
		// A canceled review still owns staged output that must be bound to its receipt.
		if (!canceledSteps.has(step.id) || run.plan.topology === "review") await settleCheck(run, step, result);
		else if (step.loop?.role === "check") attemptsRun.set(step.loop.loopId, (attemptsRun.get(step.loop.loopId) ?? 0) + 1);
		if (ledger && (run.plan.topology === "review" || run.plan.topology === "compete"))
			await heldLedger(ledger.ledger)?.flush();
		const loop = step.loop?.role === "check" ? loopOf(run, step) : null;
		if (
			loop &&
			step.loop &&
			!loopResolved(run, loop) &&
			(step.loop.attempt >= loop.maxAttempts || results.get(step.id)?.unrepairable === true) &&
			run.plan.onFailure === "stop"
		)
			cancelOwned();
		if (stopped || step.kind !== "agent" || !step.plan || !result.succeeded || !result.integrityValid) return;
		const spliced = await adapter.spliceAfter?.(run.plan, step, result);
		if (spliced)
			applySplice(
				spliced,
				spliced.steps.filter((s): s is ExecutionPlanAgentStep => s.kind === "agent" && !stepsById.has(s.id)),
			);
	};

	try {
		adapter.onReserved?.();
		const opened = await openPlanLedger(run.plan, agentSteps, replayed, adapter);
		if (typeof opened === "string") {
			ledgerUnavailable = opened;
			adapter.onLedgerUnavailable?.(opened);
		} else if (opened) {
			ledger = opened;
			liveController = createLiveCollectiveController({
				ledger,
				adapter,
				initialPlan: run.plan,
				ownerSessionId: adapter.ownerSessionId ?? null,
				running,
				results,
				skipped,
				unneeded,
				canceledSteps,
				editedCancelledSteps,
				restartingSteps,
				cancelRunning: (stepId) => {
					const owned = running.get(stepId);
					if (owned !== undefined) cancelOne(owned, LIVE_EDIT_CANCEL);
				},
			});
			const baseHandle = liveController.handle;
			liveHandle = {
				...baseHandle,
				get waiting() {
					return stopped ? [] : waiting;
				},
				applyEdit: async (edit) => {
					const res = await baseHandle.applyEdit(edit);
					if (res.ok) wake();
					return res;
				},
			};
			adapter.collectives?.register(liveHandle);
			adapter.onCollectiveOpened?.(liveHandle);
		}
		await replayPrefix(run);
		for (;;) {
			const changed = new Promise<void>((resolve) => {
				wake = resolve;
			});
			for (const { step, result } of finished.splice(0)) {
				try {
					await settle(step, result);
				} catch (error) {
					fail(error);
				}
			}
			await liveController?.waitForIdle();
			drainSafePoint();
			if (finished.length) continue;
			if (!stopped) {
				const ready: ExecutionPlanStep[] = [];
				let propagated = false;
				for (const step of run.plan.steps) {
					const { id, dependencies } = step;
					if (active.has(id) || results.has(id) || skipped.has(id) || unneeded.has(id) || editedCancelledSteps.has(id))
						continue;
					if (isUnneeded(run, step)) {
						unneeded.add(id);
						recordLedgerSkip(id, "unneeded");
						propagated = true;
					} else if (
						dependencies.some(
							(dep) =>
								skipped.has(dep) ||
								(run.plan.topology !== "compete" && editedCancelledSteps.has(dep)) ||
								(results.has(dep) && stepBlocksDependent(run, dep, step)),
						)
					) {
						skipped.add(id);
						recordLedgerSkip(id, skipReasonForStep(step));
						propagated = true;
					} else if (
						dependencies.every(
							(dep) =>
								unneeded.has(dep) ||
								results.has(dep) ||
								(run.plan.topology === "compete" && editedCancelledSteps.has(dep) && !active.has(dep)),
						)
					) {
						if (
							step.kind === "agent" &&
							step.executionRole === "judge" &&
							adapter.shouldRunJudge &&
							!(await adapter.shouldRunJudge(codeAbort.signal))
						) {
							unneeded.add(id);
							recordLedgerSkip(id, "unneeded");
							propagated = true;
						} else if (!stopped && !editedCancelledSteps.has(id)) ready.push(step);
					}
				}
				if (propagated) continue;
				const available = availableSteps(run, ready, active);
				if (liveHandle && run.plan.topology === "parallel") {
					const { ledgerId, collectiveId, ownerSessionId } = liveHandle;
					waiting = [];
					for (const step of ready) {
						if (step.kind !== "agent" || available.includes(step)) continue;
						const key = `${ledgerId}:${collectiveId}:${step.id}`;
						waiting.push({ key, sessionId: ownerSessionId, agentId: step.agentId, task: step.task });
					}
				}
				if (available.length) {
					if (
						run.lastMutationSeq &&
						(await revalidateVerifications(run, ledger, available, codeAbort, revalidations, revalidated, cancelOwned))
					)
						continue;
					if (stopped) continue;
					// Read-only windows share no allowed writes, so they can be checked and released independently.
					if (available[0]?.writes !== undefined && !available.some(isExecutionPlanWriter)) {
						for (const step of available) launch([step]);
					} else launch(available);
				}
			}
			if (pending.size) {
				await changed;
				continue;
			}
			if (finished.length) continue;
			if (!stopped && ledger && liveHandle && adapter.awaitPendingDecisions) {
				const view = heldLedger(ledger.ledger)?.collective(ledger.collective);
				if (view && pendingGraphProposals(view).length) {
					await adapter.awaitPendingDecisions(liveHandle);
					await liveController?.waitForIdle();
					if (drainSafePoint()) continue;
				}
			}
			break;
		}
		if (failures.length === 1) throw failures[0];
		if (failures.length)
			throw new AggregateError(failures, "execution plan launch or result failed", { cause: failures[0] });

		if (stopped && ledger !== undefined) {
			const stopReason: "upstream-cancelled" | "upstream-failed" =
				editedCancelledSteps.size > 0 || canceledSteps.size > 0 ? "upstream-cancelled" : "upstream-failed";
			for (const step of run.plan.steps) {
				if (results.has(step.id) || skipped.has(step.id) || unneeded.has(step.id) || editedCancelledSteps.has(step.id)) {
					continue;
				}
				recordLedgerSkip(step.id, stopReason);
			}
		}
		outcome = {
			planHash: run.plan.hash,
			results,
			skipped: [...skipped],
			unneeded: [...unneeded],
			loops: loopOutcomes(run),
			checkPassed: run.checkPassed,
			revalidated: [...revalidated],
			needsDecision: [...needsDecision],
			writeBoundaries: [...writeBoundaries],
			...(haltedAt !== undefined ? { haltedAt } : {}),
			...(ledgerUnavailable !== undefined ? { ledgerUnavailable } : {}),
		};
	} catch (error) {
		failed = true;
		primaryError = error;
		cancelOwned();
		await Promise.allSettled(pending);
	} finally {
		signal?.removeEventListener("abort", cancelOwned);
		await cleanupExecutionRun({
			adapter,
			memberIds,
			reservationOwners,
			stopped,
			signal,
			ledger,
			liveController,
			cleanupErrors,
		});
	}
	if (cleanupErrors.length > 0) {
		throw new AggregateError(
			failed ? [primaryError, ...cleanupErrors] : cleanupErrors,
			"execution plan cleanup failed",
			failed ? { cause: primaryError } : undefined,
		);
	}
	if (failed) throw primaryError;
	if (outcome === undefined) throw new Error("execution plan did not produce an outcome");
	return outcome;
}
