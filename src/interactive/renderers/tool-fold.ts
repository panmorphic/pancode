// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { ToolNames } from "../../core/tool-names.js";
import { isRecord } from "../../core/type-guards.js";
import { argText } from "../../core/views/tool-words.js";
import { truncateToWidth, visibleWidth } from "../../engine/tui.js";
import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import { CLASS_NOUNS, type ToolClass } from "../../tools/presentation.js";
/** Compact transcript grouping: which settled calls fold together, the folded group row, and the body test. */
import { cardHead, cardRows } from "../card.js";
import { GLYPH, joinFacts, releaseSpaces, verbText } from "../theme/index.js";
import { previewRows } from "./preview.js";
import { fitMetricRow } from "./row-rail.js";
import {
	ARG_PREVIEW_LIMIT,
	BODY_INDENT_VISIBLE_WIDTH,
	detailsOf,
	green,
	presentedCall,
	RAIL_ERROR,
	RAIL_NORMAL,
	red,
	SEP,
	type ToolExecutionFinished,
	type ToolExecutionStart,
	theme,
	toolMeta,
	truncate,
} from "./tool-call-model.js";
import { boardCountFact, isTruncatedResult, offloadPathOf, skillLoadFacts } from "./tool-facts.js";
import { changeStat, resultDiffDoc } from "./tool-result-text.js";
import { resolveRow, rowObject, settledLeadMark, sublineParts, verbMetricRow } from "./tool-subline.js";

/**
 * Whether rendered action rows include a nested body (arguments, output, a
 * diff, approval facts, or a preview hint) rather than only the action row and
 * its wrapped continuation. The transcript stacks body-less actions and puts a
 * gap around the rest.
 */
export function hasToolBody(lines: readonly string[]): boolean {
	return lines.some((line) => line.startsWith(RAIL_NORMAL()) || line.startsWith(RAIL_ERROR()));
}

/** Whether a call changed files or ran a command: what `/views` lists under Diffs & checks, ahead of the rest of the transcript. */
export function isChangeOrCheckCall(wire: ToolExecutionStart | ToolExecutionFinished): boolean {
	const toolClass = resolveRow(wire).spec.class;
	return toolClass === "mutate" || toolClass === "execute";
}

/**
 * Which fold a settled call can join: explorations, knowledge lookups or changes in Compact, and a run of task-board
 * calls of one action (`tasks:drop`) in Compact and Standard.
 */
export type ToolFoldFamily = "explore" | "knowledge" | "mutate" | `tasks:${string}`;

export function isTaskFold(family: ToolFoldFamily): family is `tasks:${string}` {
	return family.startsWith("tasks:");
}

function singleTaskOp(args: Record<string, unknown>): Record<string, unknown> | null {
	return Array.isArray(args.ops) && args.ops.length === 1 && isRecord(args.ops[0]) ? args.ops[0] : null;
}

/**
 * The fold a settled call joins in Compact, by class. Observations and
 * searches fold together, knowledge lookups fold, changes fold; commands,
 * fetches, delegations and questions never do. A failure, a skill load, and a
 * call whose result was cut, offloaded or evicted keep their own rows: each
 * has a fact the folded row cannot carry.
 */
export function toolFoldFamily(wire: ToolExecutionFinished): ToolFoldFamily | null {
	const call = presentedCall(wire);
	if (call.isError || call.outcome !== undefined || call.evictedReason !== undefined || call.autoApproved !== undefined)
		return null;
	if (isTruncatedResult(call) || offloadPathOf(call) !== null || skillLoadFacts(call) !== null) return null;
	const row = resolveRow(call);
	if (row.spec.verbs[2] === "mutate") return null;
	// Board housekeeping on one task: seven `dropped task tN` rows with their notes took 21 rows between two answers.
	if (row.toolName === ToolNames.Tasks) {
		const first = singleTaskOp(row.args);
		const op = first === null ? null : argText(first, "op");
		return op !== null && first !== null && argText(first, "id") !== null ? `tasks:${op}` : null;
	}
	const toolClass = row.spec.class;
	if (toolClass === "observe" || toolClass === "search") return "explore";
	if (toolClass === "knowledge") return "knowledge";
	if (toolClass === "mutate") return "mutate";
	return null;
}

