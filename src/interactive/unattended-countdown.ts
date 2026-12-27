// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The countdown behind an attended wait that may resolve itself (#421). One
 * countdown runs per waiting card or interview round: it ticks once a second, or
 * on every frame of a given motion clock, so the surface can redraw the time left,
 * fires once at its deadline, and stops for good when the operator shows they are present.
 *
 * Time is monotonic: a wall-clock jump must not expire a card.
 */

import { type MotionClock, tuiMotionAllowed } from "./motion.js";

/** How often a running countdown wakes to let its surface redraw the time left. */
const TICK_MS = 1000;

type UnattendedCountdownState = "running" | "held" | "expired" | "cancelled";

export interface UnattendedCountdown {
	state(): UnattendedCountdownState;
	/** Milliseconds left while running, else null. */
	remainingMs(): number | null;
	/** The operator is present: stop for good without firing. */
	hold(): void;
	/** Start the whole window again from now; a stopped countdown stays stopped. */
	restart(): void;
	/** The wait ended some other way; stop without firing. */
	cancel(): void;
}

interface UnattendedCountdownInput {
	windowMs: number;
	onExpire(): void;
	/** Each wake before the deadline, for a redraw. */
	onTick?(): void;
	/** Drains the bar on every frame of this clock instead of once a second, when motion is allowed. */
	motion?: MotionClock;
}

let frameTaskSeq = 0;

export function startUnattendedCountdown(input: UnattendedCountdownInput): UnattendedCountdown {
	// Per-frame draining on real terminals; 1 s ticks over SSH and with reduced motion.
	const motion = tuiMotionAllowed() ? input.motion : undefined;
	// With a frame clock drawing the bar the timer only waits for the deadline, capped where Node's setTimeout would
	// overflow to 1 ms and spin on a window longer than 24.8 days.
	const tickMs = motion === undefined ? TICK_MS : 2 ** 31 - 1;
	let state: UnattendedCountdownState = "running";
	let deadline = performance.now() + Math.max(0, input.windowMs);
	let handle: NodeJS.Timeout | null = null;

	const clear = (): void => {
		if (handle !== null) clearTimeout(handle);
		handle = null;
	};
	const schedule = (): void => {
		clear();
		const left = deadline - performance.now();
		handle = setTimeout(wake, Math.max(0, Math.min(tickMs, left)));
		// The countdown never keeps an otherwise finished process alive.
		handle.unref();
	};
	function wake(): void {
		handle = null;
		if (state !== "running") return;
		if (performance.now() >= deadline) {
			state = "expired";
			input.onExpire();
			return;
		}
		input.onTick?.();
		schedule();
	}
	const stop = (next: UnattendedCountdownState): void => {
		if (state !== "running") return;
		state = next;
		clear();
	};
	schedule();
	motion?.start(`unattended-countdown:${++frameTaskSeq}`, {
		kind: "continuous",
		onTick: () => {
			if (state === "running") input.onTick?.();
			return state === "running";
		},
	});
	return {
		state: () => state,
		remainingMs: () => (state === "running" ? Math.max(0, deadline - performance.now()) : null),
		hold: () => stop("held"),
		restart: () => {
			if (state !== "running") return;
			deadline = performance.now() + Math.max(0, input.windowMs);
			schedule();
		},
		cancel: () => stop("cancelled"),
	};
}
