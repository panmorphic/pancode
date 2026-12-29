// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { ownerState } from "../core/process-identity.js";
import type { TelemetryContext } from "../core/telemetry/context.js";
import { telemetryObjectsDirectory, telemetryRunDirectory } from "../core/telemetry/paths.js";
import { isRecord } from "../core/type-guards.js";
import { durableAssistantTextFromEvent } from "../core/worker-output.js";
import { pancodeStateDir } from "../core/xdg.js";
import { type CollectiveView, foldLedger, readLedgerSource } from "../domains/agentives/index.js";
import type { DispatchContract, DispatchRequest } from "../domains/dispatch/contract.js";
import {
	type AgentRoleFactsResolver,
	agentRoleFactsResolver,
	gateRouteCorrelation,
	type RouteCorrelationFacts,
} from "../domains/dispatch/execution-role.js";
import type { ExecutionStepResult } from "../domains/dispatch/execution-scheduler.js";
import {
	decideReviewGate,
	finalizePendingGateDecision,
	type GateDecisionCorrelation,
	type GateDecisionDraft,
	materializePendingGateDecision,
	type PendingGateDecisionHandle,
	parseCompeteGateResult,
	preflightPendingGateDecisionMaterialization,
	preparePendingGateDecisionRecovery,
	readGateDecisionArtifacts,
	resolvePendingGateDecision,
	reviewerInspectionOf,
	stagePendingGateDecision,
	stagePendingGateOutput,
	verdictCitesDetail,
} from "../domains/dispatch/gate-decisions.js";
import { dispatchOwnerOf, dispatchOwnership } from "../domains/dispatch/ownership.js";
import { ABANDONED_RUN_DETAIL } from "../domains/dispatch/run-result-facts.js";
import type { RunEnvelope, RunGateSubjectRef, RunResult } from "../domains/dispatch/types.js";
import {
	competeCandidateTag,
	parseCompeteBranch,
	settleRecoveredCompeteDecision,
} from "../domains/dispatch/worktree/compete-worktrees.js";
import { protectedPathsChangedByWorktreeBranch } from "../domains/dispatch/worktree/worktree-branch-diff.js";
import { readSettledRun, readVerifiedRun } from "../domains/telemetry/index.js";
import { fallbackProgressBus, type RegisteredDispatchToolDeps } from "./dispatch-call.js";
import type { EventSummary } from "./dispatch-output.js";
import type { DispatchToolDeps } from "./dispatch-types.js";
import { runResultPath } from "./worker-evidence.js";

/** The recipe facts a gate builder's role is resolved from (DESIGN 4.2). */
export function dispatchRoleFacts(
	deps: Pick<DispatchToolDeps, "getAgentSpecs" | "getAgentRoleFacts">,
): AgentRoleFactsResolver {
	return (
		deps.getAgentRoleFacts ?? agentRoleFactsResolver((id) => deps.getAgentSpecs().find((spec) => spec.id === id) ?? null)
	);
}

export function normalizedAssistantText(summary: EventSummary): string {
	return summary.lastAssistantText.trim();
}

type GateJournalOptions = { gateTelemetry?: TelemetryContext | undefined } & (
	| { topology: "review"; maxCycles: number }
	| { topology: "compete"; root: string; signal?: AbortSignal | undefined }
);

/** Stage the terminal attempt before awaiting its receipt; only host decisions can skip the output stage. */
export function gateDecisionJournal(options: GateJournalOptions) {
	const context = {
		...(options.gateTelemetry ? { telemetry: options.gateTelemetry } : {}),
		...(options.topology === "compete" ? { resourceRoot: options.root } : {}),
	};
	return {
		stageOutput({ gate }: DispatchRequest, summary: EventSummary) {
			if (gate?.role !== (options.topology === "review" ? "reviewer" : "judge")) return undefined;
			if (options.topology === "compete" && options.signal?.aborted) return undefined;
			const { group, cycle, subjects = [] } = gate;
			return stagePendingGateOutput({
				...context,
				group,
				cycle,
				subjects,
				topology: options.topology,
				deciderRunId: summary.terminalAttemptRunId,
				finalOutput: normalizedAssistantText(summary),
				...(options.topology === "review" ? { terminalCycle: cycle === options.maxCycles } : {}),
			});
		},
		save(draft: GateDecisionDraft, pending?: PendingGateDecisionHandle) {
			if (draft.topology !== options.topology) throw new Error("decision does not match the gate journal");
			return pending
				? finalizePendingGateDecision(pending, draft)
				: materializePendingGateDecision(stagePendingGateDecision(draft, context));
		},
	};
}

