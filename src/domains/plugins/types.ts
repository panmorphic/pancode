// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { HubIdentity } from "../../core/hub-identity.js";
import type { LifecycleContext } from "../../core/hub-receipts.js";
import type { EgressPresetName } from "../../core/sandbox/types.js";

export type PluginScope = "user" | "project";
export type PluginResourceKind = "skills" | "prompts" | "agents" | "playbooks";
export type PluginComponentKind = "prompt" | "agent" | "skill" | "playbook" | "script" | "resource" | "tool";
export type PluginResources = Partial<Record<PluginResourceKind, string>>;

export interface PluginDiagnostic {
	type: "warning" | "error";
	message: string;
	path?: string;
	/** Machine-readable reason for writer refusals; message text is unchanged. */
	code?: PluginDiagnosticCode;
	/** The reviewed fact that changed, for `stale_plan`. */
	changed?: { scope: PluginScope; id: string; fact: keyof PluginExpectedCopy; expected: unknown; observed: unknown };
}
export type PluginDiagnosticCode = "stale_plan" | "locked" | "dependents";

/**
 * One reviewed copy fact. Every field present is rechecked inside the writer's
 * lock before any write; a mismatch refuses with `stale_plan`.
 */
export interface PluginExpectedCopy {
	scope: PluginScope;
	id: string;
	/** Set to `"extension"` for extension copies so absent copies observe `extensions/<id>` and `extension:<id>`. */
	namespace?: "plugin" | "extension";
	/**
	 * A full snapshot (default) also fails when a fact appears or disappears.
	 * `partial` checks only the facts listed; reserved for the digest-only
	 * update path that never reviewed the other facts.
	 */
	partial?: boolean;
	/** Install record present in that scope's state.json. */
	recorded: boolean;
	/** Observed full-tree digest, or absent. */
	tree: "absent" | string;
	enabled?: boolean;
	recordedDigest?: string;
	kind?: HubEntryKind;
	trust?: PluginTrust;
	/** Compared JSON-equal, so identical bytes with a different origin still stale a plan. */
	origin?: PluginOrigin;
}
export interface PluginExpectedState {
	copies: PluginExpectedCopy[];
}

export interface PluginComponent {
	kind: PluginComponentKind;
	id: string;
	path: string;
	requires?: string[];
}

export interface PancodePluginConfiguration {
	manifestVersion: 1;
	/** Absent in portable bundles means plugin. All kinds share the package lifecycle. */
	kind?: HubEntryKind;
	requires?: HubRequirementRef[];
	/** Built-in egress preset names this plugin requests for `safety.egress.main.presets`. */
	egressPresets?: EgressPresetName[];
	/** Up to three short first prompts, one plain line each, that the home screens offer. */
	starters?: string[];
	compatibility?: { pancode?: string };
	resources: PluginResources;
	components: PluginComponent[];
}

/** Standard identity stays canonical; `pancode` is the validated runtime projection. */
export interface PluginManifest {
	$schema: string;
	name: string;
	version?: string;
	description?: string;
	author?: { name?: string; email?: string; url?: string };
	homepage?: string;
	repository?: string;
	license?: string;
	keywords?: string[];
	extensions?: Record<string, Record<string, unknown>>;
	pancode: PancodePluginConfiguration;
}

export interface PluginCandidate {
	path: string;
	manifestPath?: string;
	manifest?: PluginManifest;
	valid: boolean;
	diagnostics: PluginDiagnostic[];
	contentDigest?: string;
	manifestDigest?: string;
}

/** Format of a foreign package as it was found on disk; author labels never set this. */
export const FOREIGN_PACKAGE_FORMATS = ["portable", "claude-code", "codex", "agent-skill"] as const;
export type ForeignPluginFormat = (typeof FOREIGN_PACKAGE_FORMATS)[number];
/**
 * `interop` is a package imported from an installed local agent; `import` is an
 * explicit source path or GitHub tree. Both always carry foreign trust.
 */
export type PluginOrigin =
	| { kind: "local" | "github"; source: string; commit?: string }
	| { kind: "catalog"; source: string; commit?: string; index: "bundled" | "remote" | "operator" }
	| { kind: "interop"; host: string; source: string; format?: ForeignPluginFormat; marketplace?: string }
	| {
			kind: "import";
			source: string;
			transport: "local" | "github";
			format: ForeignPluginFormat;
			/** The exact commit a GitHub import was fetched at. */
			commit?: string;
			host?: string;
			marketplace?: string;
	  };
export function isForeignPluginOrigin(origin: PluginOrigin | undefined): boolean {
	return origin !== undefined && (origin.kind === "interop" || origin.kind === "import");
}
export type PluginTrust = "trusted" | "foreign";

export interface PluginProvenance {
	id: string;
	scope: PluginScope;
	/** Path recorded in install state, when known. */
	sourcePath?: string;
	/** Canonical filesystem identity of the installed package root. */
	canonicalRoot: string;
	/** SHA-256 of the manifest bytes covered by the installed-tree digest. */
	manifestDigest: string;
	/** Installed-tree digest recorded at install and reverified on this load. */
	contentDigest: string;
	/** When this content was installed; installing the same content over itself keeps it. Absent on an extension's copy. */
	installedAt?: string;
}

