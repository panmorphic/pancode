// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolve } from "node:path";
import { sha256Hex } from "../core/hash.js";
import { readLayeredSettings } from "../core/settings-layers.js";
import type { TelemetryContext } from "../core/telemetry/context.js";
import * as agentives from "../domains/agentives/index.js";
import type { LedgerBoardRef } from "../domains/dispatch/agent-ledger.js";
import type { DispatchRequest, DispatchSelectRule } from "../domains/dispatch/contract.js";
import { packetProvenance } from "../domains/dispatch/evidence-packet.js";
import { gateDeciderAgentId, withRunRole } from "../domains/dispatch/execution-role.js";
import * as gateDecisions from "../domains/dispatch/gate-decisions.js";
import {
	competePresentationOrder,
	competeStanceFor,
	JUDGE_GATE_PROMPT,
	renderCompeteTeamMemberTask,
} from "../domains/dispatch/gate-role-prompts.js";
import { narrowDispatchIntentToReadOnly, withDispatchIntentWriteRoots } from "../domains/dispatch/intent.js";
import { extractStructuredCommitAuthorship, taskWorktreeCommitMessage } from "../domains/dispatch/merge-gate.js";
import { recordRunLanding } from "../domains/dispatch/run-directory-records.js";
import type { RunGateSubjectRef, RunGateSubjectScore, RunResult } from "../domains/dispatch/types.js";
import { workspaceCheckpointRef } from "../domains/dispatch/workspace-checkpoint.js";
import * as wt from "../domains/dispatch/worktree/compete-worktrees.js";
import {
	leftUncommittedReport,
	protectedPathsChangedByWorktreeBranch,
	worktreeBranchDiff,
	worktreeBranchDiffStat,
} from "../domains/dispatch/worktree/worktree-branch-diff.js";
import { git, gitErrorOutput, gitFailureReason } from "../domains/dispatch/worktree/worktree-git.js";
import type { AutonomyLevel } from "../lib/autonomy/autonomy.js";
import { LEDGER_VERDICT_MAX_SCORES } from "../lib/worker-wire/agentives.js";
import { buildCompeteJudgePacket, renderCompeteJudgeTask } from "./compete-judge-task.js";
import type { ContestUnit } from "./contest-unit.js";
import { COMPETE_MAX_CANDIDATES } from "./dispatch-admission/settings.js";
import {
	isAdmissionCancellation,
	newGateGroupId,
	type RegisteredDispatchToolDeps,
	sessionLedgerId,
} from "./dispatch-call.js";
import {
	type BackgroundSwitch,
	type DispatchPlanLaunchInput,
	launchDispatchPlan,
	runDetached,
	waitDispatchPlan,
} from "./dispatch-detach.js";
import * as gateRuns from "./dispatch-gate-runs.js";
import { type CompletedRun, dispatchDetails, formatDispatchOutput } from "./dispatch-output.js";
import { withCompeteCandidateRoute, withResolvedPlanTaskPin } from "./dispatch-plan.js";
import {
	type DispatchCompeteSettings,
	type DispatchEnvelopeSettings,
	type DispatchResultForm,
	type DispatchToolDeps,
	effectiveDispatchTimeoutMs,
	envelopeLimitsFor,
} from "./dispatch-types.js";
import type { OperatorMailChannel } from "./registry/contract.js";
import type { ToolResult, ToolResultDetails } from "./tool-spec.js";
import {
	measureCommitInCleanCheckout,
	measureCommitsInTurn,
	verifyCommitInCleanCheckout,
} from "./verify/measure-commit.js";
import { formatGain, gainImproves, median, PAIRED_TRIALS, type PairedGain, pairedGain } from "./verify/paired-grade.js";
import { runResultPath } from "./worker-evidence.js";

const DIFF_MAX_BYTES = 16_384;
const HEX_64 = /^[0-9a-f]{64}$/;
const JUDGE_COPY = [
	"budget",
	"record",
	"turnConstraints",
	"plan",
	"parentToolCallId",
	"rootRequestOrigin",
	"decisionRefs",
] as const;

type DecisionEntry = { artifact: gateDecisions.GateDecisionArtifact; path: string };
type WinnerAuthority =
	| { outcome: "operator-confirmed"; requestId: string; requestedBy: string }
	| { outcome: "yolo-applied" };
type PreservedCandidateDiff = { candidate: number; member?: number; runId: string; ref: string; stat: string; diff: string };
type ScoreEntry = {
	candidate: number;
	member?: number;
	runId: string;
	status: "scored" | "out";
	value?: number;
	receipt?: string;
	reason?: string;
	winner?: boolean;
	tied?: boolean;
};
type CompeteScoreboard = {
	check: string;
	metric: string;
	direction: "min" | "max";
	funnel: { produced: number; verified: number; tied: number };
	entries: ScoreEntry[];
};
type CompeteOutcome = {
	runs: CompletedRun[];
	decisions: DecisionEntry[];
	group: string;
	winner: { index: number; member?: number; branch: string; applied: boolean } | null;
	isolation: agentives.ContestIsolation;
	board?: string | null;
	scoreboard?: CompeteScoreboard;
	needsDecision?: string;
	preservedDiffs?: PreservedCandidateDiff[];
	foldersLeft?: string[];
	stopped?: true;
	kept?: { commit: string; gain?: PairedGain };
	others?: string;
};

export interface ContestRound {
	id: string;
	group: string;
	start: string;
	tooling: string;
	protectedPaths: ReadonlyArray<string>;
	pick: "judge" | "score" | "improve" | "vote" | "none";
	without?: (Pick<ContestUnit, "skill" | "removeFrom"> & { candidate: number }) | undefined;
	record?: string | undefined;
	trials?: number | undefined;
	minGain?: number | undefined;
	admission: AbortSignal;
	onRefused: (candidate: string, reason: string) => void;
	onSettled: () => void;
}

export interface CompeteInput {
	deps: RegisteredDispatchToolDeps;
	base: DispatchRequest;
	compete: DispatchCompeteSettings;
	autonomy: AutonomyLevel;
	timeoutMs?: number | undefined;
	signal?: AbortSignal | undefined;
	gateTelemetry?: TelemetryContext | undefined;
	sessionId?: string | null | undefined;
	reservationOwnerId?: string | undefined;
	background?: BackgroundSwitch | undefined;
	onUpdate?: ((result: ToolResult) => void) | undefined;
	operatorMail?: OperatorMailChannel | undefined;
	envelope?: DispatchEnvelopeSettings | undefined;
	deadlineAt?: number | undefined;
	contest?: ContestRound | undefined;
}

function competeCorrelation(
	candidates: ReadonlyArray<{ receipt: RunResult }>,
	decider: RunResult,
): gateDecisions.GateDecisionCorrelation {
	if (!candidates.length) throw new Error("compete decision requires at least one candidate run record");
	const each = candidates.map((c) => gateRuns.gateCorrelationOf(c.receipt, decider));
	const any = (k: Exclude<keyof gateDecisions.GateDecisionCorrelation, "independent">) => each.some((e) => e[k]);
	return {
		agent: any("agent"),
		connection: any("connection"),
		modelFamily: any("modelFamily"),
		runtime: any("runtime"),
		host: any("host"),
		independent: each.every((e) => e.independent),
	};
}

const formatPathSummary = ({ count, paths }: NonNullable<ReturnType<typeof leftUncommittedReport>>): string =>
	`${paths.join(", ")}${count > paths.length ? `, +${count - paths.length} more` : ""}`;
const formatOutsideRootsSummary = (paths: ReadonlyArray<string>): string => {
	const r = leftUncommittedReport(paths);
	return r ? `${r.count} (${formatPathSummary(r)})` : "";
};
const toDigest64 = (value: string | undefined, fallback: string): string => {
	const s = value?.startsWith("sha256:") ? value.slice(7) : value;
	return s && HEX_64.test(s) ? s : sha256Hex(fallback);
};

function formatScoreboard({ check, metric, direction, funnel, entries }: CompeteScoreboard): string {
	return [
		`scoreboard (${check}.${metric}, direction=${direction}; produced=${funnel.produced}, verified=${funnel.verified}, tied=${funnel.tied}):`,
		...entries.map((e) => {
			const label = wt.competeCandidateTag(e.candidate, e.member);
			if (e.status === "out") return `- candidate ${label} (${e.runId}): out (${e.reason ?? "ineligible"})`;
			const flags = [...(e.tied ? ["tied"] : []), ...(e.winner ? ["winner"] : [])];
			return `- candidate ${label} (${e.runId}): ${e.value}${e.receipt ? ` [receipt ${e.receipt.slice(0, 12)}]` : ""}${flags.length ? ` (${flags.join(", ")})` : ""}`;
		}),
	].join("\n");
}

