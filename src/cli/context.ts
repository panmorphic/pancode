// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic

import { formatContextOperationResult } from "../core/context-operation.js";
import type { WikiSnapshot } from "../domains/context/index.js";
import { refreshOperationFacts } from "../domains/context/operation-result.js";
import type { BootstrapGenerationState } from "../domains/context/state.js";
import type { RunWikiGenerateResult } from "../domains/context/wiki/generate.js";
import type { WikiMeta } from "../domains/context/wiki/meta.js";
import { MAX_PAGE_ATTEMPTS } from "../domains/context/wiki/plan-store.js";
import { createContextCliOperation, createContextCliProgress } from "./context-progress.js";
import { readCommand } from "./lib/flags.js";
import { leafSpec } from "./lib/help.js";
import { leaves as contextLeaves } from "./specs/context.js";

const HELP = `Usage:
  pancode context
  pancode context init [--preview] [--heuristic] [--json] [--adopt] [--global] [--propose|--apply|--rewrite]
                    [--depth quick|standard|deep] [--connection <id> [--model <id>] [--thinking <level>]]
  pancode context init --verify [--apply] [--json]
  pancode context init --accept [<proposal path or id>] [--json]
  pancode ${leafSpec(contextLeaves, "context refresh").usage}
  pancode context wiki [--preview] [--update|--retry-pending] [--replan] [--status] [--side]
                    [--depth auto|simple|medium|detailed] [--pages <path,path>] [--max-pages <N>]
                    [--connection <id>] [--model <id>] [--targets <conn/model[:slots],...>]
                    [--concurrency <N>] [--thinking off|low|medium|high]
  pancode context reset [--all] [--yes|-y]
  pancode ${leafSpec(contextLeaves, "context index").usage}
  pancode ${leafSpec(contextLeaves, "context map").usage}
  pancode ${leafSpec(contextLeaves, "context working-set").usage}

Project context commands:
  pancode context              show project context status (PANCODE.md, preload, codemap)
  pancode context init         explore the repo and bootstrap PANCODE.md and codemap
  pancode context refresh      re-index the codemap and optionally update the Markdown wiki
  pancode context wiki         generate or inspect the agent-authored Markdown wiki
  pancode context reset        clear accumulated project context artifacts
  pancode context index        build the codemap index without model calls
  pancode context map          create a native interactive HTML codebase map
  pancode context working-set  inspect one session's working-set fold and path index, or verify its attempt receipts
`;

function wikiRecoveryLines(meta: WikiMeta | null): string[] {
	const pending = meta?.plan?.pages.filter((page) => page.status !== "written") ?? [];
	if (pending.length === 0) return [];
	const exhausted = pending.filter((page) => page.attempts >= MAX_PAGE_ATTEMPTS).length;
	const failures = pending.filter((page) => page.lastFailure);
	return [
		`pending: ${pending.length} page(s)${exhausted > 0 ? `; ${exhausted} exhausted ordinary writer attempts` : ""}`,
		...failures.slice(0, 8).map((page) => `${page.path}: ${page.lastFailure?.phase}: ${page.lastFailure?.detail}`),
		...(failures.length > 8 ? [`${failures.length - 8} more page failures retained in wiki metadata`] : []),
		"Run `pancode context wiki --retry-pending` to retry pending pages once, including exhausted pages, without replanning.",
	];
}

function printWikiOutcome(prefix: string, result: RunWikiGenerateResult, meta: WikiMeta | null): void {
	const pending = result.pending ?? meta?.plan?.pages.filter((page) => page.status !== "written").length ?? 0;
	const complete = meta?.plan
		? meta.plan.pages.filter((page) => page.status === "written").length
		: (meta?.generation?.pagesWritten ?? Math.max(0, result.pages - pending));
	const published = `${result.pages} published page${result.pages === 1 ? "" : "s"}`;
	const progress = `${complete} complete, ${pending} pending`;
	const outcome = pending > 0 ? "incomplete" : result.status === "noop" ? "unchanged" : "generated";
	process.stdout.write(`${prefix}: ${outcome} (${published}; ${progress})\n`);
	if (pending > 0) {
		const recovery = wikiRecoveryLines(meta);
		process.stdout.write(
			`${recovery.length > 0 ? recovery.join("\n") : "Run `pancode context wiki --update` to continue pending pages."}\n`,
		);
	}
}

