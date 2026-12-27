// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The segments one worker's run reads as. `src/domains/dispatch/run-feed-fold.ts` builds them from the run's feed, and
 * the Agents view, the worker tab and `pancode fleet view` draw them.
 *
 * Browser-safe (`rule22`): no Node builtins, no value imports outside `src/core/views/**`.
 * Sanitization, secret redaction, glyph tables and money formatting stay in the renderers.
 */

import type { WorkerCommandOutputPreview } from "../../domains/dispatch/run-event-journal.js";
import type { RunEnvelope } from "../../domains/dispatch/types.js";
import type { DiffDocument } from "./diff-model.js";

interface StorySegment {
	readonly at: string;
	/** The feed row that opened the segment. */
	readonly seq: number;
}

export interface WorkerProseSegment extends StorySegment {
	readonly kind: "prose";
	text: string;
	finalized: boolean;
}

export interface WorkerThinkingSegment extends StorySegment {
	readonly kind: "thinking";
	settled: boolean;
}

export interface WorkerToolSegment extends StorySegment {
	readonly kind: "tool";
	readonly tool: string;
	readonly callId?: string;
	readonly verb?: string;
	readonly detail?: string;
	/** The row the call finished on; absent while it runs, or when its run ended first. */
	finish?: StorySegment;
	outcome?: "ok" | "error" | "blocked";
	notExecuted?: "observation_budget";
	durationMs?: number;
	reason?: string;
	/** Why a finish stands without its start: the start left the feed's tail, or several unnamed calls could own it. */
	readonly unpaired?: "start_not_retained" | "ambiguous";
	diffDoc?: DiffDocument;
	outputPreview?: WorkerCommandOutputPreview;
}

export type WorkerNoticeLevel = "info" | "success" | "warning" | "error" | "retry";

export interface WorkerNoticeSegment extends StorySegment {
	readonly kind: "notice";
	readonly level: WorkerNoticeLevel;
	readonly label: string;
	readonly tool?: string;
	readonly detail?: string;
	readonly reason?: string;
}

export type RunStorySegment = WorkerProseSegment | WorkerThinkingSegment | WorkerToolSegment | WorkerNoticeSegment;

/** The worker tab followed a retry: a break between two runs' stories. */
export interface WorkerTransitionSegment {
	readonly kind: "transition";
	readonly at: string;
	readonly fromRunId: string;
	readonly toRunId: string;
	readonly attempt: number;
}

/** A notice in one line: what happened, to which tool, and why. */
export function noticeWords(notice: WorkerNoticeSegment): string {
	const what = [notice.tool, notice.reason ?? notice.detail].filter((part) => part !== undefined && part.length > 0);
	return what.length > 0 ? `${notice.label}: ${what.join(" ")}` : notice.label;
}

/**
 * Balance unclosed Markdown fenced code blocks (` ``` ` or ` ~~~ `) so a truncated or mid-stream prose segment
 * cannot bleed its fence state into subsequent rendered rows.
 */
export function balanceMarkdownFences(text: string): string {
	if (!text.includes("```") && !text.includes("~~~")) return text;
	const lines = text.split("\n");
	let openFence: { char: "`" | "~"; length: number } | null = null;
	for (const line of lines) {
		const match = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
		if (match === null) continue;
		const marker = match[1];
		const rest = match[2] ?? "";
		if (marker === undefined) continue;
		const char = marker[0] as "`" | "~";
		if (openFence === null) {
			// CommonMark: backtick fence info strings cannot contain backticks.
			if (char === "`" && rest.includes("`")) continue;
			openFence = { char, length: marker.length };
		} else if (char === openFence.char && marker.length >= openFence.length && rest.trim().length === 0) {
			openFence = null;
		}
	}
	if (openFence === null) return text;
	const closing = openFence.char.repeat(openFence.length);
	return text.endsWith("\n") ? `${text}${closing}` : `${text}\n${closing}`;
}

/**
 * Positive retry-only predicate: identifies a unique, unambiguous retry attempt for a terminal run.
 * Returns `null` when zero or more than one candidate matches, or when lineage does not positively
 * prove a same-depth `attempt + 1` retry whose `parentRunId` is `current.id`.
 */
export function findPositiveRetry(
	current: RunEnvelope,
	runs: readonly RunEnvelope[],
	visited: ReadonlySet<string>,
): RunEnvelope | null {
	if (current.endedAt === null || current.lineage == null) return null;
	const currentStartedMs = Date.parse(current.startedAt);
	if (!Number.isFinite(currentStartedMs)) return null;
	const matches: RunEnvelope[] = [];
	for (const candidate of runs) {
		if (candidate.id === current.id || visited.has(candidate.id)) continue;
		if (candidate.lineage == null) continue;
		if (candidate.lineage.parentRunId !== current.id) continue;
		if (candidate.lineage.rootRunId !== current.lineage.rootRunId) continue;
		if (candidate.lineage.depth !== current.lineage.depth) continue;
		if (candidate.lineage.attempt !== current.lineage.attempt + 1) continue;
		const candidateStartedMs = Date.parse(candidate.startedAt);
		if (!Number.isFinite(candidateStartedMs) || candidateStartedMs < currentStartedMs) continue;
		if (candidate.agentId !== current.agentId || candidate.sessionId !== current.sessionId) continue;
		if (
			current.owner != null &&
			candidate.owner != null &&
			(candidate.owner.pid !== current.owner.pid || candidate.owner.host !== current.owner.host)
		) {
			continue;
		}
		matches.push(candidate);
	}
	return matches.length === 1 ? (matches[0] ?? null) : null;
}
