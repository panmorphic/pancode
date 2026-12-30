// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
/**
 * Dispatch run ledger.
 *
 * On-disk layout under `pancodeStateDir()`:
 *   runs.db                      SQLite, one row per RunEnvelope
 *
 * The ledger holds an in-memory mirror of runs.db. `create()` and `update()`
 * mutate memory only; `persist()` stores the rows this process changed and
 * removes those past the settings-bounded ring (default 1000), in one
 * transaction. Dispatch persists on lifecycle and heartbeat transitions only,
 * never for a live worker's spend: that lives in the run's journal, which every
 * reader in another process folds (FL-24).
 *
 * This module owns the ledger's rules and core/run-ledger.ts its storage. The dispatch
 * extension wires worker spawning, cross-domain coordination, and event
 * emission around this ledger. A finished run's record is its run journal's
 * run.settled, not a row here; a row whose host died before its terminal patch
 * persisted is settled from that record at startup (orphan-recovery.ts).
 */

import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, rmSync, statSync, watch } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Compile } from "typebox/compile";
import { Value } from "typebox/value";
import { resolveGuardrail } from "../../core/guardrails.js";
import { ownerIdentity, processBirthToken } from "../../core/process-identity.js";
import {
	flushRunLedger,
	newestFirst,
	readRunLedger,
	runLedgerBusy,
	runLedgerPath,
	writeRunLedger,
} from "../../core/run-ledger.js";
import { fsyncDirectoryAsync, safeResourceWrite } from "../../core/safe-resource-write.js";
import { FILE_LOCK_ACQUIRE_TIMEOUT_MS, withStateFileLockSync } from "../../core/state-file-lock.js";
import { spendSumsOf, unobservedRunUsageFacts } from "../../core/telemetry/pricing.js";
import { EXECUTION_ROLE_VOCABULARY, gatePositionRole } from "../../core/telemetry/run-vocabulary.js";
import { RunSpendSumsSchema, RunUsageFactsSchema } from "../../core/telemetry/schemas.js";
import type { TurnConstraints } from "../../core/turn-constraints.js";
import { isRecord } from "../../core/type-guards.js";
import { pancodeStateDir, stateRootRemoved } from "../../core/xdg.js";
import type { AutonomyLevel } from "../../lib/autonomy/autonomy.js";
import type { LedgerBoardRef } from "./agent-ledger.js";
import type { DispatchPreparationOptions, DispatchRequest, DispatchSelectRule } from "./contract.js";
import type { ExecutionRole } from "./execution-role.js";
import type { ExecutionStepResult } from "./execution-scheduler.js";
import { pruneGateDecisionArtifacts } from "./gate-decisions.js";
import type { DispatchIntent } from "./intent.js";
import { removeRunFeeds } from "./run-feed.js";
import type { RunEnvelope, RunLedgerLocator, RunStatus } from "./types.js";

export interface CouncilPlanResumeState {
	group: string;
	labels: ReadonlyArray<string>;
	rounds: number;
	synthesis: "none" | "judge" | "vote";
	briefing?: string | undefined;
	memberDeadlineMs?: number | undefined;
	downSeats?: ReadonlyArray<{ label: string; reason: string }> | undefined;
	rootRequestOrigin?: DispatchRequest["rootRequestOrigin"] | undefined;
}

export interface DispatchPlanOptions {
	turnId?: string | undefined;
	mode: "parallel" | "sequential" | "pipeline" | "council" | "compete";
	writers?: 1 | undefined;
	envelope?: { deadlineMs?: number; tokens?: number; runs?: number } | undefined;
	select?: DispatchSelectRule | undefined;
	deadlineAt?: number | undefined;
	turnConstraints?: TurnConstraints | undefined;
	hostRun?: DispatchPreparationOptions["hostRun"] | undefined;
	council?: CouncilPlanResumeState | undefined;
	compete?:
		| { group: string; root: string; autonomy: AutonomyLevel; candidates: number; team: number; contest?: string }
		| undefined;
}

export interface DispatchPlanState extends DispatchPlanOptions {
	sessionId: string | null;
	maxWorkers: number;
	requests: Record<string, DispatchRequest>;
	started: Record<string, string>;
	collective?: LedgerBoardRef;
	baseCommit?: string | undefined;
}

