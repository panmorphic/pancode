// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["help"],
	summary: "print a command's help; --json prints the machine-readable command manifest",
	hidden: false,
	positionals: [{ name: "command", optional: true, variadic: true }],
	flags: {
		all: { kind: "boolean", conflicts: ["--json"] },
		json: { kind: "boolean", conflicts: ["--topics"] },
		topics: { kind: "boolean" },
	},
	effects: ["read"],
	outputs: [{ format: "text" }, { format: "json", schema: "help" }],
	source: "spec",
});
