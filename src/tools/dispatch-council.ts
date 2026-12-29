// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync } from "node:fs";
import { sha256Hex } from "../core/hash.js";
import type { TelemetryContext } from "../core/telemetry/context.js";
import { telemetryHub } from "../core/telemetry/hub.js";
import { councilWord } from "../core/views/approval-words.js";
import * as agentives from "../domains/agentives/index.js";
import * as rc from "../domains/agents/result-contract-council.js";
import type { BuiltBriefing } from "../domains/context/index.js";
import type { DispatchRequest } from "../domains/dispatch/contract.js";
import * as cs from "../domains/dispatch/council-synthesis.js";
import { councilJudgeAgentId } from "../domains/dispatch/execution-role.js";
import { lostHostReason } from "../domains/dispatch/fleet-host-failure.js";
import * as prompts from "../domains/dispatch/gate-role-prompts.js";
import type { CouncilPlanResumeState } from "../domains/dispatch/state.js";
import type { RunResult } from "../domains/dispatch/types.js";
import { councilSeatDownReason } from "./dispatch-admission/settings.js";
import { councilJudgeScope, councilMemberPersona, withGateSeatRoute } from "./dispatch-arguments.js";
import { newGateGroupId, sessionLedgerId } from "./dispatch-call.js";
import type * as detach from "./dispatch-detach.js";
import * as gatePlan from "./dispatch-gate-plan.js";
import * as gateRuns from "./dispatch-gate-runs.js";
import * as output from "./dispatch-output.js";
import { withResolvedPlanTaskPin } from "./dispatch-plan.js";
import type { DispatchCouncilSettings } from "./dispatch-types.js";
import type { ToolResult } from "./tool-spec.js";

const RO = { readOnly: true as const, toolProfile: "council-read-only" as const };
type SeatReceipt = RunResult | gateRuns.VerifiedGateRun;
type CouncilInput = gatePlan.GatePlanOptions &
	Omit<
		detach.DispatchPlanLaunchInput,
		"requests" | "mode" | "origin" | "stepDependencies" | "resume" | "hooks" | "council"
	> & {
		base: DispatchRequest;
		council: DispatchCouncilSettings;
		clipTelemetry?: TelemetryContext | undefined;
		approvedExternal?: ReadonlyArray<output.ApprovedExternalReadRoot> | undefined;
	};

function councilSeats(labels: readonly string[], rounds: number) {
	return Array.from({ length: rounds }, (_, r) =>
		labels.map((label, i) => ({
			id: `member-${r * labels.length + i + 1}`,
			position: r * labels.length + i + 1,
			index: i,
			label,
			member: `m${i + 1}`,
			round: r + 1,
		})),
	);
}

function seatAnswer(receipt: SeatReceipt, raw: string) {
	let cachedPath: string | null | undefined;
	const path = () => {
		if (cachedPath !== undefined) return cachedPath;
		try {
			const candidate = gateRuns.gateResultPath(receipt);
			cachedPath = existsSync(candidate) ? candidate : null;
		} catch {
			// A receipt without a readable result object gets an excerpt notice without a path.
			cachedPath = null;
		}
		return cachedPath;
	};
	const lostHost = lostHostReason(receipt);
	const failure = lostHost ?? (gateRuns.isPipelineStepFailure(receipt) ? gateRuns.pipelineFailureReason(receipt) : null);
	return {
		receipt,
		runId: receipt.runId,
		raw,
		fields: cs.councilAnswerFields(raw),
		failure,
		lostHost,
		detail: lostHost ? null : receipt.outcomeDetail,
		path,
	};
}

