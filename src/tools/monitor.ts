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
	type MailHost,
	type MailTaskView,
	mailHost,
	pendingGrants,
	pendingGraphProposals,
} from "../domains/agentives/index.js";
import type { AbortReason, DispatchContract } from "../domains/dispatch/contract.js";
import { isFleetRootId, readFleetRootRecord } from "../domains/dispatch/fleet-root-record.js";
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
	backgroundShellStatus,
	COLLECTIVE_BATCH_ID,
	cancelBackgroundShell,
	collectBackgroundShell,
	collectRuns,
	durableRunEvidence,
	effectiveWaitTimeout,
	formatPeerTaskReceipt,
	formatTurnEndRef,
	pendingProposalLines,
	readCollectiveView,
	readPeerTurnEnd,
	waitUntil,
} from "./monitor-collect.js";
import { monitorFleetRoot } from "./monitor-fleet.js";
import { listJobMonitor, runJobMonitor } from "./monitor-jobs.js";
import { monitorToolSurface } from "./monitor-surface.js";
import { OPERATOR_MAIL_YIELD_TEXT, type OperatorMailChannel, type ToolInvokeOptions } from "./registry/contract.js";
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

/** The refusal for a run this session may not read, or null when it may. */
function unseenRunError(ownership: DispatchOwnership, requestedId: string, run: RunEnvelope | null): ToolResult | null {
	if (run === null || ownership.seesRun(run)) return null;
	return {
		kind: "error",
		message: `monitor: run '${requestedId}' belongs to another project; only sessions in that project can inspect it`,
	};
}

/**
 * This session's runs only. It used to fall back to every session's runs when
 * this one had none, and because worker runs never recorded their session it
 * always did: a fresh session was handed another project's run ids and
 * receipt paths as if they were its own.
 */
function listRuns(deps: MonitorToolDeps, options: ToolInvokeOptions | undefined): ToolResult {
	let runs: ReadonlyArray<RunEnvelope>;
	try {
		runs = deps.dispatch.listRuns();
	} catch (err) {
		return { kind: "error", message: `monitor: ${err instanceof Error ? err.message : String(err)}` };
	}
	const ownership = ownershipFor(deps, options);
	const scoped = runs.filter((run) => ownership.readsRun(run));
	const shown = scoped.slice(0, LIST_LIMIT);
	if (shown.length === 0) {
		return {
			kind: "ok",
			output: "No dispatched runs recorded for this session.",
			details: { mode: "list", runCount: 0 },
		};
	}
	const lines = [`dispatched runs (this session, newest first, ${shown.length} of ${scoped.length}):`];
	for (const run of shown) lines.push(runLine(run));
	lines.push(
		"",
		'Use monitor(target=<id>) for state, action="peek" for recent output, action="record" for the settled run record.',
	);
	return {
		kind: "ok",
		output: lines.join("\n"),
		details: {
			mode: "list",
			runCount: scoped.length,
			runs: shown.map((run) => ({ runId: run.id, agentId: run.agentId, state: runRecordWord(run) })),
		},
	};
}

function runStatus(deps: MonitorToolDeps, runId: string, ownership: DispatchOwnership): ToolResult {
	const requestedRun = deps.dispatch.getRun(runId);
	const assignment = deps.dispatch.assignments?.getStored(runId) ?? null;
	const rootRunId = assignment?.assignmentId ?? requestedRun?.lineage?.rootRunId ?? runId;
	const resolvedRunId = assignment?.terminalRunId ?? runId;
	const run = deps.dispatch.getRun(resolvedRunId) ?? requestedRun;
	if (!run && !assignment) return { kind: "error", message: `monitor: unknown run or assignment '${runId}'` };
	if (!run) return { kind: "error", message: `monitor: assignment '${runId}' has no available attempt` };
	const unseen = unseenRunError(ownership, runId, run);
	if (unseen !== null) return unseen;
	const live =
		deps.dispatch
			.snapshot()
			.running.find(
				(entry) =>
					(deps.dispatch.assignments?.getStored(entry.runId)?.assignmentId ?? entry.lineage.rootRunId) === rootRunId,
			) ?? null;
	const reroutes =
		run.reroutes !== undefined && run.reroutes.length > 0
			? ` reroutes=${run.reroutes.map((hop) => `${hop.fromHost}>${hop.toHost}`).join(",")}`
			: "";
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
	];
	if (run.council !== undefined || run.gate?.role === "synthesis") {
		lines.push(
			`council: role=${run.gate?.role === "synthesis" ? "synthesis" : "member"} group=${run.council?.group ?? run.gate?.group ?? "unknown"}${run.council?.label ? ` label=${run.council.label}` : ""}`,
		);
	}
	// The ledger row is run history: its envelope renders as it was recorded.
	const budget = cloneRunToolBudgetEnvelope(run.budget);
	if (budget !== undefined) {
		lines.push(
			`recipe policy: ${formatBudgetPolicy(budget)}`,
			`requested envelope: ${formatBudgetRequest(budget)}`,
			`effective envelope: ${formatEffectiveBudget(budget)}`,
			`clamp or escalation reason: ${formatBudgetReasons(budget)}`,
		);
	}
	if (live) {
		lines.push(
			`live: phase=${live.outcomePhase} heartbeat=${live.heartbeat} elapsed=${Math.round(live.elapsedMs / 1000)}s tokens=${renderFactField(live.spend.totalTokens)}`,
		);
	}
	// A worker ask routed to the main agent waits here until it is answered (Phase D).
	const pendingPermissions = pendingRequestsFor(deps.dispatch, [run.id, rootRunId]);
	if (pendingPermissions.length > 0) {
		lines.push("pending permission requests:", ...pendingPermissions.flatMap((view) => grantRequestLines(view)));
	}
	const evidence = runRecordEnded(run) ? durableRunEvidence(run) : null;
	const trust = evidence !== null ? summarizeTrustStatus(evidence.trustStatus) : null;
	if (evidence?.run !== null && evidence?.run !== undefined) {
		lines.push(`record=run:${run.id}${evidence.run.digest ? ` digest=${evidence.run.digest.slice(0, 12)}` : ""}`);
	}
	if (trust)
		lines.push(
			`quality: ${trustStateWord("validationGrounding", trust.axes.validationGrounding)}`,
			`trust: ${trust.text}`,
		);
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
			...(run.council !== undefined || run.gate?.role === "synthesis"
				? {
						council: {
							role: run.gate?.role === "synthesis" ? "synthesis" : "member",
							group: run.council?.group ?? run.gate?.group ?? null,
							...(run.council !== undefined ? { label: run.council.label, round: run.council.round } : {}),
						},
					}
				: {}),
			running: live !== null,
			...(pendingPermissions.length > 0 ? { pendingPermissions: pendingPermissions.map((view) => ({ ...view })) } : {}),
		},
	};
}

