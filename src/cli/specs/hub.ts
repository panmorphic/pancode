// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { HUB_COMPONENT_KINDS, HUB_DOMAINS, HUB_LINEAGE_KINDS } from "../../core/views/hub-words.js";
import { type CommandSpec, defineCommandSpec, type FlagDeclarations, type PositionalDeclaration } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["hub"],
	summary: "search, install, update, import, inspect, and manage skills, plugins, and extensions",
	hidden: false,
});

const json = { json: { kind: "boolean" } } as const;
const scope = { user: { kind: "boolean", conflicts: ["--project"] }, project: { kind: "boolean" } } as const;
const from = { from: { kind: "value", value: "index.yaml", type: "path" } } as const;
const force = { force: { kind: "boolean", short: "f" } } as const;
const dryRun = { "dry-run": { kind: "boolean" } } as const;
const all = { all: { kind: "boolean" } } as const;
const kind = { kind: { kind: "value", choices: ["skill", "plugin", "extension"] } } as const;
const REF = "kind:name|name";

/** `operand` is the one word the command takes; `query...` takes any number and `ref?` may be left out. */
const leaf = <const P extends readonly [string, ...string[]]>(
	path: P,
	operand: string | null,
	flags: FlagDeclarations,
	summary = "",
	effects?: CommandSpec["effects"],
) => {
	const name = operand?.replace(/\.\.\.$|\?$/u, "") ?? "";
	const positional: PositionalDeclaration = {
		name,
		...(name !== operand ? { optional: true } : {}),
		...(operand?.endsWith("...") ? { variadic: true } : {}),
	};
	return defineCommandSpec({
		path,
		summary,
		hidden: false,
		...(operand !== null ? { positionals: [positional] } : {}),
		flags,
		...(effects !== undefined ? { effects } : {}),
	});
};

/** Every hub leaf in the order `pancode hub --help` lists them; that list, `--help --all` and `help --json` read these. */
export const leaves = [
	leaf(
		["hub", "search"],
		"query...",
		{
			...kind,
			domain: { kind: "value", choices: HUB_DOMAINS },
			lineage: { kind: "value", choices: HUB_LINEAGE_KINDS },
			provides: { kind: "value", choices: [...HUB_COMPONENT_KINDS, "mcp"] },
			...scope,
			...from,
			...json,
		},
		"search or browse the package catalog",
		["read", "write-local", "network"],
	),
	leaf(["hub", "list"], null, { ...kind, ...scope, ...all, ...from, ...json }, "list installed package copies", [
		"read",
	]),
	leaf(
		["hub", "inspect"],
		`path|${REF}`,
		{ ...scope, ...from, ...json },
		"show one package's contents, partner, and review facts",
		["read"],
	),
	leaf(
		["hub", "components"],
		"query...",
		{
			kind: { kind: "value", choices: HUB_COMPONENT_KINDS },
			source: { kind: "value", choices: ["core", "package", "user", "project", "compat"] },
			...all,
			...json,
		},
		"list discovered skills, agents, prompts, and playbooks with owner and invocation",
		["read"],
	),
	leaf(
		["hub", "inventory"],
		null,
		{ ...all, ...json },
		"report skill admission or print the bounded, body-free JSON inventory",
		["read"],
	),
	leaf(["hub", "install"], `path|${REF}`, { ...scope, ...from, ...force, ...dryRun, ...json }, "", [
		"read",
		"write-local",
		"network",
	]),
	leaf(
		["hub", "update"],
		REF,
		{ all: { kind: "boolean", conflicts: [`<${REF}>`] }, ...scope, ...from, ...force, ...dryRun, ...json },
		"",
		["read", "write-local", "network"],
	),
	leaf(["hub", "enable"], REF, { ...scope, ...from, ...dryRun, ...json }),
	leaf(["hub", "disable"], REF, { ...scope, ...from, ...dryRun, ...json }),
	leaf(["hub", "remove"], REF, { ...scope, ...from, ...dryRun, ...json }, "", ["write-local", "destructive"]),
	leaf(
		["hub", "import"],
		"path|github-tree-url",
		{
			...scope,
			format: { kind: "value", choices: ["claude", "claude-code", "codex"] },
			...dryRun,
			...json,
			yes: { kind: "boolean" },
		},
		"review and import a plugin or a bare skill from a local directory or a GitHub tree URL",
	),
	leaf(["hub", "register"], "path", { ...scope, ...from, ...force, ...json }),
	leaf(
		["hub", "drift"],
		`${REF}?`,
		{ ...scope, ...json },
		"verify installed copies against their recorded digests and sources",
		["read"],
	),
	leaf(["hub", "validate"], "package-path|skill-dir|SKILL.md", json, "", ["read"]),
	leaf(["hub", "package"], "skill-dir", { ...force, ...dryRun, ...json }),
	leaf(["hub", "refresh"], null, json, "fetch the signed hub index and keep it only when its signatures verify", [
		"read",
		"write-local",
		"network",
	]),
	leaf(["hub", "status"], null, json, "show the kept hub index, its sequences, expiry and revocations", ["read"]),
	leaf(["hub", "remote", "confirm"], "url", json),
	leaf(["hub", "sync"], null, json, "", ["read", "write-local", "network"]),
	leaf(["hub", "push"], null, json, "", ["read", "write-local", "network"]),
] as const;
