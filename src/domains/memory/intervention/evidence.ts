// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { statSync } from "node:fs";
import { resolve } from "node:path";
import type { CallFact } from "../../../core/call-fact.js";
import { isRecord } from "../../../core/type-guards.js";
import { redactForMemoryRoute } from "../../../lib/secrets/memory-route.js";
import { headForRedaction } from "../../../lib/secrets/redact.js";
import type { MiddlewareHookInput } from "../../middleware/types.js";
import {
	atWorkspaceRoot,
	type CommandSegment,
	callFactPassed,
	commandSegment,
	commandSegments,
	verifyReceiptCommand,
} from "../command-evidence.js";
import { commandSubject, readInsideRoot, repositoryRelativePath } from "../lesson-evidence.js";
import { exercisesWork, fixPairOf, type MemoryNoteArgs, type MemoryNoteEvidence } from "../notes.js";
import { collapseWhitespace } from "../util.js";
import { noteCommandEvidence } from "./deliveries.js";
import { settleShownLessons } from "./lessons.js";
import { type InterventionScope, interventionSettings, setBounded, workspaceRoot } from "./scope.js";

const VERIFIED_COMMAND_LIMIT = 256;
/** Line ranges kept per read path, and paths kept, for binding a `memory_note` quote to what a read showed. */
const SHOWN_READS_PER_PATH = 8;
const SHOWN_READ_PATHS = 256;

export function noteEvidence(
	scope: InterventionScope,
	args: MemoryNoteArgs,
): MemoryNoteEvidence | { refused: string } | null {
	if (args.command !== undefined && args.path !== undefined)
		return { refused: "give command or path, not both: one note binds one piece of evidence" };
	const root = workspaceRoot(scope);
	if (args.command !== undefined) {
		const claim = commandSegment(args.command, root);
		const ran = claim === null ? undefined : scope.succeededSegments.get(claim.key);
		if (ran === undefined) {
			const check = claim === null ? undefined : scope.unpassedVerifyChecks.get(claim.key);
			return {
				refused:
					check === undefined
						? `\`${args.command}\` has not succeeded from the workspace root in this session; run it first, or leave command out`
						: `\`${args.command}\` ran through verify${check ? ` check \`${check}\`` : ""} in this session and did not pass, so it is no evidence; fix it and run it again, or leave command out`,
			};
		}
		if (!exercisesWork(ran))
			return {
				refused: `\`${args.command}\` is a help, version or always-succeeding command, so it is no evidence; leave command out`,
			};
		return { kind: "command", segment: ran };
	}
	if (args.path !== undefined) return shownQuote(scope, args.note, args.path, root);
	return null;
}

/**
 * A turn's typed `finish` declaration, never its reply text (MD14). The bank's status becomes the declared state and
 * its `remaining` items, the progress a compaction hands back. Under `lessons: side` a declared `done` in an operator
 * turn whose check passed is an evidence arm for the lesson step; a `done` without one arms nothing.
 */
export function observeDeclaration(scope: InterventionScope, input: MiddlewareHookInput): void {
	const state = input.metadata?.completionState;
	if (state !== "done" && state !== "partly_done" && state !== "not_done") return;
	const remaining = input.metadata?.completionRemaining;
	const items = typeof remaining === "string" ? remaining.split("\n").filter((item) => item.length > 0) : [];
	// The model's own words reach the bank, its file and a restored context only through the memory route's redaction.
	const open = items.length > 0 ? redactForMemoryRoute(headForRedaction(items.join("; "), 4_096)) : "";
	scope.deps.bank.updateStatus(`declared ${state}${open.length > 0 ? `; remaining: ${open}` : ""}`);
	if (
		state !== "done" ||
		scope.checkStepThisTurn <= scope.lastTreeChangeStep ||
		interventionSettings(scope).surfaces.lessons !== "side"
	)
		return;
	scope.checkStepThisTurn = 0;
	scope.armsInScope += 1;
}

/**
 * A call whose Fact says it ran, passed, and settled a check is this turn's latest check; any other call that ran and
 * changed the tree is the latest change. A missing Fact, or a call that did not run, is unknown and records nothing.
 * A chain's steps count in plan order, so an edit then a check in one chain leaves the check standing.
 */
