// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { HUB_COMPONENT_KINDS, type HubComponentKind, type HubEntryKind } from "./views/hub-words.js";
export type HubRequirementRef = `${HubEntryKind}:${string}`;
/** Maximum signed or published hub index size accepted by publish preflight and client refresh (4 MiB). */
export const HUB_INDEX_MAX_BYTES = 4 * 1024 * 1024;

/** Length and count ceilings for editorial `lineage` fields on curated and synthesized rows. */
export const HUB_LINEAGE_LIMITS = {
	upstream: 256,
	upstreams: 32,
	revision: 128,
	license: 128,
	adaptation: 512,
	contribution: 512,
} as const;

/** A plugin manifest's `requires` entry: a plugin or skill by kind and name, no version. */
export function isHubRequirementRef(value: unknown): value is HubRequirementRef {
	return typeof value === "string" && /^(?:plugin|skill):[a-z0-9][a-z0-9.-]*$/u.test(value);
}

/** Plugin-backed package formats: they install through the plugin writer. A standalone extension has its own manifest and writer. */
export const HUB_PLUGIN_BACKED_KINDS: readonly Exclude<HubEntryKind, "extension">[] = ["plugin", "skill"];

export function isHubKind(value: unknown): value is HubEntryKind {
	return (
		value === "extension" ||
		(typeof value === "string" && HUB_PLUGIN_BACKED_KINDS.includes(value as Exclude<HubEntryKind, "extension">))
	);
}

export function isHubComponentKind(value: unknown): value is HubComponentKind {
	return typeof value === "string" && (HUB_COMPONENT_KINDS as readonly string[]).includes(value);
}

/** A package's published audit verdict. */
const HUB_AUDIT_STATES = ["pass", "warn", "fail", "unknown"] as const;
export type HubAuditState = (typeof HUB_AUDIT_STATES)[number];

export function isHubAuditState(value: unknown): value is HubAuditState {
	return typeof value === "string" && (HUB_AUDIT_STATES as readonly string[]).includes(value);
}

export const HUB_PROVIDES_LIMITS = { entries: 256, name: 128, description: 256 } as const;

export const HUB_TIERS = ["core", "verified", "listed"] as const;