function candidateGateFailure(
	worktree: wt.CandidateWorktree,
	run: CompletedRun,
	outsideRoots: ReadonlyArray<string>,
	root: string,
	protectedPaths: ReadonlyArray<string>,
	scoreMode: boolean,
	start?: string,
): string | null {
	if (gateRuns.isPipelineStepFailure(run.receipt)) return "builder failed";
	if (outsideRoots.length > 0 && (scoreMode || (start === undefined && run.receipt.hostVerification !== undefined))) {
		const outside = formatOutsideRootsSummary(outsideRoots);
		return scoreMode
			? `changes outside write roots (${outside})`
			: `changes outside write roots (${outside}); host verification ran on the wider worktree and is stale`;
	}
	if (scoreMode && run.leftUncommitted)
		return `left uncommitted changes (${run.leftUncommitted.count}: ${formatPathSummary(run.leftUncommitted)})`;
	const host = run.receipt.hostVerification;
	if (host && host.status !== "verified") return `declared host checks did not pass (${host.status})`;
	const blocked = protectedPathsChangedByWorktreeBranch(root, worktree.branch, protectedPaths, start);
	return blocked.length ? `changes protected artifact(s): ${blocked.join(", ")}` : null;
}

async function scoreCompeteCandidates(
	select: DispatchSelectRule,
	worktrees: ReadonlyArray<wt.CandidateWorktree>,
	candidateRuns: ReadonlyArray<CompletedRun>,
	gate: {
		root: string;
		baseline: string;
		protectedPaths: ReadonlyArray<string>;
		outsideRoots: ReadonlyMap<string, string[]>;
		commits: ReadonlyMap<string, string>;
		contest: ContestRound | undefined;
	},
	signal: AbortSignal,
) {
	const { check, metric, direction, resolved } = select;
	const { root, baseline, contest } = gate;
	const improve = contest?.pick === "improve";
	const baselineTree = git(root, ["rev-parse", `${baseline}^{tree}`]);
	const records = worktrees.map((worktree, position) => {
		const run = candidateRuns[position];
		if (!run) throw new Error(`missing settled run for candidate ${worktree.index}`);
		const key = wt.competeCandidateTag(worktree.index, worktree.member);
		const failure = candidateGateFailure(
			worktree,
			run,
			gate.outsideRoots.get(key) ?? [],
			root,
			gate.protectedPaths,
			true,
			contest?.start,
		);
		const commit = gate.commits.get(key) ?? git(root, ["rev-parse", "--verify", `${worktree.branch}^{commit}`]);
		const unchanged = failure === null && git(root, ["rev-parse", `${commit}^{tree}`]) === baselineTree;
		const entry: ScoreEntry = {
			candidate: worktree.index,
			...(worktree.member !== undefined ? { member: worktree.member } : {}),
			runId: run.receipt.runId,
			status: "out",
			reason: failure ?? (unchanged ? "candidate produced no changes relative to baseline" : "not measured"),
		};
		return {
			position,
			worktree,
			commit,
			eligible: failure === null && !unchanged,
			entry,
			subject: gateRuns.subjectRef(run.receipt) as RunGateSubjectRef,
		};
	});
	const eligible = records.filter((r) => r.eligible);
	const scored: Array<{ record: (typeof records)[number]; score: RunGateSubjectScore; gain?: PairedGain }> = [];
	const measure = {
		root,
		check: resolved,
		metric,
		baseline: contest?.tooling ?? baseline,
		settings: readLayeredSettings(root).settings,
		signal,
	};
	const againstStart = async (commits: ReadonlyArray<string>) => {
		const [base, ...measured] = await measureCommitsInTurn({
			...measure,
			commits: [baseline, ...commits],
			trials: contest?.trials ?? PAIRED_TRIALS,
		});
		if (signal.aborted) return null;
		if (base?.ok !== true)
			throw new Error(`the round's start commit could not be measured: ${base?.reason ?? "no result"}`);
		return { base: base.values, measured };
	};
	if (eligible.length > 0) {
		const inTurn = improve ? await againstStart(eligible.map((r) => r.commit)) : undefined;
		if (inTurn === null) return null;
		for (const [i, record] of eligible.entries()) {
			if (signal.aborted) return null;
			const m =
				inTurn?.measured[i] ??
				(await measureCommitInCleanCheckout({ ...measure, commit: record.commit }).then(
					(once) => (once.ok ? { ok: true as const, values: [once.value], receipt: once.receipt } : once),
					(e: unknown) => ({ ok: false as const, reason: competeErrorMessage(e) }),
				));
			if (signal.aborted) return null;
			if (!m.ok) {
				record.entry.reason = `measure failed: ${m.reason}`;
				continue;
			}
			const score: RunGateSubjectScore = { check, metric, value: median(m.values), receipt: m.receipt };
			record.subject = { ...record.subject, score };
			const { reason: _, ...tag } = record.entry;
			record.entry = { ...tag, status: "scored", value: score.value, receipt: score.receipt };
			scored.push({ record, score, ...(inTurn ? { gain: pairedGain(direction, inTurn.base, m.values) } : {}) });
		}
	}
	const bestValue = scored.length === 0 ? null : Math[direction](...scored.map(({ score }) => score.value));
	let best = improve
		? scored
				.filter(({ gain }) => gain && gainImproves(gain, contest?.minGain))
				.sort((a, b) => (b.gain?.median ?? 0) - (a.gain?.median ?? 0))
				.slice(0, 1)
		: scored.filter(({ score }) => score.value === bestValue);
	const lead = improve ? best[0] : undefined;
	if (lead) {
		const second = await againstStart([lead.record.commit]);
		if (second === null) return null;
		const again = second.measured[0];
		const gain = again?.ok === true ? pairedGain(direction, second.base, again.values) : undefined;
		if (gain && gainImproves(gain, contest?.minGain)) lead.gain = gain;
		else {
			best = [];
			const found = gain ? formatGain(gain) : again?.ok === false ? again.reason : "no result";
			lead.record.entry.reason = `not confirmed when measured again: ${found}`;
		}
	}
	for (const { record } of best) record.entry[best.length === 1 ? "winner" : "tied"] = true;
	return {
		select,
		subjects: records.map((r) => r.subject),
		verdictScores: scored.map(({ record: { worktree }, score }) => ({
			slot: worktree.index,
			...(worktree.member !== undefined ? { member: worktree.member } : {}),
			...score,
		})),
		bestValue,
		bestPositions: best.map(({ record }) => record.position),
		gains: new Map(scored.flatMap(({ record, gain }) => (gain ? [[record.position, gain] as const] : []))),
		scoreboard: {
			check,
			metric,
			direction,
			funnel: { produced: candidateRuns.length, verified: scored.length, tied: best.length > 1 ? best.length : 0 },
			entries: records.map((r) => r.entry),
		},
	};
}

function formatGains(scoreEval: NonNullable<Awaited<ReturnType<typeof scoreCompeteCandidates>>>): string {
	const rank = (e: { entry: { reason?: string }; gain: PairedGain | undefined }) => (e.gain ? (e.entry.reason ? 1 : 0) : 2);
	return scoreEval.scoreboard.entries
		.map((entry, pos) => ({ entry, gain: scoreEval.gains.get(pos) }))
		.filter(({ entry }) => entry.winner !== true)
		.sort((a, b) => rank(a) - rank(b))
		.map(({ entry: { candidate, reason }, gain }) =>
			gain
				? `candidate ${candidate} ${formatGain(gain)}${reason !== undefined ? `, ${reason}` : ""}`
				: `candidate ${candidate} out: ${reason ?? "ineligible"}`,
		)
		.join("; ");
}

export function readGains(text: string): Map<number, { gain: PairedGain; unconfirmed: boolean }> {
	const clause = /(?:kept |; )?candidate (\d) ([+-][\d.]+)% \(95% ([+-][\d.]+)% to ([+-][\d.]+)%\)(, not confirmed)?/guy;
	return new Map(
		[...text.matchAll(clause)].map(([, c, m, lo, hi, unc]) => [
			Number(c),
			{
				gain: { median: Number(m) / 100, low: Number(lo) / 100, high: Number(hi) / 100 },
				unconfirmed: unc !== undefined,
			},
		]),
	);
}

function truncateCandidateDiff(patch: string): string {
	if (Buffer.byteLength(patch, "utf8") <= DIFF_MAX_BYTES) return patch;
	let cut = patch.slice(0, DIFF_MAX_BYTES);
	while (Buffer.byteLength(cut, "utf8") > DIFF_MAX_BYTES) cut = cut.slice(0, -128);
	return `${cut}\n... [truncated]`;
}

