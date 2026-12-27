// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["reset"],
	summary: "recover or wipe PanCode state",
	hidden: false,
	flags: {
		state: { kind: "boolean" },
		data: { kind: "boolean" },
		cache: { kind: "boolean" },
		auth: { kind: "boolean" },
		settings: { kind: "boolean" },
		all: { kind: "boolean", conflicts: ["--state", "--data", "--cache", "--auth", "--settings"] },
		"dry-run": { kind: "boolean" },
		yes: { kind: "boolean", short: "y" },
		json: { kind: "boolean" },
	},
	effects: ["write-local", "destructive"],
});
