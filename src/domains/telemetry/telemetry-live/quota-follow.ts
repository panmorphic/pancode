// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { TelemetryTopic } from "../../../core/telemetry/dto-refs.js";
import type { TelemetryRecord } from "../../../core/telemetry/envelope.js";
import type { QuotaReadRecord } from "../machine-records.js";
import { retainedQuotaReadings } from "../machine-records.js";
import { subscribeProcessFacts } from "../process-records.js";
import type { AccountQuota } from "../read-model-quota.js";
import { foldAccountQuota, quotaAccount } from "../read-model-quota.js";
import type { RecordSpan } from "../read-model-sources.js";
import { sessionAccountQuotaWindow } from "../read-model-sources.js";
import { repeatsNewestReading } from "./reports.js";

interface QuotaFollowDeps {
	loadHostQuotaRecords: () => Promise<TelemetryRecord[] | undefined>;
	onQuotaUpdated: (records?: Iterable<TelemetryRecord>) => void;
	markDirty: (topics: Iterable<TelemetryTopic>) => void;
}

/** This machine's quota readings: the file's once a reader asks, then each one this process records (#434). */
export function createQuotaFollower(deps: QuotaFollowDeps) {
	let off: (() => void) | null = null;
	/** Each account's readings the view folds, oldest first. */
	let byAccount = new Map<string, QuotaReadRecord[]>();
	let accounts: Map<string, AccountQuota> | null = null;
	/** Whether the machine's file was asked for; only a quota reader needs it. */
	let seeded = false;

	const admit = (record: QuotaReadRecord): boolean => {
		const account = quotaAccount(record.data);
		const existing = byAccount.get(account) ?? [];
		if (existing.some((held) => held.id === record.id)) return false;
		const kept = retainedQuotaReadings([...existing, record]);
		if (!kept.includes(record)) return false;
		byAccount.set(account, kept);
		accounts = null;
		return true;
	};
	const ensure = (): void => {
		off ??= subscribeProcessFacts((record) => {
			if (record.k === "health.sampled") {
				deps.markDirty(["health"]);
				return;
			}
			// A failed poll that repeats its account's newest reading changes no view; admitting it marked the
			// session dirty, and a surface that re-reads quota on that update polled in a closed loop.
			if (repeatsNewestReading(byAccount.get(quotaAccount(record.data))?.at(-1), record)) return;
			const admitted = admit(record);
			deps.onQuotaUpdated([record]);
			if (admitted) deps.markDirty(["quota"]);
		});
	};
	const quotaValues = (): TelemetryRecord[] => [...byAccount.values()].flat();
	/** Other processes on this machine saw the account too; their readings are the baseline a delta needs (#434). */
	const seed = (): void => {
		if (seeded) return;
		seeded = true;
		const readings = byAccount;
		void deps
			.loadHostQuotaRecords()
			.then((records) => {
				if (byAccount !== readings || !records) return;
				let admitted = false;
				for (const record of records) if (record.k === "quota.read" && admit(record)) admitted = true;
				if (!admitted) return;
				deps.onQuotaUpdated();
				deps.markDirty(["quota"]);
			})
			.catch(() => {
				// An unreadable file leaves the process's own observations, which quota() always shows.
			});
	};

	return {
		ensure,
		quotaValues,
		/** Each account's newest reading and its window deltas, refolded only when a reading arrived. */
		journaledAccounts() {
			ensure();
			seed();
			accounts ??= foldAccountQuota(quotaValues());
			return accounts;
		},
		stop() {
			off?.();
			off = null;
			byAccount = new Map();
			accounts = null;
			seeded = false;
		},
	};
}

interface QuotaWindowNode {
	journal: { span: RecordSpan };
	accountQuota: readonly TelemetryRecord[];
}

export function mergeNodeAccountQuota(node: QuotaWindowNode, processQuota: Iterable<TelemetryRecord>): boolean {
	const window = sessionAccountQuotaWindow(node.journal.span);
	const records = new Map(node.accountQuota.map((record) => [record.id, record]));
	for (const record of processQuota) {
		const at = Date.parse(record.t);
		if (window && at >= window.from && at <= window.to) records.set(record.id, record);
	}
	const next = [...records.values()].filter((record) => {
		const at = Date.parse(record.t);
		return window && at >= window.from && at <= window.to;
	});
	if (next.length === node.accountQuota.length && next.every((record, index) => record === node.accountQuota[index]))
		return false;
	node.accountQuota = next;
	return true;
}