/**
 * Gate-sensitive coordinator drain. Review and compete must finish this drain
 * and stage pending decision output before awaiting the receipt-facing final
 * promise; the ordinary registry's concurrent join cannot provide that edge.
 */
async function consumeGateSensitiveDispatchEvents(
	deps: RegisteredDispatchToolDeps,
	runId: string,
	agentId: string,
	events: AsyncIterableIterator<unknown>,
): Promise<EventSummary> {
	const summary: EventSummary = { count: 0, lastAssistantText: "", terminalAttemptRunId: runId };
	const bus = fallbackProgressBus(deps);
	for await (const event of events) {
		summary.count += 1;
		const type = isRecord(event) && typeof event.type === "string" ? event.type : "unknown";
		if (type === "attempt_start" && isRecord(event) && typeof event.runId === "string" && event.runId.length > 0) {
			summary.terminalAttemptRunId = event.runId;
			summary.lastAssistantText = "";
		}
		const text = durableAssistantTextFromEvent(event);
		if (text.trim().length > 0) summary.lastAssistantText = text;
		deps.runEvents.recordEvent(runId, agentId, event);
		if (type !== "heartbeat") bus?.emit("run.progressed", { runId, agentId, event });
	}
	return summary;
}

export async function runGateSensitive(
	deps: RegisteredDispatchToolDeps,
	handle: Awaited<ReturnType<DispatchContract["dispatch"]>>,
	agentId: string,
	stage: (summary: EventSummary) => PendingGateDecisionHandle | undefined,
) {
	void handle.finalPromise.catch(() => {});
	try {
		const summary = await consumeGateSensitiveDispatchEvents(deps, handle.runId, agentId, handle.events);
		const pendingGate = stage(summary);
		return { receipt: await handle.finalPromise, summary, ...(pendingGate ? { pendingGate } : {}) };
	} catch (error) {
		try {
			deps.dispatch.abort(handle.runId);
		} catch {
			/* Receipt barrier still observes admitted process. */
		}
		await Promise.allSettled([handle.finalPromise]);
		throw error;
	}
}

export function subjectRef(receipt: Pick<GateRunFacts, "runId" | "digest">): RunGateSubjectRef {
	return { runId: receipt.runId, digest: receipt.digest };
}

/**
 * Sealed correlation between a decider route and the subject route it graded.
 * Reported on every decision, including when no independent route exists.
 */
export function gateCorrelationOf(subject: GateRunFacts, decider: GateRunFacts): GateDecisionCorrelation {
	const facts = (receipt: GateRunFacts): RouteCorrelationFacts => ({
		agentId: receipt.agentId,
		connectionId: receipt.connectionId,
		wireModelId: receipt.wireModelId,
		runtimeId: receipt.runtimeId,
		hostId: receipt.host?.id ?? "local",
	});
	const { agent, connection, modelFamily, runtime, host, independent } = gateRouteCorrelation(
		facts(subject),
		facts(decider),
	);
	return { agent, connection, modelFamily, runtime, host, independent };
}

/** What gate decisions read of a finished run: its identity, route and verdict. A run in memory and a sealed run both carry it. */
type GateRunFacts = Pick<
	RunResult,
	"runId" | "digest" | "agentId" | "connectionId" | "wireModelId" | "runtimeId" | "outcome"
