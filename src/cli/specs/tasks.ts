// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["tasks"],
	summary: "list, add, edit, reorder, hand, block, unblock, finish, or remove project operator tasks",
	hidden: false,
	flags: { all: { kind: "boolean" }, json: { kind: "boolean" } },
	effects: ["read"],
	defaultAction: true,
});

export const leaves = [
	defineCommandSpec({
		path: ["tasks", "add"],
		summary: "",
		hidden: false,
		positionals: [{ name: "text", variadic: true }],
		flags: {
			note: { kind: "value", value: "text" },
			expect: { kind: "value", value: "path", repeatable: true },
			verify: { kind: "value", value: "checkId[:duration]", repeatable: true },
			json: { kind: "boolean" },
		},
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["tasks", "edit"],
		summary: "",
		hidden: false,
		positionals: [{ name: "uN" }, { name: "text", optional: true, variadic: true }],
		flags: {
			title: { kind: "value", value: "text", conflicts: ["<text>"] },
			note: { kind: "value", value: "text", conflicts: ["--clear-note"] },
			"clear-note": { kind: "boolean" },
			expect: { kind: "value", value: "path", repeatable: true, conflicts: ["--clear-acceptance"] },
			verify: { kind: "value", value: "checkId[:duration]", repeatable: true, conflicts: ["--clear-acceptance"] },
			"clear-acceptance": { kind: "boolean" },
			json: { kind: "boolean" },
		},
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["tasks", "reorder"],
		summary: "",
		hidden: false,
		positionals: [{ name: "uN" }],
		flags: {
			before: { kind: "value", value: "uM", required: true, conflicts: ["--after", "--top", "--bottom"] },
			after: { kind: "value", value: "uM", required: true, conflicts: ["--top", "--bottom"] },
			top: { kind: "boolean", required: true, conflicts: ["--bottom"] },
			bottom: { kind: "boolean", required: true },
			json: { kind: "boolean" },
		},
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["tasks", "block"],
		summary: "",
		hidden: false,
		positionals: [{ name: "uN" }, { name: "reason", variadic: true }],
		flags: { json: { kind: "boolean" } },
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["tasks", "unblock"],
		summary: "",
		hidden: false,
		positionals: [{ name: "uN" }],
		flags: { json: { kind: "boolean" } },
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["tasks", "done"],
		summary: "",
		hidden: false,
		positionals: [{ name: "uN" }],
		flags: { json: { kind: "boolean" } },
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["tasks", "remove"],
		summary: "",
		hidden: false,
		positionals: [{ name: "uN" }],
		flags: { json: { kind: "boolean" } },
		effects: ["write-local", "destructive"],
	}),
	defineCommandSpec({
		path: ["tasks", "hand"],
		summary: "",
		hidden: false,
		positionals: [{ name: "uN" }],
		flags: { session: { kind: "value", value: "id" }, json: { kind: "boolean" } },
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["tasks", "list"],
		summary: "",
		hidden: false,
		flags: spec.flags,
	}),
] as const;
