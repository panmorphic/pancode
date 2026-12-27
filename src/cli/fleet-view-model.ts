// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { GLYPH } from "../core/glyphs.js";
import type { RunTelemetryV1 } from "../core/telemetry/dto.js";
import { type LedgerBoardRef, renderAgentLedgerSection } from "../domains/dispatch/agent-ledger.js";
import { feedProseWords } from "../domains/dispatch/report-words.js";
import { loadRunFacts, missingFeedReason, type RunFacts, runOutcome } from "../domains/dispatch/run-facts.js";
import { readRunFeed, runFeedPath } from "../domains/dispatch/run-feed.js";
import { type RunStory, readRunStory } from "../domains/dispatch/run-feed-fold.js";
import { openRunRegistry } from "../domains/dispatch/state.js";
import type { RunEnvelope } from "../domains/dispatch/types.js";
import type { SettledRunRecord } from "../domains/telemetry/index.js";
import { truncateToWidth } from "../engine/tui-primitives.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import type { fleetInspectionScope } from "./fleet-project-scope.js";

/** Transcript lines kept in the model. Older lines are dropped from the head. */
export const TRANSCRIPT_LIMIT = 400;
/** Visible width cap for one sanitized task line before the renderer wraps it. */
export const TASK_MAX_WIDTH = 400;
/** Visible width cap for one sanitized feed detail. */
export const DETAIL_MAX_WIDTH = 200;
/** Visible width cap for one coalesced prose block. */
export const PROSE_MAX_WIDTH = 2000;
export const DEFAULT_WIDTH = 100;
export const MIN_WIDTH = 40;

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

export interface RunViewTranscriptLine {
	at: string;
	label: string;
	detail: string | undefined;
}

export interface RunViewModel {
	agentLedgerBoard?: string;
	runId: string;
	agentId: string;
	model: string;
	connection: string;
	host: string;
	phase: string;
	startedAt: string;
	telemetry?: RunTelemetryV1;
	task: string | undefined;
	transcript: RunViewTranscriptLine[];
	/** True when the writer dropped display lines or the reader skipped a head. */
	transcriptTruncated: boolean;
	journalPresent: boolean;
	journalUnavailableReason?: string;
	/** The reported models of the run's own calls, read when its seal carries no upstream observation. */
	callModels?: string;
	/** The session model an ACP delegation's reported usage names, from its run journal. */
	sessionModel?: string;
	journalPath: string;
	/** The run record's trust line, or the reason there is not one. */
	evidence: string;
	/** Present only when the run settled under a seal that verifies. */
	record?: SettledRunRecord;
	/** A succeeded run whose assurance is compromised: `run --agent` exits 1 on it with this cause and message. */
	gate?: RunFacts["gate"];
	outcome: string | null;
	outcomeDetail: string | null;
	/** True once the feed carries its terminal line or the ledger row ended. */
	terminal: boolean;
	needsInput: boolean;
}

export function sanitizeBounded(value: string, maxWidth: number): string {
	const sanitized = sanitizeCallTargetText(value);
	if (sanitized.length === 0) return "";
	// truncateToWidth appends reset sequences when it elides, so the result goes
	// back through the sanitizer and stays plain text.
	return sanitizeCallTargetText(truncateToWidth(sanitized, maxWidth, GLYPH.ellipsis, false));
}

/** The ANSI-aware TUI truncator appends reset codes; stdout snapshots are plain text. */
export function truncatePlain(value: string, width: number): string {
	return truncateToWidth(value, width, GLYPH.ellipsis, false).replaceAll("\u001B[0m", "");
}

/**
 * The story as `--json` transcript lines: a call is one line where it started and one where it finished, so a script
 * reads every feed row that says something, in feed order.
 */
