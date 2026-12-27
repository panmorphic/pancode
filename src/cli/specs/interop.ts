// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["interop"],
	summary: "detected external coding agents and how far each one is wired",
	hidden: false,
});

export const leaves = [
	defineCommandSpec({
		path: ["interop", "adopt"],
		summary: "",
		hidden: false,
		positionals: [{ name: "host" }],
		flags: {
			kind: { kind: "value", choices: ["skill", "agent", "prompt", "plugin", "mcp", "hook", "instructions"] },
			project: { kind: "boolean" },
			user: { kind: "boolean", conflicts: ["--project"] },
			yes: { kind: "boolean", short: "y" },
			"dry-run": { kind: "boolean" },
			verbose: { kind: "boolean" },
			json: { kind: "boolean" },
		},
	}),
	defineCommandSpec({
		path: ["interop", "inspect"],
		summary: "show host inventory and connection state",
		hidden: false,
		flags: { json: { kind: "boolean" } },
		effects: ["read"],
	}),
] as const;
