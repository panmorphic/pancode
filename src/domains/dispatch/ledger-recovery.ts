// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { type OwnerIdentity, type OwnerState, ownerIsThisProcess, ownerState } from "../../core/process-identity.js";
import { yieldToEventLoop } from "../../core/timers.js";
import { runRecordEnded, runStatusKnown } from "../../core/views/run-lifecycle.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { registeredLiveOwner } from "../../lib/heartbeat/live-owner.js";
import {
	type AgentLedger,
	type CollectiveView,
	closeCollective,
	endSeat,
	hostLedger,
	ledgerDir,
	normalizeLedgerId,
	readLedgerSource,
	releaseHostLedger,
} from "../agentives/index.js";
import {
	readRunRecord,
	readVerifiedRun,
	telemetryBundlePath,
	telemetryJournalPath,
	telemetryRunDirectory,
} from "../telemetry/index.js";
import { SETTLEMENT_DIGEST } from "./attempt-ledger.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import {
	type FleetRootRecord,
	fleetRootState,
	listFleetRootRecords,
	ownerGoneFleetDocument,
	readFleetRootRecord,
	writeFleetResult,
} from "./fleet-root-record.js";
import { terminalRowSettlement } from "./orphan-recovery.js";
import { sealTerminalRunJournal } from "./run-telemetry.js";
import type { RunRegistry } from "./state.js";

type RecoveryScope =
	| { reservedRunIds: ReadonlySet<string>; repaired: ReadonlySet<string>; tornHeaders?: ReadonlySet<string> }
	| { runId: string; fleetRoot: string | null };

interface LedgerRecovery {
	sessions: Set<string>;
	collectives: Set<string>;
	roots: Map<string, FleetRootRecord>;
}

/** An id can be reclaimed while recovery yields. Even a second dead owner needs its own recovery scan. */
function sameOrphan(scanned: FleetRootRecord): boolean {
	const current = readFleetRootRecord(scanned.rootId);
	return current !== null && isDeepStrictEqual(current, scanned) && fleetRootState(current) === "orphaned";
}

/**
 * End the agent-ledger attempts of the runs startup recovery settled, each with its run's settled outcome and the
 * digest of that record, and close every collective they sat on once none of its runs is still open: the host that
 * opened it died, so nothing else ever would. A session another live process holds is left to that process, and a
 * sessionless ledger to whoever opened it, since a second writer on a ledger fences the first. An orphaned fleet
 * is the exception: its root identifies the ledger even without a session or a single joined run. Group both
 * sources by ledger so the same collective never gets a verdictless close before its owner-gone verdict.
 */
export async function recoverAgentLedgers(runs: RunRegistry, stateDir: string, scope: RecoveryScope): Promise<number> {
	const ownerStates = new Map<string, OwnerState>();
	const stateOf = (owner: OwnerIdentity): OwnerState => {
		const key = `${owner.host}\0${owner.env ?? ""}\0${owner.pid}\0${owner.birthToken ?? ""}\0${owner.pidNs ?? ""}\0${owner.bootId ?? ""}`;
		let state = ownerStates.get(key);
		if (state === undefined) {
			state = ownerState(owner);
			ownerStates.set(key, state);
		}
		return state;
	};
	const ledgers = new Map<string, LedgerRecovery>();
	const group = (id: string): LedgerRecovery => {
		let target = ledgers.get(id);
		if (target === undefined) {
			target = { sessions: new Set(), collectives: new Set(), roots: new Map() };
			ledgers.set(id, target);
		}
		return target;
	};
	// Refuse any session that still has a row owned by another live or indeterminate process (e.g. stale heartbeat after
	// sleep/SIGSTOP). A row of this process says the session is its own: a resumed headless run opens one before this scan.
	const liveOwnerSessions = new Set<string>();
	runs.forEach((row) => {
		if (row.sessionId === null) return;
		if (row.owner !== undefined && stateOf(row.owner) !== "gone") {
			if (!ownerIsThisProcess(row.owner)) liveOwnerSessions.add(row.sessionId);
			return;
		}
		const locator = row.ledgerLocator;
		if (!locator || !runRecordEnded(row)) return;
		if ("runId" in scope) {
			if (scope.fleetRoot !== null || row.id !== scope.runId) return;
		} else if (scope.reservedRunIds.has(row.id) || (row.owner === undefined && !scope.repaired.has(row.id))) return;
		const seats = group(locator.ledger);
		seats.sessions.add(row.sessionId);
		seats.collectives.add(locator.collective);
	});
	const roots =
		"fleetRoot" in scope
			? scope.fleetRoot === null
				? []
				: [readFleetRootRecord(scope.fleetRoot)]
			: listFleetRootRecords();
	for (const record of roots) {
		if (record === null || fleetRootState(record) !== "orphaned") continue;
		const target = group(normalizeLedgerId(record.session ?? record.rootId));
		if (record.session != null) target.sessions.add(record.session);
		target.roots.set(record.rootId, record);
	}
	let sealed = 0;
	for (const [ledgerId, target] of ledgers) {
		const busy = () => [...target.sessions].some((id) => liveOwnerSessions.has(id) || registeredLiveOwner(id) !== null);
		if (busy()) continue;
		// Every settled session's ledger is read again at boot, up to 20 ms each: keys and frames go between them.
		await yieldToEventLoop();
		try {
			if (existsSync(ledgerDir(ledgerId))) {
				// A session may have been resumed since the first check. A second writer would fence its owner.
				if (busy() || [...target.roots.values()].some((root) => !sameOrphan(root))) continue;
				await recoverCollectives(ledgerId, target, runs, stateDir, scope, busy);
			}
		} catch (error) {
			// Publishing a result would permanently hide the unfinished ledger from the next start.
			reportDispatchDiagnostic(`recover agent ledger ${ledgerId}`, error);
			continue;
		}
		for (const record of target.roots.values()) {
			try {
				// Before the result, which ends the root: no later start looks at it again.
				if (busy() || !sameOrphan(record)) continue;
				await sealRootJournal(record, stateDir);
				if (busy() || !sameOrphan(record)) continue;
				writeFleetResult(record.rootId, ownerGoneFleetDocument(record));
				sealed += 1;
			} catch (error) {
				reportDispatchDiagnostic(`seal the orphaned fleet root ${record.rootId}`, error);
			}
		}
	}
	return sealed;
}

