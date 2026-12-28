// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { MONITOR_ACTION_POLICY } from "../core/builtin-tools.js";
import {
	cloneRunToolBudgetEnvelope,
	formatBudgetPolicy,
	formatBudgetReasons,
	formatBudgetRequest,
	formatEffectiveBudget,
} from "../core/run-budget-envelope.js";
import { renderFactField, renderPricing } from "../core/telemetry/render.js";
import {
	isPartialWorkOutcomeCode,
	PARTIAL_WORK_LABEL,
	PARTIAL_WORK_SHORT_LABEL,
	runRecordEnded,
	runRecordWord,
} from "../core/views/run-lifecycle.js";
import { pancodeStateDir } from "../core/xdg.js";
import {
	collectiveGrants,
	heldLedger,
	type MailTaskView,
	mailHost,
	pendingGrants,
	pendingGraphProposals,
} from "../domains/agentives/index.js";
import type { AbortReason, DispatchContract } from "../domains/dispatch/contract.js";
import { isFleetRootId } from "../domains/dispatch/fleet-root-record.js";
import type { FleetRunLauncher } from "../domains/dispatch/fleet-run-launcher.js";
import { shownAnswerBytes } from "../domains/dispatch/handback.js";
import { editableCollective } from "../domains/dispatch/live-collectives.js";
import {
	type DispatchOwnership,
	dispatchOwnerOf,
	dispatchOwnership,
	owningSessionPhrase,
} from "../domains/dispatch/ownership.js";
import type { RunEnvelope } from "../domains/dispatch/types.js";
import { summarizeTrustStatus, trustStateWord } from "../domains/evidence/trust-projection.js";
import { inspectRunTrustStatus } from "../domains/evidence/trust-status.js";
import { readRunRecord } from "../domains/telemetry/index.js";
import type { AutonomyLevel } from "../lib/autonomy/autonomy.js";
import { addressedWorker, TASK_TERMINAL_STATES } from "../lib/mailbox/envelope.js";
import type { BackgroundWork } from "./background-work.js";
import { BACKGROUND_SHELL_PREFIX, backgroundShellDeadlineNote, backgroundShellLabel } from "./background-work.js";
import type { BuiltinToolSurface } from "./builtin-tool-catalog.js";
import type { DispatchRunEventRegistry } from "./dispatch-run-events.js";
import {
	collectiveRequestsAwaitingMain,
	grantRequestLines,
	pendingRequestsFor,
	requestsAwaitingMain,
} from "./grant-request-text.js";
import type { JobOperations } from "./job-types.js";
import {
	COLLECTIVE_BATCH_ID,
	collectRuns,
	durableRunEvidence,
	effectiveWaitTimeout,
	monitorErr as err,
	formatPeerTaskReceipt,
	formatTurnEndRef,
	pendingProposalLines,
	readCollectiveView,
	readPeerTurnEnd,
	runShellMonitor,
	waitUntil,
	waitYieldResult,
} from "./monitor-collect.js";
import { monitorFleetRoot } from "./monitor-fleet.js";
import { listJobMonitor, runJobMonitor } from "./monitor-jobs.js";
import { monitorToolSurface } from "./monitor-surface.js";
import type { OperatorMailChannel, ToolInvokeOptions } from "./registry/contract.js";
import type { ToolResult } from "./tool-spec.js";
import { truncateUtf8 } from "./truncate-utf8.js";
import type { FinishedRun } from "./worker-evidence.js";

const LIST_LIMIT = 20;
const PEEK_MAX_BYTES = 8 * 1024;
const RECORD_MAX_BYTES = 14 * 1024;
const WAIT_DEFAULT_TIMEOUT_MS = 60_000;
const COLLECT_DEFAULT_TIMEOUT_MS = 10 * 60_000;
const MONITOR_CANCEL: AbortReason = { cause: "steer", detail: "canceled through monitor by the dispatching session" };

export interface MonitorToolDeps {
	dispatch: DispatchContract;
	runEvents?: Pick<DispatchRunEventRegistry, "eventTail">;
	jobs?: JobOperations;
	fleetRuns?: Pick<FleetRunLauncher, "markCollected">;
	backgroundWork?: BackgroundWork;
	getAutonomy?: () => AutonomyLevel;
	getOperatorAutonomy?: () => AutonomyLevel;
}

function subscribeDispatch(dispatch: DispatchContract, batchId?: string): (wake: () => void) => () => void {
	return (wake) => {
		const unsubs: Array<() => void> = [];
		if (dispatch.subscribeChanges) unsubs.push(dispatch.subscribeChanges(wake));
		if (dispatch.grants) unsubs.push(dispatch.grants.onPending(wake));
		const ledgerId = batchId && dispatch.collectives?.get(batchId)?.ledgerId;
		const ledger = ledgerId && heldLedger(ledgerId);
		if (ledger) unsubs.push(ledger.onAppend(wake));
		return () => {
			for (const u of unsubs) u();
		};
	};
}

function runLine(run: RunEnvelope): string {
	const state = isPartialWorkOutcomeCode(run.outcomeCode) ? PARTIAL_WORK_SHORT_LABEL : runRecordWord(run);
	return `- ${run.id} agent=${run.agentId} state=${state} host=${run.host?.id ?? "local"} started=${run.startedAt} tokens=${renderFactField(run.spend.totalTokens)}`;
}

function ownershipFor(deps: MonitorToolDeps, options: ToolInvokeOptions | undefined): DispatchOwnership {
	return dispatchOwnership(dispatchOwnerOf(deps.dispatch, options?.sessionId));
}

function unseenRunError(ownership: DispatchOwnership, requestedId: string, run: RunEnvelope | null): ToolResult | null {
	return run === null || ownership.seesRun(run)
		? null
		: err(`run '${requestedId}' belongs to another project; only sessions in that project can inspect it`);
}

function listRuns(deps: MonitorToolDeps, options: ToolInvokeOptions | undefined): ToolResult {
	let runs: ReadonlyArray<RunEnvelope>;
	try {
		runs = deps.dispatch.listRuns();
	} catch (error) {
		return err(error instanceof Error ? error.message : String(error));
	}
	const ownership = ownershipFor(deps, options);
	const scoped = runs.filter((run) => ownership.readsRun(run));
	const shown = scoped.slice(0, LIST_LIMIT);
	if (!shown.length)
		return {
			kind: "ok",
			output: "No dispatched runs recorded for this session.",
			details: { mode: "list", runCount: 0 },
		};
	return {
		kind: "ok",
		output: [
			`dispatched runs (this session, newest first, ${shown.length} of ${scoped.length}):`,
			...shown.map(runLine),
			"",
			'Use monitor(target=<id>) for state, action="peek" for recent output, action="record" for the settled run record.',
		].join("\n"),
		details: {
			mode: "list",
			runCount: scoped.length,
			runs: shown.map((r) => ({ runId: r.id, agentId: r.agentId, state: runRecordWord(r) })),
		},
	};
}