function runPeek(deps: MonitorToolDeps, runId: string, ownership: DispatchOwnership): ToolResult {
	const run = deps.dispatch.getRun(runId);
	const unseen = unseenRunError(ownership, runId, run);
	if (unseen !== null) return unseen;
	const tail = deps.runEvents?.eventTail(runId) ?? null;
	if (!tail || tail.entries.length === 0) {
		if (!run) return { kind: "error", message: `monitor: unknown run '${runId}'` };
		return {
			kind: "ok",
			output: `No buffered events for run ${runId} in this process. Use mode="record" for the settled run record or mode="status" for run state.`,
			details: { mode: "peek", runId, eventCount: 0 },
		};
	}
	const rendered = tail.entries.map((entry) => `${entry.at} ${entry.type}${entry.detail ? `: ${entry.detail}` : ""}`);
	// Keep the newest events: trim from the front until the tail fits.
	let body = rendered.join("\n");
	let dropped = 0;
	while (Buffer.byteLength(body, "utf8") > PEEK_MAX_BYTES && dropped < rendered.length - 1) {
		dropped += 1;
		body = rendered.slice(dropped).join("\n");
	}
	const lines = [
		`recent events for run ${runId} (${tail.agentId}), newest last${dropped > 0 ? `, ${dropped} older omitted` : ""}:`,
		body,
	];
	return {
		kind: "ok",
		output: lines.join("\n"),
		details: { mode: "peek", runId, eventCount: tail.entries.length, omitted: dropped },
	};
}

const TOOLS_MAX_CALL_LINES = 60;
const TOOLS_MAX_BYTES = 8 * 1024;

/**
 * Tail event types that describe one tool call. `pancode_tool_finish` is the
 * authoritative per-call outcome (it distinguishes a permission block from a
 * command that ran and exited nonzero); the engine's own `tool_execution_end`
 * is kept only when the tail recorded a detail for it, since a bare type line
 * says nothing the finish event does not.
 */
const TOOL_CALL_EVENT_TYPES: ReadonlySet<string> = new Set([
	"pancode_tool_finish",
	"pancode_permission_resolved",
	"pancode_permission_escalated",
]);

function toolCallLines(entries: ReadonlyArray<{ at: string; type: string; detail?: string }>): string[] {
	const lines: string[] = [];
	for (const entry of entries) {
		const detailed = entry.detail !== undefined && entry.detail.length > 0;
		if (!TOOL_CALL_EVENT_TYPES.has(entry.type) && !(entry.type === "tool_execution_end" && detailed)) continue;
		lines.push(`  ${entry.at} ${entry.type}${detailed ? `: ${entry.detail}` : ""}`);
	}
	return lines;
}

function settledToolLines(facts: FinishedRun["facts"]): string[] {
	const lines: string[] = [];
	const activity = facts.toolActivity;
	if (activity) {
		lines.push(
			`  totals: calls=${activity.calls} succeeded=${activity.succeeded} failed=${activity.failed} blocked=${activity.blocked}${(activity.withheld ?? 0) > 0 ? ` withheld=${activity.withheld}` : ""} mutating_succeeded=${activity.mutatingSucceeded}`,
		);
	} else {
		lines.push(`  totals: calls=${facts.toolCalls}`);
	}
	for (const stat of facts.tools)
		lines.push(
			`  ${stat.tool}: count=${stat.calls} ok=${stat.ok} errors=${stat.errors} blocked=${stat.blocked}${(stat.withheld ?? 0) > 0 ? ` withheld=${stat.withheld}` : ""}`,
		);
	// The totals count a tool guard's blocks and refused asks too, so they are listed beside the safety refusals.
	for (const attempt of [
		...facts.blockedAttempts,
		...(facts.guardBlockedAttempts ?? []),
		...(facts.permissionRequestedAttempts ?? []),
	]) {
		const parts = [
			`  blocked: ${attempt.tool}`,
			attempt.actionClass !== null ? `class=${attempt.actionClass}` : "",
			attempt.ruleId !== null ? `rule=${attempt.ruleId}` : "",
			attempt.reasonCode !== null ? `reason_code=${attempt.reasonCode}` : "",
		].filter((part) => part.length > 0);
		lines.push(parts.join(" "));
	}
	return lines;
}

/**
 * What a run actually executed, call by call. It exists because the question
 * "did this run really run the validation it claims" had no in-session answer:
 * an orchestrator checking a worker's claimed `npm run typecheck` had to crawl
 * dozens of unrelated calls to find out, and the settled `toolCalls` is an
 * integer (REPORT-dispatch-drive-1.md R2).
 *
 * Two sources, both already in this process's hands: the same bounded event
 * tail `mode="peek"` reads, and the run's sealed settled record. Neither
 * carries a command line for an ordinary worker call, so this mode does not
 * pretend to: it reports tool name and outcome per call, aggregates per tool,
 * and the arguments only where the source actually recorded them, which today
 * is the ACP delegation log.
 */
