// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import { ToolNames } from "../../core/tool-names.js";
import { StringEnum } from "../../engine/ai.js";
import type { ToolSurface } from "../lazy-tool.js";

export const CODE_NAV_DEFAULT_LIMIT = 50;
export const CODE_NAV_DEFAULT_ENTRY_LIMIT = 25;
export const CODE_NAV_MAX_LIMIT = 200;
export const CODE_NAV_DEFAULT_RELATED_LIMIT = 40;

export const codeNavToolSurface: ToolSurface = {
	name: ToolNames.CodeNav,
	description:
		"Codemap lookup: symbol (defs), path, entries, outline (file symbols), deps (imports), dependents (importers), project (Git + tasks; recorded status is not verification), wiki (pages/summary). Follow with read; fall back to grep if the index misses.",
	parameters: Type.Object({
		source: Type.Optional(
			StringEnum(["workspace", "pancode"], {
				description: "Codemap (default workspace).",
				default: "workspace",
			}),
		),
		mode: StringEnum(["symbol", "path", "entries", "outline", "deps", "dependents", "wiki", "project"]),
		query: Type.Optional(Type.String({ description: "Symbol, path/glob, or wiki page." })),
		limit: Type.Optional(
			Type.Number({
				description: `Max results (default ${CODE_NAV_DEFAULT_LIMIT}, max ${CODE_NAV_MAX_LIMIT}).`,
			}),
		),
		related: Type.Optional(
			Type.Boolean({
				description:
					"symbol/outline only (others refuse): adds import neighborhood (import edges, not call sites or coverage).",
			}),
		),
	}),
};
