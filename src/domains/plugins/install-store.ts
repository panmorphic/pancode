// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * One `plugins/state.json` per scope for plugins, skills, and extensions (`extension:<id>`).
 * A state file stays readable when one of its records is invalid: the reader
 * leaves that record out, keeps its bytes for the next write, and
 * `pancode doctor --fix` drops it. No older record shape is read into the current one.
 */
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { writeDiagnostic } from "../../core/diagnostics.js";
import { sha256Hex } from "../../core/hash.js";
import { isHubKind, isHubRequirementRef } from "../../core/hub-catalog.js";
import { readPublisher } from "../../core/package-publisher.js";
import { isPluginId } from "../../core/plugin-id.js";
import { pancodeProjectRoot } from "../../core/project-root.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { EGRESS_PRESET_NAMES, type EgressPresetName } from "../../core/sandbox/types.js";
import { tryWithStateFileLockSync } from "../../core/state-file-lock.js";
import { isRecord } from "../../core/type-guards.js";
import { pancodeConfigDir, pancodeConfigPath, pancodeStateDir, pancodeStatePath } from "../../core/xdg.js";
import type { HubEntryKind } from "../hub/index.js";
import { isExtensionId } from "./extension-discovery.js";
import { pluginContentDigest } from "./integrity.js";
import { extensionBaseDir, packageBaseDir, pluginBaseDir } from "./paths.js";
import { FOREIGN_PACKAGE_FORMATS, type PluginInstallRecord, type PluginScope } from "./types.js";

const EXTENSION_KEY_PREFIX = "extension:";
const SHA256_RE = /^[a-f0-9]{64}$/u;
const FOREIGN_FORMATS: ReadonlySet<string> = new Set(FOREIGN_PACKAGE_FORMATS);

export interface InstallState {
	version: 1;
	disabled: string[];
	installed: Record<string, PluginInstallRecord>;
}
export interface InvalidInstallRecord {
	id: string;
	/** The `<kind>:<id>` reference `pancode hub install` takes to reinstall the package. */
	ref: string;
	reason: string;
	/** Written back unchanged until a repair or reinstall replaces it. */
	raw: unknown;
}
export interface DroppedInstallRecord extends Omit<InvalidInstallRecord, "raw"> {
	/** Removed with the record because its bytes were the record's. */
	removed?: string;
	/** Moved aside because its bytes could not be matched to the record. */
	preserved?: string;
	/** Left in place because it is a link. */
	kept?: string;
}
export interface InstallRecordReport {
	path: string;
	valid: number;
	invalid: ReadonlyArray<Omit<InvalidInstallRecord, "raw">>;
	dropped?: ReadonlyArray<DroppedInstallRecord>;
}
/** `bytes` is the exact text a later write compares against, absent when no file exists. */
export type InstallStateRead =
	| { status: "absent"; state: InstallState; invalid: InvalidInstallRecord[]; bytes?: undefined }
	| { status: "valid"; state: InstallState; invalid: InvalidInstallRecord[]; bytes: string }
	| { status: "corrupt"; state: InstallState; message: string; bytes?: string };

export function installStateKey(id: string, kind?: HubEntryKind): string {
	return kind === "extension" ? `${EXTENSION_KEY_PREFIX}${id}` : id;
}
export function parseInstallStateKey(key: string): { id: string; kind: "extension" | "plugin" } {
	return key.startsWith(EXTENSION_KEY_PREFIX)
		? { id: key.slice(EXTENSION_KEY_PREFIX.length), kind: "extension" }
		: { id: key, kind: "plugin" };
}
export function isInstallStateKey(key: string): boolean {
	const { id, kind } = parseInstallStateKey(key);
	return isPackageId(id, kind);
}
export function isPackageId(id: string, kind?: HubEntryKind): boolean {
	return kind === "extension" ? isExtensionId(id) : isPluginId(id);
}
export function lexists(candidate: string): boolean {
	try {
		lstatSync(candidate);
		return true;
	} catch {
		return false; // Absent or unreadable path.
	}
}
export function pluginStatePath(scope: PluginScope, cwd = process.cwd()): string {
	return path.join(pluginBaseDir(scope, cwd), "state.json");
}
/**
 * Reject redirects beneath the operator-selected config or project root: a
 * project link into user scope, or any link below the boundary, would carry
 * package bytes and install state to another trust domain.
 */
