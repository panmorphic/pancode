// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type CommandSpec, defineCommandSpec, type FlagDeclarations } from "../lib/help.js";

const listener = {
	port: { kind: "count", min: 0, max: 65_535 },
	listen: { kind: "value", value: "ip" },
	tailnet: { kind: "boolean" },
} as const satisfies FlagDeclarations;

/** The gui server reads the same words itself (`serverOptions`): a flag it takes that is missing here is refused first. */
export const spec = defineCommandSpec({
	path: ["gui"],
	summary: "open the alpha graphical application; 'gui background restart' after an upgrade",
	hidden: false,
	flags: {
		path: { kind: "value", value: "/app/path" },
		open: { kind: "boolean", conflicts: ["--no-open"] },
		"no-open": { kind: "boolean" },
		foreground: { kind: "boolean", conflicts: ["--reuse-background"] },
		"reuse-background": { kind: "boolean" },
		...listener,
		"idle-exit": { kind: "duration", bareUnit: "ms" },
		"log-file": { kind: "value", value: "file", type: "path" },
		"token-stdin": { kind: "boolean" },
		"new-window": { kind: "boolean", hidden: true },
		"attach-running": { kind: "boolean", hidden: true },
		persistent: { kind: "value", hidden: true },
		fixture: { kind: "boolean", hidden: true },
	},
	longRunning: true,
});

const leaf = (group: string, verb: string, effects: CommandSpec["effects"] & object, flags: FlagDeclarations) =>
	defineCommandSpec({ path: ["gui", group, verb], summary: "", hidden: false, flags, effects });

const directory = { directory: { kind: "value", value: "dir", type: "path" } } as const;
const prefix = { prefix: { kind: "value", value: "dir", type: "path" } } as const;

export const leaves = [
	leaf("background", "install", ["read", "write-local", "network"], {
		handover: { kind: "boolean" },
		open: { kind: "boolean" },
		...listener,
		...directory,
		...prefix,
		json: { kind: "boolean" },
	}),
	leaf("background", "status", ["read"], directory),
	leaf("background", "start", ["read", "write-local"], directory),
	leaf("background", "open", ["read", "write-local"], { "new-window": { kind: "boolean" }, ...directory }),
	leaf("background", "restart", ["read", "write-local"], { "if-idle": { kind: "boolean" }, ...directory }),
	leaf("background", "stop", ["read", "write-local"], directory),
	leaf("background", "uninstall", ["write-local", "destructive"], directory),
	leaf("launcher", "install", ["read", "write-local"], prefix),
	leaf("launcher", "status", ["read"], prefix),
	leaf("launcher", "uninstall", ["write-local", "destructive"], prefix),
] as const;
