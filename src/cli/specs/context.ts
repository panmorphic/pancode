// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { THINKING_LEVELS } from "../../core/views/thinking-levels.js";
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["context"],
	summary: "show project context status (PANCODE.md, preload, codemap)",
	hidden: false,
	defaultAction: true,
});

/** What only a generating `context init` takes, so neither `--verify` nor `--accept` does. */
const GENERATE_FLAGS = [
	"--preview",
	"--heuristic",
	"--adopt",
	"--global",
	"--propose",
	"--depth",
	"--connection",
] as const;

export const leaves = [
	defineCommandSpec({
		path: ["context", "index"],
		summary: "build the codemap index without model calls",
		hidden: false,
		flags: { json: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["context", "init"],
		summary: "explore the repo and bootstrap PANCODE.md and codemap",
		hidden: false,
		flags: {
			preview: { kind: "boolean" },
			heuristic: { kind: "boolean" },
			json: { kind: "boolean" },
			adopt: { kind: "boolean" },
			global: { kind: "boolean" },
			"include-global": { kind: "boolean", hidden: true },
			propose: { kind: "boolean", conflicts: ["--adopt", "--apply", "--rewrite"] },
			apply: { kind: "boolean" },
			rewrite: { kind: "boolean" },
			depth: { kind: "value", choices: ["quick", "standard", "deep"] },
			connection: { kind: "value", value: "id" },
			model: { kind: "value", value: "id", needs: "--connection" },
			thinking: { kind: "value", choices: THINKING_LEVELS, needs: "--connection" },
			verify: { kind: "boolean", conflicts: [...GENERATE_FLAGS, "--accept", "--rewrite"] },
			accept: {
				kind: "value",
				value: "proposal path or id",
				bare: true,
				conflicts: [...GENERATE_FLAGS, "--apply", "--rewrite"],
			},
		},
		effects: ["read", "write-local", "network", "model"],
	}),
	defineCommandSpec({
		path: ["context", "map"],
		summary: "create a native interactive HTML codebase map",
		hidden: false,
		flags: { out: { kind: "value", value: "path", type: "path" }, json: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["context", "refresh"],
		summary: "re-index the codemap and optionally update the Markdown wiki",
		hidden: false,
		flags: { wiki: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["context", "reset"],
		summary: "clear accumulated project context artifacts",
		hidden: false,
		flags: { all: { kind: "boolean" }, yes: { kind: "boolean", short: "y" } },
		effects: ["write-local", "destructive"],
	}),
	defineCommandSpec({
		path: ["context", "wiki"],
		summary: "generate or inspect the agent-authored Markdown wiki",
		hidden: false,
		flags: {
			preview: { kind: "boolean" },
			update: { kind: "boolean" },
			"retry-pending": { kind: "boolean", conflicts: ["--update", "--replan"] },
			replan: { kind: "boolean" },
			status: { kind: "boolean" },
			side: { kind: "boolean" },
			depth: { kind: "value", choices: ["auto", "simple", "medium", "detailed"] },
			pages: { kind: "value", value: "path,path" },
			"max-pages": { kind: "count" },
			connection: { kind: "value", value: "id" },
			model: { kind: "value", value: "id" },
			thinking: { kind: "value", choices: ["off", "low", "medium", "high"] },
			targets: {
				kind: "value",
				value: "conn/model[:slots],...",
				conflicts: ["--connection", "--model", "--side"],
			},
			concurrency: { kind: "count", min: 1, max: 200 },
		},
		effects: ["read", "write-local", "network", "model"],
	}),
	defineCommandSpec({
		path: ["context", "working-set"],
		summary: "inspect one session's working-set fold and path index, or verify its attempt receipts",
		hidden: false,
		flags: {
			session: { kind: "value", value: "id|path", required: true },
			verify: { kind: "value", value: "id|path", required: true, conflicts: ["--session"] },
		},
	}),
] as const;
