// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { makeDirectorySync } from "../core/make-directory.js";
import { builtinPlaybooksDir, projectPlaybooksDir } from "../domains/agents/index.js";
import { readCommand } from "./lib/flags.js";
import { leafSpec } from "./lib/help.js";
import { jsonDocument } from "./lib/json-out.js";
import { leaves as playbookLeaves } from "./specs/playbook.js";

const SAFE_STEM = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/u;

function builtinPlaybookNames(): string[] {
	return readdirSync(builtinPlaybooksDir())
		.filter((entry) => entry.endsWith(".md"))
		.map((entry) => entry.slice(0, -3))
		.sort();
}

export function runPlaybookNew(argv: ReadonlyArray<string>): number {
	const command = readCommand(leafSpec(playbookLeaves, "playbook new"), argv);
	if (typeof command === "number") return command;
	const { usageError: usage } = command;
	const { from: builtin, json } = command.flags;
	const [name] = command.positional;
	if (!SAFE_STEM.test(name)) return usage(`'${name}' is not a safe file stem`);
	const builtins = builtinPlaybookNames();
	if (!builtins.includes(builtin)) {
		return usage(`unknown built-in playbook '${builtin}'. Known built-in playbooks: ${builtins.join(", ")}`);
	}
	const destination = join(projectPlaybooksDir(process.cwd()), `${name}.md`);
	if (existsSync(destination)) return usage(`destination already exists: ${destination}`, "io");
	const source = join(builtinPlaybooksDir(), `${builtin}.md`);
	makeDirectorySync(dirname(destination));
	const sourceText = readFileSync(source, "utf8");
	const renamed = sourceText.replace(/^name:\s*[^\n]+$/mu, `name: ${name}`);
	writeFileSync(destination, renamed, { flag: "wx" });
	process.stdout.write(json ? `${JSON.stringify(jsonDocument({ path: destination }))}\n` : `${destination}\n`);
	return 0;
}
