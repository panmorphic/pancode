// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { writeDiagnostic } from "../../core/diagnostics.js";
import { ownerState } from "../../core/process-identity.js";
import { effectiveSettings } from "../../core/settings-layers.js";
import { runRecordEnded } from "../../core/views/run-lifecycle.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { telemetryBundlePath, telemetryJournalPath, telemetryRunDirectory } from "../telemetry/index.js";
import type { DispatchBundleOptions } from "./bundle-types.js";
import { discoverRecoverableDeliveryRunIds, recoverPendingDeliveries } from "./delivery-recovery.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import { gateDecisionsDirectory } from "./gate-decisions.js";
import { ledgerCollective } from "./ledger-assignment.js";
import { recoverAgentLedgers } from "./ledger-recovery.js";
import { findLocalOrphans, reapLocalOrphan, recoverAbandonedRuns } from "./orphan-recovery.js";
import { sweepDispatchReservationsAtStartup } from "./reservation-store.js";
import { sealTerminalRunJournal } from "./run-telemetry.js";
import type { RunRegistry } from "./state.js";
import { reapRemoteOrphan } from "./transport.js";
import type { RunEnvelope } from "./types.js";

interface StartupRecoveryDeps {
	readonly options: DispatchBundleOptions;
	trackDurableWrite<T>(operation: Promise<T>): Promise<T>;
	openRunLedger(): RunRegistry;
}

