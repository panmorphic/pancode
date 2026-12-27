// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { PLAYBOOK_COMMANDS_REMEDY, PlaybookCommandRegistryMissingError } from "../domains/agents/index.js";
import { preflightWriteBoundaries } from "../domains/dispatch/write-boundary-enforcer.js";
import { readCommand } from "./lib/flags.js";
import { leafSpec } from "./lib/help.js";
import { inspectPlaybook } from "./playbook-preflight.js";
import { parsePlaybookVars, playbookVarsOrUndefined } from "./playbook-vars.js";
import { leaves as playbookLeaves } from "./specs/playbook.js";

export function runPlaybookValidate(args: ReadonlyArray<string>): number {
	const command = readCommand(leafSpec(playbookLeaves, "playbook validate"), args);
	if (typeof command === "number") return command;
	const [name] = command.positional;
	const { json } = command.flags;
	const vars = parsePlaybookVars(command.flags.var);
	if (typeof vars === "string") return command.usageError(vars);
	try {
		const result = inspectPlaybook(name, playbookVarsOrUndefined(vars));
		preflightWriteBoundaries(result.plan, process.cwd());
		if (json)
			process.stdout.write(
				`${JSON.stringify({ valid: true, playbook: name, checks: result.checks, planHash: result.plan.hash }, null, 2)}\n`,
			);
		else for (const check of result.checks) process.stdout.write(`${check.check}: ${check.summary}\n`);
		return 0;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const diagnostics = [
			message,
			...(error instanceof PlaybookCommandRegistryMissingError ? [PLAYBOOK_COMMANDS_REMEDY] : []),
		];
		if (json) process.stdout.write(`${JSON.stringify({ valid: false, playbook: name, diagnostics }, null, 2)}\n`);
		else process.stderr.write(`pancode playbook: ${diagnostics.join("\n  ")}\n`);
		// An invalid playbook cannot run as stated: exit 2, the code `fleet run <name>` refuses it with (SPEC 6.5).
		return 2;
	}
}