> & {
	exitCode: number | null;
	host?: { id: string };
	gateWorktreeBranch?: string;
};

type GateRecoveryDeps = {
	dispatch: Pick<DispatchContract, "getRun" | "owner" | "protectedArtifactState">;
};

const MAX_RECONCILED_GATE_SCOPES = 256;
/** Scopes whose prior-process durable winner artifacts were already reconciled in this process. */
const durableCompeteReconciled = new Set<string>();

function gateRecoveryScopeKey(deps: GateRecoveryDeps): string {
	const owner = dispatchOwnerOf(deps.dispatch);
	return `${resolve(pancodeStateDir())}\0${owner.sessionId ?? ""}\0${owner.cwd}`;
}

function markDurableCompeteReconciled(key: string): void {
	durableCompeteReconciled.delete(key);
	durableCompeteReconciled.add(key);
	for (const stale of durableCompeteReconciled) {
		if (durableCompeteReconciled.size <= MAX_RECONCILED_GATE_SCOPES) break;
		durableCompeteReconciled.delete(stale);
	}
}

/** A finished run read back from its sealed run scope for gate recovery; null when it has not settled under a verified seal. */
export function readVerifiedGateRun(deps: Pick<GateRecoveryDeps, "dispatch">, runId: string, digest?: string) {
	const runRecord = deps.dispatch.getRun(runId);
	if (!runRecord) return null;
	const facts = readSealedGateRun(runId, digest);
	if (!facts) return null;
	return {
		...facts,
		row: runRecord,
		...(runRecord.gate?.worktree?.branch !== undefined ? { gateWorktreeBranch: runRecord.gate.worktree.branch } : {}),
	};
}

/** Fleet replay already binds a run and digest; it need not still be in the session's run ring. */
export function readSealedGateRun(runId: string, digest?: string) {
	const run = readVerifiedRun(pancodeStateDir(), runId, digest);
	if (run === null) return null;
	const settled = run.settled;
	return {
		runId,
		digest: settled.digest,
		agentId: settled.agentId,
		connectionId: settled.route.connectionId,
		wireModelId: settled.route.wireModelId,
		runtimeId: settled.route.runtimeId,
		outcome: settled.outcome,
		outcomeDetail: settled.outcomeDetail,
		exitCode: settled.exitCode,
		...(settled.host ? { host: { id: settled.host.id } } : {}),
		outcomeCode: settled.outcomeCode,
		verdict: settled.verdict ?? null,
		record: run,
	};
}

function recoveredCorrelation(
	deps: GateRecoveryDeps,
	subjects: ReadonlyArray<RunGateSubjectRef>,
	decider: GateRunFacts,
): GateDecisionCorrelation {
	const first = subjects[0];
	const subject = first === undefined ? null : readVerifiedGateRun(deps, first.runId, first.digest ?? undefined);
	if (subject === null) throw new Error("recovered gate decision has no verified subject run for correlation");
	return gateCorrelationOf(subject, decider);
}

/** Live and staged review outputs must produce the same decision, including a failed citation obligation. */
export function reviewDecision(
	input: Omit<Parameters<typeof decideReviewGate>[0], "reviewer" | "decider">,
	run: GateRunFacts & Parameters<typeof reviewerInspectionOf>[0] & { outcomeDetail?: string | null },
	failed = isPipelineStepFailure(run),
) {
	const reviewer = reviewerInspectionOf(run);
	const decider = subjectRef(run);
	if (!failed) return decideReviewGate({ ...input, reviewer, decider });
	const { group, cycle, subjects, correlation } = input;
	const reason = pipelineFailureReason(run);
	const uncited = reviewer.obligationUnmet ? (run.outcomeDetail ?? "obligation cited-evidence unmet") : null;
	const detail = uncited ?? `reviewer ended ${reason}`;
	const draft: GateDecisionDraft = {
		group,
		cycle,
		topology: "review",
		outcome: "exhausted",
		subjects,
		decider,
		correlation,
		detail,
	};
	const needsDecision = uncited
		? `review gate exhausted in cycle ${cycle}: reviewer run ${run.runId} ${uncited}`
		: `reviewer run ${run.runId} ended ${reason} in cycle ${cycle}`;
	return { draft, needsDecision, verdict: null, findings: null };
}

