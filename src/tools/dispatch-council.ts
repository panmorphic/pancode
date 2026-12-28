// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { TelemetryContext } from "../core/telemetry/context.js";
import { telemetryHub } from "../core/telemetry/hub.js";
import { telemetryObjectsDirectory, telemetryRunDirectory } from "../core/telemetry/paths.js";
import { councilWord } from "../core/views/approval-words.js";
import { pancodeStateDir } from "../core/xdg.js";
import * as agentives from "../domains/agentives/index.js";
import * as rc from "../domains/agents/result-contract-council.js";
import type { BuiltBriefing } from "../domains/context/index.js";
import type { DispatchRequest } from "../domains/dispatch/contract.js";
import * as cs from "../domains/dispatch/council-synthesis.js";
import { councilJudgeAgentId } from "../domains/dispatch/execution-role.js";
import * as prompts from "../domains/dispatch/gate-role-prompts.js";
import type { CouncilPlanResumeState } from "../domains/dispatch/state.js";
import type { RunResult } from "../domains/dispatch/types.js";
import { councilMemberPersona } from "./dispatch-arguments.js";
import { newGateGroupId, sessionLedgerId } from "./dispatch-call.js";
import * as detach from "./dispatch-detach.js";
import * as gateRuns from "./dispatch-gate-runs.js";
import * as output from "./dispatch-output.js";
import { withResolvedPlanTaskPin } from "./dispatch-plan.js";
import type { DispatchCouncilSettings } from "./dispatch-types.js";
import type { OperatorMailChannel } from "./registry/contract.js";
import type { ToolResult } from "./tool-spec.js";
import { runResultPath } from "./worker-evidence.js";

const COPY = ["budget", "record", "cwd", "plan", "parentToolCallId", "rootRequestOrigin", "decisionRefs"] as const;
const RO = { readOnly: true as const, toolProfile: "council-read-only" as const };
type SeatReceipt = RunResult | gateRuns.VerifiedGateRun;
type SeatEv = { receipt: SeatReceipt; text: string; failed: boolean; path: string | null };
type CouncilInput = Omit<
	detach.DispatchPlanLaunchInput,
	"requests" | "mode" | "origin" | "stepDependencies" | "resume" | "hooks" | "council"
> & {
	base: DispatchRequest;
	council: DispatchCouncilSettings;
	clipTelemetry?: TelemetryContext | undefined;
	background?: detach.BackgroundSwitch | undefined;
	operatorMail?: OperatorMailChannel | undefined;
	detach?: boolean | undefined;
	approvedExternal?: ReadonlyArray<output.ApprovedExternalReadRoot> | undefined;
};

const memberStepId = (n: number, r: number, i: number) => `member-${(r - 1) * n + i + 1}`;
const liveRoundIds = (labels: ReadonlyArray<string>, down: ReadonlySet<string>, r: number) =>
	labels.flatMap((l, i) => (down.has(l) ? [] : [memberStepId(labels.length, r, i)]));

function evidenceOf(
	id: string,
	done: ReadonlyMap<string, output.CompletedRun>,
	prior?: ReadonlyMap<string, gateRuns.VerifiedGateRun>,
): SeatEv | null {
	const live = done.get(id);
	const r: SeatReceipt | undefined = live?.receipt ?? prior?.get(id);
	if (!r) return null;
	const text = live
		? gateRuns.normalizedAssistantText(live.summary)
		: "row" in r && r.record.result?.state === "resolved"
			? (r.record.result.value.output?.text ?? "").trim()
			: "";
	let path: string | null = null;
	try {
		const p =
			"row" in r
				? join(
						telemetryObjectsDirectory(telemetryRunDirectory(pancodeStateDir(), r.runId)),
						`${r.record.settled.result.id}.json`,
					)
				: runResultPath(r);
		if (existsSync(p)) path = p;
	} catch {}
	return { receipt: r, text, failed: gateRuns.isPipelineStepFailure(r), path };
}

