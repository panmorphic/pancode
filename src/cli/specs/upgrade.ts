// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["upgrade"],
	summary: "upgrade PanCode and run post-install checks",
	hidden: false,
	flags: {
		"dry-run": { kind: "boolean" },
		channel: { kind: "value", choices: ["latest"] },
		"post-install": { kind: "boolean" },
		rollback: { kind: "boolean", conflicts: ["--post-install", "--restart"] },
		restart: { kind: "boolean", conflicts: ["--json", "--post-install"] },
		json: { kind: "boolean" },
	},
	effects: ["read", "write-local", "network"],
	exit: { codes: [0, 1, 2, 75] },
});
