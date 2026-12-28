// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Single install-state store (`plugins/state.json` per scope) for plugins, skills, and extensions (`extension:<id>`). */
import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { writeDiagnostic } from "../../core/diagnostics.js";
import { readPublisher } from "../../core/package-publisher.js";
import { isPluginId } from "../../core/plugin-id.js";
import { pancodeProjectRoot } from "../../core/project-root.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { EGRESS_PRESET_NAMES, type EgressPresetName } from "../../core/sandbox/types.js";
import { isRecord } from "../../core/type-guards.js";
import { pancodeConfigDir, pancodeConfigPath } from "../../core/xdg.js";
import { isExtensionId } from "./extension-discovery.js";
import { type HubEntryKind, isHubKind, isPackRequirementRef } from "./hub-types.js";
import { pluginContentDigest } from "./integrity.js";
import { extensionBaseDir, pluginBaseDir } from "./paths.js";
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
	pack: string;
	reason: string;
	raw: unknown;
}
export interface DroppedInstallRecord {
	id: string;
	pack: string;
	reason: string;
	removed?: string;
	preserved?: string;
	kept?: string;
}
export interface InstallRecordReport {
	path: string;
	valid: number;
	invalid: ReadonlyArray<Omit<InvalidInstallRecord, "raw">>;
	dropped?: ReadonlyArray<DroppedInstallRecord>;
}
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
	return kind === "extension" ? isExtensionId(id) : isPluginId(id);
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
export function uniqueSibling(target: string, purpose: string): string {
	return path.join(
		path.dirname(target),
		`.${path.basename(target)}.${purpose}-${process.pid}-${randomBytes(8).toString("hex")}`,
	);
}
const emptyState = (): InstallState => ({ version: 1, disabled: [], installed: {} });
const nonEmpty = (v: unknown): boolean => typeof v === "string" && v.trim().length > 0;
function must(cond: boolean, message: string): asserts cond {
	if (!cond) throw new Error(message);
}

function validOrigin(o: unknown): boolean {
	if (!isRecord(o) || typeof o.source !== "string") return false;
	if (o.commit !== undefined && (typeof o.commit !== "string" || !/^[a-f0-9]{40}$/u.test(o.commit))) return false;
	if (o.kind === "catalog") return o.index === "bundled" || o.index === "remote" || o.index === "operator";
	if (o.index !== undefined) return false;
	if (o.kind === "local" || o.kind === "github") return true;
	const opt =
		(o.marketplace === undefined || typeof o.marketplace === "string") &&
		(o.host === undefined || typeof o.host === "string");
	if (o.kind === "interop")
		return (
			typeof o.host === "string" &&
			path.isAbsolute(o.source) &&
			opt &&
			(o.format === undefined || FOREIGN_FORMATS.has(String(o.format)))
		);
	return (
		o.kind === "import" &&
		FOREIGN_FORMATS.has(String(o.format)) &&
		opt &&
		((o.transport === "local" && path.isAbsolute(o.source)) ||
			(o.transport === "github" && /^https:\/\/github\.com\//u.test(o.source)))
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
	must(validOrigin(entry.origin), "origin is not a valid origin");
	must(isHubKind(entry.kind), "kind is not a pack kind");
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
	if (entry.services !== undefined) validateServices(entry.services);
	must(
		entry.requiredBy === undefined || (Array.isArray(entry.requiredBy) && entry.requiredBy.every(isPackRequirementRef)),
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
export function readPluginInstallState(scope: PluginScope, cwd = process.cwd()): InstallStateRead {
	const file = pluginStatePath(scope, cwd);
	let bytes: string | undefined;
	try {
		assertPackageBase("plugin", scope, cwd);
		bytes = stateBytes(file);
		if (bytes === undefined) return { status: "absent", state: emptyState(), invalid: [] };
		const parsed = JSON.parse(bytes) as unknown;
		must(isRecord(parsed) && parsed.version === 1, "plugin state must be a version 1 object");
		must(
			Array.isArray(parsed.disabled) && parsed.disabled.every((id) => typeof id === "string" && isInstallStateKey(id)),
			"plugin state.disabled must be an array of plugin ids",
		);
		must(isRecord(parsed.installed), "plugin state.installed must be an object");
		const installed: Record<string, PluginInstallRecord> = {};
		const invalid: InvalidInstallRecord[] = [];
		for (const [id, raw] of Object.entries(parsed.installed)) {
			try {
				installed[id] = readInstallRecord(id, raw);
			} catch (error) {
				const pack = id.startsWith(EXTENSION_KEY_PREFIX)
					? id
					: `${isRecord(raw) && isHubKind(raw.kind) ? raw.kind : "plugin"}:${id}`;
				invalid.push({ id, pack, reason: error instanceof Error ? error.message : String(error), raw });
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
		invalid: result.invalid.map(({ id, pack, reason }) => ({ id, pack, reason })),
	};
}
export function retainRecovery(backup: string, recordedDigest: string | undefined): boolean {
	try {
		if (!recordedDigest || pluginContentDigest(backup) !== recordedDigest) return true;
		rmSync(backup, { recursive: true, force: true });
		return false;
	} catch {
		return true; // Keep unreadable bytes as recovery.
	}
}
const warned = new Set<string>();
let reportedAsRows = false;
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
