// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { PancodeSettings } from "../../core/config.js";
import type { SettingsAreaId as SettingsSectionId } from "../../core/settings-areas.js";
import { SETTINGS_AREAS as SETTINGS_SECTIONS } from "../../core/settings-areas.js";
/** The settings center's row, section and item types, its layout constants, and the per-setting scope. */
import type { SettingsLeafPath } from "../../core/settings-schema.js";
import { settingsChangeKind } from "../../core/settings-schema.js";
import type { RouteBreakerView } from "../../domains/dispatch/contract.js";
import type { InteropProposal } from "../../domains/interop/index.js";
import type { ProvidersContract } from "../../domains/providers/index.js";
import type { FleetHostSnapshot } from "../../domains/scheduling/cluster.js";
import type { SettingItem } from "../../engine/tui.js";
import type { SettingValueOrigin } from "./settings-presentation.js";

export const SECTION_LANE_WIDTH = 24;
/**
 * The width at which the live description earns its own column instead of a
 * footer strip. Same arithmetic as WIDE_LAYOUT_MIN_WIDTH below: two nested
 * frames sit above this body, each costing a border and a pad, so the body is
 * the terminal width less eight. A 120-column terminal renders at 112 and a
 * 119-column one at 111, so 112 is the floor that makes three columns start at
 * a real 120-column terminal.
 */
export const ULTRAWIDE_LAYOUT_MIN_WIDTH = 112;
/**
 * The design's degradation matrix wants the two-column layout at an 80-column
 * terminal. Two nested frames sit above this body (the application frame and
 * the overlay's own), each costing a border and a pad, so the body is the
 * terminal width less eight: 72 at an 80-column terminal, 68 at a 76-column
 * one. 72 therefore keeps an 80-column terminal two-column (left lane 24 +
 * divider + rows ~47) while anything narrower stays stacked.
 */
export const WIDE_LAYOUT_MIN_WIDTH = 72;
/**
 * The product's cut marker, as the help center and every list overlay use it.
 *
 * A setting key is an identifier the operator types into settings.yaml, and the
 * panel rendered `delegation.defaults.toolGovernanc` for
 * `delegation.defaults.toolGovernance` with nothing to say it was short. An
 * unmarked cut presents a fragment as the whole value, so every cell, row, and
 * explanation line in this overlay carries the marker.
 */
/**
 * Scope tells the operator where an edit lands. Derived from the config-change
 * classification (src/core/settings-change-kind.ts): hotReload/nextTurn knobs can
 * apply to the live session immediately, so they offer "this session only" vs
 * "save as the global default". restartRequired knobs cannot apply live, so the
 * overlay only offers a global save that a restart picks up.
 */
type SettingScope = "live" | "restart";

export const SETTINGS_SECTION_DESCRIPTIONS = Object.fromEntries(
	SETTINGS_SECTIONS.map((section) => [section.id, section.description]),
) as Record<SettingsSectionId, string>;

/** Rows that are not one setting: a connection, a fleet host, an endpoint, their actions, and the safety net's fact. */
export type EntryRowId =
	| "connections"
	| "safetyNet"
	| `connections.${string}`
	| `fleet.hosts.${string}`
	| `fleet.endpoints.${string}`;
export type GroupHeaderId = `settings.group.${string}`;
/** A setting's row is keyed by its path. */
export type SettingsCenterRowId =
	| SettingsLeafPath
	| EntryRowId
	| GroupHeaderId
	| "settings.more"
	| "maintenance.diagnostics"
	| "maintenance.editor";

export type SettingSubmenuBuilder = NonNullable<SettingItem["submenu"]>;
export type SettingsCenterLane = "sections" | "rows";
/**
 * Where the operator is in the Settings stack, independent of width. Narrow
 * terminals render one level at a time and wide ones render adjacent context,
 * but both share this state so Esc walks the same chain everywhere.
 */
export type SettingsNavigationDepth = "sections" | "rows" | "detail";

export type SettingsPresentationKind =
	| "setting"
	| "status"
	| "action"
	| "group-header"
	| "read-only-fact"
	| "destructive-action";

type SettingsValueTone = "neutral" | "healthy" | "degraded" | "unhealthy" | "unknown" | "activity";

export interface SettingsValueSegment {
	text: string;
	tone: SettingsValueTone;
}

export interface SettingsCenterItem extends SettingItem {
	id: SettingsCenterRowId;
	label: string;
	description: string;
	section: SettingsSectionId;
	configPath: string;
	affordance: string;
	scope: SettingScope;
	readOnly: boolean;
	presentationKind: SettingsPresentationKind;
	valueSegments: readonly SettingsValueSegment[];
	connectionConsole?: {
		health: SettingsValueSegment;
		id: string;
		roles: string;
		runtime: string;
		latency: string;
	};
	help?: string;
	valueHelp?: Readonly<Record<string, string>>;
	defaultValue?: string;
	/**
	 * What a free-text editor opens with when it differs from the rendered
	 * value. A row that renders its absence as prose such as `(session connection)`
	 * must not hand that prose to the editor, or the operator's typing lands
	 * behind it and the placeholder is written into settings.yaml.
	 */
	editValue?: string;
}

export interface SettingsCenterSection {
	id: SettingsSectionId;
	label: string;
	items: SettingsCenterItem[];
}

export interface SettingsCenterSelection {
	lane: SettingsCenterLane;
	depth: SettingsNavigationDepth;
	section: SettingsSectionId;
	rowIndex: number;
	rowId: SettingsCenterRowId | null;
	submenuOpen: boolean;
	filter: string;
}

export interface BuildSettingItemsOptions {
	onFleetSettingsChanged?: (settings: PancodeSettings) => void;
	providers?: ProvidersContract;
	/**
	 * Live settings source for submenus. The static `settings` snapshot is
	 * captured when the overlay opens; submenus must read through this so
	 * changing connection, then picking model lists models for the new connection.
	 */
	getSettings?: () => Readonly<PancodeSettings>;
	/** Re-derive rows after an action that changes what they show without a commit (a health probe). */
	requestRefresh?: () => void;
	/** Live fleet host snapshots (scheduling.fleet.list()); absent hides the host rows. */
	getFleetHosts?: () => ReadonlyArray<FleetHostSnapshot>;
	/** Live in-process dispatch breaker state per route; absent shows no breaker state. */
	getRouteBreakers?: () => ReadonlyArray<RouteBreakerView>;
	/** Run the API-key / OAuth connect flow for a connection; absent hides the action. `replaceKey` asks for a new key first. */
	connectConnection?: (connectionId: string, options?: { replaceKey?: boolean }) => Promise<void> | void;
	editConnection?: (connectionId: string) => void;
	/** The connect/probe operation currently acting on a connection, if any. */
	getConnectionOperation?: (connectionId: string) => "connect" | "probe" | null;
	/** Keeps the row grammar synchronized with the lifetime of connect/probe work. */
	onConnectionOperationChange?: (
		connectionId: string,
		operation: "connect" | "probe" | null,
		operationToken: object,
	) => void;
	/** Detected agents not yet wired; absent or empty hides the add action on the delegation.agents row. */
	getInteropProposals?: () => ReadonlyArray<InteropProposal>;
	settingOrigin?: (path: string) => SettingValueOrigin;
}

export function scopeForPath(path: string): SettingScope {
	// Read-only synthetic rows are not settings keys; keep them out of the restart-required fallback.
	if (path === "safetyNet" || path.startsWith("fleet.endpoints.")) return "live";
	return settingsChangeKind(path) === "restartRequired" ? "restart" : "live";
}
