// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, type FlagDeclarations } from "../lib/help.js";

/** Whose memory a record is: a scope and the one flag that names its owner. */
export const SCOPE_FLAGS = {
	scope: { kind: "value", choices: ["repo", "global", "runtime", "agent"] },
	repository: { kind: "value", value: "path", type: "path", needs: "--scope" },
	"acknowledge-global": { kind: "boolean", needs: "--scope" },
	runtime: { kind: "value", value: "id", needs: "--scope" },
	agent: { kind: "value", value: "id", needs: "--scope" },
} as const satisfies FlagDeclarations;

export const spec = defineCommandSpec({
	path: ["memory"],
	summary: "list, propose, promote, approve, reject, forget, undo, log, or consolidate memory",
	hidden: false,
});

export const leaves = [
	defineCommandSpec({
		path: ["memory", "approve"],
		summary: "",
		hidden: false,
		positionals: [{ name: "memoryId" }],
	}),
	defineCommandSpec({
		path: ["memory", "consolidate"],
		summary: "",
		hidden: false,
		flags: { distill: { kind: "boolean" }, json: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["memory", "forget"],
		summary: "",
		hidden: false,
		positionals: [{ name: "id", variadic: true }],
		flags: {
			purge: { kind: "boolean", conflicts: ["--after", "--into"] },
			after: { kind: "value", value: "duration", conflicts: ["--into"] },
			into: { kind: "value", value: "text" },
			reason: { kind: "value", value: "text" },
			json: { kind: "boolean" },
		},
		effects: ["write-local", "destructive"],
	}),
	defineCommandSpec({
		path: ["memory", "list"],
		summary: "",
		hidden: false,
		flags: { "approved-by": { kind: "value", choices: ["operator", "guardian"] }, json: { kind: "boolean" } },
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["memory", "log"],
		summary: "",
		hidden: false,
		flags: { json: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["memory", "promote"],
		summary: "",
		hidden: false,
		flags: {
			"from-handoff": { kind: "value", value: "path", type: "path", required: true },
			entry: { kind: "value", value: "id", repeatable: true },
			...SCOPE_FLAGS,
			scope: { ...SCOPE_FLAGS.scope, required: true },
		},
	}),
	defineCommandSpec({
		path: ["memory", "propose"],
		summary: "",
		hidden: false,
		flags: {
			"from-evidence": { kind: "value", value: "runId", required: true, conflicts: ["--from-claim"] },
			"from-claim": { kind: "value", value: "claim-id-prefix", required: true },
			...SCOPE_FLAGS,
		},
	}),
	defineCommandSpec({
		path: ["memory", "reject"],
		summary: "",
		hidden: false,
		positionals: [{ name: "memoryId" }],
	}),
	defineCommandSpec({
		path: ["memory", "scratchpad", "clear"],
		summary: "",
		hidden: false,
		flags: {
			id: { kind: "value", value: "id", conflicts: ["--key"] },
			key: { kind: "value", value: "key" },
			yes: { kind: "boolean" },
			json: { kind: "boolean" },
		},
		effects: ["write-local", "destructive"],
	}),
	defineCommandSpec({
		path: ["memory", "scratchpad", "export"],
		summary: "",
		hidden: false,
		flags: {},
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["memory", "scratchpad", "list"],
		summary: "",
		hidden: false,
		flags: { json: { kind: "boolean" } },
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["memory", "undo"],
		summary: "",
		hidden: false,
		positionals: [{ name: "decisionId" }],
		flags: { json: { kind: "boolean" } },
	}),
] as const;
