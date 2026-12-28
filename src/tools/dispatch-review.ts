// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { join } from "node:path";
import { sha256Hex } from "../core/hash.js";
import type { TelemetryContext } from "../core/telemetry/context.js";
import { telemetryObjectsDirectory, telemetryRunDirectory } from "../core/telemetry/paths.js";
import { pancodeStateDir } from "../core/xdg.js";
import * as agentives from "../domains/agentives/index.js";
import type { DispatchRequest } from "../domains/dispatch/contract.js";
import { buildEvidencePacket, type EvidencePacket, packetProvenance } from "../domains/dispatch/evidence-packet.js";
import { reviewerGateSeat, withRunRole } from "../domains/dispatch/execution-role.js";
import * as gateDecisions from "../domains/dispatch/gate-decisions.js";
import { narrowDispatchIntentToReadOnly, withDispatchIntentWriteRoots } from "../domains/dispatch/intent.js";
import { renderDispatchReviewerTask } from "../domains/dispatch/intent-requirements.js";
import type { RunResult } from "../domains/dispatch/types.js";
import { builderChangeDiff } from "../domains/dispatch/worktree/worktree-branch-diff.js";
import { newGateGroupId, sessionLedgerId } from "./dispatch-call.js";
import {
	type BackgroundSwitch,
	type DispatchPlanLaunchInput,
	launchDispatchPlan,
	type PlanSeatInfo,
	runDetached,
	waitDispatchPlan,
} from "./dispatch-detach.js";
import * as gateRuns from "./dispatch-gate-runs.js";
import { dispatchDetails, formatDispatchOutput, withNotRetried } from "./dispatch-output.js";
import { withResolvedPlanTaskPin } from "./dispatch-plan.js";
import type { DispatchResultForm, DispatchReviewSettings, DispatchToolDeps } from "./dispatch-types.js";
import type { OperatorMailChannel } from "./registry/contract.js";
import type { ToolResult, ToolResultDetails } from "./tool-spec.js";
import { runResultPath } from "./worker-evidence.js";

type DecisionEntry = { artifact: gateDecisions.GateDecisionArtifact; path: string };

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
	maxOutputBytes: number;
	resultForm: DispatchResultForm;
}

const COPY = ["budget", "record", "cwd", "plan", "parentToolCallId", "rootRequestOrigin", "decisionRefs"] as const;

type Builder = RunResult | NonNullable<ReturnType<typeof gateRuns.readVerifiedGateRun>>;

function builderPacket(deps: DispatchToolDeps, builder: Builder, intent?: DispatchRequest["intent"]): EvidencePacket {
	const { runId } = builder;
	if (builder.exitCode === null) throw new Error(`review: builder ${runId} has no exit status`);
	const prior = "row" in builder ? builder.record : undefined;
	const data = prior?.result?.state === "resolved" ? prior.result.value : undefined;
	const output = data?.output;
	const host = prior?.settled.hostVerification;
	const hostVerification = host &&
		data?.hostVerification && {
			status: host.status,
			...(data.hostVerification.reason ? { reason: data.hostVerification.reason } : {}),
			checks: data.hostVerification.checks.map(
				({ report: _, tree: _tree, baseComparison, evidenceRunId: _id, ...check }) =>
					baseComparison ? { ...check, baseComparison } : check,
			),
		};
	const receipt =
		"row" in builder
			? {
					runId,
					exitCode: builder.exitCode,
					outcome: builder.outcome,
					...(intent ? { intent } : {}),
					...(output
						? { output: { state: output.state, text: output.text, bytes: output.bytes, truncated: output.truncated } }
						: {}),
					...(data?.refusedPackageChecks ? { refusedPackageChecks: data.refusedPackageChecks } : {}),
					safety: { blockedAttempts: builder.record.settled.blockedAttempts } as NonNullable<RunResult["safety"]>,
					...(hostVerification ? { hostVerification } : {}),
				}
			: builder;
	const attr = deps.dispatch.observedRunWriteAttribution?.(runId);
	const changes = "row" in builder ? data : builder;
	const diff = builderChangeDiff({
		cwd: "row" in builder ? builder.row.cwd : builder.cwd,
		worktree: changes?.worktree ?? undefined,
		checkoutChanges: changes?.checkoutChanges ?? undefined,
		recorded: attr?.complete ? attr.recorded : null,
	});
	const resultPath =
		"row" in builder
			? join(
					telemetryObjectsDirectory(telemetryRunDirectory(pancodeStateDir(), runId)),
					`${builder.record.settled.result.id}.json`,
				)
			: runResultPath(builder);
	return buildEvidencePacket([1], [{ ordinal: 1, receipt, resultPath, diff }]);
}

