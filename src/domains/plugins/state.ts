// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import {
	cpSync,
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
	unlinkSync,
} from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	capabilityEnvelope,
	envelopeDigest as envelopeDigestOf,
	type PancodeExtensionManifest,
} from "@pancode/sdk/pack";
import { recordLifecycleReceipt } from "../../core/hub-receipts.js";
import { packRevokedMessage, revokedHubDigests } from "../../core/hub-revocations.js";
import { makeDirectorySync } from "../../core/make-directory.js";
import { derivedPublisher, publisherCollision, readPublisher } from "../../core/package-publisher.js";
import { canonicalizeExistingPath } from "../../core/path-canonical.js";
import { isSameOrDescendant } from "../../core/path-containment.js";
import { isPluginId } from "../../core/plugin-id.js";
import { projectRootFromPackageBase, pruneGeneratedProjectDir } from "../../core/project-ignore-prune.js";
import type { EgressPresetName } from "../../core/sandbox/types.js";
import { EGRESS_PRESET_NAMES } from "../../core/sandbox/types.js";
import { tryWithStateFileLockSync } from "../../core/state-file-lock.js";
import { isRecord } from "../../core/type-guards.js";
import { verifiedCandidate } from "../../core/verified-tree.js";
import { projectPackageTrust } from "../../core/workspace-trust.js";
import { pancodeConfigDir } from "../../core/xdg.js";
import { evaluatePancodeCompatibility } from "../extensions/compatibility.js";
import { isExtensionId, listExtensionEntries, loadManifestFromRoot } from "../extensions/index.js";
import {
	assertManagedBase,
	assertManagedDir,
	assertUnchangedInstallState,
	auditInstallRecords,
	type DroppedInstallRecord,
	type InstallRecordReport,
	type InstallStateLayout,
	installStatePath,
	readInstallState,
	restoreInstallState,
	retainRecovery,
	uniqueSibling,
	writeInstallState,
} from "../extensions/install-store.js";
import type {
	ExtensionInstallOptions,
	ExtensionInstallResult,
	ExtensionModelAssignment,
	InstalledExtension,
} from "../extensions/types.js";
import { readPluginManifest } from "./discovery.js";
import { passDerived, passPluginCandidate } from "./discovery-pass.js";
import type { HubEntryKind, HubRequirementRef } from "./hub-types.js";
import { isHubKind, isPackRequirementRef } from "./hub-types.js";
import { pluginContentDigest } from "./integrity.js";
import { extensionBaseDir, packageBaseDir, pluginBaseDir, pluginDataDir } from "./paths.js";
import type {
	HubPackInstallInput,
	InstalledPlugin,
	PluginCandidate,
	PluginDiagnostic,
	PluginDiagnosticCode,
	PluginExpectedCopy,
	PluginExpectedState,
	PluginInstallOptions,
	PluginInstallRecord,
	PluginListOptions,
	PluginManifest,
	PluginMutationOptions,
	PluginMutationResult,
	PluginScope,
} from "./types.js";
import { FOREIGN_PACKAGE_FORMATS, isForeignPluginOrigin } from "./types.js";

const EXTENSION_KEY_PREFIX = "extension:";
const SHA256_RE = /^[a-f0-9]{64}$/u;

export function installStateKey(id: string, kind?: HubEntryKind): string {
	return kind === "extension" ? `${EXTENSION_KEY_PREFIX}${id}` : id;
}

function parseInstallStateKey(key: string): { id: string; kind: "extension" | "plugin" } {
	return key.startsWith(EXTENSION_KEY_PREFIX)
		? { id: key.slice(EXTENSION_KEY_PREFIX.length), kind: "extension" }
		: { id: key, kind: "plugin" };
}

function isInstallStateKey(key: string): boolean {
	const parsed = parseInstallStateKey(key);
	return parsed.kind === "extension" ? isExtensionId(parsed.id) : isPluginId(parsed.id);
}

function isPackageId(id: string, kind?: HubEntryKind): boolean {
	return kind === "extension" ? isExtensionId(id) : isPluginId(id);
}

function lexists(candidate: string): boolean {
	try {
		lstatSync(candidate);
		return true;
	} catch {
		// Absent or unreadable: nothing installed can be assumed at this path.
		return false;
	}
}

