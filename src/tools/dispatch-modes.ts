// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync } from "node:fs";
import { readLayeredSettings } from "../core/settings-layers.js";
import { factKnownValue } from "../core/telemetry/known.js";
import { pancodeStateDir } from "../core/xdg.js";
import {
	readCollective,
	recordSubmission,
	submissionCheckSummary,
	submissionGitFacts,
} from "../domains/agentives/index.js";
import {
	type LedgerBoardRef,
	projectReceiptFindings,
	renderAgentLedgerSection,
	runOnBoard,
} from "../domains/dispatch/agent-ledger.js";
import { collectiveRunsUsed } from "../domains/dispatch/attempt-admit.js";
import { measureSubmissionSelect } from "../domains/dispatch/attempt-ledger.js";
import type { DispatchRequest, DispatchSelectRule } from "../domains/dispatch/contract.js";
import { reportDispatchDiagnostic } from "../domains/dispatch/dispatch-diagnostic.js";
import { releaseKeptRemoteTaskWorktree } from "../domains/dispatch/fleet-change-return.js";
import type { RunEnvelope } from "../domains/dispatch/types.js";
import { configuredBranchBase, discardTaskLandResult, planTaskLand } from "../domains/dispatch/worktree/task-land.js";
import { taskWorktreeRemote, withWorktreeLandingOutcome } from "../domains/dispatch/worktree/task-worktree.js";
import { WORKTREE_COMMIT_REFUSED } from "../domains/dispatch/worktree/task-worktree-reasons.js";
import { git } from "../domains/dispatch/worktree/worktree-git.js";
import { readVerifiedRun, type SettledRunRecord } from "../domains/telemetry/index.js";
import type { BodyOf } from "../lib/worker-wire/agentives.js";
import { newGateGroupId, type RegisteredDispatchToolDeps } from "./dispatch-call.js";
import {
	type BackgroundSwitch,
	DispatchBackgroundedError,
	type DispatchPlanLaunch,
	launchDispatchPlan,
	watchGrantYield,
	watchOperatorMailYield,
} from "./dispatch-detach.js";
import { isPipelineStepFailure, pipelineFailureReason } from "./dispatch-gate-runs.js";
import type { CompletedRun } from "./dispatch-output.js";
import type { DispatchEnvelopeSettings, DispatchEnvelopeSummary, DispatchToolDeps } from "./dispatch-types.js";
import type { OperatorMailChannel } from "./registry/contract.js";
import type { ToolResult } from "./tool-spec.js";

export class PipelineHaltError extends Error {
	constructor(
		message: string,
		readonly runs: ReadonlyArray<CompletedRun>,
	) {
		super(message);
		this.name = "PipelineHaltError";
	}
}

function answeredOnBoard(deps: DispatchToolDeps, board: LedgerBoardRef) {
	const runs = deps.dispatch.listRuns().filter((run) => runOnBoard(run, board));
	const settled = new Map<string, SettledRunRecord | null>();
	// S8: a run whose seal does not verify cannot appear as findings on the board.
	const readRun = (run: RunEnvelope): SettledRunRecord | null => {
		if (!settled.has(run.id)) settled.set(run.id, readVerifiedRun(pancodeStateDir(), run.id));
		return settled.get(run.id) ?? null;
	};
	// Each run's answer is printed above the board, so its findings are not repeated there.
	return projectReceiptFindings(runs, readRun);
}

/** Why no later step can start from this one's work, though the step itself did it: Git refused the commit it would start from. */
function uncommittedStep({ worktree }: CompletedRun["receipt"]): string | null {
	return worktree?.reason === WORKTREE_COMMIT_REFUSED ? (worktree.detail ?? worktree.reason) : null;
}

const VERIFICATION_OR_REVIEW_AGENTS = new Set(["tester", "verifier", "reviewer"]);