async function recoverCollectives(
	ledgerId: string,
	target: LedgerRecovery,
	runs: RunRegistry,
	stateDir: string,
	scope: RecoveryScope,
	busy: () => boolean,
): Promise<void> {
	// The last attempt.end can be durable while collective.close is not. Screen ordinary history by those
	// boundaries alone: only the writer folds open collectives. Dead roots still need its torn-tail checks.
	if (target.roots.size === 0) {
		const open = new Set<string>();
		for (const { body, collective } of readLedgerSource(ledgerId).entries) {
			if (body.kind === "collective.open" && target.collectives.has(collective)) open.add(collective);
			else if (body.kind === "collective.close") open.delete(collective);
		}
		if (open.size === 0) return;
	}
	const ledger = await hostLedger(ledgerId);
	try {
		if (ledger.state !== "open") throw new Error(ledger.damage ?? `ledger is ${ledger.state}`);
		const views = ledger
			.collectiveViews()
			.filter(
				(view) =>
					view.close === undefined &&
					(target.collectives.has(view.id) || (view.policy.root !== undefined && target.roots.has(view.policy.root))),
			);
		if ("reservedRunIds" in scope) {
			const retries = retryMissingJournals(ledgerId, views, runs, stateDir, scope);
			if (retries.length > 0) {
				await Promise.all(retries);
				if (ledger.state !== "open") throw new Error(ledger.damage ?? `ledger is ${ledger.state}`);
			}
		}
		const deferred = new Set<string>();
		for (const view of views) {
			if (busy()) {
				target.roots.clear();
				return;
			}
			const rootId = view.policy.root;
			const root = rootId === undefined ? undefined : target.roots.get(rootId);
			if (root) {
				// Acquiring the writer and closing each preceding collective both yield. Recheck before even
				// ending a seat: a sessionless root has no registered session owner to protect the new claim.
				if (!sameOrphan(root)) {
					deferred.add(root.rootId);
					continue;
				}
			} else {
				const owner = rootId === undefined ? null : readFleetRootRecord(rootId);
				if (owner !== null) {
					const state = fleetRootState(owner);
					if (state === "running" || state === "orphaned") continue;
				}
			}
			if (endSettledAttempts(ledger, view, runs, stateDir, "runId" in scope ? undefined : scope.tornHeaders)) {
				if (root) deferred.add(root.rootId);
				continue;
			}
			await closeCollective(
				ledgerId,
				view.id,
				false,
				root
					? {
							outcome: "failed",
							reason: `owner pid ${root.pid} on ${root.host} exited before fleet root ${root.rootId} reached a verdict`,
						}
					: undefined,
			);
			if (ledger.collective(view.id)?.close === undefined) throw new Error(`collective ${view.id} did not close`);
		}
		for (const id of deferred) target.roots.delete(id);
	} finally {
		await releaseHostLedger(ledgerId);
	}
}

