// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { ownerState } from "../core/process-identity.js";
import type { TelemetryContext } from "../core/telemetry/context.js";
import { telemetryObjectsDirectory, telemetryRunDirectory } from "../core/telemetry/paths.js";
import { isRecord } from "../core/type-guards.js";
import { pancodeStateDir } from "../core/xdg.js";
import { type CollectiveView, foldLedger, readLedgerSource } from "../domains/agentives/index.js";
import type { DispatchContract, DispatchRequest } from "../domains/dispatch/contract.js";
import { readHomeDeliveryRecord } from "../domains/dispatch/delivery-state.js";
import { drainSingleDispatch } from "../domains/dispatch/dispatch-run-events.js";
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
export async function runGateSensitive(
	deps: RegisteredDispatchToolDeps,
	handle: Awaited<ReturnType<DispatchContract["dispatch"]>>,
	agentId: string,
	stage: (summary: EventSummary) => PendingGateDecisionHandle | undefined,
) {
	void handle.finalPromise.catch(() => {});
	try {
		const summary = await drainSingleDispatch(handle, agentId, deps.runEvents.recordEvent, fallbackProgressBus(deps));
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
export function gateCorrelationOf(
	subjects: ReadonlyArray<GateRunFacts>,
	decider: GateRunFacts,
): GateDecisionCorrelation {
	if (!subjects.length) throw new Error("gate decision requires at least one verified subject");
	const facts = (receipt: GateRunFacts): RouteCorrelationFacts => ({
		agentId: receipt.agentId,
		connectionId: receipt.connectionId,
		wireModelId: receipt.wireModelId,
		runtimeId: receipt.runtimeId,
		hostId: receipt.host?.id ?? "local",
	});
	const route = facts(decider);
	const each = subjects.map((subject) => gateRouteCorrelation(facts(subject), route));
	const any = (key: Exclude<keyof GateDecisionCorrelation, "independent">) => each.some((entry) => entry[key]);
	return {
		agent: any("agent"),
		connection: any("connection"),
		modelFamily: any("modelFamily"),
		runtime: any("runtime"),
		host: any("host"),
		independent: each.every((entry) => entry.independent),
	};
}

/** What gate decisions read of a finished run: its identity, route and verdict. A run in memory and a sealed run both carry it. */
type GateRunFacts = Pick<
	RunResult,
	"runId" | "digest" | "agentId" | "connectionId" | "wireModelId" | "runtimeId" | "outcome"
> & {
	exitCode: number | null;
	host?: { id: string };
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
	return { ...facts, row: runRecord };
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

export type SealedGateRun = NonNullable<ReturnType<typeof readSealedGateRun>>;

/** Only the settled status and the matching result object's checks may enter a replayed packet. */
export function sealedSubjectEvidence({ record: { settled, result }, runId }: SealedGateRun) {
	const data = result?.state === "resolved" ? result.value : undefined;
	const output = data?.output;
	const host = settled.hostVerification;
	if (settled.outcome === "succeeded" && (!data || (host && !data.hostVerification)))
		throw new Error(`gate recovery: incomplete subject evidence for ${runId}`);
	const hostVerification = host &&
		data?.hostVerification && {
			status: host.status,
			...(data.hostVerification.reason ? { reason: data.hostVerification.reason } : {}),
			checks: data.hostVerification.checks.map(
				({ report: _, tree: _tree, baseComparison, evidenceRunId: _id, ...check }) =>
					baseComparison ? { ...check, baseComparison } : check,
			),
		};
	return {
		data,
		receipt: {
			...(output
				? { output: { state: output.state, text: output.text, bytes: output.bytes, truncated: output.truncated } }
				: {}),
			...(hostVerification ? { hostVerification } : {}),
		},
	};
}

type DeciderRun = GateRunFacts & Parameters<typeof reviewerInspectionOf>[0] & { outcomeDetail?: string | null };

/** Live and staged review outputs must produce the same decision, including a failed citation obligation. */
export function reviewDecision(
	input: Omit<Parameters<typeof decideReviewGate>[0], "reviewer" | "decider">,
	run: DeciderRun,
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

export type CompeteDecision = GateDecisionDraft & { outcome: "winner" | "no-winner" | "exhausted" };

export function candidateBranchFailure(
	status: string | undefined,
	root: string,
	branch: string,
	protectedPaths: readonly string[],
	start?: string,
) {
	if (status !== undefined && status !== "verified") return `declared host checks did not pass (${status})`;
	const blocked = protectedPathsChangedByWorktreeBranch(root, branch, protectedPaths, start);
	return blocked.length ? `changes protected artifact(s): ${blocked.join(", ")}` : null;
}

type CandidateIdentity = { branch: string; index: number; member?: number };

export function competeWinnerRef({ index, member, branch }: CandidateIdentity, subject: RunGateSubjectRef) {
	return { index, ...(member !== undefined ? { member } : {}), branch, subject };
}

/** Live and recovered judges rank the same ordered packet, not every candidate in the original contest. */
export function competeJudgeDecision<T extends CandidateIdentity & { run: GateRunFacts }>(
	input: { group: string; cycle: number; subjects: RunGateSubjectRef[]; output: string },
	decider: DeciderRun,
	candidates: readonly T[],
	ineligible: (candidate: T) => string | null,
): { draft: CompeteDecision; picked?: T; needsDecision?: string } {
	const { group, cycle, subjects, output } = input;
	if (
		subjects.length !== candidates.length ||
		candidates.some(({ run }, i) => run.runId !== subjects[i]?.runId || run.digest !== subjects[i]?.digest)
	)
		throw new Error(`compete: judge subjects do not match the packet for ${group}`);
	const base = {
		group,
		cycle,
		topology: "compete" as const,
		subjects,
		decider: subjectRef(decider),
		correlation: gateCorrelationOf(
			candidates.map(({ run }) => run),
			decider,
		),
	};
	const score = subjects[0]?.score;
	const tag = (c: T) => competeCandidateTag(c.index, c.member);
	const prefix = score
		? `tied on ${score.check}.${score.metric}=${score.value} (candidates ${candidates.map(tag).join(", ")}); `
		: "";
	const fail = (detail: string, needsDecision: string, outcome: "exhausted" | "no-winner" = "no-winner") => ({
		draft: { ...base, outcome, detail: prefix + detail },
		needsDecision,
	});
	const cleaned = "; candidate worktrees were cleaned, their run records remain; re-run compete or build directly";
	if (isPipelineStepFailure(decider)) {
		if (reviewerInspectionOf(decider).obligationUnmet) {
			const reason = decider.outcomeDetail ?? "obligation cited-evidence unmet";
			return fail(reason, `judge run ${decider.runId} ${reason}${cleaned}`, "exhausted");
		}
		const reason = pipelineFailureReason(decider);
		return fail(`judge ended ${reason}`, `judge run ${decider.runId} ended ${reason}${cleaned}`);
	}
	const parsed = parseCompeteGateResult(output, subjects.length);
	if (!parsed.ok) return fail(parsed.reason, parsed.reason + cleaned);
	const at = parsed.result.winner - 1;
	const picked = candidates[at];
	const subject = subjects[at];
	if (!picked || !subject) throw new Error(`compete: missing candidate ${at + 1} in ${group}`);
	const reason = ineligible(picked);
	if (reason) {
		const detail = `judge picked candidate ${tag(picked)}: ${reason}`;
		return fail(detail, `${detail}; the operator decides`);
	}
	const cites = verdictCitesDetail(parsed.result.checks);
	return {
		picked,
		draft: {
			...base,
			outcome: "winner",
			winner: competeWinnerRef(picked, subject),
			detail: prefix ? `${prefix}judge resolved: ${cites}` : cites,
		},
	};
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
		const subjects = record.subjects.map(({ runId, digest }) => {
			const subject = readVerifiedGateRun(deps, runId, digest ?? undefined);
			if (!subject)
				throw new Error(`pending ${record.topology} decision ${record.id} has no verified subject receipt for ${runId}`);
			return subject;
		});
		const input = { group: record.group, cycle: record.cycle, subjects: record.subjects, output: record.finalOutput };
		let draft: GateDecisionDraft;
		if (record.topology === "review") {
			draft = reviewDecision(
				{
					...input,
					terminalCycle: record.terminalCycle === true,
					correlation: gateCorrelationOf(subjects, deciderReceipt),
				},
				deciderReceipt,
			).draft;
		} else {
			const candidates = subjects.map((run) => {
				const gate = run.row.gate;
				const branch = gate?.worktree?.branch;
				const parsed = branch && parseCompeteBranch(branch);
				if (
					!branch ||
					!parsed ||
					parsed.group !== record.group ||
					gate?.role !== "candidate" ||
					gate.group !== record.group ||
					gate.cycle !== parsed.index
				)
					throw new Error(`pending compete decision ${record.id} has no compete worktree branch for candidate ${run.runId}`);
				return { ...parsed, branch, run };
			});
			draft = competeJudgeDecision(input, deciderReceipt, candidates, ({ run, branch }) => {
				if (isPipelineStepFailure(run)) return "builder failed";
				const paths = deps.dispatch.protectedArtifactState?.().artifacts.map((artifact) => artifact.path) ?? [];
				return candidateBranchFailure(
					run.record.settled.hostVerification?.status,
					record.resourceRoot ?? process.cwd(),
					branch,
					paths,
				);
			}).draft;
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

export function gateResultPath(run: RunResult | SealedGateRun): string {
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
	// A local join can precede the run row. An SSH worker can outlive the owner in that same gap.
	const parallelSeats = label === "council" || label === "compete";
	const joined = view.attempts.filter(({ run, end }) => {
		if (!run) return false;
		if (!parallelSeats || end || deps.dispatch.getRun(run)) return true;
		const join = source.entries.find(
			(entry) => entry.collective === view.id && entry.body.kind === "member.join" && entry.body.run === run,
		)?.body;
		const host =
			join?.kind === "member.join" && join.host !== "local"
				? join.host
				: readHomeDeliveryRecord(pancodeStateDir(), run)?.host.id;
		if (host)
			throw new Error(
				`${label} recovery: cannot verify ${run} on host '${host}'; recover the original SSH delivery before resuming`,
			);
		return readSettledRun(pancodeStateDir(), run) !== null;
	});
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
