// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { cpSync, existsSync, lstatSync, readdirSync, renameSync, rmdirSync, rmSync, unlinkSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { recordLifecycleReceipt } from "../../core/hub-receipts.js";
import { packRevokedMessage, revokedHubDigests } from "../../core/hub-revocations.js";
import { makeDirectorySync } from "../../core/make-directory.js";
import { derivedPublisher, publisherCollision } from "../../core/package-publisher.js";
import { canonicalizeExistingPath } from "../../core/path-canonical.js";
import { isSameOrDescendant } from "../../core/path-containment.js";
import { isPluginId } from "../../core/plugin-id.js";
import { projectRootFromPackageBase, pruneGeneratedProjectDir } from "../../core/project-ignore-prune.js";
import type { EgressPresetName } from "../../core/sandbox/types.js";
import { tryWithStateFileLockSync } from "../../core/state-file-lock.js";
import { isRecord } from "../../core/type-guards.js";
import { pancodeConfigDir } from "../../core/xdg.js";
import type { ExtensionInstallOptions, ExtensionInstallResult, ExtensionModelAssignment } from "../extensions/types.js";
import { evaluatePancodeCompatibility } from "./compatibility.js";
import { readPluginManifest } from "./discovery.js";
import { isExtensionId, loadManifestFromRoot } from "./extension-discovery.js";
import type { HubEntryKind } from "./hub-types.js";
import {
	assertPackageBase,
	assertUnchangedInstallState,
	type DroppedInstallRecord,
	type InstallRecordReport,
	installStateKey,
	isInstallStateKey,
	isPackageId,
	lexists,
	parseInstallStateKey,
	pluginStatePath,
	readPluginInstallState,
	readState,
	restoreInstallState,
	retainRecovery,
	uniqueSibling,
	writeInstallState,
} from "./install-store.js";
import { pluginContentDigest } from "./integrity.js";
import {
	listInstalledPackages,
	listInstalledPlugins,
	newlyBrokenDependents,
	packageNamespace,
	readPackageSource,
} from "./listing.js";
import { extensionBaseDir, packageBaseDir, pluginBaseDir, pluginDataDir } from "./paths.js";
import type {
	PluginDiagnostic,
	PluginDiagnosticCode,
	PluginExpectedCopy,
	PluginExpectedState,
	PluginInstallOptions,
	PluginInstallRecord,
	PluginListOptions,
	PluginMutationOptions,
	PluginMutationResult,
	PluginScope,
} from "./types.js";
import { isForeignPluginOrigin } from "./types.js";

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

/** Non-blocking scope mutation lock (`plugins/.mutation.lock`); a held lock throws `locked` immediately. */
export function withPluginScopeLock<T>(scope: PluginScope, cwd: string, fn: () => T): T {
	assertPackageBase("plugin", scope, cwd);
	if (scope === "user") pancodeConfigDir();
	const attempt = tryWithStateFileLockSync(path.join(pluginBaseDir(scope, cwd), ".mutation"), fn);
	if (!attempt.held) throw new PluginWriterRefusal("locked", "another plugin operation holds the installation lock");
	return attempt.value;
}

function withMutation(scope: PluginScope, cwd: string, work: () => PluginMutationResult): PluginMutationResult {
	try {
		return withPluginScopeLock(scope, cwd, work);
	} catch (error) {
		const refusal = error instanceof PluginWriterRefusal ? error : undefined;
		return {
			diagnostics: [
				{
					type: "error",
					message: error instanceof Error ? error.message : String(error),
					...(refusal ? { code: refusal.code, ...(refusal.changed ? { changed: refusal.changed } : {}) } : {}),
				},
			],
		};
	}
}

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
	let tree = "absent";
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

function refuseBrokenDependents(
	cwd: string,
	mutation: { scope: PluginScope; id: string; operation: "disable" | "remove" },
): void {
	const { newlyBroken } = newlyBrokenDependents(listInstalledPlugins(cwd, { all: true }), mutation);
	if (newlyBroken.length)
		throw new PluginWriterRefusal(
			"dependents",
			`${mutation.operation} of ${mutation.scope}:${mutation.id} would break ${newlyBroken.map((i) => `${i.scope}:${i.ref} (missing ${i.missing.join(", ")})`).join("; ")}; disable or remove those dependents first`,
		);
}