function formatPreservedCandidateDiffs(preserved: ReadonlyArray<PreservedCandidateDiff>): string {
	if (!preserved.length) return "";
	const lines = ["Preserved candidate diffs (inspect with `git show <ref>` or `git diff HEAD..<ref>`):"];
	for (const e of preserved) {
		lines.push(`- candidate ${wt.competeCandidateTag(e.candidate, e.member)} (${e.runId}): ${e.stat} · ref ${e.ref}`);
		if (e.diff.length) lines.push("```diff", e.diff.trimEnd(), "```");
	}
	return `\n\n${lines.join("\n")}`;
}

function competeJudgeTieInputs(
	scoreEval: Awaited<ReturnType<typeof scoreCompeteCandidates>>,
	worktrees: ReadonlyArray<wt.CandidateWorktree>,
	candidateEvidence: Parameters<typeof buildCompeteJudgePacket>[1],
	decisionSubjects: ReadonlyArray<RunGateSubjectRef>,
	judgePacket: ReturnType<typeof buildCompeteJudgePacket>,
) {
	const judgedPositions = scoreEval ? scoreEval.bestPositions : worktrees.map((_, p) => p);
	const judged = judgedPositions.map((p) => worktrees[p] as wt.CandidateWorktree);
	const judgeWorktrees = judged.map((w, idx) => ({ ...w, index: idx + 1 }));
	const judgeEvidence = judgedPositions.map((p) => candidateEvidence[p] as (typeof candidateEvidence)[number]);
	const judgeSubjects = judgedPositions.map((p) => decisionSubjects[p] as RunGateSubjectRef);
	const activeJudgePacket = scoreEval ? buildCompeteJudgePacket(judgeWorktrees, judgeEvidence) : judgePacket;
	const tiedTags = judged.map((w) => wt.competeCandidateTag(w.index, w.member)).join(", ");
	const tiePrefix = scoreEval
		? `tied on ${scoreEval.select.check}.${scoreEval.select.metric}=${scoreEval.bestValue} (candidates ${tiedTags}); `
		: "";
	return { judgedPositions, judgeWorktrees, judgeEvidence, judgeSubjects, activeJudgePacket, tiePrefix };
}

function ensureCandidateSeats(
	ref: LedgerBoardRef | null,
	worktrees: ReadonlyArray<wt.CandidateWorktree>,
	runs: ReadonlyArray<CompletedRun>,
	taskByStep: ReadonlyMap<string, string>,
	stepIds: ReadonlyArray<string>,
): void {
	if (!ref) return;
	const ledger = agentives.heldLedger(ref.ledger);
	const view = ledger?.collective(ref.collective);
	const fallback = view?.tasks[0]?.id;
	if (!ledger || !view || view.close !== undefined || !fallback) return;
	for (let i = 0; i < worktrees.length; i += 1) {
		const w = worktrees[i];
		const run = runs[i];
		if (!w || !run) continue;
		const member = `m${w.index}`;
		if (view.attempts.some((a) => a.member === member && a.run === run.receipt.runId)) continue;
		const task = taskByStep.get(stepIds[i] ?? "") ?? fallback;
		const { attempt } = agentives.assignSeat(ledger, { id: ref.ledger, collective: ref.collective, task, member, slot: w.index });
		agentives.joinSeat(ledger, ref.collective, {
			member,
			attempt,
			run: run.receipt.runId,
			agent: (run.receipt.agentId || "candidate").slice(0, 200),
			role: "candidate",
			host: (run.receipt.host?.id ?? "local").slice(0, 128),
			route: {
				connection: (run.receipt.connectionId ?? "default").slice(0, 200),
				model: (run.receipt.wireModelId ?? "default").slice(0, 200),
			},
			capabilities: { hostFacts: true, readBoard: false, propose: false, peerData: false, directive: false, abort: true },
		});
		agentives.endSeat(ledger, ref.collective, {
			member,
			attempt,
			run: run.receipt.runId,
			outcome: agentives.ledgerOutcomeOf(run.receipt.outcome ?? "failed"),
			...(run.receipt.outcomeDetail ? { evidence: run.receipt.outcomeDetail.slice(0, 400) } : {}),
		});
	}
}

export function competeErrorMessage(err: unknown): string {
	const msg = err instanceof Error ? err.message : String(err);
	return gitErrorOutput(err, "stderr").trim() === "" ? msg : `${gitFailureReason(err, msg)} (${msg.split("\n", 1)[0]})`;
}

async function releaseCompeteWorktrees(
	ownership: wt.CompeteGroupOwnership,
	winner: CompeteOutcome["winner"],
	worktrees: ReadonlyArray<wt.CandidateWorktree>,
	errors: unknown[],
): Promise<string[]> {
	const left: Array<string | null> = [];
	if (winner && !winner.applied) {
		try {
			const kept = wt.markCompeteGroupWinnerPreserved(ownership, winner.index, winner.member);
			for (const w of worktrees) {
				if (w.index === winner.index && w.member === winner.member) continue;
				try {
					left.push(await wt.removeCandidateWorktree(kept, w, true));
				} catch (e) {
					errors.push(e);
				}
			}
		} catch (e) {
			errors.push(e);
		}
	} else {
		try {
			left.push(await wt.cleanupCompeteGroup(ownership));
		} catch (e) {
			errors.push(e);
		}
	}
	return left.filter((w): w is string => w !== null);
}

function buildCandidateRequests(
	deps: RegisteredDispatchToolDeps,
	base: DispatchRequest,
	compete: DispatchCompeteSettings,
	group: string,
	root: string,
	baseline: string,
	teamSize: number,
	ownerId: string,
	worktrees: ReadonlyArray<wt.CandidateWorktree>,
	contest?: ContestRound,
): DispatchRequest[] {
	const teamTask = renderCompeteTeamMemberTask(base.task, teamSize);
	const task = contest?.record === undefined ? teamTask : `${teamTask}\n\n${contest.record}`;
	const roles = gateRuns.dispatchRoleFacts(deps);
	return worktrees.map((w, pos) => {
		const pinned = withResolvedPlanTaskPin(
			withRunRole(
				{
					...withCompeteCandidateRoute(base, compete.candidateRoutes, w.index),
					task,
					cwd: w.path,
					reservation: { ownerId, memberId: `candidate-${pos + 1}` },
					candidateWorktree: { root, path: w.path, base: baseline },
					...(teamSize > 1 && compete.select ? { submissionSelect: compete.select } : {}),
					protectedArtifactRemap: { sourceRoot: root, workerRoot: w.path },
					gate: {
						role: "candidate",
						group,
						cycle: w.index,
						...(contest?.pick === "vote" ? { blind: true as const } : {}),
						...(w.provenance ? { worktree: w.provenance } : {}),
					},
					...(contest?.pick === "none" ? {} : { competeStance: competeStanceFor(group, w.index) }),
					...(contest?.without?.skill && contest.without.candidate === w.index ? { withoutSkill: contest.without.skill } : {}),
				},
				roles,
			),
			compete.resolvedTasks?.find((t) => t.role === "candidate" && t.position === pos + 1),
		);
		if (contest) {
			const { resolvedVerification: _, ...coder } = pinned;
			return coder;
		}
		const checks = pinned.resolvedVerification ?? [];
		return checks.length ? { ...pinned, ...wt.candidateVerification(root, w, checks) } : pinned;
	});
}

function buildJudgeRequest(
	base: DispatchRequest,
	compete: DispatchCompeteSettings,
	group: string,
	root: string,
	ownerId: string,
	task: string,
	subjects: RunGateSubjectRef[],
): DispatchRequest {
	return withResolvedPlanTaskPin(
		{
			agentId: gateDeciderAgentId(compete.judge?.agent),
			...Object.fromEntries(JUDGE_COPY.filter((k) => base[k] !== undefined).map((k) => [k, base[k]])),
			executionRole: "judge",
			task,
			intent: gateRuns.judgeIntent(narrowDispatchIntentToReadOnly(base.intent ?? withDispatchIntentWriteRoots(undefined, []))),
			systemPrompt: JUDGE_GATE_PROMPT,
			readOnly: true,
			cwd: root,
			reservation: { ownerId, memberId: "judge-1" },
			gate: { role: "judge", group, cycle: 1, subjects },
			...(compete.judge?.route ? { route: compete.judge.route } : {}),
			...(compete.judge?.host ? { host: compete.judge.host } : {}),
			...(compete.judge?.hosts ? { hosts: [...compete.judge.hosts] } : {}),
		},
		compete.resolvedTasks?.find((t) => t.role === "judge"),
		{ pinTask: false },
	);
}