function runTools(deps: MonitorToolDeps, runId: string, ownership: DispatchOwnership): ToolResult {
	const requestedRun = deps.dispatch.getRun(runId);
	const assignment = deps.dispatch.assignments?.getStored(runId) ?? null;
	const resolvedRunId = assignment?.terminalRunId ?? runId;
	const run = deps.dispatch.getRun(resolvedRunId) ?? requestedRun ?? null;
	if (run === null && assignment === null) return { kind: "error", message: `monitor: unknown run '${runId}'` };
	const unseen = unseenRunError(ownership, runId, run);
	if (unseen !== null) return unseen;
	const tail = deps.runEvents?.eventTail(resolvedRunId) ?? null;
	const callLines = tail ? toolCallLines(tail.entries) : [];
	const evidence = durableRunEvidence(run);
	const settledLines = evidence.run !== null ? settledToolLines(evidence.run.facts) : [];

	const lines = [`tool calls for run ${resolvedRunId}${run ? ` (${run.agentId})` : ""}:`];
	let omitted = 0;
	if (callLines.length > 0) {
		// Keep the newest calls: an orchestrator asking what a run executed is
		// usually asking about its last moves.
		const shown = callLines.length > TOOLS_MAX_CALL_LINES ? callLines.slice(-TOOLS_MAX_CALL_LINES) : callLines;
		omitted = callLines.length - shown.length;
		lines.push(
			`executed calls from this process's event buffer (newest last, ${shown.length} of ${callLines.length}${omitted > 0 ? `, ${omitted} older omitted` : ""}):`,
			...shown,
		);
	} else {
		lines.push(
			tail === null
				? "executed calls: no event buffer for this run in this process (it ran in another process, or its tail was evicted)."
				: "executed calls: the event buffer holds no tool-call events for this run.",
		);
	}
	if (settledLines.length > 0) {
		lines.push("settled totals (run seal verified):", ...settledLines);
	} else if (evidence.integrityNote !== null) {
		lines.push(`settled totals: unavailable. ${evidence.integrityNote}`);
	}
	lines.push(
		"note: the event buffer records tool name and outcome, not command arguments; absent argv is not evidence that no command ran.",
	);
	const body = truncateUtf8(lines.join("\n"), TOOLS_MAX_BYTES, "\n[tool list truncated]");
	return {
		kind: "ok",
		output: body,
		details: {
			mode: "tools",
			runId: resolvedRunId,
			callCount: callLines.length,
			omitted,
			bufferAvailable: tail !== null,
			settledAvailable: evidence.run !== null,
			...(evidence.run !== null
				? {
						toolCalls: evidence.run.facts.toolCalls,
						toolActivity: evidence.run.facts.toolActivity,
						tools: evidence.run.facts.tools,
					}
				: {}),
		},
	};
}

/** A settled run's record when this session may read it, else the error to return. */
function settledRunRecord(
	deps: MonitorToolDeps,
	runId: string,
	ownership: DispatchOwnership,
):
	| { error: ToolResult }
	| {
			run: RunEnvelope;
			record: NonNullable<ReturnType<typeof readRunRecord>>;
			settled: NonNullable<NonNullable<ReturnType<typeof readRunRecord>>["settled"]>;
	  } {
	const run = deps.dispatch.getRun(runId);
	if (!run) return { error: { kind: "error", message: `monitor: unknown run '${runId}'` } };
	const unseen = unseenRunError(ownership, runId, run);
	if (unseen !== null) return { error: unseen };
	const record = readRunRecord(pancodeStateDir(), run.id);
	if (record?.settled == null) {
		return {
			error: {
				kind: "error",
				message: `monitor: run '${runId}' has not settled (state=${runRecordWord(run)}); try mode="status" or mode="peek"`,
			},
		};
	}
	return { run, record, settled: record.settled };
}

