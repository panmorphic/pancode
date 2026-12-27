// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { MAX_TIMER_DELAY_MS } from "../../core/timers.js";
import { defineCommandSpec } from "../lib/help.js";

const cwd = { kind: "value", value: "path", type: "path" } as const;

/** What shapes the session `acp` serves. */
const session = {
	"permission-timeout": { kind: "duration", bareUnit: "ms", max: MAX_TIMER_DELAY_MS },
	autonomy: { kind: "value", choices: ["default", "yolo"] },
	"allow-tools": { kind: "value", value: "names" },
	"delegate-tools": { kind: "value", value: "names" },
	"deny-tools": { kind: "value", value: "names" },
	"read-only": { kind: "boolean" },
} as const;

export const spec = defineCommandSpec({
	path: ["acp"],
	summary: "serve PanCode as an ACP v1 agent over stdio",
	hidden: false,
	flags: {
		cwd,
		attach: { kind: "value", choices: ["observe", "approve", "pair"] },
		...session,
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
		// A client adds `auth login` to the arguments it starts the server with, so those are read and change nothing.
		flags: {
			...Object.fromEntries(Object.entries(session).map(([name, flag]) => [name, { ...flag, hidden: true }])),
			cwd,
		},
		effects: ["read", "write-local", "network"],
	}),
] as const;
