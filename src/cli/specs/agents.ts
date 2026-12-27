// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["agents"],
	summary: "list discovered agent recipes",
	hidden: false,
	positionals: [{ choices: ["list"], optional: true }],
	flags: { json: { kind: "boolean" }, all: { kind: "boolean" } },
	effects: ["read"],
	defaultAction: true,
});

/** Nested leaves added in 0.8.5; `agents list` is the same read as bare `agents` (C14). */
export const leaves = [
	defineCommandSpec({
		path: ["agents", "list"],
		summary: "list discovered agent recipes (--json)",
		hidden: false,
		flags: { json: { kind: "boolean" }, all: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["agents", "validate"],
		summary: "",
		hidden: false,
		flags: { json: { kind: "boolean" } },
	}),
] as const;
