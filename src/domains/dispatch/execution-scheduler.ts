// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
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
import type { LiveCollectiveHandle, LiveCollectiveRegistry } from "./live-collectives.js";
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
import { WORKTREE_COMMIT_REFUSED } from "./worktree/task-worktree-reasons.js";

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
	/** Settled task-worktree facts used when `edgePolicy.chainWorktreeBase` chains later stages. */
	worktree?: {
		base?: string;
		commit?: string;
		applied?: boolean;
		branch?: string;
		reason?: string;
		detail?: string;
		changedPaths?: ReadonlyArray<string>;
	};
	/** Settled run outcome code (for example `worker_partial_work`). */
	outcomeCode?: string;
	/** Settled outcome detail or failure message carried into partial-work edge headers. */
	outcomeDetail?: string;
	/** True when the step's result contract recorded `quality === "fail"`. */
	qualityFailed?: boolean;
	/** True when the step produced workspace or worktree changes. */
	hasChanges?: boolean;
}

/** Per-step edge inputs derived from the plan's `edgePolicy` and settled upstream steps. */
export interface ExecutionStepEdgeInput {
	/** Single-predecessor pipeline data envelope when `edgePolicy.carryOutput === "pipeline"`. */
	pipelineInput?: { fromRunId: string; position: number; text: string };
	/** Preserved commit of the previous writing stage when `edgePolicy.chainWorktreeBase` is enabled. */
	worktreeBase?: string;
	/** Root operator HEAD captured by the first chained worktree stage. */
	worktreeLandBase?: string;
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
export interface ExecutionPlanAdmission {
	step: ExecutionPlanAgentStep;
	costUpperBoundUsd: number;
	hostId: string;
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
	/** The fleet root the plan runs, and the root it resumes, which its collective names so either id finds it. */
	fleetRoot?: { id: string; resumedFrom: string | null };
	preflight(step: ExecutionPlanAgentStep): ExecutionPlanAdmission;
	reserve(plan: ExecutionPlan, admissions: ReadonlyArray<ExecutionPlanAdmission>): { ownerId: string };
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
		/** Edge-policy inputs derived from settled predecessors (worktree chain, pipeline input). */
		edge?: ExecutionStepEdgeInput,
	): Promise<{ assignmentId: string; result: Promise<ExecutionStepResult> }>;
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
	onLedgerUnavailable?(reason: string, error: unknown): void;
	/** Runs right before `closeCollective` so adapters can record final submissions and compute envelope spend. */
	beforeCollectiveClose?(
		ref: { ledger: string; collective: string },
		context: { canceled: boolean },
	):
		| Promise<{ envelope?: BodyOf<"collective.close">["envelope"] } | undefined>
		| { envelope?: BodyOf<"collective.close">["envelope"] }
		| undefined;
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
	/** Set when the plan's ledger failed to open before launch, meaning the plan could not be resumed. */
	ledgerUnavailable?: string;
}

const VERIFICATION_OR_REVIEW_AGENTS = new Set(["tester", "verifier", "reviewer"]);

function isVerificationOrReviewStep(step: ExecutionPlanStep): boolean {
	return (
		step.kind === "agent" &&
		(step.executionRole === "checker" ||
			step.executionRole === "reviewer" ||
			VERIFICATION_OR_REVIEW_AGENTS.has(step.agentId))
	);
}

function uncommittedWorktreeReason(result: ExecutionStepResult): string | null {
	return result.worktree?.reason === WORKTREE_COMMIT_REFUSED ? (result.worktree.detail ?? result.worktree.reason) : null;
}

function allowsPartialEdge(plan: ExecutionPlan, depResult: ExecutionStepResult, dependent: ExecutionPlanStep): boolean {
	return (
		plan.edgePolicy?.partialWorkToReviewer === true &&
		depResult.integrityValid &&
		depResult.outcomeCode === "worker_partial_work" &&
		uncommittedWorktreeReason(depResult) === null &&
		depResult.hasChanges === true &&
		isVerificationOrReviewStep(dependent)
	);
}

function stepBlocksDependent(run: SchedulerRun, depId: string, dependent: ExecutionPlanStep): boolean {
	if (run.unneeded.has(depId)) return false;
	if (run.skipped.has(depId)) return true;
	const result = run.results.get(depId);
	if (result?.boundaryViolated === true) return true;
	if (run.plan.edgePolicy !== undefined && result !== undefined) {
		if (allowsPartialEdge(run.plan, result, dependent)) return false;
		if (run.plan.edgePolicy.chainWorktreeBase === true && uncommittedWorktreeReason(result) !== null) return true;
		if (run.plan.edgePolicy.haltOnQualityFail === true && result.qualityFailed === true) return true;
	}
	return dependencyBlocks(run, depId, dependent);
}

function stepIsEdgeFailure(
	run: SchedulerRun,
	step: ExecutionPlanStep,
	result: ExecutionStepResult,
	editedCancelledSteps: ReadonlySet<string>,
): boolean {
	const policy = run.plan.edgePolicy;
	if (policy !== undefined) {
		const dependents = run.plan.steps.filter(
			(candidate) => !editedCancelledSteps.has(candidate.id) && candidate.dependencies.includes(step.id),
		);
		if (
			policy.partialWorkToReviewer === true &&
			dependents.length > 0 &&
			dependents.every((dependent) => allowsPartialEdge(run.plan, result, dependent))
		) {
			return false;
		}
		if (policy.chainWorktreeBase === true && dependents.length > 0 && uncommittedWorktreeReason(result) !== null) {
			return true;
		}
		if (policy.haltOnQualityFail === true && result.qualityFailed === true) {
			return true;
		}
	}
	return isPlanFailure(run, step, result);
}