function isVerificationOrReviewStep(req: DispatchRequest): boolean {
	return (
		req.executionRole === "checker" || req.executionRole === "reviewer" || VERIFICATION_OR_REVIEW_AGENTS.has(req.agentId)
	);
}

function receiptHasChanges(receipt: CompletedRun["receipt"]): boolean {
	return (
		(receipt.checkoutChanges?.changedPaths.length ?? 0) > 0 ||
		(receipt.worktree?.changedPaths?.length ?? 0) > 0 ||
		receipt.worktree?.commit !== undefined
	);
}

function throwIfChainHalted(
	kind: "sequential" | "pipeline",
	requests: ReadonlyArray<DispatchRequest>,
	runs: ReadonlyArray<CompletedRun>,
): void {
	const lastIndex = runs.length - 1;
	const lastRun = runs[lastIndex];
	if (lastRun === undefined) return;
	if (kind === "sequential" && lastIndex + 1 >= requests.length) return;
	const receipt = lastRun.receipt;
	const failedQuality = kind === "pipeline" && receipt.quality?.resultContract?.quality === "fail";
	const uncommitted = lastIndex + 1 < requests.length ? uncommittedStep(receipt) : null;
	if (!isPipelineStepFailure(receipt) && !failedQuality && uncommitted === null) return;
	const nextStep = requests[lastIndex + 1];
	if (
		kind === "pipeline" &&
		receipt.outcomeCode === "worker_partial_work" &&
		uncommitted === null &&
		receiptHasChanges(receipt) &&
		nextStep !== undefined &&
		isVerificationOrReviewStep(nextStep)
	) {
		return;
	}
	const skipped = requests.length - (lastIndex + 1);
	const reason =
		uncommitted ?? (isPipelineStepFailure(receipt) ? pipelineFailureReason(receipt) : "result quality=fail");
	const keptBranch = receipt.worktree?.branch ? `; preserved branch ${receipt.worktree.branch}` : "";
	throw new PipelineHaltError(
		`${kind} dispatch halted at step ${lastIndex + 1}/${requests.length} (run ${receipt.runId}, ${reason}${keptBranch}); skipped ${skipped} later step(s)`,
		[...runs],
	);
}

/**
 * One at a time: each run completes before the next dispatches. Also serves
 * single-task parallel calls, where batching adds nothing.
 */
export async function runSequential(input: {
	deps: RegisteredDispatchToolDeps;
	requests: ReadonlyArray<DispatchRequest>;
	mode: string;
	timeoutMs: number | undefined;
	signal: AbortSignal | undefined;
	background: BackgroundSwitch;
	sessionId: string | null | undefined;
	operatorMail?: OperatorMailChannel | undefined;
	reservationOwnerId?: string | undefined;
	onUpdate?: ((result: ToolResult) => void) | undefined;
}): Promise<CompletedRun[]> {
	const { deps, requests, mode, timeoutMs, signal, background, sessionId, operatorMail } = input;
	const launch = launchDispatchPlan({
		deps,
		requests,
		mode: mode === "pipeline" ? "pipeline" : mode === "parallel" ? "parallel" : "sequential",
		sessionId,
		detached: false,
		reservationOwnerId: input.reservationOwnerId,
		timeoutMs,
		signal,
		onUpdate: input.onUpdate,
	});
	await waitForForegroundPlan(deps, launch, background, operatorMail);
	const runs = launch.completedRuns();
	if (mode === "sequential" && requests.length > 1) throwIfChainHalted("sequential", requests, runs);
	if ((launch.isAbortGuardExpired() || signal?.aborted) && runs.length < requests.length) {
		throw new Error(
			`${mode} dispatch stopped after ${runs.length}/${requests.length} task(s): ${signal?.aborted ? "aborted" : `timed out after ${timeoutMs}ms`}`,
		);
	}
	return runs;
}

/**
 * Chain worker outputs through the plan's pipeline edge policy: each step runs
 * to completion, then its output is threaded to the next step as `pipelineInput`
 * and writing stages chain their worktree base onto the previous preserved commit.
 */
