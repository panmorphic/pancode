// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { hostname } from "node:os";
import { fitsUtf8Bytes, truncateUtf8 } from "../core/truncate-utf8.js";
import { pancodeStateDir } from "../core/xdg.js";
import { writeRootCancelRequest } from "../domains/dispatch/cancel-requests.js";
import { fleetEndLines, fleetEndStepRuns } from "../domains/dispatch/fleet-end-document.js";
import {
	type FleetRootRecord,
	type FleetRootState,
	fleetRootResultNotSavedMessage,
	fleetRootState,
	readFleetResult,
	readFleetRootRecord,
} from "../domains/dispatch/fleet-root-record.js";
import { BATCH_RESULT_BYTES } from "../domains/dispatch/handback.js";
import type { DispatchOwnership } from "../domains/dispatch/ownership.js";
import { runPlacement } from "../domains/dispatch/report-words.js";
import { readFleetRun } from "../domains/dispatch/state.js";
import { inspectRunTrustStatus } from "../domains/evidence/trust-status.js";
import { readRunRecord } from "../domains/telemetry/index.js";
import { monitorErr as err, waitUntil, waitYieldResult } from "./monitor-collect.js";
import type { OperatorMailChannel } from "./registry/contract.js";
import type { ToolResult } from "./tool-spec.js";

/**
 * monitor on a fleet root (`fleet-…`): a playbook run, from any surface or process, answered from its durable root
 * record, its plan record and its sealed fleet_end document. status reports where it stands, wait and collect block
 * until it seals, record returns the document itself. A root's steps are ordinary runs, so peek and tools observe
 * those by the run ids status names.
 */

const POLL_MS = 250;
const DOCUMENT_MAX_BYTES = 14 * 1024;
const STEP_ANSWER_MAX_BYTES = 2 * 1024;
const STEP_ANSWERS_MAX_BYTES = 8 * 1024;

interface FleetRootView {
	record: FleetRootRecord;
	state: FleetRootState;
	document: Record<string, unknown> | null;
}

function readView(rootId: string): FleetRootView | null {
	const record = readFleetRootRecord(rootId);
	if (!record) return null;
	const document = readFleetResult(rootId);
	return { record, state: fleetRootState(record, document !== null), document };
}

function runningLines(view: FleetRootView): string[] {
	const { record } = view;
	const plan = readFleetRun(record.rootId);
	const lines = plan
		? [
				...plan.steps.map(
					({ stepId, result }) => `- ${stepId} ${result.succeeded ? "succeeded" : "failed"} run=${result.terminalRunId}`,
				),
				...(() => {
					const done = new Set(plan.steps.map((s) => s.stepId));
					const left = plan.stepIds.filter((id) => !done.has(id));
					return left.length ? [`not settled: ${left.join(", ")}`] : [];
				})(),
			]
		: [];
	const summary = plan ? `, ${plan.steps.length} of ${plan.stepIds.length} steps settled` : "";
	if (view.state === "result_not_saved")
		return [
			`fleet ${record.playbook}: ${fleetRootResultNotSavedMessage(record.rootId, record.resultError)}${summary}`,
			...lines,
		];
	const status =
		view.state === "orphaned"
			? `orphaned: its owner (pid ${record.pid} on ${record.host}) is gone and the root never sealed`
			: "running";
	return [`fleet ${record.playbook} root=${record.rootId}: ${status}${summary}`, ...lines];
}

function viewDetails(view: FleetRootView): Record<string, unknown> {
	return {
		runId: view.record.rootId,
		fleetRoot: true,
		playbook: view.record.playbook,
		state: view.state,
		...(view.state === "result_not_saved" && view.record.resultError ? { resultError: view.record.resultError } : {}),
		...(view.document ? { fleetEnd: view.document } : {}),
	};
}

const viewLines = (view: FleetRootView): string[] =>
	view.document
		? fleetEndLines(view.document)
		: view.state === "sealed"
			? [`fleet ${view.record.playbook} root=${view.record.rootId}: sealed without a readable fleet result`]
			: runningLines(view);

function stepAnswerLines(document: Readonly<Record<string, unknown>>): string[] {
	const lines: string[] = [];
	let budget = STEP_ANSWERS_MAX_BYTES;
	for (const { stepId, runId } of fleetEndStepRuns(document)) {
		const record = readRunRecord(pancodeStateDir(), runId);
		if (!record?.settled || inspectRunTrustStatus(record).integrity.state !== "verified") continue;
		const answer = record.result?.state === "resolved" ? record.result.value.output?.text.trim() : undefined;
		if (!answer) continue;
		const placement = runPlacement(record.settled);
		const rest = `monitor(action="answer", target="${runId}")`;
		const limit = Math.min(STEP_ANSWER_MAX_BYTES, budget);
		const marker = `\n[answer cut; ${rest} has all of it]`;
		const markerBytes = Buffer.byteLength(marker, "utf8");
		if (limit <= 0 || (Buffer.byteLength(answer, "utf8") > limit && limit <= markerBytes)) {
			if (limit > 0) budget = 0;
			lines.push(`${stepId} answer: ${rest} · ${placement}`);
			continue;
		}
		const shown = Buffer.byteLength(answer, "utf8") <= limit ? answer : truncateUtf8(answer, limit - markerBytes, marker);
		budget -= Buffer.byteLength(shown, "utf8");
		lines.push(`${stepId} answer (run=${runId} ${placement}):`, shown);
	}
	return lines;
}