export function installExtension(sourcePath: string, options: ExtensionInstallOptions = {}): ExtensionInstallResult {
	const { plugin, ...rest } = installPlugin(sourcePath, { ...options, expectedKind: "extension" });
	return { ...rest, ...(plugin?.extension ? { extension: plugin.extension } : {}) };
}

export function readPluginInstallRecord(id: string, options: PluginListOptions = {}): PluginInstallRecord | undefined {
	if (!isPackageId(id, options.kind)) return undefined;
	const cwd = options.cwd ?? process.cwd();
	const key = installStateKey(id, options.kind);
	if (options.scope) return readState(options.scope, cwd).state.installed[key];
	return readState("project", cwd).state.installed[key] ?? readState("user", cwd).state.installed[key];
}

function selectedScope(id: string, options: PluginListOptions): PluginScope {
	return (
		options.scope ?? (lexists(path.join(packageBaseDir(options.kind, "project", options.cwd), id)) ? "project" : "user")
	);
}

function sweepRecoveryCopies(target: string): void {
	const base = path.dirname(target);
	const prefixes = ["removed", "backup"].map((p) => `.${path.basename(target)}.${p}-`);
	try {
		const copies = readdirSync(base)
			.filter((name) => prefixes.some((p) => name.startsWith(p)))
			.map((name) => ({ file: path.join(base, name), changed: lstatSync(path.join(base, name)).ctimeMs }))
			.sort((a, b) => b.changed - a.changed);
		for (const copy of copies.slice(3)) rmSync(copy.file, { recursive: true, force: true });
	} catch {
		// Committed already; leftover recovery copies only cost disk.
	}
}

function readOtherScopeRecord(scope: PluginScope, cwd: string, key: string): PluginInstallRecord | undefined {
	try {
		return readState(scope, cwd).state.installed[key];
	} catch {
		return undefined;
	}
}

function isDrifted(target: string, expectedDigest: string | undefined): boolean {
	try {
		return pluginContentDigest(target) !== expectedDigest;
	} catch {
		return true; // Unreadable bytes cannot be proven to match their record.
	}
}
const errResult = (message: string, at?: string): PluginMutationResult => ({
	diagnostics: [{ type: "error", message, ...(at ? { path: at } : {}) }],
});
function settleRecovery(
	target: string,
	backup: string,
	previousDigest: string | undefined,
	preserve: boolean,
): boolean {
	const kept = preserve || retainRecovery(backup, previousDigest);
	if (kept) sweepRecoveryCopies(target);
	return kept;
}
function tryRmdir(dir: string): void {
	try {
		rmdirSync(dir);
	} catch {
		// Directory still holds another entry (e.g. a recovery backup).
	}
}

