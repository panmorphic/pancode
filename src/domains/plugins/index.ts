// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
export { bundledPluginCatalog } from "./catalog.js";
export { evaluatePancodeCompatibility, isSemanticVersion, satisfiesSemVerRange } from "./compatibility.js";
export {
	PLUGIN_EXTENSION_KEY,
	PLUGIN_SCHEMA,
	parsePluginManifest,
	pluginResourcePath,
	readPluginManifest,
} from "./discovery.js";
export { passDerived, withPluginDiscoveryPass } from "./discovery-pass.js";
export {
	discoverExtensionPackages,
	findExtensionManifestPath,
	isExtensionId,
	loadManifestFromRoot,
	parseExtensionManifest,
} from "./extension-discovery.js";
export {
	clipAtWord,
	HUB_DOMAIN_LABELS,
	HUB_DOMAINS,
	HUB_ENTRY_KINDS,
	HUB_INDEX_MAX_BYTES,
	HUB_LINEAGE_KINDS,
	HUB_LINEAGE_LABELS,
	type HubAuditState,
	type HubCatalogEntry,
	type HubCategory,
	type HubComponentKind,
	type HubDomain,
	type HubEntryKind,
	type HubLineage,
	type HubLineageKind,
	type HubProvidedResource,
	type HubRequirementRef,
	type HubTier,
	isHubAuditState,
	isHubComponentKind,
	isHubDomain,
	isHubKind,
} from "./hub-types.js";
export {
	assertPackageBase,
	auditPluginInstallRecords,
	type DroppedInstallRecord,
	type InstallRecordReport,
	installStateKey,
	parseInstallStateKey,
	readPluginInstallState,
	reportInvalidInstallRecordsAsRows,
} from "./install-store.js";
export { pluginContentDigest, pluginContentDigestWithCapture, pluginServerFilesDigest } from "./integrity.js";
export {
	type ExtensionSessionOverlay,
	extensionProgramDigest,
	type InstalledExtensionRecord,
	listExtensionEntries,
	listExtensionRecords,
	listInstalledExtensions,
	listInstalledPackages,
	listInstalledPlugins,
	newlyBrokenDependents,
	type PackageHoldKind,
	type PluginDependentBreak,
	packageNamespace,
	projectPackageHolds,
	projectPackageRoot,
	readPackageManifest,
} from "./listing.js";
export { extensionBaseDir, packageBaseDir, pluginBaseDir, pluginDataDir } from "./paths.js";
export {
	committedPluginResourceRoots,
	committedPluginSnapshot,
	enabledPluginResourceRoots,
	enabledPluginResourceRootsFor,
	pluginSnapshotFor,
	reloadPluginResources,
} from "./resources.js";
export { readServedPlugins } from "./served-plugins.js";
export { validateSkin } from "./skin-schema.js";
export { type OfferedStarter, offeredStarters } from "./starters.js";
export {
	assignExtensionModel,
	disablePlugin,
	enablePlugin,
	installExtension,
	installPlugin,
	observePluginCopy,
	PluginWriterRefusal,
	readPluginInstallRecord,
	recordPackageLineApprovals,
	recordPluginEgressPresetsAdded,
	removePlugin,
	repairPluginInstallRecords,
	withPluginScopeLock,
} from "./state.js";
export type {
	InstalledPlugin,
	PluginCandidate,
	PluginDiagnostic,
	PluginExpectedCopy,
	PluginExpectedState,
	PluginInstallRecord,
	PluginListOptions,
	PluginManifest,
	PluginMutationResult,
	PluginResourceKind,
	PluginScope,
	PluginSnapshot,
} from "./types.js";