async function captureCandidates(
	deps: RegisteredDispatchToolDeps,
	base: DispatchRequest,
	group: string,
	root: string,
	worktrees: ReadonlyArray<wt.CandidateWorktree>,
	runs: ReadonlyArray<CompletedRun>,
	contest: ContestRound | undefined,
	signal: AbortSignal,
) {
	const gates = contest ? (base.resolvedVerification ?? []) : [];
	const outsideRoots = new Map<string, string[]>();
	const commits = new Map<string, string>();
	const stats: string[] = [];
	for (const [i, w] of worktrees.entries()) {
		const cand = runs[i];
		const receipt = cand?.receipt;
		const failed = receipt !== undefined && gateRuns.isPipelineStepFailure(receipt);
		const tag = wt.competeCandidateTag(w.index, w.member);
		let outsideNote = "";
		if (cand && cand.readOnly !== true) {
			const attr = deps.dispatch.observedRunWriteAttribution?.(cand.receipt.runId) ?? null;
			const recorded =
				!attr || (attr.downgrades ?? []).some((e) => e.reason === "incomplete_tool_telemetry") ? null : attr.recorded;
			const authored = extractStructuredCommitAuthorship(receipt?.output);
			const msg =
				taskWorktreeCommitMessage({ task: base.task, partial: failed, ...authored }) ??
				`pancode compete ${group} candidate ${tag}`;
			const mergeRoots = base.intent?.writeRoots?.length ? base.intent.writeRoots.map((p) => resolve(w.path, p)) : undefined;
			const agentId =
				cand.receipt.executionRole === "builder" || cand.receipt.executionRole === "recovery" ? cand.receipt.agentId : undefined;
			const done = await wt.commitCandidateWork(w, msg, recorded, mergeRoots, agentId);
			commits.set(tag, done.accounted.commit);
			const left = leftUncommittedReport(done.leftUncommitted);
			if (left) cand.leftUncommitted = left;
			if (done.outsideRoots.length) {
				outsideRoots.set(tag, done.outsideRoots);
				const lbl = cand.receipt.hostVerification ? "outside write roots (uncommitted, verification stale)" : "outside write roots (uncommitted)";
				outsideNote = `; ${lbl}: ${formatOutsideRootsSummary(done.outsideRoots)}`;
			}
		}
		const commit = commits.get(tag);
		if (contest && cand && commit && !failed && gates.length) {
			const hv = await verifyCommitInCleanCheckout({
				root,
				commit,
				baseline: contest.tooling,
				checks: gates,
				settings: readLayeredSettings(root).settings,
				runId: `${cand.receipt.runId}-gate-${commit.slice(0, 12)}`,
				signal,
			});
			if (hv) cand.receipt = { ...cand.receipt, hostVerification: hv };
		}
		const stat = worktreeBranchDiffStat(root, w.branch, contest?.start);
		stats.push(failed ? `builder failed (${stat}${outsideNote})` : `${stat}${outsideNote}`);
	}
	const candidateEvidence = runs.map((r, i) => ({
		receipt: r.receipt,
		resultPath: runResultPath(r.receipt),
		diff: worktrees[i] ? worktreeBranchDiff(root, worktrees[i].branch, contest?.start) : null,
	}));
	const preservedDiffs: PreservedCandidateDiff[] = [];
	for (let i = 0; i < runs.length; i += 1) {
		const w = worktrees[i];
		const r = runs[i];
		const d = candidateEvidence[i]?.diff;
		if (!w || !r || !d || d.stat === "no changes") continue;
		preservedDiffs.push({
			candidate: w.index,
			...(w.member !== undefined ? { member: w.member } : {}),
			runId: r.receipt.runId,
			ref: workspaceCheckpointRef("compete", `${group}:${wt.competeCandidateTag(w.index, w.member)}`),
			stat: d.stat,
			diff: truncateCandidateDiff(d.patch),
		});
	}
	return { stats, candidateEvidence, preservedDiffs, outsideRoots, commits };
}

async function recordRoundSubmissions(
	ref: LedgerBoardRef,
	worktrees: ReadonlyArray<wt.CandidateWorktree>,
	runs: ReadonlyArray<CompletedRun>,
	commits: ReadonlyMap<string, string>,
	root: string,
	baseline: string,
	protectedPaths: ReadonlyArray<string>,
	contest: ContestRound,
): Promise<void> {
	const attempts = agentives.heldLedger(ref.ledger)?.collective(ref.collective)?.attempts ?? [];
	for (const [pos, w] of worktrees.entries()) {
		const run = runs[pos];
		const commit = commits.get(wt.competeCandidateTag(w.index));
		const end = attempts.find((a) => a.run === run?.receipt.runId)?.end;
		if (!run || !commit || !end) continue;
		const facts = await agentives.submissionGitFacts(root, baseline, commit);
		if (!facts) continue;
		const fail = candidateGateFailure(w, run, [], root, protectedPaths, false, contest.start);
		const host = run.receipt.hostVerification;
		const summary = agentives.submissionCheckSummary(host);
		const gates =
			contest.pick === "improve"
				? host?.checks.filter((e) => e.exitCode !== 0).map((e) => e.check).join(",").slice(0, 128)
				: summary?.id;
		const check = fail === null ? summary : { id: gates || "candidate", status: "failed" as const };
		agentives.recordSubmission(
			{ ledger: ref.ledger, collective: ref.collective, member: `m${w.index}` },
			{ ...facts, commit, base: baseline, run: run.receipt.runId, end: end.entry, ...(check ? { check } : {}) },
		);
	}
}

async function applyWinnerBranch(input: {
	root: string;
	branch: string;
	baseline?: string | undefined;
	group: string;
	winnerRef: NonNullable<gateDecisions.GateDecisionArtifact["winner"]>;
	winnerDecision: DecisionEntry;
	authority: WinnerAuthority;
	planHash: string;
	gateTelemetry: TelemetryContext | undefined;
	winnerAgentId?: string | undefined;
}): Promise<
	| { ok: true; confirmation: DecisionEntry }
	| { ok: false; stage: "pre-confirm" | "merge" | "post-confirm"; reason: string; confirmation?: DecisionEntry | undefined }
> {
	const { root, branch, baseline, group, winnerRef, winnerDecision, authority, planHash, gateTelemetry } = input;
	const existing = gateDecisions
		.readGateDecisionArtifacts(group)
		.find(({ artifact: a }) => a.outcome === authority.outcome && a.confirmation?.id === winnerDecision.artifact.id);
	const writeConfirm = () =>
		gateDecisions.materializePendingGateDecision(
			gateDecisions.stagePendingGateDecision(
				{
					group,
					topology: "compete",
					cycle: 1,
					outcome: authority.outcome,
					subjects: [winnerRef.subject],
					winner: winnerRef,
					confirmation: { id: winnerDecision.artifact.id, digest: winnerDecision.artifact.integrity.digest },
					detail:
						authority.outcome === "operator-confirmed"
							? `operator confirmation ${authority.requestId} (${authority.requestedBy}) approved ${branch} under dispatch plan ${planHash}`
							: `yolo applied ${branch} under dispatch plan ${planHash}`,
				},
				{ ...(gateTelemetry ? { telemetry: gateTelemetry } : {}), resourceRoot: root },
			),
		);
	let confirmation = existing;
	if (authority.outcome === "operator-confirmed" && !confirmation) {
		try {
			confirmation = await writeConfirm();
		} catch (e) {
			return { ok: false, stage: "pre-confirm", reason: competeErrorMessage(e) };
		}
	}
	const already = wt.alreadyMergedLanding(root, branch, baseline);
	let landing = already?.landing;
	if (!already) {
		const merged = wt.mergeWinnerBranch(root, branch, input.winnerAgentId);
		if (!merged.ok) return { ok: false, stage: "merge", reason: merged.reason, confirmation };
		landing = merged.landing;
	}
	recordRunLanding(winnerRef.subject.runId, landing);
	if (authority.outcome === "yolo-applied" && !confirmation) {
		try {
			confirmation = await writeConfirm();
		} catch (e) {
			return { ok: false, stage: "post-confirm", reason: competeErrorMessage(e) };
		}
	}
	return confirmation ? { ok: true, confirmation } : { ok: false, stage: "post-confirm", reason: "missing confirmation" };
}

function renderCompeteBoard(ref: LedgerBoardRef | null, isolation: agentives.ContestIsolation, group: string): string | null {
	if (!ref) return null;
	const view = agentives.readCollective(ref.ledger, ref.collective);
	if (!view) return null;
	const teams =
		view.policy.root === group
			? agentives
					.foldLedger(agentives.readLedgerSource(ref.ledger).entries)
					.collectives.filter((c) => c.id !== view.id && c.policy.form === "peers" && c.policy.root === group)
			: [];
	return agentives.renderCollectiveBoard(view, isolation, teams);
}