async function settlePendingCompeteResource(
	handle: PendingGateDecisionHandle,
	draft: GateDecisionDraft,
): Promise<void> {
	if (
		draft.topology !== "compete" ||
		(draft.outcome !== "winner" && draft.outcome !== "no-winner" && draft.outcome !== "exhausted")
	)
		return;
	const root = handle.record.resourceRoot ?? draft.resourceRoot ?? process.cwd();
	await settleRecoveredCompeteDecision(
		root,
		draft.group,
		draft.outcome === "winner" ? (draft.winner?.index ?? null) : null,
		draft.outcome === "winner" ? draft.winner?.member : undefined,
	);
}

/**
 * Whether this session owns a run by id: null when this process's ledger
 * mirror has no row for it, which covers a sibling's run started after this
 * process opened the ledger.
 */
function gateRunOwnership(deps: GateRecoveryDeps): (runId: string) => boolean | null {
	const ownership = dispatchOwnership(dispatchOwnerOf(deps.dispatch));
	return (runId) => {
		const run = deps.dispatch.getRun(runId);
		return run === null ? null : ownership.ownsRun(run);
	};
}

/**
 * Rebuild decisions whose reviewer/judge output crossed the WAL boundary but
 * whose coordinator died before parsing or materialization. Receipt integrity
 * is verified before the output protocol is trusted. Every resolved record is
 * collision-checked before compete worktrees move to their recovered state.
 *
 * Only this session's records and decisions are recovered. The journal and
 * the decision artifacts are machine-wide, so recovering a sibling's records
 * would fail this session on the sibling's live compete coordinator or its
 * not-yet-sealed receipts.
 */
