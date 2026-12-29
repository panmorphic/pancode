// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { loadDomains } from "../core/domain-loader.js";
import { createAgentsDomainModule } from "../domains/agents/module.js";
import { type AgentSpec, isUserVisibleAgent } from "../domains/agents/spec.js";
import { ConfigDomainModule } from "../domains/config/module.js";
import { createExtensionsDomainModule } from "../domains/extensions/module.js";
import { ensurePancodeState } from "../domains/install/index.js";
import { readServedPlugins } from "../domains/plugins/index.js";
import { PluginsDomainModule } from "../domains/plugins/module.js";
import { SafetyDomainModule } from "../domains/safety/module.js";
import { loadSkills } from "../domains/skills/skills/loader.js";
import { readCommand } from "./lib/flags.js";
import { leafSpec } from "./lib/help.js";
import { leaves as agentsLeaves, spec as agentsSpec } from "./specs/agents.js";

const VALIDATE = leafSpec(agentsLeaves, "agents validate");

const HELP = `pancode ${agentsSpec.usage}
pancode ${VALIDATE.usage}

List user-facing agent specs from built-in, plugin, user, and project recipes.

Flags:
  --json   emit specs as JSON instead of the formatted table
  --all    include shadow/internal specs reserved for PanCode orchestration

validate checks this repository's agent setup: project and user agent recipes,
project and user skills, and the fleet bindings in .pancode/settings.local.yaml.
It prints every problem as one "file: field: message" line and exits 1 when
there is any, so the whole list can be handed back to whoever wrote the files.
`;

export async function runAgentsCommand(args: ReadonlyArray<string>): Promise<number> {
	if (args[0] === "validate") return runAgentsValidate(args.slice(1));
	// `list` is the list verb every other group spells (C14); the bare form stays the default read.
	const command = readCommand(agentsSpec, args, HELP);
	if (typeof command === "number") return command;
	const { json, all } = command.flags;
	ensurePancodeState();
	const result = await loadDomains([
		ConfigDomainModule,
		SafetyDomainModule,
		PluginsDomainModule,
		createExtensionsDomainModule({ servedPlugins: readServedPlugins }),
		createAgentsDomainModule({ loadSkills }),
	]);
	const agents = result.getContract("agents");
	if (!agents) {
		process.stderr.write("agents: domain not loaded\n");
		await result.stop();
		return 1;
	}
	const specs = all ? agents.listSpecs() : agents.listSpecs().filter(isUserVisibleAgent);
	if (json) {
		const withoutBody = specs.map(({ body: _body, ...rest }) => rest);
		process.stdout.write(`${JSON.stringify(withoutBody, null, 2)}\n`);
	} else {
		for (const spec of specs) {
			renderLine(spec);
		}
	}
	await result.stop();
	return 0;
}

async function runAgentsValidate(args: ReadonlyArray<string>): Promise<number> {
	const command = readCommand(VALIDATE, args, HELP);
	if (typeof command === "number") return command;
	const { json } = command.flags;
	ensurePancodeState();
	const { formatHarnessIssues, validateHarnessAt } = await import("../domains/agents/harness-validate.js");
	const workspaceRoot = process.cwd();
	const issues = validateHarnessAt(workspaceRoot, { loadSkills });
	if (json) {
		process.stdout.write(`${JSON.stringify({ ok: issues.length === 0, workspaceRoot, issues }, null, 2)}\n`);
	} else if (issues.length === 0) {
		process.stdout.write(`agents validate: no problems found in ${workspaceRoot}\n`);
	} else {
		process.stdout.write(`${formatHarnessIssues(issues)}\n`);
	}
	return issues.length === 0 ? 0 : 1;
}

function renderLine(spec: AgentSpec): void {
	const shape = `${spec.audience}/${spec.category}/${spec.capabilityClass}/${spec.latencyClass}`;
	const skills = spec.skills.length > 0 ? ` skills=${spec.skills.join(",")}` : "";
	const maximum = spec.budget.maximum ? `..${spec.budget.maximum.toolCalls}` : "";
	const budget = `${spec.budget.toolCalls}${maximum}/${spec.budget.synthesis ? "synthesize" : "stop"}`;
	process.stdout.write(`${spec.id.padEnd(20)} ${shape.padEnd(48)} ${spec.description}${skills} budget=${budget}\n`);
}
