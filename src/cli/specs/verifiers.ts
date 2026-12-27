// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, type FlagDeclarations } from "../lib/help.js";

const text = (value: string) => ({ kind: "value", value }) as const;
const path = { kind: "value", value: "path", type: "path" } as const;

/** What a check may say beside its id, description and command. */
const FIELDS = {
	"check-cwd": path,
	timeout: { kind: "duration", bareUnit: "s" },
	tags: text("a,b"),
	kind: { kind: "value", choices: ["command", "numeric-compare", "perf-budget", "reproduce", "browser"] },
	reference: path,
	tolerance: text("json"),
	budget: { kind: "duration", bareUnit: "s" },
	"budget-relative": { kind: "value", value: "n", type: "number" },
	baseline: path,
	input: { kind: "value", value: "path[=sha256]", repeatable: true },
	compare: { kind: "value", choices: ["twice"] },
	environment: { kind: "value", choices: ["worktree", "copy"] },
	seed: text("NAME=value"),
	units: text("json"),
	shapes: text("json"),
	url: text("url"),
	ready: text("text"),
	steps: path,
	assert: text("a,b"),
} as const satisfies FlagDeclarations;

export const spec = defineCommandSpec({
	path: ["verifiers"],
	summary: "discover, inspect, author, validate, edit, baseline, or dry-run project checks",
	hidden: false,
});

export const leaves = [
	defineCommandSpec({
		path: ["verifiers", "add"],
		summary: "",
		hidden: false,
		flags: {
			id: { ...text("id"), required: true },
			description: { ...text("text"), required: true },
			command: { ...text("json-argv"), required: true },
			...FIELDS,
			yes: { kind: "boolean" },
		},
	}),
	defineCommandSpec({
		path: ["verifiers", "author"],
		summary: "",
		hidden: false,
		flags: {
			exclude: { ...text("id"), repeatable: true },
			rename: { ...text("old>=<new"), repeatable: true },
			"dry-run": { ...text("id"), repeatable: true },
			yes: { kind: "boolean" },
		},
	}),
	defineCommandSpec({
		path: ["verifiers", "baseline"],
		summary: "",
		hidden: false,
		positionals: [{ name: "id" }],
		flags: { json: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["verifiers", "discover"],
		summary: "",
		hidden: false,
		flags: { json: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["verifiers", "dry-run"],
		summary: "",
		hidden: false,
		positionals: [{ name: "id" }],
		flags: { json: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["verifiers", "edit"],
		summary: "",
		hidden: false,
		positionals: [{ name: "id" }],
		flags: { description: text("text"), command: text("json-argv"), ...FIELDS, yes: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["verifiers", "inspect"],
		summary: "",
		hidden: false,
		flags: { json: { kind: "boolean", required: true } },
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["verifiers", "remove"],
		summary: "",
		hidden: false,
		positionals: [{ name: "id" }],
		flags: { yes: { kind: "boolean" } },
		effects: ["write-local", "destructive"],
	}),
	defineCommandSpec({
		path: ["verifiers", "rename"],
		summary: "",
		hidden: false,
		positionals: [{ name: "old" }, { name: "new" }],
		flags: { yes: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["verifiers", "validate"],
		summary: "",
		hidden: false,
		flags: { json: { kind: "boolean" } },
		effects: ["read"],
	}),
] as const;