function recordCompeteVerdict(
	ref: LedgerBoardRef | null,
	outcome: "winner" | "no-winner" | "exhausted",
	decisionId: string,
	packet: string,
	winner?: NonNullable<gateDecisions.GateDecisionArtifact["winner"]>,
	verdictScores?: ReadonlyArray<RunGateSubjectScore & { slot: number; member?: number }>,
): string | null {
	if (!ref) return null;
	const scores = verdictScores?.length
		? verdictScores.slice(0, LEDGER_VERDICT_MAX_SCORES).map((e) => ({
				member: `m${e.slot}`,
				...(e.member !== undefined ? { teamMember: e.member } : {}),
				check: e.check.slice(0, 256),
				metric: e.metric.slice(0, 200),
				value: e.value,
				receipt: toDigest64(e.receipt, `${e.slot}:${e.member ?? 0}:${e.check}:${e.metric}:${e.value}`),
			}))
		: undefined;
	return agentives.recordVerdict(ref, {
		outcome,
		cycle: 1,
		decision: decisionId.slice(0, 200),
		packet: toDigest64(packet, decisionId),
		...(outcome === "winner" && winner ? { winner: `m${winner.index}` } : {}),
		...(outcome === "winner" && winner?.member !== undefined ? { winnerMember: winner.member } : {}),
		...(scores ? { scores } : {}),
	});
}

async function openSlotTeams(
	ledgerId: string,
	origin: string,
	group: string,
	input: CompeteInput,
	isolation: agentives.ContestIsolation,
): Promise<Map<number, agentives.PeerCollective>> {
	const teams = new Map<number, agentives.PeerCollective>();
	const teamSize = input.compete.team ?? 1;
	if (teamSize <= 1) return teams;
	const lim = envelopeLimitsFor(input.envelope, Date.now());
	const count = Math.max(1, input.compete.candidates);
	const teamLimits = lim && {
		...(lim.deadlineAt !== undefined ? { deadlineAt: lim.deadlineAt } : {}),
		...(lim.tokens !== undefined ? { tokens: Math.floor(lim.tokens / count) } : {}),
		...(lim.runs !== undefined ? { runs: Math.floor(lim.runs / count) } : {}),
	};
	for (let slot = 1; slot <= input.compete.candidates; slot += 1) {
		teams.set(
			slot,
			await agentives.openPeerCollective({
				ledger: ledgerId,
				origin: `${origin}:slot-${slot}`,
				root: group,
				...(input.base.plan?.hash ? { plan: input.base.plan.hash } : {}),
				isolation,
				...(teamLimits ? { envelope: teamLimits } : {}),
				tasks: Array.from({ length: teamSize }, (_, m) => ({
					title: `${input.base.task} (slot ${slot} member ${m + 1})`,
					brief: input.base.task,
					...(input.base.intent?.writeRoots ? { writes: input.base.intent.writeRoots } : {}),
				})),
			}),
		);
	}
	return teams;
}

