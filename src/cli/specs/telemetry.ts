// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { TELEMETRY_INSTALL_ID } from "../../core/telemetry/paths.js";
import { defineCommandSpec, defineLeaf } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["telemetry"],
	summary: "read session and run telemetry (each report takes --json)",
	hidden: false,
});

const json = { json: { kind: "boolean" } } as const;
/** One session, given as an argument or as `--session`. */
const session = [{ name: "session" }] as const;
const asFlag = { kind: "value", value: "session", conflicts: ["<session>"] } as const;
const sessionFlag = { session: { ...asFlag, required: true } } as const;
const anySession = [{ name: "session", optional: true }] as const;
const imported = {
	imported: { kind: "value", value: "install-id", pattern: TELEMETRY_INSTALL_ID },
} as const;
const run = { kind: "value", value: "run-id", required: true } as const;
const iso = { kind: "value", value: "iso" } as const;
const ids = { kind: "value", value: "id", repeatable: true } as const;
const positive = { kind: "value", value: "n", type: "number", pattern: /^(?=.*[1-9])\d*\.?\d+$/u } as const;

export const leaves = [
	defineLeaf(
		["telemetry", "quota"],
		[],
		{ provider: { kind: "value", value: "id" }, ...json },
		"provider quota snapshot (--json)",
		["read"],
	),
	defineLeaf(["telemetry", "health"], [], json, "telemetry read-model health (--json)", ["read"]),
	defineLeaf(["telemetry", "runs"], session, { ...sessionFlag, ...json }, "the runs a session referenced (--json)", [
		"read",
	]),
	defineLeaf(["telemetry", "cache"], session, { ...sessionFlag, ...imported, ...json }),
	defineLeaf(
		["telemetry", "calls"],
		anySession,
		{
			session: asFlag,
			run: { kind: "value", value: "run-id" },
			role: { kind: "value", value: "role,..." },
			disposition: { kind: "value", value: "disposition,..." },
			turn: { kind: "value", value: "id,..." },
			from: iso,
			to: iso,
			limit: { kind: "count" },
			...imported,
			...json,
		},
		"",
		["read"],
	),
	defineLeaf(["telemetry", "consent"], [], {
		project: { kind: "value", value: "dir", type: "path" },
		revoke: { kind: "boolean" },
		list: { kind: "boolean", conflicts: ["--project", "--revoke"] },
	}),
	defineLeaf(
		["telemetry", "cost"],
		session,
		{
			session: { ...asFlag, required: true, conflicts: ["<session>", "--run", "--days"] },
			run: { ...run, conflicts: ["<session>", "--days"] },
			days: { kind: "count", required: true, conflicts: ["<session>"] },
			repo: { kind: "value", value: "path", type: "path", needs: "--days" },
			by: { kind: "value", choices: ["role", "model", "turn"] },
			...imported,
			...json,
		},
		"",
		["read"],
	),
	defineLeaf(["telemetry", "doctor"], [], json, "", ["read"]),
	defineLeaf(["telemetry", "explain"], [{ name: "ref" }], { ...imported, ...json }, "", ["read"]),
	defineLeaf(["telemetry", "import"], [{ name: "archive" }], {}),
	defineLeaf(
		["telemetry", "insights"],
		[],
		{ project: { kind: "value", value: "dir", type: "path", bare: true }, ...json },
		"",
		["read"],
	),
	defineLeaf(
		["telemetry", "inspect"],
		session,
		{
			session: { ...asFlag, required: true, conflicts: ["<session>", "--run"] },
			run: { ...run, conflicts: ["<session>"] },
			...imported,
			...json,
		},
		"",
		["read"],
	),
	defineLeaf(
		["telemetry", "prune"],
		[],
		{
			apply: { kind: "boolean" },
			days: positive,
			"max-gib": positive,
			"research-days": positive,
			"research-max-gib": positive,
		},
		"",
		["write-local", "destructive"],
	),
	defineLeaf(["telemetry", "share"], [], {
		session: ids,
		run: ids,
		process: ids,
		repo: { kind: "value", value: "path", type: "path" },
		since: iso,
		until: iso,
		live: { kind: "boolean" },
		profile: { kind: "value", choices: ["content-free", "report", "structural", "research"] },
		out: { kind: "value", value: "file", type: "path" },
		"dry-run": { kind: "boolean" },
	}),
	defineLeaf(
		["telemetry", "timeline"],
		session,
		{ ...sessionFlag, from: iso, to: { ...iso, needs: "--from" }, ...imported, ...json },
		"",
		["read"],
	),
	defineLeaf(["telemetry", "surfaces"], anySession, { session: asFlag, ...json }),
	defineLeaf(["telemetry", "tokens"], session, { ...sessionFlag, "by-source": { kind: "boolean" }, ...json }, "", [
		"read",
	]),
	defineLeaf(["telemetry", "verify"], [{ name: "session|scope-dir|archive" }], {
		run: { ...run, conflicts: ["<session|scope-dir|archive>"] },
		...imported,
		...json,
	}),
	defineLeaf(["telemetry", "why-stopped"], session, { ...sessionFlag, ...imported, ...json }, "", ["read"]),
] as const;
