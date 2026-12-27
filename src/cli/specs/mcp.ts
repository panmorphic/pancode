// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, defineLeaf } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["mcp"],
	summary: "list, test and trust declared MCP servers",
	hidden: false,
});

const json = { json: { kind: "boolean" } } as const;
const scope = { scope: { kind: "value", choices: ["user", "project"] } } as const;
const id = [{ name: "id" }] as const;
const skill = { kind: "value", value: "name|uri" } as const;

export const leaves = [
	defineLeaf(["mcp", "add"], [{ name: "id" }, { name: "command", variadic: true }], {
		url: { kind: "value", value: "url", required: true, conflicts: ["<command>"] },
		header: { kind: "value", value: "Name=key", pattern: /^[^=]+=./su, repeatable: true, needs: "--url" },
		...scope,
		...json,
	}),
	defineLeaf(["mcp", "list"], [], { refresh: { kind: "boolean" }, ...json }, "", ["read"]),
	defineLeaf(["mcp", "login"], id, { "client-secret": { kind: "boolean" }, ...json }, "", [
		"read",
		"write-local",
		"network",
	]),
	defineLeaf(["mcp", "logout"], id, json),
	defineLeaf(["mcp", "remove"], id, { ...scope, ...json }, "", ["write-local", "destructive"]),
	defineLeaf(
		["mcp", "test"],
		id,
		{
			call: { kind: "value", value: "tool", repeatable: true },
			args: { kind: "value", value: "json", repeatable: true, needs: "--call" },
			...json,
		},
		"",
		["read", "write-local", "network"],
	),
	defineLeaf(["mcp", "trust"], id, {
		"action-class": { kind: "value", choices: ["read", "execute", "destructive", "unknown"] },
		network: { kind: "boolean" },
		allow: { kind: "value", value: "host:port", repeatable: true },
		surface: { kind: "boolean", conflicts: ["--action-class", "--network", "--allow", "--skill"] },
		skill: { ...skill, conflicts: ["--action-class", "--network", "--allow"] },
		hash: { kind: "value", value: "digest" },
		...json,
	}),
	defineLeaf(["mcp", "untrust"], id, { skill, ...json }),
] as const;