async function prepareCompeteSession(input: CompeteInput) {
	const { deps, base, compete, autonomy, timeoutMs, signal, gateTelemetry, sessionId, envelope, deadlineAt, contest } = input;
	const effectiveTimeoutMs =
		effectiveDispatchTimeoutMs(timeoutMs, envelope) ?? (deadlineAt !== undefined ? Math.max(0, deadlineAt - Date.now()) : undefined);
	const requestedRoot = base.cwd?.length ? base.cwd : process.cwd();
	if (!wt.isGitRepository(requestedRoot))
		throw new Error(`compete requires a git repository at ${requestedRoot}; scratch worktrees isolate the candidates`);
	if (signal?.aborted) throw new Error("compete dispatch aborted");
	const protectedPaths = [
		...(deps.dispatch.protectedArtifactState?.().artifacts.map((a) => a.path) ?? []),
		...(contest?.protectedPaths ?? []),
	];
	await wt.recoverCleanupReadyCompeteGroups(requestedRoot, { preserveAllActive: true });
	const teamSize = compete.team ?? 1;
	const ledgerId = contest?.id ?? sessionLedgerId(deps.dispatch, sessionId);
	const group = contest?.group ?? newGateGroupId("compete");
	const origin = `compete:${group}`;
	const configured: agentives.ContestIsolation = deps.getSandboxIsolation?.() ?? "unenforced";
	const headBase = git(requestedRoot, ["rev-parse", "--verify", `${contest?.start ?? "HEAD"}^{commit}`]);
	const ownership = wt.claimCompeteGroup(requestedRoot, group, headBase);
	const root = ownership.root;
	const baseline = ownership.baseline ?? headBase;
	const ownerId = input.reservationOwnerId ?? base.reservation?.ownerId ?? "";
	const decisions: DecisionEntry[] = [];
	const finalizationErrors: unknown[] = [];
	let teamCollectives = new Map<number, agentives.PeerCollective>();
	let released = false;
	let teamsClosed = false;
	const closeTeams = async (canceled: boolean) => {
		if (teamsClosed) return;
		teamsClosed = true;
		for (const team of teamCollectives.values()) {
			try {
				await agentives.closeCollective(team.ledger, team.collective, canceled);
			} catch (e) {
				finalizationErrors.push(e);
			}
		}
	};
	const worktrees: wt.CandidateWorktree[] = [];
	const worktreeByStep = new Map<string, wt.CandidateWorktree>();
	const members: ReadonlyArray<number | undefined> = teamSize > 1 ? Array.from({ length: teamSize }, (_, i) => i + 1) : [undefined];
	try {
		let pos = 0;
		for (let idx = 1; idx <= compete.candidates; idx += 1) {
			for (const member of members) {
				const stepId = `candidate-${++pos}`;
				const w = wt.createCandidateWorktree(ownership, idx, baseline, member);
				worktrees.push(w);
				worktreeByStep.set(stepId, w);
				if (contest?.without?.candidate === idx) contest.without.removeFrom?.(w.path);
			}
		}
		teamCollectives = await openSlotTeams(ledgerId, origin, group, input, configured);
	} catch (e) {
		await closeTeams(true);
		await wt.cleanupCompeteGroup(ownership).catch(() => {});
		throw e;
	}

	const hasJudge = contest?.pick !== "vote" && contest?.pick !== "none";
	const placeholderJudge = "Judge the blinded compete candidates.";
	const requests: DispatchRequest[] = [
		...buildCandidateRequests(deps, base, compete, group, root, baseline, teamSize, ownerId, worktrees, contest),
		...(hasJudge
			? [buildJudgeRequest(base, compete, group, root, ownerId, placeholderJudge, worktrees.map((_, i) => ({ runId: `plan-candidate-${i + 1}`, digest: null })))]
			: []),
	];

	let collectiveRef: LedgerBoardRef | null = null;
	const taskByStep = new Map<string, string>();
	const liveCompleted = new Map<string, CompletedRun>();
	const refusedSteps = new Set<string>();
	const refusals: unknown[] = [];
	let winner: CompeteOutcome["winner"] = null;
	let scoreboard: CompeteScoreboard | undefined;
	let needsDecision: string | undefined;
	let preservedDiffs: PreservedCandidateDiff[] = [];
	let kept: CompeteOutcome["kept"];
	let others: string | undefined;
	let foldersLeft: string[] = [];
	let stopped = false;
	let decided = false;
	let captured: Awaited<ReturnType<typeof captureCandidates>> | undefined;
	let scoreEval: Awaited<ReturnType<typeof scoreCompeteCandidates>> = null;
	let activeWorktrees: wt.CandidateWorktree[] = [];
	let activeRuns: CompletedRun[] = [];
	let activeIds: string[] = [];
	let decisionSubjects: RunGateSubjectRef[] = [];
	let preparedJudge: (ReturnType<typeof competeJudgeTieInputs> & { renderedTask: string }) | undefined;
	let preJudgeResult: boolean | undefined;

	const recordVerdict = async (
		outcome: "winner" | "no-winner" | "exhausted",
		detail: string,
		packet: string,
		winnerRef?: NonNullable<gateDecisions.GateDecisionArtifact["winner"]>,
		judge?: { receipt: RunResult; pending?: gateDecisions.PendingGateDecisionHandle; subjects?: ReadonlyArray<RunGateSubjectRef> },
	) => {
		decided = true;
		const draft: gateDecisions.GateDecisionDraft = {
			group,
			topology: "compete",
			cycle: 1,
			outcome,
			subjects: [...(judge?.subjects ?? decisionSubjects)],
			...(judge ? { decider: gateRuns.subjectRef(judge.receipt), correlation: competeCorrelation(activeRuns, judge.receipt) } : {}),
			...(winnerRef ? { winner: winnerRef } : {}),
			detail,
		};
		const recorded = judge?.pending
			? await gateDecisions.finalizePendingGateDecision(judge.pending, draft)
			: await gateDecisions.materializePendingGateDecision(
					gateDecisions.stagePendingGateDecision(draft, { ...(gateTelemetry ? { telemetry: gateTelemetry } : {}), resourceRoot: root }),
				);
		decisions.push(recorded);
		const verdictId = recordCompeteVerdict(collectiveRef, outcome, recorded.artifact.id, packet, winnerRef, scoreEval?.verdictScores);
		return { recorded, verdictId };
	};

	const landWinner = async (
		pickedWt: wt.CandidateWorktree,
		subject: RunGateSubjectRef,
		detail: string,
		packet: string,
		judge?: { receipt: RunResult; pending?: gateDecisions.PendingGateDecisionHandle; subjects?: ReadonlyArray<RunGateSubjectRef> },
	) => {
		const { index: pick, member, branch } = pickedWt;
		const id = { index: pick, ...(member !== undefined ? { member } : {}), branch };
		const winnerRef = { ...id, subject };
		const { recorded, verdictId } = await recordVerdict("winner", detail, packet, winnerRef, judge);
		winner = { ...id, applied: false };
		const pos = activeWorktrees.indexOf(pickedWt);
		if (contest) {
			const gain = scoreEval?.gains.get(pos);
			const commit = captured?.commits.get(wt.competeCandidateTag(pick, member)) ?? git(root, ["rev-parse", branch]);
			kept = { commit, ...(gain ? { gain } : {}) };
			if (contest.pick === "improve" && scoreEval) others = formatGains(scoreEval);
			return;
		}
		if (autonomy !== "yolo") return;
		const wRun = activeRuns[pos];
		const winnerAgentId =
			wRun && wRun.readOnly !== true && (wRun.receipt.executionRole === "builder" || wRun.receipt.executionRole === "recovery")
				? wRun.receipt.agentId
				: undefined;
		const applied = await applyWinnerBranch({
			root,
			branch,
			baseline,
			group,
			winnerRef,
			winnerDecision: recorded,
			authority: { outcome: "yolo-applied" },
			planHash: base.plan?.hash ?? "unavailable",
			gateTelemetry,
			winnerAgentId,
		});
		if (!applied.ok) {
			if (applied.stage === "merge") {
				needsDecision = `winner candidate ${wt.competeCandidateTag(pick, member)} merge was refused (${applied.reason}); its branch ${branch} is preserved`;
				return;
			}
			throw new Error(`winner ${branch} merged but yolo application evidence failed: ${applied.reason}; branch preserved for recovery`);
		}
		decisions.push(applied.confirmation);
		if (verdictId && collectiveRef) agentives.recordDecision(collectiveRef, verdictId, "apply");
		winner = { ...id, applied: true };
	};

	const settleJudge = async (judgeRun: CompletedRun) => {
		if (!preparedJudge) return;
		const { judgedPositions, judgeWorktrees, judgeSubjects, activeJudgePacket, tiePrefix } = preparedJudge;
		const jr = judgeRun.receipt;
		const jRef = { receipt: jr, subjects: judgeSubjects, ...(judgeRun.pendingGate ? { pending: judgeRun.pendingGate } : {}) };
		const fail = async (detail: string, why: string, outcome: "no-winner" | "exhausted" = "no-winner") => {
			await recordVerdict(outcome, `${tiePrefix}${detail}`, activeJudgePacket.digest, undefined, jRef);
			needsDecision = why;
		};
		if (gateRuns.isPipelineStepFailure(jr)) {
			if (gateDecisions.reviewerInspectionOf(jr).obligationUnmet) {
				const reason = jr.outcomeDetail ?? "obligation cited-evidence unmet";
				return fail(reason, `compete gate exhausted: judge run ${jr.runId} ${reason}; candidate worktrees were cleaned, their run records remain; the operator decides`, "exhausted");
			}
			const why = gateRuns.pipelineFailureReason(jr);
			return fail(`judge ended ${why}`, `judge run ${jr.runId} ended ${why}; candidate worktrees were cleaned, their run records remain; re-run compete or build directly`);
		}
		const judged = gateDecisions.parseCompeteGateResult(gateRuns.normalizedAssistantText(judgeRun.summary), judgeWorktrees.length);
		if (!judged.ok) return fail(judged.reason, `${judged.reason}; candidate worktrees were cleaned, their run records remain; re-run compete or build directly`);
		const pos = judgedPositions[judged.result.winner - 1];
		const pickedWt = pos !== undefined ? activeWorktrees[pos] : undefined;
		const pickedRun = pos !== undefined ? activeRuns[pos] : undefined;
		if (!pickedWt || !pickedRun)
			return fail(`judge picked failed or missing candidate ${judged.result.winner}`, `judge picked candidate ${judged.result.winner}, whose builder failed; the operator decides`);
		const tag = wt.competeCandidateTag(pickedWt.index, pickedWt.member);
		const gateFail = candidateGateFailure(pickedWt, pickedRun, captured?.outsideRoots.get(tag) ?? [], root, protectedPaths, scoreEval !== null, contest?.start);
		if (gateFail) return fail(`judge picked candidate ${tag}: ${gateFail}`, `judge picked candidate ${tag} (${gateFail}); the operator decides`);
		const entry = scoreboard?.entries.find((e) => e.candidate === pickedWt.index && e.member === pickedWt.member);
		if (entry) entry.winner = true;
		const cites = gateDecisions.verdictCitesDetail(judged.result.checks);
		await landWinner(pickedWt, decisionSubjects[pos as number] ?? gateRuns.subjectRef(pickedRun.receipt), tiePrefix ? `${tiePrefix}judge resolved: ${cites}` : cites, activeJudgePacket.digest, jRef);
	};

	const captureAll = async (stepSignal: AbortSignal) => {
		if (captured) return captured;
		activeWorktrees = [];
		activeRuns = [];
		activeIds = [];
		for (let i = 0; i < worktrees.length; i += 1) {
			const id = `candidate-${i + 1}`;
			if (refusedSteps.has(id)) continue;
			const run = liveCompleted.get(id);
			if (!run) continue;
			activeWorktrees.push(worktrees[i] as wt.CandidateWorktree);
			activeRuns.push(run);
			activeIds.push(id);
		}
		if (refusals.length > 0 && activeRuns.every((r) => gateRuns.isPipelineStepFailure(r.receipt)))
			throw new Error(`compete candidate admission failed: ${refusals.map(competeErrorMessage).join("; ")}`);
		ensureCandidateSeats(collectiveRef, activeWorktrees, activeRuns, taskByStep, activeIds);
		captured = await captureCandidates(deps, base, group, root, activeWorktrees, activeRuns, contest, stepSignal);
		preservedDiffs = captured.preservedDiffs;
		if (contest && collectiveRef)
			await recordRoundSubmissions(collectiveRef, activeWorktrees, activeRuns, captured.commits, root, baseline, protectedPaths, contest);
		return captured;
	};

	const finalizeWorktrees = async () => {
		if (released) return foldersLeft;
		released = true;
		if (ownership) foldersLeft = await releaseCompeteWorktrees(ownership, contest ? null : winner, worktrees, finalizationErrors);
		return foldersLeft;
	};

	const launchInput: DispatchPlanLaunchInput = {
		deps,
		requests,
		mode: "compete",
		sessionId,
		ledgerId,
		ledgerSettle: {
			kind: "winner",
			confirm: autonomy === "yolo" || contest !== undefined ? "policy" : "operator",
			...(compete.select ? { select: "score" as const } : {}),
		},
		...(teamSize > 1 ? { ledgerRoot: group } : {}),
		origin,
		reservationOwnerId: ownerId || undefined,
		timeoutMs: effectiveTimeoutMs,
		signal,
		envelope,
		onUpdate: input.onUpdate,
		hooks: {
			stepSeat: (step) => {
				const w = worktreeByStep.get(step.id);
				return w ? { member: `m${w.index}`, slot: w.index } : undefined;
			},
			onCollectiveOpened: (h) => {
				collectiveRef = { ledger: h.ledgerId, collective: h.collectiveId };
			},
			onLedgerUnavailable: () => {
				if (contest) throw new Error(`contest ${contest.id}: its ledger takes no more rounds`);
			},
			onAdmitted: (_s, adm) => {
				if (!ownership) throw new Error(`compete ${group} has no active ownership claim`);
				wt.registerCompeteGroupRun(ownership, adm);
			},
			onRunSettled: (_s, runId) => {
				if (ownership) wt.settleCompeteGroupRun(ownership, runId);
				contest?.onSettled();
			},
			onAdmissionError: (step, err) => {
				if (!contest || step.executionRole === "judge" || signal?.aborted) return false;
				const w = worktreeByStep.get(step.id);
				if (!contest.admission.aborted || !isAdmissionCancellation(err)) {
					refusals.push(err);
					contest.onRefused(w ? `candidate ${wt.competeCandidateTag(w.index, w.member)}` : step.id, competeErrorMessage(err));
				}
				refusedSteps.add(step.id);
				return true;
			},
			prepareOptions: (step) =>
				contest
					? {
							...(step.executionRole !== "judge" ? { signal: contest.admission } : {}),
							...(deadlineAt !== undefined ? { deadlineAt } : {}),
						}
					: undefined,
			prepareStep: (step, req, _h, _d, restarted) => {
				if (step.id === "judge-1") {
					if (!preparedJudge) throw new Error(`compete: judge packet not ready for ${group}`);
					const task = req.task === placeholderJudge ? preparedJudge.renderedTask : `${preparedJudge.renderedTask}\n\n${req.task}`;
					return {
						...req,
						task,
						gate: { role: "judge", group, cycle: 1, subjects: preparedJudge.judgeSubjects, packet: packetProvenance(preparedJudge.activeJudgePacket) },
					};
				}
				const w = worktreeByStep.get(step.id);
				if (w && restarted && ownership) wt.createCandidateWorktree(ownership, w.index, baseline, w.member, { reset: true });
				const team = w?.member !== undefined ? teamCollectives.get(w.index) : undefined;
				const task = team?.tasks[(w?.member ?? 1) - 1];
				return team && task ? { ...req, ledger: { id: team.ledger, collective: team.collective, task, slot: w!.index } } : req;
			},
			stageOutput: (req, sum) =>
				req.gate?.role === "judge" && !signal?.aborted
					? gateDecisions.stagePendingGateOutput({
							...(gateTelemetry ? { telemetry: gateTelemetry } : {}),
							group,
							topology: "compete",
							cycle: 1,
							subjects: req.gate.subjects ?? [],
							deciderRunId: sum.terminalAttemptRunId,
							finalOutput: gateRuns.normalizedAssistantText(sum),
							resourceRoot: root,
						})
					: undefined,
			async shouldRunStep(step, _res, stepSignal) {
				if (step.id !== "judge-1") return true;
				if (preJudgeResult !== undefined) return preJudgeResult;
				if (stepSignal.aborted || (contest && deadlineAt !== undefined && Date.now() >= deadlineAt)) {
					stopped = true;
					return (preJudgeResult = false);
				}
				const cap = await captureAll(stepSignal);
				if (stepSignal.aborted) {
					stopped = true;
					return (preJudgeResult = false);
				}
				const judgePacket = buildCompeteJudgePacket(activeWorktrees.map((w, i) => ({ ...w, index: i + 1 })), cap.candidateEvidence);
				decisionSubjects = activeRuns.map((r) => gateRuns.subjectRef(r.receipt));
				const noWin = async (detail: string) => {
					await recordVerdict("no-winner", detail, judgePacket.digest);
					needsDecision = detail;
					return (preJudgeResult = false);
				};
				if (!activeRuns.length || activeRuns.every((r) => gateRuns.isPipelineStepFailure(r.receipt)))
					return noWin(contest ? "no coder finished a change" : "every candidate builder failed; nothing to judge");
				if (compete.select) {
					scoreEval = await scoreCompeteCandidates(
						compete.select,
						activeWorktrees,
						activeRuns,
						{ root, baseline, protectedPaths, outsideRoots: cap.outsideRoots, commits: cap.commits, contest },
						stepSignal,
					);
					if (!scoreEval || stepSignal.aborted) {
						stopped = true;
						return (preJudgeResult = false);
					}
					scoreboard = scoreEval.scoreboard;
					decisionSubjects = scoreEval.subjects;
					if (scoreEval.bestPositions.length === 0)
						return noWin(contest?.pick === "improve" ? formatGains(scoreEval) : "no candidate survived gate and score measurement");
					if (scoreEval.bestPositions.length === 1) {
						const best = scoreEval.bestPositions[0] as number;
						const subj = decisionSubjects[best] as RunGateSubjectRef;
						await landWinner(
							activeWorktrees[best] as wt.CandidateWorktree,
							subj,
							`selected by score ${scoreEval.select.check}.${scoreEval.select.metric}=${subj.score?.value} (${scoreEval.select.direction})`,
							judgePacket.digest,
						);
						return (preJudgeResult = false);
					}
					if (scoreEval.bestPositions.length > COMPETE_MAX_CANDIDATES)
						return noWin(`${scoreEval.bestPositions.length} candidates tied on ${scoreEval.select.check}.${scoreEval.select.metric}=${scoreEval.bestValue}, exceeding the judge limit of ${COMPETE_MAX_CANDIDATES}; the operator decides`);
				}
				const tie = competeJudgeTieInputs(scoreEval, activeWorktrees, cap.candidateEvidence, decisionSubjects, judgePacket);
				preparedJudge = {
					...tie,
					renderedTask: renderCompeteJudgeTask(
						base.task,
						tie.judgeWorktrees,
						tie.judgedPositions.map((p) => cap.stats[p] ?? "unavailable"),
						tie.judgeEvidence,
						competePresentationOrder(group, tie.judgeWorktrees.length),
					),
				};
				return (preJudgeResult = true);
			},
			async onStepSettled(step, run, seat) {
				if (seat?.task) taskByStep.set(step.id, seat.task);
				liveCompleted.set(step.id, run);
				if (step.id !== "judge-1") return;
				if (signal?.aborted || stopped) {
					if (run.pendingGate) {
						await gateDecisions
							.finalizePendingGateDecision(run.pendingGate, {
								group,
								topology: "compete",
								cycle: 1,
								outcome: "no-winner",
								subjects: preparedJudge?.judgeSubjects ?? decisionSubjects,
								decider: gateRuns.subjectRef(run.receipt),
								correlation: competeCorrelation(activeRuns, run.receipt),
								detail: "compete dispatch stopped",
							})
							.catch(() => {});
					}
					return;
				}
				await settleJudge(run);
			},
			async beforeCollectiveClose(ref) {
				collectiveRef ??= ref;
				const aborted = stopped || signal?.aborted === true;
				try {
					if (!aborted && !hasJudge && !captured) {
						const cap = await captureAll(new AbortController().signal);
						if (activeRuns.every((r) => gateRuns.isPipelineStepFailure(r.receipt))) {
							decisionSubjects = activeRuns.map((r) => gateRuns.subjectRef(r.receipt));
							const pkt = buildCompeteJudgePacket(activeWorktrees.map((w, i) => ({ ...w, index: i + 1 })), cap.candidateEvidence);
							await recordVerdict("no-winner", "no coder finished a change", pkt.digest);
							needsDecision = "no coder finished a change";
						}
					} else if (!aborted && hasJudge && !decided && preJudgeResult === true) {
						needsDecision = "judge was canceled; the operator decides";
						await recordVerdict("no-winner", needsDecision, preparedJudge?.activeJudgePacket.digest ?? sha256Hex(group));
					}
				} finally {
					await closeTeams(aborted);
					await finalizeWorktrees();
				}
				return undefined;
			},
		},
	};

	return {
		launchInput,
		finalizationErrors,
		cleanup: async (aborted: boolean) => {
			await closeTeams(aborted);
			await finalizeWorktrees();
		},
		buildOutcome: (launch: ReturnType<typeof launchDispatchPlan>): CompeteOutcome => {
			const isStopped = stopped || launch.expired() || signal?.aborted === true;
			const allRuns = launch.stepIds().flatMap((id) => {
				const r = liveCompleted.get(id);
				return r ? [r] : [];
			});
			const observed = agentives.contestIsolationOf(allRuns.filter((r) => r.receipt.gate?.role === "candidate").map((r) => ({ sandbox: r.receipt.safety?.sandbox })));
			const isolation: agentives.ContestIsolation = deps.getSandboxIsolation && configured !== "enforced" ? "unenforced" : observed;
			const board = renderCompeteBoard(launch.collective() ?? collectiveRef, isolation, group);
			if (isStopped) {
				return {
					stopped: true,
					runs: allRuns,
					decisions,
					group,
					winner: null,
					isolation,
					board,
					needsDecision: signal?.aborted ? "compete dispatch aborted" : `compete dispatch timed out after ${effectiveTimeoutMs ?? 0}ms`,
					foldersLeft,
				};
			}
			return {
				runs: allRuns,
				decisions,
				group,
				winner,
				isolation,
				board,
				...(scoreboard ? { scoreboard } : {}),
				...(needsDecision ? { needsDecision } : {}),
				...(winner === null && preservedDiffs.length ? { preservedDiffs } : {}),
				...(kept ? { kept } : {}),
				...(others ? { others } : {}),
				foldersLeft,
			};
		},
	};
}