export async function runPipeline(input: {
	deps: RegisteredDispatchToolDeps;
	requests: ReadonlyArray<DispatchRequest>;
	timeoutMs: number | undefined;
	signal: AbortSignal | undefined;
	sessionId: string | null | undefined;
	explicitPreserve?: boolean | undefined;
	background?: BackgroundSwitch | undefined;
	operatorMail?: OperatorMailChannel | undefined;
	reservationOwnerId?: string | undefined;
	onUpdate?: ((result: ToolResult) => void) | undefined;
}): Promise<CompletedRun[]> {
	const { deps, requests, timeoutMs, signal, sessionId } = input;
	const launch = launchDispatchPlan({
		deps,
		requests,
		mode: "pipeline",
		sessionId,
		detached: false,
		reservationOwnerId: input.reservationOwnerId,
		timeoutMs,
		signal,
		onUpdate: input.onUpdate,
	});
	await waitForForegroundPlan(deps, launch, input.background, input.operatorMail);
	const runs = launch.completedRuns();
	throwIfChainHalted("pipeline", requests, runs);
	if ((launch.isAbortGuardExpired() || signal?.aborted) && runs.length < requests.length) {
		throw new Error(
			`pipeline dispatch stopped after ${runs.length}/${requests.length} task(s): ${signal?.aborted ? "aborted" : `timed out after ${timeoutMs}ms`}`,
		);
	}
	// Writing stages default to preserve so intermediate commits never land mid-pipeline;
	// when the caller did not explicitly ask for preserve, end at the Land task branch? card.
	if (input.explicitPreserve !== true && deps.dispatch.landKeptTask !== undefined) {
		let lastPreservedIndex = -1;
		for (let i = runs.length - 1; i >= 0; i -= 1) {
			const wt = runs[i]?.receipt.worktree;
			if (wt !== undefined && wt.applied !== true && wt.commit !== undefined && (wt.changedPaths?.length ?? 0) > 0) {
				lastPreservedIndex = i;
				break;
			}
		}
		const preservedRun = lastPreservedIndex === -1 ? undefined : runs[lastPreservedIndex];
		const preservedWorktree = preservedRun?.receipt.worktree;
		if (preservedRun !== undefined && preservedWorktree !== undefined && preservedWorktree.branch !== undefined) {
			const landCwd = requests[lastPreservedIndex]?.cwd ?? process.cwd();
			const landing = await deps.dispatch.landKeptTask({
				ref: preservedWorktree.branch,
				cwd: landCwd,
				...(signal !== undefined ? { signal } : {}),
			});
			runs[lastPreservedIndex] = {
				...preservedRun,
				receipt: { ...preservedRun.receipt, worktree: withWorktreeLandingOutcome(preservedWorktree, landing) },
			};
			// When the final chained stage lands the whole chain, clean up earlier stage branches/worktrees (208).
			if (landing.outcome === "landed") {
				for (let i = 0; i < lastPreservedIndex; i += 1) {
					const earlierWt = runs[i]?.receipt.worktree;
					if (earlierWt === undefined || earlierWt.applied === true || earlierWt.branch === undefined) continue;
					try {
						const earlier = planTaskLand({ root: requests[i]?.cwd ?? landCwd, ref: earlierWt.branch, mode: "merge" });
						const remote = taskWorktreeRemote(earlier.root, earlier.runId);
						const res = discardTaskLandResult(earlier);
						if (!res.ok) reportDispatchDiagnostic(`clean up earlier pipeline branch ${earlierWt.branch}`, res.reason);
						else {
							const stayed = await releaseKeptRemoteTaskWorktree(earlier.worktree, remote);
							if (stayed !== null)
								reportDispatchDiagnostic(`clean up earlier pipeline branch ${earlierWt.branch}`, new Error(stayed));
						}
					} catch (error) {
						reportDispatchDiagnostic(`clean up earlier pipeline branch ${earlierWt.branch}`, error);
					}
				}
			}
		}
	}
	return runs;
}