function createCouncilRuntime(
	deps: detach.DispatchPlanLaunchInput["deps"],
	meta: CouncilPlanResumeState,
	priorRuns: ReadonlyMap<string, gateRuns.VerifiedGateRun> | undefined,
	replayedKeys: Iterable<string> | undefined,
	signal: AbortSignal | undefined,
	clipTelemetry?: TelemetryContext | undefined,
) {
	const { group, labels, rounds, synthesis, briefing, memberDeadlineMs, rootRequestOrigin } = meta;
	const initDown = new Set((meta.downSeats ?? []).map((s) => s.label));
	const down = new Map<string, string>((meta.downSeats ?? []).map((s) => [s.label, s.reason]));
	const stepId = (r: number, i: number) => memberStepId(labels.length, r, i);
	const roundIds = (r: number) => liveRoundIds(labels, initDown, r);
	const seatOf = (id: string) => {
		if (!id.startsWith("member-")) return null;
		const pos = Number(id.slice(7)) - 1;
		return {
			round: Math.floor(pos / labels.length) + 1,
			index: pos % labels.length,
			label: labels[pos % labels.length] ?? "",
		};
	};
	const timedOut = new Set<string>();
	const briefings = new Map<string, BuiltBriefing>();
	const liveDone = new Map<string, output.CompletedRun>();
	const settledIds = new Set<string>(replayedKeys);
	const closedRounds = new Set<number>();
	let ref: { ledger: string; collective: string } | null = null;
	let tooFew = false;
	let sealedRun: output.CompletedRun | null = null;
	let sealed = false;

	const buildReport = () => {
		const finals: SeatEv[] = [];
		const j = synthesis === "judge" ? evidenceOf("synthesis-1", liveDone, priorRuns) : null;
		const report = cs.buildCouncilReport(
			labels,
			rounds,
			synthesis,
			rc.COUNCIL_SEAT_NOT_RUN_ID,
			rc.councilVerdictKey,
			down,
			timedOut,
			(r, i) => {
				const ev = evidenceOf(stepId(r, i), liveDone, priorRuns);
				if (!ev) return null;
				if (r === rounds) finals.push(ev);
				return {
					runId: ev.receipt.runId,
					text: ev.text,
					failReason: ev.failed ? gateRuns.pipelineFailureReason(ev.receipt) : null,
				};
			},
			j ? { runId: j.receipt.runId, text: j.text } : null,
		);
		return { report, finals };
	};

	const sealSynthesis = async (): Promise<void> => {
		if (sealed || tooFew || signal?.aborted || !roundIds(rounds).every((id) => settledIds.has(id))) return;
		sealed = true;
		if (!deps.dispatch.sealCouncilSynthesis) return;
		const { report, finals } = buildReport();
		const first = finals[0]?.receipt;
		if (!first) return;
		const text = JSON.stringify(report);
		const template =
			"row" in first
				? ({ ...first, ...first.row, reproducibility: { cwd: first.row.cwd } } as unknown as RunResult)
				: first;
		const receipt = await deps.dispatch.sealCouncilSynthesis({
			group,
			round: rounds,
			kind: synthesis,
			text,
			subjects: finals.map((ev) => gateRuns.subjectRef(ev.receipt)),
			template,
			...(rootRequestOrigin ? { rootRequestOrigin } : {}),
		});
		sealedRun = output.completeRun(deps, receipt, {
			count: 0,
			lastAssistantText: text,
			terminalAttemptRunId: receipt.runId,
		});
	};

	const hooks: NonNullable<detach.DispatchPlanLaunchInput["hooks"]> = {
		onCollectiveOpened(opened) {
			ref = opened;
			const l = agentives.heldLedger(opened.ledger);
			for (let r = 1; r <= rounds && l?.state === "open" && roundIds(r).every((id) => settledIds.has(id)); r += 1) {
				const v = l.collective(opened.collective);
				if (v && !v.close && v.round === r)
					l.record({ collective: opened.collective, body: { kind: "round.barrier", round: r, present: [], missing: [] } });
			}
		},
		seatMember: (step) => {
			const s = seatOf(step.id);
			return s ? `m${s.index + 1}` : undefined;
		},
		prepareStep(step, req, _handoffs, done) {
			const subjects: Array<{ runId: string; digest: string | null }> = [];
			const judge = req.gate?.role === "synthesis";
			const seat = judge ? null : seatOf(step.id);
			if (!judge && (!seat || down.has(seat.label))) return null;
			const srcRound = judge ? rounds : seat && seat.round > 1 ? seat.round - 1 : 0;
			const peers = srcRound
				? labels.flatMap((label, i) => {
						if (!judge && label === seat?.label) return [];
						const ev = down.has(label) ? null : evidenceOf(stepId(srcRound, i), done, priorRuns);
						if (ev) subjects.push(gateRuns.subjectRef(ev.receipt));
						const info = ev
							? {
									text: ev.text,
									failed: ev.failed,
									outcome: gateRuns.pipelineFailureReason(ev.receipt),
									detail: ev.receipt.outcomeDetail,
									path: ev.path,
								}
							: null;
						return [{ label, ev: info, down: down.get(label) }];
					})
				: [];
			const built = cs.buildCouncilSeatBriefing(judge, synthesis, briefing, srcRound > 0, peers);
			briefings.set(step.id, built);
			return { ...req, briefing: built.text, ...(req.gate && srcRound > 0 ? { gate: { ...req.gate, subjects } } : {}) };
		},
		onDispatchError(step, _req, error) {
			const s = seatOf(step.id);
			const reason = s ? prompts.councilSeatDownReason(error) : null;
			if (s && reason) down.set(s.label, reason);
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
		stepDeadline: (step, req) => {
			const label = req.gate?.role === "member" ? seatOf(step.id)?.label : undefined;
			return label && memberDeadlineMs !== undefined
				? { ms: memberDeadlineMs, onTimeout: () => timedOut.add(label) }
				: undefined;
		},
		async onStepSettled(step, run) {
			settledIds.add(step.id);
			if (run) {
				liveDone.set(step.id, run);
				if (run.receipt.council && !gateRuns.isPipelineStepFailure(run.receipt)) timedOut.delete(run.receipt.council.label);
			}
			const s = seatOf(step.id);
			if (s && !closedRounds.has(s.round) && roundIds(s.round).every((id) => settledIds.has(id))) {
				closedRounds.add(s.round);
				if (s.round === 1 && labels.length - down.size < prompts.COUNCIL_MIN_MEMBERS) {
					tooFew = true;
					throw new Error(
						prompts.councilTooFewLiveSeats(
							labels.length,
							[...down].map(([label, reason]) => ({ label, reason })),
						),
					);
				}
				const l = ref ? agentives.heldLedger(ref.ledger) : undefined;
				const v = ref ? l?.collective(ref.collective) : undefined;
				if (l && ref && v && !v.close && v.round === s.round) {
					const present: string[] = [];
					const missing: Array<{ member: string; reason: string }> = [];
					for (const [i, label] of labels.entries()) {
						const member = `m${i + 1}`;
						if (!v.members.some((m) => m.id === member)) continue;
						const ev = evidenceOf(stepId(s.round, i), liveDone, priorRuns);
						if (ev && !ev.failed) present.push(member);
						else {
							const why = ev
								? timedOut.has(label)
									? "timed_out"
									: gateRuns.pipelineFailureReason(ev.receipt)
								: (down.get(label) ?? "seat not run");
							missing.push({ member, reason: why.trim().slice(0, 200) || "missing" });
						}
					}
					l.record({ collective: ref.collective, body: { kind: "round.barrier", round: s.round, present, missing } });
				}
				if (s.round === rounds && synthesis !== "judge") await sealSynthesis();
			}
			if (step.id === "synthesis-1") await sealSynthesis();
			if (ref) await agentives.heldLedger(ref.ledger)?.flush();
		},
		async beforeCollectiveClose() {
			await sealSynthesis();
			return undefined;
		},
	};
	return { hooks, timedOut, buildReport, sealSynthesis, sealedRun: () => sealedRun };
}

/** Hooks for resuming an interrupted council plan from its durable FleetRunRecord. */
export function councilResumeHooks(
	deps: detach.DispatchPlanLaunchInput["deps"],
	meta: CouncilPlanResumeState,
	replayed: ReadonlyMap<string, { terminalRunId: string; runDigest: string }>,
	signal?: AbortSignal,
): NonNullable<detach.DispatchPlanLaunchInput["hooks"]> {
	const priorRuns = new Map<string, gateRuns.VerifiedGateRun>();
	for (const [id, r] of replayed) {
		const v = r.terminalRunId ? gateRuns.readVerifiedGateRun(deps, r.terminalRunId, r.runDigest || undefined) : null;
		if (v) priorRuns.set(id, v);
	}
	return createCouncilRuntime(deps, meta, priorRuns, replayed.keys(), signal).hooks;
}

/** Multi-round council on the plan engine: foreground, detached, live-editable, and recoverable after a kill. */
export async function runCouncil(input: CouncilInput): Promise<ToolResult> {
	const { deps, base, council, clipTelemetry, sessionId } = input;
	const labels = council.members.map((m) => m.label);
	const down = new Set((council.downSeats ?? []).map((s) => s.label));
	const roundIds = (r: number) => liveRoundIds(labels, down, r);
	const prefix = cs.councilOriginPrefix(base, council as unknown as Record<string, unknown>);
	const recoverId = (r: gateRuns.VerifiedGateRun, seen: ReadonlyMap<string, gateRuns.VerifiedGateRun>) => {
		const { gate: g, council: c } = r.row;
		if (!g || c?.group !== g.group) return null;
		if (g.role === "synthesis") return roundIds(council.rounds).every((id) => seen.has(id)) ? "synthesis-1" : null;
		const idx = labels.indexOf(c.label);
		const rd = c.round ?? g.cycle;
		return idx >= 0 && rd >= 1 && rd <= council.rounds && (rd === 1 || roundIds(rd - 1).every((id) => seen.has(id)))
			? memberStepId(labels.length, rd, idx)
			: null;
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
	const specs = deps.getAgentSpecs();
	const requests: DispatchRequest[] = [];
	const stepDependencies = new Map<string, ReadonlyArray<string>>();
	const pinOpts = { pinTask: false, pinBriefing: false } as const;
	for (let r = 1; r <= council.rounds; r += 1) {
		const prev = r > 1 ? roundIds(r - 1) : [];
		for (const [i, m] of council.members.entries()) {
			if (down.has(m.label)) continue;
			const pos = (r - 1) * labels.length + i + 1;
			const id = `member-${pos}`;
			stepDependencies.set(id, prev);
			const pinned = council.resolvedTasks?.find((t) => t.role === "member" && t.position === pos);
			if (council.synthesis === "vote" && !pinned && council.resolvedTasks)
				throw new Error(`dispatch: resolved council plan has no member task at position ${pos}`);
			const vote =
				council.synthesis === "vote"
					? {
							task: pinned?.task ?? prompts.renderCouncilVoteMemberTask(base.task),
							resultContractOverride: prompts.councilBallotContract(base.task),
						}
					: {};
			const persona = councilMemberPersona(
				specs.find((s) => s.id === (m.agent ?? base.agentId)),
				council.synthesis,
				base.systemPrompt,
			);
			const req: DispatchRequest = {
				...seatBase,
				...RO,
				...persona,
				...vote,
				...(m.agent ? { agentId: m.agent } : {}),
				...(r > 1 || base.intent ? { intent: intent() } : {}),
				...(m.route !== undefined ? { route: m.route } : {}),
				executionRole: "seat",
				reservation: { ownerId, memberId: id },
				gate: { role: "member", group, cycle: r },
				council: { group, label: m.label, ...(m.color ? { color: m.color } : {}), round: r },
			};
			requests.push(withResolvedPlanTaskPin(req, pinned, pinOpts));
		}
	}
	if (council.synthesis === "judge") {
		stepDependencies.set("synthesis-1", roundIds(council.rounds));
		const j = council.judge;
		const req: DispatchRequest = {
			...Object.fromEntries(COPY.filter((k) => base[k] !== undefined).map((k) => [k, base[k]])),
			...RO,
			agentId: councilJudgeAgentId(j?.agent, base.agentId),
			executionRole: "judge",
			task: `Synthesize the council answers for this task:\n\n${base.task}`,
			intent: intent(),
			systemPrompt: prompts.COUNCIL_JUDGE_PROMPT,
			reservation: { ownerId, memberId: "synthesis-1" },
			gate: { role: "synthesis", group, cycle: council.rounds },
			council: { group, label: "synthesis", round: council.rounds },
			...(j?.route !== undefined ? { route: j.route } : {}),
			...(j?.host ? { host: j.host } : {}),
			...(j?.hosts ? { hosts: [...j.hosts] } : {}),
		};
		requests.push(
			withResolvedPlanTaskPin(
				req,
				council.resolvedTasks?.find((t) => t.role === "synthesis"),
				pinOpts,
			),
		);
	}
	const resumeMeta: CouncilPlanResumeState = {
		group,
		labels,
		rounds: council.rounds,
		synthesis: council.synthesis,
		...(base.briefing !== undefined ? { briefing: base.briefing } : {}),
		...(council.memberDeadlineMs !== undefined ? { memberDeadlineMs: council.memberDeadlineMs } : {}),
		...(council.downSeats !== undefined ? { downSeats: council.downSeats } : {}),
		...(base.rootRequestOrigin !== undefined ? { rootRequestOrigin: base.rootRequestOrigin } : {}),
	};
	const rt = createCouncilRuntime(deps, resumeMeta, prior?.runs, prior?.replayed.keys(), input.signal, clipTelemetry);
	const launchInput: detach.DispatchPlanLaunchInput = {
		deps,
		requests,
		mode: "council",
		council: resumeMeta,
		sessionId,
		origin: prefix + group,
		stepDependencies,
		reservationOwnerId: ownerId || undefined,
		timeoutMs: input.timeoutMs,
		deadlineAt: input.deadlineAt,
		turnId: input.turnId,
		turnConstraints: input.turnConstraints,
		hostRun: input.hostRun,
		signal: input.signal,
		onUpdate: input.onUpdate,
		resume: prior && { replayed: prior.replayed, resumedFrom: prior.resumedFrom },
		hooks: rt.hooks,
	};
	if (input.detach) return detach.runDetached(launchInput);
	const configured: agentives.ContestIsolation = deps.getSandboxIsolation?.() ?? "unenforced";
	const launch = detach.launchDispatchPlan(launchInput, false);
	await detach.waitDispatchPlan(deps, launch, { background: input.background, operatorMail: input.operatorMail });
	input.signal?.throwIfAborted();
	if (launch.expired()) throw new Error(`council dispatch timed out after ${input.timeoutMs}ms`);
	await rt.sealSynthesis();

	const sealedRun = rt.sealedRun();
	const runs = [...launch.runs(), ...(sealedRun ? [sealedRun] : [])];
	const { report } = rt.buildReport();
	const priorOpen = [...(prior?.runs.values() ?? [])].some(
		(r) => r.row.gate?.role === "member" && !r.record.settled.envelope?.sandbox?.confinesWrites,
	);
	const observed = priorOpen
		? "unenforced"
		: agentives.contestIsolationOf(
				runs.filter((r) => r.receipt.gate?.role === "member").map((r) => ({ sandbox: r.receipt.safety?.sandbox })),
			);
	const isolation: agentives.ContestIsolation =
		deps.getSandboxIsolation && (configured !== "enforced" || observed !== "enforced") ? "unenforced" : observed;
	const cRef = launch.collective();
	const board = cRef
		? (() => {
				const v = agentives.readCollective(cRef.ledger, cRef.collective);
				return v ? agentives.renderCollectiveBoard(v, isolation) : null;
			})()
		: null;
	const routes = new Map<string, { connectionId?: string; wireModelId?: string }>([
		...[...(prior?.runs.values() ?? [])].map((r) => [r.runId, r] as const),
		...runs.map((r) => [r.receipt.runId, r.receipt] as const),
	]);
	const pj = prior?.runs.get("synthesis-1");
	const synthFail =
		runs.some((r) => r.receipt.gate?.role === "synthesis" && gateRuns.isPipelineStepFailure(r.receipt)) ||
		(pj !== undefined && gateRuns.isPipelineStepFailure(pj));
	const { sections, failed } = cs.formatCouncilSections(report, routes, isolation, rt.timedOut, synthFail);
	const details = {
		...output.dispatchDetails(deps, "council", runs),
		council: { group, isolation, ...(board ? { board } : {}), ...report },
	};
	const approvals = output.dispatchApprovalLines(runs, input.approvedExternal);
	const body = `${approvals.length ? `${approvals.join("\n")}\n` : ""}${sections.join("\n\n")}`;
	return failed ? { kind: "error", message: body, details } : { kind: "ok", output: body, details };
}
