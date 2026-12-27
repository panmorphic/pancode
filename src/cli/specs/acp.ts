// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { MAX_TIMER_DELAY_MS } from "../../core/timers.js";
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["acp"],
	summary: "serve PanCode as an ACP v1 agent over stdio",
	hidden: false,
	flags: {
		cwd: { kind: "value", value: "path", type: "path" },
		attach: { kind: "value", choices: ["observe", "approve", "pair"] },
		"permission-timeout": { kind: "duration", bareUnit: "ms", max: MAX_TIMER_DELAY_MS },
		autonomy: { kind: "value", choices: ["default", "yolo"] },
		"allow-tools": { kind: "value", value: "names" },
		"delegate-tools": { kind: "value", value: "names" },
		"deny-tools": { kind: "value", value: "names" },
		"read-only": { kind: "boolean" },
		guardian: {
			kind: "boolean",
			conflicts: [
				"--attach",
				"--permission-timeout",
				"--autonomy",
				"--allow-tools",
				"--delegate-tools",
				"--deny-tools",
				"--read-only",
			],
		},
		"grant-file": { kind: "value", value: "path", type: "path", needs: "--guardian" },
	},
	effects: ["read", "write-local", "network", "model"],
	longRunning: true,
});

export const leaves = [
	defineCommandSpec({
		path: ["acp", "auth", "login"],
		summary: "",
		hidden: false,
		flags: { cwd: { kind: "value", value: "path", type: "path" } },
		effects: ["read", "write-local", "network"],
	}),
] as const;
