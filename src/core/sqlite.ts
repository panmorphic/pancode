// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic

type SqliteModule = typeof import("node:sqlite");

/** The exact text early Node 24 releases (before node:sqlite left experimental) emit once when node:sqlite loads. */
const SQLITE_EXPERIMENTAL_WARNING = "SQLite is an experimental feature and might change at any time";

let sqliteModule: SqliteModule | null | undefined;

/**
 * node:sqlite, loaded on first use so a start-up path that opens no database never pays for it; null in a Node built
 * without it. Early Node 24 releases (e.g. 24.7-24.9) warn on stderr when it loads; mute that one warning for terminal
 * frames.
 */
export function loadSqlite(): SqliteModule | null {
	if (sqliteModule !== undefined) return sqliteModule;
	const emitWarning = process.emitWarning;
	process.emitWarning = function (this: NodeJS.Process, warning: string | Error, ...rest: unknown[]): void {
		const text = typeof warning === "string" ? warning : warning.message;
		const type = typeof rest[0] === "string" ? rest[0] : (rest[0] as { type?: unknown } | undefined)?.type;
		if (type === "ExperimentalWarning" && text === SQLITE_EXPERIMENTAL_WARNING) return;
		Reflect.apply(emitWarning, this, [warning, ...rest]);
	} as typeof process.emitWarning;
	try {
		sqliteModule = process.getBuiltinModule("node:sqlite") ?? null;
	} finally {
		process.emitWarning = emitWarning;
	}
	return sqliteModule;
}
