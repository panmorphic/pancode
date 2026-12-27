// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { MAX_TIMER_DELAY_MS } from "../../core/timers.js";
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["connections"],
	summary: "list configured connections, health, auth, and capabilities",
	hidden: false,
	flags: {
		json: { kind: "boolean" },
		probe: { kind: "boolean" },
		reasoning: { kind: "boolean", needs: "--probe" },
		tools: { kind: "boolean", needs: "--probe" },
		"tools-timeout": { kind: "duration", bareUnit: "s", max: MAX_TIMER_DELAY_MS, needs: "--tools" },
		connection: { kind: "value", value: "id" },
	},
	effects: ["read", "write-local", "network", "model"],
	defaultAction: true,
});

export const leaves = [
	defineCommandSpec({
		path: ["connections", "convert"],
		summary: "",
		hidden: false,
		positionals: [{ name: "id" }],
		flags: { runtime: { kind: "value", value: "runtimeId", required: true } },
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["connections", "remove"],
		summary: "",
		hidden: false,
		positionals: [{ name: "id" }],
		effects: ["write-local", "destructive"],
	}),
	defineCommandSpec({
		path: ["connections", "rename"],
		summary: "",
		hidden: false,
		positionals: [{ name: "old" }, { name: "new" }],
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["connections", "use"],
		summary: "",
		hidden: false,
		positionals: [{ name: "id" }],
		flags: { model: { kind: "value", value: "id" } },
		effects: ["read", "write-local"],
	}),
] as const;
