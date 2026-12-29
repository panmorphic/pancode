// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { RunTelemetryV1 } from "../core/telemetry/dto.js";
import { renderFactField, renderPricing } from "../core/telemetry/render.js";
import { PARTIAL_WORK_LABEL, runRecordEnded } from "../core/views/run-lifecycle.js";
import { pancodeStateDir } from "../core/xdg.js";
import {
	type CollectiveView,
	type GraphProposalView,
	heldLedger,
	pendingGraphProposals,
	readCollective,
} from "../domains/agentives/index.js";
import { agentLedgerFlows, type LedgerBoardRef } from "../domains/dispatch/agent-ledger.js";
import type { AssignmentStatus } from "../domains/dispatch/assignment.js";
import type { DispatchContract } from "../domains/dispatch/contract.js";
import type { DetachedBatchRun } from "../domains/dispatch/detached-batches.js";
import { ANSWER_BUDGET_BYTES, BATCH_RESULT_BYTES } from "../domains/dispatch/handback.js";
import type { DispatchOwnership } from "../domains/dispatch/ownership.js";
import { runPlacement, runResultWord } from "../domains/dispatch/report-words.js";
import { UNVERIFIABLE_RUN_VERIFICATION } from "../domains/dispatch/run-findings.js";
import type { RunEnvelope } from "../domains/dispatch/types.js";
import type { CanonicalTrustStatus } from "../domains/evidence/trust-status.js";
import { inspectRunTrustStatus, type RunIntegrity } from "../domains/evidence/trust-status.js";
import { mergeFlowRestrictions } from "../domains/safety/information-flow.js";
import { readRunRecord, type SettledRunRecord } from "../domains/telemetry/index.js";
import type { BackgroundShell, BackgroundWork } from "./background-work.js";
import {
	backgroundShellDeadlineNote,
	backgroundShellLabel,
	backgroundShellLiveOutput,
	backgroundShellOutcome,
	formatElapsedSeconds,
	markCollectedShellResult,
	markRunningShellResult,
	renderBackgroundShellResult,
} from "./background-work.js";
import { killBackground } from "./bash.js";
import {
	batchOutcomes,
	earlierFailedAttempts,
	fitBatchResult,
	flowRestrictionsOfRuns,
	resultBoard,
} from "./dispatch-output.js";
import type { MonitorToolDeps } from "./monitor.js";
import type { OperatorMailChannel, ToolInvokeOptions } from "./registry/contract.js";
import { cacheWaitSliceMs, OPERATOR_MAIL_YIELD_TEXT } from "./registry/contract.js";
import { FLOW_RESTRICTIONS_DETAIL } from "./registry/verdicts.js";
import type { ToolResult } from "./tool-spec.js";
import {
	compactAnswer,
	compactEvidenceLabels,
	compactHelperResultLines,
	type FinishedRun,
	runAnswerBudgetBytes,
	runEvidenceLabels,
	runHelperResult,
	workerTextLabel,
	workerTextNonEvidenceNotices,
} from "./worker-evidence.js";

interface DurableRunEvidence {
	/** The run's settled facts and result object, present only when its seal verifies. */
	run: FinishedRun | null;
	integrity: RunIntegrity;
	trustStatus: CanonicalTrustStatus;
	/** Why the record cannot be read as evidence; null when it can. */
	integrityNote: string | null;
	record: SettledRunRecord | null;
}

export function durableRunEvidence(envelope: RunEnvelope | null): DurableRunEvidence {
	let record: RunTelemetryV1 | null = null;
	if (envelope) {
		try {
			record = readRunRecord(pancodeStateDir(), envelope.id);
		} catch {
			record = null;
		}
	}
	const inspection = inspectRunTrustStatus(record, envelope?.endedAt === null);
	const integrity: RunIntegrity = envelope
		? inspection.integrity
		: { state: "unsealed", reason: "run ledger envelope unavailable" };
	const settled = record?.settled ?? null;
	if (!record || !settled || integrity.state !== "verified") {
		const reason = integrity.state === "verified" ? "the run has not settled" : integrity.reason;
		return {
			run: null,
			integrity,
			trustStatus: inspection.status,
			integrityNote:
				integrity.state === "failed"
					? `RUN SEAL FAILED for ${envelope?.id} (${reason}); its settled facts and worker text are untrusted. Worker text is withheld and validation is unknown.`
					: `run_integrity=unavailable reason=${JSON.stringify(reason)}; worker text is unavailable and validation is unknown.`,
			record: null,
		};
	}
	return {
		run: {
			runId: record.row.runId,
			digest: settled.digest,
			facts: settled,
			delivered: record.result?.state === "resolved" ? record.result.value : null,
			assessment: record.assessment,
		},
		integrity,
		trustStatus: inspection.status,
		integrityNote: null,
		record: record as SettledRunRecord,
	};
}