function compactMetric(value: number, suffix: string): string {
	if (value < 1000) return `${value}${suffix}`;
	return `${(value / 1000).toFixed(1)}k${suffix}`;
}

function formatGenerationStatus(generation: BootstrapGenerationState | undefined): string | null {
	if (!generation) return null;
	const details: string[] = [`parser ${generation.parserOutcome}`];
	if (generation.structuredOutputMode) details.push(generation.structuredOutputMode);
	const route = [generation.connectionId, generation.wireModelId, generation.runtimeId].filter(
		(value): value is string => typeof value === "string",
	);
	if (route.length > 0) details.push(route.join("/"));
	if (generation.thinkingLevel) details.push(`thinking ${generation.thinkingLevel}`);
	const usage: string[] = [];
	if (generation.tokenCount !== undefined) usage.push(`${generation.tokenCount} tokens`);
	if (generation.toolCalls !== undefined) usage.push(`${generation.toolCalls} tools`);
	if (generation.durationMs !== undefined) usage.push(`${(generation.durationMs / 1000).toFixed(2)}s`);
	if (generation.promptBytes !== undefined && generation.outputBytes !== undefined) {
		usage.push(`${compactMetric(generation.promptBytes, "B")} in/${compactMetric(generation.outputBytes, "B")} out`);
	}
	if (usage.length > 0) details.push(usage.join(", "));
	if (generation.fallbackReason) {
		const reason =
			generation.fallbackReason.length > 160 ? `${generation.fallbackReason.slice(0, 157)}...` : generation.fallbackReason;
		details.push(`fallback: ${reason}`);
	}
	return `generation: ${generation.mode} (${details.join("; ")})`;
}

async function printContextStatus(): Promise<number> {
	const context = await import("../domains/context/index.js");
	const preload = await import("../domains/context/preload.js");
	const cwd = process.cwd();

	const pancode = context.loadProjectPancodeMd(cwd);
	const state = context.readPancodeState(cwd);
	const prompt = context.renderEffectivePromptContext(cwd);
	const compiled = prompt.compiledHandbook;
	const pancodeMdState =
		pancode.files.length === 0 && pancode.errors.length === 0
			? compiled
				? `none; sessions use ${compiled.rules} rule${compiled.rules === 1 ? "" : "s"} compiled from ${compiled.sources.join(", ")} (${compiled.path})`
				: "none"
			: pancode.errors.length > 0
				? "malformed"
				: context.describeHandbookFreshness(cwd);

	const preloadClass = preload.selectProjectPreload(prompt, null).classification;

	const codewiki = context.readCodewiki(cwd);
	const codewikiCount = codewiki ? context.codewikiEntries(codewiki).length : 0;
	const codewikiState = !codewiki
		? "absent"
		: state && !context.isStale(state.fingerprint, context.computeFingerprint(cwd, codewiki))
			? "fresh"
			: "stale (run pancode context refresh)";
	const codewikiLines = [`codemap: ${codewikiState} (${codewikiCount} entr${codewikiCount === 1 ? "y" : "ies"})`];
	if (codewiki) codewikiLines.push(context.renderCodewikiDigest(codewiki));

	const adoptionSources = state?.contextSources ?? [];
	const adoptionChanged =
		state?.contextSources !== undefined ? context.adoptionSourcesChanged(adoptionSources, { cwd }) : false;
	const adoptionState = adoptionChanged ? "changed (run pancode context init --adopt)" : "up to date";
	const generationLine = formatGenerationStatus(state?.lastBootstrap);

	process.stdout.write(
		[
			`PANCODE.md: ${pancodeMdState}`,
			`preload: ${preloadClass.label}`,
			...codewikiLines,
			`adoption: ${adoptionSources.length} source${adoptionSources.length === 1 ? "" : "s"}, ${adoptionState}`,
			...(generationLine ? [generationLine] : []),
			"",
		].join("\n"),
	);
	return 0;
}