async function waitForSeal(
	rootId: string,
	view: FleetRootView,
	mode: "wait" | "collect",
	timeoutMs: number,
	signal: AbortSignal | undefined,
	operatorMail?: OperatorMailChannel,
	waitSliceMs?: number,
): Promise<ToolResult> {
	let current = view;
	const stop = await waitUntil({
		done: () => {
			current = readView(rootId) ?? current;
			return current.state !== "running";
		},
		timeoutMs,
		...(waitSliceMs !== undefined ? { waitSliceMs } : {}),
		...(signal !== undefined ? { signal } : {}),
		...(operatorMail !== undefined ? { operatorMail } : {}),
		pollMs: POLL_MS,
	});
	const waitedMs = stop.waitedMs;
	if (stop.kind !== "settled") {
		const note =
			waitSliceMs !== undefined
				? `${mode} waited ${waitedMs}ms and yielded at the ${waitSliceMs}ms cache-TTL wait slice to keep the provider prompt cache warm: fleet root ${rootId} keeps running normally. Continue waiting with monitor(action=${JSON.stringify(mode)}, target=${JSON.stringify(rootId)}).`
				: `${mode} waited ${waitedMs}ms: fleet root ${rootId} keeps running normally. Wait again or collect later.`;
		return waitYieldResult(
			mode,
			stop,
			runningLines(current).join("\n"),
			{ ...viewDetails(current), mode, complete: false },
			note,
		);
	}
	if (current.state === "result_not_saved")
		return {
			kind: "error",
			message: viewLines(current).join("\n"),
			details: { ...viewDetails(current), mode, timedOut: false, complete: false, waitedMs },
		};
	const answers = current.document !== null ? stepAnswerLines(current.document) : [];
	let output = [`${mode} complete after ${waitedMs}ms:`, ...viewLines(current), ...answers].join("\n");
	if (mode === "collect" && !fitsUtf8Bytes(output, BATCH_RESULT_BYTES)) {
		const pointer = `\n[fleet result cut; monitor(action="record", target=${JSON.stringify(rootId)}) has the fleet record]`;
		output = truncateUtf8(output, BATCH_RESULT_BYTES - Buffer.byteLength(pointer), pointer);
	}
	return { kind: "ok", output, details: { ...viewDetails(current), mode, timedOut: false, complete: true, waitedMs } };
}

export async function monitorFleetRoot(input: {
	rootId: string;
	mode: string;
	timeoutMs: number;
	waitSliceMs?: number;
	signal: AbortSignal | undefined;
	ownership: DispatchOwnership;
	onCollected?: (rootId: string) => void;
	operatorMail?: OperatorMailChannel;
}): Promise<ToolResult> {
	const { rootId, mode } = input;
	if (mode === "guide")
		return err(
			`playbook root '${rootId}' has multiple step runs; inspect step run ids with action="status" and guide one run.`,
		);
	if (mode === "approve" || mode === "deny")
		return err(
			`answer permission requests on the specific worker run id from monitor(action="status", target=${JSON.stringify(rootId)}).`,
		);
	const view = readView(rootId);
	if (!view) return err(`unknown fleet root '${rootId}'`);
	if (!input.ownership.inProject(view.record.cwd))
		return err(`fleet root '${rootId}' belongs to another project; only sessions in that project can inspect it`);
	if (mode === "cancel") {
		if (
			!view.record.session ||
			view.record.session !== input.ownership.owner.sessionId ||
			view.record.host !== hostname()
		)
			return err(`only the owning session on ${view.record.host} can cancel fleet root '${rootId}'`);
		if (view.state !== "running") return err(`fleet root '${rootId}' is ${view.state}; nothing to cancel`);
		writeRootCancelRequest(rootId, "canceled through monitor by the dispatching session");
		return {
			kind: "ok",
			output: `cancellation requested for fleet root ${rootId}.`,
			details: { action: "cancel", target: rootId },
		};
	}
	if (mode === "peek" || mode === "tools")
		return err(
			`fleet root '${rootId}' is a playbook run, not one worker run; action=status names its step run ids, which action=${mode} observes`,
		);
	if (mode === "wait" || mode === "collect") {
		const result = await waitForSeal(
			rootId,
			view,
			mode,
			input.timeoutMs,
			input.signal,
			input.operatorMail,
			input.waitSliceMs,
		);
		if (
			(result.kind === "ok" && result.details?.complete === true && result.details.fleetEnd !== undefined) ||
			result.details?.state === "result_not_saved"
		)
			input.onCollected?.(rootId);
		return result;
	}
	if (mode === "status")
		return { kind: "ok", output: viewLines(view).join("\n"), details: { ...viewDetails(view), mode } };
	if (!view.document)
		return view.state === "result_not_saved"
			? { kind: "error", message: `monitor: ${viewLines(view)[0]}`, details: { ...viewDetails(view), mode } }
			: err(`fleet root '${rootId}' has not sealed (state=${view.state}); try action="status" or action="wait"`);
	return { kind: "ok", output: fleetEndAnswer(view.document), details: { ...viewDetails(view), mode } };
}

/** A sealed root's answer to the model: the fleet_end summary lines, each step's answer, then the document, bounded. */
export function fleetEndAnswer(document: Readonly<Record<string, unknown>>): string {
	const json = truncateUtf8(JSON.stringify(document, null, 2), DOCUMENT_MAX_BYTES, "\n[fleet_end document truncated]");
	return [...fleetEndLines(document), ...stepAnswerLines(document), "", json].join("\n");
}