/** A failed first write leaves a terminal row with no scope, exactly like pruned history. Only an open
 * seat justifies recreating it. Check those seats in the ledger's existing fold, not once per runs.json row.
 */
function retryMissingJournals(
	ledgerId: string,
	views: readonly CollectiveView[],
	runs: RunRegistry,
	stateDir: string,
	scope: Extract<RecoveryScope, { reservedRunIds: unknown }>,
): Promise<unknown>[] {
	const retries: Promise<unknown>[] = [];
	for (const view of views) {
		for (const { run, end } of view.attempts) {
			if (!run || end || scope.repaired.has(run) || scope.reservedRunIds.has(run)) continue;
			const row = runs.peek(run);
			if (
				!row ||
				row.ledgerLocator?.ledger !== ledgerId ||
				row.ledgerLocator.collective !== view.id ||
				!runStatusKnown(row.status) ||
				!runRecordEnded(row) ||
				!row.owner ||
				ownerState(row.owner) !== "gone"
			)
				continue;
			const directory = telemetryRunDirectory(stateDir, run);
			if (existsSync(telemetryBundlePath(directory)) || existsSync(telemetryJournalPath(directory))) continue;
			retries.push(
				sealTerminalRunJournal(directory, terminalRowSettlement(row, []), row).catch((error) =>
					reportDispatchDiagnostic(`seal the journal of run ${run}`, error),
				),
			);
		}
	}
	return retries;
}

/**
 * A joined worker's attempt.end is immutable, so a failed or still-pending seal must defer both that end and
 * collective.close. A torn first line has no recoverable history: abandon the seat without citing a
 * settlement, never passing the row's outcome off as verified. Code steps record on their root instead.
 */
function endSettledAttempts(
	ledger: AgentLedger,
	view: CollectiveView,
	runs: RunRegistry,
	stateDir: string,
	tornHeaders: ReadonlySet<string> | undefined,
): boolean {
	let live = false;
	for (const attempt of view.attempts) {
		if (attempt.end !== undefined) continue;
		if (attempt.run === undefined) {
			// Seat was assigned (seatRequest / holdRetrySeat) before the owner died without joining a run.
			endSeat(ledger, view.id, {
				member: attempt.member,
				attempt: attempt.id,
				noRun: "cancelled-before-spawn",
				outcome: "abandoned",
			});
			continue;
		}
		const row = runs.peek(attempt.run);
		if (row !== null && !runRecordEnded(row)) {
			live = true;
			continue;
		}
		const code = view.members.some((member) => member.join?.role === "code" && member.join.run === attempt.run);
		const settled = code ? undefined : readVerifiedRun(stateDir, attempt.run)?.settled;
		const unrecoverable = tornHeaders?.has(attempt.run) && row?.owner !== undefined && ownerState(row.owner) === "gone";
		if (!code && (settled ? !SETTLEMENT_DIGEST.test(settled.digest) : !unrecoverable)) {
			live = true;
			continue;
		}
		endSeat(ledger, view.id, {
			member: attempt.member,
			attempt: attempt.id,
			run: attempt.run,
			outcome: settled?.outcome ?? "abandoned",
			...(settled ? { settlement: settled.digest } : {}),
		});
	}
	return live;
}

/**
 * Seal the journal of one fleet root whose owner is gone, once: a resume takes over a command only when this seal proves
 * it. A PanCode that was already open when the owner died calls it before it plans the resume, since no start of its own
 * comes in between. The rest of the root's end stays with the next start.
 */
export async function sealGoneFleetRootJournal(rootId: string, stateDir = pancodeStateDir()): Promise<void> {
	const record = readFleetRootRecord(rootId);
	if (record === null || fleetRootState(record) !== "orphaned") return;
	try {
		await sealRootJournal(record, stateDir);
	} catch (error) {
		reportDispatchDiagnostic(`seal the journal of the orphaned fleet root ${rootId}`, error);
	}
}

async function sealRootJournal(record: FleetRootRecord, stateDir: string): Promise<void> {
	const { rootId } = record;
	const directory = telemetryRunDirectory(stateDir, rootId);
	if (!existsSync(telemetryJournalPath(directory))) return;
	await sealTerminalRunJournal(directory, null, record);
	// A competing start can still own the journal lock. Leave the root recoverable until its seal actually lands.
	if (readRunRecord(stateDir, rootId)?.seal?.status !== "verified") throw new Error("root journal seal did not verify");
}