async function runRefreshCommand(args: string[]): Promise<number> {
	const command = readCommand(leafSpec(contextLeaves, "context refresh"), args, HELP);
	if (typeof command === "number") return command;
	const updateWiki = command.flags.wiki === true;
	const progress = createContextCliProgress("refresh");
	const operation = createContextCliOperation("context-refresh", progress.update);
	try {
		const cwd = process.cwd();
		const { runContextRefresh, readWikiMeta, formatWikiPreflight } = await import("../domains/context/index.js");
		const wikiEntry = updateWiki ? await import("./wiki-generate.js") : null;
		let runWikiUpdate = false;
		let wikiOnlyPages: string[] | undefined;
		if (wikiEntry) {
			const preflight = await wikiEntry.resolveWikiPreflightCli({
				cwd,
				action: "update",
			});
			process.stdout.write(`${formatWikiPreflight(preflight)}\n`);
			runWikiUpdate = preflight.status === "ready";
			if (preflight.status === "ready") {
				wikiOnlyPages = preflight.pagePaths;
			}
		}
		const result = await runContextRefresh({
			cwd,
			io: {
				stdout: (s) => process.stdout.write(s),
				stderr: (s) => process.stderr.write(s),
			},
			wiki: runWikiUpdate,
			onProgress: (event) => {
				if (event.phase !== "done") operation.progress(event);
			},
			...(runWikiUpdate && wikiEntry
				? {
						...(wikiOnlyPages ? { wikiOnlyPages } : {}),
						wikiGenerate: wikiEntry.modelWikiGenerate(),
						wikiModel: await wikiEntry.resolveDocumenterModelId(),
					}
				: {}),
		});
		const conclusion = operation.finish(
			result.wiki?.status === "failed" ? "failed" : "completed",
			"Context refresh finished",
			{
				facts: refreshOperationFacts(result),
				warnings: [...(result.hint ? [result.hint] : []), ...(result.wiki?.problems ?? [])],
			},
		);
		process.stdout.write(`${formatContextOperationResult(conclusion)}\n`);
		if (result.hint) process.stdout.write(`${result.hint}\n`);
		if (result.wiki) {
			if (result.wiki.status === "failed") {
				process.stderr.write(
					`pancode context refresh: wiki update failed: ${(result.wiki.problems ?? ["unknown failure"]).join("; ")}\n`,
				);
				return 1;
			}
			printWikiOutcome("pancode context refresh: wiki", result.wiki, readWikiMeta(process.cwd()));
		}
		return 0;
	} catch (err) {
		operation.finish(
			err instanceof Error && err.name === "AbortError" ? "cancelled" : "failed",
			err instanceof Error ? err.message : String(err),
		);
		process.stderr.write(`pancode context refresh failed: ${err instanceof Error ? err.message : String(err)}\n`);
		return 1;
	} finally {
		progress.stop();
	}
}

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
	return `${count} ${count === 1 ? singular : plural}`;
}

function formatWikiGitStatusLine(snapshot: WikiSnapshot): string {
	const { git } = snapshot;
	if (git.state === "same") return `git: same (${git.currentHead ?? "none"})`;
	if (git.state === "advanced") {
		return `git: advanced (recorded ${git.recordedHead ?? "none"} -> current ${git.currentHead ?? "none"}; HEAD advance alone is not page drift)`;
	}
	return `git: unavailable${git.reason ? ` (${git.reason})` : ""}`;
}

function formatWikiIntegrityLines(snapshot: WikiSnapshot): string[] {
	const { integrity } = snapshot;
	const lines = [
		`integrity: ${integrity.state}${integrity.issues.length > 0 ? ` (${pluralize(integrity.issues.length, "issue")})` : ""}`,
	];
	for (const issue of integrity.issues.slice(0, 8)) {
		lines.push(`  - ${issue.code}${issue.path ? ` (${issue.path})` : ""}: ${issue.message}`);
	}
	if (integrity.issues.length > 8) {
		lines.push(`  - ${integrity.issues.length - 8} more integrity issue(s)`);
	}
	return lines;
}

function formatWikiCompletenessLine(snapshot: WikiSnapshot): string {
	const { completeness } = snapshot;
	if (completeness.state === "unknown") return "completeness: unknown";
	const parts = [`${completeness.pagesWritten}/${completeness.pagesPlanned} written`];
	if (completeness.pagesPending > 0) parts.push(`${completeness.pagesPending} owed`);
	if (completeness.missingWrittenPaths.length > 0) {
		parts.push(`${completeness.missingWrittenPaths.length} missing on disk`);
	}
	if (completeness.unplannedPaths.length > 0) parts.push(`${completeness.unplannedPaths.length} unplanned`);
	return `completeness: ${completeness.state} (${parts.join(", ")})`;
}

