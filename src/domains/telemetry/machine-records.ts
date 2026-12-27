// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { open } from "node:fs/promises";
import { makeDirectory } from "../../core/make-directory.js";
import { safeResourceWriteAsync } from "../../core/safe-resource-write.js";
import { withStateFileLock } from "../../core/state-file-lock.js";
import type { TelemetryRecord } from "../../core/telemetry/envelope.js";
import { telemetryMachinePath, telemetryRoot } from "../../core/telemetry/paths.js";
import { encodeTelemetryLine, scanTelemetrySegment } from "../../core/telemetry/segment.js";
import { quotaAccount } from "./read-model-quota.js";

/** A fact about this machine rather than a session or a run: an account's quota reading, or a fleet host's state. */
export type MachineRecord = TelemetryRecord<"quota.read"> | TelemetryRecord<"host.state_changed">;
export type QuotaReadRecord = TelemetryRecord<"quota.read">;
export type FleetHostStateRecord = TelemetryRecord<"host.state_changed">;

/** Past this the file is rewritten to half of it, so a rewrite is rare and a read stays short. */
const MACHINE_FILE_BYTES = 4 * 1024 * 1024;

/**
 * Two newest readings per identity preserve foldAccountQuota's newest + previous delta; the per-account cap bounds
 * memory under identity churn.
 */
const MAX_READINGS_PER_IDENTITY = 2;
const MAX_READINGS_PER_ACCOUNT = 16;
const QUOTA_RESET_DRIFT_MS = 5 * 60_000;

const compareString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const compareQuotaRecord = (a: QuotaReadRecord, b: QuotaReadRecord): number =>
	compareString(a.data.observedAt, b.data.observedAt) || compareString(a.t, b.t) || compareString(a.id, b.id);

const quotaIdentityKey = (record: QuotaReadRecord): string => {
	const pseudonym = record.data.accountPseudonym ?? "";
	return `${pseudonym.length}:${pseudonym}:${record.data.account ?? ""}`;
};

function sameQuotaIdentity(a: QuotaReadRecord["data"], b: QuotaReadRecord["data"]): boolean {
	if (a.accountPseudonym !== undefined || b.accountPseudonym !== undefined)
		return (
			a.accountPseudonym === b.accountPseudonym &&
			(a.account === undefined || b.account === undefined || a.account === b.account)
		);
	return a.account !== undefined && a.account === b.account;
}

function hasActiveQuotaWindow(record: QuotaReadRecord, newestObservedMs: number): boolean {
	if (!Number.isFinite(newestObservedMs)) return false;
	const cutoff = newestObservedMs - QUOTA_RESET_DRIFT_MS;
	return [record.data, ...record.data.windows].some(
		({ resetsAt }) => resetsAt !== undefined && Date.parse(resetsAt) >= cutoff,
	);
}

/** One account's readings the quota view folds, oldest first by observedAt, t and id (#434). */
export function retainedQuotaReadings(readings: readonly QuotaReadRecord[]): QuotaReadRecord[] {
	const candidates = [...readings].sort(compareQuotaRecord);
	const newest = candidates.at(-1);
	if (!newest) return [];
	const perIdentity = new Map<string, number>();
	const kept = new Set<QuotaReadRecord>();
	const keep = (candidate: QuotaReadRecord): void => {
		if (kept.has(candidate)) return;
		kept.add(candidate);
		const identity = quotaIdentityKey(candidate);
		perIdentity.set(identity, (perIdentity.get(identity) ?? 0) + 1);
	};
	// Keep the account's newest reading and its matching predecessor so live and cold folds compute the same delta.
	keep(newest);
	const newestFirst = [...candidates].reverse();
	const previous = newestFirst.slice(1).find((candidate) => sameQuotaIdentity(candidate.data, newest.data));
	if (previous) keep(previous);
	for (const candidate of newestFirst) {
		if (kept.size >= MAX_READINGS_PER_ACCOUNT) break;
		if ((perIdentity.get(quotaIdentityKey(candidate)) ?? 0) < MAX_READINGS_PER_IDENTITY) keep(candidate);
	}
	// Preserve one baseline per identity whose reset window is still active so identity churn cannot erase a delta.
	const newestObservedMs = Date.parse(newest.data.observedAt);
	for (const candidate of newestFirst)
		if (!perIdentity.has(quotaIdentityKey(candidate)) && hasActiveQuotaWindow(candidate, newestObservedMs))
			keep(candidate);
	return candidates.filter((candidate) => kept.has(candidate));
}

/** The records a machine file holds, in file order; a torn or damaged line is left out. */
export function readMachineRecords(bytes: Buffer): MachineRecord[] {
	return scanTelemetrySegment(bytes).rows.flatMap((row) =>
		row.kind === "record" && (row.record.k === "quota.read" || row.record.k === "host.state_changed") ? [row.record] : [],
	);
}

/** What a full file keeps: first each view's own records, so none changes, then the newest of the rest. */
function keptMachineLines(records: readonly MachineRecord[]): Buffer {
	const newestFirst = [...records].sort((a, b) => compareString(b.t, a.t));
	const accounts = new Map<string, QuotaReadRecord[]>();
	const seenHosts = new Set<string>();
	const views = new Set<MachineRecord>();
	for (const record of newestFirst) {
		if (record.k === "quota.read") {
			const account = quotaAccount(record.data);
			accounts.set(account, [...(accounts.get(account) ?? []), record]);
			continue;
		}
		// `fleet hosts` shows a host's newest state and when it was last online.
		const { hostId, state } = record.data;
		if (!seenHosts.has(hostId) || (state === "online" && !seenHosts.has(`${hostId}\0online`))) views.add(record);
		seenHosts.add(hostId);
		if (state === "online") seenHosts.add(`${hostId}\0online`);
	}
	for (const readings of accounts.values()) for (const reading of retainedQuotaReadings(readings)) views.add(reading);
	const lines: Array<{ t: string; line: Buffer }> = [];
	let bytes = 0;
	for (const record of [...views, ...newestFirst.filter((candidate) => !views.has(candidate))]) {
		const line = encodeTelemetryLine(record);
		bytes += line.length;
		if (bytes > MACHINE_FILE_BYTES / 2) break;
		lines.push({ t: record.t, line });
	}
	return Buffer.concat(lines.sort((a, b) => compareString(a.t, b.t)).map(({ line }) => line));
}

/**
 * Append to this machine's file. Every writer takes the file's lock, so no append lands in a file a rewrite is about to
 * replace. A crash can leave the last line without its newline; the next append ends it first, so only that line is lost.
 */
export async function appendMachineRecords(stateDir: string, records: readonly MachineRecord[]): Promise<void> {
	const path = telemetryMachinePath(stateDir);
	await makeDirectory(telemetryRoot(stateDir));
	await withStateFileLock(path, async () => {
		const file = await open(path, "a+", 0o600);
		let full: Buffer | null = null;
		try {
			const { size } = await file.stat();
			const last = size > 0 ? (await file.read(Buffer.alloc(1), 0, 1, size - 1)).buffer[0] : 0x0a;
			const lines = records.map((record) => encodeTelemetryLine(record));
			await file.appendFile(Buffer.concat(last === 0x0a ? lines : [Buffer.from("\n"), ...lines]));
			if ((await file.stat()).size > MACHINE_FILE_BYTES) {
				full = Buffer.alloc((await file.stat()).size);
				await file.read(full, 0, full.length, 0);
			}
		} finally {
			await file.close();
		}
		if (full) await safeResourceWriteAsync(path, keptMachineLines(readMachineRecords(full)), { mode: 0o600 });
	});
}
