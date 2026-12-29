// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ownerState } from "../../core/process-identity.js";
import { runRecordEnded, runRecordWord } from "../../core/views/run-lifecycle.js";
import { pancodeStateDir } from "../../core/xdg.js";
import type { RunEnvelope } from "./types.js";

/** Keep the empty status path independent of the registry and its schemas. Nonempty rows go to validatedRunRows. */
export function readRunLedgerFile(path = join(pancodeStateDir(), "runs.json")): unknown[] {
	if (!existsSync(path)) return [];
	try {
		const raw = readFileSync(path, "utf8").trim();
		if (raw.length === 0) return [];
		const parsed: unknown = JSON.parse(raw);
		return Array.isArray(parsed) ? parsed : [];
	} catch (error) {
		// Nothing writes over such a file: a persist reads it first and fails here. `ledgerReason` reaches an ACP client,
		// whose wire carries no path and no cause (acp/deferred-boot.ts).
		const cause = error instanceof Error ? error.message : String(error);
		const denied = (error as NodeJS.ErrnoException).code === "EACCES";
		const ledgerReason = denied ? "permission denied" : error instanceof SyntaxError ? "not valid JSON" : "read failed";
		const detail = denied ? ledgerReason : `${ledgerReason}: ${cause}`;
		throw Object.assign(
			new Error(
				`run ledger ${path} does not read (${detail}). Make it readable, or move it away to start with an empty run list, then run PanCode again.`,
				{ cause: error },
			),
			{ ledgerReason },
		);
	}
}

/**
 * An orphan is no longer running, but only recovery may close its row. A live owner, or one on a host we
 * cannot probe, keeps the run whatever became of the worker.
 */
export function runRowState(row: RunEnvelope) {
	const ended = runRecordEnded(row);
	const orphaned = !ended && row.owner !== undefined && ownerState(row.owner) === "gone";
	return {
		phase: orphaned ? "orphaned" : runRecordWord(row),
		ended: ended || orphaned,
		running: !ended && !orphaned && row.status !== "queued",
	};
}