function countNouns(calls: readonly ToolExecutionFinished[]): string {
	const counts = new Map<string, { singular: string; plural: string; count: number }>();
	for (const wire of calls) {
		const row = resolveRow(presentedCall(wire));
		const [singular, plural] = row.spec.nouns ?? CLASS_NOUNS[row.spec.class];
		const entry = counts.get(singular) ?? { singular, plural, count: 0 };
		entry.count += 1;
		counts.set(singular, entry);
	}
	return [...counts.values()]
		.map((entry) => `${entry.count} ${entry.count === 1 ? entry.singular : entry.plural}`)
		.join(", ");
}

/**
 * A run of task-board calls of one action as one row: `✓ dropped 7 tasks · t2, t3 · 1/8 done`. Each call restates
 * the board, so the count is the last call's. The notes stay in Detailed and `/views`.
 */
function renderTaskRun(calls: readonly ToolExecutionFinished[], width: number): string[] {
	const rows = calls.map((wire) => resolveRow(presentedCall(wire)));
	const first = rows[0];
	const last = calls.at(-1);
	if (first === undefined || last === undefined) return [];
	const verb = first.spec.verbs[1];
	const ids = rows
		.flatMap((row) => {
			const item = singleTaskOp(row.args);
			return item === null ? [] : (argText(item, "id") ?? []);
		})
		.join(", ");
	const facts = [
		`${calls.length} tasks`,
		sanitizeCallTargetText(ids),
		boardCountFact(detailsOf(presentedCall(last).result)),
	].filter((fact): fact is string => fact !== null);
	const summary = theme.fg("toolSummary", joinFacts(facts, toolMeta));
	const head = `${settledLeadMark(first.spec.class, "ok")}${verbText(theme, first.spec.class, verb)} ${summary}`;
	return cardHead(head, "", width);
}

/**
 * `words` cut to leave ` status` at the right end of `width`, or cut alone when even one column of words and the
 * status do not fit. The row never exceeds `width`.
 */
function packWithStatus(words: string, status: string, width: number): string {
	const statusWidth = visibleWidth(status);
	if (width > statusWidth + 1) return `${truncateToWidth(words, width - 1 - statusWidth, GLYPH.ellipsis)} ${status}`;
	return truncateToWidth(words, width, GLYPH.ellipsis);
}

/**
 * A child row behind the body rail. `content` was laid out for `width` less the rail; a pane no wider than the rail
 * gets the railed row cut to `width`, so the row never exceeds it.
 */
function railedChild(content: string, width: number): string {
	if (width > BODY_INDENT_VISIBLE_WIDTH) return `${RAIL_NORMAL()}${content}`;
	return width < 1 ? "" : truncateToWidth(`${RAIL_NORMAL()}${content}`, width, GLYPH.ellipsis);
}

/**
 * `words` with `rail` flush to the right edge of `width`, or the words cut ahead of the rail when it leaves too little
 * room. The row is painted as a wrapped card row is, its held spaces released.
 */
function railRow(words: string, rail: string, width: number): string {
	const left = releaseSpaces(words);
	const right = releaseSpaces(rail);
	const row = fitMetricRow(left, right, width) ?? packWithStatus(left, right, width);
	return theme.base("toolSummary", row);
}

/** Folded reads share the single call's gutter and target budget, without requester or clock. */
function burstChildRow(wire: ToolExecutionFinished, width: number): string {
	const parts = sublineParts(presentedCall(wire), "ok", {}, width, undefined, true);
	return (
		verbMetricRow(parts, width) ??
		theme.base("toolSummary", truncateToWidth(releaseSpaces(parts.head ?? parts.lead), width, GLYPH.ellipsis))
	);
}