function createCouncilRuntime(
	deps: detach.DispatchPlanLaunchInput["deps"],
	meta: CouncilPlanResumeState,
	priorRuns: ReadonlyMap<string, gateRuns.VerifiedGateRun> | undefined,
	clipTelemetry?: TelemetryContext | undefined,
) {
	const { group, labels, rounds, synthesis, briefing, memberDeadlineMs, rootRequestOrigin } = meta;
	const seats = councilSeats(labels, rounds).flat();
	const byStep = new Map(seats.map((s) => [s.id, s]));
	const down = new Map<string, string>((meta.downSeats ?? []).map((s) => [s.label, s.reason]));
	const timedOutSteps = new Set<string>();
	const briefings = new Map<string, BuiltBriefing>();
	const answers = new Map<string, ReturnType<typeof seatAnswer> | undefined>();
	const planned = seats.filter((s) => !down.has(s.label));
	const markDown = (label: string, reason: string) => {
		if (down.has(label)) return;
		down.set(label, reason);
		meta.downSeats = [...(meta.downSeats ?? []), { label, reason }];
	};
	const remember = (id: string, answer: ReturnType<typeof seatAnswer> | undefined) => {
		answers.set(id, answer);
		const seat = byStep.get(id);
		if (seat && answer?.lostHost) markDown(seat.label, `seat not run: ${answer.lostHost}`);
	};
	for (const [id, receipt] of priorRuns ?? []) {
		const { result } = receipt.record;
		const text = result?.state === "resolved" ? (result.value.output?.text ?? "").trim() : "";
		remember(id, seatAnswer(receipt, text));
		if (memberDeadlineMs && receipt.outcome === "timed_out" && byStep.has(id)) timedOutSteps.add(id);
	}
	const withAnswer = (s: (typeof seats)[number]) => ({ ...s, answer: answers.get(s.id), down: down.get(s.label) });
	const roundSeats = (round: number) => seats.filter((s) => s.round === round).map(withAnswer);
	let ref: { ledger: string; collective: string } | null = null;
	let sealedRun: output.CompletedRun | null = null;
	let finalReport: rc.CouncilReport | undefined;
	const report = () =>
		(finalReport ??= cs.buildCouncilReport(
			seats.map(withAnswer),
			synthesis,
			rc.COUNCIL_SEAT_NOT_RUN_ID,
			rc.councilVerdictKey,
			new Set(
				roundSeats(rounds)
					.filter((s) => s.answer?.failure && timedOutSteps.has(s.id))
					.map((s) => s.label),
			),
			answers.get("synthesis-1"),
		));
	const synthesize = async () => {
		const finals = roundSeats(rounds).flatMap(({ answer }) => answer?.receipt ?? []);
		const first = finals[0];
		if (!first || !deps.dispatch.sealCouncilSynthesis)
			throw new Error("council synthesis has no final member run result");
		const text = JSON.stringify(report());
		const template =
			"row" in first
				? ({ ...first, ...first.row, reproducibility: { cwd: first.row.cwd } } as unknown as RunResult)
				: first;
		const receipt = await deps.dispatch.sealCouncilSynthesis({
			group,
			round: rounds,
			kind: synthesis,
			text,
			subjects: finals.map(gateRuns.subjectRef),
			template,
			...(rootRequestOrigin ? { rootRequestOrigin } : {}),
		});
		return output.completeRun(deps, receipt, {
			count: 0,
			lastAssistantText: text,
			terminalAttemptRunId: receipt.runId,
		});
	};

	const recordBarrier = (round: number) => {
		if (labels.length - down.size < prompts.COUNCIL_MIN_MEMBERS)
			throw new Error(prompts.councilTooFewLiveSeats(labels.length, meta.downSeats ?? []));
		if (!ref) return;
		const ledger = agentives.heldLedger(ref.ledger);
		const view = ledger?.collective(ref.collective);
		if (!ledger || !view || view.round !== round) return;
		const present: string[] = [];
		const missing: Array<{ member: string; reason: string }> = [];
		for (const { id, member, answer, down } of roundSeats(round)) {
			if (!view.members.some((m) => m.id === member)) continue;
			if (answer && !answer.failure) present.push(member);
			else {
				const reason = timedOutSteps.has(id) ? "timed_out" : (answer?.failure ?? down ?? "seat not run");
				missing.push({ member, reason: reason.slice(0, 200) });
			}
		}
		ledger.record({ collective: ref.collective, body: { kind: "round.barrier", round, present, missing } });
	};
	const complete = (round: number) => planned.every((s) => s.round !== round || answers.has(s.id));
	const hooks: NonNullable<detach.DispatchPlanLaunchInput["hooks"]> = {
		synthesize,
		onCollectiveOpened(opened) {
			ref = opened;
			for (let r = 1; r <= rounds && complete(r); r++) recordBarrier(r);
		},
		seatMember: (step) => byStep.get(step.id)?.member,
		unavailableSeat(id, reason) {
			const seat = byStep.get(id);
			if (!seat) return false;
			if (reason) markDown(seat.label, `seat not run: ${reason}`);
			return down.has(seat.label);
		},
		prepareStep(step, req) {
			const judge = req.gate?.role === "synthesis";
			const seat = byStep.get(step.id);
			if (!seat && !judge) throw new Error(`Unknown council step ${step.id}`);
			if (seat && down.has(seat.label)) return null;
			const srcRound = seat ? seat.round - 1 : rounds;
			const peers = roundSeats(srcRound).filter((s) => s.label !== seat?.label);
			const subjects = peers.flatMap(({ answer }) => (answer ? [gateRuns.subjectRef(answer.receipt)] : []));
			const built = cs.buildCouncilSeatBriefing(judge, synthesis, briefing, peers);
			briefings.set(step.id, built);
			return { ...req, ...RO, briefing: built.text, ...(req.gate && srcRound ? { gate: { ...req.gate, subjects } } : {}) };
		},
		onDispatchError(step, _req, error) {
			const s = byStep.get(step.id);
			const reason = s ? councilSeatDownReason(error) : null;
			if (s && reason) markDown(s.label, reason);
			return reason;
		},
		onStepStarted(step, req, runId) {
			const b = briefings.get(step.id);
			if (!b?.clips.length || !req.council) return;
			const role: "synthesis" | "member" = req.gate?.role === "synthesis" ? "synthesis" : "member";
			(deps.bus ?? telemetryHub()).emit(
				"context.briefing_clipped",
				{
					runId,
					role,
					group,
					round: req.council.round ?? 1,
					capBytes: cs.COUNCIL_BRIEFING_MAX_BYTES,
					bytes: b.bytes,
					parts: b.clips.map((c) => ({ ...c })),
				},
				clipTelemetry,
			);
		},
		stepDeadline: ({ id }) => {
			if (!byStep.has(id) || memberDeadlineMs === undefined) return undefined;
			timedOutSteps.delete(id);
			return { ms: memberDeadlineMs, onTimeout: () => timedOutSteps.add(id) };
		},
		async onStepSettled(step, run) {
			const seat = byStep.get(step.id);
			if (!seat && synthesis !== "judge") return;
			const answer = run && seatAnswer(run.receipt, gateRuns.normalizedAssistantText(run.summary));
			remember(step.id, answer);
			if (!seat && run && deps.dispatch.sealCouncilSynthesis) sealedRun = await synthesize();
			if (seat && complete(seat.round)) recordBarrier(seat.round);
			if (ref) await agentives.heldLedger(ref.ledger)?.flush();
		},
	};
	return { hooks, report, down, sealedRun: () => sealedRun };
}

