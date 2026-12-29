// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Single installed-package listing for plugins, skills, and extensions over `plugins/state.json`. */
import { existsSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import {
	capabilityEnvelope,
	envelopeDigest as envelopeDigestOf,
	type PancodeExtensionManifest,
} from "@pancode/sdk/pack";
import { sha256Hex } from "../../core/hash.js";
import type { HubRequirementRef } from "../../core/hub-catalog.js";
import { hubRevokedMessage, revokedHubDigests } from "../../core/hub-revocations.js";
import { isPluginId } from "../../core/plugin-id.js";
import { isRecord } from "../../core/type-guards.js";
import { verifiedCandidate } from "../../core/verified-tree.js";
import { type ProjectPackageEntry, projectPackageTrust } from "../../core/workspace-trust.js";
import type {
	ExtensionListOptions,
	ExtensionLoadScope,
	InstalledExtension,
	ServedPluginReader,
} from "../extensions/types.js";
import type { HubEntryKind } from "../hub/index.js";
import { evaluatePancodeCompatibility } from "./compatibility.js";
import { parsePluginManifest, readPluginManifest } from "./discovery.js";
import { passDerived, passPluginCandidate, withPluginDiscoveryPass } from "./discovery-pass.js";
import { loadManifestFromRoot } from "./extension-discovery.js";
import {
	assertPackageBase,
	type InstallStateRead,
	installStateKey,
	isPackageId,
	lexists,
	parseInstallStateKey,
	pluginStatePath,
	readPluginInstallState,
} from "./install-store.js";
import { extensionFilesDigest, pluginContentDigest, pluginContentDigestWithCapture } from "./integrity.js";
import { extensionBaseDir, pluginBaseDir } from "./paths.js";
import type {
	InstalledPlugin,
	PluginCandidate,
	PluginDiagnostic,
	PluginInstallRecord,
	PluginListOptions,
	PluginManifest,
	PluginScope,
} from "./types.js";

export interface InstalledExtensionRecord {
	entry: InstalledExtension;
	record?: PluginInstallRecord;
	/** Exact file bytes captured by the stable tree-digest read. */
	captured?: ReadonlyMap<string, Buffer>;
}
/** Dev packages and muted ids last for the terminal session and are never persisted. */
export interface ExtensionSessionOverlay {
	devRecords(): InstalledExtensionRecord[];
	muted(): ReadonlySet<string>;
}
export type PackageHoldKind = "text" | "code" | "servers" | "network";

/**
 * Plugin-format packages share one directory per scope, so their ids compete.
 * A standalone extension lives in its own directory and never competes with a
 * plugin of the same name.
 */
export function packageNamespace(kind: HubEntryKind | undefined): "extension" | "plugin" {
	return kind === "extension" ? "extension" : "plugin";
}
/** A dev package outranks both installed scopes for the session it is loaded in. */
const scopeRank = (scope: ExtensionLoadScope): number => (scope === "dev" ? 3 : scope === "project" ? 2 : 1);
const errDiag = (message: string, at?: string): PluginDiagnostic => ({
	type: "error",
	message,
	...(at ? { path: at } : {}),
});
const extensionManifest = (
	manifest: Pick<PancodeExtensionManifest, "id" | "version" | "description">,
): PluginManifest => ({
	$schema: "",
	name: manifest.id,
	version: manifest.version,
	description: manifest.description,
	pancode: { manifestVersion: 1, kind: "extension", resources: {}, components: [] },
});

/** One manifest choice for validation, review and installation. */
export function readPackageManifest(root: string): {
	candidate: PluginCandidate;
	extension?: PancodeExtensionManifest;
	envelope?: string;
} {
	if (existsSync(path.join(root, "plugin.json"))) return { candidate: readPluginManifest(root) };
	const fail = (message: string) => ({ candidate: { path: root, valid: false, diagnostics: [errDiag(message, root)] } });
	// Verify portable symlink containment before reading the manifest or staging, so an escaping
	// manifest symlink is never read and no absolute or escaping link ever reaches cpSync (item 228).
	let contentDigest: string;
	try {
		contentDigest = pluginContentDigest(root);
	} catch (error) {
		return fail(`extension source cannot be verified: ${error instanceof Error ? error.message : String(error)}`);
	}
	const { manifest, ...details } = loadManifestFromRoot(root);
	if (!details.manifestPath) return fail("no plugin.json or pancode-extension.yaml found");
	if (!manifest || !details.valid) return { candidate: details };
	if (lexists(path.join(root, "state.json")))
		return fail("extension package must not contain a root state.json, which belongs to install state");
	return {
		candidate: { ...details, manifest: extensionManifest(manifest), contentDigest },
		extension: manifest,
		...(manifest.runtimeV2
			? { envelope: envelopeDigestOf(capabilityEnvelope(manifest.runtimeV2, manifest.plugin)) }
			: {}),
	};
}

export function projectPackageRoot(workspaceRoot: string, key: string): string | null {
	const { id, kind } = parseInstallStateKey(key);
	if (!isPackageId(id, kind)) return null;
	try {
		assertPackageBase(kind, "project", workspaceRoot);
		return path.join(workspaceRoot, ".pancode", kind === "extension" ? "extensions" : "plugins", id);
	} catch {
		// A redirected managed directory cannot supply files for project review.
		return null;
	}
}

/** What one project-installed plugin or extension holds (`text`, `code`, `servers`, `network`), without executing code. */
export function projectPackageHolds(workspaceRoot: string, entry: ProjectPackageEntry): PackageHoldKind[] | null {
	const root = projectPackageRoot(workspaceRoot, entry.id);
	if (!root) return null;
	const { id, kind } = parseInstallStateKey(entry.id);
	const holds: PackageHoldKind[] = [];
	try {
		// Never describe a different tree than the one the reviewed identity pins.
		if (kind === "extension") {
			const { candidate, extension, envelope } = readPackageManifest(root);
			if (
				!extension ||
				extension.id !== id ||
				candidate.contentDigest !== entry.contentDigest ||
				(entry.envelopeDigest !== null && envelope !== entry.envelopeDigest)
			)
				return null;
			if (extension.runtimeV2 || extension.capabilities || lexists(path.join(root, "hooks.yaml"))) holds.push("code");
			if (extension.runtimeV2?.permissions.net) holds.push("network");
			return holds;
		}
		const { digest, captured } = pluginContentDigestWithCapture(root, { capture: ["plugin.json", "mcp.json"] });
		const bytes = captured.get("plugin.json");
		if (!bytes || digest !== entry.contentDigest) return null;
		const manifest = parsePluginManifest(bytes.toString("utf8"), root);
		if (manifest.name !== id) return null;
		const { components, resources, egressPresets } = manifest.pancode;
		const code = (component: (typeof components)[number]) => component.kind === "script" || component.kind === "tool";
		if (
			Object.values(resources).some(Boolean) ||
			components.some((item) => !code(item)) ||
			lexists(path.join(root, "SKILL.md"))
		)
			holds.push("text");
		if (components.some(code)) holds.push("code");
		const mcp = captured.get("mcp.json");
		if (!mcp && lexists(path.join(root, "mcp.json"))) return null;
		const raw = mcp ? JSON.parse(mcp.toString("utf8")) : undefined;
		if (mcp && (!isRecord(raw) || !isRecord(raw.mcpServers))) return null;
		const servers = Object.values(raw?.mcpServers ?? {});
		if (servers.length) holds.push("servers");
		if (egressPresets?.length || servers.some((server) => isRecord(server) && typeof server.url === "string"))
			holds.push("network");
		return holds;
	} catch {
		// Unreadable declarations are not evidence that a package holds nothing.
		return null;
	}
}

function recordRefusal(
	read: InstallStateRead,
	key: string,
	namespace: "plugin" | "extension",
	id: string,
	file: string,
	root: string,
): PluginDiagnostic {
	if (read.status === "corrupt") return errDiag(`${namespace} install state cannot be read: ${read.message}`, file);
	if (namespace === "extension" && read.status === "absent")
		return errDiag(
			"extension install state is absent; installed content cannot be verified; reinstall with --force",
			file,
		);
	const bad = read.invalid.find((entry) => entry.id === key);
	if (bad)
		return errDiag(
			`install record installed.${key} is invalid (${bad.reason}), so the package is not loaded; run \`pancode doctor --fix\` to drop it, then \`pancode hub install ${bad.ref}\``,
			file,
		);
	return errDiag(
		namespace === "extension"
			? `extension ${id} is not recorded in install state; reinstall with --force`
			: "plugin is not recorded in install state; install it through pancode hub install",
		namespace === "extension" ? file : root,
	);
}

/**
 * Digest binding an extension's program approval to both its capability envelope
 * and its executable files.
 */
export function extensionProgramDigest(
	manifestPath: string,
	loaded: PancodeExtensionManifest,
	expected: string,
): string {
	return sha256Hex(
		JSON.stringify({
			runtime: loaded.runtimeV2 ?? null,
			capabilities: loaded.capabilities ?? null,
			plugin: loaded.plugin ?? null,
			files: extensionFilesDigest(
				path.dirname(manifestPath),
				expected,
				path.basename(manifestPath),
				loaded.runtimeV2?.entrypoint,
			),
		}),
	);
}

function verifyExtensionContent(
	root: string,
	manifestPath: string,
	extension: PancodeExtensionManifest | undefined,
	saved: PluginInstallRecord,
	diagnostics: PluginDiagnostic[],
): {
	verified: boolean;
	consentPending?: true;
	observedDigest?: string;
	manifestDigest?: string;
	captured?: ReadonlyMap<string, Buffer>;
} {
	const manifestName = path.basename(manifestPath);
	try {
		const result = pluginContentDigestWithCapture(root, {
			capture: [...(manifestPath !== root ? [manifestName] : []), "hooks.yaml"],
		});
		if (result.digest !== saved.contentDigest) {
			diagnostics.push(
				errDiag(
					`installed extension content drift detected (expected ${saved.contentDigest}, observed ${result.digest})`,
					root,
				),
			);
			return { verified: false, observedDigest: result.digest };
		}
		// Disk integrity is verified separately from program consent: refusing the
		// program leaves a valid installed copy on disk that does not load until allowed.
		let consentPending: true | undefined;
		if (extension?.runtimeV2 || extension?.capabilities || lexists(path.join(root, "hooks.yaml"))) {
			const envelopeOk =
				!extension?.runtimeV2 ||
				saved.envelopeDigest === envelopeDigestOf(capabilityEnvelope(extension.runtimeV2, extension.plugin));
			if (!envelopeOk || saved.allow?.program !== result.digest) consentPending = true;
		}
		const bytes = manifestPath !== root ? result.captured.get(manifestName) : undefined;
		return {
			verified: true,
			...(consentPending ? { consentPending } : {}),
			observedDigest: result.digest,
			captured: result.captured,
			...(bytes ? { manifestDigest: sha256Hex(bytes) } : {}),
		};
	} catch (error) {
		diagnostics.push(
			errDiag(
				`installed extension content could not be verified: ${error instanceof Error ? error.message : String(error)}`,
				root,
			),
		);
		return { verified: false };
	}
}

function scanScope(
	namespace: "plugin",
	scope: PluginScope,
	cwd: string,
	read: InstallStateRead,
	onlyId?: string,
): InstalledPlugin[];
function scanScope(
	namespace: "extension",
	scope: PluginScope,
	cwd: string,
	read: InstallStateRead,
	onlyId?: string,
): InstalledExtensionRecord[];
function scanScope(
	namespace: "plugin" | "extension",
	scope: PluginScope,
	cwd: string,
	read: InstallStateRead,
	onlyId?: string,
): Array<InstalledPlugin | InstalledExtensionRecord> {
	const isExtension = namespace === "extension";
	const base = isExtension ? extensionBaseDir(scope, cwd) : pluginBaseDir(scope, cwd);
	if (!lexists(base)) return [];
	const stateFile = pluginStatePath(scope, cwd);
	let names: string[];
	try {
		assertPackageBase(namespace, scope, cwd);
		names = readdirSync(base, { withFileTypes: true })
			.sort((a, b) => a.name.localeCompare(b.name))
			.filter(
				(e) =>
					(isExtension ? e.isDirectory() && !e.name.startsWith(".") : isPluginId(e.name)) && (!onlyId || e.name === onlyId),
			)
			.map((e) => e.name);
	} catch (error) {
		// A redirected scope lists as one invalid entry and never as its contents.
		const diag = errDiag(
			`${namespace} directory cannot be read: ${error instanceof Error ? error.message : String(error)}`,
			base,
		);
		const bad = {
			id: `invalid-${scope}-${namespace}-root`,
			name: `${isExtension ? "Extension" : "Plugin"} installation directory`,
			version: "0.0.0",
			description: "",
			scope,
			rootPath: base,
			manifestPath: stateFile,
			enabled: false,
			valid: false,
			compatible: true,
			effective: false,
			loadable: false,
			diagnostics: [diag],
		};
		return [isExtension ? { entry: bad } : { ...bad, resources: {} }];
	}
	const revoked = revokedHubDigests();
	return names.map((id) => {
		const rootPath = path.join(base, id);
		const extensionCandidate = isExtension ? verifiedCandidate("extension", rootPath, loadManifestFromRoot) : undefined;
		const pluginCandidate = isExtension
			? undefined
			: passPluginCandidate(rootPath, (root) => verifiedCandidate("plugin", root, readPluginManifest));
		const extension = extensionCandidate?.manifest;
		const plugin = pluginCandidate?.manifest;
		const candidate = extensionCandidate ?? pluginCandidate;
		const manifest = extension ?? plugin;
		const diagnostics = [...(candidate?.diagnostics ?? [])];
		const manifestPath = candidate?.manifestPath ?? (isExtension ? rootPath : path.join(rootPath, "plugin.json"));
		if (plugin && plugin.name !== id)
			diagnostics.push(errDiag(`installed directory ${id} does not match plugin identity ${plugin.name}`, rootPath));
		if (extension && extension.id !== id)
			diagnostics.push(errDiag(`installed directory ${id} does not match extension identity ${extension.id}`, rootPath));
		const stateKey = installStateKey(id, namespace);
		const saved = read.state.installed[stateKey];
		let observedDigest = pluginCandidate?.contentDigest;
		let manifestDigest = pluginCandidate?.manifestDigest;
		let captured: ReadonlyMap<string, Buffer> | undefined;
		let contentVerified = false;
		let consentPending: true | undefined;
		if (read.status !== "valid" || !saved)
			diagnostics.push(recordRefusal(read, stateKey, namespace, id, stateFile, rootPath));
		else if (isExtension) {
			({
				verified: contentVerified,
				consentPending,
				observedDigest,
				manifestDigest,
				captured,
			} = verifyExtensionContent(rootPath, manifestPath, extension, saved, diagnostics));
		} else if (observedDigest !== saved.contentDigest)
			diagnostics.push(
				errDiag(
					`installed plugin content drift detected (expected ${saved.contentDigest}, observed ${observedDigest ?? "unreadable"})`,
					rootPath,
				),
			);
		else contentVerified = true;

		const range = extension?.compatibility?.pancode ?? plugin?.pancode.compatibility?.pancode;
		const compatible = range === undefined || evaluatePancodeCompatibility(range).satisfied;
		if (!compatible && !isExtension) diagnostics.push(errDiag(`plugin requires PanCode ${range}`, manifestPath));
		const revKey = saved?.contentDigest ?? observedDigest;
		const revocation = revKey ? revoked.get(revKey) : undefined;
		if (revocation) {
			contentVerified = false;
			diagnostics.push(errDiag(hubRevokedMessage(id, revocation), rootPath));
		}
		const valid = Boolean(candidate?.valid) && (extension?.id ?? plugin?.name) === id && contentVerified;
		const provenance =
			valid && manifestDigest && saved
				? {
						id,
						scope,
						sourcePath: saved.source,
						canonicalRoot: realpathSync(rootPath),
						manifestDigest,
						contentDigest: saved.contentDigest,
						...(isExtension ? {} : { installedAt: saved.installedAt }),
					}
				: undefined;
		const baseItem = {
			id,
			name: manifest?.name ?? id,
			version: manifest?.version ?? (isExtension ? "unknown" : "0.0.0"),
			description: manifest?.description ?? (isExtension ? "Installed extension has an invalid manifest." : ""),
			scope,
			rootPath,
			manifestPath,
			enabled: !read.state.disabled.includes(stateKey),
			valid,
			compatible,
			effective: false,
			loadable: false,
			...(provenance ? { provenance } : {}),
			...(observedDigest ? { observedContentDigest: observedDigest } : {}),
			diagnostics,
		};
		if (isExtension) {
			const wantsNet = extension?.runtimeV2?.permissions.net === true;
			const wantsModel =
				extension?.runtimeV2?.services?.model !== undefined || extension?.runtimeV2?.services?.embedding === true;
			const entry: InstalledExtension = {
				...baseItem,
				...(consentPending ? { consentPending } : {}),
				...(wantsNet && saved?.allow?.network !== true ? { networkDenied: true as const } : {}),
				...(wantsModel && saved?.allow?.model !== true ? { modelDenied: true as const } : {}),
				...(extension?.capabilities ? { capabilities: extension.capabilities } : {}),
				...(extension?.runtimeV2 ? { runtimeV2: extension.runtimeV2 } : {}),
				...(extension?.plugin ? { plugin: extension.plugin } : {}),
			};
			return { entry, ...(saved ? { record: saved } : {}), ...(provenance && captured ? { captured } : {}) };
		}
		return {
			...baseItem,
			kind: saved?.kind ?? plugin?.pancode.kind ?? "plugin",
			trust: saved?.trust ?? "trusted",
			...(saved ? { origin: saved.origin, record: saved } : {}),
			resources: plugin?.pancode.resources ?? {},
			...(plugin ? { manifest: plugin } : {}),
		};
	});
}

type PrecedenceItem = Pick<
	InstalledPlugin,
	"id" | "kind" | "enabled" | "valid" | "compatible" | "effective" | "loadable" | "trustBlocked" | "diagnostics"
> & {
	scope: ExtensionLoadScope;
	consentPending?: true;
	muted?: true;
	overriddenBy?: ExtensionLoadScope;
};

/**
 * A project copy installs from the repository's own state, so its digest check
 * proves integrity and not consent. Workspace trust supplies the consent per
 * record: a copy the operator has not approved, enabled or disabled, neither
 * loads nor shadows a user copy, and user-scoped packages are unaffected.
 */
function blockUntrustedProject(
	entries: ReadonlyArray<PrecedenceItem>,
	kind: "plugin" | "extension",
	cwd: string,
): void {
	const project = entries.filter((e) => e.scope === "project");
	if (!project.length) return;
	const trust = passDerived(`package-trust\0${cwd}`, () => projectPackageTrust(cwd));
	const suffix =
		kind === "extension"
			? "review with pancode config trust plugins"
			: "review it with /trust in a session, or pancode config trust plugins in a shell and then /reload hub";
	for (const entry of project) {
		if (trust.approvedIds.has(installStateKey(entry.id, kind))) continue;
		entry.trustBlocked = true;
		// Under a trusted surface only a record nobody approved lands here, and a
		// disabled one is named too because it would otherwise shadow a user copy.
		if (entry.valid && entry.compatible && (entry.enabled || trust.verdict === "trusted")) {
			entry.diagnostics.push({
				type: "warning",
				path: pluginStatePath("project", cwd),
				message:
					trust.verdict === "trusted"
						? `project ${kind} ${entry.id} is not approved for this workspace, so it neither loads nor shadows a user copy; ${suffix}`
						: `project ${kind}s are not trusted for this workspace and are not loaded; ${suffix.replace("review it ", "review them ")}`,
			});
		}
	}
}

/**
 * Valid, compatible copies compete only inside their own namespace and project wins.
 * An unapproved project copy sits out, so it neither loads nor shadows a user copy.
 */
function resolvePrecedence<T extends PrecedenceItem>(entries: ReadonlyArray<T>, mutedIds?: ReadonlySet<string>): void {
	const groups = new Map<string, T[]>();
	for (const entry of entries) {
		const slot = `${packageNamespace(entry.kind)}\0${entry.id}`;
		groups.set(slot, [...(groups.get(slot) ?? []), entry]);
	}
	for (const group of groups.values()) {
		const winner = group
			.filter((e) => e.valid && e.compatible && !e.trustBlocked && !e.consentPending)
			.sort((a, b) => scopeRank(a.scope) - scopeRank(b.scope))
			.at(-1);
		const muted = mutedIds?.has(group[0]?.id ?? "") === true;
		for (const entry of group) {
			entry.effective = entry === winner;
			entry.loadable = entry.valid && entry.compatible && entry.enabled && entry.effective && !muted;
			if (muted && entry.effective) entry.muted = true;
			delete entry.overriddenBy;
			if (winner && winner !== entry && entry.valid && entry.compatible && !entry.trustBlocked && !entry.consentPending)
				entry.overriddenBy = winner.scope;
		}
	}
}

export interface PluginDependentBreak {
	ref: HubRequirementRef;
	scope: PluginScope;
	missing: HubRequirementRef[];
}

/**
 * Project one disable or removal and report enabled effective dependents
 * that are satisfied now and would not be. Pre-existing breakage never refuses.
 */
export function newlyBrokenDependents(
	entries: ReadonlyArray<InstalledPlugin>,
	mutation: { scope: PluginScope; id: string; operation: "disable" | "remove"; kind?: HubEntryKind },
): { newlyBroken: PluginDependentBreak[]; preexisting: PluginDependentBreak[]; effectiveAfter?: InstalledPlugin } {
	const namespace = packageNamespace(mutation.kind);
	const same = (e: InstalledPlugin) =>
		e.id === mutation.id && e.scope === mutation.scope && packageNamespace(e.kind) === namespace;
	const unmet = (e: InstalledPlugin, pool: ReadonlyArray<InstalledPlugin>) =>
		(e.manifest?.pancode.requires ?? []).filter(
			(req) => !pool.some((p) => p.loadable && `${p.kind ?? "plugin"}:${p.id}` === req),
		);
	const before = entries.map((e) => ({ ...e }));
	resolvePrecedence(before);
	const after = before
		.filter((e) => !(mutation.operation === "remove" && same(e)))
		.map((e) => ({ ...e, enabled: mutation.operation === "disable" && same(e) ? false : e.enabled }));
	resolvePrecedence(after);
	const newlyBroken: PluginDependentBreak[] = [];
	const preexisting: PluginDependentBreak[] = [];
	for (const entry of before) {
		if (same(entry)) continue;
		const later = after.find(
			(p) => p.id === entry.id && p.scope === entry.scope && packageNamespace(p.kind) === packageNamespace(entry.kind),
		);
		if (!later?.loadable) continue;
		const missBefore = entry.loadable ? unmet(entry, before) : [];
		const missAfter = unmet(later, after);
		const ref: HubRequirementRef = `${entry.kind ?? "plugin"}:${entry.id}`;
		const fresh = missAfter.filter((req) => !missBefore.includes(req));
		if (fresh.length) newlyBroken.push({ ref, scope: entry.scope, missing: fresh });
		else if (missAfter.length) preexisting.push({ ref, scope: entry.scope, missing: missAfter });
	}
	const effectiveAfter = after.find(
		(e) => e.id === mutation.id && packageNamespace(e.kind) === namespace && e.effective,
	);
	return { newlyBroken, preexisting, ...(effectiveAfter ? { effectiveAfter } : {}) };
}

// Invalid and incompatible packages remain visible by default so the load
// refusal and its diagnostic cannot disappear with the capabilities it suppresses.
const keepDefault = (e: PrecedenceItem) =>
	e.effective || e.trustBlocked || e.consentPending || !e.valid || !e.compatible;

/** Both namespaces live in the same state file; only discovery shares its read, never a writer. */
function listingScopes(cwd: string, scope?: PluginScope) {
	const scopes: PluginScope[] = scope ? [scope] : ["user", "project"];
	return scopes.map((scope) => ({
		scope,
		read: passDerived(`package-state\0${cwd}\0${scope}`, () => readPluginInstallState(scope, cwd)),
	}));
}

/**
 * Precedence and workspace trust depend on nothing but same-id peers and the
 * scope, so filtering by id avoids hashing unrelated trees without changing the result.
 */
export function listInstalledPlugins(
	cwd = process.cwd(),
	options: PluginListOptions & { id?: string } = {},
): InstalledPlugin[] {
	const entries = listingScopes(cwd, options.scope).flatMap(({ scope, read }) =>
		scanScope("plugin", scope, cwd, read, options.id),
	);
	blockUntrustedProject(entries, "plugin", cwd);
	resolvePrecedence(entries);
	return entries
		.filter((e) => options.all || keepDefault(e))
		.sort((a, b) => a.id.localeCompare(b.id) || a.scope.localeCompare(b.scope));
}

export function listExtensionRecords(
	cwd = process.cwd(),
	options: ExtensionListOptions & { id?: string } = {},
	overlay?: ExtensionSessionOverlay,
	servedPlugins?: ServedPluginReader,
): InstalledExtensionRecord[] {
	const records = listingScopes(cwd, options.scope).flatMap(({ scope, read }) =>
		scanScope("extension", scope, cwd, read, options.id),
	);
	blockUntrustedProject(
		records.map((r) => r.entry),
		"extension",
		cwd,
	);
	if (overlay && options.scope === undefined) records.push(...overlay.devRecords());
	resolvePrecedence(
		records.map((r) => r.entry),
		overlay?.muted(),
	);
	const filtered = (options.all ? records : records.filter(({ entry }) => keepDefault(entry))).sort(
		(a, b) => a.entry.id.localeCompare(b.entry.id) || scopeRank(a.entry.scope) - scopeRank(b.entry.scope),
	);
	// Resolve plugin links once per listing and only when some extension declares one.
	if (servedPlugins && filtered.some(({ entry }) => entry.plugin)) {
		let served: ReturnType<ServedPluginReader> = () => null;
		try {
			served = servedPlugins(cwd);
		} catch {
			// Unreadable plugin state serves no prompts: takeovers stay off and plain prompts keep working.
		}
		for (const { entry } of filtered) {
			if (!entry.plugin) continue;
			const p = served(entry.plugin);
			entry.pluginPrompts = p?.prompts ?? [];
			if (p) entry.pluginSource = p.source;
			else delete entry.pluginSource;
		}
	}
	return filtered;
}

export function listExtensionEntries(cwd = process.cwd(), options: ExtensionListOptions = {}): InstalledExtension[] {
	return listExtensionRecords(cwd, options).map((r) => r.entry);
}
export function listInstalledExtensions(
	servedPlugins: ServedPluginReader,
	cwd = process.cwd(),
	options: ExtensionListOptions = {},
	overlay?: ExtensionSessionOverlay,
): InstalledExtension[] {
	return listExtensionRecords(cwd, options, overlay, servedPlugins).map((r) => r.entry);
}

/** The one listing for plugins, skills, and extensions alike. */
export function listInstalledPackages(
	cwd = process.cwd(),
	options: PluginListOptions & { id?: string } = {},
	servedPlugins?: ServedPluginReader,
): InstalledPlugin[] {
	return withPluginDiscoveryPass(() => {
		const plugins = options.kind === "extension" ? [] : listInstalledPlugins(cwd, options);
		const extensions =
			options.kind && options.kind !== "extension"
				? []
				: passDerived(`hub-extensions\0${cwd}\0${servedPlugins ? "served" : ""}\0${JSON.stringify(options)}`, () =>
						listExtensionRecords(cwd, options, undefined, servedPlugins).map(({ entry, record }): InstalledPlugin => {
							if (entry.scope === "dev") throw new Error(`dev extension ${entry.id} is not an installed package`);
							const { provenance, overriddenBy, ...rest } = entry;
							return {
								...rest,
								scope: entry.scope,
								...(provenance ? { provenance: { ...provenance, scope: entry.scope } } : {}),
								...(overriddenBy && overriddenBy !== "dev" ? { overriddenBy } : {}),
								kind: "extension",
								resources: {},
								manifest: extensionManifest(entry),
								trust: "trusted",
								...(record ? { record } : {}),
								extension: entry,
							};
						}),
					);
		return [...plugins, ...extensions];
	});
}