/**
 * The plan and step verdicts for resume. FleetRootRecord owns process liveness and the saved fleet_end owns
 * the root verdict. A step may reject a successful worker: its run.settled owns the worker outcome, runs.db
 * tracks live state, and the agent ledger records which collective seat that run answered.
 */
export interface FleetRunRecord {
	version: 1;
	id: string;
	/** Workspace that launched this root. */
	cwd: string;
	fleet: string;
	planHash: string;
	/** The plan hash before endpoint binding. */
	planIdentityHash: string;
	stepIds: string[];
	planSteps: unknown[];
	vars: Record<string, string>;
	startedAt: string;
	endedAt: string | null;
	resumedFrom: string | null;
	/** Clean starting commit while an opening inspection is possible. Removed durably before the first writer. */
	openingReviewHead?: string;
	/** Run id of the kept task worktree an isolated (`worktree`-scoped) run executes in; a resume continues there. */
	worktree?: string;
	/** The scope its caller declared for every step (`dispatch(playbook=..., intent=...)`); a resume runs on it too. */
	intent?: DispatchIntent;
	steps: Array<{ stepId: string; result: ExecutionStepResult }>;
	dispatch?: DispatchPlanState;
}

interface LedgerOptions {
	maxRuns?: number;
	/**
	 * The roles the role rule assigns an agent's ungated runs (`agentRunRoles` over its recipe facts), null for an
	 * agent unknown here. Without it only the vocabulary and gate positions judge a row's role. The caller resolves the
	 * recipe rules so this reader never loads them (row 363).
	 */
	agentRoles?: AgentRolesResolver;
}

/** An agent's ungated role populations, or null when its recipe is unknown. */
type AgentRolesResolver = (agentId: string) => ReadonlyArray<ExecutionRole> | null;

const UNGATED_ROLES: ReadonlyArray<ExecutionRole> = ["builder", "explorer", "checker"];

/**
 * Whether a recorded run's role is one the rule can assign it (row 352). A name outside the current vocabulary
 * (`researcher`, `verifier`) never is; a gate position fixes its role; otherwise the role is one of the agent's
 * populations, or any ungated role when its recipe is unknown here. Recovery is any agent's.
 */
function recordedRoleIsCurrent(run: RunEnvelope, agentRoles?: AgentRolesResolver): boolean {
	const role: unknown = run.executionRole;
	if (!(EXECUTION_ROLE_VOCABULARY as ReadonlyArray<unknown>).includes(role)) return false;
	if (role === "recovery") return true;
	const gated = gatePositionRole(run.gate?.role);
	if (gated !== null) return role === gated;
	return (agentRoles?.(run.agentId) ?? UNGATED_ROLES).includes(run.executionRole);
}

export type CreateRunInput = Omit<
	RunEnvelope,
	| "version"
	| "id"
	| "startedAt"
	| "endedAt"
	| "exitCode"
	| "status"
	| "pid"
	| "heartbeatAt"
	| "spend"
	| "spendSums"
	| "ledgerLocator"
> & { id?: string; ledgerLocator?: RunLedgerLocator | null };

export interface RunRegistry {
	create(input: CreateRunInput): RunEnvelope;
	update(id: string, patch: Partial<RunEnvelope>): RunEnvelope | null;
	get(id: string): RunEnvelope | null;
	/** The row itself, uncloned, for a hot read that neither keeps nor mutates it. */
	peek(id: string): Readonly<RunEnvelope> | null;
	/** Like peek, for a synchronous scan that neither keeps nor mutates the rows. */
	forEach(visit: (run: Readonly<RunEnvelope>) => void): void;
	/** `where` selects rows before they are copied, so a caller after a few rows does not clone the whole ring. */
	list(opts?: {
		status?: RunStatus;
		limit?: number;
		where?: (run: Readonly<RunEnvelope>) => boolean;
	}): ReadonlyArray<RunEnvelope>;
	persist(): Promise<void>;
	reload(): void;
}

export function newRunId(): string {
	const n = BigInt(`0x${randomBytes(8).toString("hex")}`);
	const raw = n.toString(36);
	if (raw.length >= 12) return raw.slice(0, 12);
	return raw.padStart(12, "0");
}

/**
 * Wake `listener` when any process has written runs.db. The directory is watched because the file may not exist yet; a
 * watch that fails wakes once, leaving the caller its own timeout.
 */
