// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { join } from "node:path";
import type { TelemetryContext } from "../core/telemetry/context.js";
import { telemetryObjectsDirectory, telemetryRunDirectory } from "../core/telemetry/paths.js";
import { pancodeStateDir } from "../core/xdg.js";
import * as agentives from "../domains/agentives/index.js";
import type { LedgerBoardRef } from "../domains/dispatch/agent-ledger.js";
import type { DispatchRequest } from "../domains/dispatch/contract.js";
import { buildEvidencePacket, type EvidencePacket, packetProvenance } from "../domains/dispatch/evidence-packet.js";
import type { ExecutionPlanStep } from "../domains/dispatch/execution-plan.js";
import { reviewerGateSeat, withRunRole } from "../domains/dispatch/execution-role.js";
import type { ExecutionStepResult } from "../domains/dispatch/execution-scheduler.js";
import * as gateDecisions from "../domains/dispatch/gate-decisions.js";
import { narrowDispatchIntentToReadOnly } from "../domains/dispatch/intent.js";
import { renderDispatchReviewerTask } from "../domains/dispatch/intent-requirements.js";
import type { RunResult } from "../domains/dispatch/types.js";
import { builderChangeDiff } from "../domains/dispatch/worktree/worktree-branch-diff.js";
import { newGateGroupId } from "./dispatch-call.js";
import {
	type BackgroundSwitch,
	type DispatchPlanLaunchInput,
	launchDispatchPlan,
	runDetached,
	waitDispatchPlan,
} from "./dispatch-detach.js";
import * as gateRuns from "./dispatch-gate-runs.js";
import { type CompletedRun, dispatchDetails, formatDispatchOutput, withNotRetried } from "./dispatch-output.js";
import { withResolvedPlanTaskPin } from "./dispatch-plan.js";
import type { DispatchResultForm, DispatchReviewSettings, DispatchToolDeps } from "./dispatch-types.js";
import type { OperatorMailChannel } from "./registry/contract.js";
import type { ToolResult, ToolResultDetails } from "./tool-spec.js";
import { runResultPath } from "./worker-evidence.js";

type DecisionEntry = { artifact: gateDecisions.GateDecisionArtifact; path: string };
type Seat = { collective: LedgerBoardRef | null; taskId?: string; replayed: boolean };

interface ReviewRunInput
	extends Pick<
		DispatchPlanLaunchInput,
		"deps" | "sessionId" | "reservationOwnerId" | "timeoutMs" | "signal" | "onUpdate"
	> {
	base: DispatchRequest;
	review: DispatchReviewSettings;
	gateTelemetry?: TelemetryContext | undefined;
	background?: BackgroundSwitch | undefined;
	operatorMail?: OperatorMailChannel | undefined;
	detach?: boolean | undefined;
	maxOutputBytes?: number | undefined;
	resultForm?: DispatchResultForm | undefined;
	resume?: LedgerBoardRef | undefined;
}

const COPY = ["budget", "record", "cwd", "plan", "parentToolCallId", "rootRequestOrigin", "decisionRefs"] as const;

function builderPacket(deps: DispatchToolDeps, runId: string, live?: CompletedRun, cwd?: string): EvidencePacket {
	const v = live ? null : gateRuns.readVerifiedGateRun(deps, runId);
	const d = v?.record?.result?.state === "resolved" ? v.record.result.value : null;
	const worktree = live ? live.receipt.worktree : (d?.worktree ?? undefined);
	const checkoutChanges = live ? live.receipt.checkoutChanges : (d?.checkoutChanges ?? undefined);
	const effectiveCwd = live?.receipt.cwd ?? v?.cwd ?? checkoutChanges?.cwd ?? worktree?.root ?? cwd;
	const attr = live ? deps.dispatch.observedRunWriteAttribution?.(runId) : null;
	const recorded = attr?.complete ? attr.recorded : null;
	const diff = builderChangeDiff({ cwd: effectiveCwd, worktree, checkoutChanges, recorded });
	const shv = v?.record?.settled.hostVerification;
	const hv =
		d?.hostVerification && shv
			? { status: shv.status, strategy: shv.strategy, checks: d.hostVerification.checks }
			: undefined;
	const receipt = (live?.receipt ?? {
		runId,
		...(d?.output ? { output: d.output } : {}),
		exitCode: v?.exitCode ?? 0,
		outcome: v?.outcome ?? "succeeded",
		...(hv ? { hostVerification: hv } : {}),
		...(d?.refusedPackageChecks ? { refusedPackageChecks: d.refusedPackageChecks } : {}),
	}) as RunResult;
	const objId = v?.record?.settled.result.id;
	const resultPath = live
		? runResultPath(live.receipt)
		: objId
			? join(telemetryObjectsDirectory(telemetryRunDirectory(pancodeStateDir(), runId)), `${objId}.json`)
			: null;
	return buildEvidencePacket([1], [{ ordinal: 1, receipt, resultPath, diff }]);
}

