// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Single installed-package listing for plugins, skills, and extensions over `plugins/state.json`. */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import {
	capabilityEnvelope,
	envelopeDigest as envelopeDigestOf,
	type PancodeExtensionManifest,
} from "@pancode/sdk/pack";
import { sha256Hex } from "../../core/hash.js";
import { packRevokedMessage, revokedHubDigests } from "../../core/hub-revocations.js";
import { isPluginId } from "../../core/plugin-id.js";
import { isRecord } from "../../core/type-guards.js";
import { verifiedCandidate } from "../../core/verified-tree.js";
import { projectPackageTrust } from "../../core/workspace-trust.js";
import type {
	ExtensionListOptions,
	ExtensionLoadScope,
	InstalledExtension,
	ServedPluginReader,
} from "../extensions/types.js";
import { evaluatePancodeCompatibility } from "./compatibility.js";
import { readPluginManifest } from "./discovery.js";
import { passDerived, passPluginCandidate } from "./discovery-pass.js";
import { loadManifestFromRoot } from "./extension-discovery.js";
import type { HubEntryKind, HubRequirementRef } from "./hub-types.js";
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
import { pluginContentDigest, pluginContentDigestWithCapture } from "./integrity.js";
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
	captured?: ReadonlyMap<string, Buffer>;
}
export interface ExtensionSessionOverlay {
	devRecords(): InstalledExtensionRecord[];
	muted(): ReadonlySet<string>;
}
export type PackageHoldKind = "text" | "code" | "servers" | "network";
export type PreparedSource =
	| {
			ok: true;
			kind: HubEntryKind;
			id: string;
			version?: string;
			digest: string;
			compatRange?: string;
			envelope?: string;
			extensionManifest?: PancodeExtensionManifest;
			diagnostics: PluginDiagnostic[];
	  }
	| { ok: false; diagnostics: PluginDiagnostic[] };

export function packageNamespace(kind: HubEntryKind | undefined): "extension" | "plugin" {
	return kind === "extension" ? "extension" : "plugin";
}
const scopeRank = (scope: ExtensionLoadScope): number => (scope === "dev" ? 3 : scope === "project" ? 2 : 1);
const errDiag = (message: string, at?: string): PluginDiagnostic => ({
	type: "error",
	message,
	...(at ? { path: at } : {}),
});
const fail = (message: string, at?: string): PreparedSource => ({ ok: false, diagnostics: [errDiag(message, at)] });
const extManifest = (m: Pick<PancodeExtensionManifest, "id" | "version" | "description">): PluginManifest => ({
	$schema: "",
	name: m.id,
	version: m.version,
	description: m.description,
	pancode: { manifestVersion: 1, kind: "extension", resources: {}, components: [] },
});

/** Picks `plugin.json` or `pancode-extension.yaml` by file present, hashing before reading (item 228). */
export function readPackageSource(root: string, expectedKind?: HubEntryKind): PreparedSource {
	const isExt = expectedKind === "extension";
	if (!lexists(root)) return fail(`${isExt ? "extension" : "plugin"} manifest not found`, root);
	if (existsSync(path.join(root, "plugin.json"))) {
		const c = readPluginManifest(root);
		if (!c.valid || !c.manifest || !c.contentDigest) return { ok: false, diagnostics: c.diagnostics };
		const { name: id, version, pancode } = c.manifest;
		return {
			ok: true,
			kind: pancode.kind ?? "plugin",
			id,
			digest: c.contentDigest,
			diagnostics: c.diagnostics,
			...(version ? { version } : {}),
			...(pancode.compatibility?.pancode ? { compatRange: pancode.compatibility.pancode } : {}),
		};
	}
	let digest: string;
	try {
		digest = pluginContentDigest(root);
	} catch (error) {
		return fail(`extension source cannot be verified: ${error instanceof Error ? error.message : String(error)}`, root);
	}
	const c = loadManifestFromRoot(root);
	if (!c.manifestPath && !c.manifest)
		return fail(isExt ? "extension manifest not found" : "no plugin.json or pancode-extension.yaml found", root);
	if (!c.valid || !c.manifest) return { ok: false, diagnostics: c.diagnostics };
	if (lexists(path.join(root, "state.json")))
		return fail("extension package must not contain a root state.json, which belongs to install state", root);
	const m = c.manifest;
	const envelope = m.runtimeV2 ? envelopeDigestOf(capabilityEnvelope(m.runtimeV2, m.plugin)) : undefined;
	return {
		ok: true,
		kind: "extension",
		id: m.id,
		version: m.version,
		digest,
		extensionManifest: m,
		diagnostics: c.diagnostics,
		...(m.compatibility?.pancode ? { compatRange: m.compatibility.pancode } : {}),
		...(envelope ? { envelope } : {}),
	};
}