/** Hooks for resuming an interrupted council plan from its durable FleetRunRecord. */
export function councilResumeHooks(
	deps: detach.DispatchPlanLaunchInput["deps"],
	meta: CouncilPlanResumeState,
	replayed: ReadonlyMap<string, { terminalRunId: string; runDigest: string }>,
	requests: Readonly<Record<string, DispatchRequest>>,
): NonNullable<detach.DispatchPlanLaunchInput["hooks"]> {
	const priorRuns = new Map<string, gateRuns.VerifiedGateRun>();
	const seats = councilSeats(meta.labels, meta.rounds).flat();
	for (const [id, r] of replayed) {
		const run = gateRuns.readVerifiedGateRun(deps, r.terminalRunId, r.runDigest);
		const seat = seats.find((s) => s.id === id);
		const c = run?.row.council;
		const request = requests[id];
		if (
			!run ||
			!request ||
			(!seat && id !== "synthesis-1") ||
			(request.plannedHost && (run.host?.id ?? "local") !== request.plannedHost.id) ||
			c?.group !== meta.group ||
			run.row.gate?.group !== meta.group ||
			run.row.gate.role !== (seat ? "member" : "synthesis") ||
			run.row.gate.cycle !== c.round ||
			c.label !== (seat?.label ?? "synthesis") ||
			c.round !== (seat?.round ?? meta.rounds) ||
			(!gateRuns.isPipelineStepFailure(run) && run.record.result?.state !== "resolved")
		)
			throw new Error(`council recovery: cannot verify ${id} in ${meta.group}`);
		priorRuns.set(id, run);
	}
	return createCouncilRuntime(deps, meta, priorRuns).hooks;
}

