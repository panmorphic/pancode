// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { ownerState } from "../../core/process-identity.js";
import { runRecordEnded, runRecordWord } from "../../core/views/run-lifecycle.js";
import type { RunEnvelope } from "./types.js";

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
