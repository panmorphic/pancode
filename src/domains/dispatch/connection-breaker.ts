// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Per-route circuit breaker for dispatch connections.
 *
 * A route is one (connection, runtime, wire model) key. It starts closed. Each
 * breaker-affecting failure adds to a consecutive-failure count, and the count
 * reaching the threshold opens the route for the base cooldown. When the
 * cooldown expires the route is half-open: the next dispatch that asks to run
 * on it is admitted as the probe, and every other dispatch still sees the route
 * as cooling until the probe reports. A probe success closes the route and
 * resets both the count and the backoff. A probe failure reopens it with the
 * cooldown doubled, capped at the larger of MAX_CONNECTION_BREAKER_COOLDOWN_MS and
 * the base cooldown.
 *
 * The state is process-local and in memory, so it is timed on the injected
 * monotonic clock rather than the wall clock.
 */

/** Ceiling for the doubled probe-failure cooldown: five minutes. */
export const MAX_CONNECTION_BREAKER_COOLDOWN_MS = 300_000;

export type ConnectionBreakerBlock =
	| { kind: "open"; remainingMs: number; reason: string }
	| { kind: "probing"; reason: string };

export type ConnectionBreakerOutcome = "success" | "failure" | "neutral";

/** Where a breaker stands: counting failures, cooling down, letting one probe through, or ready to probe. */
const BREAKER_STATES = ["closed", "open", "probing", "half-open"] as const;
export type BreakerState = (typeof BREAKER_STATES)[number];

/**
 * One route's breaker state for operator surfaces. "half-open" means the
 * cooldown expired and the next dispatch will be admitted as the probe;
 * "probing" means that probe is in flight. A closed route appears only while
 * it carries consecutive failures below the threshold. remainingMs is read
 * from the injected monotonic clock and is only meaningful in this process.
 */
export interface ConnectionBreakerRouteSnapshot {
	key: string;
	state: BreakerState;
	remainingMs: number;
	reason: string;
	consecutiveFailures: number;
}

interface ConnectionBreakerOptions {
	monotonicNow: () => number;
	/** Base cooldown in ms; zero or less disables tripping. */
	cooldownMs: () => number;
	/** Consecutive breaker-affecting failures that open a closed route. */
	threshold: () => number;
}

export interface ConnectionBreaker {
	/** Whether a cooling reroute can be necessary at all. Never claims a probe. */
	hasBlockedRoutes(): boolean;
	/** Read-only view: why a dispatch could not use the route now, or null. */
	blocked(key: string): ConnectionBreakerBlock | null;
	/** Admission: like blocked(), but a half-open route is claimed as owner's probe. */
	admit(key: string, owner: string): ConnectionBreakerBlock | null;
	/** Give back a probe claim whose dispatch never started. */
	release(key: string, owner: string): void;
	/** Fold one run's outcome into the route. owner is the finished run's id. */
	record(key: string, owner: string, outcome: ConnectionBreakerOutcome, reason: string): void;
	/** Read-only view of every route that is not closed and clean. Never claims a probe. */
	snapshot(): ConnectionBreakerRouteSnapshot[];
}

interface RouteState {
	failures: number;
	/** Failure class of the latest breaker-affecting failure. */
	lastReason: string;
	/** Present once the route has tripped; absent while closed. */
	open: { until: number; cooldownMs: number; probeOwner: string | null } | null;
}

export function createConnectionBreaker(options: ConnectionBreakerOptions): ConnectionBreaker {
	const routes = new Map<string, RouteState>();
	const maxCooldownMs = MAX_CONNECTION_BREAKER_COOLDOWN_MS;

	function blockOf(state: RouteState | undefined, owner: string | null): ConnectionBreakerBlock | null {
		if (!state?.open) return null;
		const { open } = state;
		const remainingMs = open.until - options.monotonicNow();
		if (remainingMs > 0) return { kind: "open", remainingMs, reason: state.lastReason };
		if (open.probeOwner === null) {
			if (owner !== null) open.probeOwner = owner;
			return null;
		}
		if (open.probeOwner === owner) return null;
		return { kind: "probing", reason: state.lastReason };
	}

	return {
		hasBlockedRoutes() {
			for (const state of routes.values()) {
				if (blockOf(state, null) !== null) return true;
			}
			return false;
		},
		blocked: (key) => blockOf(routes.get(key), null),
		admit: (key, owner) => blockOf(routes.get(key), owner),
		snapshot() {
			const now = options.monotonicNow();
			const rows: ConnectionBreakerRouteSnapshot[] = [];
			for (const [key, state] of routes) {
				const open = state.open;
				if (open === null) {
					if (state.failures > 0) {
						rows.push({
							key,
							state: "closed",
							remainingMs: 0,
							reason: state.lastReason,
							consecutiveFailures: state.failures,
						});
					}
					continue;
				}
				const remainingMs = Math.max(0, open.until - now);
				const phase = remainingMs > 0 ? "open" : open.probeOwner === null ? "half-open" : "probing";
				rows.push({ key, state: phase, remainingMs, reason: state.lastReason, consecutiveFailures: state.failures });
			}
			return rows;
		},
		release(key, owner) {
			const open = routes.get(key)?.open;
			if (open && open.probeOwner === owner) open.probeOwner = null;
		},
		record(key, owner, outcome, reason) {
			const state = routes.get(key);
			const probe = state?.open?.probeOwner === owner ? state.open : null;
			if (outcome === "success") {
				// A late success from before the trip cannot release another run's in-flight probe.
				if (state?.open && state.open.probeOwner !== null && !probe) return;
				routes.delete(key);
				return;
			}
			if (outcome === "neutral") {
				// A failure that says nothing about the connection proves neither health
				// nor sickness. A probe that ended this way frees the slot so the next
				// dispatch can probe instead of the route waiting forever.
				if (probe) probe.probeOwner = null;
				return;
			}
			const baseMs = options.cooldownMs();
			if (baseMs <= 0) {
				// The operator disabled tripping while the probe was running.
				if (probe) routes.delete(key);
				return;
			}
			const now = options.monotonicNow();
			// Only the closed path reads the count; an open route keeps counting so
			// the snapshot reports the whole failure streak.
			const next: RouteState = state ?? { failures: 0, lastReason: reason, open: null };
			next.failures += 1;
			next.lastReason = reason;
			if (probe) {
				probe.cooldownMs = Math.min(probe.cooldownMs * 2, Math.max(maxCooldownMs, baseMs));
				probe.until = now + probe.cooldownMs;
				probe.probeOwner = null;
				return;
			}
			if (next.open) {
				// A run admitted before the route tripped failed late. It re-arms the
				// window at the current backoff without doubling it and leaves any
				// probe in flight to decide the route.
				next.open.until = Math.max(next.open.until, now + next.open.cooldownMs);
				return;
			}
			if (next.failures >= Math.max(1, options.threshold())) {
				next.open = { until: now + baseMs, cooldownMs: baseMs, probeOwner: null };
			}
			routes.set(key, next);
		},
	};
}
