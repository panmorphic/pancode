// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["claims"],
	summary: "list, share or compact the project's recorded claims and worker disputes",
	hidden: false,
	positionals: [{ choices: ["list"], optional: true }],
	flags: { check: { kind: "value", value: "id" }, json: { kind: "boolean" } },
	effects: ["read"],
	defaultAction: true,
});

export const leaves = [
	defineCommandSpec({
		path: ["claims", "compact"],
		summary: "",
		hidden: false,
		flags: {
			"prune-superseded-before": { kind: "value", value: "iso-date" },
			"dry-run": { kind: "boolean" },
			json: { kind: "boolean" },
		},
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["claims", "export"],
		summary: "",
		hidden: false,
		flags: { check: { kind: "value", value: "id" }, out: { kind: "value", value: "file", type: "path" } },
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["claims", "import"],
		summary: "",
		hidden: false,
		positionals: [{ name: "file" }],
		flags: { json: { kind: "boolean" } },
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["claims", "show"],
		summary: "",
		hidden: false,
		positionals: [{ name: "id-prefix" }],
		flags: { json: { kind: "boolean" } },
	}),
] as const;
