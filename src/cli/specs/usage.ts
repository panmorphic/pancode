// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["usage"],
	summary: "cross-session usage facts and opportunities (experimental)",
	hidden: false,
	flags: { repo: { kind: "value", value: "path", type: "path" }, days: { kind: "count" }, json: { kind: "boolean" } },
	effects: ["read"],
	defaultAction: true,
});

export const leaves = [
	defineCommandSpec({
		path: ["usage", "report"],
		summary: "",
		hidden: false,
		flags: spec.flags,
	}),
] as const;