interface BatchOutcome {
	runs: CompletedRun[];
	/** Rendered board of the batch's shared ledger, null when nothing was posted. */
	board: string | null;
	/** Spend recorded against the batch's collective envelope, when one was declared. */
	envelope?: DispatchEnvelopeSummary;
}

type CloseEnvelope = NonNullable<BodyOf<"collective.close">["envelope"]>;

function hasLocalBranch(gitCwd: string, branch: string): boolean {
	try {
		git(gitCwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]);
		return true;
	} catch {
		return false;
	}
}

/** Emit one host-authored submission per settled worktree member with a non-empty artifact before closing. */
async function recordBatchWorktreeSubmissions(
	board: { ledger: string; collective: string },
	runs: ReadonlyArray<CompletedRun>,
	select?: DispatchSelectRule,
	signal?: AbortSignal,
	deadlineAt?: number,
): Promise<void> {
	const view = readCollective(board.ledger, board.collective);
	if (view === undefined || view.close !== undefined) return;
	const deadlineSignal =
		deadlineAt === undefined ? undefined : AbortSignal.timeout(Math.max(0, deadlineAt - Date.now()));
	const measureSignal =
		deadlineSignal && signal ? AbortSignal.any([signal, deadlineSignal]) : (deadlineSignal ?? signal);
	let settings: ReturnType<typeof readLayeredSettings>["settings"] | undefined;
	for (const run of runs) {
		const worktree = run.receipt.worktree;
		if (worktree === undefined) continue;
		const attempt = view.attempts.find((entry) => entry.run === run.receipt.runId);
		const end = attempt?.end;
		if (attempt === undefined || end === undefined) continue;
		try {
			const gitCwd =
				worktree.root !== undefined && existsSync(worktree.root)
					? worktree.root
					: existsSync(worktree.path)
						? worktree.path
						: undefined;
			if (gitCwd === undefined) throw new Error(`checkout root unavailable for branch ${worktree.branch}`);
			const commit = worktree.commit ?? git(gitCwd, ["rev-parse", "--verify", "--quiet", `${worktree.branch}^{commit}`]);
			const base =
				worktree.base !== undefined && worktree.base.length > 0
					? worktree.base
					: (configuredBranchBase(gitCwd, worktree.branch) ?? undefined);
			if (base === undefined || base.length === 0) throw new Error(`base commit unknown for branch ${worktree.branch}`);
			const facts = await submissionGitFacts(gitCwd, base, commit);
			if (facts === null) continue;
			let check = submissionCheckSummary(run.receipt.hostVerification);
			if (select !== undefined) {
				try {
					settings ??= readLayeredSettings(gitCwd).settings;
					check = await measureSubmissionSelect({
						root: gitCwd,
						select,
						commit,
						baseline: base,
						settings,
						...(measureSignal === undefined ? {} : { signal: measureSignal }),
					});
				} catch (error) {
					reportDispatchDiagnostic(`measure batch submission for worktree run ${run.receipt.runId}`, error);
					check = {
						id: select.check.slice(0, 128),
						status: measureSignal?.aborted ? "skipped" : "failed",
						metric: select.metric,
						direction: select.direction,
					};
				}
			}
			recordSubmission(
				{ ledger: board.ledger, collective: board.collective, member: attempt.member },
				{
					commit,
					tree: facts.tree,
					base,
					run: run.receipt.runId,
					end: end.entry,
					retention: hasLocalBranch(gitCwd, worktree.branch) ? "branch" : "unreferenced",
					...(end.seen === undefined ? {} : { seen: end.seen }),
					patch: facts.patch,
					hunks: facts.hunks,
					...(check === undefined ? {} : { check }),
				},
			);
		} catch (error) {
			reportDispatchDiagnostic(`record submission for worktree run ${run.receipt.runId}`, error);
		}
	}
}

