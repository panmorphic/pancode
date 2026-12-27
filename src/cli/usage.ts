// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolve } from "node:path";
import { validateSettingsFile } from "../core/config.js";
import { cwdHash } from "../core/cwd-hash.js";
import { COST_NOT_MEASURED } from "../core/telemetry/render.js";
import { pancodeStateDir } from "../core/xdg.js";
import { BLIND_RUNS_NOTE, blindRuns } from "../domains/agentives/index.js";
import { openRunRegistry } from "../domains/dispatch/state.js";
import { usageReportWindow } from "../domains/telemetry/usage-window.js";
import { readCommand } from "./lib/flags.js";
import { spec as usageSpec } from "./specs/usage.js";
import { economyLines } from "./telemetry-read.js";

const HELP = `pancode ${usageSpec.usage}

Sessions, worker runs, tool and permission decisions, tokens and spend over the
last days, read from PanCode's telemetry. Nothing is written. Prompt counts the
whole input, cached and fresh; --json also splits it into input (uncached),
cacheRead and cacheWrite.

  --repo <path>   only this repository, with its .pancode/worktrees task worktrees
  --days <n>      window in days (default 30)
  --json          print the report as JSON
`;
const DEFAULT_WINDOW_DAYS = 30;

export async function runUsageCommand(argv: ReadonlyArray<string>): Promise<number> {
	const command = readCommand(usageSpec, argv[0] === "report" ? argv.slice(1) : argv, HELP);
	if (typeof command === "number") return command;
	const { repo, days = DEFAULT_WINDOW_DAYS, json } = command.flags;
	const path = repo === undefined ? null : resolve(repo);
	const blind = blindRuns(() => openRunRegistry().list());
	if (blind.size > 0) process.stderr.write(`pancode usage: ${BLIND_RUNS_NOTE}\n`);
	const {
		from,
		to: now,
		report,
		diagnostics,
	} = await usageReportWindow(
		pancodeStateDir(),
		path === null ? null : cwdHash(path),
		days,
		Date.now(),
		validateSettingsFile().settings.funding,
		blind,
	);
	for (const note of diagnostics.notes) process.stderr.write(`pancode usage: ${note}\n`);
	if (json) {
		process.stdout.write(`${JSON.stringify(report)}\n`);
		return 0;
	}
	const out = (text: string) => process.stdout.write(`${text}\n`);
	out(
		`usage report: ${new Date(from).toISOString()} -> ${new Date(now).toISOString()}${path === null ? "" : ` repo=${path}`}`,
	);
	out(`sessions in window: ${report.sessions.display}`);
	out(`dispatch runs in window: ${report.runs.display}`);
	if (report.stepPipelines.settled.fact.kind !== "measured" || report.stepPipelines.settled.fact.value > 0)
		out(
			`step pipelines: ${report.stepPipelines.settled.display} ended, ${report.stepPipelines.incomplete.display} before the step tool reported pipelineDone`,
		);
	out(`tool decisions: ${report.decisions.total.display} (${report.decisions.blocked.display} blocked/denied)`);
	const approvals = report.approvals;
	out(
		`permission decisions: ${approvals.requested.display} requested, ${approvals.granted.display} granted, ${approvals.denied.display} denied, ${approvals.expired.display} expired; approval rate ${approvals.rate.display}`,
	);
	const judge = report.safetyJudge;
	out(
		`safety judge reviews: ${judge.reviewed.display} (${judge.allowed.display} allowed, ${judge.blocked.display} blocked, ${judge.escalated.display} sent to you, ${judge.noVerdict.display} without a verdict)`,
	);
	out(
		`tokens: ${report.tokens.total.display} (prompt ${report.tokens.prompt.display} incl. cached ${report.tokens.cacheRead.display}, output ${report.tokens.output.display})`,
	);
	// A window nobody priced in USD (a seat-billed route) shows its spend once, not once per group in every cut.
	if (report.cost.every((cost) => cost.total.usd.display === COST_NOT_MEASURED)) out(`spend: ${COST_NOT_MEASURED}`);
	else
		for (const cost of report.cost) {
			out(`spend by ${cost.groupBy}: ${cost.total.usd.display}`);
			for (const group of cost.groups) out(`  ${group.key}: ${group.usd.display}`);
		}
	// Every cost cut folds the same window, so one economy stands for all of them.
	const economy = report.cost[0]?.economy;
	if (economy !== undefined) for (const line of economyLines(economy)) out(line);
	for (const tool of report.decisions.tools)
		out(`tool ${tool.tool}: ${tool.count.display} ${tool.count.display === "1" ? "decision" : "decisions"}`);
	return 0;
}
