// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Lease clocks (DESIGN 4.5, fleet M12): the one rule every dispatch lease and lease-like record follows, for capacity
 * leases, main cache lanes, the capacity drain, reservations and the checkout's writer set.
 *
 * - Persisted instants (`acquiredAt`, `heartbeatAt`, `expiresAt` and the settlement stamps) are canonical UTC ISO
 *   strings from `leaseInstant`, taken from the writer's wall clock. No record persists a duration in their place.
 * - A record lives until its `expiresAt`. A holder that heartbeats rewrites `heartbeatAt` and `expiresAt` together
 *   through `leaseRenewal`, every `LEASE_HEARTBEAT_MS`, for `LEASE_TTL_MS`.
 * - A reader judges a record another process wrote on its own wall clock with `leaseLapsed`. A record its own host
 *   wrote shares that clock and lapses at `expiresAt`. A record whose owner cannot be judged from here,
 *   as another host's, lapses only `LEASE_CLOCK_SKEW_MS` later, so a reader whose clock runs ahead never takes a live holder's record. A record that names no holder (the
 *   drain) protects no process and lapses at its expiry everywhere.
 * - A span that starts and ends in one process (a queued join, a prefix hold, a deadline the process sets for itself)
 *   is measured with `performance.now()`, never by subtracting two wall-clock reads.
 */

import {
	isRealBirthToken,
	type OwnerOrigin,
	type OwnerState,
	ownerIdentity,
	ownerState,
} from "../../core/process-identity.js";

/** How often a holder renews its lease; capacity leases and the writer set share it. */
export const LEASE_HEARTBEAT_MS = 10_000;
/** How long one renewal keeps a lease; three missed beats lapse it. Capacity leases and the writer set share it. */
export const LEASE_TTL_MS = 30_000;
/** How far apart the clocks of two hosts sharing a state directory may run before a live record reads as lapsed. */
const LEASE_CLOCK_SKEW_MS = 60_000;

if (LEASE_HEARTBEAT_MS * 2 >= LEASE_TTL_MS)
	throw new Error("dispatch: a lease TTL must span more than two heartbeats, so one missed beat never lapses it");

/**
 * Who holds a dispatch record. The stores are shared by every PanCode process on the state directory, other installed
 * versions included, so the pid and the birth token keep the names those versions read.
 */
export interface LeaseOwner extends OwnerOrigin {
	ownerPid: number;
	processBirthToken: string;
}

export function leaseOwner(): LeaseOwner {
	const { pid, birthToken, ...origin } = ownerIdentity();
	if (birthToken === null) throw new Error("dispatch: cannot establish process birth token");
	return { ...origin, ownerPid: pid, processBirthToken: birthToken };
}

type LeaseOwnerKey = Pick<LeaseOwner, "host" | "ownerPid" | "processBirthToken">;

export function sameLeaseOwner(left: LeaseOwnerKey, right: LeaseOwnerKey): boolean {
	return (
		left.host === right.host && left.ownerPid === right.ownerPid && left.processBirthToken === right.processBirthToken
	);
}

export function leaseOwnerState(record: LeaseOwner): OwnerState {
	return ownerState({ ...record, pid: record.ownerPid, birthToken: record.processBirthToken });
}

/**
 * Whether a heartbeating record still holds. A real birth token names one process, so a live owner outranks the
 * expiry: one that missed heartbeats because it sat blocked on the admission lock is not gone, and taking its slot
 * would put two processes over the same cap. A synthetic token fits any process on a reused pid, and an owner that
 * cannot be judged from here proves nothing, so there the expiry decides.
 */
export function leaseHeld(record: LeaseOwner & { expiresAt: string }, nowMs: number): boolean {
	const state = leaseOwnerState(record);
	if (state === "gone") return false;
	if (state === "alive" && isRealBirthToken(record.processBirthToken)) return true;
	return !leaseLapsed(record.expiresAt, nowMs, state === "unknown");
}

/** The persisted form of a wall-clock instant. */
export function leaseInstant(ms: number): string {
	return new Date(ms).toISOString();
}

/** True for a canonical instant `leaseInstant` wrote; anything else is an invalid record. */
export function isLeaseInstant(value: unknown): value is string {
	if (typeof value !== "string") return false;
	const ms = Date.parse(value);
	return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

/** The stamps one renewal writes. */
export function leaseRenewal(nowMs: number, ttlMs = LEASE_TTL_MS): { heartbeatAt: string; expiresAt: string } {
	return { heartbeatAt: leaseInstant(nowMs), expiresAt: leaseInstant(nowMs + ttlMs) };
}

/**
 * Whether a record has lapsed at `nowMs`, this reader's wall clock. `foreign` is true when its owner cannot be judged from
 * here, as another host's, so the skew tolerance applies. An unreadable expiry has lapsed.
 */
export function leaseLapsed(expiresAt: unknown, nowMs: number, foreign: boolean): boolean {
	const expiry = typeof expiresAt === "string" ? Date.parse(expiresAt) : Number.NaN;
	if (!Number.isFinite(expiry)) return true;
	return nowMs >= expiry + (foreign ? LEASE_CLOCK_SKEW_MS : 0);
}