export function noteCheckOrChange(scope: InterventionScope, fact: CallFact | undefined): void {
	if (fact === undefined) return;
	if (fact.steps !== undefined && fact.steps.length > 0) {
		for (const step of fact.steps) noteCheckOrChange(scope, step);
		return;
	}
	if (fact.delivery !== "ran") return;
	if (fact.outcome === "passed" && fact.check?.settled === true) {
		scope.evidenceSequence += 1;
		scope.checkStepThisTurn = scope.evidenceSequence;
		return;
	}
	if (fact.changes.kind !== "none") {
		scope.evidenceSequence += 1;
		scope.lastTreeChangeStep = scope.evidenceSequence;
	}
}

/** A lone shell invocation failed from the workspace root: it waits for a success that fixes it. */
export function noteFailedForFix(scope: InterventionScope, command: string, cwd: unknown): void {
	if (interventionSettings(scope).surfaces.lessons === "off") return;
	const root = workspaceRoot(scope);
	const at = typeof cwd === "string" ? cwd : undefined;
	// A failed chain does not say which segment failed, so only a lone invocation is a failed pattern.
	const segments = atWorkspaceRoot(root, at) ? commandSegments(command, root, at) : [];
	const [segment] = segments;
	if (segments.length !== 1 || segment === undefined || !exercisesWork(segment)) return;
	const subject = commandSubject(segment.argv, root);
	if (subject === null) return;
	touchBounded(scope.failedForFix, subject.key, { segment, step: scope.toolStep }, VERIFIED_COMMAND_LIMIT);
}

/**
 * A succeeded segment closes its subject's waiting failure: by succeeding itself, or as the fix of a pair. A help,
 * version or trivial call closes nothing. A workspace change since the failure voids it, as it voids a repeated
 * failure's annotation: the edit, not the options, may be what fixed it.
 */
function pairFix(scope: InterventionScope, segment: CommandSegment): void {
	if (!exercisesWork(segment)) return;
	const subject = commandSubject(segment.argv, workspaceRoot(scope));
	const waiting = subject === null ? undefined : scope.failedForFix.get(subject.key);
	if (subject === null || waiting === undefined) return;
	if (waiting.step <= scope.lastWorkspaceChangeStep) {
		scope.failedForFix.delete(subject.key);
		return;
	}
	const failed = waiting.segment;
	if (failed.key !== segment.key && !fixPairOf(failed, segment)) return;
	scope.failedForFix.delete(subject.key);
	if (failed.key === segment.key || interventionSettings(scope).surfaces.lessons === "off") return;
	scope.armsInScope += 1;
	try {
		scope.deps.onFixPair?.({ failed, fixed: segment });
	} catch {
		// Filing is the owner's; a failure there never reaches the turn.
	}
}

/** Keep the lines a read showed, from the read tool's own range and file identity; a partial line shows no line. */
export function recordShownRead(
	scope: InterventionScope,
	path: string,
	details: Readonly<Record<string, unknown>> | undefined,
): void {
	const range = details?.readRange as { startLine?: unknown; endLine?: unknown; partialLine?: unknown } | undefined;
	const file = details?.file as { bytes?: unknown; mtimeMs?: unknown } | undefined;
	const { startLine: start, endLine: end } = range ?? {};
	if (typeof start !== "number" || typeof end !== "number" || end < start || range?.partialLine === true) return;
	const bytes = file?.bytes;
	if (typeof bytes !== "number") return;
	const mtimeMs = file?.mtimeMs;
	if (typeof mtimeMs !== "number") return;
	const ranges = scope.shownReads.get(path) ?? [];
	ranges.push({ start, end, bytes, mtimeMs });
	if (ranges.length > SHOWN_READS_PER_PATH) ranges.splice(0, ranges.length - SHOWN_READS_PER_PATH);
	touchBounded(scope.shownReads, path, ranges, SHOWN_READ_PATHS);
}

/**
 * The quote a `memory_note` path binds: the note's longest backticked span, after every backticked span other than
 * the path itself was found in lines a read of that file showed in this session, with the file unchanged since. A
 * span the session never saw refuses the note; nothing is ever substituted for it. Only the quote is hashed.
 */
