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
import type { DispatchSelectRule } from "../domains/dispatch/contract.js";
import { reportDispatchDiagnostic } from "../domains/dispatch/dispatch-diagnostic.js";
import { releaseKeptRemoteTaskWorktree } from "../domains/dispatch/fleet-change-return.js";
import type { RunEnvelope } from "../domains/dispatch/types.js";
import { configuredBranchBase, discardTaskLandResult, planTaskLand } from "../domains/dispatch/worktree/task-land.js";
import { taskWorktreeRemote, withWorktreeLandingOutcome } from "../domains/dispatch/worktree/task-worktree.js";
import { WORKTREE_COMMIT_REFUSED } from "../domains/dispatch/worktree/task-worktree-reasons.js";
import { git } from "../domains/dispatch/worktree/worktree-git.js";
import { readVerifiedRun, type SettledRunRecord } from "../domains/telemetry/index.js";
import type { BodyOf } from "../lib/worker-wire/agentives.js";
import { newGateGroupId } from "./dispatch-call.js";
import {
	type BackgroundSwitch,
	DispatchBackgroundedError,
	type DispatchPlanLaunchInput,
	launchDispatchPlan,
	watchGrantYield,
	watchOperatorMailYield,
} from "./dispatch-detach.js";
import { isPipelineStepFailure, pipelineFailureReason } from "./dispatch-gate-runs.js";
import type { CompletedRun } from "./dispatch-output.js";
import type { DispatchEnvelopeSettings, DispatchEnvelopeSummary, DispatchToolDeps } from "./dispatch-types.js";
import type { OperatorMailChannel } from "./registry/contract.js";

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

async function landPipeline(
	input: DispatchPlanLaunchInput & { explicitPreserve?: boolean },
	runs: CompletedRun[],
): Promise<void> {
	const { deps, requests, signal } = input;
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

export async function runForegroundPlan(
	input: DispatchPlanLaunchInput & {
		background?: BackgroundSwitch;
		onLaunch?: (stop: () => void) => void;
		operatorMail?: OperatorMailChannel | undefined;
		deadlineAt?: number | undefined;
		explicitPreserve?: boolean;
	},
): Promise<BatchOutcome> {
	const { deps, requests, mode, signal, envelope, select } = input;
	const batch = mode === "parallel" && (requests.length > 1 || envelope !== undefined || select !== undefined);
	const started = performance.now();
	let summary: DispatchEnvelopeSummary | undefined;
	const launch = launchDispatchPlan(input, false, async (ref) => {
		if (!batch) return undefined;
		const runs = launch.runs();
		await recordBatchWorktreeSubmissions(ref, runs, select, signal, input.deadlineAt);
		const computed = computeBatchEnvelope(ref, envelope, started, runs);
		summary = computed?.summary;
		return computed?.closeEnvelope;
	});
	input.onLaunch?.(launch.stop);
	const grants = watchGrantYield(deps.dispatch, () => [...launch.live.keys()]);
	const mail = watchOperatorMailYield(input.operatorMail);
	const bgRequested = input.background?.requested.then(() => ({ kind: "background" as const }));
	const interrupt = Promise.race([grants.requested, mail.requested, ...(bgRequested ? [bgRequested] : [])]);
	const completion = launch.done.then((result) => ({ kind: "completed" as const, result }));
	try {
		for (;;) {
			// Mail or a grant may arrive between steps. Only convert once there is a live assignment or open collective.
			const live = launch.live.size > 0;
			const canBg = live || launch.collective() !== null;
			if (live) grants.check();
			const settled = await Promise.race([
				completion,
				launch.nextRun(),
				...(live ? [interrupt] : canBg && bgRequested ? [bgRequested] : []),
			]);
			if (!settled) continue;
			if (settled.kind !== "completed") {
				if (settled.kind !== "background" && !launch.live.size) continue;
				launch.background();
				const ref = launch.collective();
				throw new DispatchBackgroundedError(
					ref ? `${ref.ledger}/${ref.collective}` : newGateGroupId("batch"),
					[...launch.live.values()],
					launch.runs(),
					ref,
					settled.kind === "yield" ? settled.views : [],
					settled.kind === "mail",
					launch.pendingSteps(),
				);
			}
			const runs = launch.runs();
			const ids = launch.stepIds();
			const { haltedAt } = settled.result;
			if (haltedAt && ids.length > 1) {
				const index = ids.indexOf(haltedAt);
				const receipt = runs.at(-1)?.receipt;
				const skipped = ids.length - index - 1;
				const uncommitted = receipt && skipped ? uncommittedStep(receipt) : null;
				if (
					receipt &&
					(skipped > 0 ||
						(mode === "pipeline" && (isPipelineStepFailure(receipt) || receipt.quality?.resultContract?.quality === "fail")))
				) {
					const reason =
						uncommitted ?? (isPipelineStepFailure(receipt) ? pipelineFailureReason(receipt) : "result quality=fail");
					const kept = receipt.worktree?.branch ? `; preserved branch ${receipt.worktree.branch}` : "";
					throw new PipelineHaltError(
						`${mode} dispatch halted at step ${index + 1}/${ids.length} (run ${receipt.runId}, ${reason}${kept}); skipped ${skipped} later step(s)`,
						runs,
					);
				}
			}
			if ((launch.expired() || signal?.aborted) && runs.length < ids.length) {
				throw new Error(
					`${mode} dispatch stopped after ${runs.length}/${ids.length} task(s): ${signal?.aborted ? "aborted" : `timed out after ${input.timeoutMs}ms`}`,
				);
			}
			if (
				mode === "pipeline" &&
				!launch.expired() &&
				!signal?.aborted &&
				requests.length > 1 &&
				runs.length === requests.length &&
				launch.plan.hash === settled.result.planHash
			)
				await landPipeline(input, runs);
			const ref = launch.collective();
			return {
				runs,
				board: batch && ref ? renderAgentLedgerSection(ref, answeredOnBoard(deps, ref)) : null,
				...(summary ? { envelope: summary } : {}),
			};
		}
	} finally {
		grants.dispose();
		mail.dispose();
	}
}
