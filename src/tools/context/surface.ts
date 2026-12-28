// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import type { PancodeSettings } from "../../core/config.js";
import { semanticUsable } from "../../core/config.js";
import { ToolNames } from "../../core/tool-names.js";
import { SEMANTIC_SOURCE_KINDS } from "../../domains/semantic/types.js";
import { StringEnum } from "../../engine/ai.js";
import type { ToolSurface } from "../lazy-tool.js";

/** Session settings fix the advertised semantic capability at registration (#432). */
export function createContextToolSurface(
	settings?: Pick<PancodeSettings, "connections" | "routes" | "routeSets" | "context">,
): ToolSurface {
	const usable = semanticUsable(settings);
	return {
		name: ToolNames.Context,
		description:
			"Session context. workspace: git/project snapshot (and window map for workers); settings: config/routes/inventory; plan: route plan; review: route fixes; keys: keymap; budget: token pressure; skills: list/load; recall: evicted result." +
			(usable ? " semantic: search by meaning (query required; inspect originals)." : "") +
			" Code/wiki: code_nav.",
		parameters: Type.Object({
			scope: StringEnum([
				"workspace",
				"settings",
				"plan",
				"review",
				"keys",
				"skills",
				"recall",
				"budget",
				...(usable ? ["semantic"] : []),
			]),
			query: Type.Optional(
				Type.String({
					description: `settings/keys/recall/skills filter.${usable ? " semantic: query (<=2000 chars)." : ""}`,
				}),
			),
			name: Type.Optional(Type.String({ description: "skills: load by name." })),
			release: Type.Optional(Type.String({ description: "skills: release by name." })),
			limit: Type.Optional(
				Type.Number({
					description: `settings/recall <=12; skills <=200.${usable ? " semantic 1-20 (default 5)." : ""}`,
				}),
			),
			...(usable
				? {
						kinds: Type.Optional(
							Type.Array(StringEnum([...SEMANTIC_SOURCE_KINDS]), {
								minItems: 1,
								maxItems: 6,
								description: "semantic: source kinds.",
							}),
						),
						run_id: Type.Optional(Type.String({ maxLength: 256, description: "semantic: run filter." })),
						media_type: Type.Optional(Type.String({ maxLength: 256, description: "semantic: MIME filter." })),
						after: Type.Optional(Type.String({ maxLength: 32, description: "semantic: earliest UTC date/ISO." })),
						before: Type.Optional(Type.String({ maxLength: 32, description: "semantic: latest UTC date/ISO." })),
					}
				: {}),
			ref: Type.Optional(Type.String({ description: "recall: evicted ref." })),
			path: Type.Optional(Type.String({ description: "recall: newest evicted file." })),
			offset: Type.Optional(Type.Number({ description: "0-based offset (nextOffset)." })),
			include_tree: Type.Optional(Type.Boolean({ description: "skills: list files." })),
			file: Type.Optional(Type.String({ description: "skills: MCP skill path." })),
		}),
	};
}
