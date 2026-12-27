// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { createInterface } from "node:readline/promises";
import {
	adoptionSuccess,
	applyInteropAdoption,
	detectInteropAgents,
	INTEROP_AGENT_KINDS,
	type InteropAdoptionPlan,
	interopContext,
	planInteropAdoption,
	publicMcpServer,
	renderInteropAdoptionPlan,
	requiresSeparateReview,
} from "../domains/interop/index.js";
import { sanitizeMultilineDisplayText } from "../lib/call-target/call-target.js";
import { askYesNo } from "./ask.js";
import { runInteropInspect } from "./interop-inspect.js";
import { readCommand } from "./lib/flags.js";
import { leafSpec } from "./lib/help.js";
import { writeCliFailure } from "./lib/json-out.js";
import { leaves as interopLeaves } from "./specs/interop.js";

const ADOPT = leafSpec(interopLeaves, "interop adopt");
const INSPECT = leafSpec(interopLeaves, "interop inspect");
const inspectLine = `  ${INSPECT.usage.slice("interop ".length).padEnd(30)}${INSPECT.summary}`;

const HELP = `pancode interop <subcommand>

${inspectLine}
  adopt <host> [--kind skill|agent|prompt|plugin|mcp|hook|instructions]
               [--project|--user] [--yes|-y] [--dry-run] [--verbose] [--json]

Review one agent's resources. --verbose lists each skip. --json asks on stderr.
Hooks, MCP servers, handbooks and repository content need individual approval or an explicit --kind with --yes.
To connect a delegation peer, run pancode configure --interop.
`;

type Entry = InteropAdoptionPlan["entries"][number];
const safe = (text: string) => sanitizeMultilineDisplayText(text, true).text;

function publicEntry(value: Entry) {
	const { files: _files, alternatives: _alternatives, replacement: _replacement, server, ...entry } = value;
	return server ? { ...entry, server: publicMcpServer(server) } : entry;
}

export async function runInteropCommand(args: readonly string[]): Promise<number> {
	const [sub, ...rest] = args;
	if (sub === "inspect") return runInteropInspect(rest);
	if (sub === undefined || sub === "--help" || sub === "-h") {
		(sub ? process.stdout : process.stderr).write(HELP);
		return sub ? 0 : 2;
	}
	if (sub !== "adopt") {
		const [slug, message] = sub.startsWith("-")
			? (["unknown_flag", `unknown flag: ${sub}`] as const)
			: (["unknown_command", `unknown command: ${sub}`] as const);
		writeCliFailure({ path: ["interop"], slug, message, json: args.includes("--json") });
		return 2;
	}
	const command = readCommand(ADOPT, rest, HELP);
	if (typeof command === "number") return command;
	const [source] = command.positional;
	const { kind: filter, project, yes, verbose = false, json = false, "dry-run": dryRun = false } = command.flags;
	const host = source === "claude" ? "claude-code" : source === "agy" ? "antigravity" : source;
	const hosts = INTEROP_AGENT_KINDS.filter((kind) => kind.inventory);
	const kind = hosts.find((h) => h.id === host);
	if (!kind) return command.usageError(`name a host: ${hosts.map((h) => h.id).join(", ")}`);
	const scope = project ? "project" : "user";
	const report = await detectInteropAgents({ inventory: true });
	const inventory = report.agents.find((a) => a.kind === kind.id)?.inventory;
	if (!inventory) {
		writeCliFailure({ path: ADOPT.path, slug: "not_found", message: "inventory is unknown", json });
		return 1;
	}
	const plan = planInteropAdoption({
		host: kind.id,
		inventory,
		scope,
		...(filter ? { kind: filter } : {}),
	});
	if (yes && !filter) {
		for (const entry of plan.entries) {
			// Repository content is someone else's writing: like hooks and servers it needs its own yes.
			if (entry.action !== "install" || (!requiresSeparateReview(entry) && entry.item.scope !== "project")) continue;
			entry.action = "skip";
			entry.reason = `Needs its own yes. Review with pancode interop adopt ${kind.id} --kind ${entry.item.kind}${project ? " --project" : ""}.`;
		}
	}
	const offered = plan.entries.filter((e) => e.action === "install");
	const context = interopContext(offered);
	const interactive = !dryRun && !yes && offered.length && process.stdin.isTTY && (json || process.stdout.isTTY);
	const output = json ? process.stderr : process.stdout;
	if (!json || interactive) {
		if (context) output.write(`Estimated context: ${context}.\n`);
		output.write(`${safe(renderInteropAdoptionPlan(plan, { verbose }))}\n`);
		if (inventory.diagnostics.length) output.write(`Not inventoried:\n${inventory.diagnostics.map(safe).join("\n")}\n`);
	}
	const approved: Entry[] = [];
	if (interactive) {
		const rl = createInterface({ input: process.stdin, output });
		try {
			const text = offered.filter((e) => !requiresSeparateReview(e));
			if (text.length && (await askYesNo(rl, `Install text resources (${text.length})?`, false))) approved.push(...text);
			for (const entry of offered.filter(requiresSeparateReview)) {
				output.write(`${safe(renderInteropAdoptionPlan({ ...plan, entries: [entry] }))}\n`);
				if (await askYesNo(rl, "Install this item?", false)) approved.push(entry);
			}
		} finally {
			rl.close();
		}
	}
	const installed: string[] = [];
	const diagnostics: string[] = [];
	if (!dryRun && offered.length) {
		if (!yes && !approved.length) diagnostics.push("Approval required; nothing installed.");
		for (const entry of yes ? offered : approved) {
			const result = applyInteropAdoption({ ...plan, entries: [entry] }, true);
			if (!json && result.installed.length) output.write(`${adoptionSuccess(kind.id, entry)}\n`);
			installed.push(...result.installed);
			diagnostics.push(...result.diagnostics);
		}
	}
	if (json)
		process.stdout.write(
			`${JSON.stringify({ version: 1, host: plan.host, scope: plan.scope, dryRun, entries: plan.entries.map(publicEntry), context, unknown: inventory.diagnostics, installed, diagnostics })}\n`,
		);
	for (const message of diagnostics) process.stderr.write(`${safe(message)}\n`);
	return diagnostics.length ? 1 : 0;
}
