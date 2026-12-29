// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { cpSync, existsSync, lstatSync, readdirSync, renameSync, rmdirSync, rmSync, unlinkSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { recordLifecycleReceipt } from "../../core/hub-receipts.js";
import { hubRevokedMessage, revokedHubDigests } from "../../core/hub-revocations.js";
import { makeDirectorySync } from "../../core/make-directory.js";
import { derivedPublisher, publisherCollision } from "../../core/package-publisher.js";
import { canonicalizeExistingPath } from "../../core/path-canonical.js";
import { isSameOrDescendant } from "../../core/path-containment.js";
import { isPluginId } from "../../core/plugin-id.js";
import { projectRootFromPackageBase, pruneGeneratedProjectDir } from "../../core/project-ignore-prune.js";
import type { EgressPresetName } from "../../core/sandbox/types.js";
import { isRecord } from "../../core/type-guards.js";
import { pancodeConfigDir } from "../../core/xdg.js";
import type { ExtensionInstallOptions, ExtensionInstallResult, ExtensionModelAssignment } from "../extensions/types.js";
import { evaluatePancodeCompatibility } from "./compatibility.js";
import { readPluginManifest } from "./discovery.js";
import { outsidePluginDiscoveryPass } from "./discovery-pass.js";
import { isExtensionId, loadManifestFromRoot } from "./extension-discovery.js";
import type { HubEntryKind } from "./hub-types.js";
import {
	assertPackageBase,
	assertUnchangedInstallState,
	beginPublication,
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
	tryPluginScopeLock,
	uniqueSibling,
	writeInstallState,
} from "./install-store.js";
import { pluginContentDigest } from "./integrity.js";
import {
	extensionProgramDigest,
	listInstalledPackages,
	listInstalledPlugins,
	newlyBrokenDependents,
	packageNamespace,
	readPackageManifest,
} from "./listing.js";
import { extensionBaseDir, packageBaseDir, pluginBaseDir, pluginDataDir } from "./paths.js";
import type {
	PackageLineApprovals,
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
 * Hold one scope's cooperative `plugins/.mutation.lock` around `fn`. Non-blocking:
 * a held lock throws a `locked` refusal immediately, so two holders can never
 * deadlock. A composer that reviewed peer-scope facts holds the peer lock here
 * and lets the writer take its own; the same scope must never be nested.
 */
export function withPluginScopeLock<T>(scope: PluginScope, cwd: string, fn: () => T): T {
	assertPackageBase("plugin", scope, cwd);
	// Create the user config root as PanCode owns it (mode 0700) before its first write beneath it.
	if (scope === "user") pancodeConfigDir();
	const attempt = tryPluginScopeLock(scope, cwd, fn);
	if (!attempt.held) throw new PluginWriterRefusal("locked", "another plugin operation holds the installation lock");
	return attempt.value;
}

function withMutation(scope: PluginScope, cwd: string, work: () => PluginMutationResult): PluginMutationResult {
	try {
		return withPluginScopeLock(scope, cwd, () => outsidePluginDiscoveryPass(work));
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

/** Observe the facts a plan reviews for one copy. Throws when that scope's state cannot be read. */
export function observePluginCopy(
	scope: PluginScope,
	id: string,
	cwd: string,
	kind?: HubEntryKind,
): PluginExpectedCopy {
	const { state } = readState(scope, cwd);
	if (kind === "extension") assertPackageBase(kind, scope, cwd);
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

/**
 * Recheck reviewed facts inside the mutated scope's lock. Peer-scope facts
 * are only as protected as the lock the composer holds for that scope.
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

/**
 * A recovery copy held changes no pin could vouch for, so it is kept across
 * runs, but a package repaired over and over would pile up full trees.
 * Keep the newest three by ctime: renaming a directory sets its ctime,
 * while mtime still reads when the files last changed.
 */
function sweepRecoveryCopies(target: string): void {
	const base = path.dirname(target);
	const prefixes = ["removed", "backup"].map((purpose) => `.${path.basename(target)}.${purpose}-`);
	try {
		const copies = readdirSync(base)
			.filter((name) => prefixes.some((prefix) => name.startsWith(prefix)))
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
		// An unreadable peer contributes no publisher here and fails its own reads.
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
	const { candidate, envelope } = readPackageManifest(source);
	const { manifest, contentDigest: digest } = candidate;
	if (!candidate.valid || !manifest || !digest) return { diagnostics: candidate.diagnostics };
	const { name: id, version, pancode } = manifest;
	const kind = pancode.kind ?? "plugin";
	const compatRange = pancode.compatibility?.pancode;
	const isExtension = kind === "extension";
	const noun = isExtension ? "extension" : "plugin";
	if (compatRange && !evaluatePancodeCompatibility(compatRange).satisfied)
		return errResult(`${noun} requires PanCode ${compatRange}`);
	if (
		(options.expectedKind !== undefined && options.expectedKind !== kind) ||
		(options.expectedDigest !== undefined && options.expectedDigest !== digest) ||
		(options.expectedId !== undefined && options.expectedId !== id) ||
		(options.expectedVersion !== undefined && options.expectedVersion !== version)
	)
		return errResult(`${noun} source does not match the pinned digest, identity, or version`);
	if (
		isExtension &&
		options.expectedEnvelopeDigest !== undefined &&
		(options.expectedEnvelopeDigest ?? undefined) !== envelope
	)
		return errResult("extension capability envelope differs from the one reviewed; review a fresh plan");
	const preRevocation = revokedHubDigests().get(digest);
	if (preRevocation) return errResult(hubRevokedMessage(id, preRevocation));
	const resolvedBase = packageBaseDir(kind, scope, cwd);
	const target = path.join(resolvedBase, id);
	// Copying a source into its own descendant grows recursively; replacing an
	// ancestor would erase the source. Neither is a meaningful install.
	const sourceRoot = canonicalizeExistingPath(source);
	if (
		isSameOrDescendant(canonicalizeExistingPath(resolvedBase), sourceRoot) ||
		isSameOrDescendant(sourceRoot, canonicalizeExistingPath(target))
	)
		return errResult(`${noun} source overlaps its managed installation destination`);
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
				throw new Error("Imported plugins require a fresh review of the original source and the installed copy.");
		}
		if (!isExtension) {
			const previousKind = previous?.kind ?? readPluginManifest(target).manifest?.pancode.kind;
			if (previousKind && previousKind !== kind)
				throw new Error("kind cannot change during replacement; remove it explicitly first");
		}
		const origin = options.origin ?? { kind: "local" as const, source: options.source ?? source };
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
		let finishPublication: (() => void) | undefined;
		// Files that differ from the record are the operator's evidence, not ours to discard.
		let preserveBackup = lexists(target) && isDrifted(target, previous?.contentDigest);
		try {
			makeDirectorySync(resolvedBase);
			cpSync(source, staging, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
			// Verify staged symlink containment and digest before parsing the staged manifest (item 228).
			const staged = readPackageManifest(staging);
			if (!staged.candidate.valid)
				throw new Error(
					`staged ${noun} is invalid: ${staged.candidate.diagnostics.map((item) => item.message).join("; ")}`,
				);
			if (
				staged.candidate.manifest?.name !== id ||
				staged.candidate.manifest.version !== version ||
				staged.candidate.contentDigest !== digest ||
				staged.envelope !== envelope
			)
				throw new Error(`staged ${noun} differs from the verified source tree`);
			if (pluginContentDigest(source) !== digest) throw new Error(`${noun} source changed while staging`);
			assertExpectedState(options.expect, cwd);
			assertPackageBase(kind, scope, cwd);
			assertUnchangedInstallState(scope, cwd, bytes);
			// Recheck revocations under the mutation lock immediately before replacing the target.
			const commitRevocation = revokedHubDigests().get(digest);
			if (commitRevocation) throw new Error(hubRevokedMessage(id, commitRevocation));
			const replacing = lexists(target);
			finishPublication = beginPublication(pluginBaseDir(scope, cwd), stateKey, bytes, replacing ? backup : null, digest);
			if (replacing) {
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
			const recordedSource = options.source ?? origin.source;
			const requiredBy = isExtension ? undefined : (options.requiredBy ?? previous?.requiredBy);
			// The staged manifest is the one whose bytes were just digested, so approvals bind what was installed.
			// An assigned model stays while the package still asks for one: each call checks its route again.
			const assignedServices = staged.extension?.runtimeV2?.services?.model ? previous?.services : undefined;
			const programDigest = isExtension ? extensionProgramDigest(target, staged.extension) : undefined;
			const explicit = options.approvals;
			const approveProgram = isExtension && programDigest !== undefined && (explicit ? explicit.program === true : true);
			const wantsNet = staged.extension?.runtimeV2?.permissions.net === true;
			const wantsModel =
				staged.extension?.runtimeV2?.services?.model !== undefined ||
				staged.extension?.runtimeV2?.services?.embedding === true;
			const allow: PackageLineApprovals = {
				...(approveProgram ? { program: programDigest } : {}),
				...(wantsNet && (explicit ? explicit.network === true : true) ? { network: true as const } : {}),
				...(wantsModel && (explicit ? explicit.model === true : true) ? { model: true as const } : {}),
				...(!isExtension && explicit?.credentials === true ? { credentials: true as const } : {}),
			};
			const approvedEnvelope = approveProgram ? envelope : undefined;
			state.installed[stateKey] = {
				kind,
				// Unchanged content keeps its date, so a no-op update keeps the trust of the plugin's servers.
				installedAt: previous?.contentDigest === digest ? previous.installedAt : new Date().toISOString(),
				source: recordedSource,
				origin,
				contentDigest: digest,
				trust,
				publisher,
				...(approvedEnvelope ? { envelopeDigest: approvedEnvelope } : {}),
				...(Object.keys(allow).length > 0 ? { allow } : {}),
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
				approvedEnvelope ?? null,
				scope,
				recordedSource,
				options.lifecycle,
				true,
			);
		} catch (error) {
			rmSync(staging, { recursive: true, force: true });
			if (writtenStateBytes !== undefined) restoreInstallState(scope, cwd, bytes, writtenStateBytes);
			if (published && lexists(target)) {
				// Preserve concurrent changes instead of deleting someone else's work.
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
		} finally {
			finishPublication?.();
		}
		if (moved) preserveBackup = settleRecovery(target, backup, previous?.contentDigest, preserveBackup);
		const plugin = listInstalledPackages(cwd, { scope, all: true, kind: isExtension ? "extension" : "plugin", id }).find(
			(e) => e.id === id,
		);
		const diagnostics: PluginDiagnostic[] = isExtension
			? [
					...candidate.diagnostics,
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
		if (isExtension && bytes === undefined) throw new Error("extension install state is absent");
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

/**
 * Record, or with null clear, the model the operator assigned to an installed extension's model service.
 * The caller resolved `endpoint` from the route the assignment names at this moment.
 */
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

/**
 * Record per-line capability approvals on an already-installed copy after verifying
 * that its files on disk still match its recorded contentDigest.
 */
export function recordPackageLineApprovals(
	id: string,
	kind: HubEntryKind,
	scope: PluginScope,
	grant: { program?: boolean; network?: boolean; model?: boolean; credentials?: boolean },
	cwd = process.cwd(),
): { contentDigest: string; envelopeDigest?: string } {
	const key = installStateKey(id, kind);
	const root = path.join(packageBaseDir(kind, scope, cwd), id);
	return withPluginScopeLock(scope, cwd, () => {
		let out: { contentDigest: string; envelopeDigest?: string } = { contentDigest: "" };
		mutateRecord(
			scope,
			cwd,
			key,
			kind,
			(record) => {
				if (pluginContentDigest(root) !== record.contentDigest)
					throw new Error(`${kind}:${id} files changed on disk since install; inspect drift before allowing`);
				const allow: PackageLineApprovals = { ...(record.allow ?? {}) };
				let envelopeDigest = record.envelopeDigest;
				if (kind === "extension") {
					const { extension, envelope } = readPackageManifest(root);
					if (grant.program) {
						const programDigest = extensionProgramDigest(root, extension);
						if (!programDigest) throw new Error(`extension:${id} declares no program to allow`);
						allow.program = programDigest;
						envelopeDigest = envelope;
					}
					if (grant.network && extension?.runtimeV2?.permissions.net) allow.network = true;
					if (grant.model && (extension?.runtimeV2?.services?.model || extension?.runtimeV2?.services?.embedding))
						allow.model = true;
				} else if (grant.credentials) {
					allow.credentials = true;
				}
				out = { contentDigest: record.contentDigest, ...(envelopeDigest ? { envelopeDigest } : {}) };
				return {
					...record,
					...(envelopeDigest ? { envelopeDigest } : {}),
					...(Object.keys(allow).length > 0 ? { allow } : {}),
				};
			},
			true,
		);
		return out;
	});
}

/**
 * Record which egress presets PanCode added to user settings so disable and
 * remove know which presets belong to the plugin rather than the operator.
 * An empty list removes the field from the install record.
 */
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
	const stateBase = pluginBaseDir(scope, cwd);
	const directory = packageBaseDir(options.kind, scope, cwd);
	let pruneEmptyProjectDir = false;
	const result = withMutation(scope, cwd, () => {
		assertPackageBase(options.kind, scope, cwd);
		const { state, bytes, invalid } = readState(scope, cwd);
		assertExpectedState(options.expect, cwd);
		const target = path.join(directory, id);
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
		// Files that differ from the record leave the load path but stay on disk beside it.
		let preserve = moved && isDrifted(target, saved?.contentDigest);
		assertUnchangedInstallState(scope, cwd, bytes);
		const finishPublication = moved ? beginPublication(stateBase, stateKey, bytes, backup, null) : undefined;
		let written: string;
		try {
			if (moved) renameSync(target, backup);
			delete state.installed[stateKey];
			state.disabled = state.disabled.filter((value) => value !== stateKey);
			written = writeInstallState(scope, cwd, state, bytes, kept);
		} catch (error) {
			if (moved && lexists(backup) && !lexists(target)) renameSync(backup, target);
			throw error;
		} finally {
			finishPublication?.();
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
				assertUnchangedInstallState(scope, cwd, written);
				unlinkSync(path.join(stateBase, "state.json"));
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
	if (scope === "project" && isExtension && result.removed) tryRmdir(directory);
	if (pruneEmptyProjectDir) {
		tryRmdir(stateBase);
		pruneGeneratedProjectDir(projectRootFromPackageBase(stateBase));
	}
	return result;
}

/**
 * `doctor --fix`: drop every invalid record from one scope's state file. A
 * package directory whose bytes hash to the record's contentDigest goes with
 * it; any other directory moves to a recovery copy beside it, as `hub remove`
 * does, so the reinstall path is free and no unmatched byte is deleted.
 */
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
		const dropped = invalid.map(({ id: key, ref, reason, raw }): DroppedInstallRecord => {
			const parsed = parseInstallStateKey(key);
			if (!isInstallStateKey(key)) return { id: key, ref, reason };
			assertPackageBase(parsed.kind, scope, cwd);
			const root = path.join(packageBaseDir(parsed.kind, scope, cwd), parsed.id);
			if (!lexists(root)) return { id: key, ref, reason };
			if (lstatSync(root).isSymbolicLink()) return { id: key, ref, reason, kept: root };
			if (isRecord(raw) && !isDrifted(root, typeof raw.contentDigest === "string" ? raw.contentDigest : undefined))
				return { id: key, ref, reason, removed: root };
			const preserved = uniqueSibling(root, "removed");
			moves.push({ from: root, to: preserved });
			return { id: key, ref, reason, preserved };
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
