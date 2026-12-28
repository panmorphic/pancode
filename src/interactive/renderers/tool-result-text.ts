// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { type CallFact, callFactRowState } from "../../core/call-fact.js";
import type { OutputStyle } from "../../core/defaults.js";
import { ToolNames } from "../../core/tool-names.js";
import { isRecord } from "../../core/type-guards.js";
import { type DiffDocument, fromPlainTextDiff, ownDiff } from "../../core/views/diff-model.js";
import { projectDiff } from "../../core/views/diff-presentation.js";
import { reviewDiffStat } from "../../core/views/diff-rows.js";
import { formatSize } from "../../core/views/tool-words.js";
import { truncateToWidth } from "../../engine/tui.js";
import { sanitizeMultilineDisplayText } from "../../lib/call-target/call-target.js";
import { holdUnresolvedUserinfo, redactSecretString } from "../../lib/secrets/redaction.js";
import { toolResultPresentationText } from "../../tools/result-disposition.js";
/** Tool result text: command-status envelopes, killed output, model notes, diffs, and the output blocks. */
import { cardRows } from "../card.js";
import { GLYPH } from "../theme/index.js";
import { shellCommandInk, toolOutputInk } from "./code-ink.js";
import { renderDiffViewModel } from "./diff.js";
import { tryRenderJson, tryRenderXml } from "./structured.js";
import {
	BODY_INDENT_VISIBLE_WIDTH,
	detailsOf,
	FULL_RESULT_PREVIEW_LIMIT,
	jsonStringifySafe,
	RAIL_ERROR,
	RAIL_NORMAL,
	resultCharLimit,
	resultRowLimit,
	SEP,
	shellMark,
	stripShellWrapperForDisplay,
	type ToolBodyRenderOptions,
	theme,
	toolMeta,
	truncate,
} from "./tool-call-model.js";

/** Trailing command status line stripped from failed output bodies since the row already states it. */
const COMMAND_STATUS_LINE =
	/^(?:bash: command failed \(exit (?<exit>[^)]+)\)(?:: (?<message>.+))?|Command exited with code (?<code>[0-9?]+)|bash: command timed out after \d+ms|bash: this command ran past its own .+ timeout and was stopped\..*|bash: this command printed nothing and used no CPU for .+ and was stopped as (?<idle>idle) \(.*|bash: command aborted(?: after \d+s of its \S+ time limit\. The host ended the run(?:: (?<cause>.+)| and recorded no cause\.))?)$/u;

const VERIFY_TIMEOUT_LINE =
	/^verify: (?:run \d+(?:\/| of )\d+: )?timed out after (?:(?<seconds>\d+(?:\.\d+)?) s|(?<ms>\d+)ms)(?: \(.*\))?$/u;

interface CommandStatus {
	index: number;
	exit?: string | null;
	idle: boolean;
	timeoutSeconds: string | null;
	message: string | null;
	cause: string | null;
}

export function formatVerifyTimeoutSeconds(timeoutMs: number): string {
	return `${Number((timeoutMs / 1000).toFixed(3))} s`;
}

export function commandStatusLine(result: unknown): CommandStatus | null {
	const text = resultEnvelopeText(result);
	if (typeof text !== "string") return null;
	const lines = text.split("\n");
	for (let index = lines.length - 1; index >= 0; index -= 1) {
		const line = (lines[index] ?? "").trim();
		if (line.length === 0) continue;
		const g = COMMAND_STATUS_LINE.exec(line)?.groups;
		if (g === undefined) break;
		const exit = g.exit ?? g.code ?? null;
		const msg = g.message ?? null;
		return {
			index,
			exit,
			idle: g.idle !== undefined,
			timeoutSeconds: null,
			message: msg !== null && msg.trim().toLowerCase() === `command exited with code ${exit}` ? null : msg,
			cause: g.cause ?? null,
		};
	}
	for (let index = 0; index < lines.length; index += 1) {
		const line = (lines[index] ?? "").trim();
		if (line.length === 0) continue;
		const g = VERIFY_TIMEOUT_LINE.exec(line)?.groups;
		if (g === undefined) return null;
		const timeoutSeconds =
			g.seconds !== undefined ? `${g.seconds} s` : g.ms !== undefined ? formatVerifyTimeoutSeconds(Number(g.ms)) : null;
		return { index, idle: false, timeoutSeconds, message: null, cause: null };
	}
	return null;
}