function runStatus(deps: MonitorToolDeps, runId: string, ownership: DispatchOwnership): ToolResult {
	const requested = deps.dispatch.getRun(runId);
	const assignment = deps.dispatch.assignments?.getStored(runId) ?? null;
	const rootRunId = assignment?.assignmentId ?? requested?.lineage?.rootRunId ?? runId;
	const run = deps.dispatch.getRun(assignment?.terminalRunId ?? runId) ?? requested;
	if (!run && !assignment) return err(`unknown run or assignment '${runId}'`);
	if (!run) return err(`assignment '${runId}' has no available attempt`);
	const unseen = unseenRunError(ownership, runId, run);
	if (unseen) return unseen;
	const live =
		deps.dispatch
			.snapshot()
			.running.find(
				(e) => (deps.dispatch.assignments?.getStored(e.runId)?.assignmentId ?? e.lineage.rootRunId) === rootRunId,
			) ?? null;
	const reroutes = run.reroutes?.length
		? ` reroutes=${run.reroutes.map((h) => `${h.fromHost}>${h.toHost}`).join(",")}`
		: "";
	const budget = cloneRunToolBudgetEnvelope(run.budget);
	const pendingPermissions = pendingRequestsFor(deps.dispatch, [run.id, rootRunId]);
	const evidence = runRecordEnded(run) ? durableRunEvidence(run) : null;
	const trust = evidence ? summarizeTrustStatus(evidence.trustStatus) : null;
	const council =
		run.council !== undefined || run.gate?.role === "synthesis"
			? {
					role: run.gate?.role === "synthesis" ? "synthesis" : "member",
					group: run.council?.group ?? run.gate?.group ?? null,
					...(run.council ? { label: run.council.label, round: run.council.round } : {}),
				}
			: undefined;
	const lines = [
		...(assignment
			? [
					`assignment ${assignment.assignmentId} status=${assignment.status} terminal=${assignment.terminalRunId ?? "pending"}`,
					`attempts: ${assignment.attempts.join(", ") || "none finalized"}`,
				]
			: []),
		`run ${run.id} (${run.agentId})`,
		`state: ${runRecordWord(run)}${isPartialWorkOutcomeCode(run.outcomeCode) ? ` (${PARTIAL_WORK_LABEL})` : ""}${run.outcomeDetail ? ` detail=${run.outcomeDetail}` : ""}`,
		`connection=${run.connectionId} model=${run.wireModelId} runtime=${run.runtimeKind} host=${run.host?.id ?? "local"}${reroutes}`,
		`started=${run.startedAt} ended=${run.endedAt ?? "n/a"} exit=${run.exitCode ?? "n/a"}`,
		`tokens=${renderFactField(run.spend.totalTokens)} cost=${renderPricing(run.spend.pricing)}`,
		...(council
			? [
					`council: role=${council.role} group=${council.group ?? "unknown"}${council.label ? ` label=${council.label}` : ""}`,
				]
			: []),
		...(budget
			? [
					`recipe policy: ${formatBudgetPolicy(budget)}`,
					`requested envelope: ${formatBudgetRequest(budget)}`,
					`effective envelope: ${formatEffectiveBudget(budget)}`,
					`clamp or escalation reason: ${formatBudgetReasons(budget)}`,
				]
			: []),
		...(live
			? [
					`live: phase=${live.outcomePhase} heartbeat=${live.heartbeat} elapsed=${Math.round(live.elapsedMs / 1000)}s tokens=${renderFactField(live.spend.totalTokens)}`,
				]
			: []),
		...(pendingPermissions.length
			? ["pending permission requests:", ...pendingPermissions.flatMap(grantRequestLines)]
			: []),
		...(evidence?.run
			? [`record=run:${run.id}${evidence.run.digest ? ` digest=${evidence.run.digest.slice(0, 12)}` : ""}`]
			: []),
		...(trust
			? [`quality: ${trustStateWord("validationGrounding", trust.axes.validationGrounding)}`, `trust: ${trust.text}`]
			: []),
	];
	return {
		kind: "ok",
		output: lines.join("\n"),
		details: {
			mode: "status",
			...(trust ? { trust } : {}),
			...(assignment
				? {
						assignmentId: assignment.assignmentId,
						assignmentStatus: assignment.status,
						attemptRunIds: [...assignment.attempts],
						terminalRunId: assignment.terminalRunId,
					}
				: {}),
			runId: run.id,
			agentId: run.agentId,
			status: runRecordWord(run),
			outcome: run.outcome ?? null,
			exitCode: run.exitCode,
			spend: run.spend,
			budget: run.budget ?? null,
			...(council ? { council } : {}),
			running: live !== null,
			...(pendingPermissions.length ? { pendingPermissions: pendingPermissions.map((v) => ({ ...v })) } : {}),
		},
	};
}

function runPeek(deps: MonitorToolDeps, runId: string, ownership: DispatchOwnership): ToolResult {
	const run = deps.dispatch.getRun(runId);
	const unseen = unseenRunError(ownership, runId, run);
	if (unseen) return unseen;
	const tail = deps.runEvents?.eventTail(runId) ?? null;
	if (!tail?.entries.length) {
		if (!run) return err(`unknown run '${runId}'`);
		return {
			kind: "ok",
			output: `No buffered events for run ${runId} in this process. Use action="record" for the settled run record or action="status" for run state.`,
			details: { mode: "peek", runId, eventCount: 0 },
		};
	}
	const rendered = tail.entries.map((e) => `${e.at} ${e.type}${e.detail ? `: ${e.detail}` : ""}`);
	let body = rendered.join("\n");
	let dropped = 0;
	while (Buffer.byteLength(body, "utf8") > PEEK_MAX_BYTES && dropped < rendered.length - 1)
		body = rendered.slice(++dropped).join("\n");
	return {
		kind: "ok",
		output: `recent events for run ${runId} (${tail.agentId}), newest last${dropped > 0 ? `, ${dropped} older omitted` : ""}:\n${body}`,
		details: { mode: "peek", runId, eventCount: tail.entries.length, omitted: dropped },
	};
}

