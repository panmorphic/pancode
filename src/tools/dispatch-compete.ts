// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { sha256Hex } from "../core/hash.js";
import { readLayeredSettings } from "../core/settings-layers.js";
import type { TelemetryContext } from "../core/telemetry/context.js";
import type { TurnConstraints } from "../core/turn-constraints.js";
import * as ag from "../domains/agentives/index.js";
import type { LedgerBoardRef } from "../domains/dispatch/agent-ledger.js";
import type { DispatchPreparationOptions, DispatchRequest, DispatchSelectRule } from "../domains/dispatch/contract.js";
import { packetProvenance } from "../domains/dispatch/evidence-packet.js";
import { gateDeciderAgentId, withRunRole } from "../domains/dispatch/execution-role.js";
import type { ExecutionStepResult } from "../domains/dispatch/execution-scheduler.js";
import type { ResumableDispatchPlan } from "../domains/dispatch/fleet-resume.js";
import * as gd from "../domains/dispatch/gate-decisions.js";
import * as pr from "../domains/dispatch/gate-role-prompts.js";
import { narrowDispatchIntentToReadOnly, withDispatchIntentWriteRoots } from "../domains/dispatch/intent.js";
import * as measure from "../domains/dispatch/measure-commit.js";
import { recordRunLanding } from "../domains/dispatch/run-directory-records.js";
import { deleteDispatchPlan } from "../domains/dispatch/state.js";
import type { RunGateSubjectRef, RunGateSubjectScore, RunResult } from "../domains/dispatch/types.js";
import { workspaceCheckpointRef } from "../domains/dispatch/workspace-checkpoint.js";
import * as wt from "../domains/dispatch/worktree/compete-worktrees.js";
import { COMPETE_MAX_CANDIDATES } from "../domains/dispatch/worktree/compete-worktrees.js";
import * as bd from "../domains/dispatch/worktree/worktree-branch-diff.js";
import { git, gitErrorOutput, gitFailureReason } from "../domains/dispatch/worktree/worktree-git.js";
import type { AutonomyLevel } from "../lib/autonomy/autonomy.js";
import { buildCompeteJudgePacket, renderCompeteJudgeTask } from "./compete-judge-task.js";
import type { ContestUnit } from "./contest-unit.js";
import * as call from "./dispatch-call.js";
import * as detach from "./dispatch-detach.js";
import * as gr from "./dispatch-gate-runs.js";
import * as out from "./dispatch-output.js";
import * as plan from "./dispatch-plan.js";
import * as dt from "./dispatch-types.js";
import type { OperatorMailChannel } from "./registry/contract.js";
import type { ToolResult, ToolResultDetails } from "./tool-spec.js";
import * as pg from "./verify/paired-grade.js";

const DIFF_MAX = 16_384;
const CLEANED = "; candidate worktrees were cleaned, their run records remain; re-run compete or build directly";
const JCOPY = [
	"budget",
	"record",
	"turnConstraints",
	"plan",
	"parentToolCallId",
	"rootRequestOrigin",
	"decisionRefs",
] as const;
const JUDGE_STUB = "Judge the blinded compete candidates.";
const EMPTY_OUT: NonNullable<RunResult["output"]> = { state: "final", text: "", bytes: 0, truncated: false };