interface CollectRow {
	runId: string;
	assignmentId: string | null;
	attemptRunIds: ReadonlyArray<string>;
	assignmentStatus: AssignmentStatus | null;
	agentId: string;
	run: RunEnvelope | null;
}

interface CollectedRunRow extends CollectRow {
	evidence: DurableRunEvidence;
	state: string;
}

function collectRunLine(row: CollectedRunRow, dispatch: DispatchContract): string[] {
	const ev = row.evidence;
	const answerBytes = ev.run ? runAnswerBudgetBytes(ev.run) : ANSWER_BUDGET_BYTES;
	const notices = [
		...(ev.run?.facts.routeWarnings ?? []).map((m) => `  route_warning ${row.runId}: ${m}`),
		...(ev.run?.facts.notices ?? []).map((n) => `  ${n}`),
	];
	if (ev.run) {
		const helperLines = compactHelperResultLines(ev.run, ev.integrity, answerBytes);
		if (helperLines) return [...helperLines, ...notices];
	}
	const run = row.run;
	const recordRef = ev.run
		? ` record=run:${row.runId}${ev.run.digest ? ` digest=${ev.run.digest.slice(0, 12)}` : ""}`
		: "";
	const assignment =
		row.assignmentId && (row.assignmentId !== row.runId || row.attemptRunIds.length > 1)
			? ` assignment=${row.assignmentId} attempts=${row.attemptRunIds.join(",") || "none"}`
			: "";
	const lines = [
		run
			? `- ${run.id} ${runPlacement(ev.run?.facts ?? run)} state=${row.state === "partial" ? PARTIAL_WORK_LABEL : row.state}${assignment} exit=${run.exitCode ?? "n/a"} tokens=${renderFactField(run.spend.totalTokens)} cost=${renderPricing(run.spend.pricing)}${recordRef}${run.outcomeDetail ? ` detail=${run.outcomeDetail}` : ""}`
			: `- ${row.runId} agent=${row.agentId} state=missing${assignment} (ledger row pruned; its run journal may still exist)`,
		...(ev.run
			? compactEvidenceLabels(runEvidenceLabels(ev.run, ev.integrity, dispatch.agentTraits?.bind(dispatch))).map(
					(l) => `  ${l}`,
				)
			: []),
		...(ev.integrityNote ? [`  ${ev.integrityNote}`] : []),
		...notices,
	];
	const output = ev.run?.delivered?.output ?? null;
	if (output) {
		const qualifier = output.state === "partial" ? " (partial; the run did not complete this message)" : "";
		const trunc = output.truncated ? ` (stored output truncated; full text was ${output.bytes} bytes)` : "";
		lines.push(
			`  ${workerTextLabel(ev.trustStatus, ev.run)}${qualifier}${trunc}`,
			...compactAnswer(output.text, row.runId, answerBytes)
				.split("\n")
				.map((l) => `  ${l}`),
			...(ev.run ? workerTextNonEvidenceNotices(ev.run, ev.trustStatus, output.text).map((n) => `  ${n}`) : []),
		);
	} else if (ev.run) lines.push("  (no assistant text captured)");
	return lines;
}

/** A pruned terminal attempt is missing, never the first attempt's answer under the terminal id. */
export function resolveMonitorRun(dispatch: DispatchContract, id: string, firstRunId = id) {
	const assignment = dispatch.assignments?.getStored(id) ?? null;
	const runId = assignment?.terminalRunId ?? firstRunId;
	return { assignment, runId, run: dispatch.getRun(runId) };
}

function resolveCollectRow(dispatch: DispatchContract, target: DetachedBatchRun): CollectRow {
	const { assignment, runId, run } = resolveMonitorRun(dispatch, target.assignmentId, target.runId);
	return {
		runId,
		assignmentId: assignment?.assignmentId ?? null,
		attemptRunIds: assignment?.attempts ?? [target.runId],
		assignmentStatus: assignment?.status ?? null,
		agentId: run?.agentId ?? target.agentId,
		run,
	};
}

