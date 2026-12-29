// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { isAbsolute, relative, resolve, sep } from "node:path";
import * as Diff from "diff";
import { truncateUtf8 } from "../core/truncate-utf8.js";
import type { DiffDocument } from "../core/views/diff-model.js";
import { capDiffLine, DIFF_TRUNCATION_MARKER } from "../core/views/diff-rows.js";
import { hasBinaryNul, redactMultilinePemBlocks } from "../lib/diff-engine/budget.js";
import { normalizeToLF } from "../lib/diff-engine/edit-apply.js";
import { holdsSecretName, isDataFile, maskKeyedLines } from "../lib/diff-engine/keyed-secrets.js";
import { generateDiffDocument } from "./diff-engine.js";

/**
 * MUTATE size posture for `details.diff`: the diff is a bounded review surface,
 * not an offloadable OBSERVE payload. A single changed-or-context line is capped
 * in width so a multi-megabyte line (e.g. a change adjacent to a 21MB minified
 * line) cannot make the diff larger than the file, and the whole diff carries a
 * byte backstop for pathological multi-line changes. Line accounting
 * (`firstChangedLine`, elision counts) is unaffected because only the rendered
 * text is capped, never the line count.
 */
const MAX_DIFF_BYTES = 32_768;

export interface EditDiffResult {
	diff: string;
	firstChangedLine: number | undefined;
	/** Line counts of the whole change; the diff text itself is capped. */
	addedLines: number;
	removedLines: number;
}

/** One changed region with its context lines, as plain text for a client that draws its own diff (ACP `diff`). */
export interface TextHunk {
	oldText: string;
	newText: string;
}

export interface EditDiffDocumentResult {
	diffDoc: DiffDocument;
	/** Every changed region; empty for a binary or huge change or one near a keyed secret, which keeps its text answer only. */
	textHunks: TextHunk[];
	firstChangedLine: number | undefined;
	addedLines: number;
	removedLines: number;
}

function lineCount(content: string): number {
	let lines = 1;
	for (let i = 0; i < content.length; i += 1) {
		if (content.charCodeAt(i) === 10) lines += 1;
	}
	return lines;
}

export function generateDiffString(oldContent: string, newContent: string, contextLines = 4): EditDiffResult {
	const parts = Diff.diffLines(oldContent, newContent);
	const output: string[] = [];
	const lineNumWidth = String(Math.max(lineCount(oldContent), lineCount(newContent))).length;
	const ellipsis = ` ${" ".repeat(lineNumWidth)} ...`;
	// Removed lines carry their old number and every other line its number in the file as it now reads, so a
	// context line after an insertion continues the added lines' count instead of stepping back to its old one.
	let oldLineNum = 1;
	let newLineNum = 1;
	let lastWasChange = false;
	let firstChangedLine: number | undefined;
	let addedLines = 0;
	let removedLines = 0;
	const pushContext = (lines: ReadonlyArray<string>): void => {
		for (const line of lines) {
			output.push(` ${String(newLineNum).padStart(lineNumWidth, " ")} ${line}`);
			oldLineNum += 1;
			newLineNum += 1;
		}
	};

	for (let i = 0; i < parts.length; i += 1) {
		const part = parts[i];
		if (!part) continue;
		let raw = part.value.split("\n");
		if (raw[raw.length - 1] === "") raw.pop();
		// Cap each line's width up front; array length (and thus every downstream
		// count/slice) is preserved, so only the rendered text shrinks.
		raw = raw.map(capDiffLine);

		if (part.added || part.removed) {
			firstChangedLine ??= newLineNum;
			if (part.added) addedLines += raw.length;
			else removedLines += raw.length;
			for (const line of raw) {
				if (part.added) {
					output.push(`+${String(newLineNum).padStart(lineNumWidth, " ")} ${line}`);
					newLineNum += 1;
				} else {
					output.push(`-${String(oldLineNum).padStart(lineNumWidth, " ")} ${line}`);
					oldLineNum += 1;
				}
			}
			lastWasChange = true;
			continue;
		}

		const nextPart = parts[i + 1];
		const nextIsChange = Boolean(nextPart?.added || nextPart?.removed);
		if (!lastWasChange && !nextIsChange) {
			oldLineNum += raw.length;
			newLineNum += raw.length;
		} else {
			const leading = lastWasChange ? Math.min(raw.length, contextLines) : 0;
			const trailing = nextIsChange ? Math.min(raw.length - leading, contextLines) : 0;
			const skipped = raw.length - leading - trailing;
			if (leading > 0) pushContext(raw.slice(0, leading));
			if (skipped > 0) {
				output.push(ellipsis);
				oldLineNum += skipped;
				newLineNum += skipped;
			}
			if (trailing > 0) pushContext(raw.slice(raw.length - trailing));
		}
		lastWasChange = false;
	}

	const diff = truncateUtf8(output.join("\n"), MAX_DIFF_BYTES, `\n${DIFF_TRUNCATION_MARKER}`);
	return { diff, firstChangedLine, addedLines, removedLines };
}