export interface InstalledPlugin {
	id: string;
	kind?: HubEntryKind;
	/** Extension copy only: the plugin name this extension serves. */
	plugin?: string;
	trust?: PluginTrust;
	/** Where the install record says the package came from. */
	origin?: PluginOrigin;
	/** The validated install record from `plugins/state.json`, when present. */
	record?: PluginInstallRecord;
	/** Extension copy only: the full extension listing entry. */
	extension?: import("../extensions/types.js").InstalledExtension;
	name: string;
	version: string;
	description: string;
	scope: PluginScope;
	rootPath: string;
	manifestPath: string;
	enabled: boolean;
	valid: boolean;
	compatible: boolean;
	effective: boolean;
	/** Set on a project copy in a workspace whose project plugins the operator has not approved. */
	trustBlocked?: true;
	loadable: boolean;
	resources: PluginResources;
	manifest?: PluginManifest;
	provenance?: PluginProvenance;
	observedContentDigest?: string;
	overriddenBy?: PluginScope;
	diagnostics: PluginDiagnostic[];
}

export interface PluginResourceRoot {
	owner?: HubIdentity;
	id: string;
	scope: PluginScope;
	path: string;
	rootPath: string;
	source: string;
	provenance: PluginProvenance;
	generation: number;
	trust?: PluginTrust;
}

export interface PluginListOptions {
	cwd?: string;
	scope?: PluginScope;
	all?: boolean;
	kind?: HubEntryKind | undefined;
}

export interface PluginMutationOptions extends PluginListOptions {
	lifecycle?: LifecycleContext;
	expect?: PluginExpectedState;
}

export interface PluginInstallOptions extends PluginMutationOptions {
	force?: boolean;
	/** Optional hub pin, rechecked against the staged tree by the canonical writer. */
	expectedDigest?: string;
	expectedId?: string;
	expectedVersion?: string;
	/**
	 * A digest binds the install to exactly the extension capability envelope
	 * the operator reviewed. `null` says the reviewed package declared none;
	 * absent means the caller reviewed nothing to bind.
	 */
	expectedEnvelopeDigest?: string | null;
	/**
	 * Per-line approvals from the hub install card. When present, only approved
	 * lines are recorded (refused lines stay off); when omitted, low-level callers
	 * keep their direct-install default.
	 */
	approvals?: { program?: boolean; network?: boolean; model?: boolean; credentials?: boolean };
	/** Keep the durable source so a later update never resolves a discarded staging path. */
	source?: string;
	origin?: PluginOrigin;
	trust?: PluginTrust;
	expectedKind?: HubEntryKind;
	/** Who answers for the package; defaults to the GitHub owner of the origin, else local. */
	publisher?: string;
	/** The plugins whose `requires` brought this one into the same install. */
	requiredBy?: HubRequirementRef[];
}

/** Per-line approvals recorded from the hub card; absent entries stay off. */
export interface PackageLineApprovals {
	/** SHA-256 of the extension's program files and runtime declarations. */
	program?: string;
	/** Extension `runtime.permissions.net` allowed. */
	network?: true;
	/** Extension `runtime.services.model` / `embedding` allowed. */
	model?: true;
	/** Plugin remote MCP server credential headers allowed. */
	credentials?: true;
}

export interface PluginMutationResult {
	plugin?: InstalledPlugin;
	/** The content digest an install wrote into its record, for approving exactly that record. */
	contentDigest?: string;
	removed?: { id: string; scope: PluginScope; path: string };
	recovery?: { stateBackup?: string; packageBackup?: string };
	diagnostics: PluginDiagnostic[];
}

export interface PluginInstallRecord {
	kind: HubEntryKind;
	installedAt: string;
	source: string;
	origin: PluginOrigin;
	contentDigest: string;
	trust: PluginTrust;
	publisher: string;
	/** Extension only: digest of the approved capability envelope; absent when program is refused or no api 2 runtime exists. */
	envelopeDigest?: string;
	/** Per-line capability approvals granted by the operator on the install/allow card. */
	allow?: PackageLineApprovals;
	/** Extension only: the operator's choices for the host services the envelope declares. */
	services?: { model?: import("../extensions/types.js").ExtensionModelAssignment };
	/** The plugins whose `requires` brought this copy in; descriptive, outside the workspace-trust identity. */
	requiredBy?: HubRequirementRef[];
	/** Egress presets added to user settings when this plugin was approved; absent when none were added. */
	egressPresetsAdded?: EgressPresetName[];
}

export interface PluginSnapshot {
	version: 1;
	generation: number;
	cwd: string;
	digest: string;
	packages: ReadonlyArray<InstalledPlugin>;
	resourceRoots: Readonly<Record<PluginResourceKind, ReadonlyArray<PluginResourceRoot>>>;
}

import type { HubEntryKind, HubRequirementRef } from "./hub-types.js";