export async function recoverPendingGateEvidence(deps: GateRecoveryDeps): Promise<void> {
	const ownsRun = gateRunOwnership(deps);
	const recovery = preparePendingGateDecisionRecovery(undefined, { ownsRun });
	const resolved: PendingGateDecisionHandle[] = [];
	for (const handle of recovery.unresolved) {
		if (handle.record.kind !== "output") continue;
		const record = handle.record;
		const deciderReceipt = readVerifiedGateRun(deps, record.deciderRunId);
		if (deciderReceipt === null) {
			throw new Error(
				`pending ${record.topology} decision ${record.id} has no verified decider receipt for ${record.deciderRunId}`,
			);
		}
		const decider = subjectRef(deciderReceipt);
		let draft: GateDecisionDraft;
		if (record.topology === "review") {
			draft = reviewDecision(
				{
					group: record.group,
					cycle: record.cycle,
					terminalCycle: record.terminalCycle === true,
					subjects: record.subjects,
					correlation: recoveredCorrelation(deps, record.subjects, deciderReceipt),
					output: record.finalOutput,
				},
				deciderReceipt,
			).draft;
			resolved.push(resolvePendingGateDecision(handle, draft));
			continue;
		}

		const judged = isPipelineStepFailure(deciderReceipt)
			? null
			: parseCompeteGateResult(record.finalOutput, record.subjects.length);
		const pick = judged?.ok ? judged.result.winner : null;
		const pickedSubject = pick === null ? undefined : record.subjects[pick - 1];
		const candidateReceipt =
			pickedSubject === undefined
				? null
				: readVerifiedGateRun(deps, pickedSubject.runId, pickedSubject.digest ?? undefined);
		const root = record.resourceRoot ?? process.cwd();
		if (pickedSubject !== undefined && candidateReceipt === null) {
			throw new Error(
				`pending compete decision ${record.id} has no verified candidate receipt for ${pickedSubject.runId}`,
			);
		}
		const candidateSucceeded = candidateReceipt !== null && !isPipelineStepFailure(candidateReceipt);
		const parsedBranch =
			candidateReceipt?.gateWorktreeBranch !== undefined ? parseCompeteBranch(candidateReceipt.gateWorktreeBranch) : null;
		const pickedBranch =
			parsedBranch !== null && parsedBranch.group === record.group ? (candidateReceipt?.gateWorktreeBranch ?? null) : null;
		if (pick !== null && pickedSubject !== undefined && candidateSucceeded && pickedBranch === null) {
			throw new Error(
				`pending compete decision ${record.id} has no compete worktree branch for candidate ${pickedSubject.runId}`,
			);
		}
		let blockedProtected: string[] = [];
		if (pick !== null && pickedSubject !== undefined && candidateSucceeded && pickedBranch !== null) {
			const protectedPaths = deps.dispatch.protectedArtifactState?.().artifacts.map((artifact) => artifact.path) ?? [];
			blockedProtected = protectedPathsChangedByWorktreeBranch(root, pickedBranch, protectedPaths);
		}
		const validWinner =
			pick !== null &&
			pickedSubject !== undefined &&
			candidateSucceeded &&
			parsedBranch !== null &&
			pickedBranch !== null &&
			blockedProtected.length === 0;
		if (validWinner && parsedBranch !== null && pickedSubject !== undefined && pickedBranch !== null) {
			draft = {
				group: record.group,
				topology: "compete",
				cycle: record.cycle,
				outcome: "winner",
				subjects: record.subjects,
				decider,
				correlation: recoveredCorrelation(deps, record.subjects, deciderReceipt),
				winner: {
					index: parsedBranch.index,
					...(parsedBranch.member !== undefined ? { member: parsedBranch.member } : {}),
					subject: pickedSubject,
					branch: pickedBranch,
				},
				...(judged?.ok === true ? { detail: verdictCitesDetail(judged.result.checks) } : {}),
			};
		} else {
			// A judge that left its cited-evidence obligation unmet exhausts the gate; the operator decides (M10).
			const exhausted = isPipelineStepFailure(deciderReceipt) && reviewerInspectionOf(deciderReceipt).obligationUnmet;
			const pickedLabel =
				parsedBranch !== null ? competeCandidateTag(parsedBranch.index, parsedBranch.member) : String(pick);
			draft = {
				group: record.group,
				topology: "compete",
				cycle: record.cycle,
				outcome: exhausted ? "exhausted" : "no-winner",
				subjects: record.subjects,
				decider,
				correlation: recoveredCorrelation(deps, record.subjects, deciderReceipt),
				detail: isPipelineStepFailure(deciderReceipt)
					? `judge ended ${pipelineFailureReason(deciderReceipt)}`
					: judged !== null && !judged.ok
						? judged.reason
						: blockedProtected.length > 0
							? `judge-selected candidate ${pickedLabel} changes protected artifact(s): ${blockedProtected.join(", ")}`
							: `judge picked failed or missing candidate ${pickedLabel}`,
			};
		}
		resolved.push(resolvePendingGateDecision(handle, draft));
	}

	const ready = [...recovery.ready, ...resolved];
	preflightPendingGateDecisionMaterialization(ready);
	for (const handle of ready) {
		if (handle.record.kind !== "decision") continue;
		await settlePendingCompeteResource(handle, handle.record.decision);
		await materializePendingGateDecision(handle);
	}

	// A process may have died after the final winner artifact was written but
	// before the worktree manifest moved to winner-preserved. Restore that safe
	// decision point once per session scope even when no pending WAL remains,
	// without re-scanning every historical decision on later gate calls.
	const scopeKey = gateRecoveryScopeKey(deps);
	if (durableCompeteReconciled.has(scopeKey)) return;
	const durable = readGateDecisionArtifacts();
	const confirmedGroups = new Set(
		durable
			.filter(
				({ artifact }) =>
					artifact.topology === "compete" &&
					(artifact.outcome === "operator-confirmed" || artifact.outcome === "yolo-applied"),
			)
			.map(({ artifact }) => artifact.group),
	);
	for (const { artifact } of durable) {
		const ownerRunId = artifact.decider?.runId ?? artifact.winner?.subject.runId;
		if (
			artifact.topology !== "compete" ||
			artifact.outcome !== "winner" ||
			artifact.winner === undefined ||
			confirmedGroups.has(artifact.group) ||
			ownerRunId === undefined ||
			ownsRun(ownerRunId) !== true
		) {
			continue;
		}
		const root = artifact.resourceRoot ?? process.cwd();
		if (!existsSync(root)) continue;
		try {
			await settleRecoveredCompeteDecision(root, artifact.group, artifact.winner.index, artifact.winner.member);
		} catch (error) {
			if (isRecord(error) && error.code === "ENOENT") continue;
			throw error;
		}
	}
	markDurableCompeteReconciled(scopeKey);
}

