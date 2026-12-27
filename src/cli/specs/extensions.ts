// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type CommandSpec, defineCommandSpec, type FlagDeclarations, type PositionalDeclaration } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["extensions"],
	summary: "author, discover, validate, test, run, and configure extensions",
	hidden: false,
});

const json = { json: { kind: "boolean" } } as const;
const path = [{ name: "path" }] as const;

const leaf = <
	const P extends readonly [string, ...string[]],
	const O extends readonly PositionalDeclaration[],
	const F extends FlagDeclarations,
>(
	path: P,
	positionals: O,
	flags: F,
	summary: string,
	effects?: CommandSpec["effects"],
) =>
	defineCommandSpec({ path, summary, hidden: false, positionals, flags, ...(effects !== undefined ? { effects } : {}) });

/** Every extensions leaf in the order `pancode extensions --help` lists them; `--help --all` and `help --json` read these. */
export const leaves = [
	leaf(
		["extensions", "init"],
		[{ name: "id" }],
		{
			template: { kind: "value", choices: ["status", "hook", "panel", "tool", "workspace"] },
			out: { kind: "value", value: "path", type: "path" },
		},
		"scaffold a new extension directory",
	),
	leaf(["extensions", "discover"], path, json, "scan a package directory or its children for extension manifests"),
	leaf(["extensions", "validate"], path, json, "run an extension's startup registration check", ["read"]),
	leaf(["extensions", "test"], path, {}, "run an extension package's tests", ["read", "write-local", "network"]),
	leaf(
		["extensions", "run"],
		[{ name: "id" }, { name: "command" }, { name: "argument", optional: true, variadic: true }],
		json,
		"invoke an installed extension's operator command",
	),
	leaf(
		["extensions", "services"],
		[{ name: "id" }],
		{
			model: { kind: "value", value: "connection/model", pattern: /^[^/]+\/./u, conflicts: ["--clear"] },
			"session-tokens": { kind: "count", needs: "--model" },
			clear: { kind: "boolean" },
			user: { kind: "boolean", conflicts: ["--project"] },
			project: { kind: "boolean" },
			...json,
		},
		"inspect or assign an extension's model and session token budget",
	),
] as const;