/** Reviewer-gated dispatch on the plan engine: foreground, detached, live-editable, and recoverable after a kill. */
export async function runReview(input: ReviewRunInput): Promise<ToolResult> {
	const { deps, base, review, gateTelemetry, resume } = input;
	const prior = resume ? agentives.readCollective(resume.ledger, resume.collective)?.policy.origin : undefined;
	const group = prior?.startsWith("review:") ? prior.slice(7) : newGateGroupId("review");
	const existing = new Map<number, DecisionEntry>();
	if (resume) {
		await gateRuns.recoverPendingGateEvidence(deps);
		for (const d of gateDecisions.readGateDecisionArtifacts())
			if (d.artifact.topology === "review" && d.artifact.group === group) existing.set(d.artifact.cycle, d);
	}
	const ownerId = input.reservationOwnerId ?? base.reservation?.ownerId ?? "";
	const roleFacts = gateRuns.dispatchRoleFacts(deps);
	const seat = reviewerGateSeat(review.reviewer, deps.getAgentSpecs());
	// Packet names builder run result by absolute state-dir path; take read-only builder scope like compete judge (M1).
	const empty = {
		version: 2 as const,
		readRoots: [],
		writeRoots: [],
		relevantPaths: [],
		pathProvenance: [],
		expectedOutputs: [],
		verification: [],
	};
	const reviewerBase = {
		agentId: seat.agentId,
		executionRole: "reviewer" as const,
		systemPrompt: seat.systemPrompt,
		readOnly: true as const,
		intent: gateRuns.judgeIntent(narrowDispatchIntentToReadOnly(base.intent ?? empty)),
		...Object.fromEntries(COPY.filter((k) => base[k] !== undefined).map((k) => [k, base[k]])),
		...(review.host ? { host: review.host } : {}),
		...(review.hosts ? { hosts: [...review.hosts] } : {}),
		...(review.route ? { route: review.route } : {}),
	};
	const pin = (role: "builder" | "reviewer", c: number) =>
		review.resolvedTasks?.find((t) => t.role === role && t.position === c);
	const requests: DispatchRequest[] = [];
	const checkStepIds: string[] = [];
	const repairStepIds: string[] = [];
	for (let c = 1; c <= review.maxCycles; c += 1) {
		const [bId, rId] = [`builder-${c}`, `reviewer-${c}`];
		checkStepIds.push(rId);
		if (c > 1) repairStepIds.push(bId);
		const bGate = { role: "builder" as const, group, cycle: c };
		const bReq = withRunRole({ ...base, reservation: { ownerId, memberId: bId }, gate: bGate }, roleFacts);
		const rTask = renderDispatchReviewerTask(base.task, `plan-builder-${c}`, c, base.intent);
		const rGate = {
			role: "reviewer" as const,
			group,
			cycle: c,
			subjects: [{ runId: `plan-builder-${c}`, digest: null }],
		};
		const rReq: DispatchRequest = { ...reviewerBase, task: rTask, reservation: { ownerId, memberId: rId }, gate: rGate };
		requests.push(withResolvedPlanTaskPin(bReq, pin("builder", c)));
		requests.push(withResolvedPlanTaskPin(rReq, pin("reviewer", c), { pinTask: false }));
	}
	const decisions: DecisionEntry[] = [];
	const packets = new Map<number, EvidencePacket>();
	const decidedCycles = new Set<number>();
	const state: { terminal: { verdict: "pass" | "fail" | null; cycles: number; needsDecision?: string } | null } = {
		terminal: null,
	};
	const packetFor = (c: number, runId: string, live?: CompletedRun) => {
		const p = packets.get(c) ?? builderPacket(deps, runId, live, base.cwd);
		packets.set(c, p);
		return p;
	};
	const save = async (
		draft: gateDecisions.GateDecisionDraft,
		packet: string,
		s: Seat,
		pending?: gateDecisions.PendingGateDecisionHandle,
	) => {
		const priorD = existing.get(draft.cycle);
		const tel = gateTelemetry ? { telemetry: gateTelemetry } : {};
		const saved =
			priorD ??
			(pending
				? await gateDecisions.finalizePendingGateDecision(pending, draft)
				: await gateDecisions.materializePendingGateDecision(gateDecisions.stagePendingGateDecision(draft, tel)));
		if (!decisions.some((e) => e.artifact.id === saved.artifact.id)) decisions.push(saved);
		if (!priorD && !s.replayed && s.collective) {
			const outcome = draft.outcome === "pass" ? "passed" : draft.outcome === "exhausted" ? "exhausted" : "failed";
			agentives.recordVerdict(
				{ ...s.collective, ...(s.taskId ? { task: s.taskId } : {}) },
				{ outcome, cycle: draft.cycle, decision: saved.artifact.id, packet },
			);
		}
	};
	const decide = async (
		step: ExecutionPlanStep,
		res: ExecutionStepResult,
		done: ReadonlyMap<string, CompletedRun>,
		s: Seat,
		priorRes?: ReadonlyMap<string, ExecutionStepResult>,
	) => {
		const cycle = step.loop?.attempt ?? 1;
		const [liveB, liveR] = [done.get(`builder-${cycle}`), done.get(step.id)];
		const bRunId = liveB?.receipt.runId ?? priorRes?.get(`builder-${cycle}`)?.terminalRunId;
		const subject = liveB?.receipt ?? (bRunId ? gateRuns.readVerifiedGateRun(deps, bRunId) : null);
		const decider = liveR?.receipt ?? gateRuns.readVerifiedGateRun(deps, res.terminalRunId);
		if (!subject || !decider) {
			const needsDecision = `review gate cycle ${cycle} has no sealed builder or reviewer run`;
			state.terminal = { verdict: null, cycles: cycle, needsDecision };
			return { resolved: false, findings: null, needsDecision };
		}
		decidedCycles.add(cycle);
		const failed = gateRuns.isPipelineStepFailure(decider);
		const insp = liveR
			? gateDecisions.reviewerInspectionOf(liveR.receipt)
			: "inspection" in decider && decider.inspection
				? decider.inspection
				: { obligationUnmet: false };
		const uncited = failed && insp.obligationUnmet ? (decider.outcomeDetail ?? "obligation cited-evidence unmet") : null;
		const common = {
			group,
			cycle,
			subjects: [gateRuns.subjectRef(subject)],
			decider: gateRuns.subjectRef(decider),
			correlation: gateRuns.gateCorrelationOf(subject, decider),
		};
		const out = liveR ? gateRuns.normalizedAssistantText(liveR.summary) : res.output.trim();
		const dec = failed
			? null
			: gateDecisions.decideReviewGate({
					...common,
					terminalCycle: cycle >= review.maxCycles,
					output: out,
					reviewer: insp,
				});
		const detail = uncited ?? `reviewer ended ${gateRuns.pipelineFailureReason(decider)}`;
		await save(
			dec?.draft ?? { ...common, topology: "review", outcome: "exhausted", detail },
			packetFor(cycle, subject.runId, liveB).digest,
			s,
			liveR?.pendingGate,
		);
		if (dec?.findings != null) return { resolved: false, findings: dec.findings, needsDecision: null };
		const fallback = uncited
			? `review gate exhausted in cycle ${cycle}: reviewer run ${decider.runId} ${uncited}`
			: `reviewer run ${decider.runId} ended ${gateRuns.pipelineFailureReason(decider)} in cycle ${cycle}`;
		const needsDecision = dec ? dec.needsDecision : fallback;
		state.terminal = { verdict: dec?.verdict ?? null, cycles: cycle, ...(needsDecision ? { needsDecision } : {}) };
		return { resolved: dec?.verdict === "pass", findings: null, needsDecision };
	};
	const resumeOpt = resume
		? {
				resume: {
					ref: resume,
					isSettledCheck: (s: ExecutionPlanStep, id: string) =>
						existing.get(s.loop?.attempt ?? 0)?.artifact.decider?.runId === id,
				},
			}
		: {};
	const launchInput: DispatchPlanLaunchInput = {
		deps,
		requests,
		mode: "review",
		sessionId: input.sessionId,
		origin: `review:${group}`,
		writers: 1,
		loops: [{ id: "review", checkKind: "agent", maxAttempts: review.maxCycles, checkStepIds, repairStepIds }],
		reservationOwnerId: ownerId || undefined,
		timeoutMs: input.timeoutMs,
		signal: input.signal,
		onUpdate: input.onUpdate,
		...resumeOpt,
		hooks: {
			prepareStep(step, req, handoffs, done) {
				const prev = handoffs[0];
				if (step.loop?.role === "check" && prev) {
					const c = step.loop.attempt;
					const liveB = done.get(prev.stepId);
					const pkt = packetFor(c, prev.terminalRunId, liveB);
					const text = liveB ? gateRuns.normalizedAssistantText(liveB.summary) : prev.output;
					const subjects = [{ runId: prev.terminalRunId, digest: prev.runDigest }];
					const task = renderDispatchReviewerTask(base.task, prev.terminalRunId, c, base.intent, pkt);
					const gate = { role: "reviewer" as const, group, cycle: c, subjects, packet: packetProvenance(pkt) };
					return { ...req, task, gate, pipelineInput: { fromRunId: prev.terminalRunId, position: c, text } };
				}
				if (step.loop?.role === "repair" && prev) {
					const c = step.loop.attempt + 1;
					const subjects = [{ runId: prev.terminalRunId, digest: prev.runDigest }];
					const gate = { role: "builder" as const, group, cycle: c, subjects, verdict: "revise" as const };
					return { ...req, gate, pipelineInput: { fromRunId: prev.terminalRunId, position: c, text: prev.output } };
				}
				return handoffs.length ? { ...req, predecessorHandoffs: handoffs } : req;
			},
			stageOutput(_s, req, sum) {
				if (req.gate?.role !== "reviewer") return undefined;
				const { group: g, cycle, subjects = [] } = req.gate;
				const finalOutput = gateRuns.normalizedAssistantText(sum);
				const tel = gateTelemetry ? { telemetry: gateTelemetry } : {};
				return gateDecisions.stagePendingGateOutput({
					...tel,
					group: g,
					topology: "review",
					cycle,
					subjects,
					deciderRunId: sum.terminalAttemptRunId,
					finalOutput,
					terminalCycle: cycle === review.maxCycles,
				});
			},
			decideLoop: (d, done, s) => decide(d.step, d.result, done, s, d.priorResults),
			async onStepSettled(step, result, done, s) {
				if (step.loop?.role === "check") {
					if (result.canceled && !decidedCycles.has(step.loop.attempt)) await decide(step, result, done, s);
					return;
				}
				const c = step.loop?.role === "repair" ? step.loop.attempt + 1 : step.id === "builder-1" ? 1 : null;
				const b = c && !decidedCycles.has(c) ? done.get(step.id) : undefined;
				if (!b || !c || !gateRuns.isPipelineStepFailure(b.receipt)) return;
				decidedCycles.add(c);
				const why = gateRuns.pipelineFailureReason(b.receipt);
				const draft: gateDecisions.GateDecisionDraft = {
					group,
					topology: "review",
					cycle: c,
					outcome: "exhausted",
					subjects: [gateRuns.subjectRef(b.receipt)],
					detail: `builder ended ${why}`,
				};
				await save(draft, packetFor(c, b.receipt.runId, b).digest, s);
				state.terminal = {
					verdict: null,
					cycles: c,
					needsDecision: `builder run ${b.receipt.runId} ended ${why} in cycle ${c}`,
				};
			},
		},
	};
	if (input.detach) return runDetached(launchInput);
	const configured: agentives.ContestIsolation = deps.getSandboxIsolation?.() ?? "unenforced";
	const launch = launchDispatchPlan(launchInput, false);
	await waitDispatchPlan(deps, launch, { background: input.background, operatorMail: input.operatorMail });
	const rawRuns = launch.runs();
	const terminal = state.terminal;
	if (terminal === null) {
		if (launch.expired() || input.signal?.aborted) {
			const why = input.signal?.aborted ? "aborted" : `timed out after ${input.timeoutMs}ms`;
			throw new Error(`review dispatch stopped after ${rawRuns.length} run(s): ${why}`);
		}
		throw new Error("review gate exhausted without terminal decision evidence");
	}
	const sbOf = (id: string) => {
		const live = launch.completed.get(id);
		if (live) return live.receipt.safety?.sandbox;
		const rep = launch.replayed.get(id);
		const s = rep ? gateRuns.readVerifiedGateRun(deps, rep.terminalRunId)?.record?.settled.envelope?.sandbox : null;
		return s
			? {
					mode: s.confinesWrites ? "enforced" : "off",
					backend: s.backend,
					available: s.confinesWrites,
					...(s.unconfined ? { unconfined: true } : {}),
				}
			: undefined;
	};
	const builderIds = [...launch.completed.keys(), ...launch.replayed.keys()].filter((id) => id.startsWith("builder-"));
	const observed = agentives.contestIsolationOf(builderIds.map((id) => ({ sandbox: sbOf(id) })));
	const isolation: agentives.ContestIsolation = deps.getSandboxIsolation
		? configured === "enforced" && observed === "enforced"
			? "enforced"
			: "unenforced"
		: observed;
	const boardRef = launch.collective() ?? resume ?? null;
	const view = boardRef ? agentives.readCollective(boardRef.ledger, boardRef.collective) : undefined;
	const board = view ? agentives.renderCollectiveBoard(view, isolation) : null;
	const runs = await withNotRetried(deps, rawRuns);
	const traits = deps.dispatch.agentTraits?.bind(deps.dispatch);
	const body = formatDispatchOutput(
		"review",
		runs,
		input.maxOutputBytes ?? 64_000,
		null,
		input.resultForm ?? "compact",
		traits,
	);
	const decisionRows = decisions.map(({ artifact: a, path }) => ({
		id: a.id,
		outcome: a.outcome,
		path,
		digest: a.integrity.digest,
	}));
	const details: ToolResultDetails = {
		...dispatchDetails(deps, "review", runs),
		gate: {
			group,
			verdict: terminal.verdict,
			cycles: terminal.cycles,
			isolation,
			...(board ? { board } : {}),
			decisions: decisionRows,
			...(terminal.needsDecision !== undefined ? { needsDecision: terminal.needsDecision } : {}),
		},
	};
	const notice = isolation === "unenforced" ? "\nisolation: unenforced (sandbox off or unavailable)" : "";
	if (terminal.verdict === "pass")
		return { kind: "ok", output: `review gate passed after ${terminal.cycles} cycle(s)${notice}\n\n${body}`, details };
	const head =
		terminal.verdict === "fail"
			? "dispatch: review gate failed (reviewer verdict fail)"
			: `dispatch: review gate needs an operator decision: ${terminal.needsDecision ?? "no verdict"}`;
	return { kind: "error", message: `${head}${notice}\n\n${body}`, details };
}
