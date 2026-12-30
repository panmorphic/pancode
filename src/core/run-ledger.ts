// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
/**
 * The run ledger's storage: `<stateDir>/runs.db`, one row per run. The rules of the ledger (whose row wins, the ring
 * cap, what a valid row is) live in domains/dispatch/state.ts.
 */
import { accessSync, closeSync, constants, existsSync, openSync, statSync, utimesSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { kernelFilesystem } from "./filesystem-kind.js";
import { loadSqlite } from "./sqlite.js";
import { pancodeStateDir } from "./xdg.js";

/** A stored RunEnvelope. Only its place in the ring is read here; the dispatch domain judges the rest. */
interface StoredRun {
	id: string;
	startedAt: string;
}

/** Newest start first, the order of the ring. */
export const newestFirst = (a: StoredRun, b: StoredRun): number =>
	a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0;

export const runLedgerPath = (stateDir = pancodeStateDir()): string => join(stateDir, "runs.db");

/** How long a read waits for another process's commit where the ledger has no write-ahead log. */
const READ_WAIT_MS = 5_000;
const SQLITE_BUSY = 5;
const SQLITE_CORRUPT = 11;
const SQLITE_CANTOPEN = 14;
const SQLITE_NOTADB = 26;

/** The primary SQLite result code of an error node:sqlite threw. */
const sqliteCode = (error: unknown): number => ((error as { errcode?: number } | null)?.errcode ?? 0) & 0xff;

/** Another process held the ledger for longer than the call waits. */
export const runLedgerBusy = (error: unknown): boolean => sqliteCode(error) === SQLITE_BUSY;

/**
 * This process's one connection and the rows it last read, parsed once and shared by every reader, so no reader may
 * change a row in place. Nothing else in the process may open the database file: closing any descriptor of it drops the
 * POSIX locks SQLite holds.
 */
interface Connection {
	path: string;
	/** The file the connection reads; another one at `path` means the ledger was moved away or replaced. */
	file: string | null;
	db: DatabaseSync;
	/** `user_version` when `rows` was read. Every write raises it, an eviction included. */
	revision: number;
	rows: readonly StoredRun[];
}
let connection: Connection | null = null;

/**
 * The write-ahead log needs memory shared by every process that has the ledger open, which a network file system does
 * not give two hosts, so only a new ledger on a file system this kernel serves itself gets it. Every other ledger uses
 * the rollback journal: slower to write, and correct wherever file locks work.
 */
function openDatabase(path: string, empty: boolean): { db: DatabaseSync; frozen: boolean } {
	const sqlite = loadSqlite();
	if (sqlite === null) throw new Error("this Node.js has no node:sqlite");
	const local = process.platform !== "linux" || kernelFilesystem(path) !== null;
	const db = new sqlite.DatabaseSync(path, { timeout: READ_WAIT_MS });
	try {
		if (empty || !local) db.exec(`PRAGMA journal_mode = ${local ? "WAL" : "DELETE"}`);
		// NORMAL leaves the log's flush to flushRunLedger, off the main thread.
		db.exec(`PRAGMA synchronous = NORMAL;
			CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, row TEXT NOT NULL) STRICT`);
		return { db, frozen: false };
	} catch (error) {
		db.close();
		// The command sandbox binds the state root read-only, where SQLite cannot make the log's shared memory. Without a
		// log nobody has the ledger open and the file alone is whole.
		if (sqliteCode(error) !== SQLITE_CANTOPEN || existsSync(`${path}-wal`)) throw error;
		const url = pathToFileURL(path);
		url.searchParams.set("immutable", "1");
		return { db: new sqlite.DatabaseSync(url, { readOnly: true }), frozen: true };
	}
}

/** The open connection to the file now at `path`; null without one. */
function connect(path: string): Connection | null {
	const stat = statSync(path, { throwIfNoEntry: false });
	if (stat === undefined) return null;
	const file = `${stat.dev}:${stat.ino}`;
	if (connection?.path === path && connection.file === file) return connection;
	connection?.db.close();
	connection = null;
	const { db, frozen } = openDatabase(path, stat.size === 0);
	// A frozen connection never sees a later write, so the next read opens the file again.
	connection = { path, file: frozen ? null : file, db, revision: -1, rows: [] };
	return connection;
}

/** The rows as they are now. Only rows written since the last read are parsed. */
function refresh(held: Connection): readonly StoredRun[] {
	const { user_version: revision } = held.db.prepare("PRAGMA user_version").get() as { user_version: number };
	if (revision === held.revision) return held.rows;
	const known = new Map(held.rows.map((row) => [row.id, row]));
	const stored = held.db
		.prepare("SELECT id, CASE WHEN revision > ? THEN row END AS row FROM runs ORDER BY rowid")
		.all(held.revision) as Array<{ id: string; row: string | null }>;
	held.rows = stored
		.flatMap(({ id, row }) => (row === null ? (known.get(id) ?? []) : (JSON.parse(row) as StoredRun)))
		.sort(newestFirst);
	held.revision = revision;
	return held.rows;
}

/**
 * The ledger's rows in ring order, or null without a ledger; the same array comes back until some process writes. A
 * reader that uses more of a row than this passes them to validatedRunRows (domains/dispatch/state.ts) first.
 */
export function readRunLedger(stateDir?: string): readonly StoredRun[] | null {
	const path = runLedgerPath(stateDir);
	try {
		const held = connect(path);
		return held && refresh(held);
	} catch (error) {
		if (runLedgerBusy(error)) throw error;
		// Nothing writes over such a file: a write reads it first and fails here. `ledgerReason` reaches an ACP client,
		// whose wire carries no path and no cause (acp/deferred-boot.ts).
		let denied = false;
		try {
			accessSync(path, constants.R_OK);
		} catch {
			denied = true;
		}
		const damaged = error instanceof SyntaxError || [SQLITE_CORRUPT, SQLITE_NOTADB].includes(sqliteCode(error));
		const ledgerReason = denied ? "permission denied" : damaged ? "not a valid database" : "read failed";
		const detail = denied ? ledgerReason : `${ledgerReason}: ${error instanceof Error ? error.message : String(error)}`;
		throw Object.assign(
			new Error(
				`run ledger ${path} does not read (${detail}). Make it readable, or close PanCode and move ${path}* away to start with an empty run list, then run PanCode again.`,
				{ cause: error },
			),
			{ ledgerReason },
		);
	}
}

/** What one write changes: rows to store whole, and ids to remove. */
interface RunLedgerChange {
	put: ReadonlyArray<StoredRun>;
	drop: ReadonlyArray<string>;
}

/**
 * Store what `plan` makes of the ledger's rows in one transaction, waiting at most `waitMs` for another process's. The
 * plan runs again on the rows as they are under the write lock; one that changes nothing takes no lock and makes no
 * file. The rows survive this process being killed at any point; flushRunLedger makes them survive a power cut.
 */
export function writeRunLedger(
	stateDir: string,
	waitMs: number,
	plan: (rows: readonly StoredRun[]) => RunLedgerChange,
): void {
	const idle = plan(readRunLedger(stateDir) ?? []);
	if (idle.put.length + idle.drop.length === 0) return;
	const path = runLedgerPath(stateDir);
	try {
		// SQLite gives its sidecar files the mode of the database.
		if (!existsSync(path)) closeSync(openSync(path, "wx", 0o600));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	const held = connect(path);
	if (held === null) throw new Error(`run ledger ${path} was removed while it was written`);
	const { db } = held;
	try {
		db.exec(`PRAGMA busy_timeout = ${waitMs}; BEGIN IMMEDIATE`);
		const { put, drop } = plan(refresh(held));
		const revision = held.revision + 1;
		const store = db.prepare(
			"INSERT INTO runs VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET revision = excluded.revision, row = excluded.row",
		);
		for (const row of put) store.run(row.id, revision, JSON.stringify(row));
		const remove = db.prepare("DELETE FROM runs WHERE id = ?");
		for (const id of drop) remove.run(id);
		db.exec(`PRAGMA user_version = ${revision}; COMMIT`);
	} catch (error) {
		if (db.isTransaction) db.exec("ROLLBACK");
		throw error;
	} finally {
		db.exec(`PRAGMA busy_timeout = ${READ_WAIT_MS}`);
	}
	// SQLite's own writes reach a directory watch before the commit is visible, so this one tells subscribeRunRegistry.
	const now = new Date();
	utimesSync(path, now, now);
}

/** Wait until every committed row is on the disk. The log is the only file a commit leaves unflushed. */
export async function flushRunLedger(stateDir: string): Promise<void> {
	let log: Awaited<ReturnType<typeof open>>;
	try {
		// Windows FlushFileBuffers requires a handle opened with write access.
		log = await open(`${runLedgerPath(stateDir)}-wal`, "r+");
	} catch (error) {
		// No log: a rollback-journal commit is on the disk already, or nothing was ever written.
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	try {
		await log.datasync();
	} finally {
		await log.close();
	}
}
