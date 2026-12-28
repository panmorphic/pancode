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
import type { DispatchRequest, DispatchSelectRule } from "../domains/dispatch/contract.js";
import { packetProvenance } from "../domains/dispatch/evidence-packet.js";
import { gateDeciderAgentId, withRunRole } from "../domains/dispatch/execution-role.js";
import type { ExecutionStepResult } from "../domains/dispatch/execution-scheduler.js";
import { findResumablePlans, type ResumableDispatchPlan } from "../domains/dispatch/fleet-resume.js";
import * as gd from "../domains/dispatch/gate-decisions.js";
import * as pr from "../domains/dispatch/gate-role-prompts.js";
import { narrowDispatchIntentToReadOnly, withDispatchIntentWriteRoots } from "../domains/dispatch/intent.js";
import { extractStructuredCommitAuthorship, taskWorktreeCommitMessage } from "../domains/dispatch/merge-gate.js";
import { dispatchOwnerOf } from "../domains/dispatch/ownership.js";
import { recordRunLanding } from "../domains/dispatch/run-directory-records.js";
import type { RunGateSubjectRef, RunGateSubjectScore, RunResult } from "../domains/dispatch/types.js";
import { workspaceCheckpointRef } from "../domains/dispatch/workspace-checkpoint.js";
import * as wt from "../domains/dispatch/worktree/compete-worktrees.js";
import * as bd from "../domains/dispatch/worktree/worktree-branch-diff.js";
import { git, gitErrorOutput, gitFailureReason } from "../domains/dispatch/worktree/worktree-git.js";
import type { AutonomyLevel } from "../lib/autonomy/autonomy.js";
import { LEDGER_VERDICT_MAX_SCORES } from "../lib/worker-wire/agentives.js";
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
const HEX_64 = /^[0-9a-f]{64}$/;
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
	sandbox?: NonNullable<RunResult["safety"]>["sandbox"];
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

