// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The settings taxonomy that /settings, `pancode configure` and the GUI share.
 * It groups the controls by what a person expects to find, so a schema prefix
 * never decides where a row lives. Recent & Pinned is the TUI's own landing
 * entry; configure and the GUI list the other seven. Keep it free of UI and I/O
 * imports.
 */
import { type SettingsPlacement, settingsLeafPlacement } from "./settings-schema.js";

export const SETTINGS_AREAS = [
	{
		id: "recent",
		label: "Everyday settings",
		description:
			"Start here to change how PanCode looks, replies, and asks for permission. Your pins and recent changes appear here too.",
	},
	{
		id: "models",
		label: "Models",
		description:
			"Where models come from and which one answers: connections, the chat model, reasoning, speed, and quick switching.",
	},
	{
		id: "chat",
		label: "Chat and display",
		description: "How replies show up and recover: output detail, streaming, alerts, retries, transcript, and guidance.",
	},
	{
		id: "workers",
		label: "Workers",
		description: "Workers and agents: default worker, hosts, limits, run history, and loops.",
	},
	{
		id: "context",
		label: "Context and memory",
		description: "How PanCode keeps long conversations useful and whether a background model records task memory.",
	},
	{
		id: "safety",
		label: "Safety and limits",
		description:
			"What PanCode may do without asking: autonomy, the safety judge, sandbox, approvals, review, and spending.",
	},
	{
		id: "workspace",
		label: "Workspace",
		description: "Files, Git, task copies, the hub, external agents, and plugins.",
	},
	{
		id: "advanced",
		label: "Advanced",
		description:
			"Rarely changed: timing and size limits, context tuning, experimental engines, raw collections, and setup tools.",
	},
] as const;

export type SettingsAreaId = (typeof SETTINGS_AREAS)[number]["id"];

/** An area by its exact id; no other word opens one. */
export function resolveSettingsArea(name: string): SettingsAreaId | undefined {
	const normalized = name.trim().toLowerCase();
	return SETTINGS_AREAS.find((area) => area.id === normalized)?.id;
}

/** Group labels in display order, per area. A row's group is the one its placement names. */
export const SETTINGS_AREA_GROUPS: Readonly<Record<SettingsAreaId, readonly string[]>> = {
	recent: ["Pinned", "Recent", "Suggested"],
	models: ["Connections", "Routes", "Reasoning & length", "Speed", "Quick switch", "Model tiers", "Funding"],
	chat: [
		"Appearance",
		"Replies",
		"Alerts",
		"Recovery",
		"Transcript",
		"Keyboard",
		"Guidance",
		"Updates",
		"Graphical app",
	],
	workers: ["Automatic routing", "Hosts", "Limits & retries", "Run history", "Loops"],
	context: ["Compaction", "Context cleanup", "Proactive memory", "Semantic search", "Wiki", "Home map"],
	safety: ["Autonomy", "Safety judge", "Worker approvals", "Sandbox", "Review", "Spending & tool limits"],
	workspace: ["New windows", "Git", "Task copies", "Store", "Hub", "External agents", "Plugins"],
	advanced: [
		"Maintenance",
		"Retry timing",
		"Worker timing",
		"External agent timing",
		"Size limits",
		"Context tuning",
		"Experimental",
		"Telemetry",
		"Raw collections",
		"Other",
	],
};

/** Whole-value JSON editors that no person should meet before the rest of a section. */
const RAW_COLLECTIONS: ReadonlySet<string> = new Set([
	"fleet.rosters",
	"fleet.hosts",
	"routes",
	"routeSets",
	"funding",
]);
const place = (area: SettingsAreaId, group = ""): SettingsPlacement => ({ area, group });

/**
 * Where a setting or an entry row lives on every surface that lists settings. A settings path takes the place the
 * schema states for it; anything unplaced falls into Advanced "Other" so no row is unreachable.
 */
export function settingsPlacementForPath(path: string): SettingsPlacement {
	if (path === "connections[].funding") return place("models", "Funding");
	if (path === "connections[].data" || path === "connections" || path.startsWith("connections."))
		return place("models", "Connections");
	if (path.startsWith("maintenance.")) return place("advanced", "Maintenance");
	if (RAW_COLLECTIONS.has(path)) return place("advanced", "Raw collections");
	if (path === "safetyNet") return place("safety", "Autonomy");
	if (path === "fleet.endpoints" || path.startsWith("fleet.endpoints.")) return place("workers", "Hosts");
	return settingsLeafPlacement(path) ?? place("advanced", "Other");
}

/** The area a person is sent to for a setting path. */
export function settingsAreaForPath(path: string): SettingsAreaId {
	return settingsPlacementForPath(path).area;
}

export type SharedSettingsAreaId = Exclude<SettingsAreaId, "recent">;
/** The areas `pancode configure` and the GUI list: every area but the TUI's Recent & Pinned. */
export const SHARED_SETTINGS_AREAS = SETTINGS_AREAS.filter(
	(area): area is Extract<(typeof SETTINGS_AREAS)[number], { id: SharedSettingsAreaId }> => area.id !== "recent",
);

/** An area `pancode configure` and the GUI list, by id; the TUI's Recent & Pinned is not one. */
export function resolveSharedSettingsArea(name: string): SharedSettingsAreaId | undefined {
	const area = resolveSettingsArea(name);
	return area === "recent" ? undefined : area;
}
