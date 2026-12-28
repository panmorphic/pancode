// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { formatElapsed } from "../core/format-time.js";
import type { JobRecord } from "../core/job-types.js";
import { jobIsComplete } from "../domains/scheduling/index.js";
import type { BuiltinToolSurface } from "./builtin-tool-catalog.js";
import type { JobOperations } from "./job-types.js";
import { waitUntil } from "./monitor-collect.js";
import { monitorToolSurface } from "./monitor-surface.js";
import { cacheWaitSliceMs, OPERATOR_MAIL_YIELD_TEXT, type ToolInvokeOptions } from "./registry/contract.js";
import type { ToolResult } from "./tool-spec.js";

function jobLine(job: JobRecord): string {
	const deliveryDuration = job.delivery?.durationMs !== undefined ? ` (${formatElapsed(job.delivery.durationMs)})` : "";
	return `job ${job.id}: ${job.state}${job.reason ? ` (${job.reason})` : ""}; runner=${job.spec.runner.kind}; allow=${job.spec.constraints?.allowedTools === undefined ? "inherited" : JSON.stringify(job.spec.constraints.allowedTools)}; starts=${job.starts}/${job.spec.count ?? "deadline"}; settled=${job.settled}; every=${job.spec.intervalMs}ms; timeout=${job.spec.timeoutMs}ms; next=${job.nextDueAt === null ? "none" : new Date(job.nextDueAt).toISOString()}; active=${job.active?.id ?? "none"}; pending=${job.pending?.id ?? "none"}${job.pendingReason ? ` (${job.pendingReason})` : ""}; delivery=${job.delivery?.state ?? "none"}${deliveryDuration}; complete=${jobIsComplete(job)}; costUsd=${job.costUsd ?? "not measured"}${job.persistenceError ? `; persistence=${job.persistenceError}` : ""}`;
}

export function listJobMonitor(jobs: JobOperations): ToolResult {
	const all = jobs.list();
	const shown = [...all].sort((left, right) => right.createdAt - left.createdAt).slice(0, 20);
	return {
		kind: "ok",
		output: shown.length
			? `jobs (this conversation, ${shown.length} of ${all.length}):\n${shown.map(jobLine).join("\n")}`
			: "No interval jobs recorded for this conversation.",
		details: { jobs: shown, jobCount: all.length },
	};
}

