// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["session"],
	summary: "list, attach, reattach, inspect, export, list prompts, fork, compact, rename, remove or terminate sessions",
	hidden: false,
});

export const leaves = [
	defineCommandSpec({
		path: ["session", "artifacts"],
		summary: "",
		hidden: false,
		positionals: [{ name: "session" }, { choices: ["read"], optional: true }, { name: "id", optional: true }],
		flags: { "all-projects": { kind: "boolean" }, json: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["session", "attach"],
		summary: "",
		hidden: false,
		positionals: [{ name: "id" }],
		flags: {
			role: { kind: "value", choices: ["observer", "approver", "pair"] },
			label: { kind: "value", value: "name" },
			json: { kind: "boolean" },
		},
	}),
	defineCommandSpec({
		path: ["session", "compact"],
		summary: "",
		hidden: false,
		positionals: [{ name: "session" }],
		flags: { instructions: { kind: "value", value: "text" }, json: { kind: "boolean" } },
		effects: ["read", "write-local", "network", "model"],
	}),
	defineCommandSpec({
		path: ["session", "export"],
		summary: "",
		hidden: false,
		positionals: [{ name: "session" }],
		flags: {
			format: { kind: "value", choices: ["md", "html", "jsonl"] },
			out: { kind: "value", value: "path", type: "path" },
			"all-projects": { kind: "boolean" },
			json: { kind: "boolean" },
		},
	}),
	defineCommandSpec({
		path: ["session", "fork"],
		summary: "",
		hidden: false,
		positionals: [{ name: "session" }],
		flags: { at: { kind: "value", value: "turnId" }, name: { kind: "value", value: "name" }, json: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["session", "history"],
		summary: "",
		hidden: false,
		flags: { "all-projects": { kind: "boolean" }, limit: { kind: "count" }, json: { kind: "boolean" } },
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["session", "inspect"],
		summary: "",
		hidden: false,
		positionals: [{ name: "id" }],
		flags: { json: { kind: "boolean" } },
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["session", "list"],
		summary: "",
		hidden: false,
		flags: {
			cwd: { kind: "value", value: "path", type: "path" },
			"include-saved": { kind: "boolean" },
			all: { kind: "boolean" },
			stale: { kind: "boolean" },
			json: { kind: "boolean" },
		},
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["session", "start"],
		summary: "",
		hidden: false,
		flags: {
			cwd: { kind: "value", value: "path", type: "path", required: true },
			resume: { kind: "value", value: "id" },
			"request-id": { kind: "value", value: "id" },
			json: { kind: "boolean" },
		},
	}),
	defineCommandSpec({
		path: ["session", "prompts"],
		summary: "",
		hidden: false,
		positionals: [{ name: "session", optional: true }],
		flags: {
			out: { kind: "value", value: "path", type: "path" },
			"all-projects": { kind: "boolean" },
			json: { kind: "boolean" },
		},
	}),
	defineCommandSpec({
		path: ["session", "reattach"],
		summary: "return to the full persistent terminal (Linux with herdr)",
		hidden: false,
		positionals: [{ name: "id" }],
		longRunning: true,
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["session", "rename"],
		summary: "",
		hidden: false,
		positionals: [{ name: "session" }, { name: "name" }],
		flags: { json: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["session", "remove"],
		summary: "",
		hidden: false,
		positionals: [{ name: "session" }],
		flags: { yes: { kind: "boolean", short: "y" }, json: { kind: "boolean" } },
		effects: ["write-local", "destructive"],
	}),
	defineCommandSpec({
		path: ["session", "show"],
		summary: "",
		hidden: false,
		positionals: [{ name: "session" }],
		flags: { "all-projects": { kind: "boolean" }, transcript: { kind: "boolean" }, json: { kind: "boolean" } },
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["session", "terminate"],
		summary: "",
		hidden: false,
		positionals: [{ name: "id" }],
		flags: {
			force: { kind: "boolean" },
			reason: { kind: "value", value: "text", freeText: true },
			json: { kind: "boolean" },
		},
		effects: ["write-local", "destructive"],
	}),
] as const;