function emitReceipt(
	operation: "install" | "update" | "enable" | "disable" | "remove",
	kind: HubEntryKind,
	id: string,
	version: string | null,
	contentDigest: string | null,
	envelopeDigest: string | null,
	scope: PluginScope,
	source: string,
	lifecycle: PluginMutationOptions["lifecycle"],
	required = false,
): void {
	recordLifecycleReceipt(
		{ operation, kind, id, version, contentDigest, envelopeDigest, scope, source },
		lifecycle,
		required ? { required: true } : undefined,
	);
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
	const preRevocation = revokedHubDigests().get(digest);
	const resolvedBase = packageBaseDir(kind, scope, cwd);
	const target = path.join(resolvedBase, id);
	const preRefusal =
		compatRange && !evaluatePancodeCompatibility(compatRange).satisfied
			? `${noun} requires PanCode ${compatRange}`
			: (options.expectedKind !== undefined && options.expectedKind !== kind) ||
					(options.expectedDigest !== undefined && options.expectedDigest !== digest) ||
					(options.expectedId !== undefined && options.expectedId !== id) ||
					(options.expectedVersion !== undefined && options.expectedVersion !== version)
				? `${noun} source does not match the pinned digest, identity, or version`
				: isExtension &&
						options.expectedEnvelopeDigest !== undefined &&
						(options.expectedEnvelopeDigest ?? undefined) !== envelope
					? "extension capability envelope differs from the one reviewed; review a fresh plan"
					: preRevocation
						? packRevokedMessage(id, preRevocation)
						: isSameOrDescendant(canonicalizeExistingPath(resolvedBase), canonicalizeExistingPath(source)) ||
								isSameOrDescendant(canonicalizeExistingPath(source), canonicalizeExistingPath(target))
							? `${noun} source overlaps its managed installation destination`
							: null;
	if (preRefusal) return errResult(preRefusal);
	const stateKey = installStateKey(id, kind);
	return withMutation(scope, cwd, () => {
		assertPackageBase(kind, scope, cwd);
		const { state, bytes, invalid } = readState(scope, cwd);
		assertExpectedState(options.expect, cwd);
		const previous = state.installed[stateKey];
		if (!isExtension && isForeignPluginOrigin(previous?.origin)) {
			const reviewed = options.expect?.copies.find((copy) => copy.scope === scope && copy.id === id);
			if (
				!options.force ||
				!reviewed ||
				reviewed.partial ||
				reviewed.tree !== previous?.contentDigest ||
				previous?.origin.kind !== "interop" ||
				!isDeepStrictEqual(options.origin, previous.origin) ||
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
		if (lexists(target) && previous && !options.force)
			throw new Error(`${noun} ${id} is already installed; use --force to replace it`);
		if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink())
			throw new Error(`installed ${noun} root must not be a symbolic link`);
		const staging = uniqueSibling(target, "install");
		const backup = uniqueSibling(target, "backup");
		let moved = false;
		let published = false;
		let writtenStateBytes: string | undefined;
		let preserveBackup = lexists(target) && isDrifted(target, previous?.contentDigest);
		try {
			makeDirectorySync(resolvedBase);
			cpSync(source, staging, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
			const staged = readPackageSource(staging, kind);
			if (!staged.ok)
				throw new Error(
					`staged ${noun} is invalid${staged.diagnostics.length ? `: ${staged.diagnostics.map((d) => d.message).join("; ")}` : ""}`,
				);
			if (
				staged.kind !== kind ||
				staged.id !== id ||
				staged.version !== version ||
				staged.digest !== digest ||
				staged.envelope !== envelope
			)
				throw new Error(`staged ${noun} differs from the verified source tree`);
			if (pluginContentDigest(source) !== digest) throw new Error(`${noun} source changed while staging`);
			const commitRevocation = revokedHubDigests().get(digest);
			if (commitRevocation) throw new Error(packRevokedMessage(id, commitRevocation));
			assertUnchangedInstallState(scope, cwd, bytes);
			if (lexists(target)) {
				renameSync(target, backup);
				moved = true;
			}
			renameSync(staging, target);
			published = true;
			if (pluginContentDigest(target) !== digest) throw new Error(`${noun} changed during publication`);
			const trust = isExtension
				? "trusted"
				: origin.kind === "interop"
					? (options.trust ?? "foreign")
					: isForeignPluginOrigin(origin)
						? "foreign"
						: (options.trust ?? previous?.trust ?? "trusted");
			const recordedSource = options.source ?? origin.source;
			const requiredBy = isExtension ? undefined : (options.requiredBy ?? previous?.requiredBy);
			const assignedServices =
				isExtension && staged.extensionManifest?.runtimeV2?.services?.model ? previous?.services : undefined;
			state.installed[stateKey] = {
				kind,
				installedAt: previous?.contentDigest === digest ? previous.installedAt : new Date().toISOString(),
				source: recordedSource,
				origin,
				contentDigest: digest,
				trust,
				publisher,
				...(envelope ? { envelopeDigest: envelope } : {}),
				...(assignedServices ? { services: assignedServices } : {}),
				...(requiredBy?.length ? { requiredBy } : {}),
				...(!isExtension && previous?.egressPresetsAdded?.length
					? { egressPresetsAdded: previous.egressPresetsAdded }
					: {}),
			};
			if (!previous) state.disabled = state.disabled.filter((entry) => entry !== stateKey);
			writtenStateBytes = writeInstallState(scope, cwd, state, bytes, invalid);
			emitReceipt(
				previous ? "update" : "install",
				kind,
				id,
				version ?? null,
				digest,
				envelope ?? null,
				scope,
				recordedSource,
				options.lifecycle,
				true,
			);
		} catch (error) {
			rmSync(staging, { recursive: true, force: true });
			if (writtenStateBytes !== undefined) restoreInstallState(scope, cwd, bytes, writtenStateBytes);
			if (published && lexists(target)) {
				if (isDrifted(target, digest))
					return {
						...(moved ? { recovery: { packageBackup: backup } } : {}),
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
		if (moved) preserveBackup = settleRecovery(target, backup, previous?.contentDigest, preserveBackup);
		const plugin = listInstalledPackages(cwd, { scope, all: true, kind: isExtension ? "extension" : "plugin", id }).find(
			(e) => e.id === id,
		);
		const diagnostics: PluginDiagnostic[] = isExtension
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
	if (!isPackageId(id, options.kind)) return errResult(`invalid ${noun} id`);
	const cwd = options.cwd ?? process.cwd();
	const scope = selectedScope(id, options);
	const stateKey = installStateKey(id, options.kind);
	const listOpts = { scope, all: true, kind: (isExtension ? "extension" : "plugin") as HubEntryKind, id };
	return withMutation(scope, cwd, () => {
		assertPackageBase(options.kind, scope, cwd);
		const { state, bytes, invalid } = readState(scope, cwd);
		assertExpectedState(options.expect, cwd);
		const entry = listInstalledPackages(cwd, listOpts).find((item) => item.id === id);
		if (!entry) throw new Error(`${noun} ${id} is not installed`);
		if (enabled && (!entry.valid || !entry.compatible))
			throw new Error(`${noun} ${id} cannot be enabled: ${entry.diagnostics.map((item) => item.message).join("; ")}`);
		if (!isExtension && !enabled && entry.enabled) refuseBrokenDependents(cwd, { scope, id, operation: "disable" });
		state.disabled = state.disabled.filter((value) => value !== stateKey);
		if (!enabled) state.disabled.push(stateKey);
		writeInstallState(scope, cwd, state, bytes, invalid);
		const updated = listInstalledPackages(cwd, listOpts).find((item) => item.id === id);
		const saved = state.installed[stateKey];
		emitReceipt(
			enabled ? "enable" : "disable",
			entry.kind ?? options.kind ?? "plugin",
			id,
			entry.version,
			saved?.contentDigest ?? null,
			saved?.envelopeDigest ?? null,
			scope,
			saved?.source ?? entry.rootPath,
			options.lifecycle,
		);
		return { ...(updated ? { plugin: updated } : {}), diagnostics: [] };
	});
}

export const enablePlugin = (id: string, options: PluginMutationOptions = {}): PluginMutationResult =>
	setEnabled(id, true, options);
export const disablePlugin = (id: string, options: PluginMutationOptions = {}): PluginMutationResult =>
	setEnabled(id, false, options);

function mutateRecord(
	scope: PluginScope,
	cwd: string,
	key: string,
	kind: HubEntryKind,
	update: (record: PluginInstallRecord) => PluginInstallRecord,
	required: boolean,
): void {
	assertPackageBase(kind, scope, cwd);
	const { state, bytes, invalid } = readState(scope, cwd);
	const record = state.installed[key];
	if (!record) {
		if (required) throw new Error(`${kind} ${key} has no install record`);
		return;
	}
	state.installed[key] = update(record);
	writeInstallState(scope, cwd, state, bytes, invalid);
}

export function assignExtensionModel(
	id: string,
	assignment: Omit<ExtensionModelAssignment, "assignedAt"> | null,
	options: PluginMutationOptions = {},
): PluginMutationResult {
	if (!isExtensionId(id)) return errResult("invalid extension id");
	const cwd = options.cwd ?? process.cwd();
	const scope = selectedScope(id, { ...options, kind: "extension" });
	return withMutation(scope, cwd, () => {
		mutateRecord(
			scope,
			cwd,
			installStateKey(id, "extension"),
			"extension",
			({ services: _s, ...rest }) => {
				if (
					assignment !== null &&
					!loadManifestFromRoot(path.join(extensionBaseDir(scope, cwd), id)).manifest?.runtimeV2?.services?.model
				)
					throw new Error(`extension ${id} declares no runtime.services.model`);
				return assignment === null
					? rest
					: { ...rest, services: { model: { ...assignment, assignedAt: new Date().toISOString() } } };
			},
			true,
		);
		return { diagnostics: [] };
	});
}

export function recordPluginEgressPresetsAdded(
	id: string,
	scope: PluginScope,
	presets: ReadonlyArray<EgressPresetName>,
	cwd = process.cwd(),
): void {
	if (!isPluginId(id)) return;
	const unique = [...new Set(presets)];
	withPluginScopeLock(scope, cwd, () =>
		mutateRecord(
			scope,
			cwd,
			id,
			"plugin",
			({ egressPresetsAdded: _e, ...rest }) => (unique.length > 0 ? { ...rest, egressPresetsAdded: unique } : rest),
			false,
		),
	);
}

export function removePlugin(id: string, options: PluginMutationOptions = {}): PluginMutationResult {
	const isExtension = options.kind === "extension";
	const noun = isExtension ? "extension" : "plugin";
	if (!isPackageId(id, options.kind)) return errResult(`invalid ${noun} id`);
	const cwd = options.cwd ?? process.cwd();
	const scope = selectedScope(id, options);
	const stateKey = installStateKey(id, options.kind);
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
		const version =
			(isExtension ? loadManifestFromRoot(target).manifest : readPluginManifest(target).manifest)?.version ?? null;
		if (!lexists(target) && !saved && kept.length === invalid.length) throw new Error(`${noun} ${id} is not installed`);
		if (!isExtension) refuseBrokenDependents(cwd, { scope, id, operation: "remove" });
		const backup = uniqueSibling(target, "removed");
		const moved = lexists(target);
		let preserve = moved && isDrifted(target, saved?.contentDigest);
		if (moved) renameSync(target, backup);
		try {
			delete state.installed[stateKey];
			state.disabled = state.disabled.filter((value) => value !== stateKey);
			writeInstallState(scope, cwd, state, bytes, kept);
		} catch (error) {
			if (moved) renameSync(backup, target);
			throw error;
		}
		if (moved) preserve = settleRecovery(target, backup, saved?.contentDigest, preserve);
		if (
			scope === "project" &&
			!preserve &&
			!Object.keys(state.installed).length &&
			!state.disabled.length &&
			!kept.length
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
		emitReceipt(
			"remove",
			saved?.kind ?? options.kind ?? "plugin",
			id,
			version,
			saved?.contentDigest ?? null,
			saved?.envelopeDigest ?? null,
			scope,
			saved?.source ?? target,
			options.lifecycle,
		);
		return {
			removed: { id, scope, path: target },
			...(preserve ? { recovery: { packageBackup: backup } } : {}),
			diagnostics,
		};
	});
	if (scope === "project" && isExtension) tryRmdir(extensionBaseDir(scope, cwd));
	if (pruneEmptyProjectDir) {
		const projectBase = pluginBaseDir("project", cwd);
		tryRmdir(projectBase);
		pruneGeneratedProjectDir(projectRootFromPackageBase(projectBase));
	}
	return result;
}

export function repairPluginInstallRecords(scope: PluginScope, cwd = process.cwd()): InstallRecordReport | null {
	const precheck = readPluginInstallState(scope, cwd);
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
			if (isRecord(raw) && !isDrifted(root, typeof raw.contentDigest === "string" ? raw.contentDigest : undefined))
				return { id: key, pack, reason, removed: root };
			const preserved = uniqueSibling(root, "removed");
			moves.push({ from: root, to: preserved });
			return { id: key, pack, reason, preserved };
		});
		if (invalid.length > 0) {
			try {
				for (const move of moves) renameSync(move.from, move.to);
				const gone = new Set(dropped.flatMap((entry) => (entry.kept ? [] : [entry.id])));
				state.disabled = state.disabled.filter((id) => !gone.has(id));
				writeInstallState(scope, cwd, state, bytes, []);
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
