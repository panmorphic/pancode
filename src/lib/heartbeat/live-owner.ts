// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { hostname } from "node:os";
import { formatWaitClock } from "../../core/format-time.js";
import { ownerIsThisProcess, type SessionOwner, sessionOwnerState } from "../../core/process-identity.js";
import type { SessionMeta } from "../../domains/session/contract.js";
import { type LiveSessionView, liveSessionView, ownerOnThisHost, sessionOwnerRuns } from "./heartbeat.js";

/**
 * The resume refusal while another process holds the session; its C17 slug rides with it to a run's exit-2 cause
 * (SPEC L3, 6.7), and its message is `liveSessionRefusal`'s.
 */
export class SessionLiveError extends Error {
	readonly slug = "session_live";
}

/**
 * The process that holds this session's ledger open right now, or null. A ledger
 * that never ended but whose owner is gone is a crashed session and stays
 * resumable (#420). An owner on another host cannot be checked from here, so it
 * reads as live. One on this host that cannot be judged either, in a container
 * not visible here or recorded by an older PanCode, holds the session while its
 * heartbeat is fresh; should it wake later, the new owner's record fences it.
 */
export function liveSessionOwner(meta: Pick<SessionMeta, "id" | "endedAt" | "owner">): SessionOwner | null {
	const owner = meta.owner;
	if (meta.endedAt !== null || !owner || !Number.isSafeInteger(owner.pid)) return null;
	return owner.host !== hostname() || sessionOwnerRuns(meta.id, owner) ? owner : null;
}

/**
 * The owner the live registry names for this session when its heartbeat is fresh and it is another process
 * (#439). A run that has not stamped meta.json yet is visible only here; a stale beat or a pid gone on this host
 * owns nothing.
 */
export function registeredLiveOwner(sessionId: string, nowMs = Date.now()): SessionOwner | null {
	const view = liveSessionView(sessionId, nowMs);
	if (view === null || view.stale || ownerOnThisHost(view) === "gone") return null;
	return ownerIsThisProcess(view.record) ? null : view.record;
}

/** What another process holding a session is doing, or null when no other process holds it. */
export type OtherProcessSessionState = "running" | "waiting" | "idle";

/**
 * Derive whether another process holds this session and whether it is running, waiting on the operator,
 * or idle. Shared by the goal rail and the home screen so both surfaces agree on liveness.
 */
export function otherProcessSessionState(
	view: LiveSessionView | undefined,
	meta?: Pick<SessionMeta, "id" | "endedAt" | "owner">,
	self: { host: string; pid: number } = { host: hostname(), pid: process.pid },
): OtherProcessSessionState | null {
	const otherView =
		view !== undefined &&
		!view.stale &&
		ownerOnThisHost(view) !== "gone" &&
		!(view.record.host === self.host && view.record.pid === self.pid)
			? view
			: null;
	if (otherView === null) {
		if (!meta) return null;
		const owner = liveSessionOwner(meta);
		if (owner === null || (owner.host === self.host && owner.pid === self.pid)) return null;
	}
	// Another process holds it: a fresh heartbeat says whether it works, waits on its operator or sits idle.
	const state = otherView?.record.activity?.state;
	if (state === "awaiting-answer" || state === "awaiting-approval") return "waiting";
	if (state === "idle") return "idle";
	return "running";
}

/** Who holds the session open, from its meta.json owner or its live record; null when nobody but this process does. */
export function sessionLiveOwner(meta: Pick<SessionMeta, "id" | "endedAt" | "owner">): SessionOwner | null {
	const owner = liveSessionOwner(meta);
	if (owner && !ownerIsThisProcess(owner)) return owner;
	return registeredLiveOwner(meta.id);
}

/**
 * Why a resume is refused while `owner` holds the session. A foreign owner
 * cannot be probed, so its heartbeat age is the evidence (#439): a stale beat
 * points at the forced release, a fresh one at a terminate request. Plain
 * resume never steals either way.
 */
export function liveSessionRefusal(sessionId: string, owner: SessionOwner, nowMs = Date.now()): string {
	const where = `pid ${owner.pid} on ${owner.host}`;
	if (sessionOwnerState(owner) === "alive")
		return `session ${sessionId} is open in another process (${where}); end it there first`;
	const view = liveSessionView(sessionId, nowMs);
	// A running owner rewrites its record every beat, so with none to read there is nothing a plain terminate could ask.
	if (view === null)
		return `session ${sessionId} is open in another process (${where}) that keeps no readable live record; if it is gone, run pancode session terminate ${sessionId} --force`;
	if (view.stale)
		return `session ${sessionId} is open in another process (${where}) whose heartbeat is stale ${formatWaitClock(view.ageMs)}; run pancode session terminate ${sessionId} --force`;
	return `session ${sessionId} is open in another process (${where}); end it there first or run pancode session terminate ${sessionId}`;
}
