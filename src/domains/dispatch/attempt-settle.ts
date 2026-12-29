// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { moveActiveRun } from "./active-run-state.js";
import { sealAttemptReceipt } from "./attempt-seal.js";
import type { AttemptDriver, DriverRunningAttempt } from "./attempt-state.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import { awaitEventDrain, recordFinalRunTimingAndDrops } from "./bundle-support.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import type { FinalizingRun } from "./run-finish.js";
import type { RunResult } from "./types.js";

export async function startAttemptSettlement<TState>(
	rt: DispatchRuntime,
	attempt: DriverRunningAttempt,
	driver: AttemptDriver<TState>,
	driverState: TState,
) {
	const { activeRun, closeRunJournal, envelope, eventPump, finalPromise, launch, req, runRegistryRef } = attempt;
	const finalizing: FinalizingRun = {
		runId: envelope.id,
		req,
		...attempt.eventIdentity,
		lineage: attempt.lineage,
		hostRun: attempt.hostRun,
	};

	(async (): Promise<RunResult> => {
		try {
			const rawResult = await attempt.spawned.done;
			moveActiveRun(activeRun, { type: "exited" });
			// #425: stop board traffic as soon as the process settles, before receipt work awaits.
			attempt.unsubscribeAgentLedger?.();
			attempt.unsubscribeAgentLedger = null;
			// Finalization always waits (bounded by the drain grace) for the pump to finish the source stream.
			const drained = await awaitEventDrain(eventPump.done);
			if (!drained) {
				attempt.runJournal?.gap("writer-drop");
				attempt.callUsage?.gap();
				rt.core.recordingJournal.gap(envelope.id, 1);
				attempt.toolTelemetryIngestionErrors += 1;
				reportDispatchDiagnostic(`run ${envelope.id}`, new Error("event stream did not drain before run finalization"));
			}
			const endedAt = recordFinalRunTimingAndDrops(envelope.id, eventPump, attempt.timing, runRegistryRef);
			// Closed before taking receipt snapshots so a late acknowledgement cannot race the sealed facts.
			const exited = {
				rawResult,
				drained,
				endedAt,
				steering: attempt.snapshotSteeringProvenance(),
				capturedOutput: attempt.outputCapture.snapshot(),
			};
			const settlement = await driver.settle(attempt, driverState, exited);
			moveActiveRun(activeRun, { type: "seal" });
			return await sealAttemptReceipt(rt, attempt, finalizing, exited, settlement);
		} catch (error) {
			try {
				await rt.runs.failFinalization(finalizing, attempt, error);
			} finally {
				// The normal path closes with the feed before publishing. A failure before that point still
				// needs to seal the recovery settlement, and a close in progress must finish before release.
				await closeRunJournal();
			}
			throw error;
		} finally {
			try {
				attempt.unsubscribeAgentLedger?.();
			} finally {
				launch.release();
			}
		}
	})().then(attempt.resolveFinal, attempt.rejectFinal);

	// Return the handle once the running row is durable (#428).
	await rt.runs.activateRun(activeRun, launch.lease.leaseId, attempt.runningRowPersisted);
	attempt.enforceEnvelopeTokenShare();
	return { runId: envelope.id, events: eventPump.events, finalPromise, effectiveRequest: req };
}
