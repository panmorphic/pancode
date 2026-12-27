// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { makeDirectorySync } from "../core/make-directory.js";
import { playbookCommandsPath } from "../domains/agents/index.js";
import { readCommand } from "./lib/flags.js";
import { leafSpec } from "./lib/help.js";
import { jsonDocument } from "./lib/json-out.js";
import { leaves as playbookLeaves } from "./specs/playbook.js";
import { discoverDeclaredProjectCommands } from "./verifier-authoring.js";

function quoted(value: string): string {
	return JSON.stringify(value);
}

export function runPlaybookCommands(argv: ReadonlyArray<string>): number {
	const command = readCommand(leafSpec(playbookLeaves, "playbook commands"), argv);
	if (typeof command === "number") return command;
	const destination = playbookCommandsPath(process.cwd());
	if (existsSync(destination)) return command.usageError(`destination already exists: ${destination}`, "io");
	const entries = discoverDeclaredProjectCommands(process.cwd());
	const lines = [
		"# Draft playbook command registry.",
		"# Every entry was discovered from a project declaration. Uncommenting an entry confirms its exact invocation.",
		"# The built-in build-test and sdlc playbooks run the ids test and commit, so rename an entry to the id a playbook needs.",
		"# version: 1",
		"# commands:",
	];
	for (const entry of entries) {
		lines.push(
			`#   ${entry.id}:`,
			`#     argv: [${entry.command.map(quoted).join(", ")}]`,
			`#     description: ${quoted(`Discovered from ${entry.provenance.path}: ${entry.provenance.detail}`)}`,
		);
	}
	makeDirectorySync(dirname(destination));
	writeFileSync(destination, `${lines.join("\n")}\n`, { flag: "wx" });
	process.stdout.write(
		command.flags.json ? `${JSON.stringify(jsonDocument({ path: destination }))}\n` : `${destination}\n`,
	);
	return 0;
}