function shownQuote(
	scope: InterventionScope,
	note: string,
	pathArg: string,
	root: string,
): MemoryNoteEvidence | { refused: string } {
	const path = repositoryRelativePath(pathArg, [root]);
	const shown = path === null ? [] : (scope.shownReads.get(path) ?? []);
	if (path === null || shown.length === 0)
		return { refused: `${pathArg} was not read in this session; read it first, or leave path out` };
	let size: { bytes: number; mtimeMs: number } | null = null;
	try {
		const info = statSync(resolve(root, path));
		size = { bytes: info.size, mtimeMs: info.mtimeMs };
	} catch {
		size = null;
	}
	const content = size === null ? null : readInsideRoot(root, path);
	const current = shown.filter((read) => read.bytes === size?.bytes && read.mtimeMs === size.mtimeMs);
	if (content === null || current.length === 0)
		return { refused: `${path} changed since this session read it; read it again first` };
	const lines = content.split("\n");
	const seen = current.map((read) => collapseWhitespace(lines.slice(read.start - 1, read.end).join("\n")));
	const spans = [...note.matchAll(/`([^`\n]+)`/gu)]
		.map((match) => collapseWhitespace(match[1] ?? ""))
		.filter((span) => span.length > 0 && span !== path && span !== collapseWhitespace(pathArg));
	if (spans.length === 0)
		return { refused: `quote in backticks the text from ${path} the note relies on, as the read showed it` };
	const unseen = spans.find((span) => !seen.some((text) => text.includes(span)));
	if (unseen !== undefined)
		return {
			refused: `\`${unseen}\` is not in the lines of ${path} this session read; quote only what the read showed`,
		};
	const quote = [...spans].sort((a, b) => b.length - a.length)[0] ?? "";
	return { kind: "source", path, quote };
}

/**
 * The complete command, and the evidence identity of each segment it vouches
 * for: one simple command, or each of a pure `&&` chain run from the
 * workspace root, since exit 0 proves every segment finished with exit 0.
 * Nothing else is derived; `echo 'a && npm test'` and `true # && npm test`
 * both succeed without running `npm test`, and a call whose own cwd is not
 * the root vouches for nothing.
 */
export function rememberSucceededCommand(scope: InterventionScope, command: string, cwd: unknown): void {
	const root = workspaceRoot(scope);
	const at = typeof cwd === "string" ? cwd : undefined;
	if (!atWorkspaceRoot(root, at)) return;
	const segments = commandSegments(command, root, at);
	for (const form of new Set([command, ...segments.map((segment) => segment.text)])) {
		scope.succeededCommands.add(form);
		if (scope.succeededCommands.size > VERIFIED_COMMAND_LIMIT) {
			scope.succeededCommands.delete(scope.succeededCommands.values().next().value ?? form);
		}
	}
	for (const segment of segments) {
		touchBounded(scope.succeededSegments, segment.key, segment, VERIFIED_COMMAND_LIMIT);
		noteCommandEvidence(scope, segment);
		settleShownLessons(scope, segment);
		pairFix(scope, segment);
	}
}

function touchBounded<K, V>(map: Map<K, V>, key: K, value: V, capacity: number): void {
	map.delete(key);
	map.set(key, value);
	if (map.size > capacity) map.delete(map.keys().next().value ?? key);
}

/**
 * A verify run is a receipt for the argv it executed from the root (CLI-P52): a pass vouches for that command as a
 * successful shell receipt of it would. A run that ran and did not pass vouches for nothing; it is kept only so a later
 * memory_note naming its command can say why it is refused. A call without a Fact or that never ran records nothing.
 */
export function noteVerifyRun(scope: InterventionScope, fact: CallFact | undefined, details: unknown): void {
	if (fact === undefined || fact.delivery !== "ran") return;
	const root = workspaceRoot(scope);
	const command = verifyReceiptCommand(details, root);
	if (command === null) return;
	const keys = commandSegments(command, root).map((segment) => segment.key);
	if (callFactPassed(fact)) {
		for (const key of keys) scope.unpassedVerifyChecks.delete(key);
		rememberSucceededCommand(scope, command, undefined);
		return;
	}
	const check = fact.check?.name ?? (isRecord(details) && typeof details.check === "string" ? details.check : "");
	for (const key of keys) setBounded(scope.unpassedVerifyChecks, key, check, VERIFIED_COMMAND_LIMIT);
}