export function formatDiffFilePath(cwd: string, targetPath: string): string {
	const resolvedCwd = resolve(cwd);
	const resolvedTarget = resolve(resolvedCwd, targetPath);
	const rel = relative(resolvedCwd, resolvedTarget);
	if (rel.length === 0 || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
		return resolvedTarget;
	}
	return sep === "\\" ? rel.replace(/\\/gu, "/") : rel;
}

/** The most UTF-8 bytes one change's hunks may take as JSON, and the most changed lines they are computed for. */
const MAX_TEXT_HUNK_BYTES = 64 * 1024;
const MAX_TEXT_HUNK_EDITS = 2_000;

/**
 * The changed regions, with secrets hidden as in the diff document. Data names its secrets in ways only a parser follows,
 * so a data file that holds one secret name anywhere sends none and keeps its text answer.
 */
function textHunksOf(before: string, after: string, filePath = ""): TextHunk[] {
	if (hasBinaryNul(before) || hasBinaryNul(after)) return [];
	const [old = "", next = ""] = [before, after].map((text) => redactMultilinePemBlocks(normalizeToLF(text)));
	if (isDataFile(filePath) && (holdsSecretName(old) || holdsSecretName(next))) return [];
	const patch = Diff.structuredPatch("", "", old, next, "", "", { context: 3, maxEditLength: MAX_TEXT_HUNK_EDITS });
	const cut = (text: string) => {
		const masked = maskKeyedLines(text, filePath);
		const total = lineCount(text);
		return (start: number, count: number): string =>
			Array.from({ length: count }, (_, i) => `${masked.line(start - 1 + i)}${start + i < total ? "\n" : ""}`).join("");
	};
	const [oldLines, newLines] = [cut(old), cut(next)];
	const hunks = (patch?.hunks ?? []).flatMap((hunk) => {
		const oldText = oldLines(hunk.oldStart, hunk.oldLines);
		const newText = newLines(hunk.newStart, hunk.newLines);
		// The mask hid the only change.
		return oldText === newText ? [] : [{ oldText, newText }];
	});
	return Buffer.byteLength(JSON.stringify(hunks), "utf8") > MAX_TEXT_HUNK_BYTES ? [] : hunks;
}

export function generateEditDiffDocument(
	before: string,
	after: string,
	opts?: { filePath?: string; language?: string; newFile?: boolean },
): EditDiffDocumentResult {
	const diffDoc = generateDiffDocument({
		before,
		after,
		...(opts?.filePath !== undefined ? { filePath: opts.filePath } : {}),
		...(opts?.language !== undefined ? { language: opts.language } : {}),
		...(opts?.newFile !== undefined ? { newFile: opts.newFile } : {}),
	});
	return {
		diffDoc,
		textHunks: textHunksOf(before, after, opts?.filePath),
		firstChangedLine: diffDoc.summary.firstChangedLine,
		addedLines: diffDoc.summary.addedLines,
		removedLines: diffDoc.summary.removedLines,
	};
}
