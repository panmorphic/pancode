// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["semantic"],
	summary: "configure, qualify, manage inboxes, refresh, reembed, search, or inspect the semantic index (beta)",
	hidden: false,
	defaultAction: true,
	flags: { json: { kind: "boolean" } },
});

export const leaves = [
	defineCommandSpec({
		path: ["semantic", "configure"],
		summary: "",
		hidden: false,
		flags: {
			connection: { kind: "value", value: "id", required: true },
			model: { kind: "value", value: "id", required: true },
			"asset-identity": { kind: "value", value: "identity", required: true },
			"projector-identity": { kind: "value", value: "identity" },
			profile: { kind: "value", value: "id" },
			modality: { kind: "value", choices: ["text", "image", "audio", "mixed"], repeatable: true },
			qualify: { kind: "boolean" },
			background: { kind: "boolean" },
			json: { kind: "boolean" },
		},
	}),
	defineCommandSpec({
		path: ["semantic", "inbox"],
		summary: "",
		hidden: false,
		flags: { json: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["semantic", "inbox", "add"],
		summary: "",
		hidden: false,
		positionals: [{ name: "root" }],
		flags: {
			id: { kind: "value", value: "id", required: true },
			scope: { kind: "value", choices: ["project", "user"] },
			json: { kind: "boolean" },
		},
	}),
	defineCommandSpec({
		path: ["semantic", "inbox", "list"],
		summary: "",
		hidden: false,
		flags: { json: { kind: "boolean" } },
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["semantic", "inbox", "preview"],
		summary: "",
		hidden: false,
		positionals: [{ name: "root" }],
		flags: { json: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["semantic", "inbox", "remove"],
		summary: "",
		hidden: false,
		positionals: [{ name: "id" }],
		flags: { json: { kind: "boolean" } },
		effects: ["write-local", "destructive"],
	}),
	defineCommandSpec({
		path: ["semantic", "qualify"],
		summary: "",
		hidden: false,
		flags: { json: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["semantic", "reembed"],
		summary: "",
		hidden: false,
		flags: {
			profile: { kind: "value", value: "id", required: true },
			from: { kind: "value", value: "old-profile-sha256" },
			json: { kind: "boolean" },
		},
	}),
	defineCommandSpec({
		path: ["semantic", "refresh"],
		summary: "",
		hidden: false,
		flags: { rebuild: { kind: "boolean" }, json: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["semantic", "search"],
		summary: "",
		hidden: false,
		positionals: [{ name: "query" }],
		flags: {
			limit: { kind: "count", max: 20 },
			kind: { kind: "value", choices: ["code", "wiki", "memory", "evidence", "inbox", "recording"], repeatable: true },
			project: { kind: "value", value: "id" },
			run: { kind: "value", value: "id" },
			since: { kind: "value", value: "iso" },
			until: { kind: "value", value: "iso" },
			"media-type": { kind: "value", value: "mime" },
			json: { kind: "boolean" },
		},
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["semantic", "status"],
		summary: "",
		hidden: false,
		flags: { json: { kind: "boolean" } },
		effects: ["read"],
	}),
] as const;
