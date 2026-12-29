// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * One install/allow card shared by the terminal `/hub` overlay, `pancode hub` CLI,
 * and the web page. Pure and browser-safe (no Node imports), so every surface
 * renders the exact same lines in the exact same order.
 */

export const HUB_APPROVAL_LINES = ["program", "servers", "network", "model", "credentials"] as const;
export type HubApprovalLine = (typeof HUB_APPROVAL_LINES)[number];
export type HubCardLineKind = "text" | HubApprovalLine;
export type HubCardDecision = "included" | "auto" | "unchanged" | "off" | "ask";

export interface HubCardLine {
	kind: HubCardLineKind;
	title: string;
	summary: string;
	details: string[];
	/** On update: what grew or changed beyond the approved copy. */
	growth?: string[];
	decision: HubCardDecision;
	note?: string;
}

export interface HubCardServerInput {
	id: string;
	/** Command + args for stdio, or endpoint URL for HTTP. */
	target: string;
	/** Bundled core plugin starting its own file with `node`: needs no separate yes. */
	bundledNode?: boolean;
	/** Already trusted for this exact declaration and server files on update. */
	unchanged?: boolean;
	/** What changed on update, when changed. */
	change?: string;
}

export interface HubCardNetworkInput {
	/** Built-in egress presets (`preset (host:port, ...)`). */
	egressPresets?: ReadonlyArray<{ preset: string; origins: ReadonlyArray<string>; granted?: boolean }>;
	/** Project-scope egress presets are reported, never written to user settings. */
	egressProjectIgnored?: boolean;
	/** Extension declares `runtime.permissions.net: true`. */
	programNet?: boolean;
	/** MCP servers that can reach the network in sandboxed fleet workers. */
	workerServers?: ReadonlyArray<{ id: string; detail: string }>;
	/** True when every declared network grant is already allowed and unchanged on update. */
	unchanged?: boolean;
	growth?: ReadonlyArray<string>;
}

export interface HubCardModelInput {
	embedding?: boolean;
	completions?: { sessionTokens: number; maxOutputTokens: number; assigned?: string };
	unchanged?: boolean;
	growth?: ReadonlyArray<string>;
}

export interface HubCardCredentialsInput {
	routes: ReadonlyArray<string>;
	unchanged?: boolean;
	growth?: ReadonlyArray<string>;
}

export interface HubCardProgramInput {
	lines: ReadonlyArray<string>;
	seatBelt: string;
	digest?: string;
	unchanged?: boolean;
	growth?: ReadonlyArray<string>;
}

export interface HubCardStepInput {
	resources?: ReadonlyArray<{ kind: string; name: string; valid?: boolean }>;
	program?: HubCardProgramInput;
	servers?: ReadonlyArray<HubCardServerInput>;
	network?: HubCardNetworkInput;
	model?: HubCardModelInput;
	credentials?: HubCardCredentialsInput;
	/** Pre-built lines when a plan already carries them. */
	card?: ReadonlyArray<HubCardLine>;
}

const TEXT_KINDS = new Set(["skill", "prompt", "agent", "playbook"]);

/** Parse comma- or space-separated approval line names, refusing unknown values. */
export function parseHubApprovalLines(raw: ReadonlyArray<string>): { lines: HubApprovalLine[]; unknown: string[] } {
	const seen = new Set<HubApprovalLine>();
	const unknown: string[] = [];
	for (const chunk of raw) {
		for (const part of chunk.split(",")) {
			const name = part.trim().toLowerCase();
			if (!name) continue;
			if ((HUB_APPROVAL_LINES as readonly string[]).includes(name)) seen.add(name as HubApprovalLine);
			else unknown.push(name);
		}
	}
	return { lines: [...seen], unknown };
}

export function requestedHubLines(card: readonly HubCardLine[]): HubApprovalLine[] {
	return card.flatMap((line) => (line.kind !== "text" && line.decision === "ask" ? [line.kind] : []));
}

