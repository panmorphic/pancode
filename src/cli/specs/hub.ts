// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { HUB_COMPONENT_KINDS, HUB_DOMAINS, HUB_LINEAGE_KINDS } from "../../core/views/hub-words.js";
import { defineCommandSpec, defineLeaf } from "../lib/help.js";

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
const approvals = { yes: { kind: "boolean" }, allow: { kind: "value", value: "lines" } } as const;
const all = { all: { kind: "boolean" } } as const;
const kind = { kind: { kind: "value", choices: ["skill", "plugin", "extension"] } } as const;
const REF = "kind:name|name";
const path = [{ name: "path" }] as const;
const pathOrRef = [{ name: `path|${REF}` }] as const;
const ref = [{ name: REF }] as const;
const query = [{ name: "query", optional: true, variadic: true }] as const;

/** Every hub leaf in the order `pancode hub --help` lists them; that list, `--help --all` and `help --json` read these. */
export const leaves = [
	defineLeaf(
		["hub", "search"],
		query,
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
	defineLeaf(["hub", "list"], [], { ...kind, ...scope, ...all, ...from, ...json }, "list installed package copies", [
		"read",
	]),
	defineLeaf(
		["hub", "inspect"],
		pathOrRef,
		{ ...scope, ...from, ...json },
		"show one package's contents, partner, and review facts",
		["read"],
	),
	defineLeaf(
		["hub", "components"],
		query,
		{
			kind: { kind: "value", choices: HUB_COMPONENT_KINDS },
			source: { kind: "value", choices: ["core", "package", "user", "project", "compat"] },
			...all,
			...json,
		},
		"list discovered skills, agents, prompts, and playbooks with owner and invocation",
		["read"],
	),
	defineLeaf(
		["hub", "inventory"],
		[],
		{ ...all, ...json },
		"report skill admission or print the bounded, body-free JSON inventory",
		["read"],
	),
	defineLeaf(["hub", "install"], pathOrRef, { ...scope, ...from, ...force, ...approvals, ...dryRun, ...json }, "", [
		"read",
		"write-local",
		"network",
	]),
	defineLeaf(
		["hub", "update"],
		ref,
		{
			all: { kind: "boolean", conflicts: [`<${REF}>`, "--allow"] },
			...scope,
			...from,
			...force,
			...approvals,
			...dryRun,
			...json,
		},
		"",
		["read", "write-local", "network"],
	),
	defineLeaf(
		["hub", "allow"],
		[...ref, { name: "lines" }],
		{ ...scope, ...json },
		"allow selected lines on an installed copy",
	),
	defineLeaf(["hub", "enable"], ref, { ...scope, ...from, ...approvals, ...dryRun, ...json }),
	defineLeaf(["hub", "disable"], ref, { ...scope, ...from, ...approvals, ...dryRun, ...json }),
	defineLeaf(["hub", "remove"], ref, { ...scope, ...from, ...approvals, ...dryRun, ...json }, "", [
		"write-local",
		"destructive",
	]),
	defineLeaf(
		["hub", "import"],
		[{ name: "path|github-tree-url" }],
		{
			...scope,
			format: { kind: "value", choices: ["claude", "claude-code", "codex"] },
			...dryRun,
			...json,
			yes: { kind: "boolean" },
		},
		"review and import a plugin or a bare skill from a local directory or a GitHub tree URL",
	),
	defineLeaf(["hub", "register"], path, { ...scope, ...from, ...force, ...json }),
	defineLeaf(
		["hub", "drift"],
		[{ name: REF, optional: true }],
		{ ...scope, ...json },
		"verify installed copies against their recorded digests and sources",
		["read"],
	),
	defineLeaf(["hub", "validate"], [{ name: "package-path|skill-dir|SKILL.md" }], json, "", ["read"]),
	defineLeaf(["hub", "package"], [{ name: "skill-dir" }], { ...force, ...dryRun, ...json }),
	defineLeaf(["hub", "refresh"], [], json, "fetch the signed hub index and keep it only when its signatures verify", [
		"read",
		"write-local",
		"network",
	]),
	defineLeaf(["hub", "status"], [], json, "show the kept hub index, its sequences, expiry and revocations", ["read"]),
	defineLeaf(["hub", "remote", "confirm"], [{ name: "url" }], json),
	defineLeaf(["hub", "sync"], [], json, "", ["read", "write-local", "network"]),
	defineLeaf(["hub", "push"], [], json, "", ["read", "write-local", "network"]),
] as const;
