// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import {
	HUB_DOMAIN_LABELS,
	HUB_DOMAINS,
	HUB_ENTRY_KINDS,
	HUB_LINEAGE_KINDS,
	HUB_LINEAGE_LABELS,
	type HubComponentKind,
	type HubDomain,
	type HubEntryKind,
	type HubLineage,
	type HubLineageKind,
	isHubDomain,
} from "../../core/views/hub-words.js";

/** The hub distributes three installable kinds: skill, plugin, and extension. */
export {
	HUB_DOMAIN_LABELS,
	HUB_DOMAINS,
	HUB_ENTRY_KINDS,
	HUB_LINEAGE_KINDS,
	HUB_LINEAGE_LABELS,
	type HubDomain,
	type HubEntryKind,
	type HubLineage,
	type HubLineageKind,
	isHubDomain,
};

import type { HUB_TIERS, HubAuditState, HubRequirementRef } from "../../core/hub-catalog.js";

export * from "../../core/hub-catalog.js";
export type { HubComponentKind };

/**
 * Retained temporarily while CLI and TUI lanes migrate off kind-plus-component tabs to `HubEntryKind`, `HubDomain`,
 * and `HubComponentKind`.
 */
export type HubCategory = HubEntryKind | HubComponentKind;

export type HubProvidedKind = HubComponentKind | "extension" | "mcp";

/**
 * Bounded, body-free hint carried by a catalog row. Generated for curated
 * packages from actual parsed runtime names (including MCP server ids);
 * optional in external indexes. A hint supports discovery only: it never
 * proves the package installs or loads.
 */
export interface HubProvidedResource {
	kind: HubProvidedKind;
	name: string;
	description?: string;
}

/**
 * Shorten to at most `limit` characters at the last word boundary, ending in an
 * ellipsis, so a clipped description never stops mid-word or reads as whole.
 * This is stored data (the pinned index, inventory JSON), so it carries the
 * Unicode ellipsis byte for byte whatever terminal pinned or read it; the CLI
 * text view draws that mark with `GLYPH.ellipsis`.
 */
export function clipAtWord(text: string, limit: number): string {
	if (text.length <= limit) return text;
	const room = limit - 1;
	if (room <= 0) return "…".slice(0, limit);
	// One character past the room tells whether the word at the edge ends there.
	const head = text.slice(0, room + 1);
	const space = head.search(/\s\S*$/u);
	const body = space > 0 ? head.slice(0, space) : text.slice(0, room);
	return `${body.replace(/[\s,;:]+$/u, "")}…`;
}

/** core: first-party; verified: reviewed against the checklist; listed: indexed, installed foreign. */
export type HubTier = (typeof HUB_TIERS)[number];

/** A community row's source: one repository, one exact commit, one package directory inside it. */
export interface HubRowSource {
	repo: string;
	commit: string;
	subdir: string;
}

/** The same record is used in bundled, user, and project hub indexes. */
export interface HubCatalogEntry {
	kind: HubEntryKind;
	name: string;
	description: string;
	sourceUrl: string;
	version?: string;
	sha256?: string;
	origin: "catalog" | "index" | "installed";
	requires?: HubRequirementRef[];
	/** Extension rows only: the one plugin this extension serves, so a plugin and its extension pair without reading package trees. */
	plugin?: string;
	/** Primary browse domain for all installable kinds. */
	category?: HubDomain;
	/** Editorial provenance badge and credits; honoured only for bundled and signed official indexes. */
	lineage?: HubLineage;
	audit?: HubAuditState;
	triggers?: string[];
	/** Absent means the package contents are unknown until explicit inspection. */
	provides?: HubProvidedResource[];
	/** A community row's exact source; `sourceUrl` then shows it as a tree URL at the commit. */
	source?: HubRowSource;
	/** Lowercase GitHub owner, or pancode for first-party plugins. */
	publisher?: string;
	/** SPDX expression. */
	license?: string;
	/** Honoured only for rows from the bundled or the verified remote index. */
	tier?: HubTier;
	/** Extension rows: digest of the capability envelope the row was reviewed with. */
	envelopeDigest?: string;
	/** Plugins with an mcp.json: digest of their MCP declarations. */
	mcpDigest?: string;
	/** Bundled first-party rows only: `upgrade --post-install` installs the plugin once into the user scope. */
	default?: true;
	/** Absolute path of the index file that produced this row. Discovery evidence; never written back. */
	index?: string;
}
