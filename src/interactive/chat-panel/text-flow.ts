// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic

import type { FrameClock } from "../../core/frame-clock.js";
import { type AssistantSegment, appendSegmentText, type TranscriptEntry } from "../chat-transcript-model.js";

type Assistant = Extract<TranscriptEntry, { role: "assistant" }>;
type Words = Extract<AssistantSegment, { kind: "text" | "thinking" }>;

// Only the live row painter reads the prefix. Keep its incremental Markdown caches separate from the original.
const visible = new WeakMap<AssistantSegment, Words>();

export function displayedSegment(segment: AssistantSegment): AssistantSegment {
	return visible.get(segment) ?? segment;
}

export function createTextFlow(clock: FrameClock, enabled: () => boolean, changed: (entry: Assistant) => void) {
	let active: { entry: Assistant; source: Words; view: Words } | undefined;
	let lastFrame = 0;
	let arrival = 0;
	let burst = 0;
	let interval = 50;
	let rate = 0.6;
	let speed = rate;
	let credit = 0;

	const finish = (): boolean => {
		if (!active) return false;
		visible.delete(active.source);
		const pending = active.source.text.length !== active.view.text.length;
		if (pending) changed(active.entry);
		active = undefined;
		return pending;
	};

	const paint = (now: number): void => {
		if (!active) return;
		const { entry, source, view } = active;
		if (!enabled() || source.finalized || entry.segments.at(-1) !== source) {
			finish();
			return;
		}
		const start = view.text.length;
		const waiting = source.text.length - start;
		const elapsed = now - lastFrame;
		lastFrame = now;
		// Follow the sustained rate, not the size of this write. Relax toward a faster drain when more
		// than one inter-arrival interval is pending. Carry fractional characters across refreshes.
		const target = Math.max(rate, waiting / Math.min(interval, 40));
		speed += (target - speed) * (1 - Math.exp(-elapsed / 35));
		credit += elapsed * Math.max(speed, waiting / Math.max(1, 52 - (now - arrival) + elapsed));
		let end = Math.min(source.text.length, start + Math.floor(credit));
		if (end > start && end < source.text.length && /[\uDC00-\uDFFF]/u.test(source.text.charAt(end))) end++;
		if (end > start) {
			const delta = source.text.slice(start, end);
			if (view.kind === "text") appendSegmentText(view, delta);
			else view.text += delta;
			credit -= delta.length;
			changed(entry);
		}
		if (end < source.text.length) clock.requestBeforeFrame(paint);
	};

	const append = (entry: Assistant, count: number): void => {
		const source = entry.segments.at(-1);
		if (!source || (source.kind !== "text" && source.kind !== "thinking") || !count) return;
		if (!enabled()) {
			finish();
			return;
		}
		const now = clock.now();
		const before = source.text.length - count;
		if (!active || active.source !== source) {
			finish();
			const text = source.text.slice(0, before);
			const view: Words =
				source.kind === "text" ? { kind: "text", text, at: source.at, finalized: false } : { ...source, text };
			active = { entry, source, view };
			visible.set(source, view);
			lastFrame = arrival = now;
			burst = 0;
			interval = 50;
			speed = rate = 0.6;
			credit = 1;
		} else {
			const gap = now - arrival;
			// Several token events can be decoded from one network read. Measure their combined size
			// against the time to the next read, excluding provider stalls.
			if (gap >= 4) {
				if (gap <= 150) {
					interval += (gap - interval) * 0.15;
					rate += (burst - gap * rate) / (180 + gap);
				}
				arrival = now;
				burst = 0;
			}
			if (active.view.text.length === before) {
				lastFrame = now;
				credit = 1;
			}
		}
		burst += count;
		clock.requestBeforeFrame(paint);
	};

	return { append, finish };
}