/** Compute the batch's envelope spend before `executePlan` closes the collective. */
function computeBatchEnvelope(
	board: { ledger: string; collective: string },
	envelope: DispatchEnvelopeSettings | undefined,
	startedMono: number,
	runs: ReadonlyArray<CompletedRun>,
): { closeEnvelope: CloseEnvelope; summary: DispatchEnvelopeSummary } | undefined {
	if (envelope === undefined) return undefined;
	const view = readCollective(board.ledger, board.collective);
	if (view === undefined || view.close !== undefined) return undefined;
	const elapsedMs = Math.max(0, Math.round(performance.now() - startedMono));
	const receiptsByRun = new Map(runs.map((run) => [run.receipt.runId, run.receipt]));
	const runIds = new Set<string>(receiptsByRun.keys());
	for (const attempt of view.attempts) if (attempt.run !== undefined) runIds.add(attempt.run);
	let totalTokens = 0;
	let seatCreditsNanoAiu: number | undefined;
	for (const runId of runIds) {
		const receipt = receiptsByRun.get(runId);
		const verified = readVerifiedRun(pancodeStateDir(), runId);
		const usage = receipt?.spendSums.usage ?? verified?.settled.usage;
		if (usage !== undefined) totalTokens += factKnownValue(usage.input) + factKnownValue(usage.output);
		const credits = verified?.settled.economics.additive.seatCredits.nanoAiu;
		if (credits?.kind === "estimated") seatCreditsNanoAiu = (seatCreditsNanoAiu ?? 0) + credits.value;
	}
	const deadlineAt = view.policy.limits.deadlineAt;
	const timedOut =
		runs.some((run) => run.receipt.outcome === "timed_out") ||
		view.attempts.some((attempt) => attempt.end?.outcome === "timed_out");
	const endedBy: CloseEnvelope["endedBy"] =
		view.stops.find((stop) => stop.limit !== undefined)?.limit ??
		(deadlineAt !== undefined && Date.now() >= deadlineAt && timedOut ? "deadline" : undefined);
	const spend: CloseEnvelope["spend"] = {
		...(envelope.deadlineMs !== undefined ? { elapsedMs } : {}),
		...(envelope.tokens !== undefined || totalTokens > 0 ? { tokens: Math.max(0, Math.round(totalTokens)) } : {}),
		...(envelope.runs !== undefined ? { runs: collectiveRunsUsed(view.attempts) } : {}),
		...(seatCreditsNanoAiu !== undefined ? { seatCreditsNanoAiu: Math.max(0, Math.round(seatCreditsNanoAiu)) } : {}),
	};
	const closeEnvelope: CloseEnvelope = { spend, ...(endedBy === undefined ? {} : { endedBy }) };
	return {
		closeEnvelope,
		summary: {
			limits: { ...envelope, ...(deadlineAt !== undefined ? { deadlineAt } : {}) },
			...closeEnvelope,
		},
	};
}

/**
 * Await a foreground plan directly (never waiting on detached startup first) while racing
 * operator backgrounding, worker permission yields, and pending operator steer mail.
 */