/** The sealed answer text alone, paged by UTF-8 byte offset within RECORD_MAX_BYTES per page (M3). */
function runAnswer(
	deps: MonitorToolDeps,
	runId: string,
	ownership: DispatchOwnership,
	rawOffset?: unknown,
): ToolResult {
	let requestedOffset = 0;
	if (rawOffset !== undefined) {
		if (typeof rawOffset !== "number" || !Number.isSafeInteger(rawOffset) || rawOffset < 0) {
			return { kind: "error", message: "monitor: offset must be an integer >= 0" };
		}
		requestedOffset = rawOffset;
	}
	const settled = settledRunRecord(deps, runId, ownership);
	if ("error" in settled) return settled.error;
	const { record } = settled;
	const inspection = inspectRunTrustStatus(record);
	// The deliverable is shown only under a seal that verifies; an open or failed seal vouches for none of it.
	const answer =
		inspection.integrity.state === "verified" && record.result?.state === "resolved" ? record.result.value.output : null;
	if (answer === null) {
		return {
			kind: "error",
			message: `monitor: run '${runId}' has no sealed answer to show (seal ${inspection.integrity.state}); mode="record" shows what it recorded`,
		};
	}
	const buf = Buffer.from(answer.text, "utf8");
	const total = buf.byteLength;
	if ((total === 0 && requestedOffset > 0) || (total > 0 && requestedOffset >= total)) {
		return {
			kind: "error",
			message: `monitor: offset ${requestedOffset} is past the end of run '${runId}' answer (${total} bytes)`,
		};
	}
	// Snap backward off UTF-8 continuation bytes so an offset never splits or skips a code point.
	let start = requestedOffset;
	while (start > 0 && ((buf[start] ?? 0) & 0xc0) === 0x80) start -= 1;
	let end = Math.min(total, start + RECORD_MAX_BYTES);
	while (end > start && end < total && ((buf[end] ?? 0) & 0xc0) === 0x80) end -= 1;
	const chunk = buf.subarray(start, end).toString("utf8");
	const hasMore = end < total;
	const parts = [`answer bytes ${start}-${end} of ${total}`];
	if (chunk.length > 0) parts.push(chunk);
	if (answer.truncated) parts.push(`[stored truncated; the run's full text was ${answer.bytes} bytes]`);
	if (hasMore) parts.push(`more remains: monitor(action="answer", target=${JSON.stringify(runId)}, offset=${end})`);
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
	// The deliverable is shown only under a seal that verifies; an open or failed seal vouches for none of it.
	const result = verified ? record.result : null;
	const answer = result?.state === "resolved" ? result.value.output : null;
	// The answer leads as plain text at the budget sealed at dispatch (M3), and the JSON below carries a stand-in
	// instead of a second, escaped copy (WTF-P 0.8.3 C3).
	const answerBytes = shownAnswerBytes(settled.settled.answerBudgetBytes);
	const answerSection =
		answer === null
			? ""
			: `answer (${answer.state}, ${answer.bytes} bytes${answer.truncated ? ", stored truncated" : ""}):\n${truncateUtf8(
					answer.text,
					answerBytes,
					`\n[answer cut at ${answerBytes} bytes, this run's answer budget; the rest is in monitor(action="answer", target=${JSON.stringify(runId)})]`,
				)}\n\nrun record:\n`;
	const shown = {
		seal: record.seal,
		settled: record.settled,
		result:
			answer === null || result?.state !== "resolved"
				? result
				: { ...result, value: { ...result.value, output: { ...answer, text: "[the answer above]" } } },
	};
	const recordBytes = Math.max(2048, RECORD_MAX_BYTES - Buffer.byteLength(answerSection, "utf8"));
	const body = `${answerSection}${truncateUtf8(
		JSON.stringify(shown, null, 2),
		recordBytes,
		`\n[run record truncated; mode="record" shows the first ${recordBytes} bytes]`,
	)}`;
	return {
		kind: "ok",
		output: body,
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
	if (!run) return { kind: "error", message: `monitor: unknown run '${runId}'` };
	const unseen = unseenRunError(ownership, runId, run);
	if (unseen !== null) return unseen;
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
		...(signal !== undefined ? { signal } : {}),
		...(operatorMail !== undefined ? { operatorMail } : {}),
		subscribe: subscribeDispatch(deps.dispatch),
	});
	if (!run) return { kind: "error", message: `monitor: run '${runId}' disappeared from the ledger while waiting` };
	const state = assignment?.status ?? runRecordWord(run);
	if (awaiting.length > 0) {
		return {
			kind: "ok",
			output: [
				`wait stopped after ${stop.waitedMs}ms: run ${runId} is waiting for your permission decision and keeps running.`,
				...awaiting.flatMap((view) => grantRequestLines(view)),
			].join("\n"),
			details: {
				mode: "wait",
				runId,
				timedOut: false,
				permissionPending: true,
				state,
				waitedMs: stop.waitedMs,
				pendingPermissions: awaiting.map((view) => ({ ...view })),
			},
		};
	}
	if (stop.kind === "aborted") return { kind: "error", message: "monitor: wait aborted" };
	if (stop.kind === "mail")
		return {
			kind: "ok",
			output: OPERATOR_MAIL_YIELD_TEXT,
			details: {
				mode: "wait",
				runId,
				complete: false,
				timedOut: false,
				operatorMailPending: true,
				state,
				waitedMs: stop.waitedMs,
			},
		};
	if (stop.kind === "timeout") {
		const label = assignment ? "assignment" : "run";
		const output =
			waitSliceMs !== undefined
				? `${label} ${runId} is still ${state} after ${stop.waitedMs}ms. Waiting yielded at the ${waitSliceMs}ms cache-TTL wait slice to keep the provider prompt cache warm; it keeps running normally. Continue waiting with monitor(action="wait", target=${JSON.stringify(runId)}). Only monitor(action="cancel", target=${JSON.stringify(runId)}) if the result is no longer needed: canceling discards its work.`
				: `wait timed out after ${timeoutMs}ms: ${label} ${runId} is still ${state} and keeps running normally. Wait again or collect later. Only monitor(action="cancel", target=${JSON.stringify(runId)}) if the result is no longer needed: canceling discards its work.`;
		return {
			kind: "ok",
			output,
			details: {
				mode: "wait",
				runId,
				timedOut: true,
				state,
				waitedMs: stop.waitedMs,
				...(waitSliceMs !== undefined ? { waitSliced: true, waitSliceMs } : {}),
			},
		};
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
	const checkPending = (): boolean => {
		if (result.kind !== "ok" || result.details?.complete !== false) return true;
		const pendingRunIds = Array.isArray(result.details.pendingRunIds)
			? result.details.pendingRunIds.filter((entry): entry is string => typeof entry === "string")
			: [];
		const board = batchId.length > 0 ? (deps.dispatch.detached?.get(batchId)?.board ?? null) : null;
		awaiting =
			board !== null
				? collectiveRequestsAwaitingMain(
						deps.dispatch,
						pendingGrants({ grants: collectiveGrants(board.ledger, board.collective) }).map((grant) => grant.request),
					)
				: requestsAwaitingMain(deps.dispatch, pendingRunIds);
		if (awaiting.length > 0) return true;
		const pendingProposals = Array.isArray(result.details.pendingProposals) ? result.details.pendingProposals : [];
		const pendingTaskIds = Array.isArray(result.details.pendingTaskIds) ? result.details.pendingTaskIds : [];
		proposalPending = pendingRunIds.length === 0 && pendingTaskIds.length === 0 && pendingProposals.length > 0;
		return proposalPending;
	};
	let first = true;
	const stop = await waitUntil({
		done: async () => {
			if (!first) result = await collectRuns(deps, batchId, runIds, ownership);
			first = false;
			return checkPending();
		},
		timeoutMs,
		...(waitSliceMs !== undefined ? { waitSliceMs } : {}),
		...(signal !== undefined ? { signal } : {}),
		...(operatorMail !== undefined ? { operatorMail } : {}),
		subscribe: subscribeDispatch(deps.dispatch, batchId),
	});
	if (result.kind !== "ok") return result;
	if (awaiting.length > 0) {
		return {
			...result,
			output: [
				result.output,
				"",
				"A worker in this batch is waiting for your permission decision; collect stopped so you can answer it:",
				...awaiting.flatMap((view) => grantRequestLines(view)),
			].join("\n"),
			details: {
				...result.details,
				timedOut: false,
				permissionPending: true,
				waitedMs: stop.waitedMs,
				pendingPermissions: awaiting.map((view) => ({ ...view })),
			},
		};
	}
	if (proposalPending)
		return { ...result, details: { ...result.details, timedOut: false, proposalPending: true, waitedMs: stop.waitedMs } };
	if (stop.kind === "aborted") return { kind: "error", message: "monitor: collect aborted" };
	if (stop.kind === "mail")
		return {
			...result,
			output: `${result.output}\n\n${OPERATOR_MAIL_YIELD_TEXT}`,
			details: { ...result.details, complete: false, timedOut: false, operatorMailPending: true, waitedMs: stop.waitedMs },
		};
	if (stop.kind === "timeout") {
		const handle =
			batchId.length > 0
				? `monitor(action="collect", target=${JSON.stringify(batchId)})`
				: `monitor(action="collect", target=${JSON.stringify(runIds.length === 1 ? runIds[0] : runIds)})`;
		const tail =
			waitSliceMs !== undefined
				? `collect waited ${stop.waitedMs}ms and yielded at the ${waitSliceMs}ms cache-TTL wait slice to keep the provider prompt cache warm; the runs keep running normally. Continue waiting with ${handle}.`
				: `collect waited ${stop.waitedMs}ms; the runs keep running normally.`;
		return {
			...result,
			output: `${result.output}\n\n${tail}`,
			details: {
				...result.details,
				timedOut: true,
				waitedMs: stop.waitedMs,
				...(waitSliceMs !== undefined ? { waitSliced: true, waitSliceMs } : {}),
			},
		};
	}
	return { ...result, details: { ...result.details, timedOut: false, waitedMs: stop.waitedMs } };
}

/** The refusal for a run or assignment this session did not dispatch, or null when it did. */
function foreignRunError(
	deps: MonitorToolDeps,
	runId: string,
	options: ToolInvokeOptions | undefined,
): ToolResult | null {
	const run = deps.dispatch.getRun(runId);
	const assignment = deps.dispatch.assignments?.getStored(run?.lineage?.rootRunId ?? runId) ?? null;
	const owned = run ?? (assignment === null ? null : deps.dispatch.getRun(assignment.assignmentId));
	if (owned === null) return null;
	const ownership = ownershipFor(deps, options);
	if (ownership.ownsRun(owned)) return null;
	return {
		kind: "error",
		message: `monitor: run '${runId}' belongs to ${owningSessionPhrase(ownership, owned.sessionId)}; only the session that dispatched it can guide or cancel it`,
	};
}

function guideRun(deps: MonitorToolDeps, runId: string, message: string): ToolResult {
	if (message.length === 0) return { kind: "error", message: "monitor: action=guide requires a non-empty message" };
	try {
		deps.dispatch.steer(runId, message);
	} catch (err) {
		return {
			kind: "error",
			message: err instanceof Error ? err.message : String(err),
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
	const assignment = deps.dispatch.assignments?.getStored(runId) ?? null;
	if (!run && !assignment) return { kind: "error", message: `monitor: unknown run or assignment '${runId}'` };
	const assignmentId = assignment?.status === "running" ? assignment.assignmentId : undefined;
	if (assignmentId === undefined && (!run || runRecordEnded(run))) {
		return {
			kind: "error",
			message: `monitor: run or assignment '${runId}' already finished (state=${assignment?.status ?? (run ? runRecordWord(run) : "unknown")}); nothing to cancel`,
		};
	}
	if (deps.dispatch.abort(assignmentId ?? runId, MONITOR_CANCEL) === "too_late")
		return { kind: "error", message: `monitor: too late to cancel '${runId}'; landing or sealing has started` };
	if (assignmentId !== undefined) {
		return {
			kind: "ok",
			output: `cancellation signalled for assignment ${assignmentId}; its current attempt will finalize and no future attempt will start.`,
			details: { action: "cancel", runId: assignmentId, assignmentId },
		};
	}
	return {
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
	if (grants === undefined)
		return { kind: "error", message: "monitor: worker permission requests are not available in this context" };
	if (requestId.length === 0)
		return {
			kind: "error",
			message: `monitor: action=${action} requires request_id from the dispatch or monitor output`,
		};
	const outcome = await grants.decideAsMain({
		requestId,
		runId,
		decision: action,
		sessionId: options?.sessionId ?? null,
		autonomy: deps.getAutonomy?.() ?? "default",
		...(deps.getOperatorAutonomy ? { operatorAutonomy: deps.getOperatorAutonomy() } : {}),
		...(options?.turnConstraints !== undefined ? { turnConstraints: options.turnConstraints } : {}),
		...(options?.signal !== undefined ? { signal: options.signal } : {}),
	});
	if (!outcome.ok) {
		return {
			kind: "error",
			message: `monitor: ${outcome.message}`,
			details: { action, runId, requestId, ...(outcome.view !== undefined ? { request: { ...outcome.view } } : {}) },
		};
	}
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

function peerSessionIdOf(address: string): string | null {
	if (!address.startsWith("session:") || address.includes("@")) return null;
	return address.slice("session:".length);
}

function matchingAssignedTasks(host: MailHost, address: string): MailTaskView[] {
	const resolved = address === "creator" ? (host.creator() ?? address) : address;
	return host.tasks().assigned.filter((task) => task.assignee === resolved || task.assignee === address);
}

async function handlePeerTarget(
	action: string,
	target: { kind: "peer"; address: string } | { kind: "peer-task"; taskId: string },
	args: Record<string, unknown>,
	options: ToolInvokeOptions | undefined,
): Promise<ToolResult> {
	const sessionId = options?.sessionId;
	const host = sessionId === undefined ? undefined : mailHost(sessionId);
	const label = target.kind === "peer" ? target.address : `task:${target.taskId}`;
	if (host === undefined) {
		return { kind: "error", message: "monitor: agent mail is not running for this session yet" };
	}
	if (action === "cancel") {
		return {
			kind: "error",
			message: `monitor: peer target '${label}' is an independent session and cannot be canceled directly; guide it to stop with monitor(action="guide", target=${JSON.stringify(label)}, message="stop") or let its task deadline expire.`,
		};
	}
	if (action === "guide") {
		const message = typeof args.message === "string" ? args.message.trim() : "";
		if (message.length === 0) return { kind: "error", message: "monitor: action=guide requires a non-empty message" };
		let to = target.kind === "peer" ? target.address : "";
		if (target.kind === "peer-task") {
			const task = host.tasks().assigned.find((entry) => entry.taskId === target.taskId);
			if (task === undefined) return { kind: "error", message: `monitor: unknown assigned task '${target.taskId}'` };
			to = task.assignee;
		}
		const sent = await host.send({ to, text: message, urgent: true });
		if (sent.status === "refused") {
			return { kind: "error", message: `monitor: guide to ${to} refused: ${sent.reason}` };
		}
		return {
			kind: "ok",
			output: `guidance sent urgently to ${sent.to} (mail ${sent.id}, status=${sent.status}).`,
			details: { action: "guide", target: sent.to, status: sent.status, mailId: sent.id },
		};
	}
	if (action !== "status" && action !== "wait" && action !== "collect") {
		return {
			kind: "error",
			message: `monitor: action=${action} applies to worker runs, not peer sessions (use status, collect, wait, or guide).`,
		};
	}
	if (target.kind === "peer" && target.address.includes("@") && action === "status") {
		const remote = await host.watchRemote(target.address, 0, undefined, options?.signal);
		if (!remote.ok) return { kind: "error", message: `monitor: status for ${target.address} failed: ${remote.reason}` };
		const lines = [
			`peer ${target.address} state=${remote.view.state}${remote.view.surface ? ` surface=${remote.view.surface}` : ""}`,
			...remote.view.tasks.map((task) => `- task ${task.taskId} state=${task.state}: ${task.note}`),
		];
		return {
			kind: "ok",
			output: lines.join("\n"),
			details: { mode: "status", target: target.address, remote: remote.view },
		};
	}
	const findTasks = (): MailTaskView[] =>
		target.kind === "peer-task"
			? host.tasks().assigned.filter((entry) => entry.taskId === target.taskId)
			: matchingAssignedTasks(host, target.address);
	const waiting = action === "wait" || action === "collect";
	const fallback = action === "collect" ? COLLECT_DEFAULT_TIMEOUT_MS : WAIT_DEFAULT_TIMEOUT_MS;
	const { timeoutMs, waitSliceMs } = effectiveWaitTimeout(args.timeout_ms, fallback, options?.promptCacheTtlMs);
	let tasks = findTasks();
	if (waiting && tasks.length > 0) {
		const stop = await waitUntil({
			done: () => {
				tasks = findTasks();
				return tasks.every((task) => TASK_TERMINAL_STATES.has(task.state));
			},
			timeoutMs,
			...(waitSliceMs !== undefined ? { waitSliceMs } : {}),
			...(options?.signal !== undefined ? { signal: options.signal } : {}),
			...(options?.operatorMail !== undefined ? { operatorMail: options.operatorMail } : {}),
			pollMs: 250,
		});
		if (stop.kind === "aborted") return { kind: "error", message: `monitor: ${action} aborted` };
		if (stop.kind === "mail")
			return {
				kind: "ok",
				output: `peer tasks still running for ${label}:\n${tasks.map((t) => `- task ${t.taskId} state=${t.state}`).join("\n")}\n\n${OPERATOR_MAIL_YIELD_TEXT}`,
				details: { mode: action, target: label, complete: false, operatorMailPending: true, waitedMs: stop.waitedMs },
			};
		if (stop.kind === "timeout") {
			const note =
				waitSliceMs !== undefined
					? `yielded at the ${waitSliceMs}ms cache-TTL wait slice; continue with monitor(action=${JSON.stringify(action)}, target=${JSON.stringify(label)}).`
					: `timed out after ${timeoutMs}ms; peer task(s) keep running.`;
			return {
				kind: "ok",
				output: `${action} pending for ${label}: ${note}\n${tasks.map((t) => `- task ${t.taskId} state=${t.state}`).join("\n")}`,
				details: {
					mode: action,
					target: label,
					complete: false,
					timedOut: true,
					waitedMs: stop.waitedMs,
					...(waitSliceMs !== undefined ? { waitSliced: true, waitSliceMs } : {}),
				},
			};
		}
	}
	if (tasks.length > 0) {
		const turnEnds = new Map<string, Awaited<ReturnType<typeof readPeerTurnEnd>>>();
		for (const task of tasks) {
			const sid = peerSessionIdOf(task.assignee);
			if (sid !== null && !turnEnds.has(task.assignee)) turnEnds.set(task.assignee, await readPeerTurnEnd(sid));
		}
		const complete = tasks.every((task) => TASK_TERMINAL_STATES.has(task.state));
		const lines = [
			`peer ${action}${waiting && complete ? " complete" : ""} for ${label}:`,
			...tasks.flatMap((task) => formatPeerTaskReceipt(task, turnEnds.get(task.assignee) ?? null)),
		];
		return {
			kind: "ok",
			output: lines.join("\n"),
			details: {
				mode: action,
				target: label,
				complete,
				tasks: tasks.map((task) => ({
					taskId: task.taskId,
					assignee: task.assignee,
					state: task.state,
					...(task.note !== undefined ? { note: task.note } : {}),
					...(turnEnds.get(task.assignee)?.id ? { turnEndId: turnEnds.get(task.assignee)?.id } : {}),
				})),
			},
		};
	}
	if (target.kind === "peer-task") {
		return { kind: "error", message: `monitor: unknown assigned task '${target.taskId}'` };
	}
	const resolved = target.address === "creator" ? (host.creator() ?? target.address) : target.address;
	const listing = host.list().find((entry) => entry.address === resolved || entry.name === target.address);
	if (action === "status") {
		if (listing === undefined) return { kind: "error", message: `monitor: unknown peer session '${target.address}'` };
		const sid = peerSessionIdOf(listing.address);
		const end = sid !== null ? await readPeerTurnEnd(sid) : null;
		const lines = [
			`peer ${listing.address}${listing.name ? ` (${listing.name})` : ""} relation=${listing.relation} state=${listing.state ?? "unknown"}${listing.surface ? ` surface=${listing.surface}` : ""}`,
			...(end !== null ? [formatTurnEndRef(end)] : []),
		];
		return {
			kind: "ok",
			output: lines.join("\n"),
			details: { mode: "status", target: listing.address, state: listing.state, ...(end ? { turnEndId: end.id } : {}) },
		};
	}
	const mails = host.inbox().filter((mail) => mail.origin.includes(resolved.slice(0, 16)));
	if (mails.length > 0) {
		return {
			kind: "ok",
			output: mails.map((mail) => mail.text).join("\n\n"),
			details: { mode: action, target: resolved, complete: true, mails: mails.length },
		};
	}
	return { kind: "error", message: `monitor: no assigned task or waiting mail for '${target.address}'` };
}

async function handlePlanTarget(
	deps: MonitorToolDeps,
	action: string,
	batchId: string,
	args: Record<string, unknown>,
	options: ToolInvokeOptions | undefined,
	ownership: DispatchOwnership,
): Promise<ToolResult> {
	if (action === "guide") {
		return {
			kind: "error",
			message: `monitor: plan '${batchId}' has multiple runs; guide one worker with monitor(action="guide", target="<run_id>", message=...) or edit an open collective with gateway(op="call", capability="graph", ...).`,
		};
	}
	if (action === "collect" || action === "wait") {
		const fallback = action === "collect" ? COLLECT_DEFAULT_TIMEOUT_MS : WAIT_DEFAULT_TIMEOUT_MS;
		const { timeoutMs, waitSliceMs } = effectiveWaitTimeout(args.timeout_ms, fallback, options?.promptCacheTtlMs);
		return runCollect(deps, batchId, [], timeoutMs, options?.signal, ownership, options?.operatorMail, waitSliceMs);
	}
	if (action === "cancel") {
		const record = deps.dispatch.detached?.get(batchId) ?? null;
		const liveCol = deps.dispatch.collectives?.get(batchId) ?? null;
		if (record !== null && !ownership.ownsBatch(record)) {
			return {
				kind: "error",
				message: `monitor: plan '${batchId}' belongs to another session; only the session that dispatched it can cancel it`,
			};
		}
		if (record === null && liveCol !== null) {
			const check = editableCollective(
				deps.dispatch.collectives,
				{ collective: batchId },
				options?.sessionId ?? deps.dispatch.owner?.().sessionId ?? null,
			);
			if (!check.ok) return { kind: "error", message: `monitor: ${check.reason}` };
		}
		const runIds = record
			? record.runs.map((entry) => entry.assignmentId)
			: liveCol
				? deps.dispatch
						.listRuns(undefined, (run) => !runRecordEnded(run) && ownership.ownsRun(run))
						.filter(
							(run) =>
								run.ledgerLocator?.ledger === liveCol.ledgerId && run.ledgerLocator?.collective === liveCol.collectiveId,
						)
						.map((run) => run.id)
				: [];
		if (record === null && liveCol === null) return { kind: "error", message: `monitor: unknown plan '${batchId}'` };
		const canceledIds: string[] = [];
		for (const id of runIds) {
			const res = cancelRun(deps, id);
			if (res.kind === "ok") canceledIds.push(id);
		}
		if (canceledIds.length === 0)
			return { kind: "error", message: `monitor: plan '${batchId}' has no running workers left to cancel` };
		return {
			kind: "ok",
			output: `cancellation signalled for ${canceledIds.length} run(s) in plan ${batchId}: ${canceledIds.join(", ")}.`,
			details: { action: "cancel", target: batchId, canceledRunIds: canceledIds },
		};
	}
	if (action === "status") {
		const record = deps.dispatch.detached?.get(batchId) ?? null;
		const liveCol = deps.dispatch.collectives?.get(batchId) ?? null;
		const match = COLLECTIVE_BATCH_ID.exec(batchId);
		const boardRef =
			record?.board ??
			(liveCol ? { ledger: liveCol.ledgerId, collective: liveCol.collectiveId } : null) ??
			(match?.[1] && match[2] ? { ledger: match[1], collective: match[2] } : null);
		if (record !== null && !ownership.collectsBatch(record) && !ownership.inherits(record)) {
			return {
				kind: "error",
				message: `monitor: plan '${batchId}' belongs to another session; only its owning session can inspect it`,
			};
		}
		const view = readCollectiveView(boardRef);
		if (record === null && view === null) return { kind: "error", message: `monitor: unknown plan '${batchId}'` };
		const lines = [`plan ${batchId}${record?.collectedAt ? " (collected)" : ""}:`];
		if (record !== null) {
			for (const entry of record.runs) {
				const run = deps.dispatch.getRun(entry.assignmentId) ?? deps.dispatch.getRun(entry.runId);
				const asgn = deps.dispatch.assignments?.getStored(entry.assignmentId);
				lines.push(
					`- ${entry.assignmentId} agent=${entry.agentId} state=${asgn?.status ?? (run ? runRecordWord(run) : "missing")}`,
				);
			}
		}
		if (view !== null) {
			for (const task of view.tasks) lines.push(`- task ${task.id} rev=${task.rev} state=${task.state}`);
			const proposals = view.close === undefined ? pendingGraphProposals(view) : [];
			lines.push(...pendingProposalLines(view.id, proposals));
		}
		return { kind: "ok", output: lines.join("\n"), details: { mode: "status", target: batchId } };
	}
	return {
		kind: "error",
		message: `monitor: action=${action} observes or decides one worker run; call monitor(action="status", target=${JSON.stringify(batchId)}) to see its run ids.`,
	};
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
	if (raw.startsWith("job-") || deps.jobs?.status(raw) != null) return { kind: "job", id: raw };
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
	let listed = listRuns(deps, options);
	if (listed.kind === "error") return listed;
	if (deps.jobs) {
		const jobs = listJobMonitor(deps.jobs);
		if (jobs.kind === "ok") {
			listed = {
				kind: "ok",
				output: `${listed.output}\n\n${jobs.output}`,
				details: { ...listed.details, ...jobs.details },
			};
		}
	}
	const shells = deps.backgroundWork?.list(options?.sessionId) ?? [];
	if (shells.length > 0) {
		const shellLines = shells.map(
			(shell) => `${shell.id} ${shell.state}  ${backgroundShellLabel(shell.command)}${backgroundShellDeadlineNote(shell)}`,
		);
		listed = {
			kind: "ok",
			output: `${listed.output}\n\nbackground commands:\n${shellLines.join("\n")}`,
			details: {
				...listed.details,
				shellCount: shells.length,
				shells: shells.map((shell) => ({ id: shell.id, state: shell.state, command: shell.command })),
			},
		};
	}
	const host = options?.sessionId ? mailHost(options.sessionId) : undefined;
	if (host !== undefined) {
		const peers = host.list().filter((entry) => entry.reachable);
		const assigned = host.tasks().assigned;
		if (peers.length > 0 || assigned.length > 0) {
			const peerLines = [
				...peers.map((p) => `- ${p.address}${p.name ? ` (${p.name})` : ""} ${p.relation} ${p.state ?? "unknown"}`),
				...assigned.map((t) => `- task:${t.taskId} to ${t.assignee} state=${t.state}`),
			];
			listed = {
				kind: "ok",
				output: `${listed.output}\n\npeer sessions and tasks:\n${peerLines.join("\n")}`,
				details: { ...listed.details, peerCount: peers.length, assignedTaskCount: assigned.length },
			};
		}
	}
	return listed;
}

export function createMonitorTool(deps: MonitorToolDeps): BuiltinToolSurface {
	return {
		...monitorToolSurface,
		async run(args, options): Promise<ToolResult> {
			const rawTargets = Array.isArray(args.target)
				? args.target
						.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
						.map((s) => s.trim())
				: null;
			const singleTarget =
				typeof args.target === "string"
					? args.target.trim()
					: rawTargets !== null && rawTargets.length === 1
						? (rawTargets[0] ?? "")
						: "";
			const hasTarget = singleTarget.length > 0 || (rawTargets !== null && rawTargets.length > 0);
			const action = typeof args.action === "string" ? args.action : hasTarget ? "status" : "list";
			if (!Object.hasOwn(MONITOR_ACTION_POLICY, action)) {
				return {
					kind: "error",
					message: `monitor: action must be one of ${Object.keys(MONITOR_ACTION_POLICY).join(", ")}; got '${action}'`,
				};
			}
			if (action === "list") return listAll(deps, options);
			const ownership = ownershipFor(deps, options);
			if (rawTargets !== null && rawTargets.length > 1) {
				if (action !== "collect") {
					return {
						kind: "error",
						message: `monitor: action=${action} acts on one target; got ${rawTargets.length} targets. Pass one target, or use action="collect" for multiple runs`,
					};
				}
				const { timeoutMs, waitSliceMs } = effectiveWaitTimeout(
					args.timeout_ms,
					COLLECT_DEFAULT_TIMEOUT_MS,
					options?.promptCacheTtlMs,
				);
				return runCollect(deps, "", rawTargets, timeoutMs, options?.signal, ownership, options?.operatorMail, waitSliceMs);
			}
			if (singleTarget.length === 0) {
				return {
					kind: "error",
					message: `monitor: action=${action} requires target; call monitor(action="list") first to see running targets`,
				};
			}
			const resolved = resolveTarget(singleTarget, deps, options?.sessionId);
			if (resolved.kind === "shell") {
				if (action === "status" || action === "peek")
					return backgroundShellStatus(deps.backgroundWork, resolved.id, options?.sessionId, action);
				if (action === "collect" || action === "wait") {
					const fallback = action === "collect" ? COLLECT_DEFAULT_TIMEOUT_MS : WAIT_DEFAULT_TIMEOUT_MS;
					const { timeoutMs, waitSliceMs } = effectiveWaitTimeout(args.timeout_ms, fallback, options?.promptCacheTtlMs);
					return collectBackgroundShell(
						deps.backgroundWork,
						resolved.id,
						timeoutMs,
						options?.signal,
						options?.operatorMail,
						waitSliceMs,
						options?.sessionId,
					);
				}
				if (action === "cancel")
					return cancelBackgroundShell(deps.backgroundWork, resolved.id, options?.sessionId, options?.signal);
				if (action === "guide")
					return {
						kind: "error",
						message: `monitor: background shell '${resolved.id}' has no stdin steering channel; cancel it with monitor(action="cancel", target=${JSON.stringify(resolved.id)}) and run a new command.`,
					};
				return {
					kind: "error",
					message: `monitor: action=${action} applies to worker runs, not background shells (use status, peek, collect, or cancel).`,
				};
			}
			if (resolved.kind === "job") return runJobMonitor(deps.jobs, resolved.id, action, args, options);
			if (resolved.kind === "peer" || resolved.kind === "peer-task")
				return handlePeerTarget(action, resolved, args, options);
			if (resolved.kind === "fleet") {
				if (action === "guide")
					return {
						kind: "error",
						message: `monitor: playbook root '${resolved.rootId}' has multiple step runs; inspect step run ids with action="status" and guide one run.`,
					};
				if (action === "approve" || action === "deny")
					return {
						kind: "error",
						message: `monitor: answer permission requests on the specific worker run id from monitor(action="status", target=${JSON.stringify(resolved.rootId)}).`,
					};
				if (action === "cancel") {
					const rootRec = readFleetRootRecord(resolved.rootId);
					if (rootRec === null) return { kind: "error", message: `monitor: unknown fleet root '${resolved.rootId}'` };
					if (!ownership.inProject(rootRec.cwd))
						return {
							kind: "error",
							message: `monitor: fleet root '${resolved.rootId}' belongs to another project; only sessions in that project can cancel it`,
						};
					const active = deps.dispatch
						.listRuns(undefined, (run) => !runRecordEnded(run) && ownership.ownsRun(run))
						.filter((run) => run.lineage?.rootRunId === resolved.rootId || run.id === resolved.rootId);
					if (active.length === 0)
						return {
							kind: "error",
							message: `monitor: playbook root '${resolved.rootId}' has no active worker runs owned by this session to cancel.`,
						};
					for (const run of active) deps.dispatch.abort(run.id, MONITOR_CANCEL);
					return {
						kind: "ok",
						output: `cancellation signalled for ${active.length} active step run(s) of ${resolved.rootId}: ${active.map((r) => r.id).join(", ")}.`,
						details: { action: "cancel", target: resolved.rootId, canceledRunIds: active.map((r) => r.id) },
					};
				}
				const fallback = action === "collect" ? COLLECT_DEFAULT_TIMEOUT_MS : WAIT_DEFAULT_TIMEOUT_MS;
				const waitTimeout =
					action === "wait" || action === "collect"
						? effectiveWaitTimeout(args.timeout_ms, fallback, options?.promptCacheTtlMs)
						: { timeoutMs: fallback, waitSliceMs: undefined };
				return monitorFleetRoot({
					rootId: resolved.rootId,
					mode: action as "status" | "peek" | "record" | "answer" | "wait" | "collect" | "tools",
					timeoutMs: waitTimeout.timeoutMs,
					...(waitTimeout.waitSliceMs !== undefined ? { waitSliceMs: waitTimeout.waitSliceMs } : {}),
					signal: options?.signal,
					ownership,
					...(deps.fleetRuns !== undefined ? { onCollected: deps.fleetRuns.markCollected } : {}),
					...(options?.operatorMail !== undefined ? { operatorMail: options.operatorMail } : {}),
				});
			}
			if (resolved.kind === "plan") return handlePlanTarget(deps, action, resolved.batchId, args, options, ownership);
			// Worker run target
			const runId = resolved.runId;
			if (action === "approve" || action === "deny")
				return decideGrant(deps, runId, action, typeof args.request_id === "string" ? args.request_id.trim() : "", options);
			if (action === "guide" || action === "cancel") {
				const foreign = foreignRunError(deps, runId, options);
				if (foreign !== null) return foreign;
				return action === "guide"
					? guideRun(deps, runId, typeof args.message === "string" ? args.message.trim() : "")
					: cancelRun(deps, runId);
			}
			if (action === "collect") {
				const { timeoutMs, waitSliceMs } = effectiveWaitTimeout(
					args.timeout_ms,
					COLLECT_DEFAULT_TIMEOUT_MS,
					options?.promptCacheTtlMs,
				);
				return runCollect(deps, "", [runId], timeoutMs, options?.signal, ownership, options?.operatorMail, waitSliceMs);
			}
			if (action === "wait") {
				const { timeoutMs, waitSliceMs } = effectiveWaitTimeout(
					args.timeout_ms,
					WAIT_DEFAULT_TIMEOUT_MS,
					options?.promptCacheTtlMs,
				);
				return runWait(deps, runId, timeoutMs, options?.signal, ownership, options?.operatorMail, waitSliceMs);
			}
			if (action === "status") return runStatus(deps, runId, ownership);
			if (action === "peek") return runPeek(deps, runId, ownership);
			if (action === "tools") return runTools(deps, runId, ownership);
			if (action === "answer") return runAnswer(deps, runId, ownership, args.offset);
			return runRecord(deps, runId, ownership);
		},
	};
}