export async function runCompete(input: CompeteInput): Promise<CompeteOutcome> {
	const session = await prepareCompeteSession(input);
	let primaryError: unknown = null;
	let launch: ReturnType<typeof launchDispatchPlan> | undefined;
	try {
		launch = launchDispatchPlan(session.launchInput, false);
		await waitDispatchPlan(input.deps, launch, { background: input.background, operatorMail: input.operatorMail });
	} catch (err) {
		primaryError = err;
	}
	if (primaryError instanceof Error && primaryError.name === "DispatchBackgroundedError") throw primaryError;
	await session.cleanup(primaryError !== null || input.signal?.aborted === true);
	if (session.finalizationErrors.length > 0) {
		const suffix = [...new Set(session.finalizationErrors)].map(competeErrorMessage).join("; ");
		throw new Error(
			primaryError !== null
				? `${competeErrorMessage(primaryError)}; compete finalization also failed: ${suffix}`
				: `compete finalization failed: ${suffix}`,
		);
	}
	if (primaryError !== null) throw primaryError;
	if (!launch) throw new Error("compete lifecycle produced no outcome");
	return session.buildOutcome(launch);
}

export async function runCompeteDetached(input: CompeteInput): Promise<ToolResult> {
	const session = await prepareCompeteSession(input);
	try {
		return await runDetached(session.launchInput);
	} catch (err) {
		await session.cleanup(true);
		throw err;
	}
}