export function subscribeRunRegistry(listener: () => void): () => void {
	const ledger = basename(runLedgerPath());
	const watcher = watch(pancodeStateDir(), { persistent: false }, (_event, filename) => {
		if (filename === null || filename === ledger) listener();
	});
	watcher.on("error", () => {
		watcher.close();
		listener();
	});
	return () => watcher.close();
}

export function fleetRunPath(runId: string, stateDir = pancodeStateDir()): string {
	return join(stateDir, "fleet-runs", `${runId}.json`);
}

export function readFleetRun(runId: string, stateDir = pancodeStateDir()): FleetRunRecord | null {
	try {
		const parsed = JSON.parse(readFileSync(fleetRunPath(runId, stateDir), "utf8")) as FleetRunRecord;
		return parsed.version === 1 &&
			parsed.id === runId &&
			typeof parsed.cwd === "string" &&
			typeof parsed.planIdentityHash === "string" &&
			Array.isArray(parsed.planSteps)
			? structuredClone(parsed)
			: null;
	} catch {
		return null;
	}
}

/**
 * Write the root record with mode 0o600 and return the exact text written,
 * so a digest of it names the bytes on disk. A record to be flushed `later`
 * survives this process at once. A power cut before flushFleetRun resolves can
 * lose it, and the record it replaced too on a file system that may rename
 * before it writes the data, such as XFS.
 */
export function writeFleetRun(record: FleetRunRecord, later = false): string {
	const text = `${JSON.stringify(record, null, 2)}\n`;
	safeResourceWrite(fleetRunPath(record.id), text, { mode: 0o600, durable: !later || !FLUSHES_LATER });
	return text;
}

/** Windows refuses to rename over a file a flush holds open, and the write that waits for it blocks the flush. */
const FLUSHES_LATER = process.platform !== "win32";

/** Wait, off the main thread, until the root record is on the disk. */
export async function flushFleetRun(id: string): Promise<void> {
	if (!FLUSHES_LATER) return;
	const path = fleetRunPath(id);
	const file = await open(path, "r");
	try {
		await file.sync();
	} finally {
		await file.close();
	}
	await fsyncDirectoryAsync(dirname(path));
}

export function deleteDispatchPlan(id: string): void {
	if (!/^fleet-[a-f0-9]{12}$/.test(id) || !readFleetRun(id)?.dispatch) return;
	for (const sub of ["", "owners", "results"])
		rmSync(join(pancodeStateDir(), "fleet-runs", sub, `${id}.json`), { force: true });
}

export function publishDispatchPlan(record: FleetRunRecord): void {
	const prior = record.resumedFrom;
	if (!prior) return void writeFleetRun(record);
	withStateFileLockSync(fleetRunPath(prior), () => {
		if (!readFleetRun(prior)?.dispatch) throw new Error("Plan was already continued.");
		writeFleetRun(record);
		deleteDispatchPlan(prior);
	});
}

/**
 * How many fleet-run records a single listing will open.
 *
 * The directory is unbounded and the newest root is only discoverable by
 * reading each record's start stamp, so a scan is the only ordering available.
 * The cap keeps that scan proportional on an installation that has accumulated
 * roots for months, at the cost of missing a root older than the cap. That is
 * the right trade for every caller here: they all want the recent end.
 */
const MAX_FLEET_RUN_SCAN = 64;

/**
 * Durable fleet-run roots, newest start first.
 *
 * Reads defensively for the same reason {@link readFleetRun} does: one record
 * written by another build, half-written, or removed between the listing and
 * the open must cost that root its row, never the whole listing.
 */
export function listFleetRuns(limit = MAX_FLEET_RUN_SCAN): FleetRunRecord[] {
	let entries: string[];
	try {
		entries = readdirSync(join(pancodeStateDir(), "fleet-runs"));
	} catch {
		return [];
	}
	const records: FleetRunRecord[] = [];
	// Filter before capping: every root keeps an `.events.ndjson` journal beside
	// its record, and those entries must not spend the scan budget.
	const dir = join(pancodeStateDir(), "fleet-runs");
	const modifiedAt = (name: string): number => {
		try {
			return statSync(join(dir, name)).mtimeMs;
		} catch {
			return 0;
		}
	};
	// Ids are random, so the cap keeps the newest rather than whichever sort first.
	const names = entries
		.filter((name) => name.endsWith(".json"))
		.map((name) => ({ name, at: modifiedAt(name) }))
		.sort((a, b) => b.at - a.at)
		.slice(0, MAX_FLEET_RUN_SCAN)
		.map((entry) => entry.name);
	for (const name of names) {
		const record = readFleetRun(name.slice(0, -".json".length));
		if (record !== null) records.push(record);
	}
	records.sort((a, b) => (Date.parse(b.startedAt) || 0) - (Date.parse(a.startedAt) || 0));
	return records.slice(0, Math.max(0, limit));
}

