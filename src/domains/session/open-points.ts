// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Branch-anchored model findings for a settled turn: open questions to the
 * operator and silent decisions made without them. Stored in their own session
 * row referring to the immutable `TurnEnd.id`, never sealed into receipts or
 * `PanCode-Decision:` trailers before the operator confirms them.
 */

import { GLYPH } from "../../core/glyphs.js";
import type { TurnEnd } from "../../core/turn-end.js";
import type { OpenPointItem, OpenPointsEntry, SessionEntry } from "./entries.js";

export interface OpenPointsCounts {
	readonly questions: number;
	readonly decisions: number;
}

// A frozen active path identifies one branch at one revision, including resolutions written after the reply.
const indexes = new WeakMap<readonly SessionEntry[], ReadonlyMap<string, OpenPointsEntry>>();

function openPointsIndex(entries: readonly SessionEntry[]): ReadonlyMap<string, OpenPointsEntry> {
	const cached = indexes.get(entries);
	if (cached) return cached;
	const latest = new Map<string, OpenPointsEntry>();
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];
		if (entry?.kind === "openPoints" && !latest.has(entry.turnEndId)) latest.set(entry.turnEndId, entry);
	}
	if (Object.isFrozen(entries)) indexes.set(entries, latest);
	return latest;
}

/** Latest `openPoints` snapshot per `turnEndId`, newest first. */
export function foldOpenPoints(entries: ReadonlyArray<SessionEntry>): OpenPointsEntry[] {
	return [...openPointsIndex(entries).values()];
}

/** Latest `openPoints` row referring to `turnEndId`, or null when none exists on the branch. */
export function openPointsForTurnEnd(entries: ReadonlyArray<SessionEntry>, turnEndId: string): OpenPointsEntry | null {
	return openPointsIndex(entries).get(turnEndId) ?? null;
}

/** Count unresolved (`status === "open"`) questions and decisions in an item list. */
export function countOpenItems(items: ReadonlyArray<OpenPointItem>): OpenPointsCounts {
	let questions = 0;
	let decisions = 0;
	for (const item of items) {
		if (item.status !== "open") continue;
		if (item.kind === "question") questions += 1;
		else decisions += 1;
	}
	return { questions, decisions };
}

/** Count all unresolved (`status === "open"`) questions and decisions across folded rows. */
export function openPointsCounts(entries: ReadonlyArray<SessionEntry>): OpenPointsCounts {
	let questions = 0;
	let decisions = 0;
	for (const row of openPointsIndex(entries).values()) {
		const counts = countOpenItems(row.items);
		questions += counts.questions;
		decisions += counts.decisions;
	}
	return { questions, decisions };
}

/** Human summary of open counts, e.g. `"2 questions, 3 decisions made for you"`. Null when none wait. */
export function formatOpenPointsCounts(counts: OpenPointsCounts): string | null {
	const parts: string[] = [];
	if (counts.questions > 0) parts.push(`${counts.questions} ${counts.questions === 1 ? "question" : "questions"}`);
	if (counts.decisions > 0)
		parts.push(`${counts.decisions} ${counts.decisions === 1 ? "decision" : "decisions"} made for you`);
	return parts.length > 0 ? parts.join(", ") : null;
}

/** Single-line summary shown below a reply beside `doubt`, with its open-dialog key hint. */
export function formatOpenPointsLine(items: ReadonlyArray<OpenPointItem>, keyLabel?: string): string | null {
	const text = formatOpenPointsCounts(countOpenItems(items));
	if (text === null) return null;
	return keyLabel ? `${text} ${GLYPH.sep} ${keyLabel} review` : text;
}

/** Even an empty findings row replaces the last-line guess, but only for presentation. */
export function visibleQuestions(end: TurnEnd, points: OpenPointsEntry | null): readonly string[] {
	return (
		points?.items.filter((item) => item.kind === "question" && item.status === "open").map((item) => item.summary) ??
		end.outstanding.questions
	);
}
