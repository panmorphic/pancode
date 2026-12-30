// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
/**
 * Read back what a test run left under its scratch state directory: the run
 * ledger with its sealed run scopes, and the session ledger entries. Tests that
 * drive the real orchestrator or CLI assert against these durable records
 * rather than against the process's own report of what it did.
 */

import { existsSync, readdirSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { readRunLedger } from "../../src/core/run-ledger.js";
import type { RunEnvelope } from "../../src/domains/dispatch/types.js";
import { parseSessionEntries } from "../../src/domains/session/archive-readers.js";
import type { SessionEntry } from "../../src/domains/session/entries.js";

import type { SettledRunRecord } from "../../src/domains/telemetry/index.js";
import { readVerifiedRun, telemetryRunsDirectory } from "../../src/domains/telemetry/index.js";

export interface RunJournal {
	/** Ledger envelopes by run id. */
	envelopes: Map<string, RunEnvelope>;
	/** Settled run records whose scope seals verify. */
	runs: SettledRunRecord[];
}

/** The run ledger and sealed scopes under `stateDir`, or null when the directory does not exist. */
export function readRunJournal(stateDir: string): RunJournal | null {
	if (!existsSync(stateDir)) return null;
	return { envelopes: readEnvelopes(stateDir), runs: readRuns(stateDir) };
}

/** Every entry of every session ledger under `stateDir`, in ledger order. */
export async function readSessionLedgerEntries(stateDir: string): Promise<SessionEntry[]> {
	const root = join(stateDir, "sessions");
	let cwdHashes: string[];
	try {
		cwdHashes = await readdir(root);
	} catch {
		return [];
	}
	const entries: SessionEntry[] = [];
	for (const cwdHash of cwdHashes.sort((a, b) => a.localeCompare(b))) {
		let sessionIds: string[];
		try {
			sessionIds = await readdir(join(root, cwdHash));
		} catch {
			continue;
		}
		for (const sessionId of sessionIds.sort((a, b) => a.localeCompare(b))) {
			const ledgerPath = join(root, cwdHash, sessionId, "current.jsonl");
			entries.push(...parseSessionEntries(await readFile(ledgerPath, "utf8"), ledgerPath).entries);
		}
	}
	return entries;
}

function readEnvelopes(stateDir: string): Map<string, RunEnvelope> {
	return new Map((readRunLedger(stateDir) ?? []).map((row) => [row.id, row as RunEnvelope]));
}

function readRuns(stateDir: string): SettledRunRecord[] {
	const directory = telemetryRunsDirectory(stateDir);
	if (!existsSync(directory)) return [];
	return readdirSync(directory).flatMap((runId) => {
		const run = readVerifiedRun(stateDir, runId);
		return run ? [run] : [];
	});
}
