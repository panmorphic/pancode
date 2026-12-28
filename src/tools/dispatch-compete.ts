// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { join, resolve } from "node:path";
import { sha256Hex } from "../core/hash.js";
import { readLayeredSettings } from "../core/settings-layers.js";
import type { TelemetryContext } from "../core/telemetry/context.js";
import { telemetryObjectsDirectory, telemetryRunDirectory } from "../core/telemetry/paths.js";
import type { TurnConstraints } from "../core/turn-constraints.js";
import { pancodeStateDir } from "../core/xdg.js";
import * as ag from "../domains/agentives/index.js";
import type { LedgerBoardRef } from "../domains/dispatch/agent-ledger.js";
import type { DispatchPreparationOptions, DispatchRequest, DispatchSelectRule } from "../domains/dispatch/contract.js";
import { packetProvenance } from "../domains/dispatch/evidence-packet.js";
import { gateDeciderAgentId, withRunRole } from "../domains/dispatch/execution-role.js";
import type { ExecutionStepResult } from "../domains/dispatch/execution-scheduler.js";
import { findResumablePlans, type ResumableDispatchPlan } from "../domains/dispatch/fleet-resume.js";
import * as gd from "../domains/dispatch/gate-decisions.js";
import * as pr from "../domains/dispatch/gate-role-prompts.js";
import { narrowDispatchIntentToReadOnly, withDispatchIntentWriteRoots } from "../domains/dispatch/intent.js";
import { dispatchOwnerOf } from "../domains/dispatch/ownership.js";
import { recordRunLanding } from "../domains/dispatch/run-directory-records.js";
import type { RunGateSubjectRef, RunGateSubjectScore, RunResult } from "../domains/dispatch/types.js";
import { workspaceCheckpointRef } from "../domains/dispatch/workspace-checkpoint.js";
import * as wt from "../domains/dispatch/worktree/compete-worktrees.js";
import * as bd from "../domains/dispatch/worktree/worktree-branch-diff.js";
import { git, gitErrorOutput, gitFailureReason } from "../domains/dispatch/worktree/worktree-git.js";
import type { AutonomyLevel } from "../lib/autonomy/autonomy.js";
import { buildCompeteJudgePacket, renderCompeteJudgeTask } from "./compete-judge-task.js";
import type { ContestUnit } from "./contest-unit.js";
import { COMPETE_MAX_CANDIDATES } from "./dispatch-admission/settings.js";
import * as call from "./dispatch-call.js";
import * as detach from "./dispatch-detach.js";
import * as gr from "./dispatch-gate-runs.js";
import * as out from "./dispatch-output.js";
import * as plan from "./dispatch-plan.js";
import * as dt from "./dispatch-types.js";
import type { OperatorMailChannel } from "./registry/contract.js";
import type { ToolResult, ToolResultDetails } from "./tool-spec.js";
import * as measure from "./verify/measure-commit.js";
import * as pg from "./verify/paired-grade.js";
import { runResultPath } from "./worker-evidence.js";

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
type Evidence = Array<Parameters<typeof buildCompeteJudgePacket>[1][number]>;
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
	sandbox?: { mode: string; backend: string | null; available?: boolean | null; unconfined?: boolean };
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
	contest?: ContestRound | undefined;
}
type JudgePrep = {
	pos: number[];
	wts: wt.CandidateWorktree[];
	subjects: RunGateSubjectRef[];
	pkt: ReturnType<typeof buildCompeteJudgePacket>;
	prefix: string;
	task: string;
};
type Captured = {
	stats: string[];
	evidence: Evidence;
	diffs: KeptDiff[];
	outside: Map<string, string[]>;
	commits: Map<string, string>;
};
type RoundState = {
	input: CompeteInput;
	group: string;
	root: string;
	baseline: string;
	prot: string[];
	wts: wt.CandidateWorktree[];
	prior?: ResumableDispatchPlan;
	priorTerm?: Dec;
	colRef: LedgerBoardRef | null;
	tasks: Map<string, string>;
	live: Map<string, out.CompletedRun>;
	refused: Set<string>;
	refusals: unknown[];
	decisions: Dec[];
	winner: Winner | null;
	scoreboard?: Scoreboard;
	needsDecision?: string;
	keptDiffs: KeptDiff[];
	kept?: CompeteOutcome["kept"];
	others?: string;
	stopped: boolean;
	decided: boolean;
	cap?: Captured;
	scEval: Awaited<ReturnType<typeof scoreCandidates>>;
	actWts: wt.CandidateWorktree[];
	actCands: Cand[];
	subjects: RunGateSubjectRef[];
	prepJudge?: JudgePrep;
	preJudge?: boolean;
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

function candOf(deps: dt.DispatchToolDeps, l?: out.CompletedRun, step?: ExecutionStepResult): Cand | undefined {
	if (l) {
		const { receipt: r, readOnly, leftUncommitted } = l;
		const sb = r.safety?.sandbox;
		return {
			...r,
			resultPath: runResultPath(r),
			...(readOnly ? { readOnly } : {}),
			...(leftUncommitted ? { leftUncommitted } : {}),
			...(sb ? { sandbox: sb } : {}),
		};
	}
	if (!step) return undefined;
	const v = gr.readVerifiedGateRun(deps, step.terminalRunId, step.runDigest);
	if (!v) throw new Error(`compete recovery: cannot verify sealed candidate run ${step.terminalRunId}`);
	const { settled, result } = v.record;
	const data = result?.state === "resolved" ? result.value : undefined;
	const o = data?.output;
	const hv = settled.hostVerification;
	const dhv = data?.hostVerification;
	const sb = settled.envelope?.sandbox;
	const checks = dhv?.checks.map(({ report: _, tree: _t, baseComparison: bc, evidenceRunId: _id, ...ch }) =>
		bc ? { ...ch, baseComparison: bc } : ch,
	);
	const dir = telemetryObjectsDirectory(telemetryRunDirectory(pancodeStateDir(), v.runId));
	const sandbox = sb && {
		mode: sb.confinesWrites ? "enforced" : "off",
		backend: sb.backend ?? null,
		available: sb.confinesWrites,
		unconfined: !sb.confinesWrites,
	};
	return {
		...v,
		executionRole: v.row.executionRole,
		resultPath: join(dir, `${settled.result.id}.json`),
		...(o ? { output: { state: o.state, text: o.text, bytes: o.bytes, truncated: o.truncated } } : {}),
		...(hv && dhv && checks
			? { hostVerification: { status: hv.status, ...(dhv.reason ? { reason: dhv.reason } : {}), checks } }
			: {}),
		...(sandbox ? { sandbox } : {}),
	};
}

function correlation(cands: ReadonlyArray<Cand>, decider: RunResult): gd.GateDecisionCorrelation {
	if (!cands.length) throw new Error("compete decision requires at least one candidate run record");
	const each = cands.map((c) => gr.gateCorrelationOf(c, decider));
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

async function scoreCandidates(
	st: RoundState,
	select: DispatchSelectRule,
	outside: Map<string, string[]>,
	commits: Map<string, string>,
	signal: AbortSignal,
) {
	const {
		root,
		baseline,
		prot,
		actWts: wts,
		actCands: cands,
		input: { contest },
	} = st;
	const { check, metric, direction, resolved } = select;
	const improve = contest?.pick === "improve";
	const baseTree = git(root, ["rev-parse", `${baseline}^{tree}`]);
	const recs = wts.map((w, pos) => {
		const c = cands[pos];
		if (!c) throw new Error(`missing settled run for candidate ${w.index}`);
		const key = wt.competeCandidateTag(w.index, w.member);
		const fail = gateFail(w, c, outside.get(key) ?? [], root, prot, true, contest?.start);
		const commit = commits.get(key) ?? git(root, ["rev-parse", "--verify", `${w.branch}^{commit}`]);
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
	const funnel = { produced: cands.length, verified: scored.length, tied: best.length > 1 ? best.length : 0 };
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

async function captureCandidates(st: RoundState, signal: AbortSignal): Promise<Captured> {
	if (st.cap) return st.cap;
	const { deps, base, contest } = st.input;
	st.actWts = [];
	st.actCands = [];
	const actIds: string[] = [];
	for (let i = 0; i < st.wts.length; i += 1) {
		const id = `candidate-${i + 1}`;
		if (st.refused.has(id)) continue;
		const c = candOf(deps, st.live.get(id), st.prior?.replayed.get(id));
		if (!c) continue;
		st.actWts.push(st.wts[i] as wt.CandidateWorktree);
		st.actCands.push(c);
		actIds.push(id);
	}
	if (st.refusals.length && st.actCands.every((c) => gr.isPipelineStepFailure(c)))
		throw new Error(`compete candidate admission failed: ${st.refusals.map(competeErrorMessage).join("; ")}`);
	if (st.colRef) {
		for (let i = 0; i < st.actWts.length; i += 1) {
			const w = st.actWts[i];
			const c = st.actCands[i];
			if (!w || !c) continue;
			const seatRun = {
				runId: c.runId,
				agentId: c.agentId,
				...(c.host ? { host: c.host } : {}),
				connectionId: c.connectionId,
				wireModelId: c.wireModelId,
				outcome: ag.ledgerOutcomeOf(c.outcome ?? "failed"),
				evidence: c.outcomeDetail,
			};
			ag.recordSettledCandidateSeat(st.colRef, st.tasks.get(actIds[i] ?? ""), w.index, seatRun);
		}
	}
	const gates = contest ? (base.resolvedVerification ?? []) : [];
	const outside = new Map<string, string[]>();
	const commits = new Map<string, string>();
	const stats: string[] = [];
	const evidence: Evidence = [];
	const diffs: KeptDiff[] = [];
	for (const [i, w] of st.actWts.entries()) {
		const c = st.actCands[i] as Cand;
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
			commits.set(tag, done.commit);
			if (done.leftUncommitted) c.leftUncommitted = done.leftUncommitted;
			if (done.outsideRoots.length) {
				outside.set(tag, done.outsideRoots);
				const lbl = c.hostVerification
					? "outside write roots (uncommitted, verification stale)"
					: "outside write roots (uncommitted)";
				note = `; ${lbl}: ${outsideText(done.outsideRoots)}`;
			}
		}
		const commit = commits.get(tag);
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
		const stat = bd.worktreeBranchDiffStat(st.root, w.branch, contest?.start);
		stats.push(failed ? `builder failed (${stat}${note})` : `${stat}${note}`);
		const diff = bd.worktreeBranchDiff(st.root, w.branch, contest?.start);
		const rcpt = {
			runId: c.runId,
			exitCode: c.exitCode ?? 1,
			outcome: c.outcome,
			output: c.output ?? EMPTY_OUT,
			...(c.hostVerification ? { hostVerification: c.hostVerification } : {}),
		};
		evidence.push({ receipt: rcpt, resultPath: c.resultPath, diff });
		if (diff && diff.stat !== "no changes") {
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
		for (const [pos, w] of st.actWts.entries()) {
			const c = st.actCands[pos];
			const commit = commits.get(wt.competeCandidateTag(w.index));
			const end = attempts.find((a) => a.run === c?.runId)?.end;
			if (!c || !commit || !end) continue;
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
	st.keptDiffs = diffs;
	st.cap = { stats, evidence, diffs, outside, commits };
	return st.cap;
}

async function saveVerdict(
	st: RoundState,
	outcome: "winner" | "no-winner" | "exhausted",
	detail: string,
	packet: string,
	wRef?: NonNullable<gd.GateDecisionArtifact["winner"]>,
	judge?: { receipt: RunResult; pending?: gd.PendingGateDecisionHandle; subjects?: ReadonlyArray<RunGateSubjectRef> },
) {
	st.decided = true;
	const draft: gd.GateDecisionDraft = {
		group: st.group,
		topology: "compete",
		cycle: 1,
		outcome,
		subjects: [...(judge?.subjects ?? st.subjects)],
		...(judge ? { decider: gr.subjectRef(judge.receipt), correlation: correlation(st.actCands, judge.receipt) } : {}),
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
	picked: wt.CandidateWorktree,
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
	const pos = st.actWts.indexOf(picked);
	if (st.input.contest) {
		const g = st.scEval?.gains.get(pos);
		const commit =
			st.cap?.commits.get(wt.competeCandidateTag(picked.index, picked.member)) ??
			git(st.root, ["rev-parse", picked.branch]);
		st.kept = { commit, ...(g ? { gain: g } : {}) };
		if (st.input.contest.pick === "improve" && st.scEval) st.others = formatGains(st.scEval);
		return;
	}
	if (st.input.autonomy !== "yolo") return;
	const c = st.actCands[pos];
	const aid =
		c && !c.readOnly && (c.executionRole === "builder" || c.executionRole === "recovery") ? c.agentId : undefined;
	if (await tryYolo(st, id, rec, vid, aid)) st.winner = { ...id, applied: true };
}

async function selectBeforeJudge(st: RoundState, sig: AbortSignal): Promise<boolean> {
	if (st.preJudge !== undefined) return st.preJudge;
	const ret = (v: boolean) => {
		st.preJudge = v;
		return v;
	};
	const { compete, contest, autonomy, base, deadlineAt } = st.input;
	if (st.priorTerm) {
		st.decided = true;
		const a = st.priorTerm.artifact;
		if (a.outcome === "winner" && a.winner) {
			const w = a.winner;
			const id = { index: w.index, ...(w.member !== undefined ? { member: w.member } : {}), branch: w.branch };
			const had = st.decisions.some(
				({ artifact: d }) => d.outcome === "yolo-applied" || d.outcome === "operator-confirmed",
			);
			st.winner = {
				...id,
				applied: had || (autonomy === "yolo" && !contest && (await tryYolo(st, id, st.priorTerm, null))),
			};
		} else st.needsDecision = a.detail ?? "no winner";
		return ret(false);
	}
	if (sig.aborted || (contest && deadlineAt !== undefined && Date.now() >= deadlineAt)) {
		st.stopped = true;
		return ret(false);
	}
	const c = await captureCandidates(st, sig);
	if (sig.aborted) {
		st.stopped = true;
		return ret(false);
	}
	const pkt = buildCompeteJudgePacket(
		st.actWts.map((w, i) => ({ ...w, index: i + 1 })),
		c.evidence,
	);
	st.subjects = st.actCands.map((x) => gr.subjectRef(x));
	const noWin = async (d: string) => {
		await saveVerdict(st, "no-winner", d, pkt.digest);
		st.needsDecision = d;
		return ret(false);
	};
	if (!st.actCands.length || st.actCands.every((x) => gr.isPipelineStepFailure(x)))
		return noWin(contest ? "no coder finished a change" : "every candidate builder failed; nothing to judge");
	if (compete.select) {
		st.scEval = await scoreCandidates(st, compete.select, c.outside, c.commits, sig);
		if (!st.scEval || sig.aborted) {
			st.stopped = true;
			return ret(false);
		}
		st.scoreboard = st.scEval.scoreboard;
		st.subjects = st.scEval.subjects;
		if (!st.scEval.bestPositions.length)
			return noWin(
				contest?.pick === "improve" ? formatGains(st.scEval) : "no candidate survived gate and score measurement",
			);
		if (st.scEval.bestPositions.length === 1) {
			const b = st.scEval.bestPositions[0] as number;
			const s = st.subjects[b] as RunGateSubjectRef;
			const why = `selected by score ${st.scEval.select.check}.${st.scEval.select.metric}=${s.score?.value} (${st.scEval.select.direction})`;
			await landWinner(st, st.actWts[b] as wt.CandidateWorktree, s, why, pkt.digest);
			return ret(false);
		}
		if (st.scEval.bestPositions.length > COMPETE_MAX_CANDIDATES)
			return noWin(
				`${st.scEval.bestPositions.length} candidates tied on ${st.scEval.select.check}.${st.scEval.select.metric}=${st.scEval.bestValue}, exceeding the judge limit of ${COMPETE_MAX_CANDIDATES}; the operator decides`,
			);
	}
	const pos = st.scEval ? st.scEval.bestPositions : st.actWts.map((_, p) => p);
	const orig = pos.map((p) => st.actWts[p] as wt.CandidateWorktree);
	const jWts = orig.map((w, i) => ({ ...w, index: i + 1 }));
	const jEv = pos.map((p) => c.evidence[p] as Evidence[number]);
	const jPkt = st.scEval ? buildCompeteJudgePacket(jWts, jEv) : pkt;
	const prefix = st.scEval
		? `tied on ${st.scEval.select.check}.${st.scEval.select.metric}=${st.scEval.bestValue} (candidates ${orig.map((w) => wt.competeCandidateTag(w.index, w.member)).join(", ")}); `
		: "";
	const task = renderCompeteJudgeTask(
		base.task,
		jWts,
		pos.map((p) => c.stats[p] ?? "unavailable"),
		jEv,
		pr.competePresentationOrder(st.group, jWts.length),
	);
	st.prepJudge = {
		pos,
		wts: jWts,
		subjects: pos.map((p) => st.subjects[p] as RunGateSubjectRef),
		pkt: jPkt,
		prefix,
		task,
	};
	return ret(true);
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
	const judged = gd.parseCompeteGateResult(gr.normalizedAssistantText(jRun.summary), pj.wts.length);
	if (!judged.ok) return fail(judged.reason, `${judged.reason}${CLEANED}`);
	const pos = pj.pos[judged.result.winner - 1];
	const pw = pos !== undefined ? st.actWts[pos] : undefined;
	const pc = pos !== undefined ? st.actCands[pos] : undefined;
	if (!pw || !pc)
		return fail(
			`judge picked failed or missing candidate ${judged.result.winner}`,
			`judge picked candidate ${judged.result.winner}, whose builder failed; the operator decides`,
		);
	const tag = wt.competeCandidateTag(pw.index, pw.member);
	const gf = gateFail(
		pw,
		pc,
		st.cap?.outside.get(tag) ?? [],
		st.root,
		st.prot,
		st.scEval !== null,
		st.input.contest?.start,
	);
	if (gf)
		return fail(`judge picked candidate ${tag}: ${gf}`, `judge picked candidate ${tag} (${gf}); the operator decides`);
	const row = st.scoreboard?.entries.find((e) => e.candidate === pw.index && e.member === pw.member);
	if (row) row.winner = true;
	const cites = gd.verdictCitesDetail(judged.result.checks);
	await landWinner(
		st,
		pw,
		st.subjects[pos as number] ?? gr.subjectRef(pc),
		pj.prefix ? `${pj.prefix}judge resolved: ${cites}` : cites,
		pj.pkt.digest,
		jRef,
	);
}

async function prepareSession(input: CompeteInput) {
	const { deps, base, compete, autonomy, timeoutMs, signal, gateTelemetry, sessionId, envelope, deadlineAt, contest } =
		input;
	const effTimeout =
		dt.effectiveDispatchTimeoutMs(timeoutMs, envelope) ??
		(deadlineAt !== undefined ? Math.max(0, deadlineAt - Date.now()) : undefined);
	const reqRoot = base.cwd?.length ? base.cwd : process.cwd();
	if (!wt.isGitRepository(reqRoot))
		throw new Error(`compete requires a git repository at ${reqRoot}; scratch worktrees isolate the candidates`);
	if (signal?.aborted) throw new Error("compete dispatch aborted");
	await wt.recoverCleanupReadyCompeteGroups(reqRoot, { preserveAllActive: true });
	const teamSize = compete.team ?? 1;
	const owner = dispatchOwnerOf(deps.dispatch, sessionId);
	const teamTask = pr.renderCompeteTeamMemberTask(base.task, teamSize);
	const prior =
		input.resume ??
		(contest
			? undefined
			: (await findResumablePlans(owner.sessionId, owner.cwd)).find(
					({ record: { dispatch: d } }) =>
						d.mode === "compete" &&
						d.compete?.root === resolve(reqRoot) &&
						d.compete.candidates === compete.candidates &&
						d.compete.team === teamSize &&
						d.requests["candidate-1"]?.task === teamTask,
				));
	const ledgerId = contest?.id ?? call.sessionLedgerId(deps.dispatch, sessionId);
	const group = contest?.group ?? prior?.record.dispatch.compete?.group ?? call.newGateGroupId("compete");
	const origin = `compete:${group}`;
	const configured: ag.ContestIsolation = deps.getSandboxIsolation?.() ?? "unenforced";
	const headBase = git(reqRoot, ["rev-parse", "--verify", `${contest?.start ?? "HEAD"}^{commit}`]);
	const existing = prior ? gd.readGateDecisionArtifacts(group) : [];
	const priorTerm = existing.find(
		({ artifact: a }) => a.outcome === "winner" || a.outcome === "no-winner" || a.outcome === "exhausted",
	);
	const prov = await wt.openCompeteWorktrees({
		root: reqRoot,
		group,
		candidates: compete.candidates,
		teamSize,
		baseline: prior?.record.dispatch.baseCommit ?? headBase,
		reclaim: Boolean(prior),
		skipCreate: Boolean(priorTerm),
		...(prior ? { replayed: new Set(prior.replayed.keys()) } : {}),
		...(contest?.without ? { without: contest.without } : {}),
	});
	const { ownership: own, root, baseline, worktrees: wts, byStep } = prov;
	let teams = new Map<number, ag.PeerCollective>();
	try {
		if (!priorTerm) {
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
	} catch (e) {
		if (own) await wt.cleanupCompeteGroup(own).catch(() => {});
		throw e;
	}

	const prot = [
		...(deps.dispatch.protectedArtifactState?.().artifacts.map((a) => a.path) ?? []),
		...(contest?.protectedPaths ?? []),
	];
	const st: RoundState = {
		input,
		group,
		root,
		baseline,
		prot,
		wts,
		...(prior ? { prior } : {}),
		...(priorTerm ? { priorTerm } : {}),
		colRef: null,
		tasks: new Map(),
		live: new Map(),
		refused: new Set(),
		refusals: [],
		decisions: [...existing],
		winner: null,
		keptDiffs: [],
		stopped: false,
		decided: false,
		scEval: null,
		actWts: [],
		actCands: [],
		subjects: [],
	};
	const finalErrs: unknown[] = [];
	let foldersLeft: string[] = [];
	let released = false;
	let teamsDone = false;
	const cleanup = async (aborted: boolean) => {
		if (!teamsDone) {
			teamsDone = true;
			for (const t of teams.values())
				await ag.closeCollective(t.ledger, t.collective, aborted).catch((e) => finalErrs.push(e));
		}
		if (!released) {
			released = true;
			if (own && (!priorTerm || !st.winner || st.winner.applied))
				foldersLeft = await wt.releaseCompeteGroup(
					own,
					!contest && st.winner && !st.winner.applied ? st.winner : null,
					wts,
					finalErrs,
				);
		}
	};
	const ownerId = input.reservationOwnerId ?? base.reservation?.ownerId ?? "";
	const hasJudge = contest?.pick !== "vote" && contest?.pick !== "none";
	const requests = prior
		? prior.plan.steps.map((s) => prior.record.dispatch.requests[s.id] as DispatchRequest)
		: buildRequests(input, group, root, baseline, ownerId, wts, hasJudge);
	const fleetOpts = contest
		? {}
		: {
				baseCommit: baseline,
				select: compete.select,
				turnId: input.turnId,
				turnConstraints: input.turnConstraints,
				hostRun: input.hostRun,
				deadlineAt,
				compete: { group, root, autonomy, candidates: compete.candidates, team: teamSize },
			};
	const launchInput: detach.DispatchPlanLaunchInput = {
		deps,
		requests,
		mode: "compete",
		sessionId,
		origin,
		...fleetOpts,
		reservationOwnerId: ownerId || undefined,
		timeoutMs: effTimeout,
		signal,
		envelope,
		onUpdate: input.onUpdate,
		...(prior ? { resume: prior } : {}),
		adapter: {
			ledgerId,
			ledgerSettle: {
				kind: "winner",
				confirm: autonomy === "yolo" || contest ? "policy" : "operator",
				...(compete.select ? { select: "score" as const } : {}),
			},
			...(teamSize > 1 ? { ledgerRoot: group } : {}),
			stepSeat: (s) => {
				const w = byStep.get(s.id);
				return w ? { member: `m${w.index}`, slot: w.index } : undefined;
			},
			onCollectiveOpened: (h) => {
				st.colRef = { ledger: h.ledgerId, collective: h.collectiveId };
			},
			onLedgerUnavailable: () => {
				if (contest) throw new Error(`contest ${contest.id}: its ledger takes no more rounds`);
			},
			shouldRunStep: (s, _r, sig) => (s.id === "judge-1" ? selectBeforeJudge(st, sig) : true),
			async beforeCollectiveClose(ref) {
				st.colRef ??= ref;
				const aborted = st.stopped || signal?.aborted === true;
				try {
					if (!aborted && !hasJudge && !st.cap) {
						const c = await captureCandidates(st, new AbortController().signal);
						if (st.actCands.every((x) => gr.isPipelineStepFailure(x))) {
							st.subjects = st.actCands.map((x) => gr.subjectRef(x));
							const pkt = buildCompeteJudgePacket(
								st.actWts.map((w, i) => ({ ...w, index: i + 1 })),
								c.evidence,
							);
							await saveVerdict(st, "no-winner", "no coder finished a change", pkt.digest);
							st.needsDecision = "no coder finished a change";
						}
					} else if (!aborted && hasJudge && !st.decided && st.preJudge === true) {
						st.needsDecision = "judge was canceled; the operator decides";
						await saveVerdict(st, "no-winner", st.needsDecision, st.prepJudge?.pkt.digest ?? sha256Hex(group));
					}
				} finally {
					await cleanup(aborted);
				}
				return undefined;
			},
		},
		hooks: {
			onAdmitted: (_s, adm) => {
				if (own) wt.registerCompeteGroupRun(own, adm);
			},
			onRunSettled: (_s, id) => {
				if (own) wt.settleCompeteGroupRun(own, id);
				contest?.onSettled();
			},
			onAdmissionError: (s, err) => {
				if (!contest || s.executionRole === "judge" || signal?.aborted) return false;
				const w = byStep.get(s.id);
				if (!contest.admission.aborted || !call.isAdmissionCancellation(err)) {
					st.refusals.push(err);
					contest.onRefused(w ? `candidate ${wt.competeCandidateTag(w.index, w.member)}` : s.id, competeErrorMessage(err));
				}
				st.refused.add(s.id);
				return true;
			},
			prepareOptions: (s) =>
				contest
					? {
							...(s.executionRole !== "judge" ? { signal: contest.admission } : {}),
							...(deadlineAt !== undefined ? { deadlineAt } : {}),
						}
					: undefined,
			prepareStep: (s, req, _h, _d, restarted) => {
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
				if (w && restarted && own) wt.createCandidateWorktree(own, w.index, baseline, w.member, { reset: true });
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
			async onStepSettled(s, run, seat) {
				if (seat?.task) st.tasks.set(s.id, seat.task);
				st.live.set(s.id, run);
				if (s.id === "judge-1" && !signal?.aborted && !st.stopped) await settleJudge(st, run);
			},
		},
	};
	const buildOutcome = (launch: ReturnType<typeof detach.launchDispatchPlan>): CompeteOutcome => {
		const isStopped = st.stopped || launch.expired() || signal?.aborted === true;
		const runs = launch.runs();
		const sbs = st.actCands.length
			? st.actCands.map((c) => ({ sandbox: c.sandbox }))
			: runs.filter((r) => r.receipt.gate?.role === "candidate").map((r) => ({ sandbox: r.receipt.safety?.sandbox }));
		const isolation: ag.ContestIsolation =
			deps.getSandboxIsolation && configured !== "enforced" ? "unenforced" : ag.contestIsolationOf(sbs);
		const board = ag.renderCompetitorsBoard(launch.collective() ?? st.colRef, isolation);
		if (isStopped)
			return {
				stopped: true,
				runs,
				decisions: st.decisions,
				group,
				winner: null,
				isolation,
				board,
				needsDecision: signal?.aborted
					? "compete dispatch aborted"
					: `compete dispatch timed out after ${effTimeout ?? 0}ms`,
				foldersLeft,
			};
		return {
			runs,
			decisions: st.decisions,
			group,
			winner: st.winner,
			isolation,
			board,
			...(st.scoreboard ? { scoreboard: st.scoreboard } : {}),
			...(st.needsDecision ? { needsDecision: st.needsDecision } : {}),
			...(st.winner === null && st.keptDiffs.length ? { preservedDiffs: st.keptDiffs } : {}),
			...(st.kept ? { kept: st.kept } : {}),
			...(st.others ? { others: st.others } : {}),
			foldersLeft,
		};
	};
	return { st, launchInput, finalErrs, cleanup, buildOutcome };
}

export async function runCompete(input: CompeteInput): Promise<CompeteOutcome> {
	const s = await prepareSession(input);
	let err: unknown = null;
	let launch: ReturnType<typeof detach.launchDispatchPlan> | undefined;
	try {
		launch = detach.launchDispatchPlan(s.launchInput, false);
		await detach.waitDispatchPlan(input.deps, launch, { background: input.background, operatorMail: input.operatorMail });
	} catch (e) {
		err = e;
	}
	if (err instanceof Error && err.name === "DispatchBackgroundedError") throw err;
	await s.cleanup(err !== null || input.signal?.aborted === true);
	if (s.finalErrs.length) {
		const why = [...new Set(s.finalErrs)].map(competeErrorMessage).join("; ");
		throw new Error(
			err !== null
				? `${competeErrorMessage(err)}; compete finalization also failed: ${why}`
				: `compete finalization failed: ${why}`,
		);
	}
	if (err !== null) throw err;
	if (!launch) throw new Error("compete lifecycle produced no outcome");
	return s.buildOutcome(launch);
}

export async function runCompeteDetached(input: CompeteInput): Promise<ToolResult> {
	const s = await prepareSession(input);
	try {
		return await detach.runDetached(s.launchInput);
	} catch (e) {
		await s.cleanup(true);
		throw e;
	}
}

export async function resumeCompetePlan(
	deps: call.RegisteredDispatchToolDeps,
	item: ResumableDispatchPlan,
	opts: {
		timeoutMs: number | undefined;
		envelope: dt.DispatchEnvelopeSettings | undefined;
		turnConstraints: TurnConstraints | undefined;
		signal?: AbortSignal | undefined;
		onStarted?: (() => void) | undefined;
	},
): Promise<string> {
	await gr.recoverPendingGateEvidence(deps);
	const saved = item.record.dispatch;
	const meta = saved.compete;
	const first = saved.requests["candidate-1"];
	if (!meta || !first) throw new Error(`compete resume: missing compete metadata on ${item.record.id}`);
	const j = saved.requests["judge-1"];
	const s = await prepareSession({
		deps,
		base: { ...first, cwd: meta.root },
		compete: {
			candidates: meta.candidates,
			...(meta.team > 1 ? { team: meta.team } : {}),
			...(saved.select ? { select: saved.select } : {}),
			...(j
				? { judge: { agent: j.agentId, ...(j.route ? { route: j.route } : {}), ...(j.host ? { host: j.host } : {}) } }
				: {}),
		},
		autonomy: meta.autonomy as AutonomyLevel,
		sessionId: saved.sessionId,
		turnId: saved.turnId,
		turnConstraints: opts.turnConstraints,
		hostRun: saved.hostRun,
		timeoutMs: opts.timeoutMs,
		envelope: opts.envelope,
		deadlineAt: saved.deadlineAt,
		signal: opts.signal,
		resume: item,
	});
	try {
		const res = await detach.runDetached(s.launchInput, opts.onStarted);
		if (res.kind === "error") throw new Error(res.message);
		return res.output;
	} catch (e) {
		if (s.st.decided) return s.st.colRef ? `${s.st.colRef.ledger}/${s.st.colRef.collective}` : meta.group;
		await s.cleanup(true);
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