async function waitForForegroundPlan(
	deps: RegisteredDispatchToolDeps,
	launch: DispatchPlanLaunch,
	background: BackgroundSwitch | undefined,
	operatorMail: OperatorMailChannel | undefined,
): Promise<void> {
	let backgrounded = false;
	const completion = launch.planPromise.then(() => ({ kind: "completed" as const }));
	const grantYield = watchGrantYield(deps.dispatch, () => launch.activeRunIds());
	const mailYield = watchOperatorMailYield(operatorMail);
	const never = new Promise<never>(() => {});
	const interrupt = launch.firstRunStarted.then(() =>
		Promise.race([
			background !== undefined ? background.requested.then(() => ({ kind: "background" as const })) : never,
			grantYield.requested,
			mailYield.requested,
		]),
	);
	try {
		const settled = await Promise.race([completion, interrupt]).finally(() => {
			grantYield.dispose();
			mailYield.dispose();
		});
		if (settled.kind === "completed") return;
		const live = launch.liveRuns();
		if (live.length === 0) {
			await launch.planPromise;
			return;
		}
		backgrounded = true;
		launch.detachToBackground();
		launch.planPromise.catch((error) => {
			reportDispatchDiagnostic("backgrounded collective scheduler", error);
		});
		const handle = launch.openedHandle();
		const collectiveRef = handle === undefined ? null : { ledger: handle.ledgerId, collective: handle.collectiveId };
		const boardRef = launch.hasPeerBoard() ? collectiveRef : null;
		const batchId =
			collectiveRef !== null ? `${collectiveRef.ledger}/${collectiveRef.collective}` : newGateGroupId("batch");
		throw new DispatchBackgroundedError(
			batchId,
			live,
			launch.completedRuns(),
			[],
			boardRef,
			settled.kind === "yield" ? settled.views : [],
			collectiveRef,
			settled.kind === "mail",
		);
	} finally {
		if (!backgrounded) launch.disposeForeground();
	}
}

export async function runBatch(input: {
	deps: RegisteredDispatchToolDeps;
	requests: ReadonlyArray<DispatchRequest>;
	writers?: 1 | undefined;
	timeoutMs: number | undefined;
	signal: AbortSignal | undefined;
	background?: BackgroundSwitch | undefined;
	sessionId: string | null | undefined;
	envelope?: DispatchEnvelopeSettings | undefined;
	select?: DispatchSelectRule | undefined;
	deadlineAt?: number | undefined;
	operatorMail?: OperatorMailChannel | undefined;
	reservationOwnerId?: string | undefined;
	onUpdate?: ((result: ToolResult) => void) | undefined;
}): Promise<BatchOutcome> {
	const { deps, requests, writers, timeoutMs, signal, background, sessionId, envelope, select, deadlineAt } = input;
	const startedMono = performance.now();
	let envelopeSummary: DispatchEnvelopeSummary | undefined;
	let launch!: DispatchPlanLaunch;
	launch = launchDispatchPlan({
		deps,
		requests,
		mode: "parallel",
		writers,
		sessionId,
		detached: false,
		reservationOwnerId: input.reservationOwnerId,
		timeoutMs,
		signal,
		envelope,
		select,
		onUpdate: input.onUpdate,
		async beforeCollectiveClose(boardRef) {
			const settledRuns = launch.completedRuns();
			await recordBatchWorktreeSubmissions(boardRef, settledRuns, select, signal, deadlineAt);
			const computed = computeBatchEnvelope(boardRef, envelope, startedMono, settledRuns);
			if (computed === undefined) return undefined;
			envelopeSummary = computed.summary;
			return { envelope: computed.closeEnvelope };
		},
	});
	await waitForForegroundPlan(deps, launch, background, input.operatorMail);
	const runs = launch.completedRuns();
	const handle = launch.openedHandle();
	const boardRef =
		handle !== undefined && launch.hasPeerBoard() ? { ledger: handle.ledgerId, collective: handle.collectiveId } : null;
	return {
		runs,
		board: boardRef === null ? null : renderAgentLedgerSection(boardRef, answeredOnBoard(deps, boardRef)),
		...(envelopeSummary === undefined ? {} : { envelope: envelopeSummary }),
	};
}

/** Admit one checkout writer at a time while every read-only peer remains concurrent. */
export function runWriterLimitedBatch(
	deps: RegisteredDispatchToolDeps,
	requests: ReadonlyArray<DispatchRequest>,
	timeoutMs: number | undefined,
	signal: AbortSignal | undefined,
	sessionId: string | null | undefined,
	envelope?: DispatchEnvelopeSettings,
	select?: DispatchSelectRule,
	deadlineAt?: number,
): Promise<BatchOutcome> {
	return runBatch({ deps, requests, writers: 1, timeoutMs, signal, sessionId, envelope, select, deadlineAt });
}
