// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { MAX_TIMER_DELAY_MS } from "../../core/timers.js";
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["doctor"],
	summary: "diagnose state; --fix creates or repairs it",
	hidden: false,
	flags: {
		fix: { kind: "boolean" },
		yes: { kind: "boolean", short: "y", needs: "--fix" },
		json: { kind: "boolean" },
		verbose: { kind: "boolean" },
		deep: { kind: "boolean" },
		"tools-timeout": { kind: "duration", bareUnit: "s", max: MAX_TIMER_DELAY_MS, needs: "--deep" },
	},
	effects: ["read", "write-local", "network"],
});