export async function runApplyWinner(
	input: { branch: string; cwd: string },
	planHash: string,
	authority: WinnerAuthority | null,
	gateTelemetry: TelemetryContext | undefined,
	protectedPaths: ReadonlyArray<string>,
): Promise<ToolResult> {
	if (!authority)
		return { kind: "error", message: "dispatch: apply_winner requires a registry-authenticated operator approval or yolo authority" };
	const { branch, cwd: root } = input;
	const parsed = wt.parseCompeteBranch(branch);
	if (!parsed)
		return { kind: "error", message: "dispatch: apply_winner.branch must be a pancode/compete/<group>/<n> or <slot>.<member> branch" };
	const { group, index: winnerIndex, member: winnerMember } = parsed;
	if (!wt.isGitRepository(root)) return { kind: "error", message: `dispatch: apply_winner requires a git repository at ${root}` };
	await wt.recoverCleanupReadyCompeteGroups(root, { preserveAllActive: true });
	const ownership = wt.loadCompeteGroup(root, group);
	if (!ownership)
		return { kind: "error", message: `dispatch: winner branch ${branch} has no matching compete ownership manifest; refusing to merge or delete unproven state` };
	if (ownership.state !== "winner-preserved" || ownership.winnerIndex !== winnerIndex || ownership.winnerMember !== winnerMember)
		return { kind: "error", message: `dispatch: winner branch ${branch} does not match the preserved winner recorded for compete group ${group}` };
	const winnerDecision = gateDecisions
		.readGateDecisionArtifacts(group)
		.filter((e) => e.artifact.outcome === "winner" && e.artifact.winner?.index === winnerIndex && e.artifact.winner.member === winnerMember && e.artifact.winner.branch === branch)
		.sort((a, b) => a.artifact.createdAt.localeCompare(b.artifact.createdAt) || a.artifact.id.localeCompare(b.artifact.id))
		.at(-1);
	if (!winnerDecision?.artifact.winner)
		return { kind: "error", message: `dispatch: winner branch ${branch} has no integrity-valid judge decision; refusing an unauditable confirmation` };
	const protectedChanges = protectedPathsChangedByWorktreeBranch(root, branch, protectedPaths);
	if (protectedChanges.length)
		return { kind: "error", message: `dispatch: winner branch ${branch} changes protected artifact(s) and cannot be merged: ${protectedChanges.join(", ")}` };
	const applied = await applyWinnerBranch({
		root: ownership.root,
		branch,
		baseline: ownership.baseline,
		group,
		winnerRef: winnerDecision.artifact.winner,
		winnerDecision,
		authority,
		planHash,
		gateTelemetry,
	});
	if (!applied.ok) {
		if (applied.stage === "pre-confirm")
			return { kind: "error", message: `dispatch: could not persist operator confirmation for ${branch}: ${applied.reason}` };
		if (applied.stage === "merge") {
			return {
				kind: "error",
				message: `dispatch: merge of winner branch ${branch} was refused: ${applied.reason}; the branch is preserved`,
				...(applied.confirmation ? { details: { confirmationPath: applied.confirmation.path, confirmationId: applied.confirmation.artifact.id } } : {}),
			};
		}
		return {
			kind: "error",
			message: `dispatch: winner branch ${branch} was merged, but yolo application evidence failed: ${applied.reason}; branch is preserved for recovery`,
			details: { mode: "apply_winner", branch, group, applied: true, evidencePending: true },
		};
	}
	const { confirmation } = applied;
	let left: string | null;
	try {
		left = await wt.cleanupCompeteGroup(ownership);
	} catch (err) {
		return {
			kind: "error",
			message: `dispatch: winner branch ${branch} was merged, but compete cleanup failed: ${competeErrorMessage(err)}`,
			details: { mode: "apply_winner", branch, group, applied: true, cleanupPending: true, confirmationPath: confirmation.path, confirmationId: confirmation.artifact.id },
		};
	}
	return {
		kind: "ok",
		output: `winner ${branch} merged into the current branch; compete group ${group} scratch cleaned up; candidate states remain under refs/pancode/compete/ (list with git for-each-ref)${left ? `\n${left}` : ""}`,
		details: { mode: "apply_winner", branch, group, confirmationPath: confirmation.path, confirmationId: confirmation.artifact.id },
	};
}

export function competeResult(
	deps: DispatchToolDeps,
	outcome: CompeteOutcome,
	autonomy: AutonomyLevel,
	maxOutputBytes: number,
	form: DispatchResultForm,
): ToolResult {
	const body = formatDispatchOutput("compete", outcome.runs, maxOutputBytes, null, form, deps.dispatch.agentTraits?.bind(deps.dispatch));
	const details: ToolResultDetails = {
		...dispatchDetails(deps, "compete", outcome.runs),
		compete: {
			group: outcome.group,
			winner: outcome.winner,
			isolation: outcome.isolation,
			...(outcome.board ? { board: outcome.board } : {}),
			...(outcome.scoreboard ? { scoreboard: outcome.scoreboard } : {}),
			decisions: outcome.decisions.map(({ artifact, path }) => ({ id: artifact.id, outcome: artifact.outcome, path, digest: artifact.integrity.digest })),
			...(outcome.needsDecision ? { needsDecision: outcome.needsDecision } : {}),
			...(outcome.preservedDiffs?.length ? { preservedDiffs: outcome.preservedDiffs } : {}),
		},
	};
	const iso = outcome.isolation === "unenforced" ? "\nisolation: unenforced (sandbox off or unavailable)" : "";
	const note = [...(outcome.scoreboard ? [formatScoreboard(outcome.scoreboard)] : []), ...(outcome.foldersLeft ?? [])].map((n) => `\n${n}`).join("");
	const lbl = (w: NonNullable<CompeteOutcome["winner"]>) =>
		`candidate ${wt.competeCandidateTag(w.index, w.member)}${w.member !== undefined ? ` (team ${w.index}, member ${w.member})` : ""}`;
	if (outcome.winner?.applied) {
		return {
			kind: "ok",
			output: `compete winner ${lbl(outcome.winner)} applied (branch ${outcome.winner.branch} merged); candidate states remain under refs/pancode/compete/ (list with git for-each-ref)${iso}${note}\n\n${body}`,
			details,
		};
	}
	if (outcome.winner && outcome.needsDecision === undefined) {
		return {
			kind: "ok",
			output: `compete winner: ${lbl(outcome.winner)} (branch ${outcome.winner.branch}), preserved for confirmation at autonomy ${autonomy}\nApply it with dispatch apply_winner={branch: "${outcome.winner.branch}"}; the approval prompt is the winner confirmation. Losing candidate states remain under refs/pancode/compete/; list them with git for-each-ref.${iso}${note}\n\n${body}`,
			details,
		};
	}
	return {
		kind: "error",
		message: `dispatch: compete needs an operator decision: ${outcome.needsDecision ?? "no winner"}${iso}${note}${formatPreservedCandidateDiffs(outcome.preservedDiffs ?? [])}\n\n${body}`,
		details,
	};
}
