// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { buildCustomizationGraph, CustomizationEntry } from "./config-inspect.js";
import { readCommand } from "./lib/flags.js";
import { helpRequested, leafSpec } from "./lib/help.js";
import { writeCliFailure } from "./lib/json-out.js";
import { CONFIG_HELP, leaves } from "./specs/config.js";

type CustomizationGraph = ReturnType<typeof buildCustomizationGraph>;

function renderText(cwd: string, graph: CustomizationGraph): string {
	const out: string[] = [`Effective customization for ${cwd}`, ""];

	out.push("Settings (only keys a layer set; everything else is built-in):");
	if (graph.settings.length === 0) out.push("  (none; all built-in defaults)");
	// An ignored layer explains a value better than the value does. Left to the
	// trailing Issues block, an untrusted project file read as a setting that
	// silently failed to apply.
	for (const issue of graph.issues) if (issue.startsWith("settings ")) out.push(`  ! ${issue}`);
	for (const entry of graph.settings) {
		out.push(`  ${entry.key} = ${JSON.stringify(entry.value)}  [${entry.source}]`);
		if (entry.note !== undefined) out.push(`    ${entry.note}`);
	}
	out.push("");

	const byCategory = new Map<string, CustomizationEntry[]>();
	for (const entry of graph.entries) {
		const list = byCategory.get(entry.category) ?? [];
		list.push(entry);
		byCategory.set(entry.category, list);
	}
	for (const [category, entries] of byCategory) {
		out.push(`${category}:`);
		for (const entry of entries) {
			const cost = entry.contextCostTokens !== undefined ? `, ~${entry.contextCostTokens} tok` : "";
			const hash = entry.hash ? `, #${entry.hash}` : "";
			const precedence = entry.precedence ? `, ${entry.precedence}` : "";
			out.push(`  ${entry.id}  [${entry.scope}${precedence}, reload:${entry.reloadClass}${hash}${cost}]`);
			if (entry.sourcePath) out.push(`    from ${entry.sourcePath}`);
			if (entry.precedence === "loser" && typeof entry.detail?.shadowedBy === "string")
				out.push(`    shadowed by ${entry.detail.shadowedBy}`);
			if ((entry.id === "safety.policy" || entry.id === "safety.limits") && entry.detail !== undefined)
				out.push(`    ${JSON.stringify(entry.detail)}`);
		}
		out.push("");
	}

	if (graph.issues.length > 0) {
		out.push("Issues:");
		for (const issue of graph.issues) out.push(`  - ${issue}`);
		out.push("");
	}
	return `${out.join("\n").trimEnd()}\n`;
}

/** Without a verb `config` inspects. */
export async function runConfigCommand(args: ReadonlyArray<string> = []): Promise<number> {
	const [verb, ...rest] = args;
	switch (verb) {
		case "trust":
			return (await import("./config-trust.js")).runConfigTrustCommand(rest);
		case "export":
			return (await import("./config-export.js")).runConfigExportCommand(rest);
		case "import":
			return (await import("./config-import.js")).runConfigImportCommand(rest);
		case "get":
		case "set":
		case "unset":
			return (await import("./config-set.js")).runConfigSettingCommand(verb, rest);
	}
	if (verb !== undefined && verb !== "inspect" && !verb.startsWith("-") && !helpRequested(args)) {
		const json = args.includes("--json");
		writeCliFailure({ path: ["config"], slug: "unknown_command", message: `unknown subcommand: ${verb}`, json });
		return 2;
	}
	const command = readCommand(leafSpec(leaves, "config inspect"), verb === "inspect" ? rest : args, CONFIG_HELP);
	if (typeof command === "number") return command;
	const { buildCustomizationGraph } = await import("./config-inspect.js");
	const cwd = process.cwd();
	const graph = buildCustomizationGraph(cwd);
	if (command.flags.json) {
		process.stdout.write(`${JSON.stringify(graph, null, 2)}\n`);
		return 0;
	}
	process.stdout.write(renderText(cwd, graph));
	return 0;
}
