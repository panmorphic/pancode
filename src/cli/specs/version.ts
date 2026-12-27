// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["version"],
	summary: "print the PanCode version",
	hidden: false,
	flags: {
		build: { kind: "boolean" },
		sandbox: { kind: "boolean", conflicts: ["--build"] },
		json: { kind: "boolean", conflicts: ["--build", "--sandbox"] },
	},
	effects: ["read"],
});