async function runWikiStatusCommand(): Promise<number> {
	const context = await import("../domains/context/index.js");
	const cwd = process.cwd();
	const snapshot = await context.readWikiSnapshot(cwd);
	if (snapshot.publication === "absent") {
		process.stdout.write("wiki: absent (0 pages)\n");
		return 0;
	}

	const pageCountSuffix = snapshot.pagesTruncated ? "+" : "";
	const pageUnit = snapshot.pages.length === 1 && !snapshot.pagesTruncated ? "page" : "pages";
	const contentPages = snapshot.pages.filter((page) => !page.generated);

	if (
		snapshot.publication === "unindexed" ||
		snapshot.publication === "invalid" ||
		snapshot.integrity.state === "invalid"
	) {
		const label = snapshot.publication === "unindexed" ? "unindexed" : "corrupt";
		const lines = [
			`wiki: ${label} (${snapshot.pages.length}${pageCountSuffix} ${pageUnit} on disk)`,
			`updatedAt: ${snapshot.updatedAt ?? "none"}`,
			`gitHead: ${snapshot.git.recordedHead ?? "none"}`,
			formatWikiGitStatusLine(snapshot),
			...formatWikiIntegrityLines(snapshot),
			snapshot.publication === "unindexed"
				? "Run `pancode context wiki` to build an indexed wiki."
				: "Run `pancode context wiki --replan` to rebuild the wiki.",
		];
		process.stdout.write(`${lines.join("\n")}\n`);
		return 0;
	}

	const pageSummary =
		contentPages.length > 0 && contentPages.length !== snapshot.pages.length
			? `${snapshot.pages.length}${pageCountSuffix} ${pageUnit}; ${contentPages.length} content`
			: `${snapshot.pages.length}${pageCountSuffix} ${pageUnit}`;

	const lines = [
		`wiki: present (${pageSummary})`,
		`updatedAt: ${snapshot.updatedAt ?? "none"}`,
		`gitHead: ${snapshot.git.recordedHead ?? "none"}`,
		formatWikiGitStatusLine(snapshot),
		...formatWikiIntegrityLines(snapshot),
	];

	const meta = snapshot.integrity.metaValid ? context.readWikiMeta(cwd) : null;
	if (meta?.generation) {
		const { depth, requestedDepth, sourceFiles, pagesPlanned, pagesWritten } = meta.generation;
		lines.push(
			`depth: ${depth} (requested ${requestedDepth}; ${sourceFiles} source files; ` +
				`${pagesWritten}/${pagesPlanned} planned pages written)`,
		);
	}

	lines.push(formatWikiCompletenessLine(snapshot));
	if (snapshot.completeness.missingWrittenPaths.length > 0) {
		const shown = snapshot.completeness.missingWrittenPaths.slice(0, 8).join(", ");
		const extra =
			snapshot.completeness.missingWrittenPaths.length > 8
				? ` (+${snapshot.completeness.missingWrittenPaths.length - 8} more)`
				: "";
		lines.push(
			`missing: ${pluralize(snapshot.completeness.missingWrittenPaths.length, "written page")} absent from disk (${shown}${extra})`,
		);
	}

	const recovery = wikiRecoveryLines(meta);
	if (recovery.length > 0) {
		lines.push(...recovery);
	} else if (snapshot.completeness.pagesPending > 0) {
		lines.push(
			`pending: ${snapshot.completeness.pagesPending} page(s) owed; run \`pancode context wiki --update\` to finish`,
		);
	}

	const inspectedPages = contentPages.length > 0 ? contentPages : snapshot.pages;
	const verifiedCount = inspectedPages.filter((page) => page.status === "verified").length;
	const changedPages = inspectedPages.filter((page) => page.status === "changed");
	const unknownPages = inspectedPages.filter((page) => page.status === "unknown");
	const pendingCount = inspectedPages.filter((page) => page.status === "pending").length;
	const totalPending = Math.max(pendingCount, snapshot.completeness.pagesPending);
	lines.push(
		`pages: ${verifiedCount} verified, ${changedPages.length} changed, ${unknownPages.length} unknown, ${pendingCount} pending`,
	);

	const stalenessParts: string[] = [];
	if (changedPages.length > 0) {
		const changedDeps = new Set<string>();
		let depsTruncated = false;
		for (const page of changedPages) {
			if (page.changedDependenciesTruncated) depsTruncated = true;
			for (const dep of page.changedDependencies) changedDeps.add(dep.path);
		}
		const depPart =
			changedDeps.size > 0
				? `, ${changedDeps.size}${depsTruncated ? "+" : ""} changed dep${changedDeps.size === 1 ? "" : "s"}`
				: "";
		stalenessParts.push(`stale (${pluralize(changedPages.length, "page")} changed${depPart})`);
	}
	if (totalPending > 0) {
		stalenessParts.push(`stale (${totalPending} page(s) pending refresh)`);
	}

	const hasUnknown =
		unknownPages.length > 0 ||
		snapshot.integrity.state !== "ok" ||
		snapshot.git.state === "unavailable" ||
		snapshot.pagesTruncated;
	if (hasUnknown) {
		const unknownDetails: string[] = [];
		if (unknownPages.length > 0) unknownDetails.push(`${pluralize(unknownPages.length, "page")} unverified`);
		if (snapshot.integrity.state !== "ok") unknownDetails.push(`integrity ${snapshot.integrity.state}`);
		if (snapshot.git.state === "unavailable") unknownDetails.push(snapshot.git.reason ?? "git unavailable");
		if (snapshot.pagesTruncated) unknownDetails.push("inventory capped");
		stalenessParts.push(`unknown (${unknownDetails.join("; ")})`);
	}

	if (stalenessParts.length > 0) {
		lines.push(`staleness: ${stalenessParts.join("; ")}`);
	} else if (snapshot.git.state === "advanced") {
		lines.push("staleness: fresh (no page drift; git HEAD advanced)");
	} else {
		lines.push("staleness: fresh (no page drift)");
	}

	for (const page of changedPages.slice(0, 8)) {
		const depSample = page.changedDependencies
			.slice(0, 4)
			.map((dep) => `${dep.path} [${dep.kind}]`)
			.join(", ");
		const remainingDeps = page.changedDependencies.length - 4;
		const extraDeps =
			remainingDeps > 0
				? ` (+${remainingDeps}${page.changedDependenciesTruncated ? "+" : ""} more)`
				: page.changedDependenciesTruncated
					? " (+more)"
					: "";
		lines.push(
			`  changed: ${page.path} (${page.changedDependencies.length}${page.changedDependenciesTruncated ? "+" : ""} dep(s)${depSample ? `: ${depSample}${extraDeps}` : ""})`,
		);
	}
	if (changedPages.length > 8) {
		lines.push(`  changed: ${changedPages.length - 8} more changed page(s)`);
	}

	if (unknownPages.length > 0) {
		const unknownReasons: string[] = [];
		for (const page of unknownPages) {
			for (const reason of page.reasons) {
				if (!unknownReasons.includes(reason)) unknownReasons.push(reason);
			}
		}
		for (const reason of unknownReasons.slice(0, 6)) {
			lines.push(`  unknown reason: ${reason}`);
		}
		if (unknownReasons.length > 6) {
			lines.push(`  unknown reason: ${unknownReasons.length - 6} more reason(s)`);
		}
	}

	process.stdout.write(`${lines.join("\n")}\n`);
	return 0;
}

