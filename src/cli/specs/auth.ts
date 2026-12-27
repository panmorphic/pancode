// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["auth"],
	summary: "list, check, sign in to or sign out of connection and runtime credentials",
	hidden: false,
	flags: { json: { kind: "boolean" } },
	defaultAction: true,
});

export const leaves = [
	defineCommandSpec({
		path: ["auth", "list"],
		summary: "",
		hidden: false,
		flags: { json: { kind: "boolean" } },
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["auth", "login"],
		summary: "",
		hidden: false,
		positionals: [{ name: "connection-or-runtime", optional: true }],
		flags: {
			/** Stored in the credential store under the runtime id. */ "api-key": {
				kind: "value",
				value: "value",
				placement: "leaf",
				persistence: "persisted",
			},
			method: { kind: "value", choices: ["browser", "device"] },
		},
		effects: ["read", "write-local", "network"],
	}),
	defineCommandSpec({
		path: ["auth", "logout"],
		summary: "",
		hidden: false,
		positionals: [{ name: "connection-or-runtime", optional: true }],
	}),
	defineCommandSpec({
		path: ["auth", "status"],
		summary: "",
		hidden: false,
		positionals: [{ name: "connection-or-runtime", optional: true }],
		flags: { json: { kind: "boolean" } },
		effects: ["read"],
	}),
] as const;
