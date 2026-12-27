// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["store"],
	summary: "inspect, verify and manage this project's store",
	hidden: false,
});

export const leaves = [
	defineCommandSpec({
		path: ["store", "adopt"],
		summary: "",
		hidden: false,
		positionals: [{ name: "projectKey", optional: true }],
		flags: { json: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["store", "get"],
		summary: "",
		hidden: false,
		positionals: [{ name: "tag:blob" }],
		flags: { to: { kind: "value", value: "path", type: "path" }, json: { kind: "boolean" } },
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["store", "history"],
		summary: "",
		hidden: false,
		positionals: [{ name: "tag:blob" }],
		flags: { json: { kind: "boolean" } },
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["store", "locks"],
		summary: "",
		hidden: false,
		flags: { json: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["store", "locks", "break"],
		summary: "",
		hidden: false,
		positionals: [{ name: "id" }],
		flags: { yes: { kind: "boolean" }, json: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["store", "list"],
		summary: "",
		hidden: false,
		positionals: [{ name: "tag" }, { name: "pattern", optional: true }],
		flags: { json: { kind: "boolean" } },
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["store", "login"],
		summary: "",
		hidden: false,
		flags: {},
		effects: ["read", "write-local", "network"],
	}),
	defineCommandSpec({
		path: ["store", "logout"],
		summary: "",
		hidden: false,
		flags: {},
	}),
	defineCommandSpec({
		path: ["store", "put"],
		summary: "",
		hidden: false,
		positionals: [{ name: "tag" }, { name: "file" }],
		flags: {
			blob: { kind: "value", value: "name" },
			note: { kind: "value", value: "text", freeText: true },
			link: { kind: "boolean" },
			json: { kind: "boolean" },
		},
	}),
	defineCommandSpec({
		path: ["store", "reclaim"],
		summary: "",
		hidden: false,
		flags: { yes: { kind: "boolean" }, json: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["store", "remove"],
		summary: "",
		hidden: false,
		positionals: [{ name: "tag:blob" }],
		flags: { yes: { kind: "boolean" }, json: { kind: "boolean" } },
		effects: ["write-local", "destructive"],
	}),
	defineCommandSpec({
		path: ["store", "remove-tag"],
		summary: "",
		hidden: false,
		positionals: [{ name: "tag" }],
		flags: { yes: { kind: "boolean" }, json: { kind: "boolean" } },
		effects: ["write-local", "destructive"],
	}),
	defineCommandSpec({
		path: ["store", "stat"],
		summary: "",
		hidden: false,
		positionals: [{ name: "tag:blob" }],
		flags: { json: { kind: "boolean" } },
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["store", "tags"],
		summary: "",
		hidden: false,
		flags: { json: { kind: "boolean" } },
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["store", "usage"],
		summary: "",
		hidden: false,
		positionals: [{ name: "tag", optional: true }],
		flags: { json: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["store", "verify"],
		summary: "",
		hidden: false,
		positionals: [{ name: "tag" }, { name: "pattern", optional: true }],
		flags: { "hash-large": { kind: "boolean" }, "record-unrecorded": { kind: "boolean" }, json: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["store", "where"],
		summary: "",
		hidden: false,
		flags: { json: { kind: "boolean" } },
		effects: ["read"],
	}),
] as const;