/** Group text components by kind: `"2 skills: a, b; 1 agent: c"`. */
export function summarizeTextComponents(
	items: ReadonlyArray<{ kind: string; name: string; valid?: boolean }>,
	detail = false,
): string {
	const groups = new Map<string, string[]>();
	for (const item of items) {
		if (!TEXT_KINDS.has(item.kind)) continue;
		const clean = item.name.replace(/^[^:\s]+:/u, "");
		const label = item.valid === false ? `${clean} (invalid)` : clean;
		groups.set(item.kind, [...(groups.get(item.kind) ?? []), label]);
	}
	return [...groups]
		.map(([kind, names]) => {
			const shown = detail || names.length <= 4 ? names : names.slice(0, 3);
			const more = names.length - shown.length;
			return `${names.length} ${names.length === 1 ? kind : `${kind}s`}: ${shown.join(", ")}${more > 0 ? `, and ${more} more` : ""}`;
		})
		.join("; ");
}

/**
 * Build the card lines for one package step: only the lines the package actually
 * holds, in canonical order (`text`, `program`, `servers`, `network`, `model`, `credentials`).
 */
export function buildStepCardLines(input: HubCardStepInput, options: { detail?: boolean } = {}): HubCardLine[] {
	if (input.card) return [...input.card];
	const lines: HubCardLine[] = [];

	const textItems = (input.resources ?? []).filter((item) => TEXT_KINDS.has(item.kind));
	if (textItems.length > 0) {
		lines.push({
			kind: "text",
			title: "Text",
			summary: summarizeTextComponents(textItems, options.detail),
			details: [],
			decision: "included",
			note: "comes with the install",
		});
	}

	if (input.program) {
		const { program } = input;
		lines.push({
			kind: "program",
			title: "Own program",
			summary: program.unchanged
				? "unchanged from the approved copy"
				: program.growth?.length
					? `changed (${program.growth.length} ${program.growth.length === 1 ? "change" : "changes"})`
					: "runs extension code within its capability envelope",
			details: [...program.lines, program.seatBelt, ...(program.digest ? [`Envelope sha256 ${program.digest}`] : [])],
			...(program.growth?.length ? { growth: [...program.growth] } : {}),
			decision: program.unchanged ? "unchanged" : "ask",
			...(program.unchanged ? { note: "already allowed for this envelope and files" } : {}),
		});
	}

	if (input.servers && input.servers.length > 0) {
		const autoOnly = input.servers.every((server) => server.bundledNode);
		const askServers = input.servers.filter((server) => !server.bundledNode && !server.unchanged);
		const growth = input.servers.flatMap((server) => (server.change ? [`${server.id}: ${server.change}`] : []));
		const decision: HubCardDecision = autoOnly ? "auto" : askServers.length === 0 ? "unchanged" : "ask";
		lines.push({
			kind: "servers",
			title: "MCP servers",
			summary: input.servers.map((server) => `${server.id} (${server.target})`).join("; "),
			details: input.servers.map((server) => {
				const tag = server.bundledNode ? " [bundled node, no yes needed]" : server.unchanged ? " [already trusted]" : "";
				return `${server.id}: ${server.target}${tag}`;
			}),
			...(growth.length > 0 ? { growth } : {}),
			decision,
			...(autoOnly
				? { note: "bundled plugin running its own file with node; needs no separate yes" }
				: decision === "unchanged"
					? { note: "already trusted for this declaration and files" }
					: {}),
		});
	}

	if (input.network) {
		const net = input.network;
		const presets = net.egressPresets ?? [];
		const workerServers = net.workerServers ?? [];
		const missingPresets = net.egressProjectIgnored ? [] : presets.filter((entry) => !entry.granted);
		const hasAny = presets.length > 0 || net.programNet === true || workerServers.length > 0;
		if (hasAny) {
			const parts: string[] = [];
			const details: string[] = [];
			if (presets.length > 0) {
				const list = presets.map((entry) => `${entry.preset} (${entry.origins.join(", ")})`).join("; ");
				parts.push(`egress presets: ${presets.map((entry) => entry.preset).join(", ")}`);
				details.push(
					net.egressProjectIgnored
						? `Egress presets (project scope never changes user settings): ${list}`
						: `Egress presets (user safety.egress.main.presets): ${list}`,
				);
			}
			if (net.programNet) {
				parts.push("program network");
				details.push("Program: may use the network inside its OS sandbox");
			}
			if (workerServers.length > 0) {
				parts.push(`worker servers: ${workerServers.map((server) => server.id).join(", ")}`);
				for (const server of workerServers)
					details.push(`Sandboxed worker access for MCP server ${server.id}: ${server.detail}`);
			}
			const needsGrant = missingPresets.length > 0 || net.programNet === true || workerServers.length > 0;
			const decision: HubCardDecision = !needsGrant ? "auto" : net.unchanged ? "unchanged" : "ask";
			const note = !needsGrant
				? net.egressProjectIgnored
					? "project-scope plugins never modify user settings"
					: "egress presets already granted"
				: net.unchanged
					? "already allowed"
					: undefined;
			lines.push({
				kind: "network",
				title: "Network",
				summary: parts.join("; "),
				details,
				...(net.growth?.length ? { growth: [...net.growth] } : {}),
				decision,
				...(note ? { note } : {}),
			});
		}
	}

	if (input.model && (input.model.embedding || input.model.completions)) {
		const { model } = input;
		const parts: string[] = [];
		const details: string[] = [];
		if (model.completions) {
			parts.push(
				`completions (up to ${model.completions.sessionTokens} tokens/session, ${model.completions.maxOutputTokens}/reply)`,
			);
			details.push(
				`Model completions: up to ${model.completions.sessionTokens} tokens a session and ${model.completions.maxOutputTokens} a reply${model.completions.assigned ? ` (assigned: ${model.completions.assigned})` : "; assign with pancode extensions services"}`,
			);
		}
		if (model.embedding) {
			parts.push("embeddings");
			details.push("Embeddings: requests to the configured embedding model");
		}
		lines.push({
			kind: "model",
			title: "Model",
			summary: parts.join("; "),
			details,
			...(model.growth?.length ? { growth: [...model.growth] } : {}),
			decision: model.unchanged ? "unchanged" : "ask",
			...(model.unchanged ? { note: "already allowed" } : {}),
		});
	}

	if (input.credentials && input.credentials.routes.length > 0) {
		const { credentials } = input;
		lines.push({
			kind: "credentials",
			title: "Credentials",
			summary: `${credentials.routes.length} stored credential ${credentials.routes.length === 1 ? "header" : "headers"}`,
			details: [...credentials.routes],
			...(credentials.growth?.length ? { growth: [...credentials.growth] } : {}),
			decision: credentials.unchanged ? "unchanged" : "ask",
			...(credentials.unchanged ? { note: "already allowed" } : {}),
		});
	}

	return lines;
}