/**
 * A run of clean reads and searches. A budget of 0 (Compact) is one row that counts them: `✓ explored 3 files`.
 * A positive budget (Standard) heads the run with `✓ inspected 3 files` and lists each call beneath it with its own
 * facts on the rail; a run longer than the budget lists one call fewer and ends on how many more `/views` holds.
 */
function renderExploreBurst(calls: readonly ToolExecutionFinished[], width: number, burstRows: number): string[] {
	const lead = releaseSpaces(
		`${settledLeadMark("observe", "ok")}${theme.verb("read", burstRows === 0 ? "explored" : "inspected")} ${theme.fg("toolSummary", countNouns(calls))}`,
	);
	const head = [theme.base("toolSummary", truncateToWidth(lead, width, GLYPH.ellipsis))];
	if (burstRows === 0) return head;
	const childWidth = Math.max(1, width - BODY_INDENT_VISIBLE_WIDTH);
	const shown = calls.length > burstRows ? calls.slice(0, Math.max(0, burstRows - 1)) : calls;
	const rows = [...head, ...shown.map((wire) => railedChild(burstChildRow(wire, childWidth), width))];
	const hidden = calls.length - shown.length;
	if (hidden > 0) {
		rows.push(
			railedChild(
				railRow(toolMeta(`${GLYPH.ellipsis} ${hidden} more calls`), theme.fg("guidance", "/views"), childWidth),
				width,
			),
		);
	}
	return rows;
}

/**
 * A run of settled calls of one fold family, in Compact: one row that counts
 * them, and their targets nested beneath it. Changes keep each file's change
 * facts, since those are what a change is. Durations and byte counts stay in
 * `/views`. A run of reads and searches stacks by `burstRows` instead (see
 * `renderExploreBurst`).
 */
export function renderFoldedGroup(
	family: ToolFoldFamily,
	calls: readonly ToolExecutionFinished[],
	width: number,
	maxRows: number,
	burstRows: number | null,
): string[] {
	if (isTaskFold(family)) return renderTaskRun(calls, width);
	if (family === "explore" && burstRows !== null) return renderExploreBurst(calls, width, burstRows);
	const targets: string[] = [];
	let added = 0;
	let removed = 0;
	let complete = true;
	for (const wire of calls) {
		const call = presentedCall(wire);
		const row = resolveRow(call);
		const scope = row.spec.scope?.(row.args, row.context) ?? null;
		const target = `${rowObject(row, call, width)}${scope === null ? "" : ` in ${truncate(sanitizeCallTargetText(scope), ARG_PREVIEW_LIMIT)}`}`;
		if (family !== "mutate") {
			// A call whose spec names no single object (a multi-path read) adds nothing, rather than a bare separator.
			if (visibleWidth(target) > 0) targets.push(target);
			continue;
		}
		const diffDoc = resultDiffDoc(call.result);
		const stat = changeStat(call.result);
		if (stat === null) complete = false;
		else {
			added += stat.added;
			removed += stat.removed;
		}
		const file = detailsOf(call.result)?.file;
		const created = diffDoc?.summary.newFile === true || (isRecord(file) && "before" in file && file.before === null);
		targets.push(
			`${target}${stat === null ? "" : ` ${green(`+${stat.added}`)} ${red(`-${stat.removed}`)}`}${created ? toolMeta(" new") : ""}`,
		);
	}
	const toolClass: ToolClass = family === "explore" ? "observe" : family;
	const verb = family === "explore" ? "explored" : family === "knowledge" ? "consulted" : "edited";
	const totals = family === "mutate" && complete ? `${toolMeta(SEP)}${green(`+${added}`)} ${red(`-${removed}`)}` : "";
	const head = `${settledLeadMark(toolClass, "ok")}${verbText(theme, toolClass, verb)} ${theme.fg("toolSummary", countNouns(calls))}${totals}`;
	const body = cardRows(joinFacts(targets, toolMeta), width, false);
	return [
		...cardHead(head, "", width),
		...previewRows(body, maxRows, width, false, RAIL_NORMAL(), BODY_INDENT_VISIBLE_WIDTH),
	];
}
