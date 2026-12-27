// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["archive"],
	summary: "export or import PanCode project/resource archives",
	hidden: false,
	effects: ["read", "write-local", "network"],
});

export const leaves = [
	defineCommandSpec({
		path: ["archive", "export"],
		summary: "",
		hidden: false,
		flags: {
			out: { kind: "value", value: "path", type: "path", required: true },
			project: { kind: "boolean", conflicts: ["--user", "--both"] },
			user: { kind: "boolean", conflicts: ["--both"] },
			both: { kind: "boolean" },
			context: { kind: "boolean" },
			prompts: { kind: "boolean" },
			skills: { kind: "boolean" },
			agents: { kind: "boolean" },
			playbooks: { kind: "boolean" },
			settings: { kind: "boolean" },
			extensions: { kind: "boolean" },
			all: { kind: "boolean" },
			"dry-run": { kind: "boolean" },
			json: { kind: "boolean" },
		},
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["archive", "import"],
		summary: "",
		hidden: false,
		positionals: [{ name: "path" }],
		flags: {
			"dry-run": { kind: "boolean" },
			force: { kind: "boolean", short: "f" },
			project: { kind: "boolean" },
			user: { kind: "boolean", conflicts: ["--project"] },
			json: { kind: "boolean" },
		},
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["archive", "inspect"],
		summary: "",
		hidden: false,
		positionals: [{ name: "path" }],
		flags: { json: { kind: "boolean" } },
		effects: ["read"],
	}),
] as const;