/** Exact CLI command to turn on one or more refused lines later. */
export function hubAllowCommand(
	ref: string,
	lines: ReadonlyArray<HubApprovalLine>,
	scope?: "user" | "project",
): string {
	const flag = scope ? ` --${scope}` : "";
	return `pancode hub allow ${ref} ${lines.join(",")}${flag}`;
}

export function hubOffMessages(
	entries: readonly { ref: string; scope: "user" | "project"; lines: readonly HubApprovalLine[] }[],
): string[] {
	return entries.flatMap(({ ref, scope, lines }) =>
		lines.map((line) => `${ref} (${scope}): ${line} off; ${hubAllowCommand(ref, [line], scope)}`),
	);
}

/** Plain-text card lines for terminal CLI output (and any plain surface). */
export function formatHubCardPlain(lines: ReadonlyArray<HubCardLine>): string[] {
	const out: string[] = [];
	for (const line of lines) {
		const badge =
			line.decision === "included"
				? "included"
				: line.decision === "off"
					? "unchanged, off"
					: line.decision === "auto"
						? "no yes needed"
						: line.decision === "unchanged"
							? "unchanged, allowed"
							: "default: no";
		out.push(`  ${line.kind} (${badge}): ${line.summary}`);
		if (line.growth?.length) {
			out.push("    grew/changed:");
			for (const change of line.growth) out.push(`      + ${change}`);
		}
		for (const detail of line.details) out.push(`    ${detail}`);
		if (line.note && line.decision !== "included") out.push(`    (${line.note})`);
	}
	return out;
}