/** Multi-round council on the plan engine: foreground, detached, live-editable, and recoverable after a kill. */
export async function runCouncil(input: CouncilInput): Promise<ToolResult> {
	const { deps, base, council, clipTelemetry, sessionId } = input;
	const { resolvedTasks, ...settings } = council;
	const labels = council.members.map((m) => m.label);
	const down = new Set((council.downSeats ?? []).map((s) => s.label));
	const rounds = councilSeats(labels, council.rounds).map((round) => round.filter((s) => !down.has(s.label)));
	const roundIds = (r: number) => rounds[r - 1]?.map((s) => s.id) ?? [];
	const pins = resolvedTasks?.map((t) => [t.role, t.position, t.agent, t.host, t.connection, t.model]);
	const work = [
		base.cwd ?? process.cwd(),
		base.agentId,
		base.task,
		base.intent,
		base.briefing,
		base.host,
		base.hosts,
		base.route,
	];
	const prefix = `council:${sha256Hex(JSON.stringify([work, base.contextSeed?.provenance.contentHash, base.decisionRefs, settings, pins]))}:`;
	const recoverId = (r: gateRuns.VerifiedGateRun, seen: ReadonlyMap<string, gateRuns.VerifiedGateRun>) => {
		const { gate: g, council: c } = r.row;
		if (!g || c?.group !== g.group || c.round !== g.cycle) return null;
		const judge = g.role === "synthesis" && council.synthesis === "judge" && c.round === council.rounds;
		const seat = rounds[c.round - 1]?.find((s) => s.label === c.label);
		const id = judge ? "synthesis-1" : g.role === "member" ? seat?.id : null;
		if (!id || seen.has(id)) return null;
		const pin = resolvedTasks?.find((t) => t.role === g.role && t.position === (judge ? 1 : seat?.position));
		if (pin && (r.host?.id ?? "local") !== pin.host) return null;
		const prior = rounds[judge ? council.rounds - 1 : c.round - 2] ?? [];
		const peers = prior.filter((s) => judge || s.label !== c.label);
		if (prior.some((s) => !seen.has(s.id)) || peers.length !== (g.subjects?.length ?? 0)) return null;
		return peers.every((s, i) => seen.get(s.id)?.runId === g.subjects?.[i]?.runId) ? id : null;
	};
	const isClosed = (v: agentives.CollectiveView, g: string) =>
		deps.dispatch.listRuns?.().some((r) => r.agentId === "council-synthesis" && r.council?.group === g) === true ||
		(v.close !== undefined && v.tasks.every((t) => t.state === "done"));
	const prior = sessionId
		? gateRuns.recoverGate(deps, sessionLedgerId(deps.dispatch, sessionId), prefix, "council", recoverId, {
				closed: isClosed,
			})
		: undefined;
	const group = prior?.group ?? newGateGroupId(councilWord(base.task));
	const ownerId = input.reservationOwnerId ?? base.reservation?.ownerId ?? "";
	let scope: ReturnType<typeof cs.councilScopeIntent> | undefined;
	const intent = () => (scope ??= cs.councilScopeIntent(base));
	const { resolvedVerification: _v, ...seatBase } = base;
	const specs = new Map(deps.getAgentSpecs().map((s) => [s.id, s]));
	const requests: DispatchRequest[] = [];
	const stepDependencies = new Map<string, ReadonlyArray<string>>();
	const pinOpts = { pinTask: false, pinBriefing: false } as const;
	for (const { id, position, round, index, label } of rounds.flat()) {
		const m = council.members[index];
		if (!m) throw new Error(`Unknown council member ${label}`);
		stepDependencies.set(id, roundIds(round - 1));
		const pinned = resolvedTasks?.find((t) => t.role === "member" && t.position === position);
		if (!pinned && resolvedTasks)
			throw new Error(`dispatch: resolved council plan has no member task at position ${position}`);
		const agentId = m.agent ?? base.agentId;
		const req: DispatchRequest = {
			...withGateSeatRoute(seatBase, m),
			...RO,
			...councilMemberPersona(specs.get(agentId), council.synthesis, base.systemPrompt),
			agentId,
			...(round > 1 || base.intent ? { intent: intent() } : {}),
			executionRole: "seat",
			reservation: { ownerId, memberId: id },
			gate: { role: "member", group, cycle: round },
			council: { group, label, ...(m.color ? { color: m.color } : {}), round },
		};
		if (council.synthesis === "vote") {
			req.task = pinned?.task ?? prompts.renderCouncilVoteMemberTask(base.task);
			req.resultContractOverride = prompts.councilBallotContract(base.task);
		}
		requests.push(withResolvedPlanTaskPin(req, pinned, pinOpts));
	}
	stepDependencies.set("synthesis-1", roundIds(council.rounds));
	const reservation = { ownerId, memberId: "synthesis-1" };
	if (council.synthesis === "judge") {
		const j = council.judge;
		const req: DispatchRequest = {
			...councilJudgeScope(base, j, intent()),
			agentId: councilJudgeAgentId(j?.agent, base.agentId),
			executionRole: "judge",
			task: `Synthesize the council answers for this task:\n\n${base.task}`,
			systemPrompt: prompts.COUNCIL_JUDGE_PROMPT,
			reservation,
			gate: { role: "synthesis", group, cycle: council.rounds },
			council: { group, label: "synthesis", round: council.rounds },
		};
		const pin = resolvedTasks?.find((t) => t.role === "synthesis");
		if (resolvedTasks && !pin) throw new Error("dispatch: resolved council plan has no judge task");
		requests.push(withResolvedPlanTaskPin(req, pin, pinOpts));
	} else {
		requests.push({
			...RO,
			agentId: "council-synthesis",
			task: `Council ${council.synthesis} synthesis`,
			executionRole: "judge",
			reservation,
		});
	}
	const resumeMeta: CouncilPlanResumeState = {
		group,
		labels,
		rounds: council.rounds,
		synthesis: council.synthesis,
		briefing: base.briefing,
		memberDeadlineMs: council.memberDeadlineMs,
		downSeats: council.downSeats,
		rootRequestOrigin: base.rootRequestOrigin,
	};
	const rt = createCouncilRuntime(deps, resumeMeta, prior?.runs, clipTelemetry);
	const launchInput: detach.DispatchPlanLaunchInput = {
		...input,
		requests,
		mode: "council",
		council: resumeMeta,
		origin: prefix + group,
		stepDependencies,
		reservationOwnerId: ownerId || undefined,
		resume: prior && { replayed: prior.replayed, ...(prior.view.policy.root && { resumedFrom: prior.view.policy.root }) },
		hooks: rt.hooks,
	};
	const launch = await gatePlan.runGatePlan(launchInput, input, prior?.runs);
	if (launch.kind !== "settled") return launch;
	const { result, isolation, board, runs } = launch;
	input.signal?.throwIfAborted();
	if (launch.expired) throw new Error(`council dispatch timed out after ${input.timeoutMs}ms`);
	const report = rt.report();
	const sealedRun = rt.sealedRun();
	if (sealedRun) runs.push(sealedRun);
	const routes = new Map<string, { connectionId?: string; wireModelId?: string }>([
		...[...(prior?.runs.values() ?? [])].map((r) => [r.runId, r] as const),
		...runs.map((r) => [r.receipt.runId, r.receipt] as const),
	]);
	const synthesis = result.results.get("synthesis-1");
	const failure = synthesis?.succeeded ? undefined : (synthesis?.failureReason ?? "synthesis did not complete");
	const { sections, failed, summary } = cs.formatCouncilSections(report, routes, failure, rt.down);
	const details = {
		...output.dispatchDetails(deps, "council", runs),
		council: { group, isolation, ...(board ? { board } : {}), ...report },
	};
	const approvals = output.dispatchApprovalLines(runs, input.approvedExternal);
	const body = `${approvals.length ? `${approvals.join("\n")}\n` : ""}${sections.join("\n\n")}`;
	return gatePlan.gateResult({ mode: "council", failed, summary, isolation, body, details });
}