/** A pipeline step failed when its worker exited nonzero or its outcome is not success. */
export function isPipelineStepFailure(receipt: Pick<GateRunFacts, "exitCode" | "outcome">): boolean {
	if (receipt.exitCode !== 0) return true;
	return receipt.outcome !== undefined && receipt.outcome !== "succeeded";
}

export function pipelineFailureReason(receipt: Pick<GateRunFacts, "exitCode" | "outcome">): string {
	if (receipt.outcome !== undefined && receipt.outcome !== "succeeded") return `outcome=${receipt.outcome}`;
	return `exit=${receipt.exitCode}`;
}

export type VerifiedGateRun = NonNullable<ReturnType<typeof readVerifiedGateRun>>;

export function gateResultPath(run: RunResult | NonNullable<ReturnType<typeof readSealedGateRun>>): string {
	if (!("record" in run)) return runResultPath(run);
	const dir = telemetryObjectsDirectory(telemetryRunDirectory(pancodeStateDir(), run.runId));
	return join(dir, `${run.record.settled.result.id}.json`);
}

/** Re-admit only the dead owner's interrupted collective, from sealed evidence. */
export function recoverGate(
	deps: DispatchToolDeps,
	ledger: string,
	prefix: string,
	label: string,
	stepIdOf: (receipt: VerifiedGateRun, runs: ReadonlyMap<string, VerifiedGateRun>) => string | null,
	opts?: {
		closed?: (view: CollectiveView, group: string, last: RunEnvelope) => boolean;
		keepFailed?: (receipt: VerifiedGateRun) => boolean;
	},
) {
	const source = readLedgerSource(ledger);
	if ("damage" in source && source.damage) throw new Error(`${label} recovery: damaged ledger ${ledger}`);
	const view = foldLedger(source.entries)
		.collectives.reverse()
		.find((v) => v.policy.origin.startsWith(prefix));
	if (!view) return;
	// A kill can leave the last join durable before its run row. It is not evidence of a completed seat.
	const parallelSeats = label === "council" || label === "compete";
	const joined = view.attempts.filter(
		({ run, end }) =>
			run && (!parallelSeats || end || deps.dispatch.getRun(run) || readSettledRun(pancodeStateDir(), run)),
	);
	const last = joined.at(-1)?.run ?? view.policy.resumes?.replayed.at(-1)?.run;
	if (!last) return;
	const row = deps.dispatch.getRun(last);
	if (!row && parallelSeats && !view.close) throw new Error(`${label} recovery: cannot verify ${last}`);
	if (!row?.owner || ownerState(row.owner) !== "gone") return;
	const group = view.policy.origin.slice(prefix.length);
	if (view.close?.outcome === "canceled" || opts?.closed?.(view, group, row)) return;
	const owner = dispatchOwnership(dispatchOwnerOf(deps.dispatch));
	const runs = new Map<string, VerifiedGateRun>();
	const byRunId = new Map<string, VerifiedGateRun>();
	const replayed = new Map<string, ExecutionStepResult>();
	const attempts = [...(view.policy.resumes?.replayed ?? []).map(({ run }) => ({ run, end: undefined })), ...joined];
	for (const { run, end } of attempts) {
		if (!run || byRunId.has(run)) continue;
		const receipt = readVerifiedGateRun(deps, run, end?.settlement);
		const gate = receipt?.row.gate;
		if (!receipt || !gate || gate.group !== group || !owner.ownsRun(receipt.row) || !owner.inProject(receipt.row.cwd))
			throw new Error(`${label} recovery: cannot verify ${run} in ${group}`);
		const succeeded = !isPipelineStepFailure(receipt);
		if (!succeeded) {
			if (receipt.row.outcomeDetail === ABANDONED_RUN_DETAIL) continue;
			if (opts?.keepFailed && !opts.keepFailed(receipt)) {
				if (run !== last) continue;
				throw new Error(`${label} recovery: ${run} ended without a decision`);
			}
		}
		const stepId = stepIdOf(receipt, runs);
		const { result, settled } = receipt.record;
		if (stepId === null || (succeeded && result?.state !== "resolved"))
			throw new Error(`${label} recovery: invalid result for ${run}`);
		for (const [i, subject] of (gate.subjects ?? []).entries()) {
			const prev = byRunId.get(subject.runId);
			if (!prev || !settled.hashes.some((h) => h.field === `gate.subjects[${i}].digest` && h.hash === prev.digest))
				throw new Error(`${label} recovery: broken evidence link at ${run}`);
		}
		runs.set(stepId, receipt);
		byRunId.set(receipt.runId, receipt);
		const output = result?.state === "resolved" ? (result.value.output?.text ?? "") : "";
		replayed.set(stepId, {
			stepId,
			assignmentId: run,
			terminalRunId: run,
			runDigest: receipt.digest,
			output,
			succeeded,
			integrityValid: true,
		});
	}
	return { group, view, runs, replayed, resumedFrom: `${ledger}/${view.id}` };
}