const COLLECTIVE_BATCH_ID = /^([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/(c[1-9][0-9]*)$/;

function collectiveRefForBatch(batchId: string, board: LedgerBoardRef | null): LedgerBoardRef | null {
	if (board !== null) return board;
	const match = COLLECTIVE_BATCH_ID.exec(batchId);
	if (match === null || match[1] === undefined || match[2] === undefined) return null;
	return { ledger: match[1], collective: match[2] };
}

export function readCollectiveView(ref: LedgerBoardRef | null): CollectiveView | null {
	if (ref === null) return null;
	const live = heldLedger(ref.ledger)?.collective(ref.collective);
	if (live !== undefined) return live;
	try {
		return readCollective(ref.ledger, ref.collective) ?? null;
	} catch {
		return null;
	}
}

export function pendingProposalLines(collectiveId: string, proposals: ReadonlyArray<GraphProposalView>): string[] {
	if (proposals.length === 0) return [];
	return [
		`pending graph proposals in collective ${collectiveId} (decide before the collective can close):`,
		...proposals.map(
			(proposal) =>
				`- proposal ${proposal.id} from ${proposal.author}: ${proposal.tasks.map((task) => `${task.key}="${task.title}"`).join(", ")}`,
		),
		`Decide each with gateway(op="call", capability="graph", args={action:"admit_proposal"|"refuse_proposal", target:"${collectiveId}", proposal_id:"<id>"}) or dispatch(collective="${collectiveId}", admit_proposal="<id>", ...).`,
	];
}

export const monitorErr = (message: string): ToolResult => ({ kind: "error", message: `monitor: ${message}` });

export function waitYieldResult(
	action: string,
	stop: { kind: "aborted" | "mail" | "timeout"; waitedMs: number; slicedMs?: number },
	baseOutput: string,
	baseDetails: Record<string, unknown>,
	timeoutNote: string,
): ToolResult {
	if (stop.kind === "aborted") return monitorErr(`${action} aborted`);
	if (stop.kind === "mail")
		return {
			kind: "ok",
			output: baseOutput ? `${baseOutput}\n\n${OPERATOR_MAIL_YIELD_TEXT}` : OPERATOR_MAIL_YIELD_TEXT,
			details: { ...baseDetails, complete: false, timedOut: false, operatorMailPending: true, waitedMs: stop.waitedMs },
		};
	return {
		kind: "ok",
		output: baseOutput ? `${baseOutput}\n\n${timeoutNote}` : timeoutNote,
		details: {
			...baseDetails,
			timedOut: true,
			waitedMs: stop.waitedMs,
			...(stop.slicedMs !== undefined ? { waitSliced: true, waitSliceMs: stop.slicedMs } : {}),
		},
	};
}

/** Shell ids live in memory only (#58), so a resumed conversation can name one that ended with the last PanCode. */
const unknownBackgroundShell = (id: string) =>
	monitorErr(
		`no background command '${id}' here. If this conversation started it, it has ended: PanCode stops its background commands when it exits.`,
	);

function findOwnedShell(
	backgroundWork: BackgroundWork | undefined,
	id: string,
	sessionId: string | null | undefined,
): BackgroundShell | null {
	return backgroundWork?.list(sessionId).find((shell) => shell.id === id && shell.operator !== "private") ?? null;
}

function shellLiveLines(shell: BackgroundShell): string[] {
	const live = backgroundShellLiveOutput(shell);
	if (live?.omittedByPolicy)
		return [`captured ${live.outputBytes} bytes; stdout/stderr omitted by metadata-only policy.`];
	return live?.output.trim() ? [`tail of output:\n${live.output.trimEnd()}`] : [];
}

function shellCollected(shell: BackgroundShell, result: ToolResult, extra: Record<string, unknown>): ToolResult {
	return markCollectedShellResult(
		{
			kind: "ok",
			output: renderBackgroundShellResult(shell, result),
			details: {
				mode: "collect-shell",
				batchId: shell.id,
				complete: true,
				shellCollected: true,
				command: shell.command,
				...(shell.cwd ? { cwd: shell.cwd } : {}),
				...(result.details?.exitCode !== undefined ? { exitCode: result.details.exitCode } : {}),
				...(result.details?.outcome !== undefined ? { outcome: result.details.outcome } : {}),
				...(result.kind === "error" ? { shellFailed: true } : {}),
				...(result.details?.checkExitCode !== undefined ? { checkExitCode: result.details.checkExitCode } : {}),
				...(result.details?.timedOut === true ? { shellTimedOut: true } : {}),
				...(result.details?.aborted === true ? { shellAborted: true } : {}),
				...extra,
			},
		},
		shell,
		result,
	);
}

export async function runShellMonitor(
	work: BackgroundWork | undefined,
	id: string,
	action: string,
	args: Record<string, unknown>,
	options?: ToolInvokeOptions,
): Promise<ToolResult> {
	if (action === "guide")
		return monitorErr(
			`background shell '${id}' has no stdin steering channel; cancel it with monitor(action="cancel", target=${JSON.stringify(id)}) and run a new command.`,
		);
	if (action !== "status" && action !== "peek" && action !== "collect" && action !== "wait" && action !== "cancel")
		return monitorErr(
			`action=${action} applies to worker runs, not background shells (use status, peek, collect, or cancel).`,
		);
	const shell = findOwnedShell(work, id, options?.sessionId ?? null);
	if (!shell || !work) return unknownBackgroundShell(id);
	if (action === "status" || action === "peek") {
		const elapsed = formatElapsedSeconds(Math.max(0, Date.now() - shell.startedAt));
		if (shell.state === "running") {
			return markRunningShellResult(
				{
					kind: "ok",
					output: [
						`${shell.id} running (${backgroundShellLabel(shell.command)}) elapsed=${elapsed}${backgroundShellDeadlineNote(shell)}`,
						...shellLiveLines(shell),
					].join("\n"),
					details: { mode: action, target: id, state: "running", complete: false, command: shell.command },
				},
				shell,
			);
		}
		const body =
			action === "peek" && shell.result
				? `\n${shell.result.modelContext ?? (shell.result.kind === "ok" ? shell.result.output : shell.result.message)}`
				: "";
		return {
			kind: "ok",
			output: `${backgroundShellOutcome(shell)} (${backgroundShellLabel(shell.command)}) elapsed=${elapsed}${body}`,
			details: {
				mode: action,
				target: id,
				state: shell.state,
				complete: true,
				command: shell.command,
				...(shell.result?.details?.exitCode !== undefined ? { exitCode: shell.result.details.exitCode } : {}),
			},
		};
	}
	if (action === "cancel") {
		if (shell.state !== "running")
			return monitorErr(
				`background command '${id}' already finished (${backgroundShellOutcome(shell)}); nothing to cancel`,
			);
		return killBackground([id], { ...options, backgroundWork: work });
	}
	const { timeoutMs, waitSliceMs } = effectiveWaitTimeout(
		args.timeout_ms,
		action === "collect" ? 600_000 : 60_000,
		options?.promptCacheTtlMs,
	);
	return collectBackgroundShell(
		work,
		id,
		timeoutMs,
		options?.signal,
		options?.operatorMail,
		waitSliceMs,
		options?.sessionId ?? null,
	);
}

export type WaitStop =
	| { kind: "settled"; waitedMs: number }
	| { kind: "aborted" | "mail"; waitedMs: number }
	| { kind: "timeout"; waitedMs: number; slicedMs?: number };

export function effectiveWaitTimeout(raw: unknown, fallback: number, cacheTtlMs: number | undefined) {
	const requested =
		typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.min(Math.floor(raw), 600_000) : fallback;
	const slice = cacheWaitSliceMs(cacheTtlMs);
	return slice !== undefined && requested > slice
		? { timeoutMs: slice, waitSliceMs: slice }
		: { timeoutMs: requested, waitSliceMs: undefined };
}

/** Shared bounded wait loop across runs, batches, shells, jobs, peers, and fleet roots. */
export async function waitUntil(input: {
	done: () => boolean | Promise<boolean>;
	timeoutMs: number;
	waitSliceMs?: number;
	signal?: AbortSignal;
	operatorMail?: OperatorMailChannel;
	subscribe?: (wake: () => void) => () => void;
	pollMs?: number;
}): Promise<WaitStop> {
	const startedAt = performance.now();
	const elapsed = () => Math.round(performance.now() - startedAt);
	let rev = 0;
	let wake: (() => void) | null = null;
	let mailWoken = input.operatorMail?.hasPendingSteer() === true;
	const bump = () => {
		rev += 1;
		wake?.();
	};
	const unsubs: Array<() => void> = [];
	try {
		if (input.subscribe) unsubs.push(input.subscribe(bump));
		if (input.operatorMail)
			unsubs.push(
				input.operatorMail.subscribe(() => {
					mailWoken = true;
					bump();
				}),
			);
		for (;;) {
			const seen = rev;
			if (await input.done()) return { kind: "settled", waitedMs: elapsed() };
			if (input.signal?.aborted) return { kind: "aborted", waitedMs: elapsed() };
			if (mailWoken && (input.operatorMail?.hasPendingSteer() ?? true)) return { kind: "mail", waitedMs: elapsed() };
			const ms = elapsed();
			if (ms >= input.timeoutMs)
				return {
					kind: "timeout",
					waitedMs: ms,
					...(input.waitSliceMs !== undefined ? { slicedMs: input.waitSliceMs } : {}),
				};
			if (seen === rev && !input.signal?.aborted) {
				await new Promise<void>((resolve) => {
					const finish = () => {
						clearTimeout(timer);
						input.signal?.removeEventListener("abort", finish);
						wake = null;
						resolve();
					};
					const timer = setTimeout(finish, Math.min(input.pollMs ?? input.timeoutMs - ms, input.timeoutMs - ms));
					wake = finish;
					input.signal?.addEventListener("abort", finish, { once: true });
					if (seen !== rev || input.signal?.aborted) finish();
				});
			}
		}
	} finally {
		for (const u of unsubs) u();
	}
}

export async function collectBackgroundShell(
	backgroundWork: BackgroundWork | undefined,
	batchId: string,
	timeoutMs: number,
	signal: AbortSignal | undefined,
	operatorMail?: OperatorMailChannel,
	waitSliceMs?: number,
	sessionId?: string | null,
): Promise<ToolResult> {
	let shell = findOwnedShell(backgroundWork, batchId, sessionId);
	if (shell === null || backgroundWork === undefined) return unknownBackgroundShell(batchId);
	const stop = await waitUntil({
		done: () => {
			shell = findOwnedShell(backgroundWork, batchId, sessionId);
			return shell === null || shell.state !== "running";
		},
		timeoutMs,
		...(waitSliceMs !== undefined ? { waitSliceMs } : {}),
		...(signal !== undefined ? { signal } : {}),
		...(operatorMail !== undefined ? { operatorMail } : {}),
		subscribe: (wake) =>
			backgroundWork.subscribe((changed, kind) => {
				if (changed.id === batchId && kind !== "started") wake();
			}),
	});
	if (shell === null) return unknownBackgroundShell(batchId);
	if (shell.state === "running" && stop.kind !== "settled") {
		const limit = backgroundShellDeadlineNote(shell);
		const live = waitSliceMs !== undefined ? backgroundShellLiveOutput(shell) : null;
		const elapsedMs = Math.max(stop.waitedMs, Date.now() - shell.startedAt);
		const note =
			waitSliceMs !== undefined
				? [
						`${batchId} is still running (${backgroundShellLabel(shell.command)}) after ${formatElapsedSeconds(elapsedMs)} (${stop.waitedMs}ms waited this slice).`,
						`Waiting yielded at the ${formatElapsedSeconds(waitSliceMs)} cache-TTL wait slice to keep the provider prompt cache warm; the command keeps running normally.${limit}`,
						`Continue waiting or collect its exit code and output with monitor(action="collect", target=${JSON.stringify(batchId)}).`,
						...shellLiveLines(shell),
					].join("\n")
				: `${batchId} is still running (${backgroundShellLabel(shell.command)}); collect again later.${limit}`;
		const res = waitYieldResult(
			"collect",
			stop,
			stop.kind === "mail" ? `${batchId} is still running (${backgroundShellLabel(shell.command)}).${limit}` : "",
			{
				mode: "collect-shell",
				batchId,
				complete: false,
				...(waitSliceMs !== undefined
					? { elapsedMs, state: "running", ...(live ? { outputBytes: live.outputBytes } : {}) }
					: {}),
			},
			note,
		);
		return res.kind === "ok" ? markRunningShellResult(res, shell) : res;
	}
	const result = backgroundWork.collect(batchId);
	return result
		? shellCollected(shell, result, { timedOut: false, waitedMs: stop.waitedMs })
		: unknownBackgroundShell(batchId);
}

export async function collectRuns(
	deps: MonitorToolDeps,
	batchId: string,
	runIds: ReadonlyArray<string>,
	ownership: DispatchOwnership,
	preparing?: AbortSignal,
): Promise<ToolResult> {
	let targets: ReadonlyArray<DetachedBatchRun>;
	let batchScope: string | undefined;
	let ledgerBoard: LedgerBoardRef | null = null;
	let collectiveRef: LedgerBoardRef | null = null;
	if (batchId.length > 0) {
		const record = deps.dispatch.detached?.get(batchId);
		if (!deps.dispatch.detached) return monitorErr("no detached batch records are available in this context");
		if (!record) return monitorErr(`unknown batch '${batchId}'`);
		if (!ownership.collectsBatch(record))
			return monitorErr(
				ownership.inherits(record)
					? `batch '${batchId}' was already collected by another session in this session's fork lineage; its results went there`
					: `batch '${batchId}' belongs to another session; only the session that dispatched it can collect it`,
			);
		ledgerBoard = record.board ?? null;
		collectiveRef = collectiveRefForBatch(record.id, ledgerBoard);
		targets = record.runs;
		const by =
			record.collectedBy && record.collectedBy !== ownership.owner.sessionId ? ` by session ${record.collectedBy}` : "";
		batchScope = `batch ${batchId}${record.collectedAt !== null ? ` (already collected${by})` : ""}`;
	} else {
		targets = runIds.map((runId) => ({ runId, assignmentId: runId, agentId: "unknown" }));
	}
	const byRun = new Map<string, CollectRow>();
	for (const target of targets) {
		const row = resolveCollectRow(deps.dispatch, target);
		if (!batchId) {
			const original = target.runId !== row.runId ? deps.dispatch.getRun(target.runId) : null;
			if ((original && !ownership.readsRun(original)) || (row.run && !ownership.readsRun(row.run)))
				return monitorErr(`run '${target.runId}' belongs to another session; collect only runs this session dispatched`);
		}
		// An assignment and its retry can name one answer. Check every alias before folding it into the first slot.
		const key = row.assignmentStatus === "running" ? (row.assignmentId ?? row.runId) : row.runId;
		const prior = byRun.get(key);
		if (!prior || (prior.assignmentId === null && row.assignmentId !== null)) byRun.set(key, row);
	}
	const rows = [...byRun.values()];
	const scope = batchScope ?? `${rows.length} run(s)`;
	const collectiveView = readCollectiveView(collectiveRef);
	const openProposals = collectiveView && !collectiveView.close ? pendingGraphProposals(collectiveView) : [];
	const liveCollective = collectiveRef
		? (deps.dispatch.collectives?.get(`${collectiveRef.ledger}:${collectiveRef.collective}`) ?? null)
		: null;
	const pendingTasks =
		collectiveView && !collectiveView.close && liveCollective
			? collectiveView.tasks.filter(
					(t) => t.state === "pending" || t.state === "ready" || t.state === "assigned" || t.state === "running",
				)
			: [];
	const pending = rows.filter((r) =>
		r.assignmentStatus === null ? r.run !== null && !runRecordEnded(r.run) : r.assignmentStatus === "running",
	);
	if (pending.length || openProposals.length || pendingTasks.length) {
		const reasons = [
			...(pending.length ? [`${pending.length} of ${rows.length} run(s) still in flight`] : []),
			...(pendingTasks.length ? [`${pendingTasks.length} collective task(s) still pending`] : []),
			...(openProposals.length ? [`${openProposals.length} graph proposal(s) awaiting decision`] : []),
		];
		const lines = [
			`collect pending: ${reasons.join(", ")} for ${scope}`,
			...pending.map(
				(r) =>
					`- ${r.assignmentId ?? r.runId} ${r.run ? runPlacement(r.run) : "placement unavailable"} state=${r.assignmentStatus ?? runResultWord(r.run)}`,
			),
			...(collectiveRef && openProposals.length
				? ["", ...pendingProposalLines(collectiveRef.collective, openProposals)]
				: []),
		];
		return {
			kind: "ok",
			output: lines.join("\n"),
			details: {
				mode: "collect",
				...(batchId ? { batchId } : {}),
				...(collectiveRef ? { collective: collectiveRef.collective } : {}),
				complete: false,
				pendingCount: pending.length,
				runCount: rows.length,
				pendingRunIds: pending.map((r) => r.assignmentId ?? r.runId),
				...(pendingTasks.length ? { pendingTaskIds: pendingTasks.map((t) => t.id) } : {}),
				...(openProposals.length
					? { pendingProposals: openProposals.map((p) => ({ id: p.id, author: p.author, tasks: p.tasks })) }
					: {}),
			},
		};
	}
	const collectedRows = rows.map((r) => ({
		...r,
		state: runResultWord(r.run),
		evidence: durableRunEvidence(r.run),
		failedAttempts: earlierFailedAttempts((id) => deps.dispatch.getRun(id), r.run?.lineage),
	}));
	const board = ledgerBoard
		? resultBoard(deps.dispatch, ledgerBoard, new Map(collectedRows.map((row) => [row.runId, row.evidence.record])))
		: null;
	const outcomes = batchOutcomes(collectedRows);
	const head = [`collect complete for ${scope}: ${outcomes.text}`, ...outcomes.attempts];
	const blocks = collectedRows.map((r) => ({
		runId: r.runId,
		outcome: r.state,
		answered: (r.evidence.run?.delivered?.output?.text ?? "").length > 0,
		lines: collectRunLine(r, deps.dispatch),
	}));
	let output = fitBatchResult(head.join("\n"), blocks, BATCH_RESULT_BYTES, board);
	let collected = false;
	if (batchId.length > 0) {
		const sessionId = ownership.owner.sessionId;
		const marked = await deps.dispatch.detached?.markCollected(batchId, sessionId, preparing).catch((error: unknown) => {
			if (preparing) throw error;
			return null;
		});
		if (preparing) {
			if (marked?.pendingCollector !== sessionId && marked?.pendingCollector !== null)
				return monitorErr(`batch '${batchId}' could not be reserved for this session`);
		} else {
			collected = marked?.collectedAt != null;
			if (!collected)
				output += "\n\nnote: the batch record could not be marked collected; it stays open for a later collect.";
		}
	}
	const carried = mergeFlowRestrictions(
		flowRestrictionsOfRuns(collectedRows.map((row) => row.evidence.run?.facts.flowRestrictions ?? null)),
		...(ledgerBoard ? agentLedgerFlows(ledgerBoard) : []),
	);
	return {
		kind: "ok",
		output,
		details: {
			mode: "collect",
			...(carried ? { [FLOW_RESTRICTIONS_DETAIL]: carried } : {}),
			...(batchId ? { batchId, collected } : {}),
			...(board ? { agentLedgerBoard: board } : {}),
			complete: true,
			...outcomes.details,
			runs: collectedRows.map((row) => {
				const ev = row.evidence.run;
				const out = ev?.delivered?.output ?? null;
				const helper = ev ? runHelperResult(ev, row.evidence.integrity) : null;
				const placement = ev?.delivered?.worktree
					? { mode: "worktree" as const, ...ev.delivered.worktree }
					: ev?.delivered?.checkoutChanges
						? {
								mode: "current" as const,
								cwd: ev.delivered.checkoutChanges.cwd ?? null,
								changedPaths: ev.delivered.checkoutChanges.changedPaths ?? [],
							}
						: undefined;
				return {
					...(helper ? { helperResult: helper } : {}),
					runId: row.runId,
					...(row.assignmentId
						? {
								assignmentId: row.assignmentId,
								assignmentStatus: row.assignmentStatus,
								attemptRunIds: [...row.attemptRunIds],
								terminalRunId: row.runId,
							}
						: {}),
					agentId: row.agentId,
					state: row.state,
					...(row.run?.outcomeCode ? { outcomeCode: row.run.outcomeCode } : {}),
					...(row.state !== "succeeded" ? { outcome: row.run?.outcome ?? row.state } : {}),
					exitCode: row.run?.exitCode ?? null,
					runIntegrity: row.evidence.integrity,
					trustStatus: row.evidence.trustStatus,
					evidenceVerification: ev?.facts.verification ?? UNVERIFIABLE_RUN_VERIFICATION,
					hostVerification: ev?.facts.hostVerification ?? null,
					context: ev?.facts.context ?? null,
					...(placement ? { placement } : {}),
					...(out ? { output: { state: out.state, bytes: out.bytes, truncated: out.truncated } } : {}),
				};
			}),
		},
	};
}
