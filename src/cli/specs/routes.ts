// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["routes"],
	summary: "inspect, edit, explain, and plan model-role routes across scopes",
	hidden: false,
	flags: { why: { kind: "value", value: "role" }, json: { kind: "boolean" } },
});

export const leaves = [
	defineCommandSpec({
		path: ["routes", "clear"],
		summary: "clear one role's route at a scope",
		hidden: false,
		positionals: [{ name: "role" }],
		flags: { scope: { kind: "value", choices: ["user", "project", "local"] }, json: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["routes", "plan"],
		summary: "compute or apply the default route table for configured connections",
		hidden: false,
		flags: {
			apply: { kind: "boolean" },
			scope: { kind: "value", choices: ["user", "project", "local"] },
			json: { kind: "boolean" },
		},
	}),
	defineCommandSpec({
		path: ["routes", "set"],
		summary: "set one role's route targets, hosts, or order at a scope",
		hidden: false,
		positionals: [{ name: "role" }, { name: "target", optional: true, variadic: true }],
		flags: {
			host: { kind: "value", value: "host", repeatable: true },
			order: { kind: "value", choices: ["listed", "measured"] },
			scope: { kind: "value", choices: ["user", "project", "local"] },
			json: { kind: "boolean" },
		},
	}),
	defineCommandSpec({
		path: ["routes", "use"],
		summary: "activate a named route set at a scope",
		hidden: false,
		positionals: [{ name: "set" }],
		flags: { scope: { kind: "value", choices: ["user", "project", "local"] }, json: { kind: "boolean" } },
	}),
] as const;
