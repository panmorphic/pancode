// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * Incremental reader for each dispatched run's chronological display feed
 * (`<stateDir>/runs/<runId>/feed.jsonl`) and successor-run lookup across
 * retries and fleet steps.
 *
 * Feeds are folded incrementally: a run's fold remembers how many bytes it
 * consumed and reads only what was appended since, so polling live workers at
 * the monitor cadence costs small reads rather than whole-file reparses.
 */

import { closeSync, openSync, readSync, statSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { GLYPH } from "../../core/glyphs.js";
import { jsonObject } from "../../core/json-payload.js";
import type {
	RunStorySegment,
	WorkerNoticeLevel,
	WorkerNoticeSegment,
	WorkerProseSegment,
	WorkerThinkingSegment,
	WorkerToolSegment,
} from "../../core/views/worker-view-model.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import { redactSecretString } from "../../lib/secrets/redaction.js";
import type { RunFeedOutputEntry } from "./run-event-journal.js";
import { RUN_FEED_READ_TAIL_BYTES, type RunFeedLine, readRunFeedLine, runFeedPath } from "./run-feed.js";
import { readFleetRun, readLedgerSnapshot } from "./state.js";
import type { RunEnvelope } from "./types.js";

/** Segments a run's story keeps; the head goes first, as in a terminal's scrollback. */
const STORY_SEGMENT_LIMIT = 600;
/** Bytes one poll folds from a single feed, so a huge backlog cannot stall a frame. */
const FOLD_READ_MAX_BYTES = 512 * 1024;

/** Lifecycle markers another segment already says, and bookkeeping a person reads nothing from (dogfood F2). */
const QUIET_EVENTS: ReadonlySet<string> = new Set([
	"agent_start",
	"agent_end",
	"message_start",
	"message_update",
	"message_end",
	"turn_start",
	"turn_end",
	"pancode_helper_result",
	"pancode_model_call",
	"pancode_tool_observation",
	"pancode_repair_rounds_started",
	"pancode_telemetry",
]);

/** Rows that end a prose block, matching the feed writer's own reading (run-feed.ts). */
const PROSE_END_EVENTS: ReadonlySet<string> = new Set([
	"thinking",
	"attempt_start",
	"message_end",
	"agent_end",
	"pancode_tool_start",
	"pancode_tool_finish",
	"pancode_tool_observation",
]);

/** What one worker's run did, in the order it happened: the one reading of its feed every surface draws. */
export interface RunStory {
	present: boolean;
	/** The head is missing: this reader started inside a large feed, or segments fell off the top. */
	headDropped: boolean;
	segments: RunStorySegment[];
	terminal: { outcome: string; detail?: string } | null;
	/** Escalations nobody answered yet; quiet model and tool phases never wait on a person. */
	pendingApprovals: number;
	/** Rises with every feed row read, so a drawn frame knows it is stale. */
	revision: number;
}

type EventLine = Extract<RunFeedLine, { kind: "event" }>;

interface StoryReader {
	story: RunStory;
	/** Calls that started and have not finished. */
	pendingTools: WorkerToolSegment[];
	/** The open prose block, and whether it is the report the worker submitted. */
	prose: { segment: WorkerProseSegment; report: boolean } | null;
	thinking: WorkerThinkingSegment | null;
}

interface FoldCursor {
	path: string;
	offset: number;
	decoder: StringDecoder;
	partial: string;
	/** Drop the first line read: it is the tail of a line the read started inside. */
	skipFirst: boolean;
	reader: StoryReader;
}

function newReader(): StoryReader {
	return {
		story: { present: false, headDropped: false, segments: [], terminal: null, pendingApprovals: 0, revision: 0 },
		pendingTools: [],
		prose: null,
		thinking: null,
	};
}

function newCursor(path: string): FoldCursor {
	return { path, offset: 0, decoder: new StringDecoder("utf8"), partial: "", skipFirst: false, reader: newReader() };
}

function push<T extends RunStorySegment>(story: RunStory, segment: T): T {
	story.segments.push(segment);
	if (story.segments.length > STORY_SEGMENT_LIMIT) {
		story.segments.splice(0, story.segments.length - STORY_SEGMENT_LIMIT);
		story.headDropped = true;
	}
	return segment;
}

/**
 * The writer streams one prose block in several rows and lets a row that says nothing about the prose pass the
 * held-back words (#446), so a later row can carry an earlier block's tail. The block is one segment where its first
 * row stood, so a JSON report is never split mid-value (dogfood F2).
 */
function appendProse(reader: StoryReader, line: EventLine, text: string): void {
	reader.prose ??= {
		segment: push(reader.story, { kind: "prose", at: line.at, seq: line.seq, text: "", finalized: false }),
		report: false,
	};
	reader.prose.segment.text += text;
}

function settleProse(reader: StoryReader): void {
	const prose = reader.prose;
	reader.prose = null;
	if (prose === null) return;
	const { segment, report } = prose;
	segment.text = segment.text.trim();
	segment.finalized = true;
	if (!report || jsonObject(segment.text) === null) return;
	// The run record states the accepted report; its JSON would repeat it.
	const at = reader.story.segments.lastIndexOf(segment);
	if (at >= 0)
		reader.story.segments[at] = {
			kind: "notice",
			at: segment.at,
			seq: segment.seq,
			level: "info",
			label: "result submitted",
		};
}

/** The pending call a finish belongs to: the one its call id names, or the only one of its tool when it names none. */
function takePending(reader: StoryReader, line: EventLine): WorkerToolSegment | undefined {
	const matches = reader.pendingTools.filter((call) =>
		line.callId ? call.callId === line.callId : call.tool === line.tool,
	);
	const call = line.callId || matches.length === 1 ? matches[0] : undefined;
	if (call !== undefined) reader.pendingTools.splice(reader.pendingTools.indexOf(call), 1);
	return call;
}

function readToolRow(reader: StoryReader, line: EventLine): void {
	const finished = line.type === "pancode_tool_finish";
	let call = finished ? takePending(reader, line) : undefined;
	call ??= push(reader.story, {
		kind: "tool",
		at: line.at,
		seq: line.seq,
		tool: line.tool ?? "tool",
		...(line.callId ? { callId: line.callId } : {}),
		...(line.verb !== undefined ? { verb: line.verb } : {}),
		...(line.detail !== undefined ? { detail: line.detail } : {}),
		...(finished ? { unpaired: line.callId ? ("start_not_retained" as const) : ("ambiguous" as const) } : {}),
	});
	if (!finished) {
		reader.pendingTools.push(call);
		return;
	}
	call.finish = { at: line.at, seq: line.seq };
	if (line.outcome !== undefined) call.outcome = line.outcome;
	if (line.notExecuted !== undefined) call.notExecuted = line.notExecuted;
	if (line.durationMs !== undefined) call.durationMs = line.durationMs;
	if (line.reason !== undefined) call.reason = line.reason;
}

function eventLevel(line: EventLine): WorkerNoticeLevel {
	if (line.type === "pancode_permission_resolved") return line.outcome === "ok" ? "success" : "warning";
	if (line.type === "pancode_permission_escalated" || line.type === "pancode_helper_result_rejected") return "warning";
	if (line.type.includes("retry") || line.type === "attempt_start") return "retry";
	return line.type === "pancode_run_outcome" || line.type.includes("error") || line.type.includes("fail")
		? "error"
		: "info";
}

/** An event as a notice; its label is its type without the namespace, in words. */
function eventNotice(line: EventLine): WorkerNoticeSegment {
	const base = { kind: "notice", at: line.at, seq: line.seq, level: eventLevel(line) } as const;
	if (line.type === "pancode_helper_result_rejected") {
		// The reason leads; the feed row keeps the whole submission.
		const parts = [line.reason, line.detail === undefined ? undefined : `submitted ${line.detail}`];
		return {
			...base,
			label: "result rejected",
			detail: parts.filter((part) => part !== undefined).join(` ${GLYPH.sep} `),
		};
	}
	return {
		...base,
		label: line.type.replace(/^pancode_/u, "").replaceAll("_", " "),
		...(line.tool !== undefined ? { tool: line.tool } : {}),
		...(line.detail !== undefined ? { detail: line.detail } : {}),
		...(line.reason !== undefined ? { reason: line.reason } : {}),
	};
}

function readEvent(reader: StoryReader, line: EventLine): void {
	const { story } = reader;
	// Only a message that streamed no prose carries its text on its end (an ACP peer).
	if ((line.type === "text" || line.type === "message_end") && line.detail) appendProse(reader, line, line.detail);
	if (line.type === "pancode_helper_result" && reader.prose !== null) reader.prose.report = true;
	if (PROSE_END_EVENTS.has(line.type)) settleProse(reader);
	if (line.type === "thinking") {
		reader.thinking = push(story, { kind: "thinking", at: line.at, seq: line.seq, settled: false });
		return;
	}
	if (line.type === "text" || QUIET_EVENTS.has(line.type)) return;
	if (line.type === "pancode_tool_start" || line.type === "pancode_tool_finish") {
		readToolRow(reader, line);
		return;
	}
	if (line.type === "pancode_permission_escalated") story.pendingApprovals += 1;
	if (line.type === "pancode_permission_resolved") story.pendingApprovals = Math.max(0, story.pendingApprovals - 1);
	push(story, eventNotice(line));
}

function readStoryLine(reader: StoryReader, line: RunFeedLine): void {
	const { story } = reader;
	story.revision += 1;
	if (reader.thinking !== null) reader.thinking.settled = true;
	reader.thinking = null;
	if (line.kind === "event") {
		readEvent(reader, line);
		return;
	}
	const base = { kind: "notice", at: line.at, seq: line.seq } as const;
	switch (line.kind) {
		case "open":
			push(story, { ...base, level: "info", label: `run opened (${line.agentId})` });
			return;
		case "journal_truncated":
			push(story, { ...base, level: "warning", label: "journal truncated", detail: line.reason });
			return;
		case "result":
			settleProse(reader);
			push(story, {
				...base,
				level: line.outcome === "succeeded" || line.outcome === "completed" ? "success" : "warning",
				label: `result (${line.outcome}, exit ${line.exitCode ?? "unknown"})`,
			});
			return;
		case "terminal": {
			settleProse(reader);
			const detail = line.detail === undefined ? {} : { detail: line.detail };
			story.terminal = { outcome: line.outcome, ...detail };
			push(story, {
				...base,
				level: line.outcome === "succeeded" || line.outcome === "completed" ? "success" : "error",
				label: `terminal (${line.outcome})`,
				...detail,
			});
		}
	}
}

/** The story of feed rows already in hand, for a surface that reads a run once. */
export function readRunStory(lines: ReadonlyArray<RunFeedLine>): RunStory {
	const reader = newReader();
	for (const line of lines) readStoryLine(reader, line);
	return reader.story;
}

/** Put a run's saved diffs and command output on the calls that made them. */
export function attachRunOutputs(
	segments: ReadonlyArray<RunStorySegment>,
	outputs: ReadonlyArray<RunFeedOutputEntry>,
): void {
	for (const entry of outputs) {
		const calls = segments.filter(
			(segment): segment is WorkerToolSegment =>
				segment.kind === "tool" && segment.callId === entry.callId && segment.tool === entry.tool,
		);
		// A call without an id owns an output only when no other call could.
		const call = entry.callId === undefined && calls.length > 1 ? undefined : calls.at(-1);
		if (call === undefined) continue;
		if (entry.diffDoc !== undefined) call.diffDoc = entry.diffDoc;
		if (entry.outputPreview !== undefined) call.outputPreview = entry.outputPreview;
	}
}

/**
 * Fold what was appended to a run's feed since the last call. A file that
 * shrank was replaced, and its fold starts over; a first read of a large file
 * starts at the reader tail like `readRunFeed` does.
 */
function advance(cursor: FoldCursor): FoldCursor {
	let size: number;
	try {
		size = statSync(cursor.path).size;
	} catch {
		// Feed file not created yet or removed; keep cursor clean and mark absent.
		cursor.reader.story.present = false;
		return cursor;
	}
	let current = cursor;
	if (size < current.offset) current = newCursor(current.path);
	current.reader.story.present = true;
	if (size === current.offset) return current;
	if (current.offset === 0 && size > RUN_FEED_READ_TAIL_BYTES) {
		current.offset = size - RUN_FEED_READ_TAIL_BYTES;
		current.skipFirst = true;
		current.reader.story.headDropped = true;
	}
	const length = Math.min(size - current.offset, FOLD_READ_MAX_BYTES);
	const buffer = Buffer.allocUnsafe(length);
	let read = 0;
	try {
		const fd = openSync(current.path, "r");
		try {
			read = readSync(fd, buffer, 0, length, current.offset);
		} finally {
			closeSync(fd);
		}
	} catch {
		// Transient read error while the writer rotates or closes; retry on next poll.
		return current;
	}
	current.offset += read;
	const lines = (current.partial + current.decoder.write(buffer.subarray(0, read))).split("\n");
	current.partial = lines.pop() ?? "";
	if (current.skipFirst) {
		lines.shift();
		current.skipFirst = false;
	}
	for (const raw of lines) {
		if (raw.length === 0) continue;
		const line = readRunFeedLine(raw);
		if (line !== null) readStoryLine(current.reader, line);
	}
	return current;
}

/** Folds for every run the surface has looked at, advanced on each poll. */
export interface RunFoldCache {
	fold(runId: string): RunStory;
	/** Read the last folded state from memory without touching the filesystem. */
	peek(runId: string): RunStory;
	/** Forget runs no longer tracked, so a long session does not keep every fold. */
	retain(runIds: ReadonlySet<string>): void;
}

export function createRunFoldCache(stateDir = pancodeStateDir()): RunFoldCache {
	const cursors = new Map<string, FoldCursor>();
	return {
		fold(runId: string): RunStory {
			const cursor = cursors.get(runId) ?? newCursor(runFeedPath(runId, stateDir));
			const advanced = advance(cursor);
			cursors.set(runId, advanced);
			return advanced.reader.story;
		},
		peek(runId: string): RunStory {
			return (cursors.get(runId)?.reader ?? newReader()).story;
		},
		retain(runIds: ReadonlySet<string>): void {
			for (const runId of cursors.keys()) {
				if (!runIds.has(runId)) cursors.delete(runId);
			}
		},
	};
}

/** The descriptor vocabulary's progressive verbs in the past tense. */
const FINISHED_VERBS: Readonly<Record<string, string>> = {
	reading: "read",
	editing: "edited",
	writing: "wrote",
	listing: "listed",
	running: "ran",
	searching: "searched",
	finding: "found",
	fetching: "fetched",
	verifying: "checked",
	navigating: "navigated",
	inspecting: "inspected",
	monitoring: "monitored",
	steering: "steered",
	dispatching: "dispatched",
	deleting: "deleted",
	moving: "moved",
	thinking: "thought",
	calling: "called",
};

/** Worker-adjacent text crosses a trust boundary: one line, no control bytes, no secrets. */
export function cleanStreamText(text: string): string {
	return sanitizeCallTargetText(redactSecretString(text));
}

/** A call as `verb object`, present tense while it runs and past once it finished. */
export function formatStreamCallText(call: WorkerToolSegment): string {
	const verb =
		call.verb === undefined
			? call.tool
			: call.finish === undefined
				? call.verb
				: (FINISHED_VERBS[call.verb] ?? call.verb);
	const object = cleanStreamText(call.detail ?? "");
	return object.length > 0 ? `${cleanStreamText(verb)} ${object}` : cleanStreamText(verb);
}

/** `+m:ss` from the run's start, the chronological stream's time column. */
export function formatStreamOffset(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `+${minutes}:${String(seconds % 60).padStart(2, "0")}`;
	return `+${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}`;
}

export interface FleetRunContext {
	rootId: string;
	name: string;
	plannedSteps: number;
	settledSteps: number;
	running: boolean;
}

export function readFleetRunContext(rootId: string, stateDir?: string): FleetRunContext | null {
	try {
		const record = readFleetRun(rootId, stateDir);
		if (record === null) return null;
		return {
			rootId,
			name: record.fleet,
			plannedSteps: record.stepIds?.length ?? 0,
			settledSteps: record.steps?.length ?? 0,
			running: record.endedAt === null,
		};
	} catch {
		// Fleet run record absent or unreadable; callers treat fleet context as optional.
		return null;
	}
}

/**
 * The run that carries a finished run's work on: a retry of it, or the next
 * step of the fleet run it belonged to. A live one is preferred, then the
 * newest started. Takeover follows it so watching a fleet run or a retried
 * worker never ends on a run that already finished.
 */
function findSuccessorRun(runs: ReadonlyArray<RunEnvelope>, runId: string): string | null {
	const run = runs.find((entry) => entry.id === runId);
	if (run === undefined || run.endedAt === null) return null;
	const startedMs = Date.parse(run.startedAt);
	const fleetRoot = run.lineage?.rootRunId?.startsWith("fleet-") ? run.lineage.rootRunId : null;
	const candidates = runs.filter(
		(entry) =>
			entry.id !== run.id &&
			Date.parse(entry.startedAt) >= startedMs &&
			(entry.lineage?.parentRunId === run.id || (fleetRoot !== null && entry.lineage?.rootRunId === fleetRoot)),
	);
	if (candidates.length === 0) return null;
	const live = candidates.filter((entry) => entry.endedAt === null);
	const pool = live.length > 0 ? live : candidates;
	pool.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
	return pool[0]?.id ?? null;
}

export function successorRunFromLedger(runId: string, stateDir?: string): string | null {
	try {
		return findSuccessorRun(readLedgerSnapshot(null, stateDir).runs, runId);
	} catch {
		// Ledger unreadable; successor lookup is best effort.
		return null;
	}
}