export function createStartupRecovery(deps: StartupRecoveryDeps) {
	const { options, trackDurableWrite, openRunLedger } = deps;
	// The ledger scan, after restart worktree recovery (start()).
	let startupRecovery: Promise<void> | null = null;

	/** Boot waits for the first frame; an earlier admission starts the same worktree recovery itself. */
	function awaitStartupRecovery(): Promise<void> {
		if (options.bootRecovery?.started === false) void options.bootRecovery.start();
		return start();
	}

	/** A delivery belongs to SSH recovery, never to local reaping or abandonment (#41). */
	async function recoverRuns(ledger: RunRegistry, stateDir: string, where?: (run: Readonly<RunEnvelope>) => boolean) {
		const reservedRunIds = await discoverRecoverableDeliveryRunIds(stateDir);
		const scope = { stateDir, reservedRunIds, ...(where ? { where } : {}) };
		const orphans = findLocalOrphans(ledger, scope);
		await Promise.all(
			orphans.map((orphan) =>
				reapLocalOrphan(orphan).catch((error) => reportDispatchDiagnostic(`reap local orphan ${orphan.runId}`, error)),
			),
		);
		const recovery = recoverAbandonedRuns(ledger, {
			...scope,
			journalUnsealed: (runId, row) => {
				const directory = telemetryRunDirectory(stateDir, runId);
				if (existsSync(telemetryBundlePath(directory))) return false;
				if (existsSync(telemetryJournalPath(directory))) return true;
				// A failed first write can leave a terminal row but no scope. Retry only while the seat
				// still needs its settlement: never recreate intentionally pruned history from runs.json.
				if (!runRecordEnded(row) || !row.ledgerLocator || !row.owner || ownerState(row.owner) !== "gone") return false;
				try {
					const view = ledgerCollective(row.ledgerLocator);
					return view !== undefined && !view.close && view.attempts.some((attempt) => attempt.run === runId && !attempt.end);
				} catch (error) {
					reportDispatchDiagnostic(`check pending seat of run ${runId}`, error);
					return false;
				}
			},
		});
		// Each abandoned run's record lands before its terminal row does, as a live run's does.
		const tornHeaders = new Set<string>();
		const sealing = Promise.all(
			recovery.unsealed.map(async ({ runId, settlement, row }) => {
				try {
					const result = await trackDurableWrite(
						sealTerminalRunJournal(telemetryRunDirectory(stateDir, runId), settlement, row),
					);
					if (result === "torn-header") tornHeaders.add(runId);
				} catch (error) {
					reportDispatchDiagnostic(`seal the journal of run ${runId}`, error);
				}
			}),
		);
		return { ...recovery, reservedRunIds, sealing, tornHeaders };
	}

	/**
	 * What the boot scan does for a run whose process died before this one booted, for those of `where` whose process died
	 * since. It never reloads the ledger, which would drop what this session has not persisted yet.
	 */
	async function settleDeadRuns(where: (run: Readonly<RunEnvelope>) => boolean): Promise<void> {
		await awaitStartupRecovery();
		const ledger = openRunLedger();
		const recovery = await recoverRuns(ledger, pancodeStateDir(), where);
		await recovery.sealing;
		if (recovery.abandoned > 0 || recovery.sealed > 0) await ledger.persist();
	}

	async function recoverStartupRuns(): Promise<void> {
		// A reader may have opened the ledger before this; a sibling may have
		// settled a run since, and a scan or reconcile against that stale copy
		// would settle the run, or the assignment it answers, as abandoned. A
		// ledger that does not read skips both.
		let runLedger: RunRegistry;
		try {
			runLedger = openRunLedger();
			runLedger.reload();
		} catch (error) {
			// The person reads this as a notice in a TUI, whose session goes on without workers.
			writeDiagnostic(`No worker can start: ${error instanceof Error ? error.message : String(error)}\n`, "error");
			return;
		}
		// Symphony P10: restart recovery from durable artifacts. Reap any local
		// worker that outlived its dead parent orchestrator before scanning rows,
		// so its row settles from its journal or closes as stalled on this boot.
		try {
			const stateDir = pancodeStateDir();
			const recovery = await recoverRuns(runLedger, stateDir);
			const { reservedRunIds } = recovery;
			let configuredHosts: ReturnType<typeof effectiveSettings>["fleet"]["hosts"] = [];
			if (recovery.remoteOrphans.length > 0 || reservedRunIds.size > 0) {
				try {
					configuredHosts = effectiveSettings(options.getSettings).fleet.hosts;
				} catch {
					// Unreadable settings skips host config lookup rather than failing boot.
				}
			}
			// Resume all reserved v1 SSH deliveries from their strongest verified durable evidence (#41).
			if (reservedRunIds.size > 0) {
				void trackDurableWrite(
					recoverPendingDeliveries(runLedger, { stateDir, hosts: configuredHosts }, reservedRunIds).catch((error) =>
						reportDispatchDiagnostic("SSH delivery recovery", error),
					),
				);
			}
			// Reap any abandoned remote SSH workers whose orchestrator died before settling them (219b).
			if (recovery.remoteOrphans.length > 0) {
				const queue = recovery.remoteOrphans.flatMap((orphan) => {
					const host = configuredHosts.find((entry) => entry.id === orphan.hostId);
					return host ? [{ host, orphan }] : [];
				});
				const runNext = async (): Promise<void> => {
					for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
						const err = await reapRemoteOrphan(next.host, next.orphan);
						if (err !== null) reportDispatchDiagnostic(`reap remote orphan ${next.orphan.runId}`, new Error(err));
					}
				};
				void trackDurableWrite(Promise.all(Array.from({ length: Math.min(4, queue.length) }, runNext)));
			}
			await recovery.sealing;
			// Their ledger attempts end once each run's record has landed, citing it,
			// before persisting terminal rows so a second crash cannot strand open seats.
			// Failures here are reported without blocking `runLedger.persist()` below.
			const repaired = new Set(recovery.unsealed.map(({ runId }) => runId));
			await trackDurableWrite(
				recoverAgentLedgers(runLedger, stateDir, { reservedRunIds, repaired, tornHeaders: recovery.tornHeaders })
					.then((sealed) => {
						if (sealed > 0 && process.env.PANCODE_INTERACTIVE !== "1")
							process.stderr.write(`[dispatch] fleet recovery: sealed=${sealed} orphaned root(s)\n`);
					})
					.catch((error) => reportDispatchDiagnostic("recovered ledger and fleet cleanup", error)),
			);
			if (recovery.abandoned > 0 || recovery.sealed > 0) {
				await runLedger.persist();
				if (process.env.PANCODE_INTERACTIVE !== "1") {
					process.stderr.write(`[dispatch] ledger recovery: sealed=${recovery.sealed} abandoned=${recovery.abandoned}\n`);
				}
			}
			// Recover pending gate decisions once at startup (best-effort): one bad record must not
			// fail boot or block non-gate modes. Compete, review, and apply-winner still fail closed lazily.
			if (existsSync(gateDecisionsDirectory())) {
				try {
					const sessionId = options.getSessionId?.() ?? null;
					const parentSessionId = options.getSessionParentId?.() ?? null;
					const worktreeRoot = options.getSettings?.()?.fleet?.worktrees?.root;
					await options.recoverPendingGateEvidence({
						dispatch: {
							getRun: (runId) => runLedger.get(runId),
							owner: () => ({
								sessionId,
								cwd: process.cwd(),
								...(worktreeRoot !== undefined && isAbsolute(worktreeRoot) ? { worktreeRoot } : {}),
								...(parentSessionId !== null ? { ancestorSessionIds: [parentSessionId] } : {}),
							}),
							protectedArtifactState: () => options.getProtectedArtifactState?.() ?? { artifacts: [] },
						},
					});
				} catch (error) {
					reportDispatchDiagnostic("pending gate evidence recovery", error);
				}
			}
		} catch (error) {
			// Recovery is best-effort; a failed scan never blocks startup.
			reportDispatchDiagnostic("ledger recovery", error);
		}
	}

	/** Boot starts its worktree recovery after the first frame; the scan follows it, so abandoned rows observe the workers it terminated. */
	function start(): Promise<void> {
		if (startupRecovery !== null) return startupRecovery;
		// No in-memory executor survives a restart. Never wait on the admission lock for orphaned leases
		// (M-35): a held lock leaves the sweep to the first plan admission.
		sweepDispatchReservationsAtStartup(options.now?.() ?? Date.now());
		const bootRecovery = options.bootRecovery;
		startupRecovery = bootRecovery ? bootRecovery.settled.then(recoverStartupRuns) : recoverStartupRuns();
		return startupRecovery;
	}

	return {
		awaitStartupRecovery,
		settleDeadRuns,
		start,
		get startupRecovery() {
			return startupRecovery;
		},
	};
}
