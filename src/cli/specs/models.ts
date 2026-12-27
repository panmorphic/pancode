// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["models"],
	summary: "list models for configured connections (and detected unconfigured local servers in attended runs)",
	hidden: false,
	positionals: [{ name: "search", optional: true }],
	flags: { connection: { kind: "value", value: "id" }, json: { kind: "boolean" }, offline: { kind: "boolean" } },
	effects: ["read", "network"],
});
