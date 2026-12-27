// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["playbook"],
	summary: "list, author, validate, and graph playbooks",
	hidden: false,
});

export const leaves = [
	defineCommandSpec({
		path: ["playbook", "commands"],
		summary: "draft a commented playbook command registry from declared project entries",
		hidden: false,
		positionals: [{ choices: ["init"] }],
		flags: { json: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["playbook", "commands", "init"],
		summary: "draft a commented playbook command registry from declared project entries",
		hidden: false,
		flags: { json: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["playbook", "graph"],
		summary: "print a playbook's compiled waves, loops, scopes, and write boundaries",
		hidden: false,
		positionals: [{ name: "name" }],
		flags: { var: { kind: "value", value: "key=value", freeText: true, repeatable: true }, json: { kind: "boolean" } },
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["playbook", "list"],
		summary: "list built-in, plugin, user and project playbooks with validation status",
		hidden: false,
		flags: { json: { kind: "boolean" } },
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["playbook", "new"],
		summary: "copy a built-in playbook into .pancode/playbooks/",
		hidden: false,
		positionals: [{ name: "name" }],
		flags: { from: { kind: "value", value: "builtin", required: true }, json: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["playbook", "validate"],
		summary: "run a playbook's execution preflight without side effects",
		hidden: false,
		positionals: [{ name: "name" }],
		flags: { var: { kind: "value", value: "key=value", freeText: true, repeatable: true }, json: { kind: "boolean" } },
		effects: ["read"],
	}),
] as const;