/** Picks `plugin.json` or `pancode-extension.yaml` for inspection and validation. */
export function readPackageManifest(root: string): PluginCandidate {
	if (existsSync(path.join(root, "plugin.json"))) return readPluginManifest(root);
	const c = loadManifestFromRoot(root);
	if (!c.manifestPath && !c.manifest)
		return { path: root, valid: false, diagnostics: [errDiag("no plugin.json or pancode-extension.yaml found", root)] };
	const { manifest, ...details } = c;
	return {
		...details,
		...(manifest ? { manifest: extManifest(manifest) } : {}),
		...(c.valid ? { contentDigest: pluginContentDigest(root) } : {}),
	};
}

function readMcpHolds(root: string): { servers: boolean; remote: boolean } {
	try {
		const mcpPath = path.join(root, "mcp.json");
		const stat = lstatSync(mcpPath);
		if (!stat.isFile() || stat.isSymbolicLink()) return { servers: false, remote: false };
		const raw = JSON.parse(readFileSync(mcpPath, "utf8")) as unknown;
		const list = isRecord(raw) && isRecord(raw.mcpServers) ? Object.values(raw.mcpServers) : [];
		return {
			servers: list.length > 0,
			remote: list.some((s) => isRecord(s) && typeof s.url === "string" && s.url.length > 0),
		};
	} catch {
		return { servers: false, remote: false };
	}
}

/** What one project-installed plugin or extension holds (`text`, `code`, `servers`, `network`), without executing code. */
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
		const m = loadManifestFromRoot(root).manifest;
		if (!m) return null;
		if (m.runtimeV2 || m.capabilities || lexists(path.join(root, "hooks.yaml"))) holds.push("code");
		if (m.runtimeV2?.permissions.net) holds.push("network");
		return holds;
	}
	const m = readPluginManifest(root).manifest;
	if (!m) return null;
	const comps = m.pancode.components;
	if (
		Object.values(m.pancode.resources).some(Boolean) ||
		comps.some((c) => c.kind !== "script" && c.kind !== "tool") ||
		lexists(path.join(root, "SKILL.md"))
	)
		holds.push("text");
	if (comps.some((c) => c.kind === "script" || c.kind === "tool")) holds.push("code");
	const mcp = readMcpHolds(root);
	if (mcp.servers) holds.push("servers");
	if ((m.pancode.egressPresets?.length ?? 0) > 0 || mcp.remote) holds.push("network");
	return holds;
}

function recordRefusal(
	read: InstallStateRead,
	key: string,
	ns: "plugin" | "extension",
	id: string,
	file: string,
	root: string,
): PluginDiagnostic {
	if (read.status === "corrupt") return errDiag(`${ns} install state cannot be read: ${read.message}`, file);
	if (ns === "extension" && read.status === "absent")
		return errDiag(
			"extension install state is absent; installed content cannot be verified; reinstall with --force",
			file,
		);
	const bad = read.invalid.find((entry) => entry.id === key);
	if (bad)
		return errDiag(
			`install record installed.${key} is invalid (${bad.reason}), so the package is not loaded; run \`pancode doctor --fix\` to drop it, then \`pancode hub install ${bad.pack}\``,
			file,
		);
	return errDiag(
		ns === "extension"
			? `extension ${id} is not recorded in install state; reinstall with --force`
			: "plugin is not recorded in install state; install it through pancode hub install",
		ns === "extension" ? file : root,
	);
}

