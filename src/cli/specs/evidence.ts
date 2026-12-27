// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["evidence"],
	summary: "list runs or inspect one run's sealed evidence",
	hidden: false,
});

export const leaves = [
	defineCommandSpec({
		path: ["evidence", "inspect"],
		summary: "",
		hidden: false,
		positionals: [{ name: "runId" }],
		flags: { json: { kind: "boolean" }, "exit-code": { kind: "boolean" } },
		effects: ["read"],
		exit: { codes: [0, 1, 2], exitCodeMap: { sealed: 0, failedSeal: 1, unsettled: 1 } },
	}),
	defineCommandSpec({
		path: ["evidence", "list"],
		summary: "",
		hidden: false,
		flags: { json: { kind: "boolean" } },
		effects: ["read"],
	}),
] as const;
