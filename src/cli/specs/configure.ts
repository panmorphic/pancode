// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

/**
 * `--api-key` stores the key in the credential store under the connection id; `--api-key-env` saves the variable's name
 * on the connection (SPEC 6.4, review R08).
 */
export const spec = defineCommandSpec({
	path: ["configure"],
	summary: "guided setup for connections, models and settings",
	hidden: false,
	flags: {
		quick: { kind: "boolean" },
		settings: { kind: "boolean" },
		section: { kind: "value", value: "area" },
		json: { kind: "boolean" },
		edit: { kind: "boolean" },
		interop: { kind: "boolean" },
		import: { kind: "value", value: "path|https-url" },
		yes: { kind: "boolean", needs: "--import" },
		replace: { kind: "boolean", needs: "--import" },
		list: { kind: "boolean" },
		all: { kind: "boolean", needs: "--list" },
		id: { kind: "value", value: "connectionId" },
		runtime: { kind: "value", value: "runtimeId" },
		url: { kind: "value", value: "url" },
		model: { kind: "value", value: "wireModelId" },
		"api-key-env": { kind: "value", value: "VAR", placement: "leaf", persistence: "persisted" },
		"api-key": { kind: "value", value: "literal", placement: "leaf", persistence: "persisted" },
		force: { kind: "boolean" },
		"model-router": { kind: "boolean" },
		lifecycle: { kind: "value", choices: ["user-managed", "pancode-managed"] },
		verify: { kind: "boolean", conflicts: ["--no-verify"] },
		"no-verify": { kind: "boolean" },
		"context-window": { kind: "count" },
		"max-tokens": { kind: "count" },
		reasoning: { kind: "value", choices: ["true", "false"] },
		"context-tier": { kind: "value", choices: ["default", "long_context"] },
	},
});
