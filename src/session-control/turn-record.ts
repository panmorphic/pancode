// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deriveTurnEndLabel, type TurnEnd } from "../core/turn-end.js";
import { isRecord } from "../core/type-guards.js";
import type { SessionEntry } from "../domains/session/entries.js";
import { openPointsForTurnEnd, visibleQuestions } from "../domains/session/open-points.js";

/** A live turn and its parent are at the tail, even on a long resumed branch. */
export function turnEntryIndex(branch: readonly SessionEntry[], turnId: string | null): number {
	if (turnId === null) return -1;
	for (let index = branch.length - 1; index >= 0; index--) {
		if (branch[index]?.turnId === turnId) return index;
	}
	return -1;
}

function isTurnEnd(value: unknown): value is TurnEnd {
	return (
		isRecord(value) &&
		typeof value.id === "string" &&
		isRecord(value.terminal) &&
		typeof value.terminal.kind === "string" &&
		isRecord(value.reply) &&
		isRecord(value.claim) &&
		isRecord(value.effects) &&
		typeof value.effects.kind === "string" &&
		isRecord(value.assessment) &&
		Array.isArray(value.assessment.facts) &&
		isRecord(value.outstanding) &&
		Array.isArray(value.outstanding.questions) &&
		Array.isArray(value.outstanding.approvals) &&
		Array.isArray(value.outstanding.handles)
	);
}

export function recordedTurn(entry: SessionEntry | undefined) {
	if (entry?.kind !== "custom" || entry.customType !== "turnOutcome" || !isRecord(entry.data)) return null;
	const { turnId, turnEnd } = entry.data;
	if (typeof turnId !== "string" || !isTurnEnd(turnEnd)) return null;
	return { turnId, end: turnEnd, parentTurnId: entry.parentTurnId };
}

/** A cancelled submit waiting for worker receipts can append its sidecar after its successor's. */
export function latestTurnRecord(branch: readonly SessionEntry[]) {
	const ends = new Map<string | null, NonNullable<ReturnType<typeof recordedTurn>>>();
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry?.kind === "message") {
			const record = ends.get(entry.turnId);
			if (record) return record;
		}
		const record = recordedTurn(entry);
		if (record && !ends.has(record.parentTurnId)) ends.set(record.parentTurnId, record);
	}
	return ends.get(null) ?? null;
}

/** Findings change the questions a person sees, never the host's settled record. */
export function visibleTurnRecord(branch: readonly SessionEntry[]) {
	const record = latestTurnRecord(branch);
	if (!record) return null;
	const { end } = record;
	const points = openPointsForTurnEnd(branch, end.id);
	const questions = visibleQuestions(end, points);
	const label = deriveTurnEndLabel({ ...end, outstanding: { ...end.outstanding, questions } });
	return { ...record, questions, points, label };
}
