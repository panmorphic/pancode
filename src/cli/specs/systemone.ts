// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["systemone"],
	summary: "System One decisions: choose and check an engine (experimental)",
	hidden: false,
});

export const leaves = [
	defineCommandSpec({
		path: ["systemone", "check"],
		summary: "",
		hidden: false,
		positionals: [{ name: "engine" }],
		flags: { live: { kind: "boolean", required: true } },
	}),
	defineCommandSpec({
		path: ["systemone", "off"],
		summary: "",
		hidden: false,
		flags: { scope: { kind: "value", choices: ["user", "project"] } },
	}),
	defineCommandSpec({
		path: ["systemone", "status"],
		summary: "",
		hidden: false,
		flags: {},
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["systemone", "use"],
		summary: "",
		hidden: false,
		positionals: [{ name: "route[,route...]" }],
		flags: { scope: { kind: "value", choices: ["user", "project"] } },
	}),
] as const;
