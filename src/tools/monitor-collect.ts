// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { join } from "node:path";
import type { RunTelemetryV1 } from "../core/telemetry/dto.js";
import { telemetryObjectsDirectory, telemetryRunDirectory } from "../core/telemetry/paths.js";
import { renderFactField, renderPricing } from "../core/telemetry/render.js";
import { deriveTurnEndLabel, type TurnEnd } from "../core/turn-end.js";
import { isRecord } from "../core/type-guards.js";
import {
	isPartialWorkOutcomeCode,
	PARTIAL_WORK_LABEL,
	PARTIAL_WORK_SHORT_LABEL,
	runRecordEnded,
	runRecordWord,
} from "../core/views/run-lifecycle.js";
import { pancodeStateDir } from "../core/xdg.js";
import {
	type CollectiveView,
	foldLedger,
	type GraphProposalView,
	heldLedger,
	type MailTaskView,
	pendingGraphProposals,
	readLedgerSource,
} from "../domains/agentives/index.js";
import {
	agentLedgerFlows,
	type LedgerBoardRef,
	projectReceiptFindings,
	renderAgentLedgerSection,
	runOnBoard,
} from "../domains/dispatch/agent-ledger.js";
import type { AssignmentStatus } from "../domains/dispatch/assignment.js";
import type { DispatchContract } from "../domains/dispatch/contract.js";
import { ANSWER_BUDGET_BYTES, BATCH_RESULT_BYTES } from "../domains/dispatch/handback.js";
import type { DispatchOwnership } from "../domains/dispatch/ownership.js";
import { UNVERIFIABLE_RUN_VERIFICATION } from "../domains/dispatch/run-findings.js";
import type { RunEnvelope } from "../domains/dispatch/types.js";
import type { CanonicalTrustStatus } from "../domains/evidence/trust-status.js";
import { inspectRunTrustStatus, type RunIntegrity } from "../domains/evidence/trust-status.js";
import { mergeFlowRestrictions } from "../domains/safety/information-flow.js";
import { readRunRecord, readVerifiedRun } from "../domains/telemetry/index.js";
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
import {
	earlierFailedAttempts,
	fitBatchResult,
	flowRestrictionsOfRuns,
	recoveredAttemptLines,
} from "./dispatch-output.js";
import type { MonitorToolDeps } from "./monitor.js";
import type { OperatorMailChannel, ToolInvokeOptions } from "./registry/contract.js";
import { cacheWaitSliceMs, OPERATOR_MAIL_YIELD_TEXT } from "./registry/contract.js";
import { FLOW_RESTRICTIONS_DETAIL } from "./registry/verdicts.js";
import type { ToolResult } from "./tool-spec.js";
import {
	compactAnswer,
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
	integrityFailure: boolean;
	/** The result object's file in the run scope, which holds the full captured answer. */
	resultPath: string | null;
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
			integrityNote: `run record unavailable as evidence: ${reason}; worker text is ${integrity.state === "failed" ? "withheld as untrusted" : "unavailable"} and validation is unknown.`,
			integrityFailure: integrity.state === "failed",
			resultPath: null,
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
		integrityFailure: false,
		resultPath: join(
			telemetryObjectsDirectory(telemetryRunDirectory(pancodeStateDir(), record.row.runId)),
			`${settled.result.id}.json`,
		),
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

const rowState = (row: CollectRow) =>
	!row.run
		? "missing"
		: isPartialWorkOutcomeCode(row.run.outcomeCode)
			? PARTIAL_WORK_SHORT_LABEL
			: runRecordWord(row.run);

interface CollectedRunRow extends CollectRow {
	evidence: DurableRunEvidence;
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
	const lines = [
		...(row.assignmentId
			? [
					`- assignment=${row.assignmentId} status=${row.assignmentStatus ?? "unknown"} terminal=${row.runId}`,
					`  attempts=${row.attemptRunIds.join(",") || "none"}`,
				]
			: []),
		run
			? `- ${run.id} agent=${run.agentId} state=${isPartialWorkOutcomeCode(run.outcomeCode) ? `${PARTIAL_WORK_SHORT_LABEL} (${PARTIAL_WORK_LABEL})` : runRecordWord(run)} host=${run.host?.id ?? "local"} exit=${run.exitCode ?? "n/a"} tokens=${renderFactField(run.spend.totalTokens)} cost=${renderPricing(run.spend.pricing)}${recordRef}${run.outcomeDetail ? ` detail=${run.outcomeDetail}` : ""}`
			: `- ${row.runId} agent=${row.agentId} state=missing (ledger row pruned; its run journal may still exist)`,
		...(ev.run
			? runEvidenceLabels(ev.run, ev.integrity, dispatch.agentTraits?.bind(dispatch)).map((l) => `  ${l}`)
			: [
					ev.integrityFailure
						? `  RUN SEAL FAILED for ${row.runId} (${ev.integrity.state === "verified" ? "no settled record" : ev.integrity.reason}); its settled facts and worker text are untrusted.`
						: `  run_integrity=unavailable reason=${JSON.stringify(ev.integrity.state === "verified" ? "no settled record" : ev.integrity.reason)}`,
				]),
		...(ev.integrityNote ? [`  ${ev.integrityNote}`] : []),
		...notices,
		`  ${workerTextLabel(ev.trustStatus, ev.run)}`,
	];
	const output = ev.run?.delivered?.output ?? null;
	if (output) {
		const qualifier = output.state === "partial" ? " (partial; the run did not complete this message)" : "";
		const trunc = output.truncated ? ` (stored output truncated; full text was ${output.bytes} bytes)` : "";
		lines.push(
			`  agent output${qualifier}${trunc}:`,
			...compactAnswer(output.text, row.runId, answerBytes)
				.split("\n")
				.map((l) => `  ${l}`),
			...(ev.run ? workerTextNonEvidenceNotices(ev.run, ev.trustStatus, output.text).map((n) => `  ${n}`) : []),
		);
	} else if (ev.run) lines.push("  (no assistant text captured)");
	return lines;
}

function resolveCollectRow(deps: MonitorToolDeps, originalRunId: string, agentId: string): CollectRow {
	const original = deps.dispatch.getRun(originalRunId);
	const assignment = deps.dispatch.assignments?.getStored(originalRunId) ?? null;
	const runId = assignment?.terminalRunId ?? originalRunId;
	const run = deps.dispatch.getRun(runId) ?? original;
	return {
		runId,
		assignmentId: assignment?.assignmentId ?? null,
		attemptRunIds: assignment?.attempts ?? [originalRunId],
		assignmentStatus: assignment?.status ?? null,
		agentId: run?.agentId ?? agentId,
		run,
	};
}

export const COLLECTIVE_BATCH_ID = /^([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/(c[1-9][0-9]*)$/;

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
		const source = readLedgerSource(ref.ledger);
		if (source.entries.length === 0) return null;
		return foldLedger(source.entries).collectives.find((candidate) => candidate.id === ref.collective) ?? null;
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

/** One-line canonical reference to a settled TurnEnd record, shared by peer receipts and monitor collection. */
export function formatTurnEndRef(end: TurnEnd): string {
	const parts = [
		`turn_end=${end.id}`,
		`label=${deriveTurnEndLabel(end)}`,
		`terminal=${end.terminal.kind}${end.terminal.cause ? `(${end.terminal.cause})` : ""}`,
		`verdict=${end.assessment.verdict}`,
		end.reply.kind === "ref" ? `reply=${end.reply.turnId}` : `reply=none(${end.reply.reason})`,
	];
	if (end.effects.kind === "paths" && end.effects.paths?.length) {
		const shown = end.effects.paths.slice(0, 8);
		parts.push(
			`changed=${JSON.stringify(shown)}${end.effects.paths.length > 8 ? `(+${end.effects.paths.length - 8} more)` : ""}`,
		);
	} else if (end.effects.kind === "unknown") parts.push("changed=unknown");
	if (end.assessment.facts.length > 0) parts.push(`facts=${end.assessment.facts.join(",")}`);
	return parts.join(" ");
}

/** Read a local peer session's latest settled TurnEnd record, or null when unavailable. */
export async function readPeerTurnEnd(peerSessionId: string): Promise<TurnEnd | null> {
	try {
		const { readSessionEntriesForId } = await import("../domains/session/index.js");
		const loaded = await readSessionEntriesForId(pancodeStateDir(), peerSessionId);
		if (loaded.missing) return null;
		for (let i = loaded.entries.length - 1; i >= 0; i -= 1) {
			const entry = loaded.entries[i];
			if (entry?.kind !== "custom" || entry.customType !== "turnOutcome" || !isRecord(entry.data)) continue;
			const turnEnd = entry.data.turnEnd;
			if (isRecord(turnEnd) && typeof turnEnd.id === "string") return turnEnd as unknown as TurnEnd;
		}
		return null;
	} catch {
		// Unreadable or remote peer ledger: fall back to the receipt's own fields.
		return null;
	}
}

/** Canonical collected line(s) for a peer task receipt, referencing TurnEnd without paraphrasing it. */
export function formatPeerTaskReceipt(task: MailTaskView, turnEnd: TurnEnd | null): string[] {
	const hasTurnEndInNote = task.note?.includes("turn_end=") === true;
	const ref = !hasTurnEndInNote && turnEnd !== null ? ` ${formatTurnEndRef(turnEnd)}` : "";
	const lines = [`- task ${task.taskId} target=${task.assignee} state=${task.state}${ref}`];
	if (task.note !== undefined && task.note.trim().length > 0) lines.push(`  receipt: ${task.note}`);
	return lines;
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
	sessionId: string | undefined,
): BackgroundShell | null {
	if (backgroundWork === undefined) return null;
	const visible = sessionId === undefined ? backgroundWork.list() : backgroundWork.list(sessionId);
	return visible.find((shell) => shell.id === id && shell.operator !== "private") ?? null;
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
	const shell = findOwnedShell(work, id, options?.sessionId);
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
		work.stop(id, "canceled through monitor by the owning session");
		const settled = await work.wait(id, 10_000, options?.signal);
		const result = settled && settled.state !== "running" ? work.collect(id) : null;
		return settled && result
			? shellCollected(settled, result, { action: "cancel", target: id, shellAborted: true })
			: {
					kind: "ok",
					output: `cancellation signalled for ${id}; collect with monitor(action="collect", target=${JSON.stringify(id)}) once it exits.`,
					details: { action: "cancel", target: id, complete: false },
				};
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
		options?.sessionId,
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
	sessionId?: string,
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
	let rows: CollectRow[];
	let scope: string;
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
		rows = record.runs.map((e) => resolveCollectRow(deps, e.assignmentId, e.agentId));
		const by =
			record.collectedBy && record.collectedBy !== ownership.owner.sessionId ? ` by session ${record.collectedBy}` : "";
		scope = `batch ${batchId}${record.collectedAt !== null ? ` (already collected${by})` : ""}`;
	} else {
		rows = runIds.map((id) => resolveCollectRow(deps, id, "unknown"));
		const foreign = rows.find((row) => row.run !== null && !ownership.readsRun(row.run));
		if (foreign)
			return monitorErr(
				`run '${foreign.assignmentId ?? foreign.runId}' belongs to another session; collect only runs this session dispatched`,
			);
		scope = `${rows.length} run(s)`;
	}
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
			...rows.map((r) => `- ${r.assignmentId ?? r.runId} agent=${r.agentId} state=${r.assignmentStatus ?? rowState(r)}`),
			...(collectiveRef && openProposals.length
				? ["", ...pendingProposalLines(collectiveRef.collective, openProposals)]
				: []),
			"",
			openProposals.length
				? "Collect again after deciding pending proposals and waiting for any added tasks to settle."
				: 'Collect again to keep waiting, or block on a single run with action="wait".',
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
	const failed = rows.filter((r) => r.run?.exitCode !== 0 || (r.run.outcome != null && r.run.outcome !== "succeeded"));
	const missing = rows.filter((r) => !r.run);
	const partial = failed.filter((r) => isPartialWorkOutcomeCode(r.run?.outcomeCode));
	const ledgerRuns = ledgerBoard ? deps.dispatch.listRuns().filter((r) => runOnBoard(r, ledgerBoard)) : [];
	const settledRuns = new Map(ledgerRuns.map((r) => [r.id, readVerifiedRun(pancodeStateDir(), r.id)]));
	const board = ledgerBoard
		? renderAgentLedgerSection(
				ledgerBoard,
				projectReceiptFindings(ledgerRuns, (r) => settledRuns.get(r.id) ?? null),
			)
		: null;
	const collectedRows: CollectedRunRow[] = rows.map((r) => ({ ...r, evidence: durableRunEvidence(r.run) }));
	const failedAttempts = rows.flatMap((r) =>
		r.run
			? earlierFailedAttempts((id) => deps.dispatch.getRun(id), r.run.lineage).map((p) => ({ ...p, recoveredBy: r.runId }))
			: [],
	);
	const recoveredCount = new Set(failedAttempts.map((e) => e.recoveredBy)).size;
	const head = [
		`collect complete for ${scope}: total=${rows.length} failed=${failed.length - partial.length}${partial.length ? ` partial=${partial.length}` : ""}${missing.length ? ` missing=${missing.length}` : ""}${recoveredCount ? ` recovered=${recoveredCount}` : ""}`,
		`runs: ${rows.map((r) => `${r.runId}=${rowState(r)}`).join(" ")}`,
		...rows.flatMap((r) =>
			recoveredAttemptLines(
				r.runId,
				failedAttempts.filter((e) => e.recoveredBy === r.runId),
			),
		),
	];
	const blocks = collectedRows.map((r) => ({
		runId: r.runId,
		outcome: rowState(r),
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
			runCount: rows.length,
			failedCount: failed.length - partial.length,
			partialCount: partial.length,
			...(recoveredCount ? { recoveredCount, failedAttempts } : {}),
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
					state: rowState(row),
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
