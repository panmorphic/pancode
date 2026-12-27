// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pure interactive renderer for the bounded read-only PanTerm worker view (#69).
 *
 * Uses PanCode's existing chat-markdown, chat-ink, thinking-rail, notice and theme modules.
 * Contains zero raw SGR escapes or hex colors outside `theme/`, and never sums token or cost fields.
 */

import { sanitizeAssistantProse } from "../../core/assistant-prose.js";
import { escapeTerminalControls } from "../../core/terminal-controls.js";
import type { SurfaceState } from "../../core/views/surface-state.js";
import {
	balanceMarkdownFences,
	noticeWords,
	type RunStorySegment,
	type WorkerProseSegment,
	type WorkerToolSegment,
	type WorkerTransitionSegment,
} from "../../core/views/worker-view-model.js";
import { feedProseWords } from "../../domains/dispatch/report-words.js";
import { missingFeedReason, type RunFacts } from "../../domains/dispatch/run-facts.js";
import { runFeedPath } from "../../domains/dispatch/run-feed.js";
import type { RunStory } from "../../domains/dispatch/run-feed-fold.js";
import { routeSettledLabel } from "../../domains/telemetry/index.js";
import { type Input, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../../engine/tui.js";
import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import { redactSecretString } from "../../lib/secrets/redaction.js";
import {
	assistantAccentText,
	dimLine,
	dimText,
	hangProseLines,
	PROSE_GUTTER,
	PROSE_GUTTER_WIDTH,
} from "../chat-ink.js";
import { isBlankRow, renderTextSegmentLines } from "../chat-markdown.js";
import { REASON_RAIL } from "../chat-thinking-rail.js";
import type { TextSegment } from "../chat-transcript-model.js";
import { fitHintEntries } from "../overlay-frame.js";
import { confirmOnceRail } from "../overlays/confirm-once.js";
import { renderNoticeRow } from "../renderers/notice.js";
import { renderMutationDiffBlock, renderResultBlock } from "../renderers/tool-result-text.js";
import { assistantMarkerGlyph, GLYPH, pancodeTheme, RAIL_MARKS, rule } from "../theme/index.js";

const COMPACT_HEIGHT_THRESHOLD = 20;
const EDIT_WRITE_TOOLS: ReadonlySet<string> = new Set(["edit", "write", "artifact"]);
const SHELL_VERIFY_TOOLS: ReadonlySet<string> = new Set(["bash", "run_script", "verify"]);
const WORKER_DIFF_MAX_ROWS = 40;
const WORKER_OUTPUT_MAX_ROWS = 30;

/** One worker's run as the tab draws it: what its records say, the story its feed tells, and the retries it followed. */
export interface WorkerSnapshot {
	readonly facts: RunFacts;
	readonly story: RunStory;
	readonly outcomeWords: string;
	readonly surface: SurfaceState;
	/** The feed closed, the ledger row ended, or the owner is gone. */
	readonly terminal: boolean;
	readonly transitions: readonly WorkerTransitionSegment[];
}

function formatTotalBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function sanitizeInline(value: string): string {
	return redactSecretString(escapeTerminalControls(sanitizeCallTargetText(value)));
}

function sanitizeProse(value: string): string {
	return redactSecretString(escapeTerminalControls(sanitizeAssistantProse(value)));
}

function clockOf(iso: string): string {
	const time = iso.slice(11, 19);
	return time.length === 8 ? time : iso.slice(0, 8);
}

function wrapPrefixed(prefix: string, value: string, width: number, style: (text: string) => string): string[] {
	const prefixWidth = visibleWidth(prefix);
	const innerWidth = Math.max(1, width - prefixWidth);
	const indent = " ".repeat(prefixWidth);
	const wrapped = wrapTextWithAnsi(style(value), innerWidth);
	if (wrapped.length === 0) return [truncateToWidth(prefix, width, GLYPH.ellipsis, false)];
	return wrapped.map((line, index) => `${index === 0 ? prefix : indent}${line}`);
}

/**
 * Render the pinned 2-3 row worker header + divider rule.
 * Task wraps to 1 line when `< 20` terminal rows, up to 2 lines otherwise, or full wrapped lines when `taskExpanded` is true.
 */
export function renderWorkerHeader(
	{ facts, surface }: WorkerSnapshot,
	width: number,
	rows: number,
	taskExpanded: boolean,
): string[] {
	const theme = pancodeTheme();
	const safeWidth = Math.max(20, width);
	const { run } = facts;
	const mark = RAIL_MARKS[surface];
	const glyph = theme.fg(mark.tone, mark.glyph);
	const agent = theme.style("transcriptHeading", sanitizeInline(run.agentId), { bold: true });
	// A run is idle only once it was stopped.
	const stateWord = theme.fg(mark.tone, surface === "idle" ? "canceled" : surface);
	const metaParts: string[] = [
		sanitizeInline(run.wireModelId),
		sanitizeInline(run.host?.id ?? "local"),
		sanitizeInline(facts.telemetry.activity.elapsed.display),
	];
	if (facts.record !== undefined) metaParts.push(sanitizeInline(facts.telemetry.row.usd.display));
	const attempt = run.lineage?.attempt ?? 0;
	if (attempt > 0) metaParts.push(`attempt #${attempt + 1}`);
	const sep = dimText(` ${GLYPH.sep} `);
	const row1 = truncateToWidth(
		`${glyph} ${agent} ${stateWord}${sep}${metaParts.map((part) => dimText(part)).join(sep)}`,
		safeWidth,
		GLYPH.ellipsis,
		false,
	);

	const out: string[] = [row1];
	const cleanTask = sanitizeInline(run.task).trim();
	if (cleanTask.length > 0) {
		const taskPrefix = dimText("task ");
		const prefixWidth = visibleWidth(taskPrefix);
		const taskWidth = Math.max(1, safeWidth - prefixWidth);
		const wrapped = wrapTextWithAnsi(theme.fg("body", cleanTask), taskWidth);
		const maxTaskLines = taskExpanded ? wrapped.length : rows < COMPACT_HEIGHT_THRESHOLD ? 1 : 2;
		const visible = wrapped.slice(0, maxTaskLines);
		for (let i = 0; i < visible.length; i += 1) {
			const isLastClipped = !taskExpanded && i === visible.length - 1 && wrapped.length > maxTaskLines;
			const body = isLastClipped
				? truncateToWidth(`${visible[i] ?? ""}${GLYPH.ellipsis}`, taskWidth, GLYPH.ellipsis, false)
				: (visible[i] ?? "");
			out.push(`${i === 0 ? taskPrefix : " ".repeat(prefixWidth)}${body}`);
		}
	}
	out.push(rule(theme, safeWidth));
	return out;
}

function renderProseSegment(seg: WorkerProseSegment, width: number, snapshot: WorkerSnapshot): string[] {
	const safeText = balanceMarkdownFences(sanitizeProse(feedProseWords(seg.text, snapshot.facts.reportKind)));
	if (safeText.trim().length === 0) return [];
	const innerWidth = Math.max(1, width - PROSE_GUTTER_WIDTH);
	const textSeg: TextSegment = {
		kind: "text",
		text: safeText,
		finalized: seg.finalized || snapshot.terminal,
	};
	const rendered = renderTextSegmentLines(textSeg, innerWidth, false);
	let start = 0;
	let end = rendered.length;
	while (start < end && isBlankRow(rendered[start] ?? "")) start += 1;
	while (end > start && isBlankRow(rendered[end - 1] ?? "")) end -= 1;
	const trimmed = rendered.slice(start, end);
	if (trimmed.length === 0) return [];
	const prefix = `${assistantAccentText(assistantMarkerGlyph())} `;
	return hangProseLines(trimmed, prefix);
}

function renderThinkingSegment(settled: boolean, width: number): string[] {
	const label = settled ? "Thinking" : `Thinking${GLYPH.ellipsis}`;
	return [`${REASON_RAIL()}${dimLine(label, Math.max(1, width - PROSE_GUTTER_WIDTH))}`];
}

function renderToolSegment(seg: WorkerToolSegment, width: number, terminal: boolean): string[] {
	const theme = pancodeTheme();
	const safeWidth = Math.max(20, width);
	const toolName = sanitizeInline(seg.tool);
	const verb = seg.verb !== undefined ? sanitizeInline(seg.verb) : "";
	const detail = seg.detail !== undefined ? sanitizeInline(seg.detail) : "";
	const callDesc = [verb, detail].filter((part) => part.length > 0).join(" ");

	const running = seg.finish === undefined;
	const unresolved = running && terminal;
	let markGlyph: string;
	let markTone: "accent" | "success" | "warning" | "error" | "annotation";
	if (running) {
		markGlyph = unresolved ? GLYPH.warn : GLYPH.running;
		markTone = unresolved ? "warning" : "accent";
	} else if (seg.outcome === "ok") {
		markGlyph = GLYPH.ok;
		markTone = "success";
	} else if (seg.outcome === "blocked") {
		markGlyph = GLYPH.warn;
		markTone = "warning";
	} else if (seg.outcome === "error") {
		markGlyph = GLYPH.error;
		markTone = "error";
	} else {
		markGlyph = GLYPH.dot;
		markTone = "annotation";
	}

	const tags: string[] = [];
	if (running) {
		tags.push(unresolved ? "unresolved" : "running");
	} else {
		if (seg.notExecuted === "observation_budget") {
			tags.push("not executed (observation budget)");
		} else if (seg.outcome !== undefined && seg.outcome !== "ok") {
			tags.push(seg.outcome);
		}
		if (seg.durationMs !== undefined) {
			tags.push(`${seg.durationMs}ms`);
		}
	}
	if (seg.unpaired !== undefined)
		tags.push(seg.unpaired === "ambiguous" ? "unpaired finish" : "start not in retained feed");

	const headParts = [
		`${theme.fg(markTone, markGlyph)} ${theme.style("body", toolName, { bold: true })}`,
		...(callDesc.length > 0 ? [theme.fg("body", callDesc)] : []),
		...(tags.length > 0 ? [dimText(`${GLYPH.sep} ${tags.join(` ${GLYPH.sep} `)}`)] : []),
	];
	const lines: string[] = [truncateToWidth(headParts.join(" "), safeWidth, GLYPH.ellipsis, false)];

	if (seg.reason !== undefined && seg.reason.trim().length > 0) {
		const cleanReason = sanitizeInline(seg.reason);
		const reasonStyle =
			seg.outcome === "error"
				? (text: string) => theme.fg("error", text)
				: seg.outcome === "blocked"
					? (text: string) => theme.fg("warning", text)
					: dimText;
		lines.push(...wrapPrefixed(PROSE_GUTTER, cleanReason, safeWidth, reasonStyle));
	}

	if (seg.diffDoc !== undefined) {
		try {
			lines.push(
				...renderMutationDiffBlock(seg.diffDoc, safeWidth, true, {
					style: "detailed",
					maxRows: WORKER_DIFF_MAX_ROWS,
				}),
			);
		} catch {
			lines.push(`${PROSE_GUTTER}${dimLine("diff could not be rendered", Math.max(1, safeWidth - PROSE_GUTTER_WIDTH))}`);
		}
	} else if (seg.outputPreview !== undefined) {
		const renderedOutput = renderResultBlock(
			{ content: [{ type: "text", text: seg.outputPreview.text }] },
			seg.outcome === "error" || seg.outputPreview.isError === true,
			safeWidth,
		);
		if (renderedOutput.length > WORKER_OUTPUT_MAX_ROWS) {
			const head = Math.floor((WORKER_OUTPUT_MAX_ROWS - 1) / 2);
			const tail = WORKER_OUTPUT_MAX_ROWS - 1 - head;
			const hidden = renderedOutput.length - head - tail;
			lines.push(
				...renderedOutput.slice(0, head),
				`${PROSE_GUTTER}${dimLine(`${GLYPH.ellipsis} ${hidden} lines hidden`, Math.max(1, safeWidth - PROSE_GUTTER_WIDTH))}`,
				...renderedOutput.slice(-tail),
			);
		} else {
			lines.push(...renderedOutput);
		}
		if (seg.outputPreview.truncated) {
			const summary = `Output truncated (${formatTotalBytes(seg.outputPreview.totalBytes)} total)`;
			lines.push(`${PROSE_GUTTER}${dimLine(summary, Math.max(1, safeWidth - PROSE_GUTTER_WIDTH))}`);
		}
	} else if (!running && seg.notExecuted === undefined) {
		const lost = EDIT_WRITE_TOOLS.has(seg.tool) ? "diff" : SHELL_VERIFY_TOOLS.has(seg.tool) ? "command output" : null;
		if (lost !== null)
			lines.push(
				`${PROSE_GUTTER}${dimLine(`${lost} not retained in saved feed`, Math.max(1, safeWidth - PROSE_GUTTER_WIDTH))}`,
			);
	}

	if (unresolved) {
		lines.push(
			`${PROSE_GUTTER}${dimLine("no finish recorded before run ended", Math.max(1, safeWidth - PROSE_GUTTER_WIDTH))}`,
		);
	}

	return lines;
}

function renderTransitionSegment(seg: WorkerTransitionSegment, width: number): string[] {
	const theme = pancodeTheme();
	const safeWidth = Math.max(20, width);
	const title = `Retry attempt #${seg.attempt + 1} ${GLYPH.sep} ${sanitizeInline(seg.fromRunId)} -> ${sanitizeInline(seg.toRunId)}`;
	return [rule(theme, safeWidth), ...renderNoticeRow(`${clockOf(seg.at)} ${title}`, "retry", safeWidth)];
}

function renderSegment(seg: RunStorySegment, width: number, snapshot: WorkerSnapshot): string[] {
	switch (seg.kind) {
		case "prose":
			return renderProseSegment(seg, width, snapshot);
		case "thinking":
			return renderThinkingSegment(seg.settled || snapshot.terminal, width);
		case "tool":
			return renderToolSegment(seg, width, snapshot.terminal);
		case "notice":
			return renderNoticeRow(sanitizeInline(noticeWords(seg)), seg.level, width);
	}
}

function renderSummaryCard({ facts, outcomeWords }: WorkerSnapshot, width: number): string[] {
	const theme = pancodeTheme();
	const safeWidth = Math.max(20, width);
	const body = (text: string): string => theme.fg("body", text);
	const { record } = facts;
	const [mark, style] = facts.sealFailed
		? [theme.fg("error", GLYPH.error), (text: string) => theme.style("error", text, { bold: true })]
		: record !== undefined
			? [theme.fg("success", GLYPH.ok), body]
			: [theme.fg("annotation", GLYPH.info), dimText];
	const lines: string[] = [
		"",
		rule(theme, safeWidth),
		assistantAccentText("Run Summary", true),
		...wrapPrefixed(`${mark} `, sanitizeInline(facts.evidence), safeWidth, style),
	];
	const row = (label: string, value: string): void => {
		lines.push(...wrapPrefixed(dimText(label.padEnd(9)), sanitizeInline(value), safeWidth, body));
	};
	if (record !== undefined) {
		row("model", facts.modelWords ?? "");
		row("cost", facts.telemetry.row.usd.display);
		row("settled", routeSettledLabel(record.settled));
	}
	row("outcome", outcomeWords);
	if (facts.gate !== undefined) {
		lines.push(
			...wrapPrefixed(
				`${theme.fg("error", GLYPH.error)} ${theme.fg("error", "gate   ")}`,
				`verdict_failed: ${sanitizeInline(facts.gate.message)}`,
				safeWidth,
				(text) => theme.fg("error", text),
			),
		);
	}
	return lines;
}

/**
 * Render the scrollable transcript body and, when terminal, the settled Run Summary Card.
 */
export function renderWorkerBody(snapshot: WorkerSnapshot, width: number): string[] {
	const { facts, story } = snapshot;
	const safeWidth = Math.max(20, width);
	const lines = snapshot.transitions.flatMap((seg) => renderTransitionSegment(seg, safeWidth));

	if (!story.present) {
		lines.push(...renderNoticeRow("No display feed was recorded or retained for this run.", "info", safeWidth));
		lines.push(...wrapPrefixed(PROSE_GUTTER, sanitizeInline(missingFeedReason(facts.run)), safeWidth, dimText));
		lines.push(
			...wrapPrefixed(PROSE_GUTTER, `expected ${sanitizeInline(runFeedPath(facts.run.id))}`, safeWidth, dimText),
		);
	} else if (story.segments.length === 0) {
		lines.push(dimLine("No events recorded yet.", safeWidth));
	} else if (story.headDropped) {
		lines.push(...renderNoticeRow("Earlier history is incomplete", "info", safeWidth));
	}
	for (const seg of story.segments) {
		const rendered = renderSegment(seg, safeWidth, snapshot);
		if (rendered.length > 0 && lines.length > 0 && seg.kind === "prose") lines.push("");
		lines.push(...rendered);
	}
	if (snapshot.terminal || facts.record !== undefined || facts.sealFailed)
		lines.push(...renderSummaryCard(snapshot, safeWidth));
	return lines;
}

export interface WorkerFooterOptions {
	readonly width: number;
	readonly parentTabId: string | null;
	readonly transientNote: string | null;
	readonly scrollIndicator: string | null;
	readonly controllable?: boolean;
	readonly cancelArmed?: boolean;
	readonly controlBusy?: boolean;
	readonly agentId?: string;
	readonly steerOpen?: boolean;
	readonly steerTargetGone?: boolean;
}

/**
 * Single-row inline steer bar rendered above the worker view footer while steering is active.
 */
export function renderWorkerSteerBar(agentId: string, input: Input, width: number, targetGone: boolean): string {
	const theme = pancodeTheme();
	const safeWidth = Math.max(20, width);
	const cleanAgent = sanitizeInline(agentId);
	if (targetGone) {
		const note = `Run finished ${GLYPH.sep} [Esc] dismiss`;
		return truncateToWidth(theme.fg("warning", note), safeWidth, GLYPH.ellipsis, false);
	}
	const lead = `Steer ${cleanAgent} ${GLYPH.crumb} `;
	const inputLine = input.render(Math.max(8, safeWidth - visibleWidth(lead)))[0] ?? "";
	return truncateToWidth(`${theme.fg("selectedOption", lead)}${inputLine}`, safeWidth, GLYPH.ellipsis, false);
}

/**
 * Single-row footer rail for the PanTerm worker view (#56, #69).
 */
export function renderWorkerFooter(options: WorkerFooterOptions): string {
	const theme = pancodeTheme();
	const safeWidth = Math.max(20, options.width);

	if (options.transientNote !== null && options.transientNote.length > 0) {
		return truncateToWidth(theme.fg("warning", sanitizeInline(options.transientNote)), safeWidth, GLYPH.ellipsis, false);
	}

	if (options.cancelArmed === true) {
		const rail = fitHintEntries(confirmOnceRail("x", "cancel", sanitizeInline(options.agentId ?? "worker")), safeWidth);
		return truncateToWidth(rail, safeWidth, GLYPH.ellipsis, false);
	}

	if (options.steerOpen === true) {
		if (options.steerTargetGone === true) {
			return truncateToWidth(
				theme.fg("warning", `Run finished ${GLYPH.sep} [Esc] dismiss`),
				safeWidth,
				GLYPH.ellipsis,
				false,
			);
		}
		if (options.controlBusy === true) {
			return truncateToWidth(
				dimText(`Control request pending${GLYPH.ellipsis} ${GLYPH.sep} Esc cancel`),
				safeWidth,
				GLYPH.ellipsis,
				false,
			);
		}
		return truncateToWidth(dimText(`Enter send ${GLYPH.sep} Esc cancel`), safeWidth, GLYPH.ellipsis, false);
	}

	if (options.controlBusy === true) {
		return truncateToWidth(dimText(`Control request pending${GLYPH.ellipsis}`), safeWidth, GLYPH.ellipsis, false);
	}

	const sep = ` ${GLYPH.sep} `;
	const candidates =
		options.controllable === true
			? options.parentTabId !== null
				? [
						`Space steer${sep}x cancel${sep}p Panos${sep}↑/↓ scroll${sep}G live${sep}t task${sep}q close`,
						`Space steer${sep}x cancel${sep}p Panos${sep}↑/↓${sep}G${sep}t${sep}q`,
						`Space${sep}x${sep}p${sep}↑/↓${sep}G${sep}q`,
					]
				: [
						`Space steer${sep}x cancel${sep}↑/↓ scroll${sep}G live${sep}t task${sep}q close`,
						`Space steer${sep}x cancel${sep}↑/↓${sep}G${sep}t${sep}q`,
						`Space${sep}x${sep}↑/↓${sep}G${sep}q`,
					]
			: options.parentTabId !== null
				? [
						`p return to Panos (stop/steer in Agents board)${sep}↑/↓ scroll${sep}G live${sep}t task${sep}q close`,
						`p return to Panos${sep}↑/↓ scroll${sep}G live${sep}t task${sep}q close`,
						`p Panos${sep}↑/↓${sep}G${sep}t${sep}q`,
					]
				: [`read-only${sep}↑/↓ scroll${sep}G live${sep}t task${sep}q close`, `read-only${sep}↑/↓${sep}G${sep}t${sep}q`];

	const indicator = options.scrollIndicator !== null ? `  ${options.scrollIndicator}` : "";
	const indicatorWidth = visibleWidth(indicator);
	const budget = Math.max(1, safeWidth - indicatorWidth);

	const chosen = candidates.find((text) => visibleWidth(text) <= budget) ?? candidates.at(-1) ?? "q close";
	const left = dimText(truncateToWidth(chosen, budget, GLYPH.ellipsis, false));
	const right = options.scrollIndicator !== null ? theme.fg("accent", indicator) : "";
	return truncateToWidth(`${left}${right}`, safeWidth, GLYPH.ellipsis, false);
}

export type QueuedTerminalState = "canceled" | "ended";

interface QueuedRunViewOptions {
	readonly runId: string;
	readonly width: number;
	readonly rows: number;
	readonly parentTabId: string | null;
	readonly transientNote: string | null;
	readonly cancelArmed: boolean;
	readonly controlBusy?: boolean;
	readonly terminalState?: QueuedTerminalState | null;
}

function renderQueuedFooter(options: QueuedRunViewOptions, safeWidth: number): string {
	const theme = pancodeTheme();
	if (options.transientNote !== null && options.transientNote.length > 0) {
		return truncateToWidth(theme.fg("warning", sanitizeInline(options.transientNote)), safeWidth, GLYPH.ellipsis, false);
	}
	if (options.terminalState != null) {
		const sep = ` ${GLYPH.sep} `;
		const candidates = options.parentTabId !== null ? [`p Panos${sep}q close`, `p${sep}q`] : ["q close", "q"];
		const chosen = candidates.find((text) => visibleWidth(text) <= safeWidth) ?? candidates.at(-1) ?? "q close";
		return truncateToWidth(dimText(chosen), safeWidth, GLYPH.ellipsis, false);
	}
	if (options.cancelArmed) {
		const rail = fitHintEntries(confirmOnceRail("x", "cancel", "worker"), safeWidth);
		return truncateToWidth(rail, safeWidth, GLYPH.ellipsis, false);
	}
	if (options.controlBusy === true) {
		return truncateToWidth(dimText(`Control request pending${GLYPH.ellipsis}`), safeWidth, GLYPH.ellipsis, false);
	}
	const sep = ` ${GLYPH.sep} `;
	const candidates =
		options.parentTabId !== null
			? [`x cancel${sep}p Panos${sep}q close`, `x${sep}p${sep}q`]
			: [`x cancel${sep}q close`, `x${sep}q`];
	const chosen = candidates.find((text) => visibleWidth(text) <= safeWidth) ?? candidates.at(-1) ?? "q close";
	return truncateToWidth(dimText(chosen), safeWidth, GLYPH.ellipsis, false);
}

/**
 * Live polling view for an owner-launched worker tab whose run is queued waiting for capacity,
 * or settled before starting.
 */
export function renderQueuedRunView(options: QueuedRunViewOptions): string[] {
	const theme = pancodeTheme();
	const safeWidth = Math.max(20, options.width);
	const safeRows = Math.max(4, options.rows);
	const terminalState = options.terminalState ?? null;
	const mark = terminalState !== null ? RAIL_MARKS.failed : RAIL_MARKS.working;
	const glyph = theme.fg(mark.tone, mark.glyph);
	const statusWord =
		terminalState === "canceled" ? "canceled" : terminalState === "ended" ? "ended" : "waiting for capacity";
	const sep = dimText(` ${GLYPH.sep} `);
	const header = [
		truncateToWidth(
			`${glyph} ${theme.style("transcriptHeading", "worker", { bold: true })} ${theme.fg(mark.tone, statusWord)}${sep}${dimText(sanitizeInline(options.runId))}`,
			safeWidth,
			GLYPH.ellipsis,
			false,
		),
		rule(theme, safeWidth),
	];
	const noticeText =
		terminalState === "canceled"
			? "Run canceled before starting."
			: terminalState === "ended"
				? "Run ended before starting."
				: "Run is queued waiting for capacity. It will stream here once it starts.";
	const body = renderNoticeRow(noticeText, terminalState !== null ? "warning" : "info", safeWidth);
	const footer = renderQueuedFooter(options, safeWidth);
	const bodyBudget = Math.max(1, safeRows - header.length - 1);
	const paddedBody = body.slice(0, bodyBudget);
	while (paddedBody.length < bodyBudget) paddedBody.push("");
	return [...header, ...paddedBody, footer];
}

/**
 * Clean fallback screen when a run is not found or outside the visibility scope.
 */
export function renderMissingRunView(
	runId: string,
	reason: string,
	width: number,
	rows: number,
	parentTabId: string | null,
): string[] {
	const theme = pancodeTheme();
	const safeWidth = Math.max(20, width);
	const safeRows = Math.max(4, rows);
	const header = [
		truncateToWidth(
			`${theme.fg("error", GLYPH.error)} ${assistantAccentText("Worker view", true)} ${dimText(GLYPH.sep)} ${dimText(sanitizeInline(runId))}`,
			safeWidth,
			GLYPH.ellipsis,
			false,
		),
		rule(theme, safeWidth),
	];
	const body = renderNoticeRow(sanitizeInline(reason), "warning", safeWidth);
	const footer = renderWorkerFooter({
		width: safeWidth,
		parentTabId,
		transientNote: null,
		scrollIndicator: null,
	});
	const bodyBudget = Math.max(1, safeRows - header.length - 1);
	const paddedBody = body.slice(0, bodyBudget);
	while (paddedBody.length < bodyBudget) paddedBody.push("");
	return [...header, ...paddedBody, footer];
}
