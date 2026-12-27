// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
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
		/** Keeps this installation, its config and its data by itself. */
		inactive: {
			kind: "boolean",
			conflicts: ["--keep-binary", "--keep-package", "--keep-config", "--keep-data"],
		},
		"dry-run": { kind: "boolean" },
		yes: { kind: "boolean", short: "y" },
		json: { kind: "boolean" },
	},
	effects: ["write-local", "destructive"],
});
