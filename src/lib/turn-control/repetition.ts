// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * Degenerate generation: a stream that repeats the same sentences instead of
 * acting or answering. The silence watchdog never fires on it because tokens
 * keep arriving (WTF-P campaign, 2026-11-15: 147K characters of thinking
 * cycling three sentences for seven minutes; 18K output tokens of three
 * paragraphs repeated 44 times, ending with no text).
 *
 * The check is lexical and bounded: the trailing window of one streamed block
 * (thinking or text) split into sentences and lines, long units only. A
 * stream repeats when one unit occurs at least `MIN_REPEATS` times in the
 * window and units seen three or more times cover most of it. Legitimate
 * output rarely does either: table rows and log lines differ, and short
 * repeated lines (`}`, `---`) are below the unit floor.
 */
const WINDOW_CHARS = 12_000;
const MIN_STREAM_CHARS = 4_000;
const CHECK_EVERY_CHARS = 1_024;
const MIN_UNIT_CHARS = 30;
const MIN_REPEATS = 5;
const MIN_COVERAGE = 0.6;

export type RepetitionAssessment = { kind: "ok" } | { kind: "repeating"; unit: string; repeats: number; start: number };

/** Assess only a stream long enough to loop, and only after it grew a step since the last check. */
export function shouldAssessRepetition(length: number, assessedChars: number): boolean {
	return length >= MIN_STREAM_CHARS && length - assessedChars >= CHECK_EVERY_CHARS;
}

export function assessRepetition(text: string): RepetitionAssessment {
	const offset = Math.max(0, text.length - WINDOW_CHARS);
	const window = text.slice(offset);
	// Keep offsets into the original, not the normalized text: a worker may already have written its result.
	const counts = new Map<string, { count: number; first: number }>();
	let from = 0;
	for (const boundary of window.matchAll(/(?<=[.!?])\s+|\n+|$/gu)) {
		const unit = window.slice(from, boundary.index).toLowerCase().replace(/\s+/gu, " ").trim();
		if (unit.length >= MIN_UNIT_CHARS) {
			const seen = counts.get(unit);
			if (seen) seen.count++;
			else counts.set(unit, { count: 1, first: offset + from });
		}
		from = boundary.index + boundary[0].length;
	}
	let top = "";
	let topCount = 0;
	let total = 0;
	let repeated = 0;
	let start = text.length;
	for (const [unit, { count, first }] of counts) {
		total += unit.length * count;
		if (count >= 3) {
			repeated += unit.length * count;
			start = Math.min(start, first);
		}
		if (count > topCount) {
			top = unit;
			topCount = count;
		}
	}
	return topCount >= MIN_REPEATS && repeated / total >= MIN_COVERAGE
		? { kind: "repeating", unit: top, repeats: topCount, start }
		: { kind: "ok" };
}

/**
 * A deliberation loop the sentence check misses (bt-25): reasoning that keeps re-drafting the same code, where each
 * repeated unit is a short line (`class Clock:` 28 times in 68K characters) and most lines still differ. Only long
 * reasoning is judged, and only several distinct lines that each recur many times count, which a single draft or a
 * table of varied rows never reaches.
 */
const DRAFT_MIN_CHARS = 24_000;
const DRAFT_WINDOW_CHARS = 48_000;
const DRAFT_MIN_LINE_CHARS = 12;
const DRAFT_MIN_REPEATS = 10;
const DRAFT_MIN_LINES = 3;

export function assessDraftLoop(thinking: string): RepetitionAssessment {
	if (thinking.length < DRAFT_MIN_CHARS) return { kind: "ok" };
	const counts = new Map<string, number>();
	for (const raw of thinking.slice(-DRAFT_WINDOW_CHARS).split("\n")) {
		const line = raw.replace(/\s+/gu, " ").trim();
		if (line.length >= DRAFT_MIN_LINE_CHARS) counts.set(line, (counts.get(line) ?? 0) + 1);
	}
	const looped = [...counts].filter(([, count]) => count >= DRAFT_MIN_REPEATS).sort((a, b) => b[1] - a[1]);
	const [top] = looped;
	return looped.length >= DRAFT_MIN_LINES && top !== undefined
		? { kind: "repeating", unit: top[0], repeats: top[1], start: 0 }
		: { kind: "ok" };
}

/** One check per streamed message, not per partial object: prose filters can replace it on every delta. */
export function createRepetitionCheck() {
	const assessed = { text: 0, thinking: 0 };
	return (streamed: string, thinking: boolean): RepetitionAssessment | null => {
		const key = thinking ? "thinking" : "text";
		// Replacement frames can shrink. Measure growth from what the frame now holds.
		assessed[key] = Math.min(assessed[key], streamed.length);
		if (!shouldAssessRepetition(streamed.length, assessed[key])) return null;
		assessed[key] = streamed.length;
		const repetition = assessRepetition(streamed);
		return thinking && repetition.kind === "ok" ? assessDraftLoop(streamed) : repetition;
	};
}