interface WorktreeChainState {
	base?: string;
	landBase?: string;
}

function incomingWorktreeChain(
	step: ExecutionPlanStep,
	chain: ReadonlyMap<string, WorktreeChainState>,
): WorktreeChainState {
	for (const dep of step.dependencies) {
		const entry = chain.get(dep);
		if (entry !== undefined) return entry;
	}
	return {};
}

function advanceWorktreeChain(
	run: SchedulerRun,
	step: ExecutionPlanStep,
	result: ExecutionStepResult,
	chain: Map<string, WorktreeChainState>,
): void {
	if (run.plan.edgePolicy?.chainWorktreeBase !== true) return;
	const incoming = incomingWorktreeChain(step, chain);
	const landBase = incoming.landBase ?? result.worktree?.base;
	if (result.worktree?.applied !== true && result.worktree?.commit !== undefined) {
		chain.set(step.id, {
			base: result.worktree.commit,
			...(landBase !== undefined ? { landBase } : {}),
		});
	} else if (result.worktree?.applied === true) {
		chain.set(step.id, {});
	} else {
		chain.set(step.id, {
			...(incoming.base !== undefined ? { base: incoming.base } : {}),
			...(landBase !== undefined ? { landBase } : {}),
		});
	}
}

function buildEdgeInput(
	run: SchedulerRun,
	step: ExecutionPlanStep,
	chain: ReadonlyMap<string, WorktreeChainState>,
): { handoffs: ExecutionHandoff[]; edge: ExecutionStepEdgeInput | undefined } {
	const policy = run.plan.edgePolicy;
	const incoming = policy?.chainWorktreeBase === true ? incomingWorktreeChain(step, chain) : undefined;
	let handoffs: ExecutionHandoff[];
	let pipelineInput: ExecutionStepEdgeInput["pipelineInput"];
	if (policy?.carryOutput === "none") {
		handoffs = [];
	} else if (policy?.carryOutput === "pipeline" && step.dependencies.length === 1) {
		const depId = step.dependencies[0] as string;
		const depStep = run.stepsById.get(depId);
		const depResult = run.results.get(depId);
		if (depResult !== undefined) {
			const depIndex = run.plan.steps.findIndex((candidate) => candidate.id === depId);
			const position = run.plan.steps.findIndex((candidate) => candidate.id === step.id) + 1;
			let text = depResult.output;
			if (allowsPartialEdge(run.plan, depResult, step) && depStep?.kind === "agent") {
				const detail = depResult.outcomeDetail ?? depResult.failureReason ?? "worker_partial_work";
				text = `[partial upstream result: step ${depIndex + 1}/${run.plan.steps.length} (${depStep.agentId}, run ${depResult.terminalRunId}) ended worker_partial_work: ${detail}]\n\n${depResult.output}`;
			}
			pipelineInput = { fromRunId: depResult.terminalRunId, position, text };
			handoffs = [];
		} else {
			handoffs = handoffsFor(run, step);
		}
	} else {
		handoffs = handoffsFor(run, step);
	}
	const edge: ExecutionStepEdgeInput = {
		...(pipelineInput !== undefined ? { pipelineInput } : {}),
		...(incoming?.base !== undefined ? { worktreeBase: incoming.base } : {}),
		...(incoming?.landBase !== undefined ? { worktreeLandBase: incoming.landBase } : {}),
	};
	return { handoffs, edge: Object.keys(edge).length > 0 ? edge : undefined };
}

function hasStaleVerificationAncestor(run: SchedulerRun, stepId: string): boolean {
	for (const ancestor of executionPlanAncestors(run.plan, stepId)) {
		const source = run.stepsById.get(ancestor);
		if (source?.kind !== "code" || source.verification !== true) continue;
		const result = run.results.get(ancestor);
		if (result === undefined || !result.succeeded || !result.integrityValid) continue;
		if ((run.completedAt.get(ancestor) ?? 0) < run.lastMutationSeq) return true;
	}
	return false;
}