function transcriptOf(story: RunStory, reportKind: string | undefined): RunViewTranscriptLine[] {
	const rows: { seq: number; line: RunViewTranscriptLine }[] = [];
	const add = (at: { at: string; seq: number }, label: string, detail = "", width = DETAIL_MAX_WIDTH) =>
		rows.push({
			seq: at.seq,
			line: { at: at.at, label: sanitizeBounded(label, 128), detail: sanitizeBounded(detail, width) || undefined },
		});
	for (const segment of story.segments) {
		switch (segment.kind) {
			case "prose":
				add(segment, "assistant", feedProseWords(segment.text, reportKind), PROSE_MAX_WIDTH);
				break;
			case "thinking":
				add(segment, "thinking");
				break;
			case "notice":
				add(segment, segment.label, segment.detail, segment.label.startsWith("terminal (") ? PROSE_MAX_WIDTH : undefined);
				break;
			case "tool": {
				const call = [segment.verb, segment.detail].filter(Boolean).join(" ");
				if (segment.unpaired === undefined) add(segment, `${segment.tool} started`, call);
				if (segment.finish === undefined) break;
				const took = segment.durationMs === undefined ? "" : ` in ${segment.durationMs}ms`;
				add(
					segment.finish,
					`${segment.tool} ${segment.outcome ?? "finished"}${took}`,
					[segment.unpaired === undefined ? "" : call, segment.reason].filter(Boolean).join(": "),
					// A refusal names every refused command, so a blocked call keeps its whole reason (fleet finding 6).
					segment.outcome === "blocked" ? PROSE_MAX_WIDTH : DETAIL_MAX_WIDTH,
				);
			}
		}
	}
	return rows.sort((a, b) => a.seq - b.seq).map((row) => row.line);
}

interface LoadRunViewOptions {
	now?: () => number;
	scope?: ReturnType<typeof fleetInspectionScope>;
	/** The ledger rows a poller keeps; absent, the run's row is read from runs.json. */
	ledger?: () => ReadonlyArray<RunEnvelope>;
}

/**
 * Resolve a run id the way `fleet status` prints them: an exact ledger id
 * first, then a unique prefix. An ambiguous prefix resolves to nothing so the
 * caller can say which ids it matched.
 */
export function resolveRunId(
	runId: string,
	scope: ReturnType<typeof fleetInspectionScope>,
): { runId: string } | { candidates: string[] } {
	const ledger = openRunRegistry();
	const exact = ledger.get(runId);
	if (exact !== null && scope.seesRun(exact)) return { runId };
	const candidates = ledger
		.list()
		.filter((run) => run.id.startsWith(runId) && scope.seesRun(run))
		.map((run) => run.id);
	if (candidates.length === 1 && candidates[0] !== undefined) return { runId: candidates[0] };
	return { candidates };
}

/** The shared ledger's board, only when a peer posted to it; an empty ledger says nothing about this run. */
function agentLedgerBoardOf(shared: LedgerBoardRef | null | undefined): { agentLedgerBoard?: string } {
	const board = shared === undefined || shared === null ? null : renderAgentLedgerSection(shared);
	return board === null ? {} : { agentLedgerBoard: board };
}

/** One run's snapshot: the model `--json` prints, and the two lines its text says in words. */
export interface RunView {
	model: RunViewModel;
	modelWords?: string;
	outcomeWords: string;
}

export function loadRunView(runId: string, options: LoadRunViewOptions = {}): RunView | null {
	const run =
		options.ledger !== undefined
			? (options.ledger().find((row) => row.id === runId) ?? null)
			: openRunRegistry().get(runId);
	if (run === null || (options.scope !== undefined && !options.scope.seesRun(run))) return null;
	const feed = readRunFeed(runId, { maxLines: TRANSCRIPT_LIMIT });
	const story = readRunStory(feed.lines);
	const facts = loadRunFacts(run, options.now === undefined ? undefined : new Date(options.now()));
	const outcome = runOutcome(facts, story.terminal);
	const task = sanitizeBounded(run.task, TASK_MAX_WIDTH);
	const model: RunViewModel = {
		runId: run.id,
		telemetry: facts.telemetry,
		agentId: run.agentId,
		model: run.wireModelId,
		connection: run.connectionId,
		host: run.host?.id ?? "local",
		phase: facts.phase,
		startedAt: run.startedAt,
		task: task.length > 0 ? task : undefined,
		transcript: transcriptOf(story, facts.reportKind),
		transcriptTruncated: feed.truncated,
		journalPresent: feed.present,
		...(!feed.present ? { journalUnavailableReason: missingFeedReason(run) } : {}),
		...(facts.callModels !== null ? { callModels: facts.callModels } : {}),
		...(facts.sessionModel !== null ? { sessionModel: facts.sessionModel } : {}),
		journalPath: runFeedPath(runId),
		evidence: facts.evidence,
		...(facts.record === undefined ? {} : { record: facts.record }),
		...(facts.gate === undefined ? {} : { gate: facts.gate }),
		...agentLedgerBoardOf(run.projection?.board),
		outcome: outcome.outcome,
		outcomeDetail: outcome.detail,
		terminal: story.terminal !== null || run.endedAt !== null,
		needsInput: story.pendingApprovals > 0,
	};
	return {
		model,
		...(facts.modelWords !== undefined ? { modelWords: facts.modelWords } : {}),
		outcomeWords: outcome.words,
	};
}