/**
 * The run a resume of `runId` takes up, or why it is refused: the last one that worked in its task worktree, because the
 * files are as that one left them. Whoever repeats a resume that was killed names the run before it, whose results may
 * be gone from the files, so this reads every record and never settles for the named one.
 */
export function readFleetRunToResume(runId: string): FleetRunRecord | string {
	const missing = `resume run '${runId}' was not found in the durable fleet ledger`;
	const named = readFleetRun(runId);
	if (named?.worktree === undefined) return named ?? missing;
	const untold = (why: string): string =>
		`resume run '${runId}' is refused: the last run in its task worktree cannot be told, because ${why}; start a new run instead of resuming`;
	const runs: FleetRunRecord[] = [];
	const dir = dirname(fleetRunPath(runId));
	for (const name of readdirSync(dir).filter((entry) => entry.endsWith(".json"))) {
		const path = join(dir, name);
		try {
			const run = JSON.parse(readFileSync(path, "utf8")) as FleetRunRecord;
			if (run.worktree === named.worktree) runs.push(run);
		} catch {
			// One last written before the named run started cannot have followed it.
			const writtenAt = statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0;
			if (!(writtenAt < Date.parse(named.startedAt))) return untold(`${path} cannot be read`);
		}
	}
	const [last, beside] = runs
		.filter(({ id }) => !runs.some(({ resumedFrom }) => resumedFrom === id))
		.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
	if (last === undefined) return missing;
	if (last.startedAt === beside?.startedAt) return untold(`${last.id} and ${beside.id} started at the same time`);
	return readFleetRun(last.id) ?? untold(`${fleetRunPath(last.id)} cannot be read`);
}

/** The fleet step a run settled, as the newest fleet root that recorded it judged the step. */
export interface FleetStepVerdict {
	rootId: string;
	stepId: string;
	succeeded: boolean;
	failureReason: string | null;
}

/**
 * The step verdict for a run a fleet dispatched, or null when no fleet root settled a step on it. A run can succeed
 * and its step still fail (a write-boundary rollback, a gate baseline), so a surface showing the run names this too.
 */
export function fleetStepOfRun(runId: string): FleetStepVerdict | null {
	for (const record of listFleetRuns()) {
		const entry = record.steps?.find((step) => step?.result?.terminalRunId === runId);
		if (entry === undefined) continue;
		return {
			rootId: record.id,
			stepId: entry.stepId,
			succeeded: entry.result.succeeded === true,
			failureReason: typeof entry.result.failureReason === "string" ? entry.result.failureReason : null,
		};
	}
	return null;
}

// `RunEnvelope.heartbeatAt` deliberately persists only the absolute wall-clock
// anchor used for operator display and crash recovery. The monotonic heartbeat
// stamp belongs to the live transport in this process; serializing it would
// give a restarted process a number from an origin it cannot share.
/**
 * Checks for a row's spend shapes. `Value.Check` walks the schema at about 1 ms a row, and every process reads the
 * ledger several times (dispatch start, each settlement, every persist), so a ledger near its 1000-row default cap cost
 * seconds a launch. A compiled checker accepts and rejects exactly what `Value.Check` does at a few microseconds a row,
 * after a one-time compile of about 17 ms, so it is built only once a ledger is long enough to repay it.
 */
type RowCheck = (value: unknown) => boolean;
const COMPILE_ROW_CHECKS_AT = 16;
let compiledRowChecks: { spend: RowCheck; sums: RowCheck } | null = null;
function rowChecks(rows: number): { spend: RowCheck; sums: RowCheck } {
	if (compiledRowChecks) return compiledRowChecks;
	if (rows < COMPILE_ROW_CHECKS_AT)
		return {
			spend: (value) => Value.Check(RunUsageFactsSchema, value),
			sums: (value) => Value.Check(RunSpendSumsSchema, value),
		};
	const spend = Compile(RunUsageFactsSchema);
	const sums = Compile(RunSpendSumsSchema);
	compiledRowChecks = { spend: (value) => spend.Check(value), sums: (value) => sums.Check(value) };
	return compiledRowChecks;
}