function verifyExtContent(
	root: string,
	manifestPath: string,
	em: PancodeExtensionManifest | undefined,
	saved: PluginInstallRecord,
	id: string,
	diagnostics: PluginDiagnostic[],
): { verified: boolean; observedDigest?: string; manifestDigest?: string; captured?: ReadonlyMap<string, Buffer> } {
	const mName = path.basename(manifestPath);
	try {
		const res = pluginContentDigestWithCapture(root, {
			capture: [...(manifestPath !== root ? [mName] : []), "hooks.yaml"],
		});
		let verified = res.digest === saved.contentDigest;
		if (verified && em?.runtimeV2) {
			const cur = envelopeDigestOf(capabilityEnvelope(em.runtimeV2, em.plugin));
			if (saved.envelopeDigest !== cur) {
				verified = false;
				diagnostics.push(
					errDiag(
						saved.envelopeDigest
							? `installed extension capability envelope differs from the one recorded at install (recorded ${saved.envelopeDigest}, current ${cur}); reinstall to review it`
							: `extension ${id} has no recorded capability envelope; reinstall to review what it may do`,
						root,
					),
				);
			}
		}
		if (!verified) {
			diagnostics.push(
				errDiag(
					`installed extension content drift detected (expected ${saved.contentDigest}, observed ${res.digest})`,
					root,
				),
			);
			return { verified: false, observedDigest: res.digest };
		}
		const bytes = manifestPath !== root ? res.captured.get(mName) : undefined;
		return {
			verified: true,
			observedDigest: res.digest,
			captured: res.captured,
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
	ns: "plugin",
	scope: PluginScope,
	cwd: string,
	read: InstallStateRead,
	onlyId?: string,
): InstalledPlugin[];
function scanScope(
	ns: "extension",
	scope: PluginScope,
	cwd: string,
	read: InstallStateRead,
	onlyId?: string,
): InstalledExtensionRecord[];
function scanScope(
	ns: "plugin" | "extension",
	scope: PluginScope,
	cwd: string,
	read: InstallStateRead,
	onlyId?: string,
): Array<InstalledPlugin | InstalledExtensionRecord> {
	const isExt = ns === "extension";
	const base = isExt ? extensionBaseDir(scope, cwd) : pluginBaseDir(scope, cwd);
	if (!lexists(base)) return [];
	const stateFile = pluginStatePath(scope, cwd);
	let names: string[];
	try {
		assertPackageBase(ns, scope, cwd);
		names = readdirSync(base, { withFileTypes: true })
			.sort((a, b) => a.name.localeCompare(b.name))
			.filter(
				(e) => (isExt ? e.isDirectory() && !e.name.startsWith(".") : isPluginId(e.name)) && (!onlyId || e.name === onlyId),
			)
			.map((e) => e.name);
	} catch (error) {
		const diag = errDiag(
			`${ns} directory cannot be read: ${error instanceof Error ? error.message : String(error)}`,
			base,
		);
		const bad = {
			id: `invalid-${scope}-${ns}-root`,
			name: `${isExt ? "Extension" : "Plugin"} installation directory`,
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
		return [isExt ? { entry: bad } : { ...bad, resources: {} }];
	}
	const revoked = revokedHubDigests();
	return names.map((dirName) => {
		const rootPath = path.join(base, dirName);
		const extCand = isExt ? verifiedCandidate("extension", rootPath, loadManifestFromRoot) : undefined;
		const plgCand = isExt
			? undefined
			: passPluginCandidate(rootPath, (root) => verifiedCandidate("plugin", root, readPluginManifest));
		const em = extCand?.manifest;
		const pm = plgCand?.manifest;
		const diagnostics = [...(extCand?.diagnostics ?? plgCand?.diagnostics ?? [])];
		const id = em?.id ?? dirName;
		const manifestPath =
			(isExt ? extCand?.manifestPath : plgCand?.manifestPath) ?? (isExt ? rootPath : path.join(rootPath, "plugin.json"));
		if (pm && pm.name !== id)
			diagnostics.push(errDiag(`installed directory ${id} does not match plugin identity ${pm.name}`, rootPath));
		const stateKey = installStateKey(id, ns);
		const saved = read.state.installed[stateKey];
		let observedDigest = plgCand?.contentDigest;
		let manifestDigest = plgCand?.manifestDigest;
		let captured: ReadonlyMap<string, Buffer> | undefined;
		let contentVerified = false;
		if (read.status !== "valid" || !saved) diagnostics.push(recordRefusal(read, stateKey, ns, id, stateFile, rootPath));
		else if (isExt) {
			({
				verified: contentVerified,
				observedDigest,
				manifestDigest,
				captured,
			} = verifyExtContent(rootPath, manifestPath, em, saved, id, diagnostics));
		} else if (observedDigest !== saved.contentDigest)
			diagnostics.push(
				errDiag(
					`installed plugin content drift detected (expected ${saved.contentDigest}, observed ${observedDigest ?? "unreadable"})`,
					rootPath,
				),
			);
		else contentVerified = true;

		const range = isExt ? em?.compatibility?.pancode : pm?.pancode.compatibility?.pancode;
		const compatible = range === undefined || evaluatePancodeCompatibility(range).satisfied;
		if (!compatible && !isExt) diagnostics.push(errDiag(`plugin requires PanCode ${range}`, manifestPath));
		const revKey = saved?.contentDigest ?? observedDigest;
		const revocation = revKey ? revoked.get(revKey) : undefined;
		if (revocation) {
			contentVerified = false;
			diagnostics.push(errDiag(packRevokedMessage(id, revocation), rootPath));
		}
		const valid =
			(isExt ? em !== undefined && Boolean(extCand?.valid) : Boolean(plgCand?.valid) && pm?.name === id) &&
			contentVerified &&
			!revocation;
		const provenance =
			valid && manifestDigest && saved
				? {
						id,
						scope,
						sourcePath: saved.source,
						canonicalRoot: realpathSync(rootPath),
						manifestDigest,
						contentDigest: saved.contentDigest,
						...(isExt ? {} : { installedAt: saved.installedAt }),
					}
				: undefined;
		const baseItem = {
			id,
			name: (isExt ? em?.name : pm?.name) ?? id,
			version: (isExt ? em?.version : pm?.version) ?? (isExt ? "unknown" : "0.0.0"),
			description:
				(isExt ? em?.description : pm?.description) ?? (isExt ? "Installed extension has an invalid manifest." : ""),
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
		if (isExt) {
			const entry: InstalledExtension = {
				...baseItem,
				...(em?.capabilities ? { capabilities: em.capabilities } : {}),
				...(em?.runtimeV2 ? { runtimeV2: em.runtimeV2 } : {}),
				...(em?.plugin ? { plugin: em.plugin } : {}),
			};
			return { entry, ...(saved ? { record: saved } : {}), ...(provenance && captured ? { captured } : {}) };
		}
		return {
			...baseItem,
			kind: saved?.kind ?? pm?.pancode.kind ?? "plugin",
			trust: saved?.trust ?? "trusted",
			...(saved ? { origin: saved.origin, record: saved } : {}),
			resources: pm?.pancode.resources ?? {},
			...(pm ? { manifest: pm } : {}),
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

function blockUntrustedProject(
	entries: ReadonlyArray<PrecedenceItem>,
	kind: "plugin" | "extension",
	cwd: string,
): void {
	const project = entries.filter((e) => e.scope === "project");
	if (!project.length) return;
	const trust = projectPackageTrust(cwd, "plugins");
	const suffix =
		kind === "extension"
			? "review with pancode config trust plugins"
			: "review it with /trust in a session, or pancode config trust plugins in a shell and then /reload hub";
	for (const entry of project) {
		if (trust.approvedIds.has(installStateKey(entry.id, kind))) continue;
		entry.trustBlocked = true;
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

export function newlyBrokenDependents(
	entries: ReadonlyArray<InstalledPlugin>,
	mutation: { scope: PluginScope; id: string; operation: "disable" | "remove"; kind?: HubEntryKind },
): { newlyBroken: PluginDependentBreak[]; preexisting: PluginDependentBreak[]; effectiveAfter?: InstalledPlugin } {
	const ns = packageNamespace(mutation.kind);
	const same = (e: InstalledPlugin) =>
		e.id === mutation.id && e.scope === mutation.scope && packageNamespace(e.kind) === ns;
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
	const effectiveAfter = after.find((e) => e.id === mutation.id && packageNamespace(e.kind) === ns && e.effective);
	return { newlyBroken, preexisting, ...(effectiveAfter ? { effectiveAfter } : {}) };
}

const keepDefault = (e: PrecedenceItem) =>
	e.effective || e.trustBlocked || e.consentPending || !e.valid || !e.compatible;

export function listInstalledPlugins(
	cwd = process.cwd(),
	options: PluginListOptions & { id?: string } = {},
): InstalledPlugin[] {
	const scopes: PluginScope[] = options.scope ? [options.scope] : ["user", "project"];
	const entries = scopes.flatMap((scope) =>
		scanScope("plugin", scope, cwd, readPluginInstallState(scope, cwd), options.id),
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
	const scopes: PluginScope[] = options.scope ? [options.scope] : ["user", "project"];
	const records = scopes.flatMap((scope) =>
		scanScope("extension", scope, cwd, readPluginInstallState(scope, cwd), options.id),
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
							manifest: extManifest(entry),
							trust: "trusted",
							...(record ? { record } : {}),
							extension: entry,
						};
					}),
				);
	return [...plugins, ...extensions];
}