const TOOLS_MAX_CALL_LINES = 60;
const TOOLS_MAX_BYTES = 8 * 1024;
const TOOL_CALL_EVENT_TYPES: ReadonlySet<string> = new Set([
	"pancode_tool_finish",
	"pancode_permission_resolved",
	"pancode_permission_escalated",
]);

function settledToolLines(facts: FinishedRun["facts"]): string[] {
	const a = facts.toolActivity;
	const lines = [
		a
			? `  totals: calls=${a.calls} succeeded=${a.succeeded} failed=${a.failed} blocked=${a.blocked}${(a.withheld ?? 0) > 0 ? ` withheld=${a.withheld}` : ""} mutating_succeeded=${a.mutatingSucceeded}`
			: `  totals: calls=${facts.toolCalls}`,
		...facts.tools.map(
			(s) =>
				`  ${s.tool}: count=${s.calls} ok=${s.ok} errors=${s.errors} blocked=${s.blocked}${(s.withheld ?? 0) > 0 ? ` withheld=${s.withheld}` : ""}`,
		),
	];
	for (const x of [
		...facts.blockedAttempts,
		...(facts.guardBlockedAttempts ?? []),
		...(facts.permissionRequestedAttempts ?? []),
	])
		lines.push(
			[
				`  blocked: ${x.tool}`,
				x.actionClass ? `class=${x.actionClass}` : "",
				x.ruleId ? `rule=${x.ruleId}` : "",
				x.reasonCode ? `reason_code=${x.reasonCode}` : "",
			]
				.filter(Boolean)
				.join(" "),
		);
	return lines;
}

function runTools(deps: MonitorToolDeps, runId: string, ownership: DispatchOwnership): ToolResult {
	const requested = deps.dispatch.getRun(runId);
	const assignment = deps.dispatch.assignments?.getStored(runId) ?? null;
	const resolvedRunId = assignment?.terminalRunId ?? runId;
	const run = deps.dispatch.getRun(resolvedRunId) ?? requested ?? null;
	if (!run && !assignment) return err(`unknown run '${runId}'`);
	const unseen = unseenRunError(ownership, runId, run);
	if (unseen) return unseen;
	const tail = deps.runEvents?.eventTail(resolvedRunId) ?? null;
	const callLines = (tail?.entries ?? [])
		.filter((e) => TOOL_CALL_EVENT_TYPES.has(e.type) || (e.type === "tool_execution_end" && Boolean(e.detail)))
		.map((e) => `  ${e.at} ${e.type}${e.detail ? `: ${e.detail}` : ""}`);
	const evidence = durableRunEvidence(run);
	const settledLines = evidence.run ? settledToolLines(evidence.run.facts) : [];
	const shown = callLines.length > TOOLS_MAX_CALL_LINES ? callLines.slice(-TOOLS_MAX_CALL_LINES) : callLines;
	const omitted = callLines.length - shown.length;
	const lines = [
		`tool calls for run ${resolvedRunId}${run ? ` (${run.agentId})` : ""}:`,
		...(shown.length
			? [
					`executed calls from this process's event buffer (newest last, ${shown.length} of ${callLines.length}${omitted ? `, ${omitted} older omitted` : ""}):`,
					...shown,
				]
			: [
					tail === null
						? "executed calls: no event buffer for this run in this process (it ran in another process, or its tail was evicted)."
						: "executed calls: the event buffer holds no tool-call events for this run.",
				]),
		...(settledLines.length
			? ["settled totals (run seal verified):", ...settledLines]
			: evidence.integrityNote
				? [`settled totals: unavailable. ${evidence.integrityNote}`]
				: []),
		"note: the event buffer records tool name and outcome, not command arguments; absent argv is not evidence that no command ran.",
	];
	return {
		kind: "ok",
		output: truncateUtf8(lines.join("\n"), TOOLS_MAX_BYTES, "\n[tool list truncated]"),
		details: {
			mode: "tools",
			runId: resolvedRunId,
			callCount: callLines.length,
			omitted,
			bufferAvailable: tail !== null,
			settledAvailable: evidence.run !== null,
			...(evidence.run
				? {
						toolCalls: evidence.run.facts.toolCalls,
						toolActivity: evidence.run.facts.toolActivity,
						tools: evidence.run.facts.tools,
					}
				: {}),
		},
	};
}

function settledRunRecord(deps: MonitorToolDeps, runId: string, ownership: DispatchOwnership) {
	const run = deps.dispatch.getRun(runId);
	if (!run) return { error: err(`unknown run '${runId}'`) };
	const unseen = unseenRunError(ownership, runId, run);
	if (unseen) return { error: unseen };
	const record = readRunRecord(pancodeStateDir(), run.id);
	if (record?.settled == null)
		return {
			error: err(`run '${runId}' has not settled (state=${runRecordWord(run)}); try action="status" or action="peek"`),
		};
	return { run, record, settled: record.settled };
}

function runAnswer(
	deps: MonitorToolDeps,
	runId: string,
	ownership: DispatchOwnership,
	rawOffset?: unknown,
): ToolResult {
	let requestedOffset = 0;
	if (rawOffset !== undefined) {
		if (typeof rawOffset !== "number" || !Number.isSafeInteger(rawOffset) || rawOffset < 0)
			return err("offset must be an integer >= 0");
		requestedOffset = rawOffset;
	}
	const settled = settledRunRecord(deps, runId, ownership);
	if ("error" in settled) return settled.error;
	const inspection = inspectRunTrustStatus(settled.record);
	const answer =
		inspection.integrity.state === "verified" && settled.record.result?.state === "resolved"
			? settled.record.result.value.output
			: null;
	if (!answer)
		return err(
			`run '${runId}' has no sealed answer to show (seal ${inspection.integrity.state}); action="record" shows what it recorded`,
		);
	const buf = Buffer.from(answer.text, "utf8");
	const total = buf.byteLength;
	if ((total === 0 && requestedOffset > 0) || (total > 0 && requestedOffset >= total))
		return err(`offset ${requestedOffset} is past the end of run '${runId}' answer (${total} bytes)`);
	let start = requestedOffset;
	while (start > 0 && ((buf[start] ?? 0) & 0xc0) === 0x80) start -= 1;
	let end = Math.min(total, start + RECORD_MAX_BYTES);
	while (end > start && end < total && ((buf[end] ?? 0) & 0xc0) === 0x80) end -= 1;
	const chunk = buf.subarray(start, end).toString("utf8");
	const hasMore = end < total;
	const parts = [
		`answer bytes ${start}-${end} of ${total}`,
		...(chunk ? [chunk] : []),
		...(answer.truncated ? [`[stored truncated; the run's full text was ${answer.bytes} bytes]`] : []),
		...(hasMore ? [`more remains: monitor(action="answer", target=${JSON.stringify(runId)}, offset=${end})`] : []),
	];
	return {
		kind: "ok",
		output: parts.join("\n"),
		details: {
			mode: "answer",
			runId,
			bytes: answer.bytes,
			state: answer.state,
			offset: start,
			end,
			totalBytes: total,
			hasMore,
			...(hasMore ? { nextOffset: end } : {}),
		},
	};
}

