// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["programs"],
	summary: "pinned external programs PanCode can drive",
	hidden: false,
});

export const leaves = [
	defineCommandSpec({
		path: ["programs", "install"],
		summary: "provision claude-sdk, copilot-sdk, browser, or a pinned tool from programs list",
		hidden: false,
		positionals: [{ name: "id" }],
		flags: { force: { kind: "boolean", short: "f" }, json: { kind: "boolean" } },
		effects: ["read", "write-local", "network"],
	}),
	defineCommandSpec({
		path: ["programs", "list"],
		summary: "the pinned tool table and where each tool resolves",
		hidden: false,
		flags: { json: { kind: "boolean" } },
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["programs", "remove"],
		summary: "delete every vendored version of a tool",
		hidden: false,
		positionals: [{ name: "id", optional: true }],
		flags: { all: { kind: "boolean", required: true, conflicts: ["<id>"] }, json: { kind: "boolean" } },
		effects: ["write-local", "destructive"],
	}),
	defineCommandSpec({
		path: ["programs", "status"],
		summary: "one vendored tool in detail",
		hidden: false,
		positionals: [{ name: "id" }],
		flags: { json: { kind: "boolean" } },
		effects: ["read"],
	}),
] as const;