async function runWikiCommand(args: string[]): Promise<number> {
	const command = readCommand(leafSpec(contextLeaves, "context wiki"), args, HELP);
	if (typeof command === "number") return command;
	const {
		preview,
		update: forceUpdate,
		"retry-pending": retryPending,
		replan,
		side: useSideRoute,
		depth = "auto",
		connection,
		model,
		thinking: thinkingLevel,
		"max-pages": maxPages,
		targets: rawTargets,
		concurrency,
	} = command.flags;
	const onlyPages = command.flags.pages
		?.split(",")
		.map((path) => path.trim())
		.filter((path) => path.length > 0);
	if (onlyPages?.length === 0) return command.usageError("--pages takes comma-separated plan page paths");
	if (command.flags.status) return runWikiStatusCommand();
	const { modelWikiGenerate, parseWikiTargets, resolveDocumenterModelId, resolveWikiPreflightCli } = await import(
		"./wiki-generate.js"
	);
	let targets: ReturnType<typeof parseWikiTargets> | undefined;
	if (rawTargets !== undefined) {
		try {
			targets = parseWikiTargets(rawTargets);
		} catch (err) {
			return command.usageError(err instanceof Error ? err.message : String(err));
		}
	}
	const { connectionFlagProblem } = await import("./lib/connection-flag.js");
	const problem = await connectionFlagProblem(connection);
	if (problem !== null) return command.usageError(problem);
	const cwd = process.cwd();
	const route = {
		...(connection !== undefined ? { connection } : {}),
		...(model !== undefined ? { model } : {}),
		...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
		...(useSideRoute ? { useSideRoute: true } : {}),
		...(targets !== undefined ? { targets } : {}),
		...(concurrency !== undefined ? { concurrency } : {}),
	};
	const context = await import("../domains/context/index.js");
	const existingMeta = context.readWikiMeta(cwd);
	const preflightAction = retryPending ? "continue" : forceUpdate || existingMeta ? "update" : "generate";
	let preflight: Awaited<ReturnType<typeof resolveWikiPreflightCli>>;
	try {
		preflight = await resolveWikiPreflightCli({
			cwd,
			action: preflightAction,
			depth,
			...(replan ? { replan: true } : {}),
			...(retryPending ? { retryPending: true } : {}),
			...(onlyPages ? { onlyPages } : {}),
			...(maxPages !== undefined ? { maxPages } : {}),
			route,
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (targets !== undefined) return command.usageError(message);
		process.stderr.write(`pancode context wiki failed: ${message}\n`);
		return 1;
	}
	process.stdout.write(`${context.formatWikiPreflight(preflight)}\n`);
	if (preview) return 0;
	if (preflight.status !== "ready") {
		return preflight.status === "no-wiki" ? 1 : 0;
	}

	const effectiveOnlyPages =
		preflightAction === "update" && !replan && !retryPending
			? preflight.pagePaths.slice(0, maxPages ?? preflight.pagePaths.length)
			: retryPending && !replan && preflight.pagePaths.length > 0
				? preflight.pagePaths.slice(0, preflight.pagesToWrite)
				: onlyPages;

	const progress = createContextCliProgress("wiki", { liveness: false });
	try {
		const result = await context.runWikiGenerate({
			cwd,
			...(forceUpdate ? { mode: "update" as const } : {}),
			...(retryPending ? { retryPending: true } : {}),
			...(replan ? { replan: true } : {}),
			...(effectiveOnlyPages ? { onlyPages: effectiveOnlyPages } : {}),
			...(maxPages !== undefined ? { maxPages } : {}),
			depth,
			model: await resolveDocumenterModelId(route),
			generate: modelWikiGenerate({ route }),
			onProgress: progress.update,
		});
		if (result.status === "failed") {
			process.stderr.write(`pancode context wiki failed: ${(result.problems ?? ["unknown failure"]).join("; ")}\n`);
			return 1;
		}
		const meta = context.readWikiMeta(cwd);
		printWikiOutcome("pancode context wiki", result, meta);
		const pending = result.pending ?? meta?.plan?.pages.filter((page) => page.status !== "written").length ?? 0;
		return pending > 0 ? 1 : 0;
	} catch (err) {
		process.stderr.write(`pancode context wiki failed: ${err instanceof Error ? err.message : String(err)}\n`);
		return 1;
	} finally {
		progress.stop();
	}
}

export async function runContextCommand(args: string[]): Promise<number> {
	const [verb, ...rest] = args;
	if (verb === undefined) {
		return printContextStatus();
	}
	if (verb === "--help" || verb === "-h") {
		process.stdout.write(HELP);
		return 0;
	}

	switch (verb) {
		case "init":
			return (await import("./init.js")).runInitCommand(rest);
		case "refresh":
			return runRefreshCommand(rest);
		case "wiki":
			return runWikiCommand(rest);
		case "reset":
			return (await import("./context-clear.js")).runContextClearCommand(rest);
		case "index":
			return (await import("./context-index.js")).runContextIndexCommand(rest);
		case "map":
			return (await import("./context-map.js")).runContextMapCommand(rest);
		case "working-set":
			return (await import("./context-working-set.js")).runContextWorkingSetCommand(rest);
		default:
			process.stderr.write(`pancode context: unknown subcommand: ${verb}\n`);
			process.stderr.write(HELP);
			return 2;
	}
}