/** Observation never consumes or cancels a controller delivery (#411). */
export async function runJobMonitor(
	jobs: JobOperations | undefined,
	id: string,
	action: string,
	args: Record<string, unknown>,
	options?: ToolInvokeOptions,
): Promise<ToolResult> {
	if (!jobs)
		return {
			kind: "error",
			message: "monitor: this host has no session-owned job controller. Use an attended terminal or ACP conversation.",
		};
	if (action === "guide")
		return {
			kind: "error",
			message: `monitor: job '${id}' runs a fixed spec and cannot be guided; cancel it with monitor(action="cancel", target=${JSON.stringify(id)}) and create a replacement with job.`,
		};
	if (action === "cancel")
		return jobs.invoke(
			{ action: "cancel", job_id: id },
			options?.sessionId !== undefined ? { sessionId: options.sessionId } : undefined,
		);
	if (action !== "status" && action !== "wait" && action !== "collect")
		return {
			kind: "error",
			message: `monitor: action=${action} does not apply to job '${id}'; jobs carry occurrence evidence, not worker run records (use status, wait, collect, or cancel).`,
		};
	const waiting = action === "wait" || action === "collect";
	const timeout = args.timeout_ms ?? (action === "collect" ? 600_000 : 60_000);
	if (waiting && (typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 600_000))
		return { kind: "error", message: "monitor: job wait timeout_ms must be an integer from 1 through 600000." };
	const slice = waiting ? cacheWaitSliceMs(options?.promptCacheTtlMs) : undefined;
	const waitSliceMs = slice !== undefined && (timeout as number) > slice ? slice : undefined;
	let job = jobs.status(id);
	if (!job)
		return { kind: "error", message: "monitor: unknown job or creator session/process/cwd ownership does not match." };
	if (
		waiting &&
		options?.turnId !== undefined &&
		!jobIsComplete(job) &&
		(job.spec.runner.kind === "main" || job.spec.onMatch.kind === "main_turn")
	) {
		return {
			kind: "ok",
			output: `${jobLine(job)}\nPending: this caller occupies the main conversation lane needed by this job or its match analysis. End the current turn, then inspect status or collect from the operator host. Observation did not complete or cancel the job.`,
			details: { job, complete: false, pendingCapacity: "caller occupies main conversation" },
		};
	}
	const stop = waiting
		? await waitUntil({
				done: () => {
					job = jobs.status(id);
					return !job || jobIsComplete(job);
				},
				timeoutMs: waitSliceMs ?? (timeout as number),
				...(waitSliceMs !== undefined ? { waitSliceMs } : {}),
				...(options?.signal !== undefined ? { signal: options.signal } : {}),
				...(options?.operatorMail !== undefined ? { operatorMail: options.operatorMail } : {}),
				subscribe: (wake) => jobs.subscribe((view) => view.id === id && wake()),
			})
		: { kind: "settled" as const, waitedMs: 0 };
	job = jobs.status(id);
	if (!job)
		return { kind: "error", message: "monitor: the creator conversation changed while waiting; this observation ended." };
	const complete = jobIsComplete(job);
	if (waiting && stop.kind === "mail" && !complete) {
		return {
			kind: "ok",
			output: `${jobLine(job)}\nsession=${job.owner.sessionId}; cwd=${job.owner.cwd}\n${OPERATOR_MAIL_YIELD_TEXT}`,
			details: {
				job,
				complete: false,
				timedOut: false,
				canceled: false,
				operatorMailPending: true,
				waitedMs: stop.waitedMs,
			},
		};
	}
	const timedOut = waiting && stop.kind === "timeout" && !complete;
	const canceled = waiting && stop.kind === "aborted" && !complete;
	const slicedWaitMs = timedOut ? waitSliceMs : undefined;
	const lastOcc = job.history.at(-1);
	const last = lastOcc?.evidence;
	const lastDuration = lastOcc?.durationMs !== undefined ? `; duration=${formatElapsed(lastOcc.durationMs)}` : "";
	const refs = last?.evidenceRefs?.length ? `; refs=${last.evidenceRefs.join(",")}` : "";
	const waitLine = !waiting
		? ""
		: slicedWaitMs !== undefined
			? `\n${action}: yielded at the ${slicedWaitMs}ms cache-TTL wait slice after ${stop.waitedMs}ms to keep the provider prompt cache warm; the job keeps running normally. Continue with monitor(action=${JSON.stringify(action)}, target=${JSON.stringify(id)}).`
			: `\n${action}: ${canceled ? "observation cancelled" : timedOut ? "timed out" : "settled"}`;
	return {
		kind: "ok",
		output: `${jobLine(job)}\nsession=${job.owner.sessionId}; cwd=${job.owner.cwd}${waitLine}${last ? `\nlast occurrence (${lastOcc?.id ?? "unknown"}): ${last.outcome}${lastDuration}${refs}; displayTruncated=${last.truncated}; jsonComplete=${last.jsonComplete}\n${last.summary}` : ""}`,
		details: {
			mode: action,
			job,
			complete,
			timedOut,
			canceled,
			...(slicedWaitMs !== undefined ? { waitSliced: true, waitSliceMs: slicedWaitMs, waitedMs: stop.waitedMs } : {}),
		},
	};
}

export function createJobMonitorTool(jobs: JobOperations): BuiltinToolSurface {
	return {
		...monitorToolSurface,
		async run(args, options) {
			const raw = typeof args.target === "string" ? args.target.trim() : "";
			const id = raw.startsWith("job:") ? raw.slice(4).trim() : raw;
			const action = typeof args.action === "string" ? args.action : id ? "status" : "list";
			if (action === "list" && !id) return listJobMonitor(jobs);
			if (!id)
				return {
					kind: "error",
					message: "monitor: worker monitoring is unavailable on this host; pass a job target or action=list.",
				};
			return runJobMonitor(jobs, id, action, args, options);
		},
	};
}