function isValidLedgerLocator(value: unknown): value is RunLedgerLocator | null {
	if (value === null) return true;
	return (
		isRecord(value) &&
		typeof value.ledger === "string" &&
		typeof value.collective === "string" &&
		typeof value.member === "string"
	);
}

const readRuns = (stateDir?: string): RunEnvelope[] => validatedRunRows(readRunLedger(stateDir) ?? []);

/** Rows whose shape has passed. A stored row is parsed once and never changed in place, so it is checked once. */
const checkedRows = new WeakSet<object>();

export function validatedRunRows(parsed: readonly unknown[], agentRoles?: AgentRolesResolver): RunEnvelope[] {
	if (parsed.length === 0) return [];
	// The ledger is live fleet state, not history: rows in any other shape are replaced on the next write, never
	// read, so a row whose spend is not one fact and one sum per quantity drops them all (#434).
	const envelopes: RunEnvelope[] = [];
	const check = rowChecks(parsed.length);
	for (const entry of parsed) {
		if (
			!isRecord(entry) ||
			(!checkedRows.has(entry) &&
				(entry.version !== 1 ||
					typeof entry.connectionId !== "string" ||
					!isValidLedgerLocator(entry.ledgerLocator) ||
					!check.spend(entry.spend) ||
					!check.sums(entry.spendSums)))
		)
			return [];
		checkedRows.add(entry);
		const run = entry as unknown as RunEnvelope;
		// A row whose role the rule no longer assigns is dropped, never relabeled; adaptive routing relearns that
		// population (row 352). A live row is its writer's own state, so only a finished row answers to the recipe.
		if (!recordedRoleIsCurrent(run, run.endedAt === null ? undefined : agentRoles)) continue;
		envelopes.push(run);
	}
	return envelopes;
}

/** A poller's copy of the ledger rows and the stored rows they were judged from. */
export interface LedgerSnapshot {
	stored: readonly unknown[] | null;
	runs: ReadonlyArray<RunEnvelope>;
}

/**
 * The ledger rows, judged again only when a process wrote since `previous` was read, so a poll that finds nothing new
 * costs almost nothing (FL-24). A failed read keeps the previous rows, and the next poll tries again.
 */
export function readLedgerSnapshot(
	previous: LedgerSnapshot | null,
	stateDir: string = pancodeStateDir(),
): LedgerSnapshot {
	try {
		return loadLedgerSnapshot(previous, stateDir);
	} catch {
		return previous ?? { stored: null, runs: [] };
	}
}

function loadLedgerSnapshot(previous: LedgerSnapshot | null, stateDir: string): LedgerSnapshot {
	const stored = readRunLedger(stateDir);
	if (previous?.stored === stored) return previous;
	return { stored, runs: Object.freeze(validatedRunRows(stored ?? [])) };
}

/** Exact visible id, then unique prefix. The view and its blind-run check use the snapshot that resolved the id. */
export async function resolveVisibleRun(
	id: string,
	seesRun: (run: RunEnvelope) => boolean,
	waitForLedger: boolean,
): Promise<{ run: RunEnvelope; ledger: LedgerSnapshot } | { candidates: string[]; ledger: LedgerSnapshot }> {
	const stateDir = pancodeStateDir();
	let ledger: LedgerSnapshot | null = null;
	for (let attempt = 0; ; attempt++) {
		ledger = loadLedgerSnapshot(ledger, stateDir);
		const exact = ledger.runs.find((row) => row.id === id);
		if (exact && seesRun(exact)) return { run: exact, ledger };
		const matches = ledger.runs.filter((row) => row.id.startsWith(id) && seesRun(row));
		if (matches.length === 1 && matches[0]) return { run: matches[0], ledger };
		if (!waitForLedger || matches.length > 0 || attempt >= 20)
			return { candidates: matches.map((row) => row.id), ledger };
		// A PanTerm tab can launch before the background persist following run.started lands.
		await new Promise<void>((resolve) => setTimeout(resolve, 100));
	}
}

