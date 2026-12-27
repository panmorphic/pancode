// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Explicit foreign or portable package import with the same review shape as interop adopt. */

import { createInterface } from "node:readline/promises";
import { readSettings } from "../core/config.js";
import {
	applyHubImport,
	type HubImportPlan,
	hubImportPlanSummary,
	planHubImport,
	releaseHubImport,
	renderHubImportPlan,
} from "../domains/interop/index.js";
import { printError } from "./argv.js";
import { readCommand } from "./lib/flags.js";
import { leafSpec } from "./lib/help.js";
import { leaves as hubLeaves } from "./specs/hub.js";

const HELP = `pancode ${leafSpec(hubLeaves, "hub import").usage}

Review and import a plugin or a bare skill from a local directory or a
GitHub tree URL (https://github.com/owner/repo/tree/ref/path). A portable root
plugin.json is imported as-is (data only). A .claude-plugin/plugin.json or
.codex-plugin/plugin.json plugin is normalized into a portable PanCode
plugin: skills keep their text and frontmatter names, command markdown becomes
prompt recipes, Claude agents become read-only PanCode agents. A directory
holding only a SKILL.md becomes a one-skill package; one whose instructions use
a script import cannot copy is refused, and hub package keeps it instead.
Hooks, MCP, LSP, scripts and host settings are reported and never activated.
Imported packages keep foreign trust; --format (claude, claude-code, or codex)
disambiguates when both hidden manifests exist. Source files are never changed.
`;

export async function runHubImport(args: ReadonlyArray<string>): Promise<number> {
	const command = readCommand(leafSpec(hubLeaves, "hub import"), args, HELP);
	if (typeof command === "number") return command;
	const { flags, positional } = command;
	const { "dry-run": dryRun, json } = flags;
	const scope = flags.user ? "user" : flags.project ? "project" : undefined;
	const format = flags.format === "claude" ? "claude-code" : flags.format;
	const emit = (value: unknown): void => {
		process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
	};
	let plan: HubImportPlan;
	try {
		plan = planHubImport(positional[0], {
			cwd: process.cwd(),
			...(scope ? { scope } : {}),
			...(format ? { format } : {}),
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (json) emit({ ok: false, error: message });
		else printError(message);
		return 1;
	}
	try {
		if (!json) process.stdout.write(`${renderHubImportPlan(plan)}\n`);
		if (dryRun || plan.action !== "install") {
			if (json) emit({ ok: plan.action === "install", confirmed: false, plan: hubImportPlanSummary(plan) });
			return plan.action === "install" ? 0 : 1;
		}
		let yes = flags.yes === true;
		if (!yes && !json && process.stdin.isTTY && process.stdout.isTTY) {
			const rl = createInterface({ input: process.stdin, output: process.stdout });
			try {
				yes = (await rl.question("Import this plan? [y/N] ")).trim().toLowerCase() === "y";
			} finally {
				rl.close();
			}
		}
		let trustProjectImports: boolean | undefined;
		try {
			trustProjectImports = readSettings().integrations.hub.trustProjectImports === true;
		} catch {
			trustProjectImports = undefined;
		}
		const summary = hubImportPlanSummary(plan);
		const result = applyHubImport(plan, yes, trustProjectImports === undefined ? {} : { trustProjectImports });
		plan = { ...plan, cleanup: () => {} };
		if (json) emit({ ok: result.published, confirmed: yes, plan: summary, result });
		else {
			if (result.installed) process.stdout.write(`Installed ${result.installed} at ${result.destination}\n`);
			if (result.validation) {
				const count = result.validation.validation.resources.length;
				process.stdout.write(
					`${result.validation.valid ? "Validated" : "Validation failed for"} ${count} installed resource${count === 1 ? "" : "s"}\n`,
				);
				for (const diagnostic of result.validation.validation.diagnostics)
					process.stderr.write(
						`  [${diagnostic.code}] ${diagnostic.message}${diagnostic.path ? ` (${diagnostic.path})` : ""}\n`,
					);
			}
			process.stdout.write(
				`Trust: foreign; trust gate ${result.admission.gate} is ${
					result.admission.gateEnabled === "unknown" ? "unread" : result.admission.gateEnabled ? "enabled" : "disabled"
				}; runtime availability is reported by the hub inventory\n`,
			);
			for (const diagnostic of result.diagnostics) process.stderr.write(`${diagnostic}\n`);
		}
		return result.published && (result.validation?.valid ?? true) && result.diagnostics.length === 0 ? 0 : 1;
	} finally {
		releaseHubImport(plan);
	}
}