type Dec = { artifact: gd.GateDecisionArtifact; path: string };
type Auth = { outcome: "operator-confirmed"; requestId: string; requestedBy: string } | { outcome: "yolo-applied" };
type KeptDiff = { candidate: number; member?: number; runId: string; ref: string; stat: string; diff: string };
type ScoreRow = {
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
type Scoreboard = {
	check: string;
	metric: string;
	direction: "min" | "max";
	funnel: { produced: number; verified: number; tied: number };
	entries: ScoreRow[];
};
type Winner = { index: number; member?: number; branch: string; applied: boolean };
type Evidence = Array<Parameters<typeof buildCompeteJudgePacket>[0][number]>;
type Cand = Pick<
	RunResult,
	"runId" | "digest" | "agentId" | "connectionId" | "wireModelId" | "runtimeId" | "outcome" | "executionRole"
> & {
	exitCode: number | null;
	outcomeDetail?: string | null;
	host?: { id: string };
	output?: RunResult["output"];
	hostVerification?: RunResult["hostVerification"];
	resultPath: string | null;
	readOnly?: boolean;
	leftUncommitted?: out.CompletedRun["leftUncommitted"];
};
type CompeteOutcome = {
	runs: out.CompletedRun[];
	decisions: Dec[];
	group: string;
	winner: Winner | null;
	isolation: ag.ContestIsolation;
	board?: string | null;
	scoreboard?: Scoreboard;
	needsDecision?: string;
	preservedDiffs?: KeptDiff[];
	foldersLeft?: string[];
	stopped?: true;
	kept?: { commit: string; gain?: pg.PairedGain };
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
	deps: call.RegisteredDispatchToolDeps;
	base: DispatchRequest;
	compete: dt.DispatchCompeteSettings;
	autonomy: AutonomyLevel;
	timeoutMs?: number | undefined;
	signal?: AbortSignal | undefined;
	gateTelemetry?: TelemetryContext | undefined;
	sessionId?: string | null | undefined;
	turnId?: string | undefined;
	turnConstraints?: TurnConstraints | undefined;
	hostRun?: DispatchPreparationOptions["hostRun"] | undefined;
	reservationOwnerId?: string | undefined;
	background?: detach.BackgroundSwitch | undefined;
	onUpdate?: ((result: ToolResult) => void) | undefined;
	operatorMail?: OperatorMailChannel | undefined;
	envelope?: dt.DispatchEnvelopeSettings | undefined;
	deadlineAt?: number | undefined;
	resume?: ResumableDispatchPlan | undefined;
	detach?: boolean;
	onStarted?: (() => void) | undefined;
	contest?: ContestRound | undefined;
}
type JudgePrep = {
	pos: number[];
	subjects: RunGateSubjectRef[];
	pkt: ReturnType<typeof buildCompeteJudgePacket>;
	prefix: string;
	task: string;
};
type Candidate = wt.CandidateWorktree & { id: string; run: Cand; outside: string[]; commit?: string };
type RoundState = Omit<CompeteOutcome, "runs" | "isolation" | "board"> & {
	input: CompeteInput;
	root: string;
	baseline: string;
	prot: string[];
	byStep: ReadonlyMap<string, wt.CandidateWorktree>;
	colRef: LedgerBoardRef | null;
	completed: Map<string, out.CompletedRun>;
	replayed: ReadonlyMap<string, ExecutionStepResult> | undefined;
	refusals: unknown[];
	candidates: Candidate[];
	scEval: Awaited<ReturnType<typeof scoreCandidates>>;
	prepJudge?: JudgePrep;
};

const pathList = (r: NonNullable<ReturnType<typeof bd.leftUncommittedReport>>) =>
	`${r.paths.join(", ")}${r.count > r.paths.length ? `, +${r.count - r.paths.length} more` : ""}`;
const outsideText = (paths: ReadonlyArray<string>) => {
	const r = bd.leftUncommittedReport(paths);
	return r ? `${r.count} (${pathList(r)})` : "";
};
const clipDiff = (patch: string) => {
	if (Buffer.byteLength(patch, "utf8") <= DIFF_MAX) return patch;
	let cut = patch.slice(0, DIFF_MAX);
	while (Buffer.byteLength(cut, "utf8") > DIFF_MAX) cut = cut.slice(0, -128);
	return `${cut}\n... [truncated]`;
};

export function competeErrorMessage(err: unknown): string {
	const m = err instanceof Error ? err.message : String(err);
	return gitErrorOutput(err, "stderr").trim() === "" ? m : `${gitFailureReason(err, m)} (${m.split("\n", 1)[0]})`;
}

export function readGains(text: string): Map<number, { gain: pg.PairedGain; unconfirmed: boolean }> {
	const re = /(?:kept |; )?candidate (\d) ([+-][\d.]+)% \(95% ([+-][\d.]+)% to ([+-][\d.]+)%\)(, not confirmed)?/guy;
	return new Map(
		[...text.matchAll(re)].map(([, c, m, lo, hi, u]) => [
			Number(c),
			{ gain: { median: Number(m) / 100, low: Number(lo) / 100, high: Number(hi) / 100 }, unconfirmed: u !== undefined },
		]),
	);
}

function readCandidateRun(live?: out.CompletedRun, step?: ExecutionStepResult): Cand | undefined {
	if (live) {
		const { receipt, readOnly, leftUncommitted } = live;
		return { ...receipt, resultPath: gr.gateResultPath(receipt), ...(readOnly ? { readOnly } : {}), leftUncommitted };
	}
	if (!step) return undefined;
	const v = gr.readSealedGateRun(step.terminalRunId, step.runDigest);
	if (!v) throw new Error(`compete recovery: cannot verify sealed candidate run ${step.terminalRunId}`);
	const { settled, result } = v.record;
	const data = result?.state === "resolved" ? result.value : undefined;
	const o = data?.output;
	const hv = settled.hostVerification;
	const dhv = data?.hostVerification;
	if (settled.outcome === "succeeded" && (!data || (hv && !dhv)))
		throw new Error(`compete recovery: incomplete candidate evidence for ${v.runId}`);
	const checks = dhv?.checks.map(({ report: _, tree: _t, baseComparison: bc, evidenceRunId: _id, ...ch }) =>
		bc ? { ...ch, baseComparison: bc } : ch,
	);
	return {
		...v,
		executionRole: settled.executionRole,
		resultPath: gr.gateResultPath(v),
		...(o ? { output: { state: o.state, text: o.text, bytes: o.bytes, truncated: o.truncated } } : {}),
		...(hv && dhv && checks
			? { hostVerification: { status: hv.status, ...(dhv.reason ? { reason: dhv.reason } : {}), checks } }
			: {}),
	};
}

function correlation(cands: ReadonlyArray<Candidate>, decider: RunResult): gd.GateDecisionCorrelation {
	if (!cands.length) throw new Error("compete decision requires at least one candidate run record");
	const each = cands.map((c) => gr.gateCorrelationOf(c.run, decider));
	const any = (k: Exclude<keyof gd.GateDecisionCorrelation, "independent">) => each.some((e) => e[k]);
	return {
		agent: any("agent"),
		connection: any("connection"),
		modelFamily: any("modelFamily"),
		runtime: any("runtime"),
		host: any("host"),
		independent: each.every((e) => e.independent),
	};
}

function formatScoreboard({ check, metric, direction, funnel: f, entries }: Scoreboard): string {
	const head = `scoreboard (${check}.${metric}, direction=${direction}; produced=${f.produced}, verified=${f.verified}, tied=${f.tied}):`;
	const rows = entries.map((e) => {
		const lbl = wt.competeCandidateTag(e.candidate, e.member);
		if (e.status === "out") return `- candidate ${lbl} (${e.runId}): out (${e.reason ?? "ineligible"})`;
		const fl = [...(e.tied ? ["tied"] : []), ...(e.winner ? ["winner"] : [])];
		const rec = e.receipt ? ` [receipt ${e.receipt.slice(0, 12)}]` : "";
		return `- candidate ${lbl} (${e.runId}): ${e.value}${rec}${fl.length ? ` (${fl.join(", ")})` : ""}`;
	});
	return [head, ...rows].join("\n");
}

function formatKeptDiffs(kept: ReadonlyArray<KeptDiff>): string {
	if (!kept.length) return "";
	const lines = ["Preserved candidate diffs (inspect with `git show <ref>` or `git diff HEAD..<ref>`):"];
	for (const e of kept) {
		lines.push(`- candidate ${wt.competeCandidateTag(e.candidate, e.member)} (${e.runId}): ${e.stat} · ref ${e.ref}`);
		if (e.diff) lines.push("```diff", e.diff.trimEnd(), "```");
	}
	return `\n\n${lines.join("\n")}`;
}

function gateFail(
	w: wt.CandidateWorktree,
	c: Cand,
	outPaths: ReadonlyArray<string>,
	root: string,
	prot: ReadonlyArray<string>,
	scored: boolean,
	start?: string,
) {
	if (gr.isPipelineStepFailure(c)) return "builder failed";
	if (outPaths.length && (scored || (!start && c.hostVerification))) {
		const t = outsideText(outPaths);
		const stale = "; host verification ran on the wider worktree and is stale";
		return `changes outside write roots (${t})${scored ? "" : stale}`;
	}
	if (scored && c.leftUncommitted)
		return `left uncommitted changes (${c.leftUncommitted.count}: ${pathList(c.leftUncommitted)})`;
	if (c.hostVerification && c.hostVerification.status !== "verified")
		return `declared host checks did not pass (${c.hostVerification.status})`;
	const b = bd.protectedPathsChangedByWorktreeBranch(root, w.branch, prot, start);
	return b.length ? `changes protected artifact(s): ${b.join(", ")}` : null;
}

async function scoreCandidates(st: RoundState, select: DispatchSelectRule, signal: AbortSignal) {
	const {
		root,
		baseline,
		prot,
		candidates,
		input: { contest },
	} = st;
	const { check, metric, direction, resolved } = select;
	const improve = contest?.pick === "improve";
	const baseTree = git(root, ["rev-parse", `${baseline}^{tree}`]);
	const recs = candidates.map((w, pos) => {
		const c = w.run;
		const fail = gateFail(w, c, w.outside, root, prot, true, contest?.start);
		const commit = w.commit ?? git(root, ["rev-parse", "--verify", `${w.branch}^{commit}`]);
		const same = !fail && git(root, ["rev-parse", `${commit}^{tree}`]) === baseTree;
		const reason = fail ?? (same ? "candidate produced no changes relative to baseline" : "not measured");
		const entry: ScoreRow = {
			candidate: w.index,
			...(w.member !== undefined ? { member: w.member } : {}),
			runId: c.runId,
			status: "out",
			reason,
		};
		return { pos, w, commit, ok: !fail && !same, entry, subject: gr.subjectRef(c) as RunGateSubjectRef };
	});
	const eligible = recs.filter((r) => r.ok);
	const scored: Array<{ rec: (typeof recs)[number]; score: RunGateSubjectScore; gain?: pg.PairedGain }> = [];
	const cfg = {
		root,
		check: resolved,
		metric,
		baseline: contest?.tooling ?? baseline,
		settings: readLayeredSettings(root).settings,
		signal,
	};
	const paired = async (cs: ReadonlyArray<string>) => {
		const [base, ...rest] = await measure.measureCommitsInTurn({
			...cfg,
			commits: [baseline, ...cs],
			trials: contest?.trials ?? pg.PAIRED_TRIALS,
		});
		if (signal.aborted) return null;
		if (base?.ok !== true)
			throw new Error(`the round's start commit could not be measured: ${base?.reason ?? "no result"}`);
		return { base: base.values, rest };
	};
	if (eligible.length) {
		const turn = improve ? await paired(eligible.map((r) => r.commit)) : undefined;
		if (turn === null) return null;
		for (const [i, rec] of eligible.entries()) {
			if (signal.aborted) return null;
			const once =
				turn?.rest[i] ??
				(await measure.measureCommitInCleanCheckout({ ...cfg, commit: rec.commit }).then(
					(o) => (o.ok ? { ok: true as const, values: [o.value], receipt: o.receipt } : o),
					(e: unknown) => ({ ok: false as const, reason: competeErrorMessage(e) }),
				));
			if (signal.aborted) return null;
			if (!once.ok) {
				rec.entry.reason = `measure failed: ${once.reason}`;
				continue;
			}
			const score: RunGateSubjectScore = { check, metric, value: pg.median(once.values), receipt: once.receipt };
			rec.subject = { ...rec.subject, score };
			const { reason: _, ...tag } = rec.entry;
			rec.entry = { ...tag, status: "scored", value: score.value, receipt: score.receipt };
			scored.push({ rec, score, ...(turn ? { gain: pg.pairedGain(direction, turn.base, once.values) } : {}) });
		}
	}
	const bestValue = scored.length ? Math[direction](...scored.map((s) => s.score.value)) : null;
	let best = improve
		? scored
				.filter((s) => s.gain && pg.gainImproves(s.gain, contest?.minGain))
				.sort((a, b) => (b.gain?.median ?? 0) - (a.gain?.median ?? 0))
				.slice(0, 1)
		: scored.filter((s) => s.score.value === bestValue);
	const lead = improve ? best[0] : undefined;
	if (lead) {
		const sec = await paired([lead.rec.commit]);
		if (sec === null) return null;
		const ag2 = sec.rest[0];
		const g = ag2?.ok === true ? pg.pairedGain(direction, sec.base, ag2.values) : undefined;
		if (g && pg.gainImproves(g, contest?.minGain)) lead.gain = g;
		else {
			best = [];
			const why = g ? pg.formatGain(g) : ag2?.ok === false ? ag2.reason : "no result";
			lead.rec.entry.reason = `not confirmed when measured again: ${why}`;
		}
	}
	for (const { rec } of best) rec.entry[best.length === 1 ? "winner" : "tied"] = true;
	const funnel = { produced: candidates.length, verified: scored.length, tied: best.length > 1 ? best.length : 0 };
	const verdictScores = scored.map(({ rec: { w }, score }) => ({
		slot: w.index,
		...(w.member !== undefined ? { member: w.member } : {}),
		...score,
	}));
	const gains = new Map(scored.flatMap(({ rec, gain }) => (gain ? [[rec.pos, gain] as const] : [])));
	return {
		select,
		bestValue,
		subjects: recs.map((r) => r.subject),
		bestPositions: best.map(({ rec }) => rec.pos),
		verdictScores,
		gains,
		scoreboard: { check, metric, direction, funnel, entries: recs.map((r) => r.entry) },
	};
}

function formatGains(ev: NonNullable<Awaited<ReturnType<typeof scoreCandidates>>>): string {
	const rk = (e: { entry: ScoreRow; gain: pg.PairedGain | undefined }) => (e.gain ? (e.entry.reason ? 1 : 0) : 2);
	return ev.scoreboard.entries
		.map((entry, p) => ({ entry, gain: ev.gains.get(p) }))
		.filter(({ entry }) => !entry.winner)
		.sort((a, b) => rk(a) - rk(b))
		.map(({ entry: { candidate, reason }, gain }) =>
			gain
				? `candidate ${candidate} ${pg.formatGain(gain)}${reason ? `, ${reason}` : ""}`
				: `candidate ${candidate} out: ${reason ?? "ineligible"}`,
		)
		.join("; ");
}

function buildRequests(
	input: CompeteInput,
	group: string,
	root: string,
	baseline: string,
	ownerId: string,
	wts: ReadonlyArray<wt.CandidateWorktree>,
	hasJudge: boolean,
) {
	const { deps, base, compete, contest } = input;
	const team = compete.team ?? 1;
	const baseTask = pr.renderCompeteTeamMemberTask(base.task, team);
	const task = contest?.record === undefined ? baseTask : `${baseTask}\n\n${contest.record}`;
	const roles = gr.dispatchRoleFacts(deps);
	const cands = wts.map((w, pos) => {
		const gate = {
			role: "candidate" as const,
			group,
			cycle: w.index,
			...(contest?.pick === "vote" ? { blind: true as const } : {}),
			...(w.provenance ? { worktree: w.provenance } : {}),
		};
		const raw: DispatchRequest = {
			...plan.withCompeteCandidateRoute(base, compete.candidateRoutes, w.index),
			task,
			cwd: w.path,
			reservation: { ownerId, memberId: `candidate-${pos + 1}` },
			candidateWorktree: { root, path: w.path, base: baseline },
			...(team > 1 && compete.select ? { submissionSelect: compete.select } : {}),
			protectedArtifactRemap: { sourceRoot: root, workerRoot: w.path },
			gate,
			...(contest?.pick === "none" ? {} : { competeStance: pr.competeStanceFor(group, w.index) }),
			...(contest?.without?.skill && contest.without.candidate === w.index ? { withoutSkill: contest.without.skill } : {}),
		};
		const pin = compete.resolvedTasks?.find((t) => t.role === "candidate" && t.position === pos + 1);
		const pinned = plan.withResolvedPlanTaskPin(withRunRole(raw, roles), pin);
		if (contest) {
			const { resolvedVerification: _, ...coder } = pinned;
			return coder;
		}
		const checks = pinned.resolvedVerification ?? [];
		return checks.length ? { ...pinned, ...wt.candidateVerification(root, w, checks) } : pinned;
	});
	if (!hasJudge) return cands;
	const j = compete.judge;
	const copied = Object.fromEntries(JCOPY.filter((k) => base[k] !== undefined).map((k) => [k, base[k]]));
	const jIntent = gr.judgeIntent(
		narrowDispatchIntentToReadOnly(base.intent ?? withDispatchIntentWriteRoots(undefined, [])),
	);
	const jReq = plan.withResolvedPlanTaskPin(
		{
			agentId: gateDeciderAgentId(j?.agent),
			...copied,
			executionRole: "judge",
			task: JUDGE_STUB,
			systemPrompt: pr.JUDGE_GATE_PROMPT,
			readOnly: true,
			cwd: root,
			reservation: { ownerId, memberId: "judge-1" },
			intent: jIntent,
			gate: {
				role: "judge",
				group,
				cycle: 1,
				subjects: wts.map((_, i) => ({ runId: `plan-candidate-${i + 1}`, digest: null })),
			},
			...(j?.route ? { route: j.route } : {}),
			...(j?.host ? { host: j.host } : {}),
			...(j?.hosts ? { hosts: [...j.hosts] } : {}),
		},
		compete.resolvedTasks?.find((t) => t.role === "judge"),
		{ pinTask: false },
	);
	return [...cands, jReq];
}

async function applyWinnerBranch(
	root: string,
	branch: string,
	baseline: string | undefined,
	group: string,
	winDec: Dec,
	auth: Auth,
	planHash: string,
	tel?: TelemetryContext,
	agentId?: string,
) {
	const wRef = winDec.artifact.winner;
	if (!wRef) return { ok: false as const, stage: "pre" as const, reason: "missing winner reference" };
	const existing = gd
		.readGateDecisionArtifacts(group)
		.find(({ artifact: a }) => a.outcome === auth.outcome && a.confirmation?.id === winDec.artifact.id);
	const detail =
		auth.outcome === "operator-confirmed"
			? `operator confirmation ${auth.requestId} (${auth.requestedBy}) approved ${branch} under dispatch plan ${planHash}`
			: `yolo applied ${branch} under dispatch plan ${planHash}`;
	const write = () => {
		const draft: gd.GateDecisionDraft = {
			group,
			topology: "compete",
			cycle: 1,
			outcome: auth.outcome,
			subjects: [wRef.subject],
			winner: wRef,
			confirmation: { id: winDec.artifact.id, digest: winDec.artifact.integrity.digest },
			detail,
		};
		return gd.materializePendingGateDecision(
			gd.stagePendingGateDecision(draft, { ...(tel ? { telemetry: tel } : {}), resourceRoot: root }),
		);
	};
	let conf = existing;
	if (auth.outcome === "operator-confirmed" && !conf) {
		try {
			conf = await write();
		} catch (e) {
			return { ok: false as const, stage: "pre" as const, reason: competeErrorMessage(e) };
		}
	}
	const already = wt.alreadyMergedLanding(root, branch, baseline);
	const merged = already ? { ok: true as const, landing: already.landing } : wt.mergeWinnerBranch(root, branch, agentId);
	if (!merged.ok)
		return { ok: false as const, stage: "merge" as const, reason: merged.reason, ...(conf ? { conf } : {}) };
	recordRunLanding(wRef.subject.runId, merged.landing);
	if (auth.outcome === "yolo-applied" && !conf) {
		try {
			conf = await write();
		} catch (e) {
			return { ok: false as const, stage: "post" as const, reason: competeErrorMessage(e) };
		}
	}
	return conf
		? { ok: true as const, conf }
		: { ok: false as const, stage: "post" as const, reason: "missing confirmation" };
}

function usesJudge(contest: ContestRound | undefined) {
	return contest?.pick !== "vote" && contest?.pick !== "none";
}

async function captureCandidates(st: RoundState, signal: AbortSignal) {
	const { deps, base, contest } = st.input;
	for (const [position, [id, worktree]] of [...st.byStep].entries()) {
		const run = readCandidateRun(st.completed.get(id), st.replayed?.get(id));
		if (!run) continue;
		st.candidates.push({ ...worktree, id, run, outside: [] });
		if (st.colRef)
			ag.recordSettledCandidateSeat(st.colRef, position, worktree.index, {
				...run,
				outcome: ag.ledgerOutcomeOf(run.outcome ?? "failed"),
				evidence: run.outcomeDetail,
			});
	}
	const allFailed = st.candidates.every(({ run }) => gr.isPipelineStepFailure(run));
	if (st.refusals.length && allFailed)
		throw new Error(`compete candidate admission failed: ${st.refusals.map(competeErrorMessage).join("; ")}`);
	// A blind vote uses submissions, not a judge packet. An all-failed round still records a no-winner decision.
	const needsPacket = usesJudge(contest) || allFailed;
	const gates = contest ? (base.resolvedVerification ?? []) : [];
	const stats: string[] = [];
	const evidence: Evidence = [];
	const diffs: KeptDiff[] = [];
	for (const w of st.candidates) {
		const c = w.run;
		const failed = gr.isPipelineStepFailure(c);
		const tag = wt.competeCandidateTag(w.index, w.member);
		let note = "";
		if (!c.readOnly) {
			const aid = c.executionRole === "builder" || c.executionRole === "recovery" ? c.agentId : undefined;
			const attr = deps.dispatch.observedRunWriteAttribution?.(c.runId) ?? null;
			const done = await wt.commitCompeteCandidate({
				worktree: w,
				group: st.group,
				task: base.task,
				failed,
				output: c.output,
				attribution: attr,
				...(base.intent?.writeRoots ? { writeRoots: base.intent.writeRoots } : {}),
				...(aid ? { agentId: aid } : {}),
			});
			w.commit = done.commit;
			if (done.leftUncommitted) {
				c.leftUncommitted = done.leftUncommitted;
				const live = st.completed.get(w.id);
				if (live) live.leftUncommitted = done.leftUncommitted;
			}
			if (done.outsideRoots.length) {
				w.outside = done.outsideRoots;
				const lbl = c.hostVerification
					? "outside write roots (uncommitted, verification stale)"
					: "outside write roots (uncommitted)";
				note = `; ${lbl}: ${outsideText(done.outsideRoots)}`;
			}
		}
		const commit = w.commit;
		if (contest && commit && !failed && gates.length) {
			const hv = await measure.verifyCommitInCleanCheckout({
				root: st.root,
				commit,
				baseline: contest.tooling,
				checks: gates,
				settings: readLayeredSettings(st.root).settings,
				runId: `${c.runId}-gate-${commit.slice(0, 12)}`,
				signal,
			});
			if (hv) c.hostVerification = hv;
		}
		if (!needsPacket) continue;
		const diff = bd.worktreeBranchDiff(st.root, w.branch, contest?.start);
		const stat = diff?.stat ?? bd.worktreeBranchDiffStat(st.root, w.branch, contest?.start);
		stats.push(failed ? `builder failed (${stat}${note})` : `${stat}${note}`);
		const rcpt = {
			runId: c.runId,
			exitCode: c.exitCode ?? 1,
			outcome: c.outcome,
			output: c.output ?? EMPTY_OUT,
			...(c.hostVerification ? { hostVerification: c.hostVerification } : {}),
		};
		evidence.push({ receipt: rcpt, resultPath: c.resultPath, diff });
		if (!contest && diff && diff.stat !== "no changes") {
			const ref = workspaceCheckpointRef("compete", `${st.group}:${tag}`);
			diffs.push({
				candidate: w.index,
				...(w.member !== undefined ? { member: w.member } : {}),
				runId: c.runId,
				ref,
				stat: diff.stat,
				diff: clipDiff(diff.patch),
			});
		}
	}
	if (contest && st.colRef) {
		const attempts = ag.heldLedger(st.colRef.ledger)?.collective(st.colRef.collective)?.attempts ?? [];
		for (const w of st.candidates) {
			const { run: c, commit } = w;
			const end = attempts.find((a) => a.run === c.runId)?.end;
			if (!commit || !end) continue;
			const facts = await ag.submissionGitFacts(st.root, st.baseline, commit);
			if (!facts) continue;
			const fail = gateFail(w, c, [], st.root, st.prot, false, contest.start);
			const sum = ag.submissionCheckSummary(c.hostVerification);
			const gs =
				contest.pick === "improve"
					? c.hostVerification?.checks
							.filter((e) => e.exitCode !== 0)
							.map((e) => e.check)
							.join(",")
							.slice(0, 128)
					: sum?.id;
			const check = fail === null ? sum : { id: gs || "candidate", status: "failed" as const };
			ag.recordSubmission(
				{ ledger: st.colRef.ledger, collective: st.colRef.collective, member: `m${w.index}` },
				{ ...facts, commit, base: st.baseline, run: c.runId, end: end.entry, ...(check ? { check } : {}) },
			);
		}
	}
	st.preservedDiffs = diffs;
	return { stats, evidence, allFailed };
}

async function saveVerdict(
	st: RoundState,
	outcome: "winner" | "no-winner" | "exhausted",
	detail: string,
	packet: string,
	wRef?: NonNullable<gd.GateDecisionArtifact["winner"]>,
	judge?: { receipt: RunResult; pending?: gd.PendingGateDecisionHandle; subjects?: ReadonlyArray<RunGateSubjectRef> },
) {
	const draft: gd.GateDecisionDraft = {
		group: st.group,
		topology: "compete",
		cycle: 1,
		outcome,
		subjects: [...(judge?.subjects ?? st.scEval?.subjects ?? st.candidates.map(({ run }) => gr.subjectRef(run)))],
		...(judge ? { decider: gr.subjectRef(judge.receipt), correlation: correlation(st.candidates, judge.receipt) } : {}),
		...(wRef ? { winner: wRef } : {}),
		detail,
	};
	const tel = st.input.gateTelemetry ? { telemetry: st.input.gateTelemetry } : {};
	const rec = judge?.pending
		? await gd.finalizePendingGateDecision(judge.pending, draft)
		: await gd.materializePendingGateDecision(gd.stagePendingGateDecision(draft, { ...tel, resourceRoot: st.root }));
	st.decisions.push(rec);
	const vid = ag.recordCompeteVerdict(st.colRef, {
		outcome,
		decisionId: rec.artifact.id,
		packet,
		...(wRef ? { winner: wRef } : {}),
		...(st.scEval?.verdictScores.length ? { scores: st.scEval.verdictScores } : {}),
	});
	return { rec, vid };
}

async function tryYolo(
	st: RoundState,
	w: { index: number; member?: number; branch: string },
	winDec: Dec,
	vid: string | null,
	aid?: string,
) {
	const res = await applyWinnerBranch(
		st.root,
		w.branch,
		st.baseline,
		st.group,
		winDec,
		{ outcome: "yolo-applied" },
		st.input.base.plan?.hash ?? "unavailable",
		st.input.gateTelemetry,
		aid,
	);
	if (!res.ok) {
		if (res.stage === "merge") {
			st.needsDecision = `winner candidate ${wt.competeCandidateTag(w.index, w.member)} merge was refused (${res.reason}); its branch ${w.branch} is preserved`;
			return false;
		}
		throw new Error(
			`winner ${w.branch} merged but yolo application evidence failed: ${res.reason}; branch preserved for recovery`,
		);
	}
	if (!st.decisions.some((d) => d.artifact.id === res.conf.artifact.id)) st.decisions.push(res.conf);
	if (vid && st.colRef) ag.recordDecision(st.colRef, vid, "apply");
	return true;
}

async function landWinner(
	st: RoundState,
	picked: Candidate,
	subj: RunGateSubjectRef,
	detail: string,
	packet: string,
	judge?: Parameters<typeof saveVerdict>[5],
) {
	const id = {
		index: picked.index,
		...(picked.member !== undefined ? { member: picked.member } : {}),
		branch: picked.branch,
	};
	const { rec, vid } = await saveVerdict(st, "winner", detail, packet, { ...id, subject: subj }, judge);
	st.winner = { ...id, applied: false };
	if (st.input.contest) {
		const g = st.scEval?.gains.get(st.candidates.indexOf(picked));
		const commit = picked.commit ?? git(st.root, ["rev-parse", picked.branch]);
		st.kept = { commit, ...(g ? { gain: g } : {}) };
		if (st.input.contest.pick === "improve" && st.scEval) st.others = formatGains(st.scEval);
		return;
	}
	if (st.input.autonomy !== "yolo") return;
	const c = picked.run;
	const aid = !c.readOnly && (c.executionRole === "builder" || c.executionRole === "recovery") ? c.agentId : undefined;
	if (await tryYolo(st, id, rec, vid, aid)) st.winner = { ...id, applied: true };
}

async function selectBeforeJudge(st: RoundState, sig: AbortSignal): Promise<boolean> {
	if (st.prepJudge) return true;
	const { compete, contest, base, deadlineAt } = st.input;
	if (sig.aborted || (contest && deadlineAt !== undefined && Date.now() >= deadlineAt)) {
		st.stopped = true;
		return false;
	}
	const c = await captureCandidates(st, sig);
	if (sig.aborted) {
		st.stopped = true;
		return false;
	}
	const noWin = async (d: string) => {
		await saveVerdict(st, "no-winner", d, buildCompeteJudgePacket(c.evidence).digest);
		st.needsDecision = d;
		return false;
	};
	if (c.allFailed)
		return noWin(contest ? "no coder finished a change" : "every candidate builder failed; nothing to judge");
	if (!usesJudge(contest)) return false;
	if (compete.select) {
		st.scEval = await scoreCandidates(st, compete.select, sig);
		if (!st.scEval || sig.aborted) {
			st.stopped = true;
			return false;
		}
		if (!st.scEval.bestPositions.length)
			return noWin(
				contest?.pick === "improve" ? formatGains(st.scEval) : "no candidate survived gate and score measurement",
			);
		if (st.scEval.bestPositions.length === 1) {
			const b = st.scEval.bestPositions[0] as number;
			const s = st.scEval.subjects[b] as RunGateSubjectRef;
			const why = `selected by score ${st.scEval.select.check}.${st.scEval.select.metric}=${s.score?.value} (${st.scEval.select.direction})`;
			await landWinner(st, st.candidates[b] as Candidate, s, why, buildCompeteJudgePacket(c.evidence).digest);
			return false;
		}
		if (st.scEval.bestPositions.length > COMPETE_MAX_CANDIDATES)
			return noWin(
				`${st.scEval.bestPositions.length} candidates tied on ${st.scEval.select.check}.${st.scEval.select.metric}=${st.scEval.bestValue}, exceeding the judge limit of ${COMPETE_MAX_CANDIDATES}; the operator decides`,
			);
	}
	const pos = st.scEval?.bestPositions ?? st.candidates.map((_, p) => p);
	const orig = pos.map((p) => st.candidates[p] as Candidate);
	const jEv = pos.map((p) => c.evidence[p] as Evidence[number]);
	const jPkt = buildCompeteJudgePacket(jEv);
	const prefix = st.scEval
		? `tied on ${st.scEval.select.check}.${st.scEval.select.metric}=${st.scEval.bestValue} (candidates ${orig.map((w) => wt.competeCandidateTag(w.index, w.member)).join(", ")}); `
		: "";
	const task = renderCompeteJudgeTask(
		base.task,
		orig,
		pos.map((p) => c.stats[p] ?? "unavailable"),
		jEv,
		jPkt,
		pr.competePresentationOrder(st.group, orig.length),
	);
	st.prepJudge = {
		pos,
		subjects: pos.map((p, i) => st.scEval?.subjects[p] ?? gr.subjectRef((orig[i] as Candidate).run)),
		pkt: jPkt,
		prefix,
		task,
	};
	return true;
}

async function settleJudge(st: RoundState, jRun: out.CompletedRun) {
	const pj = st.prepJudge;
	if (!pj) return;
	const jr = jRun.receipt;
	const jRef = { receipt: jr, subjects: pj.subjects, ...(jRun.pendingGate ? { pending: jRun.pendingGate } : {}) };
	const fail = async (d: string, why: string, o: "no-winner" | "exhausted" = "no-winner") => {
		await saveVerdict(st, o, `${pj.prefix}${d}`, pj.pkt.digest, undefined, jRef);
		st.needsDecision = why;
	};
	if (gr.isPipelineStepFailure(jr)) {
		if (gd.reviewerInspectionOf(jr).obligationUnmet) {
			const r = jr.outcomeDetail ?? "obligation cited-evidence unmet";
			return fail(
				r,
				`compete gate exhausted: judge run ${jr.runId} ${r}; candidate worktrees were cleaned, their run records remain; the operator decides`,
				"exhausted",
			);
		}
		const w = gr.pipelineFailureReason(jr);
		return fail(`judge ended ${w}`, `judge run ${jr.runId} ended ${w}${CLEANED}`);
	}
	const judged = gd.parseCompeteGateResult(gr.normalizedAssistantText(jRun.summary), pj.subjects.length);
	if (!judged.ok) return fail(judged.reason, `${judged.reason}${CLEANED}`);
	const pos = pj.pos[judged.result.winner - 1];
	const pw = pos !== undefined ? st.candidates[pos] : undefined;
	if (!pw)
		return fail(
			`judge picked failed or missing candidate ${judged.result.winner}`,
			`judge picked candidate ${judged.result.winner}, whose builder failed; the operator decides`,
		);
	const tag = wt.competeCandidateTag(pw.index, pw.member);
	const gf = gateFail(pw, pw.run, pw.outside, st.root, st.prot, st.scEval !== null, st.input.contest?.start);
	if (gf)
		return fail(`judge picked candidate ${tag}: ${gf}`, `judge picked candidate ${tag} (${gf}); the operator decides`);
	const row = st.scEval?.scoreboard.entries[pos as number];
	if (row) row.winner = true;
	const cites = gd.verdictCitesDetail(judged.result.checks);
	await landWinner(
		st,
		pw,
		pj.subjects[judged.result.winner - 1] as RunGateSubjectRef,
		pj.prefix ? `${pj.prefix}judge resolved: ${cites}` : cites,
		pj.pkt.digest,
		jRef,
	);
}

export function runCompete(input: CompeteInput & { detach: true }): Promise<ToolResult>;
export function runCompete(input: CompeteInput & { detach?: false }): Promise<CompeteOutcome>;
export async function runCompete(input: CompeteInput): Promise<CompeteOutcome | ToolResult> {
	const { deps, base, compete, autonomy, timeoutMs, signal, gateTelemetry, sessionId, envelope, deadlineAt, contest } =
		input;
	if (input.detach && !deps.dispatch.detached) throw new Error("dispatch: detach is not supported in this context");
	const effTimeout =
		dt.effectiveDispatchTimeoutMs(timeoutMs, envelope) ??
		(deadlineAt !== undefined ? Math.max(0, deadlineAt - Date.now()) : undefined);
	const reqRoot = base.cwd?.length ? base.cwd : process.cwd();
	if (!wt.isGitRepository(reqRoot))
		throw new Error(`compete requires a git repository at ${reqRoot}; scratch worktrees isolate the candidates`);
	if (signal?.aborted) throw new Error("compete dispatch aborted");
	await wt.recoverCleanupReadyCompeteGroups(reqRoot, { preserveAllActive: true });
	const teamSize = compete.team ?? 1;
	const prior = input.resume;
	const ledgerId = contest?.id ?? call.sessionLedgerId(deps.dispatch, sessionId);
	const { resolvedTasks, ...settings } = compete;
	const pins = resolvedTasks?.map((t) => [t.role, t.position, t.agent, t.host, t.connection, t.model]);
	const work = [
		reqRoot,
		base.agentId,
		base.task,
		base.intent,
		base.briefing,
		base.contextSeed?.provenance.contentHash,
		base.decisionRefs,
		settings,
		pins,
		autonomy,
	];
	const prefix = `compete:${sha256Hex(JSON.stringify(work))}:`;
	const retry =
		prior || contest
			? undefined
			: gr.recoverGate(
					deps,
					ledgerId,
					prefix,
					"compete",
					({ row }, seen) => {
						const gate = row.gate;
						const slot = wt.parseCompeteBranch(gate?.worktree?.branch ?? "");
						if (
							!slot ||
							gate?.role !== "candidate" ||
							slot.group !== gate.group ||
							slot.index !== gate.cycle ||
							slot.index > compete.candidates ||
							teamSize > 1 !== (slot.member !== undefined) ||
							(slot.member ?? 1) > teamSize
						)
							return null;
						const id = `candidate-${(slot.index - 1) * teamSize + (slot.member ?? 1)}`;
						return seen.has(id) ? null : id;
					},
					{ closed: (view, group) => !!view.close || gd.readGateDecisionArtifacts(group).length > 0 },
				);
	const group =
		contest?.group ?? prior?.record.dispatch.compete?.group ?? retry?.group ?? call.newGateGroupId("compete");
	const origin = prior?.record.fleet ?? (contest ? `compete:${group}` : prefix + group);
	if (retry && !retry.view.policy.root) throw new Error(`compete recovery: missing fleet root for ${group}`);
	const resume =
		prior ??
		(retry && { replayed: retry.replayed, ...(retry.view.policy.root && { resumedFrom: retry.view.policy.root }) });
	const configured: ag.ContestIsolation = deps.getSandboxIsolation?.() ?? "unenforced";
	const baseline =
		prior?.record.dispatch.baseCommit ??
		(retry && wt.loadCompeteGroup(reqRoot, group)?.baseline) ??
		git(reqRoot, ["rev-parse", "--verify", `${contest?.start ?? "HEAD"}^{commit}`]);
	const prot = [
		...(deps.dispatch.protectedArtifactState?.().artifacts.map((a) => a.path) ?? []),
		...(contest?.protectedPaths ?? []),
	];
	if (prior) {
		await gr.recoverPendingGateEvidence(deps);
		const terminal = gd
			.readGateDecisionArtifacts(group)
			.find(({ artifact }) => ["winner", "no-winner", "exhausted"].includes(artifact.outcome))?.artifact;
		if (terminal) {
			const winner = terminal.winner;
			if (
				winner &&
				![...prior.replayed.values()].some(
					(r) => r.terminalRunId === winner.subject.runId && r.runDigest === winner.subject.digest,
				)
			)
				throw new Error(`compete recovery: unverified winner for ${group}`);
			const claim = await wt.settleRecoveredCompeteDecision(reqRoot, group, winner?.index ?? null, winner?.member);
			// Recovery may finish recording a merge, never authorize a new one.
			if (claim && winner && autonomy === "yolo" && wt.alreadyMergedLanding(reqRoot, winner.branch, baseline)) {
				const applied = await runApplyWinner(
					{ branch: winner.branch, cwd: reqRoot },
					base.plan?.hash ?? "unavailable",
					{ outcome: "yolo-applied" },
					gateTelemetry,
					prot,
				);
				if (applied.kind === "error") throw new Error(applied.message);
			}
			deleteDispatchPlan(prior.record.id);
			return { kind: "ok", output: group };
		}
	}
	const {
		ownership: own,
		root,
		byStep,
	} = await wt.openCompeteWorktrees({
		root: reqRoot,
		group,
		candidates: compete.candidates,
		teamSize,
		baseline,
		replayed: resume?.replayed,
		...(contest?.without ? { without: contest.without } : {}),
	});
	const wts = [...byStep.values()];
	let teams = new Map<number, ag.PeerCollective>();
	const st: RoundState = {
		input,
		group,
		root,
		baseline,
		prot,
		byStep,
		colRef: null,
		completed: new Map(),
		replayed: resume?.replayed,
		refusals: [],
		decisions: [],
		winner: null,
		scEval: null,
		candidates: [],
	};
	let released = false;
	const cleanup = async (aborted: boolean) => {
		if (released) return;
		released = true;
		const errors: unknown[] = [];
		for (const t of teams.values())
			await ag.closeCollective(t.ledger, t.collective, aborted).catch((e) => errors.push(e));
		const keep = !contest && st.winner && !st.winner.applied ? st.winner : null;
		st.foldersLeft = await wt.releaseCompeteGroup(own, keep, wts, errors);
		if (errors.length) throw new Error(`compete finalization failed: ${errors.map(competeErrorMessage).join("; ")}`);
	};
	try {
		const ownerId = input.reservationOwnerId ?? base.reservation?.ownerId ?? "";
		const hasJudge = usesJudge(contest);
		const requests = prior
			? prior.plan.steps.map((s) => prior.record.dispatch.requests[s.id] as DispatchRequest)
			: buildRequests(input, group, root, baseline, ownerId, wts, hasJudge);
		if (teamSize > 1) {
			const lim = dt.envelopeLimitsFor(envelope, Date.now());
			teams = await ag.openSlotTeamCollectives({
				ledger: ledgerId,
				origin,
				root: group,
				candidates: compete.candidates,
				teamSize,
				title: base.task,
				...(base.intent?.writeRoots ? { writes: base.intent.writeRoots } : {}),
				...(base.plan?.hash ? { plan: base.plan.hash } : {}),
				isolation: configured,
				...(lim ? { envelope: lim } : {}),
			});
		}
		const meta = { group, root, autonomy, candidates: compete.candidates, team: teamSize };
		const launchInput: detach.DispatchPlanLaunchInput = {
			deps,
			requests,
			mode: "compete",
			sessionId,
			origin,
			stepDependencies: new Map([["judge-1", [...byStep.keys()]]]),
			select: compete.select,
			turnId: input.turnId,
			turnConstraints: input.turnConstraints,
			hostRun: input.hostRun,
			deadlineAt,
			compete: contest ? { ...meta, contest: contest.id } : meta,
			reservationOwnerId: ownerId || undefined,
			timeoutMs: effTimeout,
			signal,
			envelope,
			onUpdate: input.onUpdate,
			resume,
			adapter: {
				ledgerId,
				ledgerSettle: {
					kind: "winner",
					confirm: autonomy === "yolo" || contest ? "policy" : "operator",
					...(compete.select ? { select: "score" as const } : {}),
				},
				shouldRunJudge: (sig) => selectBeforeJudge(st, sig),
				async beforeCollectiveClose() {
					const aborted = !!st.stopped || signal?.aborted === true;
					try {
						if (!aborted && !hasJudge) await selectBeforeJudge(st, signal ?? new AbortController().signal);
						else if (!aborted && st.prepJudge && !st.decisions.length) {
							st.needsDecision = "judge was canceled; the operator decides";
							await saveVerdict(st, "no-winner", st.needsDecision, st.prepJudge.pkt.digest);
						}
					} finally {
						await cleanup(aborted);
					}
					return undefined;
				},
			},
			hooks: {
				onCollectiveOpened: (ref) => {
					st.colRef = ref;
				},
				observer: { onAdmitted: (adm) => wt.registerCompeteGroupRun(own, adm) },
				onRunSettled: (id) => {
					wt.settleCompeteGroupRun(own, id);
					contest?.onSettled();
				},
				onDispatchError: (s, _req, err) => {
					if (!contest || s.executionRole === "judge" || signal?.aborted) return null;
					const w = byStep.get(s.id);
					if (!contest.admission.aborted || !call.isAdmissionCancellation(err)) {
						st.refusals.push(err);
						contest.onRefused(w ? `candidate ${wt.competeCandidateTag(w.index, w.member)}` : s.id, competeErrorMessage(err));
					}
					return competeErrorMessage(err);
				},
				candidateAdmission: contest?.admission,
				prepareStep: (s, req) => {
					if (s.id === "judge-1") {
						if (!st.prepJudge) throw new Error(`compete: judge packet not ready for ${group}`);
						const task = req.task === JUDGE_STUB ? st.prepJudge.task : `${st.prepJudge.task}\n\n${req.task}`;
						return {
							...req,
							task,
							gate: {
								role: "judge",
								group,
								cycle: 1,
								subjects: st.prepJudge.subjects,
								packet: packetProvenance(st.prepJudge.pkt),
							},
						};
					}
					const w = byStep.get(s.id);
					const tm = w?.member !== undefined ? teams.get(w.index) : undefined;
					const t = tm?.tasks[(w?.member ?? 1) - 1];
					return w && tm && t
						? { ...req, ledger: { id: tm.ledger, collective: tm.collective, task: t, slot: w.index } }
						: req;
				},
				stageOutput: (req, sum) =>
					req.gate?.role === "judge" && !signal?.aborted
						? gd.stagePendingGateOutput({
								...(gateTelemetry ? { telemetry: gateTelemetry } : {}),
								group,
								topology: "compete",
								cycle: 1,
								subjects: req.gate.subjects ?? [],
								deciderRunId: sum.terminalAttemptRunId,
								finalOutput: gr.normalizedAssistantText(sum),
								resourceRoot: root,
							})
						: undefined,
				async onStepSettled(s, run) {
					if (!run) return;
					if (byStep.has(s.id)) st.completed.set(s.id, run);
					else if (!signal?.aborted && !st.stopped) await settleJudge(st, run);
				},
			},
		};
		if (input.detach) return await detach.runDetached(launchInput, input.onStarted);
		const launch = detach.startToolPlan(launchInput, false);
		await detach.waitDispatchPlan(deps, launch, input);
		const isStopped = st.stopped || launch.expired() || signal?.aborted === true;
		const runs = launch.runs();
		const sbs = [...st.completed.values()].map((r) => ({ sandbox: r.receipt.safety?.sandbox }));
		const isolation: ag.ContestIsolation =
			(deps.getSandboxIsolation && configured !== "enforced") ||
			[...(retry?.runs.values() ?? [])].some((r) => !r.record.settled.envelope?.sandbox?.confinesWrites)
				? "unenforced"
				: ag.contestIsolationOf(sbs);
		const board = ag.renderCompetitorsBoard(st.colRef, isolation, teams.values());
		if (isStopped)
			st.needsDecision = signal?.aborted
				? "compete dispatch aborted"
				: `compete dispatch timed out after ${effTimeout ?? 0}ms`;
		return {
			runs,
			decisions: st.decisions,
			group,
			winner: isStopped ? null : st.winner,
			isolation,
			board,
			...(isStopped ? { stopped: true as const } : {}),
			...(st.scEval ? { scoreboard: st.scEval.scoreboard } : {}),
			...(st.needsDecision ? { needsDecision: st.needsDecision } : {}),
			...(!st.winner && st.preservedDiffs?.length ? { preservedDiffs: st.preservedDiffs } : {}),
			...(st.kept ? { kept: st.kept } : {}),
			...(st.others ? { others: st.others } : {}),
			...(st.foldersLeft ? { foldersLeft: st.foldersLeft } : {}),
		};
	} catch (e) {
		if (!(e instanceof detach.DispatchBackgroundedError)) await cleanup(true);
		throw e;
	}
}

export async function runApplyWinner(
	input: { branch: string; cwd: string },
	planHash: string,
	authority: Auth | null,
	gateTelemetry: TelemetryContext | undefined,
	protectedPaths: ReadonlyArray<string>,
): Promise<ToolResult> {
	const err = (m: string, details?: ToolResultDetails): ToolResult => ({
		kind: "error",
		message: `dispatch: ${m}`,
		...(details ? { details } : {}),
	});
	if (!authority) return err("apply_winner requires a registry-authenticated operator approval or yolo authority");
	const { branch, cwd: root } = input;
	const parsed = wt.parseCompeteBranch(branch);
	if (!parsed) return err("apply_winner.branch must be a pancode/compete/<group>/<n> or <slot>.<member> branch");
	const { group, index: wi, member: wm } = parsed;
	if (!wt.isGitRepository(root)) return err(`apply_winner requires a git repository at ${root}`);
	await wt.recoverCleanupReadyCompeteGroups(root, { preserveAllActive: true });
	const own = wt.loadCompeteGroup(root, group);
	if (!own)
		return err(
			`winner branch ${branch} has no matching compete ownership manifest; refusing to merge or delete unproven state`,
		);
	if (own.state !== "winner-preserved" || own.winnerIndex !== wi || own.winnerMember !== wm)
		return err(`winner branch ${branch} does not match the preserved winner recorded for compete group ${group}`);
	const winDec = gd
		.readGateDecisionArtifacts(group)
		.filter(
			(e) =>
				e.artifact.outcome === "winner" &&
				e.artifact.winner?.index === wi &&
				e.artifact.winner.member === wm &&
				e.artifact.winner.branch === branch,
		)
		.sort(
			(a, b) => a.artifact.createdAt.localeCompare(b.artifact.createdAt) || a.artifact.id.localeCompare(b.artifact.id),
		)
		.at(-1);
	if (!winDec?.artifact.winner)
		return err(`winner branch ${branch} has no integrity-valid judge decision; refusing an unauditable confirmation`);
	for (const ref of [winDec.artifact.winner.subject, winDec.artifact.decider]) {
		if (ref && (!ref.digest || !gr.readSealedGateRun(ref.runId, ref.digest)))
			return err(`cannot verify ${ref.runId} for winner branch ${branch}; refusing to merge`);
	}
	const blocked = bd.protectedPathsChangedByWorktreeBranch(root, branch, protectedPaths);
	if (blocked.length)
		return err(`winner branch ${branch} changes protected artifact(s) and cannot be merged: ${blocked.join(", ")}`);
	const res = await applyWinnerBranch(own.root, branch, own.baseline, group, winDec, authority, planHash, gateTelemetry);
	if (!res.ok) {
		if (res.stage === "pre") return err(`could not persist operator confirmation for ${branch}: ${res.reason}`);
		if (res.stage === "merge")
			return err(
				`merge of winner branch ${branch} was refused: ${res.reason}; the branch is preserved`,
				res.conf ? { confirmationPath: res.conf.path, confirmationId: res.conf.artifact.id } : undefined,
			);
		return err(
			`winner branch ${branch} was merged, but yolo application evidence failed: ${res.reason}; branch is preserved for recovery`,
			{ mode: "apply_winner", branch, group, applied: true, evidencePending: true },
		);
	}
	const c = res.conf;
	try {
		const left = await wt.cleanupCompeteGroup(own);
		return {
			kind: "ok",
			output: `winner ${branch} merged into the current branch; compete group ${group} scratch cleaned up; candidate states remain under refs/pancode/compete/ (list with git for-each-ref)${left ? `\n${left}` : ""}`,
			details: { mode: "apply_winner", branch, group, confirmationPath: c.path, confirmationId: c.artifact.id },
		};
	} catch (e) {
		return err(`winner branch ${branch} was merged, but compete cleanup failed: ${competeErrorMessage(e)}`, {
			mode: "apply_winner",
			branch,
			group,
			applied: true,
			cleanupPending: true,
			confirmationPath: c.path,
			confirmationId: c.artifact.id,
		});
	}
}

export function competeResult(
	deps: dt.DispatchToolDeps,
	outcome: CompeteOutcome,
	autonomy: AutonomyLevel,
	maxOutputBytes: number,
	form: dt.DispatchResultForm,
): ToolResult {
	const body = out.formatDispatchOutput(
		"compete",
		outcome.runs,
		maxOutputBytes,
		null,
		form,
		deps.dispatch.agentTraits?.bind(deps.dispatch),
	);
	const details: ToolResultDetails = {
		...out.dispatchDetails(deps, "compete", outcome.runs),
		compete: {
			group: outcome.group,
			winner: outcome.winner,
			isolation: outcome.isolation,
			...(outcome.board ? { board: outcome.board } : {}),
			...(outcome.scoreboard ? { scoreboard: outcome.scoreboard } : {}),
			decisions: outcome.decisions.map(({ artifact: a, path }) => ({
				id: a.id,
				outcome: a.outcome,
				path,
				digest: a.integrity.digest,
			})),
			...(outcome.needsDecision ? { needsDecision: outcome.needsDecision } : {}),
			...(outcome.preservedDiffs?.length ? { preservedDiffs: outcome.preservedDiffs } : {}),
		},
	};
	const iso = outcome.isolation === "unenforced" ? "\nisolation: unenforced (sandbox off or unavailable)" : "";
	const note = [...(outcome.scoreboard ? [formatScoreboard(outcome.scoreboard)] : []), ...(outcome.foldersLeft ?? [])]
		.map((n) => `\n${n}`)
		.join("");
	const lbl = (w: Winner) =>
		`candidate ${wt.competeCandidateTag(w.index, w.member)}${w.member !== undefined ? ` (team ${w.index}, member ${w.member})` : ""}`;
	if (outcome.winner?.applied)
		return {
			kind: "ok",
			output: `compete winner ${lbl(outcome.winner)} applied (branch ${outcome.winner.branch} merged); candidate states remain under refs/pancode/compete/ (list with git for-each-ref)${iso}${note}\n\n${body}`,
			details,
		};
	if (outcome.winner && outcome.needsDecision === undefined)
		return {
			kind: "ok",
			output: `compete winner: ${lbl(outcome.winner)} (branch ${outcome.winner.branch}), preserved for confirmation at autonomy ${autonomy}\nApply it with dispatch apply_winner={branch: "${outcome.winner.branch}"}; the approval prompt is the winner confirmation. Losing candidate states remain under refs/pancode/compete/; list them with git for-each-ref.${iso}${note}\n\n${body}`,
			details,
		};
	return {
		kind: "error",
		message: `dispatch: compete needs an operator decision: ${outcome.needsDecision ?? "no winner"}${iso}${note}${formatKeptDiffs(outcome.preservedDiffs ?? [])}\n\n${body}`,
		details,
	};
}
