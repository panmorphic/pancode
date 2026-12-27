// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["uninstall"],
	summary: "remove PanCode: its state, settings and launcher",
	hidden: false,
	flags: {
		"keep-binary": { kind: "boolean" },
		"keep-package": { kind: "boolean" },
		"keep-config": { kind: "boolean" },
		"keep-data": { kind: "boolean" },
		inactive: { kind: "boolean" },
		"dry-run": { kind: "boolean" },
		yes: { kind: "boolean", short: "y" },
		json: { kind: "boolean" },
	},
	effects: ["write-local", "destructive"],
});