/** Re-admitting the same review after startup recovery continues only its dead owner's interrupted collective. */
export function recoverReview(deps: DispatchToolDeps, ledger: string, prefix: string) {
	let decisions: ReturnType<typeof readGateDecisionArtifacts> = [];
	const recovered = recoverGate(
		deps,
		ledger,
		prefix,
		"review",
		(receipt, runs) => {
			const gate = receipt.row.gate;
			const stepId = gate ? `${gate.role}-${gate.cycle}` : null;
			const expected = `${runs.size % 2 ? "reviewer" : "builder"}-${Math.floor(runs.size / 2) + 1}`;
			if (stepId !== expected) return null;
			const prev = [...runs.values()].at(-1);
			if (!isPipelineStepFailure(receipt) && prev && gate?.subjects?.[0]?.runId !== prev.runId)
				throw new Error(`review recovery: broken evidence link at ${receipt.runId}`);
			return stepId;
		},
		{
			closed: (view, group, row) => {
				if (view.close && view.verdicts.at(-1)?.cycle === row.gate?.cycle) return true;
				decisions = readGateDecisionArtifacts(group);
				if (view.verdicts.some((v) => !decisions.some((d) => d.artifact.id === v.decision)))
					throw new Error(`review recovery: missing decision for ${group}`);
				return false;
			},
			keepFailed: (receipt) => decisions.some(({ artifact }) => artifact.decider?.runId === receipt.runId),
		},
	);
	if (!recovered) return;
	for (const { artifact: d } of decisions) {
		const builder = recovered.runs.get(`builder-${d.cycle}`);
		const reviewer = recovered.runs.get(`reviewer-${d.cycle}`);
		if (
			!builder ||
			!reviewer ||
			d.subjects[0]?.runId !== builder.runId ||
			d.subjects[0].digest !== builder.digest ||
			d.decider?.runId !== reviewer.runId ||
			d.decider.digest !== reviewer.digest
		)
			throw new Error(`review recovery: inconsistent decision ${d.id}`);
	}
	return { ...recovered, decisions };
}