export function stoppedIdle(
	details: Record<string, unknown> | null | undefined,
	status: CommandStatus | null,
): boolean {
	return details?.timedOutBy === "idle" || status?.idle === true;
}

export function withoutCommandStatus(result: unknown, fact?: CallFact, toolName?: string): unknown {
	const status = commandStatusLine(result);
	const text = unwrapResultEnvelope(result, fact, toolName);
	if (status === null || typeof text !== "string") return text;
	const lines = text.split("\n");
	if (status.message !== null) lines[status.index] = status.message;
	else {
		lines.splice(status.index, 1);
		if (status.index === 0) while (lines[0] !== undefined && lines[0].trim().length === 0) lines.shift();
	}
	return lines.join("\n").replace(/\n+$/u, "");
}

const KILLED_STATUS_RE =
	/^(?:bash: command (?:aborted|timed out|output exceeded)\b|(?:bash: command failed \(exit |Command exited with code )(?:124|1(?:2[89]|[3-9]\d)|2\d\d)\b)/u;
const TAIL_NOTE_PREFIX = "[Output tail-truncated";
const STDOUT_TAIL_MARK = "--- stdout tail ---";
const STDERR_TAIL_MARK = "--- stderr tail ---";

export function exitMeansKilled(code: unknown): boolean {
	return typeof code === "number" && (code === 124 || code >= 128);
}

/** Whether trailing output may end mid-URL because its process was cut short or is still running (#446). */
function killedWithOpenOutput(result: unknown, text: string, fact?: CallFact, toolName?: string): boolean {
	const details = detailsOf(result);
	if (details?.outputEndsOpen === false) return false;
	if (isRecord(details?.progress)) return true;
	// A monitor wait's timeout and exit status describe the worker, not a cut in this text.
	if (toolName === ToolNames.Monitor && fact?.of === undefined) return false;
	const state = callFactRowState(fact);
	if (state === "stopped" || state === "timed_out" || fact?.outcome === "capped") return true;
	// A missing Fact must not release a partial credential on replay. A signal can cut
	// the last line even when the shell reports an ordinary exit (#446).
	if (typeof details?.signal === "string" || details?.exitCode === null) return true;
	if (!fact && text.includes("\n\nbash: this command ")) return true;
	if (typeof details?.exitCode === "number") return exitMeansKilled(details.exitCode);
	if (!fact && (toolName === ToolNames.RunScript || toolName === ToolNames.Verify)) return true;
	return KILLED_STATUS_RE.test(text.slice(text.lastIndexOf("\n\n") + 2));
}

/**
 * Where a killed process's output ends depends on the tool. run_script lists each stream's tail. A running one ends its
 * text with its stderr, whose last line is what can still grow. A finished one follows stderr with trailing lines not
 * marked apart from it, so every stderr line holds. bash ends its output in the paragraph before its status line, and
 * past the cap before the tail note too. A single paragraph ends in the output itself.
 */
function holdKilledOutput(text: string, running: boolean): string {
	const lines = text.split("\n");
	const stderr = lines.lastIndexOf(STDERR_TAIL_MARK);
	if (stderr > 0 && lines.includes(STDOUT_TAIL_MARK)) {
		lines[stderr - 1] = holdUnresolvedUserinfo(lines[stderr - 1] ?? "");
		for (let index = running ? lines.length - 1 : stderr + 1; index < lines.length; index += 1) {
			lines[index] = holdUnresolvedUserinfo(lines[index] ?? "");
		}
		return lines.join("\n");
	}
	const paragraphs = text.split("\n\n");
	if (paragraphs.length === 1) return holdUnresolvedUserinfo(text);
	const notes = paragraphs.at(-1)?.startsWith(TAIL_NOTE_PREFIX) ? 2 : 1;
	const output = paragraphs.length - 1 - notes;
	if (output < 0) return text;
	paragraphs[output] = holdUnresolvedUserinfo(paragraphs[output] ?? "");
	return paragraphs.join("\n\n");
}

export function unwrapResultEnvelope(result: unknown, fact?: CallFact, toolName?: string): unknown {
	const unwrapped = resultEnvelopeText(result);
	return typeof unwrapped === "string" && killedWithOpenOutput(result, unwrapped, fact, toolName)
		? holdKilledOutput(unwrapped, isRecord(detailsOf(result)?.progress))
		: unwrapped;
}

function resultEnvelopeText(result: unknown): unknown {
	if (typeof result === "string" || result === null || result === undefined) return result;
	const presentationText = toolResultPresentationText(result);
	if (presentationText !== null) return presentationText;
	const blocks = Array.isArray(result)
		? result
		: isRecord(result) && Array.isArray(result.content)
			? result.content
			: null;
	if (blocks === null) return result;
	const parts: string[] = [];
	for (const block of blocks) {
		if (!isRecord(block)) return result;
		if (block.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
			continue;
		}
		if (block.type === "image" && typeof block.data === "string") {
			const mimeType = typeof block.mimeType === "string" ? block.mimeType : "image/unknown";
			const padding = block.data.endsWith("==") ? 2 : block.data.endsWith("=") ? 1 : 0;
			const bytes = Math.max(0, Math.floor((block.data.length * 3) / 4) - padding);
			parts.push(`[image ${mimeType}${SEP}${formatSize(bytes)}]`);
			continue;
		}
		if (typeof block.type === "string") {
			parts.push(`[${block.type} content]`);
			continue;
		}
		return result;
	}
	if (parts.length === 0) return result;
	return parts.join("\n");
}

function isEmptyResult(result: unknown): boolean {
	if (result === null || result === undefined) return true;
	if (typeof result === "string" && result.length === 0) return true;
	return false;
}

/**
 * Tool output is untrusted terminal input. Cursor movement, backspaces and
 * carriage returns inside a row break the diff renderer's one-row-per-line
 * accounting, so everything but the line structure is neutralized here.
 */
/**
 * Lines middleware attaches to a tool result for the model (`[middleware:info]
 * …`), split from the output they lead or trail. Only whole lines at the start
 * or the end of the text count, so output that merely quotes the tag stays put.
 */
const MODEL_NOTE_LINE = /^\[middleware:[a-z-]+\] (.+)$/u;

export function splitModelNotes(text: string): { body: string; notes: string[] } {
	const lines = text.split("\n");
	const leading: string[] = [];
	while (lines.length > 0) {
		const note = MODEL_NOTE_LINE.exec(lines[0] ?? "")?.[1];
		if (note === undefined) break;
		leading.push(note);
		lines.shift();
		while (lines.length > 0 && (lines[0] ?? "").trim().length === 0) lines.shift();
	}
	const trailing: string[] = [];
	while (lines.length > 0) {
		const note = MODEL_NOTE_LINE.exec(lines[lines.length - 1] ?? "")?.[1];
		if (note === undefined) break;
		trailing.unshift(note);
		lines.pop();
	}
	if (trailing.length > 0) while (lines.length > 0 && (lines[lines.length - 1] ?? "").trim().length === 0) lines.pop();
	return { body: lines.join("\n"), notes: [...leading, ...trailing] };
}

export function resultText(result: unknown, limit = FULL_RESULT_PREVIEW_LIMIT): string {
	const text = typeof result === "string" ? result : jsonStringifySafe(result);
	// Only what can be shown is sanitized: a 2 MB result cost most of a second per
	// first render when the whole of it went through the sanitizer before the cut.
	// Twice the limit leaves room for the escapes the sanitizer removes.
	const window = Number.isFinite(limit) ? limit * 2 : Number.POSITIVE_INFINITY;
	if (text.length <= window) return truncate(sanitizeMultilineDisplayText(text).text, limit);
	const shown = sanitizeMultilineDisplayText(text.slice(0, window)).text;
	return shown.length > limit ? truncate(shown, limit) : `${shown}${GLYPH.ellipsis}`;
}

function truncateRowsMiddle(rows: ReadonlyArray<string>, rowLimit: number, isError: boolean): string[] {
	if (rows.length <= rowLimit) return [...rows];
	if (rowLimit <= 1)
		return [
			`${isError ? RAIL_ERROR() : RAIL_NORMAL()}${theme.fg("foldedHint", `${GLYPH.ellipsis} ${rows.length} lines hidden`)}`,
		];
	const available = rowLimit - 1;
	const head = Math.floor(available / 2);
	const tail = available - head;
	const hidden = Math.max(0, rows.length - head - tail);
	return [
		...rows.slice(0, head),
		`${isError ? RAIL_ERROR() : RAIL_NORMAL()}${theme.fg("foldedHint", `${GLYPH.ellipsis} ${hidden} lines hidden`)}`,
		...rows.slice(-tail),
	];
}

function renderOutputRows(text: string, width: number, isError: boolean, rowLimit: number): string[] {
	const rows: string[] = [];
	for (const raw of toolOutputInk(text)) {
		rows.push(...cardRows(raw, width, isError));
	}
	return truncateRowsMiddle(rows, rowLimit, isError);
}

function renderStructuredOutputRows(
	unwrapped: unknown,
	width: number,
	isError: boolean,
	rowLimit: number,
): string[] | null {
	const bodyWidth = Math.max(1, width - BODY_INDENT_VISIBLE_WIDTH);
	const structured =
		typeof unwrapped === "string"
			? (tryRenderJson(unwrapped, bodyWidth, { lineLimit: rowLimit }) ??
				tryRenderXml(unwrapped, bodyWidth, { lineLimit: rowLimit }))
			: tryRenderJson(unwrapped, bodyWidth, { lineLimit: rowLimit });
	if (!structured) return null;
	const out: string[] = [];
	for (const row of structured) out.push(...cardRows(row, width, isError));
	return out;
}

function highlightBashCommand(command: string): string {
	return shellCommandInk(sanitizeMultilineDisplayText(command).text).join("\n");
}

function isDiffDocument(value: unknown): value is DiffDocument {
	return (
		isRecord(value) &&
		value.version === 1 &&
		typeof value.kind === "string" &&
		isRecord(value.summary) &&
		typeof value.summary.addedLines === "number" &&
		typeof value.summary.removedLines === "number" &&
		isRecord(value.body) &&
		typeof value.body.kind === "string"
	);
}

function resultDiff(result: unknown): string | null {
	const value = detailsOf(result)?.diff;
	return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Structured `DiffDocument` carried on `details.diffDoc`, falling back to
 * parsing a plain-text `details.diff` string (for external/MCP tools or older
 * ledger entries).
 */
export function resultDiffDoc(result: unknown): DiffDocument | null {
	const details = detailsOf(result);
	if (details === null) return null;
	if (isDiffDocument(details.diffDoc)) return ownDiff(details.diffDoc);
	if (typeof details.diff === "string" && details.diff.length > 0) {
		return fromPlainTextDiff(redactSecretString(details.diff));
	}
	return null;
}

/**
 * Added and removed line counts of a mutation, read from `details.diffDoc`
 * summary when present or from the plain-text `details.diff` fallback.
 * These are the change facts a folded row carries in every style, which is
 * what lets Compact describe a change without its payload.
 */
export function changeStat(result: unknown): { added: number; removed: number } | null {
	const details = detailsOf(result);
	if (details !== null && isDiffDocument(details.diffDoc)) {
		const { addedLines, removedLines, newFile } = ownDiff(details.diffDoc).summary;
		return addedLines + removedLines > 0 || newFile === true ? { added: addedLines, removed: removedLines } : null;
	}
	const diff = resultDiff(result);
	return diff === null ? null : reviewDiffStat(diff);
}

export interface RenderMutationDiffOptions {
	style?: OutputStyle;
	maxRows?: number;
}

export function renderMutationDiffBlock(
	diffOrDoc: DiffDocument | string,
	width: number,
	color: boolean,
	options: RenderMutationDiffOptions = {},
): string[] {
	const doc = typeof diffOrDoc === "string" ? fromPlainTextDiff(diffOrDoc) : diffOrDoc;
	const style = options.style ?? "detailed";
	const maxRows = options.maxRows !== undefined ? Math.max(0, Math.floor(options.maxRows)) : undefined;
	if (maxRows === 0 && style !== "compact") return [];
	const view = projectDiff(doc, style, maxRows !== undefined && maxRows > 0 ? { maxRows } : undefined);
	const bodyWidth = Math.max(1, width - BODY_INDENT_VISIBLE_WIDTH);
	const rendered = renderDiffViewModel(view, bodyWidth, { color });
	if (maxRows !== undefined && maxRows > 0 && rendered.length > maxRows) {
		const safeWidth = Math.max(1, width);
		if (maxRows === 1) {
			const hidden = rendered.length;
			const marker = `${GLYPH.ellipsis} ${hidden} more ${hidden === 1 ? "line" : "lines"}`;
			return [
				truncateToWidth(
					`${RAIL_NORMAL()}${color ? theme.fg("foldedHint", marker) : marker}`,
					safeWidth,
					GLYPH.ellipsis,
					false,
				),
			];
		}
		const kept = rendered.slice(0, maxRows - 1);
		const hidden = rendered.length - kept.length;
		const marker = `${GLYPH.ellipsis} ${hidden} more ${hidden === 1 ? "line" : "lines"}`;
		return [
			...kept.map((line) => `${RAIL_NORMAL()}${line}`),
			truncateToWidth(
				`${RAIL_NORMAL()}${color ? theme.fg("foldedHint", marker) : marker}`,
				safeWidth,
				GLYPH.ellipsis,
				false,
			),
		];
	}
	return rendered.map((line) => `${RAIL_NORMAL()}${line}`);
}

interface BashArgs {
	command: string;
}

/**
 * Defensive shape check: bash-tool args must carry a string `command` for the
 * `$ <cmd>` echo line to render. Anything else falls through to the standard
 * result block so the dispatch is opportunistic and never throws.
 */
export function asBashArgs(args: unknown): BashArgs | null {
	if (!isRecord(args)) return null;
	const command = args.command;
	if (typeof command !== "string") return null;
	return { command: redactSecretString(command) };
}

export function resultLineCount(result: unknown): number {
	const unwrapped = resultEnvelopeText(result);
	if (typeof unwrapped !== "string" || unwrapped.length === 0) return 0;
	// A note to the model is not output, so it adds no lines to what the command printed.
	const normalized = splitModelNotes(unwrapped).body.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
	const withoutTerminator = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
	return withoutTerminator.split("\n").length;
}

/**
 * Bash subrenderer: emits `$ <cmd>` (full command) on its own line under the
 * rail, then the unwrapped output via the same chain as `renderResultBlock`.
 * Mirrors pi-coding-agent's bash component shape so users see exactly what
 * was executed before the output. Failures use the same command and output
 * body while the caller selects the red rail and error status.
 */
export function renderBashResultBlock(
	args: BashArgs,
	result: unknown,
	width: number,
	isError: boolean,
	opts: ToolBodyRenderOptions = {},
	fact?: CallFact,
): string[] {
	const out: string[] = [];
	const commandLine = `${shellMark("$")} ${highlightBashCommand(stripShellWrapperForDisplay(args.command))}`;
	out.push(...cardRows(commandLine, width, isError));
	const unwrapped = unwrapResultEnvelope(result, fact, ToolNames.Bash);
	if (isEmptyResult(unwrapped)) {
		out.push(...cardRows(toolMeta("(no output)"), width, isError));
		return out;
	}
	out.push(...renderOutputRows(resultText(unwrapped, resultCharLimit(opts)), width, isError, resultRowLimit(opts)));
	return out;
}

export function renderResultBlock(
	result: unknown,
	isError: boolean,
	width: number,
	opts: ToolBodyRenderOptions = {},
	fact?: CallFact,
	toolName?: string,
): string[] {
	const unwrapped = unwrapResultEnvelope(result, fact, toolName);
	if (isEmptyResult(unwrapped)) {
		return cardRows(toolMeta("(no output)"), width, isError);
	}
	const structured = renderStructuredOutputRows(unwrapped, width, isError, resultRowLimit(opts));
	if (structured) return structured;
	return renderOutputRows(resultText(unwrapped, resultCharLimit(opts)), width, isError, resultRowLimit(opts));
}