/** A token writer either declares a non-empty agent boundary or may mutate workspace state. */
function isExecutionPlanWriter(step: ExecutionPlanStep): boolean {
	if (step.kind === "agent" && (step.writes?.length ?? 0) > 0) return true;
	return isWorkspaceMutator(step);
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

type OpenedPlanLedger =
	| { kind: "opened"; ledger: PlanLedger }
	| { kind: "empty" }
	| { kind: "failed"; reason: string; error: unknown };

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
	adapter: Pick<
		ExecutionSchedulerAdapter,
		| "ledgerId"
		| "ledgerOrigin"
		| "ledgerEnvelope"
		| "ledgerIsolation"
		| "forcePeerBoard"
		| "fleetRoot"
		| "initialStepWrites"
	>,
): Promise<OpenedPlanLedger> {
	const { ledgerId, ledgerOrigin, ledgerEnvelope, ledgerIsolation, forcePeerBoard, fleetRoot, initialStepWrites } =
		adapter;
	const steps = plan.steps.filter((step) =>
		step.kind === "agent" ? agentSteps.includes(step) : !replayed.has(step.id),
	);
	if (steps.length === 0) return { kind: "empty" };
	const board = forcePeerBoard === true || hasConcurrentAgentSteps(plan, agentSteps);
	const index = new Map(steps.map((step, at) => [step.id, at]));
	const carry: BodyOf<"collective.open">["carry"] =
		plan.edgePolicy?.carryOutput === "none" ? "none" : board ? "none" : "output";
	const failure: BodyOf<"collective.open">["failure"] =
		plan.edgePolicy?.haltOnQualityFail === true ? "halt-on-quality" : plan.onFailure;
	const input = {
		ledger: ledgerId ?? `ledger-plan-${plan.hash.slice(0, 12)}-${Date.now().toString(36)}`,
		origin: ledgerOrigin ?? `plan ${plan.hash.slice(0, 12)}`,
		plan: plan.hash,
		...(plan.writers === undefined ? {} : { writers: plan.writers }),
		...(ledgerEnvelope === undefined ? {} : { envelope: ledgerEnvelope }),
		...(ledgerIsolation === undefined ? {} : { isolation: ledgerIsolation }),
		...(fleetRoot === undefined ? {} : { root: fleetRoot.id }),
		...(fleetRoot?.resumedFrom == null
			? {}
			: {
					resumes: {
						root: fleetRoot.resumedFrom,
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
				dependsOn: step.dependencies.flatMap((id) => {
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
				form: board ? "peers" : "serialized",
				audience: "all",
				carry,
				failure,
				settle: { kind: "all" },
				workers: Math.max(1, plan.maxWorkers),
			},
		});
		const taskByStep = new Map(steps.map((step, at) => [step.id, opened.tasks[at] as string]));
		const stepByTask = new Map(steps.map((step, at) => [opened.tasks[at] as string, step.id]));
		return {
			kind: "opened",
			ledger: {
				ledger: opened.ledger,
				collective: opened.collective,
				board,
				taskByStep,
				stepByTask,
			},
		};
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		const reason = `plan ${plan.hash.slice(0, 12)} cannot be resumed: agent ledger failed to open (${detail})`;
		reportDispatchDiagnostic(`open the plan ${plan.hash.slice(0, 12)} collective (plan cannot be resumed)`, error);
		return { kind: "failed", reason, error };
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
async function revalidateWaveVerifications(
	run: SchedulerRun,
	ledger: PlanLedger | undefined,
	wave: ReadonlyArray<string>,
	codeAbort: AbortController,
	revalidations: Map<string, number>,
	revalidated: string[],
	isStopped: () => boolean,
	onStop: () => void,
	signal?: AbortSignal,
): Promise<boolean> {
	const candidates = new Set<string>();
	for (const id of wave) {
		const step = run.stepsById.get(id);
		if (step === undefined || run.unneeded.has(id) || run.skipped.has(id)) continue;
		for (const ancestor of executionPlanAncestors(run.plan, id)) {
			const source = run.stepsById.get(ancestor);
			if (source?.kind !== "code" || source.verification !== true) continue;
			const result = run.results.get(ancestor);
			if (result === undefined || !result.succeeded || !result.integrityValid) continue;
			if ((run.completedAt.get(ancestor) ?? 0) >= run.lastMutationSeq) continue;
			candidates.add(ancestor);
		}
	}
	let halt = false;
	for (const id of [...candidates].sort()) {
		if (isStopped() || signal?.aborted) return true;
		const step = run.stepsById.get(id);
		if (step?.kind !== "code") continue;
		// Revalidation runs at most once per verification per wave, and a plan
		// has finitely many waves, so the chain is bounded by the plan's own
		// shape. A fixed cap of 3 aborted any fleet with more than three
		// workspace waves after a loop, a declared plan, not an undeclared loop.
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
		if (!result.succeeded || !result.integrityValid) {
			if (run.plan.onFailure === "stop") {
				onStop();
				codeAbort.abort();
				halt = true;
			}
		}
	}
	return halt;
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
		if (adapter.beforeCollectiveClose !== undefined) {
			try {
				const extra = await adapter.beforeCollectiveClose(
					{ ledger: ledger.ledger, collective: ledger.collective },
					{ canceled: signal?.aborted === true },
				);
				closeEnvelope = extra?.envelope;
			} catch (error) {
				cleanupErrors.push(error);
			}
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

interface ExecutionRuntimeState {
	readonly run: SchedulerRun;
	readonly adapter: ExecutionSchedulerAdapter;
	readonly signal: AbortSignal | undefined;
	readonly defaultReservationOwnerId: string;
	readonly reservationByStep: Map<string, string>;
	readonly running: Map<string, { assignmentId: string | null; canceled: boolean }>;
	readonly memberIds: Set<string>;
	readonly revalidations: Map<string, number>;
	readonly revalidated: string[];
	readonly codeAbort: AbortController;
	readonly editedCancelledSteps: Set<string>;
	readonly restartingSteps: Set<string>;
	readonly worktreeChain: Map<string, WorktreeChainState>;
	readonly ledger: PlanLedger | undefined;
	readonly liveController: LiveCollectiveController | undefined;
	readonly liveHandle: LiveCollectiveHandle | undefined;
	isStopped(): boolean;
	setStopped(): void;
	cancelOne(owned: { assignmentId: string | null; canceled: boolean }, reason?: AbortReason): void;
	cancelOwned(): void;
	recordLedgerSkip(stepId: string, reason: "unneeded" | "upstream-failed" | "upstream-cancelled"): Promise<void>;
	skipReasonForStep(step: ExecutionPlanStep): "upstream-cancelled" | "upstream-failed";
	applySplice(
		spliced: ExecutionPlan,
		additions: ReadonlyArray<ExecutionPlanAgentStep>,
		preReserved?: { ownerId: string | undefined; stepIds: ReadonlyArray<string> },
	): void;
	drainSafePoint(): boolean;
	waitForWake(): Promise<void>;
	wake(): void;
}

/**
 * Slot-driven execution for plans without checkout-diff write boundaries: any step whose
 * predecessors have settled starts as soon as a worker, endpoint, and writer slot is free,
 * while keeping `plan.waves` unchanged on the compiled plan.
 */
async function runSlotDrivenPlan(ctx: ExecutionRuntimeState): Promise<void> {
	const {
		run,
		adapter,
		signal,
		defaultReservationOwnerId,
		reservationByStep,
		running,
		memberIds,
		revalidations,
		revalidated,
		codeAbort,
		editedCancelledSteps,
		restartingSteps,
		worktreeChain,
		ledger,
		liveController,
		liveHandle,
	} = ctx;
	const { results, skipped, unneeded, canceledSteps, attemptsRun, repairsRun } = run;
	const collectiveKey = ledger === undefined ? null : `${ledger.ledger}:${ledger.collective}`;
	const inFlight = new Map<string, Promise<void>>();
	const failures: unknown[] = [];
	let activeAgents = 0;
	let activeWriters = 0;
	let activeMutators = 0;
	const activeByEndpoint = new Map<string, number>();
	let spliceChain: Promise<void> = Promise.resolve();

	const fail = (error: unknown): void => {
		failures.push(error);
		ctx.cancelOwned();
	};

	const settleOutcome = async (step: ExecutionPlanStep, settled: ExecutionStepResult): Promise<void> => {
		if (restartingSteps.has(step.id)) return;
		recordCompletion(run, step, settled);
		advanceWorktreeChain(run, step, settled, worktreeChain);
		try {
			await adapter.onStepSettled?.(step, settled);
		} catch (error) {
			fail(error);
		}
		if (step.loop?.role === "repair") {
			repairsRun.set(step.loop.loopId, (repairsRun.get(step.loop.loopId) ?? 0) + 1);
		}
		if (!canceledSteps.has(step.id)) {
			await settleCheck(run, step, settled);
		} else if (step.loop?.role === "check") {
			attemptsRun.set(step.loop.loopId, (attemptsRun.get(step.loop.loopId) ?? 0) + 1);
		}
		const loop = step.loop?.role === "check" ? loopOf(run, step) : null;
		const exhausted =
			loop !== null && step.loop !== undefined && step.loop.attempt >= loop.maxAttempts && !loopResolved(run, loop);
		if (
			(exhausted || (!editedCancelledSteps.has(step.id) && stepIsEdgeFailure(run, step, settled, editedCancelledSteps))) &&
			run.plan.onFailure === "stop"
		) {
			ctx.cancelOwned();
		}
		if (
			!ctx.isStopped() &&
			adapter.spliceAfter !== undefined &&
			step.kind === "agent" &&
			step.plan !== undefined &&
			settled.succeeded &&
			settled.integrityValid
		) {
			const nextSplice = spliceChain.then(async () => {
				if (ctx.isStopped() || adapter.spliceAfter === undefined) return;
				const spliced = await adapter.spliceAfter(run.plan, step, settled);
				if (spliced === null) return;
				const previousIds = new Set(run.plan.steps.map((entry) => entry.id));
				const additions = spliced.steps.filter(
					(entry): entry is ExecutionPlanAgentStep => !previousIds.has(entry.id) && entry.kind === "agent",
				);
				ctx.applySplice(spliced, additions);
			});
			spliceChain = nextSplice.catch(() => undefined);
			await nextSplice;
		}
	};

	const launchStep = (step: ExecutionPlanStep): void => {
		const writer = isExecutionPlanWriter(step);
		const mutator = isWorkspaceMutator(step);
		const endpointKey = step.kind === "agent" ? step.endpoint?.key : undefined;
		const { handoffs, edge } = buildEdgeInput(run, step, worktreeChain);
		const task = (async () => {
			try {
				if (step.kind === "code") {
					if (ctx.isStopped() || signal?.aborted || editedCancelledSteps.has(step.id)) return;
					const result = await runCodeStepWithSeat(run, ledger, step, handoffs, codeAbort);
					await settleOutcome(step, result);
					return;
				}
				if (ctx.isStopped() || signal?.aborted || editedCancelledSteps.has(step.id)) return;
				const owned = { assignmentId: null as string | null, canceled: false };
				running.set(step.id, owned);
				const handle = await adapter.run(
					step,
					handoffs,
					{ ownerId: reservationByStep.get(step.id) ?? defaultReservationOwnerId, memberId: step.id },
					planSeat(ledger, step.id),
					codeAbort.signal,
					edge,
				);
				owned.assignmentId = handle.assignmentId;
				const syntheticCancel = handle.assignmentId.startsWith("canceled-");
				if (!syntheticCancel) {
					memberIds.add(handle.assignmentId);
					if (collectiveKey !== null) adapter.collectives?.bindRun(collectiveKey, handle.assignmentId);
				}
				if (ctx.isStopped() || signal?.aborted) {
					ctx.cancelOne(owned);
				} else if (editedCancelledSteps.has(step.id) || restartingSteps.has(step.id)) {
					ctx.cancelOne(owned, LIVE_EDIT_CANCEL);
				}
				let result: ExecutionStepResult;
				try {
					result = await handle.result;
				} finally {
					if (!syntheticCancel) {
						try {
							await adapter.drainMember?.(handle.assignmentId);
							memberIds.delete(handle.assignmentId);
							adapter.collectives?.unbindRun(handle.assignmentId);
						} catch (drainError) {
							fail(drainError);
						}
					}
				}
				if (owned.canceled) canceledSteps.add(step.id);
				const settled = owned.canceled
					? {
							...result,
							succeeded: false,
							failureReason: result.failureReason ?? "execution plan cancelled this step",
						}
					: result;
				running.delete(step.id);
				await settleOutcome(step, settled);
			} catch (error) {
				running.delete(step.id);
				fail(error);
			} finally {
				if (step.kind === "agent") {
					activeAgents -= 1;
					if (endpointKey !== undefined) {
						const remaining = (activeByEndpoint.get(endpointKey) ?? 1) - 1;
						if (remaining <= 0) activeByEndpoint.delete(endpointKey);
						else activeByEndpoint.set(endpointKey, remaining);
					}
				}
				if (writer) activeWriters -= 1;
				if (mutator) activeMutators -= 1;
				inFlight.delete(step.id);
				ctx.wake();
			}
		})();
		inFlight.set(step.id, task);
	};

	const hasUnfinishedSteps = (): boolean =>
		run.plan.steps.some(
			(step) =>
				!results.has(step.id) &&
				!inFlight.has(step.id) &&
				!skipped.has(step.id) &&
				!unneeded.has(step.id) &&
				!editedCancelledSteps.has(step.id),
		);

	for (;;) {
		ctx.drainSafePoint();
		let propagated = true;
		while (propagated) {
			propagated = false;
			for (const step of run.plan.steps) {
				const id = step.id;
				if (results.has(id) || inFlight.has(id) || editedCancelledSteps.has(id) || skipped.has(id) || unneeded.has(id)) {
					continue;
				}
				if (isUnneeded(run, step)) {
					unneeded.add(id);
					await ctx.recordLedgerSkip(id, "unneeded");
					propagated = true;
					continue;
				}
				const blocked = step.dependencies.some((dep) => {
					if (skipped.has(dep) || editedCancelledSteps.has(dep)) return true;
					if (results.has(dep) && !restartingSteps.has(dep)) return stepBlocksDependent(run, dep, step);
					return false;
				});
				if (blocked) {
					skipped.add(id);
					await ctx.recordLedgerSkip(id, ctx.skipReasonForStep(step));
					propagated = true;
				}
			}
		}

		if (!ctx.isStopped() && !signal?.aborted) {
			const ready = run.plan.steps.filter((step) => {
				const id = step.id;
				if (results.has(id) || inFlight.has(id) || editedCancelledSteps.has(id) || skipped.has(id) || unneeded.has(id)) {
					return false;
				}
				return step.dependencies.every(
					(dep) =>
						unneeded.has(dep) || (results.has(dep) && !restartingSteps.has(dep) && !stepBlocksDependent(run, dep, step)),
				);
			});
			const needsRevalidation = ready.filter((step) => hasStaleVerificationAncestor(run, step.id));
			if (needsRevalidation.length > 0 && activeMutators === 0) {
				const halt = await revalidateWaveVerifications(
					run,
					ledger,
					needsRevalidation.map((step) => step.id),
					codeAbort,
					revalidations,
					revalidated,
					() => ctx.isStopped(),
					() => ctx.setStopped(),
					signal,
				);
				if (halt) {
					ctx.cancelOwned();
					continue;
				}
				continue;
			}
			const launchable = ready.filter((step) => !hasStaleVerificationAncestor(run, step.id));
			const writersStarting: string[] = [];
			const toLaunch: ExecutionPlanStep[] = [];
			for (const step of launchable) {
				if (ctx.isStopped() || signal?.aborted) break;
				const writer = isExecutionPlanWriter(step);
				if (run.plan.writers === 1 && writer && activeWriters >= 1) continue;
				if (step.kind === "agent") {
					if (activeAgents >= run.plan.maxWorkers) continue;
					if (step.endpoint !== undefined) {
						const cap = endpointWaveLimit(step.endpoint);
						if ((activeByEndpoint.get(step.endpoint.key) ?? 0) >= cap) continue;
					}
					activeAgents += 1;
					if (step.endpoint !== undefined) {
						activeByEndpoint.set(step.endpoint.key, (activeByEndpoint.get(step.endpoint.key) ?? 0) + 1);
					}
				}
				if (writer) {
					activeWriters += 1;
					writersStarting.push(step.id);
				}
				if (isWorkspaceMutator(step)) activeMutators += 1;
				toLaunch.push(step);
			}
			if (writersStarting.length > 0) adapter.beforeWriters?.(writersStarting);
			for (const step of toLaunch) launchStep(step);
		}

		if (inFlight.size > 0) {
			await ctx.waitForWake();
			continue;
		}
		if (failures.length === 1) throw failures[0];
		if (failures.length > 1) {
			throw new AggregateError(failures, "execution plan launch or result failed", { cause: failures[0] });
		}
		if (ctx.drainSafePoint()) continue;
		if (!ctx.isStopped() && !signal?.aborted && liveController !== undefined && liveHandle !== undefined) {
			await liveController.waitForIdle();
			if (ctx.drainSafePoint()) continue;
			if (ledger !== undefined && adapter.awaitPendingDecisions !== undefined) {
				const view = heldLedger(ledger.ledger)?.collective(ledger.collective);
				if (view !== undefined && pendingGraphProposals(view).length > 0) {
					await adapter.awaitPendingDecisions(liveHandle);
					await liveController.waitForIdle();
					if (ctx.drainSafePoint()) continue;
				}
			}
		}
		if (!ctx.isStopped() && !signal?.aborted && hasUnfinishedSteps()) continue;
		break;
	}
}

/**
 * Windowed execution for plans declaring checkout-diff write boundaries (`step.writes !== undefined`):
 * each wave window opens and closes a workspace snapshot before dependents observe its outputs.
 */
async function runBoundaryWavePlan(ctx: ExecutionRuntimeState): Promise<void> {
	const {
		run,
		adapter,
		signal,
		defaultReservationOwnerId,
		reservationByStep,
		running,
		memberIds,
		revalidations,
		revalidated,
		codeAbort,
		editedCancelledSteps,
		restartingSteps,
		worktreeChain,
		ledger,
		liveController,
		liveHandle,
	} = ctx;
	const { stepsById, results, skipped, unneeded, canceledSteps, attemptsRun, repairsRun } = run;
	const collectiveKey = ledger === undefined ? null : `${ledger.ledger}:${ledger.collective}`;
	const earliestPendingWaveIndex = (): number => {
		for (let index = 0; index < run.plan.waves.length; index += 1) {
			const wave = run.plan.waves[index] ?? [];
			if (wave.some((id) => !results.has(id) && !skipped.has(id) && !unneeded.has(id) && !editedCancelledSteps.has(id))) {
				return index;
			}
		}
		return run.plan.waves.length;
	};
	let waveIndex = 0;
	for (;;) {
		while (waveIndex < run.plan.waves.length) {
			if (ctx.drainSafePoint()) {
				waveIndex = earliestPendingWaveIndex();
				if (waveIndex >= run.plan.waves.length) break;
			}
			const wave = run.plan.waves[waveIndex];
			if (wave === undefined) break;
			if (ctx.isStopped() || signal?.aborted) break;
			if (
				await revalidateWaveVerifications(
					run,
					ledger,
					wave,
					codeAbort,
					revalidations,
					revalidated,
					() => ctx.isStopped(),
					() => ctx.setStopped(),
					signal,
				)
			) {
				break;
			}
			const admitted: Array<{ step: ExecutionPlanStep; handoffs: ExecutionHandoff[]; edge?: ExecutionStepEdgeInput }> = [];
			for (const id of wave) {
				const step = stepsById.get(id);
				if (!step) throw new Error(`execution plan: unknown scheduled step '${id}'`);
				if (results.has(id) || editedCancelledSteps.has(id) || skipped.has(id) || unneeded.has(id)) continue;
				if (isUnneeded(run, step)) {
					unneeded.add(step.id);
					await ctx.recordLedgerSkip(step.id, "unneeded");
					continue;
				}
				if (step.dependencies.some((dependency) => stepBlocksDependent(run, dependency, step))) {
					skipped.add(step.id);
					await ctx.recordLedgerSkip(step.id, ctx.skipReasonForStep(step));
					continue;
				}
				const built = buildEdgeInput(run, step, worktreeChain);
				admitted.push({ step, handoffs: built.handoffs, ...(built.edge !== undefined ? { edge: built.edge } : {}) });
			}
			const admissionGroups: Array<typeof admitted> = [];
			if (run.plan.writers === 1) {
				const readers = admitted.filter(({ step }) => !isExecutionPlanWriter(step));
				const writers = admitted.filter(({ step }) => isExecutionPlanWriter(step));
				if (writers.length === 0) admissionGroups.push(readers);
				else {
					admissionGroups.push([...readers, ...(writers[0] === undefined ? [] : [writers[0]])]);
					for (const writer of writers.slice(1)) admissionGroups.push([writer]);
				}
			} else admissionGroups.push(admitted);
			let groupSpliced = false;
			for (const [groupIndex, group] of admissionGroups.entries()) {
				if (ctx.isStopped() || signal?.aborted) break;
				const launch = group.filter(
					(entry): entry is { step: ExecutionPlanAgentStep; handoffs: ExecutionHandoff[]; edge?: ExecutionStepEdgeInput } =>
						entry.step.kind === "agent" && !editedCancelledSteps.has(entry.step.id),
				);
				const codeWork = group.filter(
					(entry): entry is { step: ExecutionPlanCodeStep; handoffs: ExecutionHandoff[] } =>
						entry.step.kind === "code" && !editedCancelledSteps.has(entry.step.id),
				);
				const writing = group.filter(({ step }) => isExecutionPlanWriter(step) && !editedCancelledSteps.has(step.id));
				if (writing.length > 0) adapter.beforeWriters?.(writing.map(({ step }) => step.id));
				const boundaryWindow = groupIndex === 0 ? `wave-${waveIndex}` : `wave-${waveIndex}-writer-${groupIndex + 1}`;
				const enforced = openBoundary(
					run,
					boundaryWindow,
					group.map((entry) => entry.step),
				);
				const failures: unknown[] = [];
				const fail = (error: unknown): void => {
					failures.push(error);
					ctx.cancelOwned();
				};
				const onSettled = (step: ExecutionPlanStep, result: ExecutionStepResult): void => {
					if (restartingSteps.has(step.id) || editedCancelledSteps.has(step.id)) return;
					if (stepIsEdgeFailure(run, step, result, editedCancelledSteps) && run.plan.onFailure === "stop") ctx.cancelOwned();
				};
				const terminals: Array<Promise<PromiseSettledResult<{ step: ExecutionPlanStep; result: ExecutionStepResult }>[]>> =
					[];
				await Promise.allSettled(
					launch.map(async ({ step, handoffs, edge }) => {
						if (ctx.isStopped() || signal?.aborted || editedCancelledSteps.has(step.id)) return;
						const owned = { assignmentId: null as string | null, canceled: false };
						running.set(step.id, owned);
						try {
							const handle = await adapter.run(
								step,
								handoffs,
								{ ownerId: reservationByStep.get(step.id) ?? defaultReservationOwnerId, memberId: step.id },
								planSeat(ledger, step.id),
								codeAbort.signal,
								edge,
							);
							owned.assignmentId = handle.assignmentId;
							if (!handle.assignmentId.startsWith("canceled-")) {
								memberIds.add(handle.assignmentId);
								if (collectiveKey !== null) adapter.collectives?.bindRun(collectiveKey, handle.assignmentId);
							}
							const terminal = handle.result.then(
								(result) => {
									if (owned.canceled) canceledSteps.add(step.id);
									const settled = owned.canceled
										? {
												...result,
												succeeded: false,
												failureReason: result.failureReason ?? "execution plan cancelled this step",
											}
										: result;
									onSettled(step, settled);
									if (settled.succeeded) running.delete(step.id);
									return { step: step as ExecutionPlanStep, result: settled };
								},
								(error: unknown) => {
									fail(error);
									throw error;
								},
							);
							terminals.push(Promise.allSettled([terminal]));
							if (ctx.isStopped() || signal?.aborted) {
								ctx.cancelOne(owned);
							} else if (editedCancelledSteps.has(step.id) || restartingSteps.has(step.id)) {
								ctx.cancelOne(owned, LIVE_EDIT_CANCEL);
							}
						} catch (error) {
							running.delete(step.id);
							fail(error);
						}
					}),
				);
				const codeTerminals =
					ctx.isStopped() || signal?.aborted
						? []
						: codeWork.map(async ({ step, handoffs }) => {
								try {
									const result = await runCodeStepWithSeat(run, ledger, step, handoffs, codeAbort);
									onSettled(step, result);
									return { step: step as ExecutionPlanStep, result };
								} catch (error) {
									fail(error);
									throw error;
								}
							});
				const outcomes = (await Promise.all([...terminals, Promise.allSettled(codeTerminals)])).flat();
				for (const id of memberIds) {
					try {
						await adapter.drainMember?.(id);
						memberIds.delete(id);
						adapter.collectives?.unbindRun(id);
					} catch (error) {
						fail(error);
					}
				}
				const ran = outcomes.flatMap((outcome) => (outcome.status === "fulfilled" ? [outcome.value] : []));
				const settlementOrder = [...launch, ...codeWork].map(({ step }) => step.id);
				ran.sort((a, b) => settlementOrder.indexOf(a.step.id) - settlementOrder.indexOf(b.step.id));
				let settled: typeof ran;
				try {
					settled = await closeBoundary(run, boundaryWindow, enforced, ran);
				} catch (error) {
					if (failures.length === 0) throw error;
					throw new AggregateError([...failures, error], "execution plan failure and boundary verification failed", {
						cause: failures[0],
					});
				}
				for (const { step, result } of settled) {
					running.delete(step.id);
					if (restartingSteps.has(step.id)) continue;
					recordCompletion(run, step, result);
					advanceWorktreeChain(run, step, result, worktreeChain);
					try {
						await adapter.onStepSettled?.(step, result);
					} catch (error) {
						failures.push(error);
						ctx.cancelOwned();
					}
					if (step.loop?.role === "repair") {
						repairsRun.set(step.loop.loopId, (repairsRun.get(step.loop.loopId) ?? 0) + 1);
					}
				}
				if (failures.length === 1) throw failures[0];
				if (failures.length > 1)
					throw new AggregateError(failures, "execution plan launch or result failed", { cause: failures[0] });
				for (const { step, result } of settled) {
					if (restartingSteps.has(step.id)) continue;
					if (!canceledSteps.has(step.id)) await settleCheck(run, step, result);
					else if (step.loop?.role === "check")
						attemptsRun.set(step.loop.loopId, (attemptsRun.get(step.loop.loopId) ?? 0) + 1);
				}
				const exhausted = settled.some(({ step }) => {
					const loop = step.loop?.role === "check" ? loopOf(run, step) : null;
					return (
						loop !== null && step.loop !== undefined && step.loop.attempt >= loop.maxAttempts && !loopResolved(run, loop)
					);
				});
				if (
					(exhausted ||
						settled.some(
							({ step, result }) =>
								!restartingSteps.has(step.id) &&
								!editedCancelledSteps.has(step.id) &&
								stepIsEdgeFailure(run, step, result, editedCancelledSteps),
						)) &&
					run.plan.onFailure === "stop"
				) {
					ctx.setStopped();
				}
				if (ctx.drainSafePoint()) {
					groupSpliced = true;
					break;
				}
			}
			if (groupSpliced) {
				waveIndex = earliestPendingWaveIndex();
				continue;
			}
			if (!ctx.isStopped() && adapter.spliceAfter !== undefined) {
				for (const stepId of wave) {
					const step = stepsById.get(stepId);
					const settled = results.get(stepId);
					if (
						step?.kind !== "agent" ||
						step.plan === undefined ||
						settled === undefined ||
						!settled.succeeded ||
						!settled.integrityValid
					) {
						continue;
					}
					const spliced = await adapter.spliceAfter(run.plan, step, settled);
					if (spliced === null) continue;
					const previousIds = new Set(run.plan.steps.map((entry) => entry.id));
					const additions = spliced.steps.filter(
						(entry): entry is ExecutionPlanAgentStep => !previousIds.has(entry.id) && entry.kind === "agent",
					);
					ctx.applySplice(spliced, additions);
				}
			}
			if (ctx.drainSafePoint()) {
				waveIndex = earliestPendingWaveIndex();
			} else {
				waveIndex += 1;
			}
		}
		if (!ctx.isStopped() && !signal?.aborted && liveController !== undefined && liveHandle !== undefined) {
			await liveController.waitForIdle();
			if (ctx.drainSafePoint()) {
				waveIndex = earliestPendingWaveIndex();
				if (waveIndex < run.plan.waves.length) continue;
			}
			if (ledger !== undefined && adapter.awaitPendingDecisions !== undefined) {
				const view = heldLedger(ledger.ledger)?.collective(ledger.collective);
				if (view !== undefined && pendingGraphProposals(view).length > 0) {
					await adapter.awaitPendingDecisions(liveHandle);
					await liveController.waitForIdle();
					if (ctx.drainSafePoint()) {
						waveIndex = earliestPendingWaveIndex();
						if (waveIndex < run.plan.waves.length) continue;
					}
				}
			}
		}
		break;
	}
}

export async function executePlan(
	initialPlan: ExecutionPlan,
	adapter: ExecutionSchedulerAdapter,
	signal?: AbortSignal,
): Promise<ExecutionPlanResult> {
	const run = createSchedulerRun(initialPlan, adapter);
	const { replayed, stepsById, results, skipped, unneeded, needsDecision, canceledSteps, writeBoundaries } = run;
	const agentSteps = schedulableAgentSteps(run.plan, adapter, replayed);
	const admissions = agentSteps.map((step) => adapter.preflight(step));
	const reservation = adapter.reserve(run.plan, admissions);
	const reservationOwners = new Set([reservation.ownerId]);
	const reservationByStep = new Map(agentSteps.map((step) => [step.id, reservation.ownerId]));
	const running = new Map<string, { assignmentId: string | null; canceled: boolean }>();
	const cleanupErrors: unknown[] = [];
	const memberIds = new Set<string>();
	const revalidations = new Map<string, number>();
	const revalidated: string[] = [];
	const worktreeChain = new Map<string, WorktreeChainState>();
	let stopped = false;
	let wakeResolve: (() => void) | null = null;
	let woken = false;
	const wake = (): void => {
		woken = true;
		const fn = wakeResolve;
		wakeResolve = null;
		fn?.();
	};
	const waitForWake = (): Promise<void> => {
		if (woken) {
			woken = false;
			return Promise.resolve();
		}
		return new Promise<void>((resolve) => {
			wakeResolve = () => {
				woken = false;
				resolve();
			};
		});
	};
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
	let outcome: ExecutionPlanResult | undefined;
	let primaryError: unknown;
	let failed = false;
	const editedCancelledSteps = new Set<string>();
	const restartingSteps = new Set<string>();
	const skippedOnLedger = new Set<string>();

	const recordLedgerSkip = async (
		stepId: string,
		reason: "unneeded" | "upstream-failed" | "upstream-cancelled",
	): Promise<void> => {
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
			const newAdmissions = additions.map((addition) => adapter.preflight(addition));
			const additionalReservation = adapter.reserve(spliced, newAdmissions);
			reservationOwners.add(additionalReservation.ownerId);
			for (const addition of additions) reservationByStep.set(addition.id, additionalReservation.ownerId);
		}
		run.plan = spliced;
		liveController?.syncPlan(spliced);
	};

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
			if (running.has(stepId)) continue;
			results.delete(stepId);
			canceledSteps.delete(stepId);
			restartingSteps.delete(stepId);
			changed = true;
		}
		return changed;
	};

	try {
		const opened = await openPlanLedger(run.plan, agentSteps, replayed, adapter);
		if (opened.kind === "opened") {
			ledger = opened.ledger;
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
				collectiveId: baseHandle.collectiveId,
				ledgerId: baseHandle.ledgerId,
				ownerSessionId: baseHandle.ownerSessionId,
				applyEdit: async (edit) => {
					const res = await baseHandle.applyEdit(edit);
					if (res.ok) wake();
					return res;
				},
				refuseProposal: (proposalId, reason, principal) => baseHandle.refuseProposal(proposalId, reason, principal),
			};
			adapter.collectives?.register(liveHandle);
			adapter.onCollectiveOpened?.(liveHandle);
		} else if (opened.kind === "failed") {
			ledgerUnavailable = opened.reason;
			adapter.onLedgerUnavailable?.(opened.reason, opened.error);
		}
		await replayPrefix(run);
		for (const step of run.plan.steps) {
			const replayedResult = replayed.get(step.id);
			if (replayedResult !== undefined) advanceWorktreeChain(run, step, replayedResult, worktreeChain);
		}
		const state: ExecutionRuntimeState = {
			run,
			adapter,
			signal,
			defaultReservationOwnerId: reservation.ownerId,
			reservationByStep,
			running,
			memberIds,
			revalidations,
			revalidated,
			codeAbort,
			editedCancelledSteps,
			restartingSteps,
			worktreeChain,
			ledger,
			liveController,
			liveHandle,
			isStopped: () => stopped,
			setStopped: () => {
				stopped = true;
			},
			cancelOne,
			cancelOwned,
			recordLedgerSkip,
			skipReasonForStep,
			applySplice,
			drainSafePoint,
			waitForWake,
			wake,
		};
		const enforcesBoundaries = run.plan.steps.some((step) => step.writes !== undefined);
		if (enforcesBoundaries) await runBoundaryWavePlan(state);
		else await runSlotDrivenPlan(state);

		if (stopped && ledger !== undefined) {
			const stopReason: "upstream-cancelled" | "upstream-failed" =
				editedCancelledSteps.size > 0 || canceledSteps.size > 0 ? "upstream-cancelled" : "upstream-failed";
			for (const step of run.plan.steps) {
				if (results.has(step.id) || skipped.has(step.id) || unneeded.has(step.id) || editedCancelledSteps.has(step.id)) {
					continue;
				}
				await recordLedgerSkip(step.id, stopReason);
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
			...(ledgerUnavailable !== undefined ? { ledgerUnavailable } : {}),
		};
	} catch (error) {
		failed = true;
		primaryError = error;
		cancelOwned();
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
