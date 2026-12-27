// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { withStateFileLock } from "../../core/state-file-lock.js";
import { isRecord } from "../../core/type-guards.js";

/** Sessions in a row that were shown a lesson and ended without using it before it returns to the notes. */
export const LESSON_UNUSED_MAX = 5;
const LESSON_USE_MAX_ENTRIES = 1_000;

/**
 * That a lesson was shown and what happened, one entry per record id in `lesson-use.json` beside the store. The
 * `# Memory` section, a reminder and a `memory_recall` hit all show a lesson. A session counts once however often it
 * repeats the text, as a use when the lesson's own command then succeeded or an answer cited its id.
 */
export interface LessonUse {
	shown: number;
	used: number;
	unusedInARow: number;
	lastShownAt: string;
}

/** `unused`: the session ended, after at least one answer, without a use. */
export type LessonUseEvent = "shown" | "used" | "unused";

const lessonUsePath = (dataDir: string): string => join(dataDir, "memory", "lesson-use.json");

function isLessonUse(value: unknown): value is LessonUse {
	return (
		isRecord(value) &&
		[value.shown, value.used, value.unusedInARow].every(Number.isInteger) &&
		typeof value.lastShownAt === "string"
	);
}

export function readLessonUse(dataDir: string): Record<string, LessonUse> {
	try {
		const raw: unknown = JSON.parse(readFileSync(lessonUsePath(dataDir), "utf8"));
		return Object.fromEntries(
			Object.entries(isRecord(raw) ? raw : {}).filter((entry): entry is [string, LessonUse] => isLessonUse(entry[1])),
		);
	} catch {
		// Counts are advisory: a missing or unreadable file starts them over.
		return {};
	}
}

export async function recordLessonUse(
	dataDir: string,
	event: LessonUseEvent,
	ids: ReadonlyArray<string>,
): Promise<void> {
	const path = lessonUsePath(dataDir);
	const at = new Date().toISOString();
	await withStateFileLock(
		path,
		() => {
			const uses = readLessonUse(dataDir);
			for (const id of ids) {
				const use = uses[id] ?? { shown: 0, used: 0, unusedInARow: 0, lastShownAt: at };
				if (event === "shown") uses[id] = { ...use, shown: use.shown + 1, lastShownAt: at };
				else if (event === "used") uses[id] = { ...use, used: use.used + 1, unusedInARow: 0 };
				else uses[id] = { ...use, unusedInARow: use.unusedInARow + 1 };
			}
			const newest = Object.entries(uses)
				.sort(([, left], [, right]) => left.lastShownAt.localeCompare(right.lastShownAt))
				.slice(-LESSON_USE_MAX_ENTRIES);
			safeResourceWrite(path, `${JSON.stringify(Object.fromEntries(newest), null, 2)}\n`, { mode: 0o600 });
		},
		{ timeoutMs: 2_000, note: "lesson use" },
	);
}
