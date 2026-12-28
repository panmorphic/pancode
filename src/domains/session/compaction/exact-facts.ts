// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The checkpoint's harness-measured facts, written beside the model's summary.
 *
 * A summary is model-written, so the counts and anchors in it are the model's
 * recollection: a live run carried "39 helpers per file" across three
 * checkpoints when every file held 40, and its first edit after the cut quoted
 * text the file never contained. This block is the part of a checkpoint the
 * summarizer cannot write: the files compacted context touched, with their line
 * count and content hash read from disk at the cut, and the exact numbers recent
 * tool calls returned (exit codes, test counts, match counts) with the call that
 * produced each. Later checkpoints carry it forward.
 */

import { readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { isCallFact } from "../../../core/call-fact.js";
import { sha256Hex } from "../../../core/hash.js";
import { effectiveToolCall, expandChainMessages } from "../../../core/tool-surface.js";
import { isRecord } from "../../../core/type-guards.js";
import { expandPath } from "../../../tools/path-utils.js";
import type { recallableRefs } from "../../context/working-set/recall.js";
import type { SessionEntry } from "../entries.js";
import { toolResultText } from "../message-projection.js";

export interface FileOperations {
	read: Set<string>;
	modified: Set<string>;
}

/** Files measured on disk per checkpoint; later paths are still listed, unmeasured. */
const MEASURED_FILES_MAX = 24;
/** A larger file is reported by size alone rather than read whole at the cut. */
const MEASURED_FILE_MAX_BYTES = 2 * 1024 * 1024;
/** Newest numeric tool results carried per checkpoint. */
const RESULTS_MAX = 8;
const SUBJECT_MAX_CHARS = 72;
/** A hidden result this short, whitespace folded, rides its refs line verbatim instead of only by ref. */
const LITERAL_MAX_CHARS = 160;
const HASH_CHARS = 12;

const BLOCK = /\n*<exact-facts\b[^>]*>\n([\s\S]*?)\n<\/exact-facts>\n*/giu;
const ECHOED_BLOCK = /\n*<exact-facts\b[^>]*>[\s\S]*?(?:<\/exact-facts\s*>|$)\n*/giu;
const FILE_LINE =
	/^(read|modified) (.+?)(?: lines=\d+ sha256=[0-9a-f]+| bytes=\d+| missing| unreadable| not-a-file)?(?: ref=\S+)?$/u;
const RESULTS_HEADING = "results:";
const REFS_HEADING = "refs:";

/** Every path the prior block named, with its operation. */
export function recordPriorFileOperations(summary: string, record: (operation: string, path: string) => void): void {
	for (const [, body] of summary.matchAll(BLOCK)) {
		for (const line of (body ?? "").split("\n")) {
			if (line === RESULTS_HEADING || line === REFS_HEADING) break;
			const match = FILE_LINE.exec(line);
			if (match?.[1] && match[2]) record(match[1] === "read" ? "read" : "edit", match[2]);
		}
	}
}

/** The model may echo the prior block it saw in `<previous-context>`; the harness copy is the only one kept. */
export function stripEchoedExactFacts(text: string): string {
	return text.replace(ECHOED_BLOCK, "\n\n");
}

function measureFile(filePath: string, cwd: string | undefined): string {
	if (cwd === undefined) return "";
	const expanded = expandPath(filePath);
	const absolute = isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
	let size: number;
	try {
		const stat = statSync(absolute);
		if (!stat.isFile()) return " not-a-file";
		size = stat.size;
	} catch {
		return " missing";
	}
	if (size > MEASURED_FILE_MAX_BYTES) return ` bytes=${size}`;
	try {
		const bytes = readFileSync(absolute);
		let newlines = 0;
		for (const byte of bytes) if (byte === 10) newlines += 1;
		// The read tool's count: an unterminated last line is still a line.
		const lines = newlines + (bytes.length > 0 && bytes[bytes.length - 1] !== 10 ? 1 : 0);
		const hash = sha256Hex(bytes).slice(0, HASH_CHARS);
		return ` lines=${lines} sha256=${hash}`;
	} catch {
		return " unreadable";
	}
}

function oneLine(text: string, max = SUBJECT_MAX_CHARS): string {
	const flat = text.replace(/\s+/gu, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

const COUNT_WORDS =
	/\b(\d+)\s+(passed|passing|failed|failing|skipped|pending|todo|errors?|tests?|suites?|total)\b|\b(tests|pass|fail|skipped|cancelled|todo)\s+(\d+)\s*$/gimu;

/** Test-runner tallies in a command's output, newest wording per label. */
function testCounts(text: string): string[] {
	const counts = new Map<string, string>();
	for (const match of text.slice(-4000).matchAll(COUNT_WORDS)) {
		const label = (match[2] ?? match[3] ?? "").toLowerCase();
		const value = match[1] ?? match[4];
		if (label && value) {
			counts.delete(label);
			counts.set(label, value);
		}
	}
	return [...counts].map(([label, value]) => `${value} ${label}`);
}

interface CallFacts {
	toolName: string;
	args: Record<string, unknown> | undefined;
}

function collectCalls(entries: ReadonlyArray<SessionEntry>): Map<string, CallFacts> {
	const calls = new Map<string, CallFacts>();
	const add = (id: unknown, name: unknown, args: unknown): void => {
		if (typeof id !== "string" || typeof name !== "string") return;
		const effective = effectiveToolCall(name, args);
		calls.set(id, { toolName: effective.toolName, args: effective.args });
	};
	for (const entry of entries) {
		if (entry.kind !== "message" || !isRecord(entry.payload)) continue;
		const payload = entry.payload;
		if (entry.role === "tool_call") add(payload.toolCallId, payload.name, payload.args ?? payload.arguments);
		else if (entry.role === "assistant" && Array.isArray(payload.content))
			for (const block of payload.content)
				if (isRecord(block) && block.type === "toolCall") add(block.id, block.name, block.arguments ?? block.args);
	}
	return calls;
}

function subjectOf(toolName: string, args: Record<string, unknown> | undefined): string {
	if (args === undefined) return toolName;
	const named = (key: string): string | undefined => {
		const value = args[key];
		return typeof value === "string" && value.trim().length > 0 ? value : undefined;
	};
	const command = named("command") ?? named("cmd");
	if (command !== undefined) return `${toolName} \`${oneLine(command)}\``;
	const pattern = named("pattern") ?? named("query");
	const path = named("path");
	const parts = [pattern === undefined ? undefined : `\`${oneLine(pattern, 40)}\``, path].filter(Boolean);
	return parts.length > 0 ? `${toolName} ${parts.join(" ")}` : toolName;
}

const OUTCOME_LABEL: Readonly<Record<string, string>> = {
	timed_out: "timed-out",
	stopped: "stopped",
	capped: "capped",
	failed: "failed",
};

/** Exact facts one settled tool result carries, or null when it has no Fact or nothing worth carrying. */
function numericResult(payload: Record<string, unknown>, call: CallFacts | undefined): string | null {
	const fact = isCallFact(payload.fact) ? payload.fact : undefined;
	if (fact === undefined || (fact.delivery !== "ran" && fact.delivery !== "running")) return null;
	const toolName = call?.toolName ?? (typeof payload.toolName === "string" ? payload.toolName : undefined);
	if (toolName === undefined || toolName === "read") return null;
	const details = isRecord(payload.result) && isRecord(payload.result.details) ? payload.result.details : undefined;
	const facts: string[] = [];
	const isCommand =
		fact.check !== undefined ||
		fact.of !== undefined ||
		toolName === "bash" ||
		toolName === "verify" ||
		toolName === "run_script";
	if (fact.delivery === "running") {
		facts.push("running");
	} else {
		const label = OUTCOME_LABEL[fact.outcome] ?? (fact.outcome === "passed" && isCommand ? "passed" : undefined);
		if (label !== undefined) facts.push(label);
		const quotedExit =
			typeof details?.checkExitCode === "number"
				? details.checkExitCode
				: typeof details?.exitCode === "number" && (fact.outcome === "passed" || details.exitCode !== 0)
					? details.exitCode
					: undefined;
		if (
			isCommand &&
			(fact.outcome === "passed" || fact.outcome === "failed") &&
			fact.check?.settled !== false &&
			quotedExit !== undefined
		)
			facts.push(`exit=${quotedExit}`);
	}
	if (fact.check !== undefined) facts.push(`check=${fact.check.name}${fact.check.settled ? "" : " (unsettled)"}`);
	if (fact.of !== undefined) facts.push(`of=${fact.of}`);
	const obs = isRecord(details?.observation) ? details.observation : undefined;
	if (obs && typeof obs.unit === "string" && obs.unit !== "lines") {
		if (typeof obs.totalCount === "number") facts.push(`${obs.totalCount} ${obs.unit}`);
		else if (typeof obs.shownCount === "number") facts.push(`${obs.shownCount}+ ${obs.unit}`);
	}
	if (fact.delivery === "ran" && isCommand) facts.push(...testCounts(toolResultText(payload.result) ?? ""));
	if (facts.length === 0) return null;
	const id = typeof payload.toolCallId === "string" ? ` call=${payload.toolCallId}` : "";
	return `${subjectOf(toolName, call?.args)}: ${facts.join(", ")}${id}`;
}

function priorResults(summary: string): string[] {
	const out: string[] = [];
	for (const [, body] of summary.matchAll(BLOCK)) {
		const lines = (body ?? "").split("\n");
		const start = lines.indexOf(RESULTS_HEADING);
		if (start >= 0) out.push(...lines.slice(start + 1).filter((line) => line.trim().length > 0));
	}
	return out;
}

function displayChangedPath(filePath: string, cwd: string | undefined): string {
	if (cwd === undefined || !isAbsolute(filePath)) return filePath;
	const rel = relative(cwd, filePath);
	return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel) ? rel : filePath;
}

/** Single pass over entries collecting Fact-confirmed modified paths and numeric results in ledger order. */
function collectResultsAndModified(
	fileOps: FileOperations,
	entries: ReadonlyArray<SessionEntry>,
	cwd: string | undefined,
): { results: string[]; modified: Set<string> } {
	const expanded = expandChainMessages(entries);
	const calls = collectCalls(expanded);
	const results: string[] = [];
	const modified = new Set<string>();
	const factChecked = new Set<string>();
	for (const entry of expanded) {
		if (entry.kind === "compactionSummary") {
			results.push(...priorResults(entry.summary));
			recordPriorFileOperations(entry.summary, (op, path) => {
				if (op !== "read") modified.add(path.trim());
			});
			continue;
		}
		if (entry.kind !== "message" || entry.role !== "tool_result" || !isRecord(entry.payload)) continue;
		const id = typeof entry.payload.toolCallId === "string" ? entry.payload.toolCallId : undefined;
		const call = id === undefined ? undefined : calls.get(id);
		const line = numericResult(entry.payload, call);
		if (line !== null) results.push(line);
		const fact = isCallFact(entry.payload.fact) ? entry.payload.fact : undefined;
		if (fact === undefined) continue;
		if (typeof call?.args?.path === "string") factChecked.add(call.args.path.trim());
		if (fact.delivery === "ran" && fact.changes.kind !== "none") {
			for (const target of fact.changes.paths ?? []) modified.add(displayChangedPath(target, cwd));
		}
	}
	for (const path of fileOps.modified) if (!factChecked.has(path)) modified.add(path);
	return { results: [...new Set(results.reverse())].reverse().slice(-RESULTS_MAX), modified };
}

/** The whole body of a short hidden result, quoted, or "" when it has no Fact, did not run, is longer or empty. */
function literalOf(entry: SessionEntry): string {
	if (entry.kind !== "message" || !isRecord(entry.payload)) return "";
	const fact = isCallFact(entry.payload.fact) ? entry.payload.fact : undefined;
	if (fact === undefined || fact.delivery !== "ran") return "";
	const flat = (toolResultText(entry.payload.result) ?? "").replace(/\s+/gu, " ").trim();
	return flat.length > 0 && flat.length <= LITERAL_MAX_CHARS ? ` value=${JSON.stringify(flat)}` : "";
}

/**
 * The `<exact-facts>` block for a checkpoint over `entries`: every file `fileOps` and Fact changes name,
 * modified first, measured against `cwd` when known, recall refs, and newest Fact results.
 */
export function formatExactFacts(
	fileOps: FileOperations,
	entries: ReadonlyArray<SessionEntry>,
	cwd: string | undefined,
	hidden: ReturnType<typeof recallableRefs>,
): string {
	const reads = new Map(
		hidden.flatMap((row) => (row.toolName === "read" && row.path ? [[row.path.trim(), row.ref]] : [])),
	);
	const { results, modified: modifiedSet } = collectResultsAndModified(fileOps, entries, cwd);
	const modified = [...modifiedSet].sort();
	const readOnly = [...fileOps.read].filter((filePath) => !modifiedSet.has(filePath)).sort();
	const files = [
		...modified.map((filePath) => ["modified", filePath] as const),
		...readOnly.map((filePath) => ["read", filePath] as const),
	].map(([operation, filePath], index) => {
		const ref = reads.has(filePath) ? ` ref=${reads.get(filePath)}` : "";
		return `${operation} ${filePath}${index < MEASURED_FILES_MAX ? measureFile(filePath, cwd) : ""}${ref}`;
	});
	const refs = hidden
		.filter((row) => row.toolName !== "read" && row.toolName !== "assistant")
		.slice(-RESULTS_MAX)
		.map((row) => `${oneLine(`${row.ref} ${row.toolName} ${row.path ?? ""}`, 240)}${literalOf(row.entry)}`);
	if (files.length === 0 && refs.length === 0 && results.length === 0) return "";
	// No re-read advice here: a live 20k-window run took it as an order and re-read whole
	// files until each read forced another compaction. The edit guard asks at the edit.
	const replies = hidden.some((row) => row.toolName === "assistant") ? ", including earlier assistant replies," : "";
	const lines = [
		`Measured by PanCode at this checkpoint, not by the summarizer; where the summary disagrees, these values hold.${hidden.length > 0 ? ` Values the summary did not keep${replies} are recallable by passing a ref below to context(scope="recall"); without ref it lists every one.` : ""}`,
		...files,
		...(refs.length > 0 ? [REFS_HEADING, ...refs] : []),
		...(results.length > 0 ? [RESULTS_HEADING, ...results] : []),
	];
	return `\n\n<exact-facts source="pancode">\n${lines.join("\n")}\n</exact-facts>`;
}
