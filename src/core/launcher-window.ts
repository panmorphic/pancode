// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Zero-import Stage 0 latch for the parent process's one PanTerm window PATH recovery promise.
 * Kept separate from `window-path.ts` so terminal launches pay zero extra module-load cost before first paint while
 * Stage 1 boot and subprocess consumers still await the exact probe started in `src/cli/pancode.ts`.
 */

let pending: Promise<string | null> | null = null;
let holdFn: (() => void) | null = null;
let held = false;
let settled = false;
let published: string | null = null;

/**
 * Registers and starts the process's single window PATH recovery promise, or returns the one already armed.
 * Never starts a second probe in the same process.
 */
export function armWindowPathRecovery(start: () => Promise<string | null>): Promise<string | null> {
	if (pending !== null) return pending;
	let raw: Promise<string | null>;
	try {
		raw = start();
	} catch {
		settled = true;
		pending = Promise.resolve(null);
		return pending;
	}
	pending = raw
		.catch(() => null)
		.finally(() => {
			settled = true;
			holdFn = null;
		});
	return pending;
}

/** Attaches the active probe's event-loop hold callback; invokes it immediately if a waiter already asked to hold. */
export function setWindowPathHold(hold: () => void): void {
	if (settled) return;
	holdFn = hold;
	if (held) hold();
}

/** Keeps an in-flight window PATH probe alive in the event loop while a consumer waits on it. */
export function holdWindowPathRecovery(): void {
	if (settled) return;
	held = true;
	holdFn?.();
}

/** True while a window PATH recovery probe was armed in this process and has not settled yet. */
export function hasPendingWindowPathRecovery(): boolean {
	return pending !== null && !settled;
}

/**
 * Returns the armed recovery promise without holding the event loop, or an already-resolved promise when none is
 * armed. Used by speculative background warmers (`startLoginEnvCapture`) that only hold once a command waits.
 */
export function whenWindowPathRecoverySettled(): Promise<string | null> {
	return pending ?? Promise.resolve(published);
}

/**
 * Awaits the parent process's armed window PATH recovery promise (holding it in the event loop).
 * Outside a direct window launch (normal terminals, shells inside PanTerm, workers), resolves immediately to null
 * without starting any probe. Honors `signal` so an aborted boot stops waiting at once.
 */
export function waitForWindowPathRecovery(signal?: AbortSignal): Promise<string | null> {
	if (pending === null) return Promise.resolve(published);
	if (settled) return pending;
	if (signal?.aborted) return Promise.resolve(null);
	const active = pending;
	holdWindowPathRecovery();
	if (signal === undefined) return active;
	return new Promise<string | null>((resolve) => {
		const onAbort = (): void => resolve(null);
		signal.addEventListener("abort", onAbort, { once: true });
		void active.then((value) => {
			signal.removeEventListener("abort", onAbort);
			resolve(value);
		});
	});
}

/** Records the validated PATH published into `process.env.PATH` by this process's window recovery probe. */
export function recordPublishedWindowPath(value: string): void {
	published = value;
}

/** The validated PATH published into `process.env.PATH` by this process's window recovery probe, or null. */
export function publishedWindowPath(): string | null {
	return published;
}