function assertManagedDir(scope: PluginScope, cwd: string, base: string, noun: "extension" | "plugin"): void {
	const boundary =
		scope === "user" ? path.resolve(pancodeConfigPath()) : pancodeProjectRoot(cwd, path.join("plugins", "state.json"));
	let cursor = boundary;
	for (const part of path.relative(boundary, base).split(path.sep)) {
		cursor = path.join(cursor, part);
		try {
			const stat = lstatSync(cursor);
			if (stat.isSymbolicLink() || !stat.isDirectory())
				throw new Error(`${noun} managed path must be a directory without symbolic links: ${cursor}`);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
}
export function assertPackageBase(kind: HubEntryKind | undefined, scope: PluginScope, cwd: string): void {
	assertManagedDir(scope, cwd, pluginBaseDir(scope, cwd), "plugin");
	if (kind === "extension") assertManagedDir(scope, cwd, extensionBaseDir(scope, cwd), "extension");
}
/** A hidden sibling of `target` no other operation can collide with. */
export function uniqueSibling(target: string, purpose: string): string {
	return path.join(
		path.dirname(target),
		`.${path.basename(target)}.${purpose}-${process.pid}-${randomBytes(8).toString("hex")}`,
	);
}
const emptyState = (): InstallState => ({ version: 1, disabled: [], installed: Object.create(null) });
const nonEmpty = (v: unknown): boolean => typeof v === "string" && v.trim().length > 0;
function must(cond: boolean, message: string): asserts cond {
	if (!cond) throw new Error(message);
}

/** Persisted provenance is validated on every read so a hand-edited record cannot invent an origin. */
function validOrigin(origin: unknown, extension: boolean): boolean {
	if (!isRecord(origin) || typeof origin.source !== "string" || (extension && !origin.source.trim())) return false;
	if (origin.commit !== undefined && (typeof origin.commit !== "string" || !/^[a-f0-9]{40}$/u.test(origin.commit)))
		return false;
	if (origin.kind === "catalog")
		return origin.index === "bundled" || origin.index === "remote" || origin.index === "operator";
	if (origin.index !== undefined) return false;
	if (origin.kind === "local" || origin.kind === "github") return true;
	if (extension) return false;
	if (origin.marketplace !== undefined && typeof origin.marketplace !== "string") return false;
	if (origin.host !== undefined && typeof origin.host !== "string") return false;
	if (origin.kind === "interop")
		return (
			typeof origin.host === "string" &&
			path.isAbsolute(origin.source) &&
			(origin.format === undefined || FOREIGN_FORMATS.has(String(origin.format)))
		);
	return (
		origin.kind === "import" &&
		FOREIGN_FORMATS.has(String(origin.format)) &&
		((origin.transport === "local" && path.isAbsolute(origin.source)) ||
			(origin.transport === "github" && /^https:\/\/github\.com\//u.test(origin.source)))
	);
}
function validateServices(value: unknown): void {
	must(isRecord(value), "services must be an object");
	if (value.model === undefined) return;
	const raw = value.model;
	must(isRecord(raw), "services.model must be an object");
	must(
		nonEmpty(raw.connection) && nonEmpty(raw.model) && nonEmpty(raw.endpoint) && nonEmpty(raw.assignedAt),
		"services.model needs connection, model, endpoint and assignedAt",
	);
	must(
		raw.sessionTokens === undefined || (Number.isInteger(raw.sessionTokens) && (raw.sessionTokens as number) > 0),
		"services.model.sessionTokens must be a positive whole number",
	);
}
function validateAllow(value: unknown): void {
	must(isRecord(value), "allow must be an object");
	const allowedKeys = new Set(["program", "network", "model"]);
	for (const key of Object.keys(value)) must(allowedKeys.has(key), `allow.${key} is not a known approval line`);
	must(
		value.program === undefined || (typeof value.program === "string" && SHA256_RE.test(value.program)),
		"allow.program must be a SHA-256 digest",
	);
	for (const flag of ["network", "model"] as const)
		must(value[flag] === undefined || value[flag] === true, `allow.${flag} must be true when present`);
}
function readInstallRecord(key: string, entry: unknown): PluginInstallRecord {
	const parsed = parseInstallStateKey(key);
	must(isInstallStateKey(key), "the id is not a valid package id");
	must(isRecord(entry), "the record must be an object");
	must(nonEmpty(entry.installedAt), "installedAt must be a string");
	must(nonEmpty(entry.source), "source must be a string");
	must(
		typeof entry.contentDigest === "string" && SHA256_RE.test(entry.contentDigest),
		"contentDigest must be a SHA-256 digest",
	);
	must(validOrigin(entry.origin, parsed.kind === "extension"), "origin is not a valid origin");
	must(isHubKind(entry.kind), "kind is not a hub kind");
	must(
		(parsed.kind === "extension") === (entry.kind === "extension"),
		parsed.kind === "extension"
			? "extension record must carry kind 'extension'"
			: "extension record must be keyed under extension:<id>",
	);
	must(entry.trust === "trusted" || entry.trust === "foreign", "trust must be trusted or foreign");
	must(
		entry.envelopeDigest === undefined ||
			(typeof entry.envelopeDigest === "string" && SHA256_RE.test(entry.envelopeDigest)),
		"envelopeDigest must be a SHA-256 digest",
	);
	if (entry.allow !== undefined) validateAllow(entry.allow);
	if (entry.services !== undefined) validateServices(entry.services);
	must(
		entry.requiredBy === undefined || (Array.isArray(entry.requiredBy) && entry.requiredBy.every(isHubRequirementRef)),
		"requiredBy must list plugin:<name> or skill:<name> references",
	);
	must(
		entry.egressPresetsAdded === undefined ||
			(Array.isArray(entry.egressPresetsAdded) &&
				entry.egressPresetsAdded.every(
					(p): p is EgressPresetName => typeof p === "string" && (EGRESS_PRESET_NAMES as readonly string[]).includes(p),
				) &&
				new Set(entry.egressPresetsAdded).size === entry.egressPresetsAdded.length),
		"egressPresetsAdded must list distinct known egress preset names",
	);
	readPublisher(entry.publisher);
	return entry as unknown as PluginInstallRecord;
}
function stateBytes(file: string): string | undefined {
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	must(
		stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1,
		`plugin state must be a regular unlinked file: ${file}`,
	);
	return readFileSync(file, "utf8");
}

// Only the operator's private state may authorize undoing a rename, never a file supplied by a project.
function pendingPath(base: string, stateDir = pancodeStatePath()): string {
	return path.join(stateDir, `.hub-${sha256Hex(realpathSync(base))}.pending`);
}

export function beginPublication(
	base: string,
	key: string,
	previous: string | undefined,
	backup: string | null,
	digest: string | null,
): () => void {
	const file = pendingPath(base, pancodeStateDir());
	const undo = { key, before: sha256Hex(previous ?? ""), backup: backup && path.basename(backup), digest };
	safeResourceWrite(file, JSON.stringify(undo), { mode: 0o600 });
	return () => {
		try {
			rmSync(file, { force: true });
		} catch {
			// The next lock holder checks the commit point before cleaning up.
		}
	};
}

// state.json is the commit point. A differing file means the write landed or another edit superseded it.
function undoPublication(scope: PluginScope, cwd: string, pending: string): void {
	const { key, before, backup, digest } = JSON.parse(pending);
	if (before !== sha256Hex(stateBytes(pluginStatePath(scope, cwd)) ?? "")) return;
	must(typeof key === "string" && isInstallStateKey(key), "invalid interrupted installation");
	const { kind, id } = parseInstallStateKey(key);
	assertPackageBase(kind, scope, cwd);
	const directory = packageBaseDir(kind, scope, cwd);
	const target = path.join(directory, id);
	const saved = backup === null ? null : path.join(directory, path.basename(backup));
	if (saved && !lexists(saved)) return; // The old tree never moved, or was already put back.
	if (lexists(target)) {
		must(digest && pluginContentDigest(target) === digest, `interrupted installation changed: ${target}`);
		renameSync(target, uniqueSibling(target, "removed"));
	}
	if (saved) renameSync(saved, target);
}

export function tryPluginScopeLock<T>(scope: PluginScope, cwd: string, fn: () => T) {
	const base = pluginBaseDir(scope, cwd);
	return tryWithStateFileLockSync(path.join(base, ".mutation"), () => {
		const file = pendingPath(base);
		const pending = stateBytes(file);
		if (pending !== undefined) {
			undoPublication(scope, cwd, pending);
			rmSync(file);
		}
		return fn();
	});
}

/** A file that cannot be read is corrupt; an invalid record is left out and named in `invalid`. */
export function readPluginInstallState(scope: PluginScope, cwd = process.cwd()): InstallStateRead {
	const file = pluginStatePath(scope, cwd);
	let bytes: string | undefined;
	try {
		assertPackageBase("plugin", scope, cwd);
		const base = path.dirname(file);
		// A live writer owns its renames. Only a reader that can take the lock may undo an interrupted one.
		if (existsSync(base) && existsSync(pendingPath(base))) tryPluginScopeLock(scope, cwd, () => undefined);
		bytes = stateBytes(file);
		if (bytes === undefined) return { status: "absent", state: emptyState(), invalid: [] };
		const parsed = JSON.parse(bytes) as unknown;
		must(isRecord(parsed) && parsed.version === 1, "plugin state must be a version 1 object");
		must(
			Array.isArray(parsed.disabled) && parsed.disabled.every((id) => typeof id === "string" && isInstallStateKey(id)),
			"plugin state.disabled must be an array of plugin ids",
		);
		must(isRecord(parsed.installed), "plugin state.installed must be an object");
		const installed: Record<string, PluginInstallRecord> = Object.create(null);
		const invalid: InvalidInstallRecord[] = [];
		for (const [id, raw] of Object.entries(parsed.installed)) {
			try {
				installed[id] = readInstallRecord(id, raw);
			} catch (error) {
				const ref = id.startsWith(EXTENSION_KEY_PREFIX)
					? id
					: `${isRecord(raw) && isHubKind(raw.kind) ? raw.kind : "plugin"}:${id}`;
				invalid.push({ id, ref, reason: error instanceof Error ? error.message : String(error), raw });
			}
		}
		warnInvalidInstallRecords(file, invalid);
		return {
			status: "valid",
			state: { version: 1, disabled: [...(parsed.disabled as string[])], installed },
			invalid,
			bytes,
		};
	} catch (error) {
		return {
			status: "corrupt",
			state: emptyState(),
			message: error instanceof Error ? error.message : String(error),
			...(bytes !== undefined ? { bytes } : {}),
		};
	}
}
export function readState(scope: PluginScope, cwd: string) {
	const read = readPluginInstallState(scope, cwd);
	if (read.status === "corrupt") throw new Error(read.message);
	return read;
}
export function assertUnchangedInstallState(scope: PluginScope, cwd: string, expected: string | undefined): void {
	assertPackageBase("plugin", scope, cwd);
	if (stateBytes(pluginStatePath(scope, cwd)) !== expected)
		throw new Error("plugin install state changed during the operation; retry after reviewing concurrent edits");
}
/**
 * Replace the state file only while it still holds `expected`, the bytes the
 * caller read, so a concurrent edit is refused instead of overwritten.
 * Records named in `invalid` keep their stored bytes unless `state` replaced them.
 */
export function writeInstallState(
	scope: PluginScope,
	cwd: string,
	state: InstallState,
	expected: string | undefined,
	invalid: ReadonlyArray<InvalidInstallRecord>,
): string {
	assertUnchangedInstallState(scope, cwd, expected);
	if (scope === "user") pancodeConfigDir();
	const kept = invalid
		.filter((entry) => !Object.hasOwn(state.installed, entry.id))
		.map((entry) => [entry.id, entry.raw]);
	const serialized = `${JSON.stringify({ ...state, installed: { ...Object.fromEntries(kept), ...state.installed } }, null, 2)}\n`;
	safeResourceWrite(pluginStatePath(scope, cwd), serialized, {
		mode: 0o600,
		beforeRename: () => assertUnchangedInstallState(scope, cwd, expected),
	});
	return serialized;
}
/**
 * Roll back `state.json` after a post-write step fails, only while the file
 * still holds `written` so a concurrent commit in the window is never clobbered.
 */
export function restoreInstallState(
	scope: PluginScope,
	cwd: string,
	previous: string | undefined,
	written: string,
): void {
	const file = pluginStatePath(scope, cwd);
	try {
		if (previous === undefined) {
			assertUnchangedInstallState(scope, cwd, written);
			rmSync(file, { force: true });
			return;
		}
		safeResourceWrite(file, previous, {
			mode: 0o600,
			beforeRename: () => assertUnchangedInstallState(scope, cwd, written),
		});
	} catch {
		// Best-effort rollback; preserve concurrent edits and surface the install error.
	}
}
export function auditPluginInstallRecords(scope: PluginScope, cwd = process.cwd()): InstallRecordReport | null {
	const result = readPluginInstallState(scope, cwd);
	if (result.status === "absent") return null;
	if (result.status === "corrupt") throw new Error(result.message);
	return {
		path: pluginStatePath(scope, cwd),
		valid: Object.keys(result.state.installed).length,
		invalid: result.invalid.map(({ id, ref, reason }) => ({ id, ref, reason })),
	};
}
/**
 * A held copy is removed only when its bytes still match what was recorded,
 * so edits made while it was held survive.
 */
export function retainRecovery(backup: string, recordedDigest: string | undefined): boolean {
	try {
		if (!recordedDigest || pluginContentDigest(backup) !== recordedDigest) return true;
		rmSync(backup, { recursive: true, force: true });
		return false;
	} catch {
		// Cleanup failure does not undo a committed operation, and unreadable bytes are kept.
		return true;
	}
}
const warned = new Set<string>();
let reportedAsRows = false;
/** Doctor names each invalid record in its own row, so its process prints no warning line for them. */
export function reportInvalidInstallRecordsAsRows(): void {
	reportedAsRows = true;
}
function warnInvalidInstallRecords(file: string, invalid: ReadonlyArray<InvalidInstallRecord>): void {
	if (invalid.length === 0 || reportedAsRows || warned.has(file)) return;
	warned.add(file);
	const ids = invalid.map((entry) => entry.id);
	const named = ids.length > 3 ? `${ids.slice(0, 3).join(", ")} and ${ids.length - 3} more` : ids.join(", ");
	writeDiagnostic(
		`warning: ${file} holds ${ids.length} install ${ids.length === 1 ? "record" : "records"} this build does not accept (${named}), so ${ids.length === 1 ? "that package is" : "those packages are"} not loaded; run \`pancode doctor\` for each reason and reinstall command, then \`pancode doctor --fix\` to drop them`,
	);
}
