// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Branch-anchored model findings for a settled turn: open questions to the
 * operator and silent decisions made without them. Stored in their own session
 * row referring to the immutable `TurnEnd.id`, never sealed into receipts or
 * `PanCode-Decision:` trailers before the operator confirms them.
 */

import { GLYPH } from "../../core/glyphs.js";
import type { OpenPointItem, OpenPointStatus, OpenPointsEntry, SessionEntry } from "./entries.js";

export interface OpenPointsCounts {
	readonly questions: number;
	readonly decisions: number;
}

/** Latest `openPoints` snapshot per `turnEndId`, newest first. */
export function foldOpenPoints(entries: ReadonlyArray<SessionEntry>): OpenPointsEntry[] {
	const latest = new Map<string, { entry: OpenPointsEntry; index: number }>();
	for (let index = 0; index < entries.length; index += 1) {
		const entry = entries[index];
		if (entry?.kind !== "openPoints") continue;
		latest.set(entry.turnEndId, { entry, index });
	}
	return [...latest.values()].sort((left, right) => right.index - left.index).map(({ entry }) => entry);
}

/** Latest `openPoints` row referring to `turnEndId`, or null when none exists on the branch. */
export function openPointsForTurnEnd(entries: ReadonlyArray<SessionEntry>, turnEndId: string): OpenPointsEntry | null {
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];
		if (entry?.kind === "openPoints" && entry.turnEndId === turnEndId) return entry;
	}
	return null;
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
	for (const row of foldOpenPoints(entries)) {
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

/** Produce an updated items list with one item resolved by the operator. */
export function resolveOpenPointItem(
	entry: OpenPointsEntry,
	itemId: string,
	update: {
		status: Exclude<OpenPointStatus, "open">;
		resolution: string;
		decisionRef?: string;
		resolvedAt: string;
	},
): OpenPointItem[] {
	return entry.items.map((item) =>
		item.id !== itemId
			? { ...item, ...(item.options ? { options: [...item.options] } : {}) }
			: {
					...item,
					...(item.options ? { options: [...item.options] } : {}),
					status: update.status,
					resolution: update.resolution,
					resolvedAt: update.resolvedAt,
					...(update.decisionRef !== undefined ? { decisionRef: update.decisionRef } : {}),
				},
	);
}