/**
 * When each ledger run ended, in epoch ms, or null while it has not; a run the map does not name is unknown to the
 * ledger. A row without an end may still be recovered, so state kept for a run is kept while its end is null.
 * A ledger file that does not parse throws, so a caller never mistakes it for an empty ledger.
 */
export function readRunEnds(stateDir = pancodeStateDir()): ReadonlyMap<string, number | null> {
	const ends = new Map<string, number | null>();
	for (const run of readRuns(stateDir)) {
		const end = run.endedAt === null ? Number.NaN : Date.parse(run.endedAt);
		ends.set(run.id, Number.isFinite(end) ? end : null);
	}
	return ends;
}

/**
 * When the runs that used each worker context seed ended, keyed by the seed's content hash: the latest end, or null
 * while any of them has not ended. A seed no ledger run names is unknown. Throws like readRunEnds (FL-8).
 */
export function readContextSeedEnds(stateDir = pancodeStateDir()): ReadonlyMap<string, number | null> {
	const ends = new Map<string, number | null>();
	for (const run of readRuns(stateDir)) {
		const hash = run.workerContext?.contentHash;
		if (typeof hash !== "string" || ends.get(hash) === null) continue;
		const end = run.endedAt === null ? Number.NaN : Date.parse(run.endedAt);
		const prior = ends.get(hash);
		ends.set(hash, Number.isFinite(end) ? Math.max(end, prior ?? end) : null);
	}
	return ends;
}

function resolveMaxRuns(opt?: number | undefined): number {
	if (opt !== undefined && opt > 0) return Math.floor(opt);
	return resolveGuardrail("maxDispatchRuns");
}

function applyPatch(rec: RunEnvelope, patch: Partial<RunEnvelope>): RunEnvelope {
	const out: RunEnvelope = { ...rec };
	for (const key of Object.keys(patch) as Array<keyof RunEnvelope>) {
		const value = patch[key];
		if (value === undefined) continue;
		// Generic write into a strongly-typed record. Patch keys are constrained
		// by Partial<RunEnvelope>, so the value type aligns with the field type.
		(out as unknown as Record<string, unknown>)[key] = value;
	}
	return out;
}

/**
 * Only a row this process actually wrote is newer than disk. The mirror also
 * holds rows read at open time that belong to sibling processes, and letting
 * those win reverted a sibling's settled run to the snapshot this process
 * happened to read: a dispatch that finished `completed`/0 reappeared as
 * `running` with a null receiptPath, and the next recovery pass then sealed it
 * `dead`/1. So memory wins only for `dirty` ids; every other id takes the disk
 * copy. A non-dirty mirror row absent from disk was evicted by a sibling's ring
 * cap and stays evicted rather than being resurrected on every persist.
 */
function mergeRunsById(disk: RunEnvelope[], memory: RunEnvelope[], dirty: ReadonlySet<string>): RunEnvelope[] {
	const merged = new Map(disk.map((run) => [run.id, run]));
	for (const run of memory) if (dirty.has(run.id)) merged.set(run.id, run);
	return [...merged.values()].sort(newestFirst);
}

/**
 * Ring eviction takes finished rows only. Rows sort `startedAt` DESC, so a run
 * that has been executing for hours sits at the bottom and a plain
 * `slice(0, maxRuns)` drops the process's own live state while maxRuns newer,
 * already-finished rows survive. Live rows (`endedAt === null`) are therefore
 * kept unconditionally and the cap is spent on the finished remainder. Order
 * inside the kept set is unchanged, still `startedAt` DESC.
 */
function capRuns(all: RunEnvelope[], maxRuns: number): RunEnvelope[] {
	if (all.length <= maxRuns) return all;
	const live = all.filter((r) => r.endedAt === null);
	if (live.length === 0) return all.slice(0, maxRuns);
	let finishedBudget = Math.max(0, maxRuns - live.length);
	const kept: RunEnvelope[] = [];
	for (const run of all) {
		if (run.endedAt === null) {
			kept.push(run);
			continue;
		}
		if (finishedBudget === 0) continue;
		finishedBudget -= 1;
		kept.push(run);
	}
	return kept;
}

/** Between two tries of a persist another process's write is holding off. */
const BUSY_RETRY_MS = 10;

/**
 * Close one unfinished row from a forced exit, which can await nothing. Another process's write is waited for only
 * briefly: an exit that waited longer would look hung, and startup recovery closes a row this leaves open.
 */
