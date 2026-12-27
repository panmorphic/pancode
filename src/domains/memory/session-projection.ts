// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The memory view of the live session: the active branch before memory was
 * turned off, the lesson it would yield, and the observation source it
 * offers. Cached against the session's frozen entry snapshot so a hot path
 * that asks repeatedly does not refold the ledger.
 */
import type { SessionContract } from "../session/contract.js";
import type { SessionEntry } from "../session/entries.js";
import { observationSourceUnits } from "../session/memory-source.js";
import { filterEntriesToActivePath } from "../session/tree/active-path.js";
import { completedLessonSource } from "./history-review.js";
import { entriesBeforeMemoryOff } from "./recording-marker.js";

interface MemorySessionProjection {
	sessionId: string;
	pinned: string | null;
	entries: readonly SessionEntry[];
	lesson: ReturnType<typeof completedLessonSource>;
	/** The active path's units since the last checkpoint, built when an explicit recall asks for them. */
	units: ReturnType<typeof observationSourceUnits>;
}

export function createMemorySessionProjection(
	getSession: () => SessionContract | undefined,
): () => MemorySessionProjection | null {
	let memoryProjection: MemorySessionProjection | null = null;
	return () => {
		const session = getSession();
		const meta = session?.current();
		if (!meta || !session) return null;
		const entries = session.readEntries();
		const pinned = meta.pinnedLeafTurnId ?? null;
		// Session's frozen snapshot changes on append, replacement or external writes. A /tree pin is separate authority.
		if (
			memoryProjection?.entries !== entries ||
			memoryProjection.sessionId !== meta.id ||
			memoryProjection.pinned !== pinned
		) {
			const active = entriesBeforeMemoryOff(filterEntriesToActivePath(entries, session.leafId(meta.id) ?? undefined));
			let units: MemorySessionProjection["units"] | undefined;
			let lesson: MemorySessionProjection["lesson"] | undefined;
			memoryProjection = {
				sessionId: meta.id,
				pinned,
				entries,
				get lesson() {
					if (lesson === undefined) lesson = completedLessonSource(active, meta.cwd);
					return lesson;
				},
				get units() {
					units ??= observationSourceUnits(
						active.slice(active.map((entry) => entry.kind).lastIndexOf("compactionSummary") + 1),
					);
					return units;
				},
			};
		}
		return memoryProjection;
	};
}