/** Reviewer-gated dispatch on the plan engine: foreground, detached, live-editable, and recoverable after a kill. */
export async function runReview(input: ReviewRunInput): Promise<ToolResult> {
	const { deps, base, review, gateTelemetry, sessionId } = input;
	// Approval text includes live route forecasts. Match the actual requested work, not those changing estimates.
	const prefix = `review:${sha256Hex(
		JSON.stringify([
			base.cwd ?? process.cwd(),
			base.agentId,
			base.task,
			base.intent,
			base.briefing,
			base.contextSeed?.provenance.contentHash,
			base.worktree,
			base.apply,
			base.decisionRefs,
			review.maxCycles,
			review.reviewer,
			review.resolvedTasks?.map((t) => [t.agent, t.host, t.connection, t.model, t.resolvedVerification]),
		]),
	)}:`;
	const prior = sessionId ? gateRuns.recoverReview(deps, sessionLedgerId(deps.dispatch, sessionId), prefix) : undefined;
	const group = prior?.group ?? newGateGroupId("review");
	const ownerId = input.reservationOwnerId ?? base.reservation?.ownerId ?? "";
	const roleFacts = gateRuns.dispatchRoleFacts(deps);
	const seat = reviewerGateSeat(review.reviewer, deps.getAgentSpecs());
	// Packet names builder run result by absolute state-dir path; take read-only builder scope like compete judge (M1).
	const reviewerBase = {
		agentId: seat.agentId,
		executionRole: "reviewer" as const,
		systemPrompt: seat.systemPrompt,
		readOnly: true as const,
		intent: gateRuns.judgeIntent(
			narrowDispatchIntentToReadOnly(base.intent ?? withDispatchIntentWriteRoots(undefined, [])),
		),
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
	let needsDecision: string | undefined;
	const telemetry = gateTelemetry ? { telemetry: gateTelemetry } : {};
	const save = async (
		draft: gateDecisions.GateDecisionDraft,
		packet: string,
		seat: PlanSeatInfo,
		pending?: gateDecisions.PendingGateDecisionHandle,
	) => {
		const existing = prior?.decisions.find(({ artifact }) => artifact.cycle === draft.cycle);
		if (existing && (pending || existing.artifact.outcome !== draft.outcome))
			throw new Error(`review recovery: decision conflict in cycle ${draft.cycle}`);
		const saved =
			existing ??
			(pending
				? await gateDecisions.finalizePendingGateDecision(pending, draft)
				: await gateDecisions.materializePendingGateDecision(gateDecisions.stagePendingGateDecision(draft, telemetry)));
		decisions.push(saved);
		if (!existing && seat) {
			const outcome = draft.outcome === "pass" ? "passed" : draft.outcome === "exhausted" ? "exhausted" : "failed";
			agentives.recordVerdict(seat, { outcome, cycle: draft.cycle, decision: saved.artifact.id, packet });
		}
	};
	const decide: NonNullable<DispatchPlanLaunchInput["hooks"]>["decideLoop"] = async (
		{ step, result, attempt: cycle, terminalAttempt },
		done,
		seat,
	) => {
		const reviewer = done.get(step.id);
		const builderId = `builder-${cycle}`;
		const subject = done.get(builderId)?.receipt ?? prior?.runs.get(builderId);
		const decider = reviewer?.receipt ?? prior?.runs.get(step.id);
		const packet = decider && ("row" in decider ? decider.row : decider).gate?.packet;
		if (!subject || !decider || !packet) throw new Error(`review gate cycle ${cycle} has no evidence packet`);
		const decision = gateRuns.reviewDecision(
			{
				group,
				cycle,
				terminalCycle: terminalAttempt,
				subjects: [gateRuns.subjectRef(subject)],
				correlation: gateRuns.gateCorrelationOf(subject, decider),
				output: reviewer ? gateRuns.normalizedAssistantText(reviewer.summary) : result.output.trim(),
			},
			decider,
			!result.succeeded,
		);
		await save(decision.draft, packet.digest, seat, reviewer?.pendingGate);
		needsDecision = decision.needsDecision ?? undefined;
		return { resolved: decision.verdict === "pass", findings: decision.findings, needsDecision: decision.needsDecision };
	};
	const launchInput: DispatchPlanLaunchInput = {
		deps,
		requests,
		mode: "review",
		sessionId: input.sessionId,
		origin: prefix + group,
		writers: 1,
		loops: [{ id: "review", checkKind: "agent", maxAttempts: review.maxCycles, checkStepIds, repairStepIds }],
		reservationOwnerId: ownerId || undefined,
		timeoutMs: input.timeoutMs,
		signal: input.signal,
		onUpdate: input.onUpdate,
		resume: prior && { replayed: prior.replayed, resumedFrom: prior.resumedFrom },
		hooks: {
			prepareStep(step, req, handoffs, done) {
				if (!step.loop || !req.gate) return handoffs.length ? { ...req, predecessorHandoffs: handoffs } : req;
				const [prev] = handoffs;
				if (!prev) throw new Error(`review: missing predecessor for ${step.id}`);
				const { cycle } = req.gate;
				const subjects = [{ runId: prev.terminalRunId, digest: prev.runDigest }];
				const pipelineInput = { fromRunId: prev.terminalRunId, position: cycle, text: prev.output };
				if (step.loop.role === "repair")
					return { ...req, gate: { ...req.gate, subjects, verdict: "revise" }, pipelineInput };
				const live = done.get(prev.stepId);
				const builder = live?.receipt ?? prior?.runs.get(prev.stepId);
				if (!builder || builder.runId !== prev.terminalRunId) throw new Error(`review: missing builder for ${step.id}`);
				const packet = builderPacket(deps, builder, base.intent);
				const brief = "row" in builder ? builder.row.task : builder.task;
				const original = requests.find((r) => r.reservation?.memberId === step.id);
				const task = renderDispatchReviewerTask(brief, builder.runId, cycle, base.intent, packet);
				if (live) pipelineInput.text = gateRuns.normalizedAssistantText(live.summary);
				return {
					...req,
					task: req.task === original?.task ? task : `${task}\n\n${req.task}`,
					gate: { ...req.gate, subjects, packet: packetProvenance(packet) },
					pipelineInput,
				};
			},
			stageOutput(req, sum) {
				if (req.gate?.role !== "reviewer") return undefined;
				const { group: g, cycle, subjects = [] } = req.gate;
				const finalOutput = gateRuns.normalizedAssistantText(sum);
				return gateDecisions.stagePendingGateOutput({
					...telemetry,
					group: g,
					topology: "review",
					cycle,
					subjects,
					deciderRunId: sum.terminalAttemptRunId,
					finalOutput,
					terminalCycle: cycle === review.maxCycles,
				});
			},
			decideLoop: decide,
			async onStepSettled(_step, run, seat) {
				const gate = run?.receipt.gate;
				if (!run || gate?.role !== "builder" || !gateRuns.isPipelineStepFailure(run.receipt)) return;
				const { receipt } = run;
				const { cycle } = gate;
				const why = gateRuns.pipelineFailureReason(receipt);
				const draft: gateDecisions.GateDecisionDraft = {
					group,
					topology: "review",
					cycle,
					outcome: "exhausted",
					subjects: [gateRuns.subjectRef(receipt)],
					detail: `builder ended ${why}`,
				};
				await save(draft, builderPacket(deps, receipt).digest, seat);
				needsDecision = `builder run ${receipt.runId} ended ${why} in cycle ${cycle}`;
			},
		},
	};
	if (input.detach) return runDetached(launchInput);
	const configured: agentives.ContestIsolation = deps.getSandboxIsolation?.() ?? "unenforced";
	const launch = launchDispatchPlan(launchInput, false);
	await waitDispatchPlan(deps, launch, { background: input.background, operatorMail: input.operatorMail });
	const rawRuns = launch.runs();
	const terminal = decisions.at(-1)?.artifact;
	if (!terminal || terminal.outcome === "revise") {
		if (launch.expired() || input.signal?.aborted) {
			const why = input.signal?.aborted ? "aborted" : `timed out after ${input.timeoutMs}ms`;
			throw new Error(`review dispatch stopped after ${rawRuns.length} run(s): ${why}`);
		}
		throw new Error("review gate exhausted without terminal decision evidence");
	}
	const verdict = terminal.outcome === "pass" || terminal.outcome === "fail" ? terminal.outcome : null;
	const builders = rawRuns.filter(({ receipt }) => receipt.gate?.role === "builder");
	const observed =
		prior &&
		[...prior.runs.values()].some(
			(r) => r.row.gate?.role === "builder" && !r.record.settled.envelope?.sandbox?.confinesWrites,
		)
			? "unenforced"
			: agentives.contestIsolationOf(builders.map(({ receipt }) => ({ sandbox: receipt.safety?.sandbox })));
	const isolation = deps.getSandboxIsolation && configured !== "enforced" ? "unenforced" : observed;
	const boardRef = launch.collective();
	const view = boardRef ? agentives.readCollective(boardRef.ledger, boardRef.collective) : undefined;
	const board = view ? agentives.renderCollectiveBoard(view, isolation) : null;
	const runs = await withNotRetried(deps, rawRuns);
	const traits = deps.dispatch.agentTraits?.bind(deps.dispatch);
	const body = formatDispatchOutput("review", runs, input.maxOutputBytes, null, input.resultForm, traits);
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
			verdict,
			cycles: terminal.cycle,
			isolation,
			...(board ? { board } : {}),
			decisions: decisionRows,
			...(needsDecision ? { needsDecision } : {}),
		},
	};
	const notice = isolation === "unenforced" ? "\nisolation: unenforced (sandbox off or unavailable)" : "";
	if (verdict === "pass")
		return { kind: "ok", output: `review gate passed after ${terminal.cycle} cycle(s)${notice}\n\n${body}`, details };
	const head =
		verdict === "fail"
			? "dispatch: review gate failed (reviewer verdict fail)"
			: `dispatch: review gate needs an operator decision: ${needsDecision ?? "no verdict"}`;
	return { kind: "error", message: `${head}${notice}\n\n${body}`, details };
}
