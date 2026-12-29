// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Whether a remote SSH job still needs its host, worked out from its stored delivery state each time it is shown (#41).
 * It speaks for one job, never for the whole host, and never advises shutting the host down.
 */

import { statSync } from "node:fs";
import { pancodeStateDir } from "../../core/xdg.js";
import {
	type HomeDeliveryPhase,
	type HomeDeliveryRecord,
	listHomeDeliveries,
	readHomeDeliveryRecord,
} from "./delivery-state.js";

const hostFree = (delivery: HomeDeliveryRecord): string => `This job no longer needs ${delivery.host.id}`;

/** What the job still needs its host for, in a few words; null once every condition for letting the host go holds. */
function hostStillNeededFor(delivery: HomeDeliveryRecord): string | null {
	const { phase, work, receipt, rootDigest } = delivery;
	switch (phase) {
		case "prepared":
		case "admitting":
		case "live":
			return "waiting for the worker's result";
		case "reconnecting":
			return "waiting for the worker's result; the connection dropped";
		case "expired":
			return "the result expired there before it came back; look in its checkout there";
		case "incomplete":
			if (delivery.reasonCode === "legacy_stage_lost") return "delivery lost after an upgrade; check the remote checkout";
			return delivery.reasonCode === "pre_admit_failed"
				? "the worker never reported in; check the connection"
				: "waiting for the rest of the result; PanCode asks again when it next starts";
		case "conflict":
			return "the copies here and there disagree; compare them by hand";
	}
	const files = work.unreturnedCount;
	if (files !== null && files > 0) return `${files} changed ${files === 1 ? "file is" : "files are"} still only there`;
	// The receipt confirms deletion of the spool, not that the worktree was imported successfully (#41).
	if (work.state === "held") return "worktree return is on hold; keep the remote checkout for recovery";
	// A job that may write has to prove that nothing stayed behind; a missing fact is not a proof.
	const unproven = work.policyRef !== null && (work.unaccountedWork !== false || files === null);
	if (work.state === "awaiting" || work.unaccountedWork === true || unproven) return "changed files may be only there";
	const noReturn = work.state === "none" && work.policyRef === null && work.intentRef === null;
	if (!noReturn && work.state !== "applied") return "waiting for PanCode to apply the returned work here";
	if (phase !== "sealed" && phase !== "receipt-pending" && phase !== "confirmed")
		return "waiting for PanCode to check and save the result here";
	const confirmed = phase === "confirmed" && receipt.state === "confirmed" && receipt.root === rootDigest;
	if (!confirmed || rootDigest === null || delivery.sealDigest === null || delivery.settlementDigest === null)
		return "waiting for the host to confirm it deleted its copy";
	return null;
}

/** The line a finished run's end notice adds; null for a local run and for any state that does not prove it. */
export function freeHostNotice(runId: string, stateDir = pancodeStateDir()): string | null {
	try {
		const delivery = readHomeDeliveryRecord(stateDir, runId);
		return delivery !== null && hostStillNeededFor(delivery) === null ? hostFree(delivery) : null;
	} catch {
		// A record this version cannot read proves nothing.
		return null;
	}
}

export interface RemoteJobStatus {
	runId: string;
	safeToStop: boolean;
	phase: HomeDeliveryPhase;
	reasonCode: string | null;
	status: string;
}

/**
 * The remote jobs `fleet hosts list` shows under each host id: every one that still needs its host, newest first, then
 * the newest that does not. `unreadable` names the runs whose record cannot be read, so nothing is known about them.
 */
export async function remoteJobsByHost(
	stateDir = pancodeStateDir(),
): Promise<{ jobs: ReadonlyMap<string, RemoteJobStatus[]>; unreadable: string[] }> {
	const unreadable: string[] = [];
	const found: Array<{ hostId: string; changedMs: number; job: RemoteJobStatus }> = [];
	for (const { runId, deliveryPath, record } of await listHomeDeliveries(stateDir)) {
		if (record === null) {
			unreadable.push(runId);
			continue;
		}
		const needed = hostStillNeededFor(record);
		found.push({
			hostId: record.host.id,
			changedMs: statSync(deliveryPath, { throwIfNoEntry: false })?.mtimeMs ?? 0,
			job: {
				runId,
				safeToStop: needed === null,
				phase: record.phase,
				reasonCode: record.reasonCode,
				status: needed ?? hostFree(record),
			},
		});
	}
	found.sort((a, b) => Number(a.job.safeToStop) - Number(b.job.safeToStop) || b.changedMs - a.changedMs);
	const jobs = new Map<string, RemoteJobStatus[]>();
	for (const { hostId, job } of found) {
		const listed = jobs.get(hostId) ?? [];
		if (listed.at(-1)?.safeToStop !== true) jobs.set(hostId, [...listed, job]);
	}
	return { jobs, unreadable };
}