function trimNonEmpty(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function readModelAssignment(value: unknown): ExtensionModelAssignment | undefined {
	if (!isRecord(value)) throw new Error("services must be an object");
	if (value.model === undefined) return undefined;
	const raw = value.model;
	if (!isRecord(raw)) throw new Error("services.model must be an object");
	const connection = trimNonEmpty(raw.connection);
	const model = trimNonEmpty(raw.model);
	const endpoint = trimNonEmpty(raw.endpoint);
	const assignedAt = trimNonEmpty(raw.assignedAt);
	if (!connection || !model || !endpoint || !assignedAt)
		throw new Error("services.model needs connection, model, endpoint and assignedAt");
	const sessionTokens = raw.sessionTokens;
	if (sessionTokens !== undefined && !(Number.isInteger(sessionTokens) && (sessionTokens as number) > 0))
		throw new Error("services.model.sessionTokens must be a positive whole number");
	return {
		connection,
		model,
		endpoint,
		...(sessionTokens !== undefined ? { sessionTokens: sessionTokens as number } : {}),
		assignedAt,
	};
}

/** sourcePath is a prepared package root containing plugin.json or pancode-extension.yaml. */
export function installHubPack(input: HubPackInstallInput): PluginMutationResult {
	const { kind, sourcePath, ...options } = input;
	return installPlugin(sourcePath, { ...options, expectedKind: kind });
}

const PLUGIN_STATE: InstallStateLayout<PluginInstallRecord> = {
	noun: "plugin",
	dir: "plugins",
	baseDir: pluginBaseDir,
	readRecord: readInstallRecord,
	packRef: (key, raw) =>
		key.startsWith(EXTENSION_KEY_PREFIX) ? key : `${isRecord(raw) && isHubKind(raw.kind) ? raw.kind : "plugin"}:${key}`,
	isId: isInstallStateKey,
};

function pluginStatePath(scope: PluginScope, cwd = process.cwd()): string {
	return installStatePath(PLUGIN_STATE, scope, cwd);
}

function assertPackageBase(kind: HubEntryKind | undefined, scope: PluginScope, cwd: string): void {
	assertManagedBase(PLUGIN_STATE, scope, cwd);
	if (kind === "extension") assertManagedDir(scope, cwd, "extensions", extensionBaseDir(scope, cwd), "extension");
}

/** Throws the reason one stored record is refused. */
function readInstallRecord(key: string, entry: unknown): PluginInstallRecord {
	const parsed = parseInstallStateKey(key);
	if (!isInstallStateKey(key)) throw new Error("the id is not a valid package id");
	if (!isRecord(entry)) throw new Error("the record must be an object");
	if (!trimNonEmpty(entry.installedAt)) throw new Error("installedAt must be a string");
	if (!trimNonEmpty(entry.source)) throw new Error("source must be a string");
	if (typeof entry.contentDigest !== "string" || !SHA256_RE.test(entry.contentDigest))
		throw new Error("contentDigest must be a SHA-256 digest");
	if (!validOrigin(entry.origin)) throw new Error("origin is not a valid origin");
	if (!isHubKind(entry.kind)) throw new Error("kind is not a pack kind");
	if (parsed.kind === "extension" && entry.kind !== "extension")
		throw new Error("extension record must carry kind 'extension'");
	if (parsed.kind !== "extension" && entry.kind === "extension")
		throw new Error("extension record must be keyed under extension:<id>");
	if (entry.trust !== "trusted" && entry.trust !== "foreign") throw new Error("trust must be trusted or foreign");
	if (
		entry.envelopeDigest !== undefined &&
		(typeof entry.envelopeDigest !== "string" || !SHA256_RE.test(entry.envelopeDigest))
	)
		throw new Error("envelopeDigest must be a SHA-256 digest");
	if (entry.services !== undefined) readModelAssignment(entry.services);
	if (
		entry.requiredBy !== undefined &&
		(!Array.isArray(entry.requiredBy) || !entry.requiredBy.every(isPackRequirementRef))
	)
		throw new Error("requiredBy must list plugin:<name> or skill:<name> references");
	if (
		entry.egressPresetsAdded !== undefined &&
		(!Array.isArray(entry.egressPresetsAdded) ||
			!entry.egressPresetsAdded.every(
				(preset): preset is EgressPresetName =>
					typeof preset === "string" && (EGRESS_PRESET_NAMES as readonly string[]).includes(preset),
			) ||
			new Set(entry.egressPresetsAdded).size !== entry.egressPresetsAdded.length)
	)
		throw new Error("egressPresetsAdded must list distinct known egress preset names");
	readPublisher(entry.publisher);
	return entry as unknown as PluginInstallRecord;
}

type PreparedSource =
	| {
			ok: true;
			kind: HubEntryKind;
			id: string;
			version: string | undefined;
			digest: string;
			compatRange: string | undefined;
			envelope: string | undefined;
			extensionManifest?: PancodeExtensionManifest;
			diagnostics: PluginDiagnostic[];
	  }
	| { ok: false; diagnostics: PluginDiagnostic[] };

/** One manifest picker: chooses plugin.json or pancode-extension.yaml by the file present, hashing before reading. */
function readPackageSource(root: string, expectedKind?: HubEntryKind): PreparedSource {
	if (!lexists(root))
		return {
			ok: false,
			diagnostics: [
				{
					type: "error",
					message: expectedKind === "extension" ? "extension manifest not found" : "plugin manifest not found",
					path: root,
				},
			],
		};
	if (existsSync(path.join(root, "plugin.json"))) {
		const candidate = readPluginManifest(root);
		if (!candidate.valid || !candidate.manifest || !candidate.contentDigest)
			return { ok: false, diagnostics: candidate.diagnostics };
		return {
			ok: true,
			kind: candidate.manifest.pancode.kind ?? "plugin",
			id: candidate.manifest.name,
			version: candidate.manifest.version,
			digest: candidate.contentDigest,
			compatRange: candidate.manifest.pancode.compatibility?.pancode,
			envelope: undefined,
			diagnostics: candidate.diagnostics,
		};
	}
	// Hash and verify portable symlink containment BEFORE reading the extension manifest or staging (item 228).
	let digest: string;
	try {
		digest = pluginContentDigest(root);
	} catch (error) {
		return {
			ok: false,
			diagnostics: [
				{
					type: "error",
					message: `extension source cannot be verified: ${error instanceof Error ? error.message : String(error)}`,
					path: root,
				},
			],
		};
	}
	const candidate = loadManifestFromRoot(root);
	if (!candidate.manifestPath && !candidate.manifest) {
		return {
			ok: false,
			diagnostics: [
				{
					type: "error",
					message:
						expectedKind === "extension" ? "extension manifest not found" : "no plugin.json or pancode-extension.yaml found",
					path: root,
				},
			],
		};
	}
	if (!candidate.valid || !candidate.manifest) return { ok: false, diagnostics: candidate.diagnostics };
	if (lexists(path.join(root, "state.json")))
		return {
			ok: false,
			diagnostics: [
				{
					type: "error",
					message: "extension package must not contain a root state.json, which belongs to install state",
					path: root,
				},
			],
		};
	const manifest = candidate.manifest;
	const envelope = manifest.runtimeV2
		? envelopeDigestOf(capabilityEnvelope(manifest.runtimeV2, manifest.plugin))
		: undefined;
	return {
		ok: true,
		kind: "extension",
		id: manifest.id,
		version: manifest.version,
		digest,
		compatRange: manifest.compatibility?.pancode,
		envelope,
		extensionManifest: manifest,
		diagnostics: candidate.diagnostics,
	};
}

function extensionManifestProjection(
	manifest: Pick<PancodeExtensionManifest, "id" | "version" | "description">,
): PluginManifest {
	return {
		$schema: "",
		name: manifest.id,
		version: manifest.version,
		description: manifest.description,
		pancode: { manifestVersion: 1, kind: "extension", resources: {}, components: [] },
	};
}

/** One manifest reader for inspection and validation: picks `plugin.json` or `pancode-extension.yaml` by the file found. */
export function readPackageManifest(root: string): PluginCandidate {
	if (existsSync(path.join(root, "plugin.json"))) return readPluginManifest(root);
	const candidate = loadManifestFromRoot(root);
	if (candidate.manifestPath === undefined && !candidate.manifest)
		return {
			path: root,
			valid: false,
			diagnostics: [{ type: "error", message: "no plugin.json or pancode-extension.yaml found", path: root }],
		};
	const { manifest, ...details } = candidate;
	return {
		...details,
		...(manifest ? { manifest: extensionManifestProjection(manifest) } : {}),
		...(candidate.valid ? { contentDigest: pluginContentDigest(root) } : {}),
	};
}

/** Read one scope's plugin install ledger with corrupt/invalid status preserved for drift and diagnostics. */
export function readPluginInstallState(scope: PluginScope, cwd = process.cwd()) {
	return readInstallState(PLUGIN_STATE, scope, cwd);
}

/** Throws only when the file itself cannot be read; an invalid record is left out and named in `invalid`. */
function readState(scope: PluginScope, cwd: string) {
	const read = readInstallState(PLUGIN_STATE, scope, cwd);
	if (read.status === "corrupt") throw new Error(read.message);
	return read;
}

const FOREIGN_FORMATS: ReadonlySet<string> = new Set(FOREIGN_PACKAGE_FORMATS);
/** Persisted provenance is validated on every read so a hand-edited record cannot invent an origin. */
function validOrigin(origin: unknown): boolean {
	if (!isRecord(origin) || typeof origin.source !== "string") return false;
	if (origin.commit !== undefined && (typeof origin.commit !== "string" || !/^[a-f0-9]{40}$/u.test(origin.commit)))
		return false;
	if (origin.kind === "catalog")
		return origin.index === "bundled" || origin.index === "remote" || origin.index === "operator";
	if (origin.index !== undefined) return false;
	const optional =
		(origin.marketplace === undefined || typeof origin.marketplace === "string") &&
		(origin.host === undefined || typeof origin.host === "string");
	switch (origin.kind) {
		case "local":
		case "github":
			return true;
		case "interop":
			return (
				typeof origin.host === "string" &&
				path.isAbsolute(origin.source) &&
				optional &&
				(origin.format === undefined || FOREIGN_FORMATS.has(String(origin.format)))
			);
		case "import":
			return (
				FOREIGN_FORMATS.has(String(origin.format)) &&
				optional &&
				((origin.transport === "local" && path.isAbsolute(origin.source)) ||
					(origin.transport === "github" && /^https:\/\/github\.com\//u.test(origin.source)))
			);
		default:
			return false;
	}
}

/** A writer refusal with a machine-readable reason; the message is what operators see. */
export class PluginWriterRefusal extends Error {
	constructor(
		readonly code: PluginDiagnosticCode,
		message: string,
		readonly changed?: {
			scope: PluginScope;
			id: string;
			fact: keyof PluginExpectedCopy;
			expected: unknown;
			observed: unknown;
		},
	) {
		super(message);
		this.name = "PluginWriterRefusal";
	}
}

/**
 * Hold one scope's cooperative `.mutation.lock` around `fn`. Non-blocking: a
 * held lock throws a `locked` refusal immediately, so two holders can never
 * deadlock. A composer that reviewed peer-scope facts holds the peer lock here
 * and lets the writer take its own; the same scope must never be nested.
 */
export function withPluginScopeLock<T>(scope: PluginScope, cwd: string, fn: () => T): T {
	assertManagedBase(PLUGIN_STATE, scope, cwd);
	if (scope === "user") pancodeConfigDir();
	const attempt = tryWithStateFileLockSync(path.join(pluginBaseDir(scope, cwd), ".mutation"), fn);
	if (!attempt.held) throw new PluginWriterRefusal("locked", "another plugin operation holds the installation lock");
	return attempt.value;
}

function withMutation(scope: PluginScope, cwd: string, work: () => PluginMutationResult): PluginMutationResult {
	try {
		return withPluginScopeLock(scope, cwd, work);
	} catch (error) {
		return {
			diagnostics: [
				{
					type: "error",
					message: error instanceof Error ? error.message : String(error),
					...(error instanceof PluginWriterRefusal ? { code: error.code } : {}),
					...(error instanceof PluginWriterRefusal && error.changed ? { changed: error.changed } : {}),
				},
			],
		};
	}
}

/** Observe the facts a plan reviews for one copy. Throws when that scope's state cannot be read. */
export function observePluginCopy(
	scope: PluginScope,
	id: string,
	cwd: string,
	kind?: HubEntryKind,
): PluginExpectedCopy {
	const { state } = readState(scope, cwd);
	const key = installStateKey(id, kind);
	const saved = state.installed[key];
	const target = path.join(packageBaseDir(kind, scope, cwd), id);
	let tree: string = "absent";
	if (lexists(target)) {
		try {
			tree = pluginContentDigest(target);
		} catch {
			tree = "unreadable";
		}
	}
	return {
		scope,
		id,
		...(kind === "extension" ? { namespace: "extension" as const } : {}),
		recorded: saved !== undefined,
		tree,
		enabled: !state.disabled.includes(key),
		...(saved ? { recordedDigest: saved.contentDigest, kind: saved.kind, trust: saved.trust, origin: saved.origin } : {}),
	};
}

/**
 * Recheck reviewed facts. Called inside the mutated scope's lock; peer-scope
 * facts are only as protected as the lock the composer holds for that scope.
 */
function assertExpectedState(expect: PluginExpectedState | undefined, cwd: string): void {
	for (const expected of expect?.copies ?? []) {
		let observed: PluginExpectedCopy;
		try {
			observed = observePluginCopy(expected.scope, expected.id, cwd, expected.namespace ?? expected.kind);
		} catch (error) {
			throw new PluginWriterRefusal(
				"stale_plan",
				`reviewed state for ${expected.scope}:${expected.id} is no longer readable: ${error instanceof Error ? error.message : String(error)}; review a fresh plan`,
			);
		}
		// A reviewed snapshot is complete: a fact that appears or disappears
		// (absent origin becoming foreign, trust or kind recorded later) is a
		// change, so compare the union of both key sets.
		const facts = new Set(
			expected.partial ? Object.keys(expected) : [...Object.keys(expected), ...Object.keys(observed)],
		) as Set<keyof PluginExpectedCopy>;
		for (const fact of facts) {
			if (fact === "scope" || fact === "id" || fact === "partial" || fact === "namespace") continue;
			const want = JSON.stringify(expected[fact] ?? null);
			const have = JSON.stringify(observed[fact] ?? null);
			if (want !== have)
				throw new PluginWriterRefusal(
					"stale_plan",
					`reviewed ${fact} changed for ${expected.scope}:${expected.id} (expected ${want}, observed ${have}); review a fresh plan`,
					{ scope: expected.scope, id: expected.id, fact, expected: expected[fact], observed: observed[fact] },
				);
		}
	}
}

/**
 * Plugin-format packages share one directory per scope, so their ids compete.
 * A standalone extension lives in its own directory and never competes with a
 * plugin of the same name.
 */
export function packageNamespace(kind: HubEntryKind | undefined): "extension" | "plugin" {
	return kind === "extension" ? "extension" : "plugin";
}

/**
 * The one precedence rule: valid, compatible copies compete and project wins.
 * A project copy the operator has not approved sits out, so it neither loads
 * nor shadows a user copy. Copies compete only inside their own namespace.
 */
function resolvePluginPrecedence(entries: InstalledPlugin[]): void {
	for (const entry of entries) {
		const winner = entries
			.filter(
				(peer) =>
					peer.id === entry.id &&
					packageNamespace(peer.kind) === packageNamespace(entry.kind) &&
					peer.valid &&
					peer.compatible &&
					!peer.trustBlocked,
			)
			.sort((a, b) => Number(a.scope === "project") - Number(b.scope === "project"))
			.at(-1);
		entry.effective = entry === winner;
		entry.loadable = entry.valid && entry.compatible && entry.enabled && entry.effective;
		delete entry.overriddenBy;
		if (winner && winner !== entry && !entry.trustBlocked) entry.overriddenBy = winner.scope;
	}
}

export interface PluginDependentBreak {
	ref: HubRequirementRef;
	scope: PluginScope;
	missing: HubRequirementRef[];
}

function unmetRequirementsOf(entry: InstalledPlugin, entries: ReadonlyArray<InstalledPlugin>): HubRequirementRef[] {
	return (entry.manifest?.pancode.requires ?? []).filter(
		(requirement) => !entries.some((peer) => peer.loadable && `${peer.kind ?? "plugin"}:${peer.id}` === requirement),
	);
}

/**
 * Project the effective set after exactly one disable or removal and report
 * enabled effective dependents that are satisfied now and would not be.
 * Pre-existing breakage is listed separately and never refuses.
 */
export function newlyBrokenDependents(
	entries: ReadonlyArray<InstalledPlugin>,
	mutation: { scope: PluginScope; id: string; operation: "disable" | "remove"; kind?: HubEntryKind },
): { newlyBroken: PluginDependentBreak[]; preexisting: PluginDependentBreak[]; effectiveAfter?: InstalledPlugin } {
	const namespace = packageNamespace(mutation.kind);
	const sameSlot = (entry: InstalledPlugin): boolean =>
		entry.id === mutation.id && entry.scope === mutation.scope && packageNamespace(entry.kind) === namespace;
	const before = entries.map((entry) => ({ ...entry }));
	resolvePluginPrecedence(before);
	const after = before
		.filter((entry) => !(mutation.operation === "remove" && sameSlot(entry)))
		.map((entry) => ({
			...entry,
			enabled: mutation.operation === "disable" && sameSlot(entry) ? false : entry.enabled,
		}));
	resolvePluginPrecedence(after);
	const newlyBroken: PluginDependentBreak[] = [];
	const preexisting: PluginDependentBreak[] = [];
	for (const entry of before) {
		if (sameSlot(entry)) continue;
		const later = after.find(
			(peer) =>
				peer.id === entry.id && peer.scope === entry.scope && packageNamespace(peer.kind) === packageNamespace(entry.kind),
		);
		if (!later?.loadable) continue;
		const missingBefore = entry.loadable ? unmetRequirementsOf(entry, before) : [];
		const missingAfter = unmetRequirementsOf(later, after);
		const ref: HubRequirementRef = `${entry.kind ?? "plugin"}:${entry.id}`;
		const fresh = missingAfter.filter((requirement) => !missingBefore.includes(requirement));
		if (fresh.length) newlyBroken.push({ ref, scope: entry.scope, missing: fresh });
		else if (missingAfter.length) preexisting.push({ ref, scope: entry.scope, missing: missingAfter });
	}
	const effectiveAfter = after.find(
		(entry) => entry.id === mutation.id && packageNamespace(entry.kind) === namespace && entry.effective,
	);
	return { newlyBroken, preexisting, ...(effectiveAfter ? { effectiveAfter } : {}) };
}

function refuseBrokenDependents(
	cwd: string,
	mutation: { scope: PluginScope; id: string; operation: "disable" | "remove" },
): void {
	const { newlyBroken } = newlyBrokenDependents(listInstalledPlugins(cwd, { all: true }), mutation);
	if (newlyBroken.length)
		throw new PluginWriterRefusal(
			"dependents",
			`${mutation.operation} of ${mutation.scope}:${mutation.id} would break ${newlyBroken
				.map((item) => `${item.scope}:${item.ref} (missing ${item.missing.join(", ")})`)
				.join("; ")}; disable or remove those dependents first`,
		);
}

function scopeEntries(scope: PluginScope, cwd: string, onlyId?: string): InstalledPlugin[] {
	const base = pluginBaseDir(scope, cwd);
	if (!existsSync(base)) return [];
	let names: string[];
	try {
		assertManagedBase(PLUGIN_STATE, scope, cwd);
		names = readdirSync(base)
			.sort()
			.filter((name) => isPluginId(name) && (onlyId === undefined || name === onlyId));
	} catch (error) {
		return [
			{
				id: `invalid-${scope}-plugin-root`,
				name: "Plugin installation directory",
				version: "0.0.0",
				description: "",
				scope,
				rootPath: base,
				manifestPath: pluginStatePath(scope, cwd),
				enabled: false,
				valid: false,
				compatible: true,
				effective: false,
				loadable: false,
				resources: {},
				diagnostics: [
					{
						type: "error",
						message: `plugin directory cannot be read: ${error instanceof Error ? error.message : String(error)}`,
						path: base,
					},
				],
			},
		];
	}
	const read = readInstallState(PLUGIN_STATE, scope, cwd);
	const { state } = read;
	const invalid = read.status === "corrupt" ? [] : read.invalid;
	const stateError = read.status === "corrupt" ? read.message : undefined;
	const entries: InstalledPlugin[] = [];
	const revoked = revokedHubDigests();
	for (const id of names) {
		const rootPath = path.join(base, id);
		const candidate = passPluginCandidate(rootPath, (root) => verifiedCandidate("plugin", root, readPluginManifest));
		const manifest = candidate.manifest;
		const diagnostics = [...candidate.diagnostics];
		const saved = state.installed[id];
		if (manifest && manifest.name !== id)
			diagnostics.push({
				type: "error",
				message: `installed directory ${id} does not match plugin identity ${manifest.name}`,
				path: rootPath,
			});
		if (stateError)
			diagnostics.push({
				type: "error",
				message: `plugin install state cannot be read: ${stateError}`,
				path: pluginStatePath(scope, cwd),
			});
		else if (!saved) {
			const refused = invalid.find((entry) => entry.id === id);
			diagnostics.push(
				refused
					? {
							type: "error",
							message: `install record installed.${id} is invalid (${refused.reason}), so the package is not loaded; run \`pancode doctor --fix\` to drop it, then \`pancode hub install ${refused.pack}\``,
							path: pluginStatePath(scope, cwd),
						}
					: {
							type: "error",
							message: "plugin is not recorded in install state; install it through pancode hub install",
							path: rootPath,
						},
			);
		} else if (candidate.contentDigest !== saved.contentDigest)
			diagnostics.push({
				type: "error",
				message: `installed plugin content drift detected (expected ${saved.contentDigest}, observed ${candidate.contentDigest ?? "unreadable"})`,
				path: rootPath,
			});
		const range = manifest?.pancode.compatibility?.pancode;
		const compatible = range === undefined || evaluatePancodeCompatibility(range).satisfied;
		if (!compatible)
			diagnostics.push({
				type: "error",
				message: `plugin requires PanCode ${range}`,
				path: candidate.manifestPath ?? rootPath,
			});
		const revokedDigest = saved?.contentDigest ?? candidate.contentDigest;
		const revocation = revokedDigest ? revoked.get(revokedDigest) : undefined;
		if (revocation) diagnostics.push({ type: "error", message: packRevokedMessage(id, revocation), path: rootPath });
		const valid =
			candidate.valid &&
			!stateError &&
			!!saved &&
			candidate.contentDigest === saved.contentDigest &&
			manifest?.name === id &&
			!revocation;
		entries.push({
			id,
			kind: saved?.kind ?? manifest?.pancode.kind ?? "plugin",
			trust: saved?.trust ?? "trusted",
			...(saved ? { origin: saved.origin } : {}),
			name: manifest?.name ?? id,
			version: manifest?.version ?? "0.0.0",
			description: manifest?.description ?? "",
			scope,
			rootPath,
			manifestPath: candidate.manifestPath ?? path.join(rootPath, "plugin.json"),
			enabled: !state.disabled.includes(id),
			valid,
			compatible,
			effective: false,
			loadable: false,
			resources: manifest?.pancode.resources ?? {},
			...(manifest ? { manifest } : {}),
			diagnostics,
			...(candidate.contentDigest ? { observedContentDigest: candidate.contentDigest } : {}),
			...(valid && candidate.manifestDigest && saved
				? {
						provenance: {
							id,
							scope,
							sourcePath: saved.source,
							canonicalRoot: realpathSync(rootPath),
							manifestDigest: candidate.manifestDigest,
							contentDigest: saved.contentDigest,
							installedAt: saved.installedAt,
						},
					}
				: {}),
		});
	}
	return entries;
}

/**
 * A project copy installs from the repository's own state, so its digest check
 * proves integrity and not consent. Workspace trust supplies the consent per
 * record: a copy the operator has not approved, enabled or disabled, neither
 * loads nor shadows a user copy, and user-scoped plugins are unaffected.
 */
function blockUntrustedProjectPlugins(entries: ReadonlyArray<InstalledPlugin>, cwd: string): void {
	const project = entries.filter((entry) => entry.scope === "project");
	if (project.length === 0) return;
	const trust = projectPackageTrust(cwd, "plugins");
	for (const entry of project) {
		if (trust.approvedIds.has(entry.id)) continue;
		entry.trustBlocked = true;
		// Under a trusted surface only a record nobody approved lands here, and a
		// disabled one is named too because it would otherwise shadow a user copy.
		if (entry.valid && entry.compatible && (entry.enabled || trust.verdict === "trusted")) {
			entry.diagnostics.push({
				type: "warning",
				message:
					trust.verdict === "trusted"
						? `project plugin ${entry.id} is not approved for this workspace, so it neither loads nor shadows a user copy; review it with /trust in a session, or pancode config trust plugins in a shell and then /reload hub`
						: "project plugins are not trusted for this workspace and are not loaded; review them with /trust in a session, or pancode config trust plugins in a shell and then /reload hub",
				path: pluginStatePath("project", cwd),
			});
		}
	}
}

function extensionAsInstalledPlugin(entry: InstalledExtension): InstalledPlugin {
	if (entry.scope === "dev") throw new Error(`dev extension ${entry.id} is not an installed package`);
	const { provenance, overriddenBy, ...rest } = entry;
	return {
		...rest,
		scope: entry.scope,
		...(provenance ? { provenance: { ...provenance, scope: entry.scope } } : {}),
		...(overriddenBy !== undefined && overriddenBy !== "dev" ? { overriddenBy } : {}),
		kind: "extension",
		resources: {},
		manifest: extensionManifestProjection(entry),
		trust: "trusted",
	};
}

/**
 * `id` reads only that plugin's copies. Precedence and workspace trust depend
 * on nothing but same-id peers and the scope, so its entries come out as in a
 * full listing while no other plugin tree is hashed.
 */
export function listInstalledPlugins(
	cwd = process.cwd(),
	options: PluginListOptions & { id?: string } = {},
): InstalledPlugin[] {
	const scopes: PluginScope[] = options.scope ? [options.scope] : ["user", "project"];
	const entries = scopes.flatMap((scope) => scopeEntries(scope, cwd, options.id));
	blockUntrustedProjectPlugins(entries, cwd);
	resolvePluginPrecedence(entries);
	return entries
		.filter((entry) => options.all || entry.effective || entry.trustBlocked || !entry.valid || !entry.compatible)
		.sort((a, b) => a.id.localeCompare(b.id) || a.scope.localeCompare(b.scope));
}

/** The one listing for plugins, skills, and extensions alike. */
export function listInstalledPackages(
	cwd = process.cwd(),
	options: PluginListOptions & { id?: string } = {},
): InstalledPlugin[] {
	const plugins = options.kind === "extension" ? [] : listInstalledPlugins(cwd, options);
	const extensions =
		options.kind && options.kind !== "extension"
			? []
			: passDerived(`hub-extensions\0${cwd}\0${JSON.stringify(options)}`, () =>
					listExtensionEntries(cwd, options)
						.filter((entry) => options.id === undefined || entry.id === options.id)
						.map(extensionAsInstalledPlugin),
				);
	return [...plugins, ...extensions];
}

/** Install a standalone extension through the one package writer and return its extension listing row. */
export function installExtension(sourcePath: string, options: ExtensionInstallOptions = {}): ExtensionInstallResult {
	const result = installPlugin(sourcePath, { ...options, expectedKind: "extension" });
	const cwd = options.cwd ?? process.cwd();
	const scope = options.scope ?? "user";
	const extension = result.diagnostics.some((diag) => diag.type === "error")
		? undefined
		: listExtensionEntries(cwd, { scope, all: true }).find((entry) => entry.id === result.plugin?.id);
	return {
		...(extension ? { extension } : {}),
		...(result.contentDigest ? { contentDigest: result.contentDigest } : {}),
		...(result.recovery ? { recovery: result.recovery } : {}),
		diagnostics: result.diagnostics,
	};
}

export function readPluginInstallRecord(id: string, options: PluginListOptions = {}): PluginInstallRecord | undefined {
	if (!isPackageId(id, options.kind)) return undefined;
	const cwd = options.cwd ?? process.cwd();
	const key = installStateKey(id, options.kind);
	if (options.scope) return readState(options.scope, cwd).state.installed[key];
	return readState("project", cwd).state.installed[key] ?? readState("user", cwd).state.installed[key];
}

function selectedScope(id: string, options: PluginListOptions): PluginScope {
	if (options.scope) return options.scope;
	const base = packageBaseDir(options.kind, "project", options.cwd);
	return lexists(path.join(base, id)) ? "project" : "user";
}

/** How many preserved copies of one package a scope keeps. */
const RECOVERY_COPIES_KEPT = 3;

/**
 * Keep only the newest preserved copies of one package. A recovery copy exists
 * because it held changes no pin could vouch for, so it is kept across runs, but
 * nothing else ever removes one and a package repaired over and over would pile
 * up full trees. Renaming a directory into place sets its ctime, which is why
 * that orders them: mtime still reads when the files last changed.
 */
function sweepRecoveryCopies(target: string): void {
	const base = path.dirname(target);
	const prefixes = ["removed", "backup"].map((purpose) => `.${path.basename(target)}.${purpose}-`);
	try {
		const copies = readdirSync(base)
			.filter((name) => prefixes.some((prefix) => name.startsWith(prefix)))
			.map((name) => ({ file: path.join(base, name), changed: lstatSync(path.join(base, name)).ctimeMs }))
			.sort((a, b) => b.changed - a.changed);
		for (const copy of copies.slice(RECOVERY_COPIES_KEPT)) rmSync(copy.file, { recursive: true, force: true });
	} catch {
		// The operation this follows has already committed; a copy left behind only costs disk.
	}
}

/** The other scope's record for `key`; an unreadable state contributes nothing here and fails its own reads. */
function readOtherScopeRecord(scope: PluginScope, cwd: string, key: string): PluginInstallRecord | undefined {
	try {
		return readState(scope, cwd).state.installed[key];
	} catch {
		return undefined;
	}
}

export function installPlugin(sourcePath: string, options: PluginInstallOptions = {}): PluginMutationResult {
	const cwd = options.cwd ?? process.cwd();
	const scope = options.scope ?? "user";
	const source = path.resolve(cwd, sourcePath);
	const prepared = readPackageSource(source, options.expectedKind);
	if (!prepared.ok) return { diagnostics: prepared.diagnostics };
	const { kind, id, version, digest, compatRange, envelope } = prepared;
	const isExtension = kind === "extension";
	const noun = isExtension ? "extension" : "plugin";
	if (compatRange && !evaluatePancodeCompatibility(compatRange).satisfied)
		return { diagnostics: [{ type: "error", message: `${noun} requires PanCode ${compatRange}` }] };
	if (
		(options.expectedKind !== undefined && options.expectedKind !== kind) ||
		(options.expectedDigest !== undefined && options.expectedDigest !== digest) ||
		(options.expectedId !== undefined && options.expectedId !== id) ||
		(options.expectedVersion !== undefined && options.expectedVersion !== version)
	)
		return {
			diagnostics: [{ type: "error", message: `${noun} source does not match the pinned digest, identity, or version` }],
		};
	if (
		isExtension &&
		options.expectedEnvelopeDigest !== undefined &&
		(options.expectedEnvelopeDigest ?? undefined) !== envelope
	)
		return {
			diagnostics: [
				{ type: "error", message: "extension capability envelope differs from the one reviewed; review a fresh plan" },
			],
		};
	const preRevocation = revokedHubDigests().get(digest);
	if (preRevocation) return { diagnostics: [{ type: "error", message: packRevokedMessage(id, preRevocation) }] };
	const resolvedBase = packageBaseDir(kind, scope, cwd);
	const target = path.join(resolvedBase, id);
	// Copying a source into its own descendant grows recursively; replacing an
	// ancestor would erase the source. Neither is a meaningful install.
	if (
		isSameOrDescendant(canonicalizeExistingPath(resolvedBase), canonicalizeExistingPath(source)) ||
		isSameOrDescendant(canonicalizeExistingPath(source), canonicalizeExistingPath(target))
	)
		return { diagnostics: [{ type: "error", message: `${noun} source overlaps its managed installation destination` }] };
	const stateKey = installStateKey(id, kind);
	return withMutation(scope, cwd, () => {
		assertPackageBase(kind, scope, cwd);
		const { state, bytes, invalid } = readState(scope, cwd);
		assertExpectedState(options.expect, cwd);
		const previous = state.installed[stateKey];
		const previouslyInstalled = previous !== undefined;
		const previousDigest = previous?.contentDigest;
		const previousOrigin = previous?.origin;
		if (!isExtension && isForeignPluginOrigin(previousOrigin)) {
			const reviewed = options.expect?.copies.find((copy) => copy.scope === scope && copy.id === id);
			if (
				!options.force ||
				!reviewed ||
				reviewed.partial ||
				reviewed.tree !== previousDigest ||
				previousOrigin?.kind !== "interop" ||
				!isDeepStrictEqual(options.origin, previousOrigin) ||
				options.trust !== reviewed.trust ||
				!options.expectedDigest
			)
				throw new Error("Imported packs require a fresh review of the original source and the installed copy.");
		}
		if (!isExtension) {
			const previousKind = previous?.kind ?? readPluginManifest(target).manifest?.pancode.kind;
			if (previousKind && previousKind !== kind)
				throw new Error("pack kind cannot change during replacement; remove it explicitly first");
		}
		const origin = options.origin ?? { kind: "local" as const, source };
		const publisher = options.publisher ?? derivedPublisher(origin.source);
		const collision = publisherCollision(
			id,
			publisher,
			(["user", "project"] as const).flatMap((other) => {
				const copy = other === scope ? state.installed[stateKey] : readOtherScopeRecord(other, cwd, stateKey);
				return copy && packageNamespace(copy.kind) === packageNamespace(kind)
					? [{ scope: other, publisher: copy.publisher }]
					: [];
			}),
		);
		if (collision) throw new Error(collision);
		if (lexists(target) && previouslyInstalled && !options.force)
			throw new Error(`${noun} ${id} is already installed; use --force to replace it`);
		if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink())
			throw new Error(`installed ${noun} root must not be a symbolic link`);
		const staging = uniqueSibling(target, "install");
		const backup = uniqueSibling(target, "backup");
		let moved = false;
		let published = false;
		let writtenStateBytes: string | undefined;
		let preserveBackup = false;
		if (lexists(target)) {
			try {
				preserveBackup = pluginContentDigest(target) !== previousDigest;
			} catch {
				preserveBackup = true;
			}
		}
		try {
			makeDirectorySync(resolvedBase);
			cpSync(source, staging, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
			const staged = readPackageSource(staging, kind);
			if (!staged.ok) {
				const reasons = staged.diagnostics.map((diagnostic) => diagnostic.message).join("; ");
				throw new Error(`staged ${noun} is invalid${reasons ? `: ${reasons}` : ""}`);
			}
			if (
				staged.kind !== kind ||
				staged.id !== id ||
				staged.version !== version ||
				staged.digest !== digest ||
				staged.envelope !== envelope
			)
				throw new Error(`staged ${noun} differs from the verified source tree`);
			if (pluginContentDigest(source) !== digest) throw new Error(`${noun} source changed while staging`);
			// Recheck revocations under the mutation lock immediately before replacing target or writing install state.
			const commitRevocation = revokedHubDigests().get(digest);
			if (commitRevocation) throw new Error(packRevokedMessage(id, commitRevocation));
			assertUnchangedInstallState(PLUGIN_STATE, scope, cwd, bytes);
			if (lexists(target)) {
				renameSync(target, backup);
				moved = true;
			}
			renameSync(staging, target);
			published = true;
			if (pluginContentDigest(target) !== digest) throw new Error(`${noun} changed during publication`);
			// An import is always foreign. Interop adoption decides per source: the operator's own home installs
			// trusted on their reviewed approval, a project directory stays foreign (interop adoptedPackageTrust).
			const trust = isExtension
				? "trusted"
				: origin.kind === "interop"
					? (options.trust ?? "foreign")
					: isForeignPluginOrigin(origin)
						? "foreign"
						: (options.trust ?? previous?.trust ?? "trusted");
			const requiredBy = isExtension ? undefined : (options.requiredBy ?? previous?.requiredBy);
			const egressPresetsAdded = isExtension ? undefined : previous?.egressPresetsAdded;
			// An assigned model stays while the extension still declares a model service: each call checks its route again.
			const assignedServices =
				isExtension && staged.extensionManifest?.runtimeV2?.services?.model ? previous?.services : undefined;
			const recordedSource = options.source ?? origin.source;
			state.installed[stateKey] = {
				kind,
				// Unchanged content keeps its date, so an update that changes nothing keeps the trust of the plugin's servers.
				installedAt: previous?.contentDigest === digest ? previous.installedAt : new Date().toISOString(),
				source: recordedSource,
				origin,
				contentDigest: digest,
				trust,
				publisher,
				...(envelope ? { envelopeDigest: envelope } : {}),
				...(assignedServices ? { services: assignedServices } : {}),
				...(requiredBy?.length ? { requiredBy } : {}),
				...(egressPresetsAdded?.length ? { egressPresetsAdded } : {}),
			};
			if (!previouslyInstalled) state.disabled = state.disabled.filter((entry) => entry !== stateKey);
			writtenStateBytes = writeInstallState(PLUGIN_STATE, scope, cwd, state, bytes, invalid);
			recordLifecycleReceipt(
				{
					operation: previouslyInstalled ? "update" : "install",
					kind,
					id,
					version: version ?? null,
					contentDigest: digest,
					envelopeDigest: envelope ?? null,
					scope,
					source: recordedSource,
				},
				options.lifecycle,
				{ required: true },
			);
		} catch (error) {
			rmSync(staging, { recursive: true, force: true });
			if (writtenStateBytes !== undefined) restoreInstallState(PLUGIN_STATE, scope, cwd, bytes, writtenStateBytes);
			if (published && lexists(target)) {
				// Preserve concurrent changes instead of deleting someone else's work.
				let unchanged = false;
				try {
					unchanged = pluginContentDigest(target) === digest;
				} catch {
					/* Preserve unreadable replacement. */
				}
				if (!unchanged)
					return {
						recovery: { ...(moved ? { packageBackup: backup } : {}) },
						diagnostics: [
							{
								type: "error",
								message: `${noun} installation failed and changed content was preserved: ${String(error)}`,
								path: target,
							},
						],
					};
				rmSync(target, { recursive: true, force: true });
			}
			if (moved) renameSync(backup, target);
			throw error;
		}
		if (moved && !preserveBackup) preserveBackup = retainRecovery(backup, previousDigest);
		if (moved && preserveBackup) sweepRecoveryCopies(target);
		const plugin = isExtension
			? listInstalledPackages(cwd, { scope, all: true, kind: "extension", id }).find((entry) => entry.id === id)
			: listInstalledPlugins(cwd, { scope, all: true }).find((entry) => entry.id === id);
		const diagnostics = isExtension
			? [
					...prepared.diagnostics,
					...(moved && preserveBackup
						? [
								{
									type: "warning" as const,
									message: "previous extension files that differed from the install record were preserved",
									path: backup,
								},
							]
						: []),
				]
			: (plugin?.diagnostics ?? []);
		return {
			...(plugin ? { plugin } : {}),
			contentDigest: digest,
			...(moved && preserveBackup ? { recovery: { packageBackup: backup } } : {}),
			diagnostics,
		};
	});
}

function setEnabled(id: string, enabled: boolean, options: PluginMutationOptions): PluginMutationResult {
	const isExtension = options.kind === "extension";
	const noun = isExtension ? "extension" : "plugin";
	if (!isPackageId(id, options.kind)) return { diagnostics: [{ type: "error", message: `invalid ${noun} id` }] };
	const cwd = options.cwd ?? process.cwd();
	const scope = selectedScope(id, options);
	const stateKey = installStateKey(id, options.kind);
	return withMutation(scope, cwd, () => {
		assertPackageBase(options.kind, scope, cwd);
		const { state, bytes, invalid } = readState(scope, cwd);
		assertExpectedState(options.expect, cwd);
		const target = path.join(packageBaseDir(options.kind, scope, cwd), id);
		let version: string | null = null;
		let kind: HubEntryKind = options.kind ?? "plugin";
		if (isExtension) {
			if (!lexists(target) || !state.installed[stateKey]) throw new Error(`extension ${id} is not installed`);
			const saved = state.installed[stateKey];
			const checked = readPackageSource(target, "extension");
			const compat = checked.ok && (!checked.compatRange || evaluatePancodeCompatibility(checked.compatRange).satisfied);
			const revoked = revokedHubDigests().has(saved.contentDigest);
			const valid =
				checked.ok &&
				checked.id === id &&
				checked.digest === saved.contentDigest &&
				checked.envelope === saved.envelopeDigest &&
				!revoked;
			if (enabled && (!valid || !compat)) throw new Error(`extension ${id} cannot be enabled`);
			version = checked.ok ? (checked.version ?? null) : null;
		} else {
			const plugin = listInstalledPlugins(cwd, { scope, all: true }).find((entry) => entry.id === id);
			if (!plugin) throw new Error(`plugin ${id} is not installed`);
			if (enabled && (!plugin.valid || !plugin.compatible))
				throw new Error(`plugin ${id} cannot be enabled: ${plugin.diagnostics.map((entry) => entry.message).join("; ")}`);
			if (!enabled && plugin.enabled) refuseBrokenDependents(cwd, { scope, id, operation: "disable" });
			version = plugin.version;
			kind = plugin.kind ?? "plugin";
		}
		state.disabled = state.disabled.filter((value) => value !== stateKey);
		if (!enabled) state.disabled.push(stateKey);
		writeInstallState(PLUGIN_STATE, scope, cwd, state, bytes, invalid);
		const updated = isExtension
			? undefined
			: listInstalledPlugins(cwd, { scope, all: true }).find((entry) => entry.id === id);
		const saved = state.installed[stateKey];
		recordLifecycleReceipt(
			{
				operation: enabled ? "enable" : "disable",
				kind,
				id,
				version,
				contentDigest: saved?.contentDigest ?? null,
				envelopeDigest: saved?.envelopeDigest ?? null,
				scope,
				source: saved?.source ?? target,
			},
			options.lifecycle,
		);
		return { ...(updated ? { plugin: updated } : {}), diagnostics: [] };
	});
}

export function enablePlugin(id: string, options: PluginMutationOptions = {}): PluginMutationResult {
	return setEnabled(id, true, options);
}
export function disablePlugin(id: string, options: PluginMutationOptions = {}): PluginMutationResult {
	return setEnabled(id, false, options);
}

/**
 * Record, or with null clear, the model the operator assigned to an installed extension's model service.
 * The caller resolved `endpoint` from the route the assignment names at this moment.
 */
export function assignExtensionModel(
	id: string,
	assignment: Omit<ExtensionModelAssignment, "assignedAt"> | null,
	options: PluginMutationOptions = {},
): PluginMutationResult {
	if (!isExtensionId(id)) return { diagnostics: [{ type: "error", message: "invalid extension id" }] };
	const cwd = options.cwd ?? process.cwd();
	const scope = selectedScope(id, { ...options, kind: "extension" });
	const stateKey = installStateKey(id, "extension");
	return withMutation(scope, cwd, () => {
		assertPackageBase("extension", scope, cwd);
		const { state, bytes, invalid } = readState(scope, cwd);
		const record = state.installed[stateKey];
		if (!record) throw new Error(`extension ${id} has no install record`);
		const target = path.join(extensionBaseDir(scope, cwd), id);
		if (assignment !== null && !loadManifestFromRoot(target).manifest?.runtimeV2?.services?.model)
			throw new Error(`extension ${id} declares no runtime.services.model`);
		const { services: _services, ...rest } = record;
		state.installed[stateKey] =
			assignment === null
				? rest
				: { ...rest, services: { model: { ...assignment, assignedAt: new Date().toISOString() } } };
		writeInstallState(PLUGIN_STATE, scope, cwd, state, bytes, invalid);
		return { diagnostics: [] };
	});
}

/**
 * Record which egress presets PanCode added to user settings for an installed
 * pack so disable and remove know which presets belong to the pack rather than
 * the operator. An empty list removes the field from the install record.
 */
export function recordPluginEgressPresetsAdded(
	id: string,
	scope: PluginScope,
	presets: ReadonlyArray<EgressPresetName>,
	cwd = process.cwd(),
): void {
	if (!isPluginId(id)) return;
	const unique = [...new Set(presets)];
	withPluginScopeLock(scope, cwd, () => {
		const { state, bytes, invalid } = readState(scope, cwd);
		const record = state.installed[id];
		if (!record) return;
		const next = { ...record };
		if (unique.length > 0) next.egressPresetsAdded = unique;
		else delete next.egressPresetsAdded;
		state.installed[id] = next;
		writeInstallState(PLUGIN_STATE, scope, cwd, state, bytes, invalid);
	});
}

export function removePlugin(id: string, options: PluginMutationOptions = {}): PluginMutationResult {
	const isExtension = options.kind === "extension";
	const noun = isExtension ? "extension" : "plugin";
	if (!isPackageId(id, options.kind)) return { diagnostics: [{ type: "error", message: `invalid ${noun} id` }] };
	const cwd = options.cwd ?? process.cwd();
	const scope = selectedScope(id, options);
	const stateKey = installStateKey(id, options.kind);
	const projectBase = scope === "project" ? pluginBaseDir(scope, cwd) : undefined;
	const projectExtBase = scope === "project" && isExtension ? extensionBaseDir(scope, cwd) : undefined;
	let pruneEmptyProjectDir = false;
	const result = withMutation(scope, cwd, () => {
		assertPackageBase(options.kind, scope, cwd);
		const { state, bytes, invalid } = readState(scope, cwd);
		assertExpectedState(options.expect, cwd);
		const target = path.join(packageBaseDir(options.kind, scope, cwd), id);
		if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink())
			throw new Error(`installed ${noun} root must not be a symbolic link`);
		const kept = invalid.filter((entry) => entry.id !== stateKey);
		const saved = state.installed[stateKey];
		const previousDigest = saved?.contentDigest;
		const receiptIdentity = {
			operation: "remove" as const,
			kind: saved?.kind ?? options.kind ?? "plugin",
			id,
			version: isExtension
				? (loadManifestFromRoot(target).manifest?.version ?? null)
				: (readPluginManifest(target).manifest?.version ?? null),
			contentDigest: previousDigest ?? null,
			envelopeDigest: saved?.envelopeDigest ?? null,
			scope,
			source: saved?.source ?? target,
		};
		if (!lexists(target) && !saved && kept.length === invalid.length) throw new Error(`${noun} ${id} is not installed`);
		if (!isExtension) refuseBrokenDependents(cwd, { scope, id, operation: "remove" });
		const backup = uniqueSibling(target, "removed");
		const moved = lexists(target);
		let preserve = false;
		if (moved) {
			try {
				preserve = pluginContentDigest(target) !== previousDigest;
			} catch {
				preserve = true;
			}
			renameSync(target, backup);
		}
		try {
			delete state.installed[stateKey];
			state.disabled = state.disabled.filter((value) => value !== stateKey);
			writeInstallState(PLUGIN_STATE, scope, cwd, state, bytes, kept);
		} catch (error) {
			if (moved) renameSync(backup, target);
			throw error;
		}
		if (moved && !preserve) preserve = retainRecovery(backup, previousDigest);
		if (moved && preserve) sweepRecoveryCopies(target);
		if (
			scope === "project" &&
			!preserve &&
			Object.keys(state.installed).length === 0 &&
			state.disabled.length === 0 &&
			kept.length === 0
		) {
			try {
				unlinkSync(pluginStatePath(scope, cwd));
				pruneEmptyProjectDir = true;
			} catch {
				// Best-effort cleanup of empty project install state.
			}
		}
		const diagnostics: PluginDiagnostic[] = preserve
			? [
					{
						type: "warning",
						message: `removed ${noun} contained changed or unverified files; preserved recovery copy`,
						path: backup,
					},
				]
			: [];
		if (!isExtension) {
			const dataDir = pluginDataDir(scope, target);
			try {
				rmSync(dataDir, { recursive: true, force: true });
			} catch (error) {
				diagnostics.push({
					type: "warning",
					message: `the plugin's data directory was not removed: ${error instanceof Error ? error.message : String(error)}`,
					path: dataDir,
				});
			}
		}
		recordLifecycleReceipt(receiptIdentity, options.lifecycle);
		return {
			removed: { id, scope, path: target },
			...(preserve ? { recovery: { packageBackup: backup } } : {}),
			diagnostics,
		};
	});
	if (projectExtBase !== undefined) {
		try {
			rmdirSync(projectExtBase);
		} catch {
			// Directory still holds another extension or recovery copy.
		}
	}
	if (pruneEmptyProjectDir && projectBase !== undefined) {
		try {
			rmdirSync(projectBase);
		} catch {
			// Directory still holds another entry (e.g. a recovery backup).
		}
		pruneGeneratedProjectDir(projectRootFromPackageBase(projectBase));
	}
	return result;
}

/** Doctor's read of one scope's install records, or null when that scope has no state file. Throws when the file is unreadable. */
export function auditPluginInstallRecords(scope: PluginScope, cwd = process.cwd()): InstallRecordReport | null {
	return auditInstallRecords(PLUGIN_STATE, scope, cwd);
}

/**
 * `doctor --fix`: drop every invalid record from one scope's state file. A
 * package directory whose bytes hash to the record's contentDigest goes with
 * it; any other directory moves to a recovery copy beside it, as `hub remove`
 * does, so the reinstall path is free and no unmatched byte is deleted.
 */
export function repairPluginInstallRecords(scope: PluginScope, cwd = process.cwd()): InstallRecordReport | null {
	const precheck = readInstallState(PLUGIN_STATE, scope, cwd);
	if (precheck.status === "absent") return null;
	if (precheck.status === "corrupt") throw new Error(precheck.message);
	const file = pluginStatePath(scope, cwd);
	return withPluginScopeLock(scope, cwd, () => {
		const read = readState(scope, cwd);
		if (read.status === "absent") return null;
		const { state, bytes, invalid } = read;
		const moves: Array<{ from: string; to: string }> = [];
		const dropped = invalid.map(({ id: key, pack, reason, raw }): DroppedInstallRecord => {
			const parsed = parseInstallStateKey(key);
			const root = path.join(packageBaseDir(parsed.kind, scope, cwd), parsed.id);
			if (!isInstallStateKey(key) || !lexists(root)) return { id: key, pack, reason };
			if (lstatSync(root).isSymbolicLink()) return { id: key, pack, reason, kept: root };
			let owned = false;
			try {
				owned = isRecord(raw) && pluginContentDigest(root) === raw.contentDigest;
			} catch {
				// Bytes that cannot be hashed cannot be matched to the record, so they are preserved.
			}
			if (owned) return { id: key, pack, reason, removed: root };
			const preserved = uniqueSibling(root, "removed");
			moves.push({ from: root, to: preserved });
			return { id: key, pack, reason, preserved };
		});
		if (invalid.length > 0) {
			try {
				for (const move of moves) renameSync(move.from, move.to);
				const gone = new Set(dropped.flatMap((entry) => (entry.kept ? [] : [entry.id])));
				state.disabled = state.disabled.filter((id) => !gone.has(id));
				writeInstallState(PLUGIN_STATE, scope, cwd, state, bytes, []);
			} catch (error) {
				for (const move of moves) if (existsSync(move.to)) renameSync(move.to, move.from);
				throw error;
			}
		}
		for (const entry of dropped) if (entry.removed) rmSync(entry.removed, { recursive: true, force: true });
		for (const move of moves) sweepRecoveryCopies(move.from);
		return { path: file, valid: Object.keys(state.installed).length, invalid: [], dropped };
	});
}

export type PackageHoldKind = "text" | "code" | "servers" | "network";

/** What one project-installed plugin or extension holds, read from its manifest without executing code. */
export function projectPackageHolds(
	workspaceRoot: string,
	entry: { id: string; kind?: string | null },
): PackageHoldKind[] | null {
	const parsed = parseInstallStateKey(entry.id);
	const isExt = parsed.kind === "extension" || entry.kind === "extension";
	if (!isPackageId(parsed.id, isExt ? "extension" : "plugin")) return null;
	const root = path.join(workspaceRoot, ".pancode", isExt ? "extensions" : "plugins", parsed.id);
	try {
		const stat = lstatSync(root);
		if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
	} catch {
		return null;
	}
	const holds: PackageHoldKind[] = [];
	if (isExt) {
		const manifest = loadManifestFromRoot(root).manifest;
		if (!manifest) return null;
		if (manifest.runtimeV2 || manifest.capabilities || lexists(path.join(root, "hooks.yaml"))) holds.push("code");
		if (manifest.runtimeV2?.permissions.net) holds.push("network");
		return holds;
	}
	const manifest = readPluginManifest(root).manifest;
	if (!manifest) return null;
	const hasTextResources = Object.values(manifest.pancode.resources).some((value) => Boolean(value));
	const hasTextComponents = manifest.pancode.components.some((c) => c.kind !== "script" && c.kind !== "tool");
	if (hasTextResources || hasTextComponents || lexists(path.join(root, "SKILL.md"))) holds.push("text");
	if (manifest.pancode.components.some((c) => c.kind === "script" || c.kind === "tool")) holds.push("code");
	let remoteMcp = false;
	const mcpPath = path.join(root, "mcp.json");
	try {
		const mcpStat = lstatSync(mcpPath);
		if (mcpStat.isFile() && !mcpStat.isSymbolicLink()) {
			const parsedMcp = JSON.parse(readFileSync(mcpPath, "utf8")) as unknown;
			const servers = isRecord(parsedMcp) && isRecord(parsedMcp.mcpServers) ? Object.values(parsedMcp.mcpServers) : [];
			if (servers.length > 0) holds.push("servers");
			remoteMcp = servers.some((server) => isRecord(server) && typeof server.url === "string" && server.url.length > 0);
		}
	} catch {
		// Unreadable or absent mcp.json declares no servers here.
	}
	if ((manifest.pancode.egressPresets?.length ?? 0) > 0 || remoteMcp) holds.push("network");
	return holds;
}
