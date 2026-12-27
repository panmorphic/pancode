// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, defineLeaf } from "../lib/help.js";

const json = { json: { kind: "boolean" } } as const;
const session = { session: { kind: "value", value: "id" } } as const;
const id = [{ name: "id" }] as const;
const turns = { kind: "value", value: "N", type: "number", bare: true, pattern: /^\d+$/u } as const;
const consent = { kind: "value", choices: ["debug", "dataset"] } as const;
/** How a draft goes out, the same for a new report and a saved one. `--share` is parsed to say that sharing is off. */
const send = {
	yes: { kind: "boolean" },
	"dry-run": { kind: "boolean" },
	...json,
	"on-duplicate": { kind: "value", choices: ["comment", "new", "stop"] },
	"reply-check": { kind: "boolean" },
	share: { kind: "boolean", hidden: true },
} as const;

export const spec = defineCommandSpec({
	path: ["report"],
	summary: "preview, then send a report to the maintainers",
	hidden: false,
	positionals: [{ choices: ["bug", "feature", "question"], optional: true }],
	flags: {
		title: { kind: "value", value: "text", freeText: true },
		"body-file": { kind: "value", value: "file", type: "path" },
		session: { ...session.session, conflicts: ["--last"] },
		last: { kind: "boolean" },
		bundle: { kind: "value", choices: ["none", "mechanics"] },
		consent: { ...consent, needs: "--bundle" },
		transcript: { ...turns, needs: "--bundle" },
		"with-tool-output": { kind: "boolean", needs: "--transcript" },
		"anonymize-models": { kind: "boolean", needs: "--bundle" },
		credit: { kind: "boolean" },
		...send,
	},
	effects: ["read", "write-local", "network"],
});

/** Nested leaves, each dispatched inside `report`. */
export const leaves = [
	defineLeaf(["report", "sweep"], [], json, "delete this machine's expired report bundles"),
	defineLeaf(["report", "forget"], id, {}, "", ["write-local", "destructive"]),
	defineLeaf(["report", "security"], [], {}, "", ["read", "write-local"]),
	defineLeaf(
		["report", "selftest"],
		[],
		{
			...session,
			consent,
			transcript: turns,
			"with-tool-output": { kind: "boolean", needs: "--transcript" },
			"anonymize-models": { kind: "boolean" },
		},
		"",
		["read", "write-local"],
	),
	defineLeaf(["report", "send"], [{ name: "id", variadic: true }], {
		all: { kind: "boolean", required: true, conflicts: ["<id>"] },
		...send,
	}),
	defineLeaf(["report", "show"], id, { bundle: { kind: "boolean" } }, "", ["read"]),
	defineLeaf(["report", "status"], [], { refresh: { kind: "boolean" }, ...json }, "", ["read"]),
] as const;