export interface CompeteInput
	extends Pick<
		detach.DispatchPlanLaunchInput,
		| "deps"
		| "turnId"
		| "turnConstraints"
		| "hostRun"
		| "reservationOwnerId"
		| "timeoutMs"
		| "signal"
		| "onUpdate"
		| "envelope"
		| "deadlineAt"
	> {
	sessionId?: string | null | undefined;
	base: DispatchRequest;
	compete: dt.DispatchCompeteSettings;
	autonomy: AutonomyLevel;
	gateTelemetry?: TelemetryContext | undefined;
	background?: detach.BackgroundSwitch | undefined;
	operatorMail?: OperatorMailChannel | undefined;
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
type Ctx = {
	input: CompeteInput;
	group: string;
	root: string;
	baseline: string;
	prot: string[];
	prior?: ResumableDispatchPlan;
	priorTerm?: Dec;
	own: wt.CompeteGroupOwnership | null;
	wts: wt.CandidateWorktree[];
	wtByStep: Map<string, wt.CandidateWorktree>;
	teams: Map<number, ag.PeerCollective>;
	colRef: LedgerBoardRef | null;
	tasks: Map<string, string>;
	live: Map<string, out.CompletedRun>;
	refused: Set<string>;
	refusals: unknown[];
	decisions: Dec[];
	finalErrs: unknown[];
	winner: Winner | null;
	scoreboard?: Scoreboard;
	needsDecision?: string;
	keptDiffs: KeptDiff[];
	kept?: CompeteOutcome["kept"];
	others?: string;
	foldersLeft: string[];
	stopped: boolean;
	decided: boolean;
	cap?: {
		stats: string[];
		evidence: Evidence;
		diffs: KeptDiff[];
		outside: Map<string, string[]>;
		commits: Map<string, string>;
	};
	scEval: Awaited<ReturnType<typeof scoreCandidates>>;
	actWts: wt.CandidateWorktree[];
	actCands: Cand[];
	subjects: RunGateSubjectRef[];
	prepJudge?: JudgePrep;
	preJudge?: boolean;
};

const pathList = ({ count, paths }: NonNullable<ReturnType<typeof bd.leftUncommittedReport>>) =>
	`${paths.join(", ")}${count > paths.length ? `, +${count - paths.length} more` : ""}`;
const outsideText = (paths: ReadonlyArray<string>) => {
	const r = bd.leftUncommittedReport(paths);
	return r ? `${r.count} (${pathList(r)})` : "";
};
const digest64 = (v: string | undefined, fb: string) => {
	const s = v?.startsWith("sha256:") ? v.slice(7) : v;
	return s && HEX_64.test(s) ? s : sha256Hex(fb);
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

function sealedCand(deps: dt.DispatchToolDeps, step: ExecutionStepResult): Cand {
	const v = gr.readVerifiedGateRun(deps, step.terminalRunId, step.runDigest);
	if (!v) throw new Error(`compete recovery: cannot verify sealed candidate run ${step.terminalRunId}`);
	const { settled, result } = v.record;
	const data = result?.state === "resolved" ? result.value : undefined;
	const o = data?.output;
	const hv = settled.hostVerification;
	const sb = settled.envelope?.sandbox;
	const dir = telemetryObjectsDirectory(telemetryRunDirectory(pancodeStateDir(), v.runId));
	return {
		...v,
		executionRole: v.row.executionRole,
		resultPath: join(dir, `${settled.result.id}.json`),
		...(o ? { output: { state: o.state, text: o.text, bytes: o.bytes, truncated: o.truncated } } : {}),
		...(hv && data?.hostVerification
			? {
					hostVerification: {
						status: hv.status,
						...(data.hostVerification.reason ? { reason: data.hostVerification.reason } : {}),
						checks: data.hostVerification.checks,
					},
				}
			: {}),
		...(sb
			? {
					sandbox: {
						mode: sb.confinesWrites ? "enforced" : "off",
						backend: sb.backend ?? null,
						available: sb.confinesWrites,
						unconfined: !sb.confinesWrites,
					},
				}
			: {}),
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
	return [
		head,
		...entries.map((e) => {
			const lbl = wt.competeCandidateTag(e.candidate, e.member);
			if (e.status === "out") return `- candidate ${lbl} (${e.runId}): out (${e.reason ?? "ineligible"})`;
			const fl = [...(e.tied ? ["tied"] : []), ...(e.winner ? ["winner"] : [])];
			return `- candidate ${lbl} (${e.runId}): ${e.value}${e.receipt ? ` [receipt ${e.receipt.slice(0, 12)}]` : ""}${fl.length ? ` (${fl.join(", ")})` : ""}`;
		}),
	].join("\n");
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
): string | null {
	if (gr.isPipelineStepFailure(c)) return "builder failed";
	if (outPaths.length && (scored || (!start && c.hostVerification))) {
		const t = outsideText(outPaths);
		return scored
			? `changes outside write roots (${t})`
			: `changes outside write roots (${t}); host verification ran on the wider worktree and is stale`;
	}
	if (scored && c.leftUncommitted)
		return `left uncommitted changes (${c.leftUncommitted.count}: ${pathList(c.leftUncommitted)})`;
	if (c.hostVerification && c.hostVerification.status !== "verified")
		return `declared host checks did not pass (${c.hostVerification.status})`;
	const b = bd.protectedPathsChangedByWorktreeBranch(root, w.branch, prot, start);
	return b.length ? `changes protected artifact(s): ${b.join(", ")}` : null;
}

async function scoreCandidates(
	ctx: Ctx,
	select: DispatchSelectRule,
	outside: ReadonlyMap<string, string[]>,
	commits: ReadonlyMap<string, string>,
	signal: AbortSignal,
) {
	const {
		root,
		baseline,
		prot,
		actWts: wts,
		actCands: cands,
		input: { contest },
	} = ctx;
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
			const m =
				turn?.rest[i] ??
				(await measure.measureCommitInCleanCheckout({ ...cfg, commit: rec.commit }).then(
					(o) => (o.ok ? { ok: true as const, values: [o.value], receipt: o.receipt } : o),
					(e: unknown) => ({ ok: false as const, reason: competeErrorMessage(e) }),
				));
			if (signal.aborted) return null;
			if (!m.ok) {
				rec.entry.reason = `measure failed: ${m.reason}`;
				continue;
			}
			const score: RunGateSubjectScore = { check, metric, value: pg.median(m.values), receipt: m.receipt };
			rec.subject = { ...rec.subject, score };
			const { reason: _, ...tag } = rec.entry;
			rec.entry = { ...tag, status: "scored", value: score.value, receipt: score.receipt };
			scored.push({ rec, score, ...(turn ? { gain: pg.pairedGain(direction, turn.base, m.values) } : {}) });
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
		const again = sec.rest[0];
		const g = again?.ok === true ? pg.pairedGain(direction, sec.base, again.values) : undefined;
		if (g && pg.gainImproves(g, contest?.minGain)) lead.gain = g;
		else {
			best = [];
			lead.rec.entry.reason = `not confirmed when measured again: ${g ? pg.formatGain(g) : again?.ok === false ? again.reason : "no result"}`;
		}
	}
	for (const { rec } of best) rec.entry[best.length === 1 ? "winner" : "tied"] = true;
	const funnel = { produced: cands.length, verified: scored.length, tied: best.length > 1 ? best.length : 0 };
	return {
		select,
		bestValue,
		subjects: recs.map((r) => r.subject),
		verdictScores: scored.map(({ rec: { w }, score }) => ({
			slot: w.index,
			...(w.member !== undefined ? { member: w.member } : {}),
			...score,
		})),
		bestPositions: best.map(({ rec }) => rec.pos),
		gains: new Map(scored.flatMap(({ rec, gain }) => (gain ? [[rec.pos, gain] as const] : []))),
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
): DispatchRequest[] {
	const { deps, base, compete, contest } = input;
	const team = compete.team ?? 1;
	const teamTask = pr.renderCompeteTeamMemberTask(base.task, team);
	const task = contest?.record === undefined ? teamTask : `${teamTask}\n\n${contest.record}`;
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
		const pinned = plan.withResolvedPlanTaskPin(
			withRunRole(raw, roles),
			compete.resolvedTasks?.find((t) => t.role === "candidate" && t.position === pos + 1),
		);
		if (contest) {
			const { resolvedVerification: _, ...coder } = pinned;
			return coder;
		}
		const checks = pinned.resolvedVerification ?? [];
		return checks.length ? { ...pinned, ...wt.candidateVerification(root, w, checks) } : pinned;
	});
	if (!hasJudge) return cands;
	const j = compete.judge;
	const judgeReq = plan.withResolvedPlanTaskPin(
		{
			agentId: gateDeciderAgentId(j?.agent),
			...Object.fromEntries(JCOPY.filter((k) => base[k] !== undefined).map((k) => [k, base[k]])),
			executionRole: "judge",
			task: JUDGE_STUB,
			systemPrompt: pr.JUDGE_GATE_PROMPT,
			readOnly: true,
			cwd: root,
			intent: gr.judgeIntent(narrowDispatchIntentToReadOnly(base.intent ?? withDispatchIntentWriteRoots(undefined, []))),
			reservation: { ownerId, memberId: "judge-1" },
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
	return [...cands, judgeReq];
}

async function captureAll(ctx: Ctx, signal: AbortSignal) {
	if (ctx.cap) return ctx.cap;
	const { deps, base, contest } = ctx.input;
	ctx.actWts = [];
	ctx.actCands = [];
	const actIds: string[] = [];
	for (let i = 0; i < ctx.wts.length; i += 1) {
		const id = `candidate-${i + 1}`;
		if (ctx.refused.has(id)) continue;
		const l = ctx.live.get(id);
		const rep = !l ? ctx.prior?.replayed.get(id) : undefined;
		const c: Cand | undefined = l
			? {
					...l.receipt,
					resultPath: runResultPath(l.receipt),
					...(l.readOnly ? { readOnly: true } : {}),
					...(l.leftUncommitted ? { leftUncommitted: l.leftUncommitted } : {}),
					...(l.receipt.safety?.sandbox ? { sandbox: l.receipt.safety.sandbox } : {}),
				}
			: rep
				? sealedCand(deps, rep)
				: undefined;
		if (!c) continue;
		ctx.actWts.push(ctx.wts[i] as wt.CandidateWorktree);
		ctx.actCands.push(c);
		actIds.push(id);
	}
	if (ctx.refusals.length && ctx.actCands.every((c) => gr.isPipelineStepFailure(c)))
		throw new Error(`compete candidate admission failed: ${ctx.refusals.map(competeErrorMessage).join("; ")}`);
	if (ctx.colRef) {
		for (let i = 0; i < ctx.actWts.length; i += 1) {
			const w = ctx.actWts[i];
			const c = ctx.actCands[i];
			if (w && c)
				ag.recordSettledCandidateSeat(ctx.colRef, ctx.tasks.get(actIds[i] ?? ""), w.index, {
					runId: c.runId,
					agentId: c.agentId,
					...(c.host ? { host: c.host } : {}),
					connectionId: c.connectionId,
					wireModelId: c.wireModelId,
					outcome: ag.ledgerOutcomeOf(c.outcome ?? "failed"),
					evidence: c.outcomeDetail,
				});
		}
	}
	const gates = contest ? (base.resolvedVerification ?? []) : [];
	const outside = new Map<string, string[]>();
	const commits = new Map<string, string>();
	const stats: string[] = [];
	const evidence: Evidence = [];
	const diffs: KeptDiff[] = [];
	for (const [i, w] of ctx.actWts.entries()) {
		const c = ctx.actCands[i] as Cand;
		const failed = gr.isPipelineStepFailure(c);
		const tag = wt.competeCandidateTag(w.index, w.member);
		let note = "";
		if (!c.readOnly) {
			const attr = deps.dispatch.observedRunWriteAttribution?.(c.runId) ?? null;
			const rec =
				!attr || (attr.downgrades ?? []).some((e) => e.reason === "incomplete_tool_telemetry") ? null : attr.recorded;
			const msg =
				taskWorktreeCommitMessage({ task: base.task, partial: failed, ...extractStructuredCommitAuthorship(c.output) }) ??
				`pancode compete ${ctx.group} candidate ${tag}`;
			const roots = base.intent?.writeRoots?.length ? base.intent.writeRoots.map((p) => resolve(w.path, p)) : undefined;
			const aid = c.executionRole === "builder" || c.executionRole === "recovery" ? c.agentId : undefined;
			const done = await wt.commitCandidateWork(w, msg, rec, roots, aid);
			commits.set(tag, done.accounted.commit);
			const left = bd.leftUncommittedReport(done.leftUncommitted);
			if (left) c.leftUncommitted = left;
			if (done.outsideRoots.length) {
				outside.set(tag, done.outsideRoots);
				note = `; ${c.hostVerification ? "outside write roots (uncommitted, verification stale)" : "outside write roots (uncommitted)"}: ${outsideText(done.outsideRoots)}`;
			}
		}
		const commit = commits.get(tag);
		if (contest && commit && !failed && gates.length) {
			const hv = await measure.verifyCommitInCleanCheckout({
				root: ctx.root,
				commit,
				baseline: contest.tooling,
				checks: gates,
				settings: readLayeredSettings(ctx.root).settings,
				runId: `${c.runId}-gate-${commit.slice(0, 12)}`,
				signal,
			});
			if (hv) c.hostVerification = hv;
		}
		const stat = bd.worktreeBranchDiffStat(ctx.root, w.branch, contest?.start);
		stats.push(failed ? `builder failed (${stat}${note})` : `${stat}${note}`);
		const diff = bd.worktreeBranchDiff(ctx.root, w.branch, contest?.start);
		evidence.push({
			receipt: {
				...c,
				exitCode: c.exitCode ?? 1,
				output: c.output ?? { state: "final", text: "", bytes: 0, truncated: false },
			},
			resultPath: c.resultPath,
			diff,
		});
		if (diff && diff.stat !== "no changes")
			diffs.push({
				candidate: w.index,
				...(w.member !== undefined ? { member: w.member } : {}),
				runId: c.runId,
				ref: workspaceCheckpointRef("compete", `${ctx.group}:${tag}`),
				stat: diff.stat,
				diff: clipDiff(diff.patch),
			});
	}
	ctx.cap = { stats, evidence, diffs, outside, commits };
	ctx.keptDiffs = diffs;
	if (contest && ctx.colRef) {
		const attempts = ag.heldLedger(ctx.colRef.ledger)?.collective(ctx.colRef.collective)?.attempts ?? [];
		for (const [pos, w] of ctx.actWts.entries()) {
			const c = ctx.actCands[pos];
			const commit = commits.get(wt.competeCandidateTag(w.index));
			const end = attempts.find((a) => a.run === c?.runId)?.end;
			if (!c || !commit || !end) continue;
			const facts = await ag.submissionGitFacts(ctx.root, ctx.baseline, commit);
			if (!facts) continue;
			const fail = gateFail(w, c, [], ctx.root, ctx.prot, false, contest.start);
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
				{ ledger: ctx.colRef.ledger, collective: ctx.colRef.collective, member: `m${w.index}` },
				{ ...facts, commit, base: ctx.baseline, run: c.runId, end: end.entry, ...(check ? { check } : {}) },
			);
		}
	}
	return ctx.cap;
}

async function applyWinnerBranch(arg: {
	root: string;
	branch: string;
	baseline?: string | undefined;
	group: string;
	wRef: NonNullable<gd.GateDecisionArtifact["winner"]>;
	winDec: Dec;
	auth: Auth;
	planHash: string;
	tel: TelemetryContext | undefined;
	agentId?: string | undefined;
}): Promise<
	| { ok: true; confirmation: Dec }
	| { ok: false; stage: "pre" | "merge" | "post"; reason: string; confirmation?: Dec | undefined }
> {
	const { root, branch, baseline, group, wRef, winDec, auth, planHash, tel, agentId } = arg;
	const existing = gd
		.readGateDecisionArtifacts(group)
		.find(({ artifact: a }) => a.outcome === auth.outcome && a.confirmation?.id === winDec.artifact.id);
	const detail =
		auth.outcome === "operator-confirmed"
			? `operator confirmation ${auth.requestId} (${auth.requestedBy}) approved ${branch} under dispatch plan ${planHash}`
			: `yolo applied ${branch} under dispatch plan ${planHash}`;
	const write = () =>
		gd.materializePendingGateDecision(
			gd.stagePendingGateDecision(
				{
					group,
					topology: "compete",
					cycle: 1,
					outcome: auth.outcome,
					subjects: [wRef.subject],
					winner: wRef,
					confirmation: { id: winDec.artifact.id, digest: winDec.artifact.integrity.digest },
					detail,
				},
				{ ...(tel ? { telemetry: tel } : {}), resourceRoot: root },
			),
		);
	let conf = existing;
	if (auth.outcome === "operator-confirmed" && !conf) {
		try {
			conf = await write();
		} catch (e) {
			return { ok: false, stage: "pre", reason: competeErrorMessage(e) };
		}
	}
	const already = wt.alreadyMergedLanding(root, branch, baseline);
	let landing = already?.landing;
	if (!already) {
		const merged = wt.mergeWinnerBranch(root, branch, agentId);
		if (!merged.ok) return { ok: false, stage: "merge", reason: merged.reason, confirmation: conf };
		landing = merged.landing;
	}
	recordRunLanding(wRef.subject.runId, landing);
	if (auth.outcome === "yolo-applied" && !conf) {
		try {
			conf = await write();
		} catch (e) {
			return { ok: false, stage: "post", reason: competeErrorMessage(e) };
		}
	}
	return conf ? { ok: true, confirmation: conf } : { ok: false, stage: "post", reason: "missing confirmation" };
}

async function saveVerdict(
	ctx: Ctx,
	outcome: "winner" | "no-winner" | "exhausted",
	detail: string,
	packet: string,
	wRef?: NonNullable<gd.GateDecisionArtifact["winner"]>,
	judge?: { receipt: RunResult; pending?: gd.PendingGateDecisionHandle; subjects?: ReadonlyArray<RunGateSubjectRef> },
) {
	ctx.decided = true;
	const draft: gd.GateDecisionDraft = {
		group: ctx.group,
		topology: "compete",
		cycle: 1,
		outcome,
		subjects: [...(judge?.subjects ?? ctx.subjects)],
		...(judge ? { decider: gr.subjectRef(judge.receipt), correlation: correlation(ctx.actCands, judge.receipt) } : {}),
		...(wRef ? { winner: wRef } : {}),
		detail,
	};
	const tel = ctx.input.gateTelemetry ? { telemetry: ctx.input.gateTelemetry } : {};
	const rec = judge?.pending
		? await gd.finalizePendingGateDecision(judge.pending, draft)
		: await gd.materializePendingGateDecision(gd.stagePendingGateDecision(draft, { ...tel, resourceRoot: ctx.root }));
	ctx.decisions.push(rec);
	const scores = ctx.scEval?.verdictScores.length
		? ctx.scEval.verdictScores.slice(0, LEDGER_VERDICT_MAX_SCORES).map((e) => ({
				member: `m${e.slot}`,
				...(e.member !== undefined ? { teamMember: e.member } : {}),
				check: e.check.slice(0, 256),
				metric: e.metric.slice(0, 200),
				value: e.value,
				receipt: digest64(e.receipt, `${e.slot}:${e.member ?? 0}:${e.check}:${e.metric}:${e.value}`),
			}))
		: undefined;
	const vid = ctx.colRef
		? ag.recordVerdict(ctx.colRef, {
				outcome,
				cycle: 1,
				decision: rec.artifact.id.slice(0, 200),
				packet: digest64(packet, rec.artifact.id),
				...(outcome === "winner" && wRef ? { winner: `m${wRef.index}` } : {}),
				...(outcome === "winner" && wRef?.member !== undefined ? { winnerMember: wRef.member } : {}),
				...(scores ? { scores } : {}),
			})
		: null;
	return { rec, vid };
}

async function applyYolo(
	ctx: Ctx,
	w: NonNullable<gd.GateDecisionArtifact["winner"]>,
	winDec: Dec,
	vid: string | null,
	agentId?: string,
) {
	const res = await applyWinnerBranch({
		root: ctx.root,
		branch: w.branch,
		baseline: ctx.baseline,
		group: ctx.group,
		wRef: w,
		winDec,
		auth: { outcome: "yolo-applied" },
		planHash: ctx.input.base.plan?.hash ?? "unavailable",
		tel: ctx.input.gateTelemetry,
		agentId,
	});
	if (!res.ok) {
		if (res.stage === "merge") {
			ctx.needsDecision = `winner candidate ${wt.competeCandidateTag(w.index, w.member)} merge was refused (${res.reason}); its branch ${w.branch} is preserved`;
			return false;
		}
		throw new Error(
			`winner ${w.branch} merged but yolo application evidence failed: ${res.reason}; branch preserved for recovery`,
		);
	}
	if (!ctx.decisions.some((d) => d.artifact.id === res.confirmation.artifact.id)) ctx.decisions.push(res.confirmation);
	if (vid && ctx.colRef) ag.recordDecision(ctx.colRef, vid, "apply");
	return true;
}

async function landWinner(
	ctx: Ctx,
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
	const wRef = { ...id, subject: subj };
	const { rec, vid } = await saveVerdict(ctx, "winner", detail, packet, wRef, judge);
	ctx.winner = { ...id, applied: false };
	const pos = ctx.actWts.indexOf(picked);
	if (ctx.input.contest) {
		const g = ctx.scEval?.gains.get(pos);
		ctx.kept = {
			commit:
				ctx.cap?.commits.get(wt.competeCandidateTag(picked.index, picked.member)) ??
				git(ctx.root, ["rev-parse", picked.branch]),
			...(g ? { gain: g } : {}),
		};
		if (ctx.input.contest.pick === "improve" && ctx.scEval) ctx.others = formatGains(ctx.scEval);
		return;
	}
	if (ctx.input.autonomy !== "yolo") return;
	const c = ctx.actCands[pos];
	const aid =
		c && !c.readOnly && (c.executionRole === "builder" || c.executionRole === "recovery") ? c.agentId : undefined;
	if (await applyYolo(ctx, wRef, rec, vid, aid)) ctx.winner = { ...id, applied: true };
}

async function shouldRunJudge(ctx: Ctx, sig: AbortSignal): Promise<boolean> {
	if (ctx.preJudge !== undefined) return ctx.preJudge;
	const done = (v: boolean) => {
		ctx.preJudge = v;
		return v;
	};
	const { compete, contest, autonomy, base, deadlineAt } = ctx.input;
	if (ctx.priorTerm) {
		ctx.decided = true;
		const a = ctx.priorTerm.artifact;
		if (a.outcome === "winner" && a.winner) {
			const w = a.winner;
			const id = { index: w.index, ...(w.member !== undefined ? { member: w.member } : {}), branch: w.branch };
			const had = ctx.decisions.some(
				({ artifact: d }) => d.outcome === "yolo-applied" || d.outcome === "operator-confirmed",
			);
			ctx.winner = {
				...id,
				applied: had || (autonomy === "yolo" && !contest && (await applyYolo(ctx, w, ctx.priorTerm, null))),
			};
		} else ctx.needsDecision = a.detail ?? "no winner";
		return done(false);
	}
	if (sig.aborted || (contest && deadlineAt !== undefined && Date.now() >= deadlineAt)) {
		ctx.stopped = true;
		return done(false);
	}
	const c = await captureAll(ctx, sig);
	if (sig.aborted) {
		ctx.stopped = true;
		return done(false);
	}
	const pkt = buildCompeteJudgePacket(
		ctx.actWts.map((w, i) => ({ ...w, index: i + 1 })),
		c.evidence,
	);
	ctx.subjects = ctx.actCands.map((x) => gr.subjectRef(x));
	const noWin = async (d: string) => {
		await saveVerdict(ctx, "no-winner", d, pkt.digest);
		ctx.needsDecision = d;
		return done(false);
	};
	if (!ctx.actCands.length || ctx.actCands.every((x) => gr.isPipelineStepFailure(x)))
		return noWin(contest ? "no coder finished a change" : "every candidate builder failed; nothing to judge");
	if (compete.select) {
		ctx.scEval = await scoreCandidates(ctx, compete.select, c.outside, c.commits, sig);
		if (!ctx.scEval || sig.aborted) {
			ctx.stopped = true;
			return done(false);
		}
		ctx.scoreboard = ctx.scEval.scoreboard;
		ctx.subjects = ctx.scEval.subjects;
		if (!ctx.scEval.bestPositions.length)
			return noWin(
				contest?.pick === "improve" ? formatGains(ctx.scEval) : "no candidate survived gate and score measurement",
			);
		if (ctx.scEval.bestPositions.length === 1) {
			const b = ctx.scEval.bestPositions[0] as number;
			const s = ctx.subjects[b] as RunGateSubjectRef;
			await landWinner(
				ctx,
				ctx.actWts[b] as wt.CandidateWorktree,
				s,
				`selected by score ${ctx.scEval.select.check}.${ctx.scEval.select.metric}=${s.score?.value} (${ctx.scEval.select.direction})`,
				pkt.digest,
			);
			return done(false);
		}
		if (ctx.scEval.bestPositions.length > COMPETE_MAX_CANDIDATES)
			return noWin(
				`${ctx.scEval.bestPositions.length} candidates tied on ${ctx.scEval.select.check}.${ctx.scEval.select.metric}=${ctx.scEval.bestValue}, exceeding the judge limit of ${COMPETE_MAX_CANDIDATES}; the operator decides`,
			);
	}
	const pos = ctx.scEval ? ctx.scEval.bestPositions : ctx.actWts.map((_, p) => p);
	const orig = pos.map((p) => ctx.actWts[p] as wt.CandidateWorktree);
	const jWts = orig.map((w, i) => ({ ...w, index: i + 1 }));
	const jEv = pos.map((p) => c.evidence[p] as Evidence[number]);
	const jSub = pos.map((p) => ctx.subjects[p] as RunGateSubjectRef);
	const jPkt = ctx.scEval ? buildCompeteJudgePacket(jWts, jEv) : pkt;
	const prefix = ctx.scEval
		? `tied on ${ctx.scEval.select.check}.${ctx.scEval.select.metric}=${ctx.scEval.bestValue} (candidates ${orig.map((w) => wt.competeCandidateTag(w.index, w.member)).join(", ")}); `
		: "";
	const task = renderCompeteJudgeTask(
		base.task,
		jWts,
		pos.map((p) => c.stats[p] ?? "unavailable"),
		jEv,
		pr.competePresentationOrder(ctx.group, jWts.length),
	);
	ctx.prepJudge = { pos, wts: jWts, subjects: jSub, pkt: jPkt, prefix, task };
	return done(true);
}

async function settleJudge(ctx: Ctx, jRun: out.CompletedRun) {
	const pj = ctx.prepJudge;
	if (!pj) return;
	const jr = jRun.receipt;
	const jRef = { receipt: jr, subjects: pj.subjects, ...(jRun.pendingGate ? { pending: jRun.pendingGate } : {}) };
	const fail = async (d: string, why: string, o: "no-winner" | "exhausted" = "no-winner") => {
		await saveVerdict(ctx, o, `${pj.prefix}${d}`, pj.pkt.digest, undefined, jRef);
		ctx.needsDecision = why;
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
	const pw = pos !== undefined ? ctx.actWts[pos] : undefined;
	const pc = pos !== undefined ? ctx.actCands[pos] : undefined;
	if (!pw || !pc)
		return fail(
			`judge picked failed or missing candidate ${judged.result.winner}`,
			`judge picked candidate ${judged.result.winner}, whose builder failed; the operator decides`,
		);
	const tag = wt.competeCandidateTag(pw.index, pw.member);
	const gf = gateFail(
		pw,
		pc,
		ctx.cap?.outside.get(tag) ?? [],
		ctx.root,
		ctx.prot,
		ctx.scEval !== null,
		ctx.input.contest?.start,
	);
	if (gf)
		return fail(`judge picked candidate ${tag}: ${gf}`, `judge picked candidate ${tag} (${gf}); the operator decides`);
	const row = ctx.scoreboard?.entries.find((e) => e.candidate === pw.index && e.member === pw.member);
	if (row) row.winner = true;
	const cites = gd.verdictCitesDetail(judged.result.checks);
	await landWinner(
		ctx,
		pw,
		ctx.subjects[pos as number] ?? gr.subjectRef(pc),
		pj.prefix ? `${pj.prefix}judge resolved: ${cites}` : cites,
		pj.pkt.digest,
		jRef,
	);
}

async function openTeams(ledger: string, origin: string, root: string, input: CompeteInput, iso: ag.ContestIsolation) {
	const teams = new Map<number, ag.PeerCollective>();
	const size = input.compete.team ?? 1;
	if (size <= 1) return teams;
	const lim = dt.envelopeLimitsFor(input.envelope, Date.now());
	const n = Math.max(1, input.compete.candidates);
	const env = lim && {
		...(lim.deadlineAt !== undefined ? { deadlineAt: lim.deadlineAt } : {}),
		...(lim.tokens !== undefined ? { tokens: Math.floor(lim.tokens / n) } : {}),
		...(lim.runs !== undefined ? { runs: Math.floor(lim.runs / n) } : {}),
	};
	for (let slot = 1; slot <= input.compete.candidates; slot += 1) {
		const tasks = Array.from({ length: size }, (_, m) => ({
			title: `${input.base.task} (slot ${slot} member ${m + 1})`,
			brief: input.base.task,
			...(input.base.intent?.writeRoots ? { writes: input.base.intent.writeRoots } : {}),
		}));
		teams.set(
			slot,
			await ag.openPeerCollective({
				ledger,
				origin: `${origin}:slot-${slot}`,
				root,
				...(input.base.plan?.hash ? { plan: input.base.plan.hash } : {}),
				isolation: iso,
				...(env ? { envelope: env } : {}),
				tasks,
			}),
		);
	}
	return teams;
}

function renderBoard(ref: LedgerBoardRef | null, iso: ag.ContestIsolation): string | null {
	const view = ref ? ag.readCollective(ref.ledger, ref.collective) : undefined;
	if (!view || !ref) return null;
	const r = view.policy.root;
	const teams = r
		? ag
				.foldLedger(ag.readLedgerSource(ref.ledger).entries)
				.collectives.filter((c) => c.id !== view.id && c.policy.form === "peers" && c.policy.root === r)
		: [];
	return ag.renderCollectiveBoard(view, iso, teams);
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
	let own = prior ? await wt.reclaimCompeteGroup(reqRoot, group) : wt.claimCompeteGroup(reqRoot, group, headBase);
	if (!own && !priorTerm) own = wt.claimCompeteGroup(reqRoot, group, prior?.record.dispatch.baseCommit ?? headBase);
	const root = own?.root ?? resolve(reqRoot);
	const baseline = prior?.record.dispatch.baseCommit ?? own?.baseline ?? headBase;
	const ctx: Ctx = {
		input,
		group,
		root,
		baseline,
		own,
		...(prior ? { prior } : {}),
		...(priorTerm ? { priorTerm } : {}),
		prot: [
			...(deps.dispatch.protectedArtifactState?.().artifacts.map((a) => a.path) ?? []),
			...(contest?.protectedPaths ?? []),
		],
		wts: [],
		wtByStep: new Map(),
		teams: new Map(),
		colRef: null,
		tasks: new Map(),
		live: new Map(),
		refused: new Set(),
		refusals: [],
		decisions: [...existing],
		finalErrs: [],
		winner: null,
		keptDiffs: [],
		foldersLeft: [],
		stopped: false,
		decided: false,
		scEval: null,
		actWts: [],
		actCands: [],
		subjects: [],
	};
	let released = false;
	let teamsDone = false;
	const cleanup = async (aborted: boolean) => {
		if (!teamsDone) {
			teamsDone = true;
			for (const t of ctx.teams.values())
				await ag.closeCollective(t.ledger, t.collective, aborted).catch((e) => ctx.finalErrs.push(e));
		}
		if (!released) {
			released = true;
			if (ctx.own && (!ctx.priorTerm || !ctx.winner || ctx.winner.applied))
				ctx.foldersLeft = await wt.releaseCompeteGroup(
					ctx.own,
					!contest && ctx.winner && !ctx.winner.applied ? ctx.winner : null,
					ctx.wts,
					ctx.finalErrs,
				);
		}
	};
	const members: ReadonlyArray<number | undefined> =
		teamSize > 1 ? Array.from({ length: teamSize }, (_, i) => i + 1) : [undefined];
	try {
		if (!priorTerm && own) {
			let pos = 0;
			for (let idx = 1; idx <= compete.candidates; idx += 1) {
				for (const m of members) {
					const id = `candidate-${++pos}`;
					const w = wt.createCandidateWorktree(
						own,
						idx,
						baseline,
						m,
						prior?.replayed.has(id) ? { reuse: true } : prior ? { reset: true } : undefined,
					);
					ctx.wts.push(w);
					ctx.wtByStep.set(id, w);
					if (!prior?.replayed.has(id) && contest?.without?.candidate === idx) contest.without.removeFrom?.(w.path);
				}
			}
			ctx.teams = await openTeams(ledgerId, origin, group, input, configured);
		}
	} catch (e) {
		await cleanup(true);
		throw e;
	}

	const ownerId = input.reservationOwnerId ?? base.reservation?.ownerId ?? "";
	const hasJudge = contest?.pick !== "vote" && contest?.pick !== "none";
	const requests = prior
		? prior.plan.steps.map((s) => prior.record.dispatch.requests[s.id] as DispatchRequest)
		: buildRequests(input, group, root, baseline, ownerId, ctx.wts, hasJudge);
	const launchInput: detach.DispatchPlanLaunchInput = {
		deps,
		requests,
		mode: "compete",
		sessionId,
		ledgerId,
		origin,
		ledgerSettle: {
			kind: "winner",
			confirm: autonomy === "yolo" || contest ? "policy" : "operator",
			...(compete.select ? { select: "score" as const } : {}),
		},
		...(teamSize > 1 ? { ledgerRoot: group } : {}),
		...(contest
			? {}
			: {
					baseCommit: baseline,
					select: compete.select,
					turnId: input.turnId,
					turnConstraints: input.turnConstraints,
					hostRun: input.hostRun,
					deadlineAt,
					compete: { group, root, autonomy, candidates: compete.candidates, team: teamSize },
				}),
		reservationOwnerId: ownerId || undefined,
		timeoutMs: effTimeout,
		signal,
		envelope,
		onUpdate: input.onUpdate,
		...(prior ? { resume: prior } : {}),
		hooks: {
			stepSeat: (s) => {
				const w = ctx.wtByStep.get(s.id);
				return w ? { member: `m${w.index}`, slot: w.index } : undefined;
			},
			onCollectiveOpened: (h) => {
				ctx.colRef = { ledger: h.ledgerId, collective: h.collectiveId };
			},
			onLedgerUnavailable: () => {
				if (contest) throw new Error(`contest ${contest.id}: its ledger takes no more rounds`);
			},
			onAdmitted: (_s, adm) => {
				if (ctx.own) wt.registerCompeteGroupRun(ctx.own, adm);
			},
			onRunSettled: (_s, id) => {
				if (ctx.own) wt.settleCompeteGroupRun(ctx.own, id);
				contest?.onSettled();
			},
			onAdmissionError: (s, err) => {
				if (!contest || s.executionRole === "judge" || signal?.aborted) return false;
				const w = ctx.wtByStep.get(s.id);
				if (!contest.admission.aborted || !call.isAdmissionCancellation(err)) {
					ctx.refusals.push(err);
					contest.onRefused(w ? `candidate ${wt.competeCandidateTag(w.index, w.member)}` : s.id, competeErrorMessage(err));
				}
				ctx.refused.add(s.id);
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
					if (!ctx.prepJudge) throw new Error(`compete: judge packet not ready for ${group}`);
					const task = req.task === JUDGE_STUB ? ctx.prepJudge.task : `${ctx.prepJudge.task}\n\n${req.task}`;
					return {
						...req,
						task,
						gate: {
							role: "judge",
							group,
							cycle: 1,
							subjects: ctx.prepJudge.subjects,
							packet: packetProvenance(ctx.prepJudge.pkt),
						},
					};
				}
				const w = ctx.wtByStep.get(s.id);
				if (w && restarted && ctx.own) wt.createCandidateWorktree(ctx.own, w.index, baseline, w.member, { reset: true });
				const tm = w?.member !== undefined ? ctx.teams.get(w.index) : undefined;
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
			shouldRunStep: (s, _r, sig) => (s.id === "judge-1" ? shouldRunJudge(ctx, sig) : true),
			async onStepSettled(s, run, seat) {
				if (seat?.task) ctx.tasks.set(s.id, seat.task);
				ctx.live.set(s.id, run);
				if (s.id !== "judge-1") return;
				if (!signal?.aborted && !ctx.stopped) return settleJudge(ctx, run);
				if (run.pendingGate)
					await gd
						.finalizePendingGateDecision(run.pendingGate, {
							group,
							topology: "compete",
							cycle: 1,
							outcome: "no-winner",
							subjects: ctx.prepJudge?.subjects ?? ctx.subjects,
							decider: gr.subjectRef(run.receipt),
							correlation: correlation(ctx.actCands, run.receipt),
							detail: "compete dispatch stopped",
						})
						.catch(() => {});
			},
			async beforeCollectiveClose(ref) {
				ctx.colRef ??= ref;
				const aborted = ctx.stopped || signal?.aborted === true;
				try {
					if (!aborted && !hasJudge && !ctx.cap) {
						const c = await captureAll(ctx, new AbortController().signal);
						if (ctx.actCands.every((x) => gr.isPipelineStepFailure(x))) {
							ctx.subjects = ctx.actCands.map((x) => gr.subjectRef(x));
							const pkt = buildCompeteJudgePacket(
								ctx.actWts.map((w, i) => ({ ...w, index: i + 1 })),
								c.evidence,
							);
							await saveVerdict(ctx, "no-winner", "no coder finished a change", pkt.digest);
							ctx.needsDecision = "no coder finished a change";
						}
					} else if (!aborted && hasJudge && !ctx.decided && ctx.preJudge === true) {
						ctx.needsDecision = "judge was canceled; the operator decides";
						await saveVerdict(ctx, "no-winner", ctx.needsDecision, ctx.prepJudge?.pkt.digest ?? sha256Hex(group));
					}
				} finally {
					await cleanup(aborted);
				}
				return undefined;
			},
		},
	};
	const buildOutcome = (launch: ReturnType<typeof detach.launchDispatchPlan>): CompeteOutcome => {
		const isStopped = ctx.stopped || launch.expired() || signal?.aborted === true;
		const runs = launch.runs();
		const sbs = ctx.actCands.length
			? ctx.actCands.map((c) => ({ sandbox: c.sandbox }))
			: runs.filter((r) => r.receipt.gate?.role === "candidate").map((r) => ({ sandbox: r.receipt.safety?.sandbox }));
		const isolation: ag.ContestIsolation =
			deps.getSandboxIsolation && configured !== "enforced" ? "unenforced" : ag.contestIsolationOf(sbs);
		const board = renderBoard(launch.collective() ?? ctx.colRef, isolation);
		if (isStopped)
			return {
				stopped: true,
				runs,
				decisions: ctx.decisions,
				group,
				winner: null,
				isolation,
				board,
				needsDecision: signal?.aborted
					? "compete dispatch aborted"
					: `compete dispatch timed out after ${effTimeout ?? 0}ms`,
				foldersLeft: ctx.foldersLeft,
			};
		return {
			runs,
			decisions: ctx.decisions,
			group,
			winner: ctx.winner,
			isolation,
			board,
			...(ctx.scoreboard ? { scoreboard: ctx.scoreboard } : {}),
			...(ctx.needsDecision ? { needsDecision: ctx.needsDecision } : {}),
			...(ctx.winner === null && ctx.keptDiffs.length ? { preservedDiffs: ctx.keptDiffs } : {}),
			...(ctx.kept ? { kept: ctx.kept } : {}),
			...(ctx.others ? { others: ctx.others } : {}),
			foldersLeft: ctx.foldersLeft,
		};
	};
	return { ctx, launchInput, cleanup, buildOutcome };
}

export async function runCompete(input: CompeteInput): Promise<CompeteOutcome> {
	const { ctx, launchInput, cleanup, buildOutcome } = await prepareSession(input);
	let err: unknown = null;
	let launch: ReturnType<typeof detach.launchDispatchPlan> | undefined;
	try {
		launch = detach.launchDispatchPlan(launchInput, false);
		await detach.waitDispatchPlan(input.deps, launch, { background: input.background, operatorMail: input.operatorMail });
	} catch (e) {
		err = e;
	}
	if (err instanceof Error && err.name === "DispatchBackgroundedError") throw err;
	await cleanup(err !== null || input.signal?.aborted === true);
	if (ctx.finalErrs.length) {
		const why = [...new Set(ctx.finalErrs)].map(competeErrorMessage).join("; ");
		throw new Error(
			err !== null
				? `${competeErrorMessage(err)}; compete finalization also failed: ${why}`
				: `compete finalization failed: ${why}`,
		);
	}
	if (err !== null) throw err;
	if (!launch) throw new Error("compete lifecycle produced no outcome");
	return buildOutcome(launch);
}

export async function runCompeteDetached(input: CompeteInput): Promise<ToolResult> {
	const { launchInput, cleanup } = await prepareSession(input);
	try {
		return await detach.runDetached(launchInput);
	} catch (e) {
		await cleanup(true);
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
	const { ctx, launchInput, cleanup } = await prepareSession({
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
		const res = await detach.runDetached(launchInput, opts.onStarted);
		if (res.kind === "error") throw new Error(res.message);
		return res.output;
	} catch (e) {
		if (ctx.decided) return ctx.colRef ? `${ctx.colRef.ledger}/${ctx.colRef.collective}` : meta.group;
		await cleanup(true);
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
	const res = await applyWinnerBranch({
		root: own.root,
		branch,
		baseline: own.baseline,
		group,
		wRef: winDec.artifact.winner,
		winDec,
		auth: authority,
		planHash,
		tel: gateTelemetry,
	});
	if (!res.ok) {
		if (res.stage === "pre") return err(`could not persist operator confirmation for ${branch}: ${res.reason}`);
		if (res.stage === "merge")
			return err(
				`merge of winner branch ${branch} was refused: ${res.reason}; the branch is preserved`,
				res.confirmation
					? { confirmationPath: res.confirmation.path, confirmationId: res.confirmation.artifact.id }
					: undefined,
			);
		return err(
			`winner branch ${branch} was merged, but yolo application evidence failed: ${res.reason}; branch is preserved for recovery`,
			{ mode: "apply_winner", branch, group, applied: true, evidencePending: true },
		);
	}
	const c = res.confirmation;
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