export function closeRunRowNow(runId: string, patch: Partial<RunEnvelope>): void {
	if (stateRootRemoved()) return;
	writeRunLedger(pancodeStateDir(), 500, (rows) => {
		const row = validatedRunRows(rows).find((run) => run.id === runId);
		return { put: row?.endedAt === null ? [{ ...row, ...patch }] : [], drop: [] };
	});
}

export function openRunRegistry(opts?: LedgerOptions): RunRegistry {
	let synced: ReturnType<typeof readRunLedger> = null;
	let runs: RunEnvelope[] = [];
	// Ids this process has written since the last successful persist. See
	// mergeRunsById: this is what separates our writes from a sibling's rows we
	// merely read at open time.
	const dirty = new Set<string>();
	// Original birth token per (runId, pid) so restoring a saved worker pid after an operator wait keeps the original token.
	const capturedPidTokens = new Map<string, Map<number, string | null>>();

	function reload(): void {
		synced = readRunLedger();
		runs = validatedRunRows(synced ?? [], opts?.agentRoles);
		// The mirror was just replaced wholesale, so any unpersisted claim is gone.
		dirty.clear();
	}
	reload();

	function syncFromDisk(): void {
		let stored: typeof synced;
		try {
			stored = readRunLedger();
		} catch {
			// Unreadable for now: keep the in-memory mirror until the next read.
			return;
		}
		if (stored === null || stored === synced) return;
		// Do not cap in memory: a dirty terminal update must survive until persist() writes it to disk.
		runs = mergeRunsById(validatedRunRows(stored, opts?.agentRoles), runs, dirty);
		synced = stored;
	}

	function findIndex(id: string): number {
		return runs.findIndex((r) => r.id === id);
	}

	return {
		create(input: CreateRunInput): RunEnvelope {
			const envelope: RunEnvelope = {
				version: 1,
				id: input.id ?? newRunId(),
				agentId: input.agentId,
				executionRole: input.executionRole,
				...(input.agentAudience !== undefined ? { agentAudience: input.agentAudience } : {}),
				...(input.requestOrigin !== undefined ? { requestOrigin: input.requestOrigin } : {}),
				...(input.rootRequestOrigin !== undefined ? { rootRequestOrigin: input.rootRequestOrigin } : {}),
				task: input.task,
				ledgerLocator:
					input.ledgerLocator !== undefined && input.ledgerLocator !== null ? structuredClone(input.ledgerLocator) : null,
				...(input.projection !== undefined ? { projection: structuredClone(input.projection) } : {}),
				...(input.budget !== undefined ? { budget: structuredClone(input.budget) } : {}),
				...(input.briefing !== undefined ? { briefing: structuredClone(input.briefing) } : {}),
				...(input.workerContext !== undefined ? { workerContext: structuredClone(input.workerContext) } : {}),
				...(input.steering !== undefined ? { steering: structuredClone(input.steering) } : {}),
				connectionId: input.connectionId,
				wireModelId: input.wireModelId,
				runtimeId: input.runtimeId,
				runtimeKind: input.runtimeKind,
				...(input.routeWarning !== undefined ? { routeWarning: input.routeWarning } : {}),
				...(input.timing !== undefined ? { timing: structuredClone(input.timing) } : {}),
				startedAt: new Date().toISOString(),
				endedAt: null,
				status: "queued",
				owner: ownerIdentity(),
				exitCode: null,
				pid: null,
				heartbeatAt: null,
				sessionId: input.sessionId,
				cwd: input.cwd,
				spend: unobservedRunUsageFacts(),
				spendSums: spendSumsOf(unobservedRunUsageFacts()),
				...(input.sessionShellHash !== undefined ? { sessionShellHash: input.sessionShellHash } : {}),
				...(input.dynamicHash !== undefined ? { dynamicHash: input.dynamicHash } : {}),
				...(input.promptSignature !== undefined ? { promptSignature: input.promptSignature } : {}),
				...(input.toolSignature !== undefined ? { toolSignature: input.toolSignature } : {}),
			};
			runs.unshift(envelope);
			dirty.add(envelope.id);
			return structuredClone(envelope);
		},

		update(id: string, patch: Partial<RunEnvelope>): RunEnvelope | null {
			const idx = findIndex(id);
			if (idx === -1) return null;
			const current = runs[idx];
			if (!current) return null;
			let effectivePatch: Partial<RunEnvelope> = patch;
			if (patch.pid !== undefined && patch.pid !== current.pid && patch.pidBirthToken === undefined) {
				let pidBirthToken: string | null;
				if (patch.pid === null) {
					pidBirthToken = null;
				} else {
					let byPid = capturedPidTokens.get(id);
					if (byPid === undefined) {
						byPid = new Map();
						capturedPidTokens.set(id, byPid);
					}
					if (byPid.has(patch.pid)) {
						pidBirthToken = byPid.get(patch.pid) ?? null;
					} else {
						pidBirthToken = processBirthToken(patch.pid);
						byPid.set(patch.pid, pidBirthToken);
					}
				}
				effectivePatch = { ...patch, pidBirthToken };
			}
			if (patch.endedAt !== undefined && patch.endedAt !== null) capturedPidTokens.delete(id);
			const next = applyPatch(current, effectivePatch);
			runs[idx] = next;
			dirty.add(id);
			return structuredClone(next);
		},

		get(id: string): RunEnvelope | null {
			syncFromDisk();
			const idx = findIndex(id);
			if (idx === -1) return null;
			const envelope = runs[idx];
			return envelope ? structuredClone(envelope) : null;
		},

		peek(id: string): Readonly<RunEnvelope> | null {
			syncFromDisk();
			return runs.find((r) => r.id === id) ?? null;
		},

		forEach(visit): void {
			syncFromDisk();
			runs.forEach(visit);
		},

		list(opts?: {
			status?: RunStatus;
			limit?: number;
			where?: (run: Readonly<RunEnvelope>) => boolean;
		}): ReadonlyArray<RunEnvelope> {
			syncFromDisk();
			let filtered: RunEnvelope[] = runs;
			if (opts?.status) {
				const want = opts.status;
				filtered = filtered.filter((r) => r.status === want);
			}
			if (opts?.where) filtered = filtered.filter(opts.where);
			if (opts?.limit !== undefined && opts.limit >= 0) {
				filtered = filtered.slice(0, opts.limit);
			}
			return Object.freeze(filtered.map((envelope) => structuredClone(envelope)));
		},

		async persist(): Promise<void> {
			const deadline = performance.now() + FILE_LOCK_ACQUIRE_TIMEOUT_MS;
			let merged: RunEnvelope[] = [];
			let capped: RunEnvelope[] = [];
			let kept: ReadonlySet<string> = new Set();
			for (;;) {
				// An uninstall can land while this waits for a sibling process, and nothing may bring the root back.
				if (stateRootRemoved()) return;
				try {
					writeRunLedger(pancodeStateDir(), 0, (rows) => {
						// Every session's rows count here, those whose role only another session's recipes allow included: only the cap
						// may remove a finished run. Judged one by one, a row of another shape goes without taking the rest along.
						merged = mergeRunsById(
							rows.flatMap((row) => validatedRunRows([row], () => EXECUTION_ROLE_VOCABULARY)),
							runs,
							dirty,
						);
						capped = capRuns(merged, resolveMaxRuns(opts?.maxRuns));
						kept = new Set(capped.map((run) => run.id));
						// A row of another shape may be another build's, so an idle session leaves it alone; every drain persists.
						if (dirty.size === 0 && merged.length === capped.length) return { put: [], drop: [] };
						return {
							put: capped.filter((run) => dirty.has(run.id)),
							drop: rows.filter((row) => !kept.has(row.id)).map((row) => row.id),
						};
					});
					break;
				} catch (error) {
					if (stateRootRemoved()) return;
					if (!runLedgerBusy(error) || performance.now() > deadline) throw error;
				}
				await sleep(BUSY_RETRY_MS);
			}
			runs = validatedRunRows(capped, opts?.agentRoles);
			dirty.clear();
			const stateDir = pancodeStateDir();
			// Bound display feeds and gate decision artifacts with the ledger. Telemetry journals may still be
			// referenced by retained sessions and belong to the separate reference-aware telemetry prune policy.
			if (merged.length > capped.length) {
				removeRunFeeds(
					stateDir,
					merged.filter((run) => !kept.has(run.id)).map((run) => run.id),
				);
				pruneGateDecisionArtifacts(stateDir, kept);
			}
			// Also when a persist still in flight wrote this one's rows: neither resolves before they are on the disk.
			await flushRunLedger(stateDir);
		},

		reload,
	};
}