function runRecord(deps: MonitorToolDeps, runId: string, ownership: DispatchOwnership): ToolResult {
	const settled = settledRunRecord(deps, runId, ownership);
	if ("error" in settled) return settled.error;
	const { record } = settled;
	const inspection = inspectRunTrustStatus(record);
	const verified = inspection.integrity.state === "verified";
	const result = verified ? record.result : null;
	const answer = result?.state === "resolved" ? result.value.output : null;
	const answerBytes = shownAnswerBytes(settled.settled.answerBudgetBytes);
	const answerSection = answer
		? `answer (${answer.state}, ${answer.bytes} bytes${answer.truncated ? ", stored truncated" : ""}):\n${truncateUtf8(answer.text, answerBytes, `\n[answer cut at ${answerBytes} bytes, this run's answer budget; the rest is in monitor(action="answer", target=${JSON.stringify(runId)})]`)}\n\nrun record:\n`
		: "";
	const shown = {
		seal: record.seal,
		settled: record.settled,
		result:
			answer && result?.state === "resolved"
				? { ...result, value: { ...result.value, output: { ...answer, text: "[the answer above]" } } }
				: result,
	};
	const recordBytes = Math.max(2048, RECORD_MAX_BYTES - Buffer.byteLength(answerSection, "utf8"));
	return {
		kind: "ok",
		output: `${answerSection}${truncateUtf8(JSON.stringify(shown, null, 2), recordBytes, `\n[run record truncated; action="record" shows the first ${recordBytes} bytes]`)}`,
		details: {
			mode: "record",
			runId,
			runIntegrity: inspection.integrity,
			trustStatus: inspection.status,
			trust: summarizeTrustStatus(inspection.status),
			...(verified
				? {
						evidenceVerification: settled.settled.verification,
						hostVerification: settled.settled.hostVerification,
						context: settled.settled.context,
					}
				: {}),
		},
	};
}

async function runWait(
	deps: MonitorToolDeps,
	runId: string,
	timeoutMs: number,
	signal: AbortSignal | undefined,
	ownership: DispatchOwnership,
	operatorMail?: OperatorMailChannel,
	waitSliceMs?: number,
): Promise<ToolResult> {
	let run = deps.dispatch.getRun(runId);
	if (!run) return err(`unknown run '${runId}'`);
	const unseen = unseenRunError(ownership, runId, run);
	if (unseen) return unseen;
	let assignment = deps.dispatch.assignments?.getStored(runId) ?? null;
	const rootRunId = assignment?.assignmentId ?? runId;
	let awaiting: ReturnType<typeof requestsAwaitingMain> = [];
	const stop = await waitUntil({
		done: () => {
			assignment = deps.dispatch.assignments?.getStored(rootRunId) ?? null;
			run = deps.dispatch.getRun(assignment?.terminalRunId ?? runId) ?? run;
			if (!run || !(assignment?.status === "running" || (assignment === null && !runRecordEnded(run)))) return true;
			awaiting = requestsAwaitingMain(deps.dispatch, [runId, rootRunId, run.id]);
			return awaiting.length > 0;
		},
		timeoutMs,
		...(waitSliceMs !== undefined ? { waitSliceMs } : {}),
		...(signal ? { signal } : {}),
		...(operatorMail ? { operatorMail } : {}),
		subscribe: subscribeDispatch(deps.dispatch),
	});
	if (!run) return err(`run '${runId}' disappeared from the ledger while waiting`);
	const state = assignment?.status ?? runRecordWord(run);
	if (awaiting.length > 0)
		return {
			kind: "ok",
			output: [
				`wait stopped after ${stop.waitedMs}ms: run ${runId} is waiting for your permission decision and keeps running.`,
				...awaiting.flatMap(grantRequestLines),
			].join("\n"),
			details: {
				mode: "wait",
				runId,
				timedOut: false,
				permissionPending: true,
				state,
				waitedMs: stop.waitedMs,
				pendingPermissions: awaiting.map((v) => ({ ...v })),
			},
		};
	if (stop.kind !== "settled") {
		const label = assignment ? "assignment" : "run";
		const note =
			waitSliceMs !== undefined
				? `${label} ${runId} is still ${state} after ${stop.waitedMs}ms. Waiting yielded at the ${waitSliceMs}ms cache-TTL wait slice to keep the provider prompt cache warm; it keeps running normally. Continue waiting with monitor(action="wait", target=${JSON.stringify(runId)}). Only monitor(action="cancel", target=${JSON.stringify(runId)}) if the result is no longer needed: canceling discards its work.`
				: `wait timed out after ${timeoutMs}ms: ${label} ${runId} is still ${state} and keeps running normally. Wait again or collect later. Only monitor(action="cancel", target=${JSON.stringify(runId)}) if the result is no longer needed: canceling discards its work.`;
		return waitYieldResult("wait", stop, "", { mode: "wait", runId, state }, note);
	}
	const status = runStatus(deps, runId, ownership);
	if (status.kind !== "ok") return status;
	return {
		kind: "ok",
		output: `wait complete after ${stop.waitedMs}ms:\n${status.output}`,
		details: { ...status.details, mode: "wait", timedOut: false, waitedMs: stop.waitedMs },
	};
}

async function runCollect(
	deps: MonitorToolDeps,
	batchId: string,
	runIds: ReadonlyArray<string>,
	timeoutMs: number,
	signal: AbortSignal | undefined,
	ownership: DispatchOwnership,
	operatorMail?: OperatorMailChannel,
	waitSliceMs?: number,
): Promise<ToolResult> {
	let result = await collectRuns(deps, batchId, runIds, ownership);
	let awaiting: ReturnType<typeof requestsAwaitingMain> = [];
	let proposalPending = false;
	let first = true;
	const stop = await waitUntil({
		done: async () => {
			if (!first) result = await collectRuns(deps, batchId, runIds, ownership);
			first = false;
			if (result.kind !== "ok" || result.details?.complete !== false) return true;
			const pendingRunIds = Array.isArray(result.details.pendingRunIds)
				? result.details.pendingRunIds.filter((x): x is string => typeof x === "string")
				: [];
			const board = batchId ? (deps.dispatch.detached?.get(batchId)?.board ?? null) : null;
			awaiting = board
				? collectiveRequestsAwaitingMain(
						deps.dispatch,
						pendingGrants({ grants: collectiveGrants(board.ledger, board.collective) }).map((g) => g.request),
					)
				: requestsAwaitingMain(deps.dispatch, pendingRunIds);
			if (awaiting.length > 0) return true;
			const props = Array.isArray(result.details.pendingProposals) ? result.details.pendingProposals : [];
			const tasks = Array.isArray(result.details.pendingTaskIds) ? result.details.pendingTaskIds : [];
			proposalPending = pendingRunIds.length === 0 && tasks.length === 0 && props.length > 0;
			return proposalPending;
		},
		timeoutMs,
		...(waitSliceMs !== undefined ? { waitSliceMs } : {}),
		...(signal ? { signal } : {}),
		...(operatorMail ? { operatorMail } : {}),
		subscribe: subscribeDispatch(deps.dispatch, batchId),
	});
	if (result.kind !== "ok") return result;
	if (awaiting.length > 0)
		return {
			...result,
			output: [
				result.output,
				"",
				"A worker in this batch is waiting for your permission decision; collect stopped so you can answer it:",
				...awaiting.flatMap(grantRequestLines),
			].join("\n"),
			details: {
				...result.details,
				timedOut: false,
				permissionPending: true,
				waitedMs: stop.waitedMs,
				pendingPermissions: awaiting.map((v) => ({ ...v })),
			},
		};
	if (proposalPending)
		return { ...result, details: { ...result.details, timedOut: false, proposalPending: true, waitedMs: stop.waitedMs } };
	if (stop.kind !== "settled") {
		const handle = `monitor(action="collect", target=${JSON.stringify(batchId || (runIds.length === 1 ? runIds[0] : runIds))})`;
		const note =
			waitSliceMs !== undefined
				? `collect waited ${stop.waitedMs}ms and yielded at the ${waitSliceMs}ms cache-TTL wait slice to keep the provider prompt cache warm; the runs keep running normally. Continue waiting with ${handle}.`
				: `collect waited ${stop.waitedMs}ms; the runs keep running normally.`;
		return waitYieldResult("collect", stop, result.output, result.details ?? {}, note);
	}
	return { ...result, details: { ...result.details, timedOut: false, waitedMs: stop.waitedMs } };
}

function foreignRunError(
	deps: MonitorToolDeps,
	runId: string,
	options: ToolInvokeOptions | undefined,
): ToolResult | null {
	const run = deps.dispatch.getRun(runId);
	const asgn = deps.dispatch.assignments?.getStored(run?.lineage?.rootRunId ?? runId) ?? null;
	const owned = run ?? (asgn ? deps.dispatch.getRun(asgn.assignmentId) : null);
	if (!owned) return null;
	const ownership = ownershipFor(deps, options);
	return ownership.ownsRun(owned)
		? null
		: err(
				`run '${runId}' belongs to ${owningSessionPhrase(ownership, owned.sessionId)}; only the session that dispatched it can guide or cancel it`,
			);
}

function guideRun(deps: MonitorToolDeps, runId: string, message: string): ToolResult {
	if (!message) return err("action=guide requires a non-empty message");
	try {
		deps.dispatch.steer(runId, message);
	} catch (error) {
		return {
			kind: "error",
			message: error instanceof Error ? error.message : String(error),
			details: { action: "guide", runId, refusal: { kind: "run_not_active" } },
		};
	}
	return {
		kind: "ok",
		output: `guidance queued for run ${runId} (${message.length} chars); the worker sees it as a user message at its next turn boundary.`,
		details: { action: "guide", runId, chars: message.length },
	};
}

function cancelRun(deps: MonitorToolDeps, runId: string): ToolResult {
	const run = deps.dispatch.getRun(runId);
	const asgn = deps.dispatch.assignments?.getStored(runId) ?? null;
	if (!run && !asgn) return err(`unknown run or assignment '${runId}'`);
	const assignmentId = asgn?.status === "running" ? asgn.assignmentId : undefined;
	if (!assignmentId && (!run || runRecordEnded(run)))
		return err(
			`run or assignment '${runId}' already finished (state=${asgn?.status ?? (run ? runRecordWord(run) : "unknown")}); nothing to cancel`,
		);
	if (deps.dispatch.abort(assignmentId ?? runId, MONITOR_CANCEL) === "too_late")
		return err(`too late to cancel '${runId}'; landing or sealing has started`);
	return assignmentId
		? {
				kind: "ok",
				output: `cancellation signalled for assignment ${assignmentId}; its current attempt will finalize and no future attempt will start.`,
				details: { action: "cancel", runId: assignmentId, assignmentId },
			}
		: {
				kind: "ok",
				output: `cancellation signalled for run ${runId}; the run finalizes with outcome=canceled and its run record notes the cancellation.`,
				details: { action: "cancel", runId },
			};
}

async function decideGrant(
	deps: MonitorToolDeps,
	runId: string,
	action: "approve" | "deny",
	requestId: string,
	options: ToolInvokeOptions | undefined,
): Promise<ToolResult> {
	const grants = deps.dispatch.grants;
	if (!grants) return err("worker permission requests are not available in this context");
	if (!requestId) return err(`action=${action} requires request_id from the dispatch or monitor output`);
	const outcome = await grants.decideAsMain({
		requestId,
		runId,
		decision: action,
		sessionId: options?.sessionId ?? null,
		autonomy: deps.getAutonomy?.() ?? "default",
		...(deps.getOperatorAutonomy ? { operatorAutonomy: deps.getOperatorAutonomy() } : {}),
		...(options?.turnConstraints ? { turnConstraints: options.turnConstraints } : {}),
		...(options?.signal ? { signal: options.signal } : {}),
	});
	if (!outcome.ok)
		return {
			kind: "error",
			message: `monitor: ${outcome.message}`,
			details: { action, runId, requestId, ...(outcome.view ? { request: { ...outcome.view } } : {}) },
		};
	return {
		kind: "ok",
		output: `${outcome.message}. Follow the run with monitor(action="wait", target="${runId}").`,
		details: {
			action,
			runId,
			requestId,
			decision: outcome.decision,
			decidedBy: outcome.decidedBy,
			request: { ...outcome.view },
		},
	};
}

const peerSessionIdOf = (address: string) =>
	address.startsWith("session:") && !address.includes("@") ? address.slice("session:".length) : null;

async function handlePeerTarget(
	action: string,
	target: { kind: "peer"; address: string } | { kind: "peer-task"; taskId: string },
	args: Record<string, unknown>,
	options: ToolInvokeOptions | undefined,
): Promise<ToolResult> {
	const host = options?.sessionId ? mailHost(options.sessionId) : undefined;
	const label = target.kind === "peer" ? target.address : `task:${target.taskId}`;
	if (!host) return err("agent mail is not running for this session yet");
	if (action === "cancel")
		return err(
			`peer target '${label}' is an independent session and cannot be canceled directly; guide it with monitor(action="guide", target=${JSON.stringify(label)}, message="stop") or let its task deadline expire.`,
		);
	if (action === "guide") {
		const message = typeof args.message === "string" ? args.message.trim() : "";
		if (!message) return err("action=guide requires a non-empty message");
		const to =
			target.kind === "peer" ? target.address : host.tasks().assigned.find((t) => t.taskId === target.taskId)?.assignee;
		if (!to) return err(`unknown assigned task '${target.kind === "peer-task" ? target.taskId : ""}'`);
		const sent = await host.send({ to, text: message, urgent: true });
		if (sent.status === "refused") return err(`guide to ${to} refused: ${sent.reason}`);
		return {
			kind: "ok",
			output: `guidance sent urgently to ${sent.to} (mail ${sent.id}, status=${sent.status}).`,
			details: { action: "guide", target: sent.to, status: sent.status, mailId: sent.id },
		};
	}
	if (action !== "status" && action !== "wait" && action !== "collect")
		return err(`action=${action} applies to worker runs, not peer sessions (use status, collect, wait, or guide).`);
	if (target.kind === "peer" && target.address.includes("@") && action === "status") {
		const remote = await host.watchRemote(target.address, 0, undefined, options?.signal);
		if (!remote.ok) return err(`status for ${target.address} failed: ${remote.reason}`);
		const out = [
			`peer ${target.address} state=${remote.view.state}${remote.view.surface ? ` surface=${remote.view.surface}` : ""}`,
			...remote.view.tasks.map((t) => `- task ${t.taskId} state=${t.state}: ${t.note}`),
		].join("\n");
		return { kind: "ok", output: out, details: { mode: "status", target: target.address, remote: remote.view } };
	}
	const resolved =
		target.kind === "peer" ? (target.address === "creator" ? (host.creator() ?? target.address) : target.address) : "";
	const findTasks = (): MailTaskView[] =>
		target.kind === "peer-task"
			? host.tasks().assigned.filter((t) => t.taskId === target.taskId)
			: host.tasks().assigned.filter((t) => t.assignee === resolved || t.assignee === target.address);
	const waiting = action === "wait" || action === "collect";
	let tasks = findTasks();
	if (waiting && tasks.length) {
		const { timeoutMs, waitSliceMs } = effectiveWaitTimeout(
			args.timeout_ms,
			action === "collect" ? COLLECT_DEFAULT_TIMEOUT_MS : WAIT_DEFAULT_TIMEOUT_MS,
			options?.promptCacheTtlMs,
		);
		const stop = await waitUntil({
			done: () => {
				tasks = findTasks();
				return tasks.every((t) => TASK_TERMINAL_STATES.has(t.state));
			},
			timeoutMs,
			...(waitSliceMs !== undefined ? { waitSliceMs } : {}),
			...(options?.signal ? { signal: options.signal } : {}),
			...(options?.operatorMail ? { operatorMail: options.operatorMail } : {}),
			pollMs: 250,
		});
		if (stop.kind !== "settled") {
			const note =
				waitSliceMs !== undefined
					? `yielded at the ${waitSliceMs}ms cache-TTL wait slice; continue with monitor(action=${JSON.stringify(action)}, target=${JSON.stringify(label)}).`
					: `timed out after ${timeoutMs}ms; peer task(s) keep running.`;
			return waitYieldResult(
				action,
				stop,
				`peer tasks for ${label}:\n${tasks.map((t) => `- task ${t.taskId} state=${t.state}`).join("\n")}`,
				{ mode: action, target: label, complete: false },
				note,
			);
		}
	}
	if (tasks.length) {
		const turnEnds = new Map<string, Awaited<ReturnType<typeof readPeerTurnEnd>>>();
		for (const t of tasks) {
			const sid = peerSessionIdOf(t.assignee);
			if (sid && !turnEnds.has(t.assignee)) turnEnds.set(t.assignee, await readPeerTurnEnd(sid));
		}
		const complete = tasks.every((t) => TASK_TERMINAL_STATES.has(t.state));
		const lines = [
			`peer ${action}${waiting && complete ? " complete" : ""} for ${label}:`,
			...tasks.flatMap((t) => formatPeerTaskReceipt(t, turnEnds.get(t.assignee) ?? null)),
		];
		return { kind: "ok", output: lines.join("\n"), details: { mode: action, target: label, complete, tasks } };
	}
	if (target.kind === "peer-task") return err(`unknown assigned task '${target.taskId}'`);
	if (action === "status") {
		const listing = host.list().find((e) => e.address === resolved || e.name === target.address);
		if (!listing) return err(`unknown peer session '${target.address}'`);
		const sid = peerSessionIdOf(listing.address);
		const end = sid ? await readPeerTurnEnd(sid) : null;
		const head = `peer ${listing.address}${listing.name ? ` (${listing.name})` : ""} relation=${listing.relation} state=${listing.state ?? "unknown"}${listing.surface ? ` surface=${listing.surface}` : ""}`;
		return {
			kind: "ok",
			output: end ? `${head}\n${formatTurnEndRef(end)}` : head,
			details: { mode: "status", target: listing.address, state: listing.state, ...(end ? { turnEndId: end.id } : {}) },
		};
	}
	const mails = host.inbox().filter((m) => m.origin.includes(resolved.slice(0, 16)));
	if (mails.length)
		return {
			kind: "ok",
			output: mails.map((m) => m.text).join("\n\n"),
			details: { mode: action, target: resolved, complete: true, mails: mails.length },
		};
	return err(`no assigned task or waiting mail for '${target.address}'`);
}

async function handlePlanTarget(
	deps: MonitorToolDeps,
	action: string,
	batchId: string,
	args: Record<string, unknown>,
	options: ToolInvokeOptions | undefined,
	ownership: DispatchOwnership,
): Promise<ToolResult> {
	if (action === "guide")
		return err(
			`plan '${batchId}' has multiple runs; guide one worker with monitor(action="guide", target="<run_id>", message=...) or edit an open collective with gateway(op="call", capability="graph", ...).`,
		);
	if (action === "collect" || action === "wait") {
		const { timeoutMs, waitSliceMs } = effectiveWaitTimeout(
			args.timeout_ms,
			action === "collect" ? COLLECT_DEFAULT_TIMEOUT_MS : WAIT_DEFAULT_TIMEOUT_MS,
			options?.promptCacheTtlMs,
		);
		return runCollect(deps, batchId, [], timeoutMs, options?.signal, ownership, options?.operatorMail, waitSliceMs);
	}
	const record = deps.dispatch.detached?.get(batchId) ?? null;
	const liveCol = deps.dispatch.collectives?.get(batchId) ?? null;
	if (action === "cancel") {
		if (record && !ownership.ownsBatch(record))
			return err(`plan '${batchId}' belongs to another session; only the session that dispatched it can cancel it`);
		if (!record && liveCol) {
			const check = editableCollective(
				deps.dispatch.collectives,
				{ collective: batchId },
				options?.sessionId ?? deps.dispatch.owner?.().sessionId ?? null,
			);
			if (!check.ok) return err(check.reason);
		}
		if (!record && !liveCol) return err(`unknown plan '${batchId}'`);
		const runIds = record
			? record.runs.map((e) => e.assignmentId)
			: deps.dispatch
					.listRuns(undefined, (r) => !runRecordEnded(r) && ownership.ownsRun(r))
					.filter(
						(r) => r.ledgerLocator?.ledger === liveCol?.ledgerId && r.ledgerLocator?.collective === liveCol?.collectiveId,
					)
					.map((r) => r.id);
		const canceledIds = runIds.filter((id) => cancelRun(deps, id).kind === "ok");
		if (!canceledIds.length) return err(`plan '${batchId}' has no running workers left to cancel`);
		return {
			kind: "ok",
			output: `cancellation signalled for ${canceledIds.length} run(s) in plan ${batchId}: ${canceledIds.join(", ")}.`,
			details: { action: "cancel", target: batchId, canceledRunIds: canceledIds },
		};
	}
	if (action !== "status")
		return err(
			`action=${action} observes or decides one worker run; call monitor(action="status", target=${JSON.stringify(batchId)}) to see its run ids.`,
		);
	if (record && !ownership.collectsBatch(record) && !ownership.inherits(record))
		return err(`plan '${batchId}' belongs to another session; only its owning session can inspect it`);
	const m = COLLECTIVE_BATCH_ID.exec(batchId);
	const view = readCollectiveView(
		record?.board ??
			(liveCol
				? { ledger: liveCol.ledgerId, collective: liveCol.collectiveId }
				: m?.[1] && m[2]
					? { ledger: m[1], collective: m[2] }
					: null),
	);
	if (!record && !view) return err(`unknown plan '${batchId}'`);
	const runState = (id: string, fallback: string) => {
		const a = deps.dispatch.assignments?.getStored(id);
		if (a) return a.status;
		const r = deps.dispatch.getRun(id) ?? deps.dispatch.getRun(fallback);
		return r ? runRecordWord(r) : "missing";
	};
	const lines = [
		`plan ${batchId}${record?.collectedAt ? " (collected)" : ""}:`,
		...(record?.runs ?? []).map(
			(e) => `- ${e.assignmentId} agent=${e.agentId} state=${runState(e.assignmentId, e.runId)}`,
		),
		...(view?.tasks ?? []).map((t) => `- task ${t.id} rev=${t.rev} state=${t.state}`),
		...(view && !view.close ? pendingProposalLines(view.id, pendingGraphProposals(view)) : []),
	];
	return { kind: "ok", output: lines.join("\n"), details: { mode: "status", target: batchId } };
}

type MonitorTarget =
	| { kind: "shell"; id: string }
	| { kind: "job"; id: string }
	| { kind: "peer"; address: string }
	| { kind: "peer-task"; taskId: string }
	| { kind: "fleet"; rootId: string }
	| { kind: "plan"; batchId: string }
	| { kind: "run"; runId: string };

function resolveTarget(raw: string, deps: MonitorToolDeps, sessionId: string | undefined): MonitorTarget {
	if (raw.startsWith("plan:")) {
		const inner = raw.slice(5).trim();
		return isFleetRootId(inner) ? { kind: "fleet", rootId: inner } : { kind: "plan", batchId: inner };
	}
	if (raw.startsWith(BACKGROUND_SHELL_PREFIX)) return { kind: "shell", id: raw };
	if (raw.startsWith("job:")) return { kind: "job", id: raw.slice(4).trim() };
	if (raw.startsWith("job-")) return { kind: "job", id: raw };
	if (raw === "creator" || raw.startsWith("session:")) return { kind: "peer", address: raw };
	if (raw.startsWith("task:")) return { kind: "peer-task", taskId: raw.slice(5).trim() };
	if (isFleetRootId(raw)) return { kind: "fleet", rootId: raw };
	if (raw.startsWith("worker:")) {
		const { runId, seat } = addressedWorker(raw as `worker:${string}`);
		if (seat !== undefined) {
			const named = deps.dispatch.getRun(runId);
			const col = named?.ledgerLocator;
			if (col) {
				const member = deps.dispatch
					.listRuns()
					.find(
						(r) =>
							r.ledgerLocator?.ledger === col.ledger &&
							r.ledgerLocator?.collective === col.collective &&
							r.ledgerLocator?.member === seat,
					);
				if (member) return { kind: "run", runId: member.id };
			}
		}
		return { kind: "run", runId };
	}
	const batch = deps.dispatch.detached?.get(raw) ?? null;
	const liveCol = deps.dispatch.collectives?.get(raw) ?? null;
	if (
		batch !== null ||
		liveCol !== null ||
		COLLECTIVE_BATCH_ID.test(raw) ||
		/^c[1-9]\d*$/.test(raw) ||
		(raw.startsWith("batch-") && deps.dispatch.getRun(raw) === null && deps.dispatch.assignments?.getStored(raw) === null)
	) {
		return { kind: "plan", batchId: batch?.id ?? (liveCol ? `${liveCol.ledgerId}/${liveCol.collectiveId}` : raw) };
	}
	if (deps.dispatch.getRun(raw) === null && deps.dispatch.assignments?.getStored(raw) === null && sessionId) {
		const host = mailHost(sessionId);
		if (host?.tasks().assigned.some((t) => t.taskId === raw)) return { kind: "peer-task", taskId: raw };
		if (host?.list().some((e) => e.address === `session:${raw}` || e.name === raw)) return { kind: "peer", address: raw };
	}
	return { kind: "run", runId: raw };
}

function listAll(deps: MonitorToolDeps, options: ToolInvokeOptions | undefined): ToolResult {
	const first = listRuns(deps, options);
	if (first.kind === "error") return first;
	let listed = first;
	const append = (title: string, body: string, extra: Record<string, unknown>) => {
		listed = { kind: "ok", output: `${listed.output}\n\n${title}${body}`, details: { ...listed.details, ...extra } };
	};
	if (deps.jobs) {
		const jobs = listJobMonitor(deps.jobs);
		if (jobs.kind === "ok") append("", jobs.output, jobs.details ?? {});
	}
	const shells = deps.backgroundWork?.list(options?.sessionId) ?? [];
	if (shells.length) {
		append(
			"background commands:\n",
			shells
				.map((s) => `${s.id} ${s.state}  ${backgroundShellLabel(s.command)}${backgroundShellDeadlineNote(s)}`)
				.join("\n"),
			{ shellCount: shells.length, shells: shells.map((s) => ({ id: s.id, state: s.state, command: s.command })) },
		);
	}
	const host = options?.sessionId ? mailHost(options.sessionId) : undefined;
	const peers = host?.list().filter((e) => e.reachable) ?? [];
	const assigned = host?.tasks().assigned ?? [];
	if (peers.length || assigned.length) {
		append(
			"peer sessions and tasks:\n",
			[
				...peers.map((p) => `- ${p.address}${p.name ? ` (${p.name})` : ""} ${p.relation} ${p.state ?? "unknown"}`),
				...assigned.map((t) => `- task:${t.taskId} to ${t.assignee} state=${t.state}`),
			].join("\n"),
			{ peerCount: peers.length, assignedTaskCount: assigned.length },
		);
	}
	return listed;
}

export function createMonitorTool(deps: MonitorToolDeps): BuiltinToolSurface {
	return {
		...monitorToolSurface,
		async run(args, options): Promise<ToolResult> {
			if (args.mode !== undefined) return err("use action, not mode");
			const rawTargets = Array.isArray(args.target)
				? args.target.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((s) => s.trim())
				: null;
			const single =
				typeof args.target === "string" ? args.target.trim() : rawTargets?.length === 1 ? (rawTargets[0] ?? "") : "";
			const action = typeof args.action === "string" ? args.action : single || rawTargets?.length ? "status" : "list";
			if (!Object.hasOwn(MONITOR_ACTION_POLICY, action))
				return err(`action must be one of ${Object.keys(MONITOR_ACTION_POLICY).join(", ")}; got '${action}'`);
			if (action === "list") return listAll(deps, options);
			const ownership = ownershipFor(deps, options);
			const waitTimeout = (fallback: number) => effectiveWaitTimeout(args.timeout_ms, fallback, options?.promptCacheTtlMs);
			if (rawTargets && rawTargets.length > 1) {
				if (action !== "collect")
					return err(
						`action=${action} acts on one target; got ${rawTargets.length} targets. Pass one target, or use action="collect" for multiple runs`,
					);
				const { timeoutMs, waitSliceMs } = waitTimeout(COLLECT_DEFAULT_TIMEOUT_MS);
				return runCollect(deps, "", rawTargets, timeoutMs, options?.signal, ownership, options?.operatorMail, waitSliceMs);
			}
			if (!single)
				return err(`action=${action} requires target; call monitor(action="list") first to see running targets`);
			const resolved = resolveTarget(single, deps, options?.sessionId);
			if (resolved.kind === "shell") return runShellMonitor(deps.backgroundWork, resolved.id, action, args, options);
			if (resolved.kind === "job") return runJobMonitor(deps.jobs, resolved.id, action, args, options);
			if (resolved.kind === "peer" || resolved.kind === "peer-task")
				return handlePeerTarget(action, resolved, args, options);
			if (resolved.kind === "fleet") {
				const fallback = action === "collect" ? COLLECT_DEFAULT_TIMEOUT_MS : WAIT_DEFAULT_TIMEOUT_MS;
				const { timeoutMs, waitSliceMs } =
					action === "wait" || action === "collect"
						? waitTimeout(fallback)
						: { timeoutMs: fallback, waitSliceMs: undefined };
				return monitorFleetRoot({
					rootId: resolved.rootId,
					mode: action,
					timeoutMs,
					...(waitSliceMs !== undefined ? { waitSliceMs } : {}),
					signal: options?.signal,
					ownership,
					dispatch: deps.dispatch,
					...(deps.fleetRuns ? { onCollected: deps.fleetRuns.markCollected } : {}),
					...(options?.operatorMail ? { operatorMail: options.operatorMail } : {}),
				});
			}
			if (resolved.kind === "plan") return handlePlanTarget(deps, action, resolved.batchId, args, options, ownership);
			const runId = resolved.runId;
			if (action === "approve" || action === "deny")
				return decideGrant(deps, runId, action, typeof args.request_id === "string" ? args.request_id.trim() : "", options);
			if (action === "guide" || action === "cancel") {
				const foreign = foreignRunError(deps, runId, options);
				return (
					foreign ??
					(action === "guide"
						? guideRun(deps, runId, typeof args.message === "string" ? args.message.trim() : "")
						: cancelRun(deps, runId))
				);
			}
			if (action === "collect" || action === "wait") {
				const { timeoutMs, waitSliceMs } = waitTimeout(
					action === "collect" ? COLLECT_DEFAULT_TIMEOUT_MS : WAIT_DEFAULT_TIMEOUT_MS,
				);
				return action === "collect"
					? runCollect(deps, "", [runId], timeoutMs, options?.signal, ownership, options?.operatorMail, waitSliceMs)
					: runWait(deps, runId, timeoutMs, options?.signal, ownership, options?.operatorMail, waitSliceMs);
			}
			const readers = { status: runStatus, peek: runPeek, tools: runTools, record: runRecord } as const;
			return action === "answer"
				? runAnswer(deps, runId, ownership, args.offset)
				: readers[action as keyof typeof readers](deps, runId, ownership);
		},
	};
}
