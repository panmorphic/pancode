// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { copyFileSync, existsSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { makeDirectorySync } from "../../../core/make-directory.js";
import { ensureProjectIgnore } from "../../../core/project-ignore.js";
import { StateFileLockTimeoutError, withStateFileLock } from "../../../core/state-file-lock.js";
import type { ContextActivityPayload } from "../../../core/telemetry/live-events.js";
import type { DecisionLedgerEntry } from "../../session/entries.js";
import { detectProjectType } from "../../session/workspace/project-type.js";
import { indexedSourceFileCount } from "../bootstrap-project.js";
import type { BootstrapProgressSink } from "../bootstrap-types.js";
import { coordinateCodewikiWrite } from "../codewiki/coordinator.js";
import type { Codewiki } from "../codewiki/schema.js";
import type { Fingerprint } from "../fingerprint.js";
import { indexProgressSink } from "../progress.js";
import { readPancodeState, updatePancodeState } from "../state.js";
import { assembleWikiTree, pageSourceIndex } from "./assemble.js";
import { inspectWikiPageEvidence } from "./evidence.js";
import {
	isGeneratedWikiFile,
	listWikiPagesInDir,
	WIKI_INDEX,
	WIKI_PLAN_FILE,
	WIKI_QUICKSTART,
	wikiDir,
	wikiMarkdownFilesInDir,
} from "./layout.js";
import {
	computeWikiContentHash,
	computeWikiContentHashOfDir,
	currentWikiGitHead,
	readWikiMeta,
	readWikiMetaInDir,
	type WikiMeta,
	type WikiWriterPool,
	wikiMetaPath,
	writeWikiMeta,
	writeWikiMetaInDir,
} from "./meta.js";
import { createWikiMilestoneTracker, type WikiMilestoneTracker } from "./milestones.js";
import type { ResolvedWikiDepth } from "./plan.js";
import {
	planWikiGeneration,
	type WikiDepth,
	type WikiGenerationPlan,
	type WikiPlan,
	type WikiPlanPage,
} from "./plan.js";
import {
	MAX_PAGE_ATTEMPTS,
	pendingPages,
	readWikiPlanFile,
	rejectedAnchors,
	sanitizeWikiPlan,
	unclaimedCandidates,
	validateWikiPlanAnchors,
	writeWikiPlanFile,
} from "./plan-store.js";
import type { WikiGenerateMode } from "./prompts.js";
import { captureWikiSourceContent, type WikiSourceContent, wikiSourcesMatch } from "./source-content.js";
import { changedPathsSince } from "./staleness.js";

export type { WikiGenerateMode };

export interface WikiGenerateInput {
	/** The current session board, already scoped to its active branch. */
	decisions?: ReadonlyArray<DecisionLedgerEntry>;
	cwd: string;
	mode: WikiGenerateMode;
	/**
	 * Absolute staging directory the writers must target. The harness assembles
	 * and promotes what it finds here; no writer ever touches .pancode/wiki.
	 */
	outputDir: string;
	codewiki: Codewiki;
	/** Resolved depth and the candidate skeleton derived from the index. */
	generation: WikiGenerationPlan;
	/**
	 * The plan this run starts from, already scoped: pages marked `written` are
	 * current and must be left alone. The callback records progress by writing
	 * the updated plan back to `_plan.json` in `outputDir` after each page, which
	 * is what makes an interrupted run resumable.
	 */
	plan: WikiPlan;
	/**
	 * True when the saved plan still covers this run. Keep its stable page paths
	 * for retries and source edits; replan only for new areas, a changed depth,
	 * or an explicit operator request.
	 */
	resumed: boolean;
	/** Operator-requested retry of pending work, including exhausted writers, once this run. */
	retryPending?: boolean;
	/** Explicitly reconsider page structure even when all source evidence is current. */
	replan?: boolean;
	/** Write only these plan pages this run. Every other owed page stays pending. */
	onlyPages?: ReadonlyArray<string>;
	/** Indexed areas no existing page covers, offered to a planning pass. */
	unclaimedAreas: ReadonlyArray<WikiPlanPage>;
	/**
	 * Validate the settled plan after planning/resume and anchor filtering,
	 * before final checkpointing, `--pages` validation, or page dispatch.
	 */
	preparePlan?: (plan: WikiPlan, pool?: WikiWriterPool) => WikiPlan;
	gitHead?: string | null;
	progress?: BootstrapProgressSink;
	signal?: AbortSignal;
	maxPages?: number;
}

export type WikiGenerate = (input: WikiGenerateInput) => void | Promise<void>;

export interface RunWikiGenerateInput {
	/** The current session board, already scoped to its active branch. */
	decisions?: ReadonlyArray<DecisionLedgerEntry>;
	cwd?: string;
	mode?: WikiGenerateMode;
	/** Repository-detail policy. Auto scales decomposition from indexed files and lines. */
	depth?: WikiDepth;
	/** Resume the existing plan, allowing exhausted pending writers one more attempt. */
	retryPending?: boolean;
	replan?: boolean;
	/** Write only these plan pages this run. Every other owed page stays pending. */
	onlyPages?: ReadonlyArray<string>;
	/** Cap the number of pages written in this invocation. */
	maxPages?: number;
	signal?: AbortSignal;
	model: string;
	generate?: WikiGenerate;
	onProgress?: BootstrapProgressSink;
}

export interface RunWikiGenerateResult {
	status: "generated" | "noop" | "failed";
	pages: number;
	/** Pages the plan still owes. Above zero means a later run has work to finish. */
	pending?: number;
	/** Pages whose status transitioned to "written" during this run. */
	writtenThisRun?: number;
	/** Set when the run ended because its AbortSignal was aborted. */
	stopped?: boolean;
	problems?: string[];
}

type ProgressEvent = Omit<ContextActivityPayload, "kind" | "at" | "operation">;

function progress(input: RunWikiGenerateInput, event: ProgressEvent): void {
	input.onProgress?.(event);
}

async function loadOrBuildCodewiki(
	cwd: string,
	onProgress?: BootstrapProgressSink,
): Promise<{
	codewiki: Codewiki;
	fingerprint: Fingerprint;
}> {
	const generatedAt = new Date().toISOString();
	const projectType = detectProjectType(cwd);
	const coordinated = await coordinateCodewikiWrite(
		cwd,
		(current, workspace) => ({
			kind: "ensure",
			cwd: workspace,
			language: projectType,
			current,
			previous: readPancodeState(workspace)?.fingerprint ?? null,
		}),
		{
			onProgress: indexProgressSink(onProgress),
			afterCommit: ({ codewiki, fingerprint, changed }, workspace) => {
				const prev = readPancodeState(workspace);
				if (!changed && prev?.orientation) return;
				updatePancodeState(
					workspace,
					(latest) => ({
						projectType: latest?.projectType ?? projectType,
						fingerprint,
						codewikiVersion: codewiki.version,
						lastSessionAt: latest?.lastSessionAt ?? generatedAt,
						lastIndexedAt: generatedAt,
					}),
					codewiki,
				);
			},
		},
	);
	if (!coordinated) throw new Error("codewiki wiki transaction did not commit");
	return { codewiki: coordinated.codewiki, fingerprint: coordinated.worker.fingerprint };
}

function failed(problems: string[], pages: number): RunWikiGenerateResult {
	return { status: "failed", pages, problems };
}

const STAGING_PREFIX = "wiki-staging-";
const WIKI_PREV_DIR = "wiki-prev";

function pancodeDir(cwd: string): string {
	return join(cwd, ".pancode");
}

function removeDir(dir: string): void {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		// best-effort cleanup
	}
}

/**
 * Copy the current wiki into staging so an update revises real pages and an
 * unchanged run stays byte-identical. meta.json is harness-owned and is never
 * copied; generated navigation is rebuilt by the assembly pass, so it is not
 * copied either.
 */
function seedStaging(cwd: string, stagingDir: string): void {
	const source = wikiDir(cwd);
	for (const relPath of wikiMarkdownFilesInDir(source)) {
		const target = join(stagingDir, relPath);
		makeDirectorySync(dirname(target));
		try {
			copyFileSync(join(source, relPath), target);
		} catch {
			// A page that cannot be copied is simply regenerated.
		}
	}
}

function listWikiStagingDirs(cwd: string): string[] {
	const dir = pancodeDir(cwd);
	let entries: import("node:fs").Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	return entries
		.filter((entry) => entry.isDirectory() && entry.name.startsWith(STAGING_PREFIX))
		.map((entry) => join(dir, entry.name))
		.sort((a, b) => {
			let at = 0;
			let bt = 0;
			try {
				at = statSync(a).mtimeMs;
			} catch {
				// vanished between readdir and stat
			}
			try {
				bt = statSync(b).mtimeMs;
			} catch {
				// vanished between readdir and stat
			}
			return bt - at;
		});
}

/**
 * Read-only lookup of the newest existing `.pancode/wiki-staging-*` directory
 * containing `_plan.json`. Performs zero disk writes.
 */
export function findResumableWikiStagingDir(cwd: string): string | null {
	const candidates = listWikiStagingDirs(cwd);
	return candidates.find((candidate) => existsSync(join(candidate, WIKI_PLAN_FILE))) ?? null;
}

/**
 * Take over the staging tree a previous run left behind, or make a fresh one.
 *
 * Staging survives a run that ended early. That is the whole resume mechanism:
 * the pages that run finished are still there, and its plan file still records
 * which pages it never reached. Discarding the tree on the way out is what
 * turned a timeout into total loss.
 */
function adoptOrCreateStaging(cwd: string): { dir: string; adopted: boolean } {
	const dir = pancodeDir(cwd);
	makeDirectorySync(dir);
	const candidates = listWikiStagingDirs(cwd);
	const resumable = findResumableWikiStagingDir(cwd) ?? undefined;
	for (const candidate of candidates) {
		if (candidate !== resumable) removeDir(candidate);
	}
	if (resumable !== undefined) return { dir: resumable, adopted: true };
	const fresh = mkdtempSync(join(dir, STAGING_PREFIX));
	seedStaging(cwd, fresh);
	return { dir: fresh, adopted: false };
}

type PromoteResult = { ok: true } | { ok: false; problems: string[] };

/** Resolve a previous process crash before reading metadata or cleaning staging. */
function recoverPublication(cwd: string): void {
	const wiki = wikiDir(cwd);
	const prev = join(pancodeDir(cwd), WIKI_PREV_DIR);
	if (!existsSync(prev)) return;
	const valid = (dir: string): boolean => {
		const meta = readWikiMetaInDir(dir);
		return meta !== null && meta.contentHash === computeWikiContentHashOfDir(dir);
	};
	if (valid(wiki)) {
		removeDir(prev);
		return;
	}
	if (!valid(prev)) throw new Error(`wiki recovery requires a valid publication; preserved ${wiki} and ${prev}`);
	if (existsSync(wiki)) {
		const interrupted = mkdtempSync(join(pancodeDir(cwd), "wiki-interrupted-"));
		renameSync(wiki, join(interrupted, "wiki"));
	}
	renameSync(prev, wiki);
}

/** Promote a prepared content/metadata pair; restore the old pair on rename failure. */
function promoteStaging(cwd: string, stagingDir: string): PromoteResult {
	const wiki = wikiDir(cwd);
	const prev = join(pancodeDir(cwd), WIKI_PREV_DIR);
	removeDir(prev);
	const hadWiki = existsSync(wiki);
	if (hadWiki) renameSync(wiki, prev);
	try {
		renameSync(stagingDir, wiki);
	} catch (err) {
		const problems = [`wiki promotion failed: ${err instanceof Error ? err.message : String(err)}`];
		removeDir(stagingDir);
		if (hadWiki) {
			removeDir(wiki);
			try {
				renameSync(prev, wiki);
			} catch {
				problems.push(`previous wiki could not be restored and remains at ${prev}`);
				return { ok: false, problems };
			}
		}
		return { ok: false, problems };
	}
	if (hadWiki) removeDir(prev);
	return { ok: true };
}

/**
 * Decide what this run owes, in precedence order: a staging tree left by an
 * interrupted run, then the plan the last promoted wiki recorded, then the
 * candidate skeleton the index just produced.
 *
 * A resumed plan retains its structure because finished pages link to its
 * paths. Completed dispatches are reusable only when the checkpoint source
 * content matches; missing or changed evidence requeues the pages. Areas the index has since found that no
 * page covers are carried separately and offered to a planning pass, which is
 * the only thing allowed to change a plan's shape.
 */
function resolvePlan(input: {
	cwd: string;
	stagingDir: string;
	adopted: boolean;
	mode: WikiGenerateMode;
	candidate: WikiPlan;
	codewiki: Codewiki;
	depth: ResolvedWikiDepth;
	previousPlan: WikiPlan | undefined;
	sourceContent: WikiSourceContent;
	gitHead: string | null;
	allowDraftReuse: boolean;
}): { plan: WikiPlan; resumed: boolean; unclaimedAreas: WikiPlanPage[] } {
	const staged = input.adopted ? readWikiPlanFile(input.stagingDir) : null;
	const previous = staged ?? (input.mode === "update" ? input.previousPlan : undefined);
	if (previous) {
		const pageSources = pageSourceIndex(input.stagingDir, input.cwd);
		// A partial first publication has no whole-wiki Git certification yet.
		// Its completed pages still have the harness-captured plan baseline.
		const partialHead =
			input.gitHead === null && previous.pages.some((page) => page.status !== "written")
				? previous.sourceGitHead
				: undefined;
		const gitAvailable = changedPathsSince(input.cwd, staged?.sourceGitHead ?? partialHead ?? input.gitHead) !== null;
		const existing = new Set(wikiMarkdownFilesInDir(input.stagingDir));
		const plan = {
			...previous,
			pages: previous.pages.map((page) => {
				if (page.status !== "written") {
					if (page.lastFailure?.phase !== "validation") return page;
					if (
						!input.allowDraftReuse ||
						!page.lastFailure.runId ||
						page.attempts === 0 ||
						!existing.has(page.path) ||
						!wikiSourcesMatch(previous.sourceContent, input.sourceContent) ||
						!wikiSourcesMatch(previous.sourceContent, input.sourceContent, [
							...page.sources,
							...(page.dependencies ?? []),
							...(pageSources.get(page.path) ?? []),
						])
					) {
						// Keep the diagnostic for the full writer; dropping runId makes the page repair-ineligible.
						const { runId: _runId, ...failure } = page.lastFailure;
						return { ...page, lastFailure: failure };
					}
					const evidence = inspectWikiPageEvidence({
						pagePath: page.path,
						outputDir: input.stagingDir,
						sourceRoot: input.cwd,
						plan: previous,
					});
					if (
						evidence.validationKind === "coverage" ||
						!wikiSourcesMatch(previous.sourceContent, input.sourceContent, [
							...page.sources,
							...(evidence.dependencies ?? evidence.resolvedDependencies ?? []),
						])
					) {
						// Keep the diagnostic for the full writer; dropping runId makes the page repair-ineligible.
						const { runId: _runId, ...failure } = page.lastFailure;
						return { ...page, lastFailure: failure };
					}
					if (!evidence.ok) return page;
					const revalidated = { ...page, status: "written" as const, dependencies: evidence.dependencies ?? [] };
					delete revalidated.lastFailure;
					delete revalidated.refreshPending;
					return revalidated;
				}
				const evidence = inspectWikiPageEvidence({
					pagePath: page.path,
					outputDir: input.stagingDir,
					sourceRoot: input.cwd,
					plan: previous,
				});
				const sources = [
					...page.sources,
					...(page.dependencies ?? []),
					...(pageSources.get(page.path) ?? []),
					...(evidence.dependencies ?? evidence.resolvedDependencies ?? []),
				];
				const sourcesMatch = wikiSourcesMatch(previous.sourceContent, input.sourceContent, sources);
				if (gitAvailable && existing.has(page.path) && evidence.ok && sourcesMatch) {
					const { refreshPending: _cleared, ...rest } = page;
					return { ...rest, dependencies: evidence.dependencies ?? [] };
				}
				return {
					...page,
					status: "pending" as const,
					attempts: 0,
					...(!sourcesMatch ? { refreshPending: true } : {}),
					...(!evidence.ok
						? {
								lastFailure: {
									phase: "validation" as const,
									detail: `saved page evidence check failed: ${evidence.reasons.join("; ")}`.slice(0, 500),
								},
							}
						: {}),
				};
			}),
		};
		return {
			plan,
			resumed: staged !== null,
			unclaimedAreas: staged ? [] : unclaimedCandidates(previous, input.codewiki, input.depth),
		};
	}
	return { plan: input.candidate, resumed: false, unclaimedAreas: [] };
}

/**
 * Reconcile the plan against the tree that actually exists. A page whose file
 * the assembly pass dropped, or that was never written, is owed again; a page
 * on disk retains its recorded dispatch outcome. A page
 * created by a writer without a plan entry remains available and is adopted
 * pending: its own completed dispatch has not yet been recorded.
 */
function reconcilePlan(plan: WikiPlan, stagingDir: string): WikiPlan {
	const contentFiles = wikiMarkdownFilesInDir(stagingDir).filter((relPath) => !isGeneratedWikiFile(relPath));
	const onDisk = new Set(contentFiles);
	const planned = new Set(plan.pages.map((page) => page.path));
	const adopted = contentFiles
		.filter((relPath) => !planned.has(relPath))
		.map((relPath) => ({
			path: relPath,
			title: relPath.replace(/\.md$/, ""),
			intent: "",
			sources: [],
			status: "pending" as const,
			attempts: 0,
		}));
	return {
		...plan,
		pages: [
			...plan.pages.map((page) => {
				if (!onDisk.has(page.path)) return { ...page, status: "pending" as const };
				if (page.status === "written" && page.refreshPending !== undefined) {
					const { refreshPending: _cleared, ...rest } = page;
					return rest;
				}
				return page;
			}),
			...adopted,
		],
	};
}

export async function runWikiGenerate(
	input: RunWikiGenerateInput = { model: "configured-pancode-connection" },
): Promise<RunWikiGenerateResult> {
	const cwd = input.cwd ?? process.cwd();
	if (input.replan && input.retryPending) throw new Error("wiki --replan cannot be combined with --retry-pending");

	if (input.signal?.aborted) {
		progress(input, { phase: "done", status: "failed", message: "wiki generation stopped" });
		return {
			status: "failed",
			stopped: true,
			pages: listWikiPagesInDir(wikiDir(cwd)).length,
			problems: ["wiki generation stopped"],
		};
	}

	ensureProjectIgnore(cwd);
	let held = false;
	try {
		// One generation at a time per project, under .pancode/wiki.lock: a second one says who runs instead of waiting.
		return await withStateFileLock(
			wikiDir(cwd),
			() => {
				held = true;
				return generateLocked(input, cwd);
			},
			{ timeoutMs: 0, note: "generating the wiki" },
		);
	} catch (error) {
		if (held || !(error instanceof StateFileLockTimeoutError)) throw error;
		const problem = `wiki generation is already running: ${error.message}`;
		progress(input, { phase: "generate", status: "failed", message: problem });
		progress(input, { phase: "done", status: "failed", message: "wiki generation failed", detail: problem });
		return failed([problem], listWikiPagesInDir(wikiDir(cwd)).length);
	}
}

class WikiMilestoneGateError extends Error {
	constructor(
		readonly milestone: "planned",
		message: string,
	) {
		super(message);
	}
}

function areaCoverageCounts(candidate: WikiPlan, baseline: WikiPlan): { covered: number; required: number } {
	const requiredOwners = baseline.pages.filter((page) => page.path !== "architecture.md");
	if (requiredOwners.length === 0) {
		const surviving = new Set(candidate.pages.map((page) => page.path));
		const covered = baseline.pages.filter((page) => surviving.has(page.path)).length;
		return { covered, required: baseline.pages.length };
	}
	const trim = (source: string): string => source.replace(/\/+$/, "");
	const claims = candidate.pages
		.filter((page) => page.path !== "architecture.md")
		.flatMap((page) => page.sources.map(trim));
	const surviving = new Set(candidate.pages.map((page) => page.path));
	let covered = 0;
	for (const page of requiredOwners) {
		if (page.sources.length === 0) {
			if (surviving.has(page.path)) covered += 1;
			continue;
		}
		const matched = page.sources.some((source) => {
			const path = trim(source);
			return claims.some((claim) => claim === path || path.startsWith(`${claim}/`));
		});
		if (matched) covered += 1;
	}
	return { covered, required: requiredOwners.length };
}

function hasRequiredRealAnchors(plan: WikiPlan, legacyAnchorless: ReadonlySet<string>): boolean {
	return plan.pages.every(
		(page) => page.path === "architecture.md" || page.sources.length > 0 || legacyAnchorless.has(page.path),
	);
}

/** Pages `--pages` or `--max-pages` kept out of the run, which are not its failure when they stay pending. */
function pagesLeftOut(
	plan: WikiPlan,
	input: Pick<RunWikiGenerateInput, "onlyPages" | "maxPages" | "retryPending">,
): Set<string> {
	const owed = pendingPages(plan, input.retryPending).map((page) => page.path);
	const chosen = owed.filter((path) => !input.onlyPages || input.onlyPages.includes(path)).slice(0, input.maxPages);
	return new Set(owed.filter((path) => !chosen.includes(path)));
}

function planShapeSignature(plan: WikiPlan): string {
	return JSON.stringify(
		plan.pages.map((page) => ({
			path: page.path,
			sources: [...page.sources].sort(),
		})),
	);
}

function retiredPagesFrom(trustedSeed: WikiPlan, surviving: ReadonlySet<string>, extra?: readonly string[]): string[] {
	return [
		...new Set([
			...(trustedSeed.retiredPages ?? []),
			...(extra ?? []),
			...trustedSeed.pages.filter((page) => !surviving.has(page.path)).map((page) => page.path),
		]),
	].filter((path) => !surviving.has(path));
}

function mergeTrustedPlan(
	anchored: WikiPlan,
	trustedSeed: WikiPlan,
	coverageBaseline: WikiPlan,
	trustProposedProgress: boolean,
): WikiPlan | null {
	const checked = sanitizeWikiPlan(anchored, coverageBaseline, { trustStatus: false });
	if (checked === null) return null;
	if (trustProposedProgress) {
		const retained = sanitizeWikiPlan(anchored, undefined, { trustStatus: true });
		if (retained === null) return null;
		const surviving = new Set(retained.pages.map((page) => page.path));
		const retiredPages = retiredPagesFrom(trustedSeed, surviving, retained.retiredPages);
		return {
			...retained,
			...(trustedSeed.depth !== undefined ? { depth: trustedSeed.depth } : {}),
			...(trustedSeed.requestedDepth !== undefined ? { requestedDepth: trustedSeed.requestedDepth } : {}),
			...(trustedSeed.sourceContent !== undefined ? { sourceContent: trustedSeed.sourceContent } : {}),
			...(trustedSeed.sourceTreeHash !== undefined ? { sourceTreeHash: trustedSeed.sourceTreeHash } : {}),
			...(trustedSeed.sourceGitHead !== undefined ? { sourceGitHead: trustedSeed.sourceGitHead } : {}),
			...(retiredPages.length > 0 ? { retiredPages } : {}),
		};
	}
	const priorByPath = new Map(trustedSeed.pages.map((page) => [page.path, page] as const));
	const pages: WikiPlanPage[] = checked.pages.map((page) => {
		const prior = priorByPath.get(page.path);
		if (!prior) return page;
		const sameSpec =
			prior.title === page.title &&
			prior.intent === page.intent &&
			JSON.stringify([...prior.sources].sort()) === JSON.stringify([...page.sources].sort());
		const status = sameSpec ? prior.status : "pending";
		const dependencies = prior.dependencies ?? [];
		return {
			path: page.path,
			title: page.title,
			intent: page.intent,
			sources: page.sources,
			...(dependencies.length > 0 ? { dependencies } : {}),
			status,
			attempts: sameSpec ? prior.attempts : 0,
			...(sameSpec && prior.status !== "written" && prior.lastFailure ? { lastFailure: prior.lastFailure } : {}),
			...(status === "written" && prior.completedAfterCap === true ? { completedAfterCap: true as const } : {}),
			...(status !== "written" && prior.refreshPending === true ? { refreshPending: true } : {}),
			...(sameSpec && prior.limitation ? { limitation: prior.limitation } : {}),
		};
	});
	const surviving = new Set(pages.map((page) => page.path));
	const retiredPages = retiredPagesFrom(trustedSeed, surviving);
	return {
		version: 1,
		...(trustedSeed.depth !== undefined ? { depth: trustedSeed.depth } : {}),
		...(trustedSeed.requestedDepth !== undefined ? { requestedDepth: trustedSeed.requestedDepth } : {}),
		...(trustedSeed.sourceContent !== undefined ? { sourceContent: trustedSeed.sourceContent } : {}),
		...(trustedSeed.sourceTreeHash !== undefined ? { sourceTreeHash: trustedSeed.sourceTreeHash } : {}),
		...(trustedSeed.sourceGitHead !== undefined ? { sourceGitHead: trustedSeed.sourceGitHead } : {}),
		...(retiredPages.length > 0 ? { retiredPages } : {}),
		overview: checked.overview,
		pages,
	};
}

type PlannedGateResult =
	| { ok: true; plan: WikiPlan; fellBack: boolean; covered: number; required: number }
	| { ok: false; covered: number; required: number; diagnostic: string };

function evaluatePlannedGate(input: {
	proposed: WikiPlan;
	trustedSeed: WikiPlan;
	coverageBaseline: WikiPlan;
	legacyAnchorless: ReadonlySet<string>;
	cwd: string;
	replan: boolean;
	trustProposedProgress: boolean;
}): PlannedGateResult {
	const anchoredProposed = validateWikiPlanAnchors(input.proposed, input.cwd, () => undefined);
	if (anchoredProposed.pages.length > 0) {
		const merged = mergeTrustedPlan(
			anchoredProposed,
			input.trustedSeed,
			input.coverageBaseline,
			input.trustProposedProgress,
		);
		if (merged !== null && hasRequiredRealAnchors(merged, input.legacyAnchorless)) {
			const counts = areaCoverageCounts(merged, input.coverageBaseline);
			return { ok: true, plan: merged, fellBack: false, ...counts };
		}
	}
	const anchoredSeed = validateWikiPlanAnchors(input.trustedSeed, input.cwd, () => undefined);
	if (anchoredSeed.pages.length > 0) {
		// --replan is the remedy the diagnostic below names, so a replan that yields no plan keeps the seed it started from.
		const seedBaseline = input.replan ? anchoredSeed : input.coverageBaseline;
		const fallback = mergeTrustedPlan(anchoredSeed, anchoredSeed, seedBaseline, false);
		if (fallback !== null && hasRequiredRealAnchors(fallback, input.legacyAnchorless)) {
			const counts = areaCoverageCounts(fallback, seedBaseline);
			return { ok: true, plan: fallback, fellBack: true, ...counts };
		}
	}
	const counts = areaCoverageCounts(anchoredProposed, input.coverageBaseline);
	return {
		ok: false,
		...counts,
		diagnostic:
			`wiki plan failed coverage gate (${counts.covered}/${counts.required} required areas covered); ` +
			"rerun with `pancode context wiki --replan` to rebuild the plan",
	};
}

function revalidateWrittenPages(input: {
	checkpoint: WikiPlan;
	stagingDir: string;
	cwd: string;
	sourceContent: WikiSourceContent;
	currentContent: WikiSourceContent;
	sourceTreeHash: string;
	sourceGitHead: string | undefined;
}): { workedPlan: WikiPlan; writtenCount: number; totalCount: number } {
	const citedSources = pageSourceIndex(input.stagingDir, input.cwd);
	const workedPlan: WikiPlan = {
		...input.checkpoint,
		sourceTreeHash: input.sourceTreeHash,
		sourceContent: input.sourceContent,
		pages: input.checkpoint.pages.map((page) => {
			if (page.status !== "written") {
				const dependencies = [...new Set([...(page.dependencies ?? []), ...(citedSources.get(page.path) ?? [])])];
				return { ...page, dependencies };
			}
			const evidence = inspectWikiPageEvidence({
				pagePath: page.path,
				outputDir: input.stagingDir,
				sourceRoot: input.cwd,
				plan: input.checkpoint,
			});
			const dependencies = [
				...new Set([
					...(page.dependencies ?? []),
					...(citedSources.get(page.path) ?? []),
					...(evidence.dependencies ?? evidence.resolvedDependencies ?? []),
				]),
			];
			const stable = wikiSourcesMatch(input.sourceContent, input.currentContent, [...page.sources, ...dependencies]);
			if (!stable) {
				const { completedAfterCap: _cap, ...rest } = page;
				return {
					...rest,
					dependencies,
					status: "pending" as const,
					attempts: 0,
					refreshPending: true,
					...(!evidence.ok
						? {
								lastFailure: {
									phase: "validation" as const,
									detail: `evidence check failed: ${evidence.reasons.join("; ")}`.slice(0, 500),
								},
							}
						: {}),
				};
			}
			if (!evidence.ok) {
				const { completedAfterCap: _cap, ...rest } = page;
				return {
					...rest,
					dependencies,
					status: "pending" as const,
					lastFailure: {
						phase: "validation" as const,
						detail: `evidence check failed: ${evidence.reasons.join("; ")}`.slice(0, 500),
					},
				};
			}
			const { refreshPending: _cleared, ...rest } = page;
			return { ...rest, dependencies };
		}),
	};
	if (input.sourceGitHead) workedPlan.sourceGitHead = input.sourceGitHead;
	else delete workedPlan.sourceGitHead;
	const writtenCount = workedPlan.pages.filter((page) => page.status === "written").length;
	return { workedPlan, writtenCount, totalCount: workedPlan.pages.length };
}

function isNonemptyFile(filePath: string): boolean {
	try {
		const stat = statSync(filePath);
		return stat.isFile() && stat.size > 0;
	} catch {
		return false;
	}
}

function verifyAssembledStaging(
	stagingDir: string,
	report: ReturnType<typeof assembleWikiTree>,
	finalPlan: WikiPlan,
): {
	ok: boolean;
	validArtifacts: number;
	requiredArtifacts: number;
	stagedPages: ReturnType<typeof listWikiPagesInDir>;
	problems: string[];
} {
	const problems: string[] = [];
	const allMarkdown = new Set(wikiMarkdownFilesInDir(stagingDir));
	const contentFiles = [...allMarkdown].filter((relPath) => !isGeneratedWikiFile(relPath));
	const stagedPages = listWikiPagesInDir(stagingDir);
	const stagedPagePaths = new Set(stagedPages.map((page) => page.path));

	const requiredNavigation = new Set<string>([WIKI_QUICKSTART, WIKI_INDEX]);
	for (const relPath of contentFiles) {
		let section = posix.dirname(relPath);
		while (section !== "." && section.length > 0) {
			requiredNavigation.add(`${section}/${WIKI_INDEX}`);
			section = posix.dirname(section);
		}
	}

	let validArtifacts = 0;
	for (const navPath of requiredNavigation) {
		if (allMarkdown.has(navPath) && isNonemptyFile(join(stagingDir, navPath))) {
			validArtifacts += 1;
		} else {
			problems.push(`assembled wiki is missing required navigation artifact ${navPath}`);
		}
	}

	const issuesByPage = new Map<string, number>();
	for (const issue of report.issues) {
		issuesByPage.set(issue.page, (issuesByPage.get(issue.page) ?? 0) + 1);
	}

	const planByPath = new Map<string, WikiPlanPage>();
	let duplicatePaths = false;
	let generatedInPlan = false;
	for (const page of finalPlan.pages) {
		if (planByPath.has(page.path)) duplicatePaths = true;
		if (isGeneratedWikiFile(page.path)) generatedInPlan = true;
		planByPath.set(page.path, page);
	}
	if (duplicatePaths) problems.push("assembled plan contains duplicate page entries");
	if (generatedInPlan) problems.push("assembled plan includes a generated navigation file");

	const writtenPages = finalPlan.pages.filter((page) => page.status === "written");
	for (const page of writtenPages) {
		const present = allMarkdown.has(page.path) && !isGeneratedWikiFile(page.path) && stagedPagePaths.has(page.path);
		const unresolved = issuesByPage.get(page.path) ?? 0;
		if (present && unresolved === 0) {
			validArtifacts += 1;
		} else {
			problems.push(
				!present
					? `written wiki page ${page.path} is missing from assembled staging`
					: `written wiki page ${page.path} still has ${unresolved} unresolved issue${unresolved === 1 ? "" : "s"}`,
			);
		}
	}

	for (const relPath of contentFiles) {
		const entry = planByPath.get(relPath);
		if (!entry) {
			problems.push(`retained wiki draft ${relPath} is missing from the reconciled plan`);
		}
	}

	const expectedStagedCount = contentFiles.length + (allMarkdown.has(WIKI_QUICKSTART) ? 1 : 0);
	const pendingCount = finalPlan.pages.filter((page) => page.status !== "written").length;
	if (
		stagedPages.length !== expectedStagedCount ||
		report.pages.length !== stagedPages.length ||
		writtenPages.length + pendingCount !== finalPlan.pages.length ||
		writtenPages.length > contentFiles.length
	) {
		problems.push("assembled wiki inventory counts are inconsistent with the reconciled plan");
	}

	const requiredArtifacts = requiredNavigation.size + writtenPages.length;
	return {
		ok: problems.length === 0 && validArtifacts === requiredArtifacts,
		validArtifacts,
		requiredArtifacts,
		stagedPages,
		problems,
	};
}

function recordActiveFailure(
	milestones: WikiMilestoneTracker,
	requiredAreas: number,
	checkpoint: WikiPlan,
	detail: string,
): void {
	const active = milestones.next();
	if (active === "planned") {
		milestones.record("planned", { ok: false, count: 0, total: requiredAreas, detail });
	} else if (active === "written") {
		const written = checkpoint.pages.filter((page) => page.status === "written").length;
		milestones.record("written", {
			ok: false,
			count: Math.min(written, checkpoint.pages.length),
			total: checkpoint.pages.length,
			detail,
		});
	} else if (active === "assembled") {
		milestones.record("assembled", { ok: false, count: 0, total: 1, detail });
	} else if (active === "published") {
		milestones.record("published", { ok: false, count: 0, total: 1, detail });
	}
}

async function generateLocked(input: RunWikiGenerateInput, cwd: string): Promise<RunWikiGenerateResult> {
	recoverPublication(cwd);
	const milestones = createWikiMilestoneTracker(input.onProgress);
	const existingMeta = readWikiMeta(cwd);
	const mode = input.mode ?? (existingMeta ? "update" : "init");
	progress(input, { phase: "codewiki", status: "started", message: "loading codewiki for wiki generation" });
	let codewiki: Codewiki;
	let fingerprint: Fingerprint;
	try {
		const loaded = await loadOrBuildCodewiki(cwd, input.onProgress);
		codewiki = loaded.codewiki;
		fingerprint = loaded.fingerprint;
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		milestones.record("indexed", { ok: false, count: 0, total: 0, detail });
		throw err;
	}
	const sourceTreeHash = fingerprint.treeHash;
	const indexedTotal = codewiki.files.length;
	progress(input, {
		phase: "codewiki",
		status: "completed",
		message: `loaded ${indexedSourceFileCount(codewiki)} source file${indexedSourceFileCount(codewiki) === 1 ? "" : "s"}`,
		current: indexedSourceFileCount(codewiki),
		total: indexedSourceFileCount(codewiki),
	});
	milestones.record("indexed", { ok: true, count: indexedTotal, total: indexedTotal });

	const staging = adoptOrCreateStaging(cwd);
	const stagedPlan = staging.adopted ? readWikiPlanFile(staging.dir) : null;
	const savedPlan = stagedPlan ?? (mode === "update" ? existingMeta?.plan : undefined);
	const savedDepth = savedPlan?.depth ?? existingMeta?.generation?.depth;
	const continuing = Boolean(
		stagedPlan || input.retryPending || savedPlan?.pages.some((page) => page.status !== "written"),
	);
	const requestedDepth = input.depth ?? savedPlan?.requestedDepth ?? existingMeta?.generation?.requestedDepth ?? "auto";
	const sourceContent = captureWikiSourceContent(cwd);
	const generation = planWikiGeneration(
		codewiki,
		continuing && (input.depth === undefined || input.depth === "auto") && savedDepth ? savedDepth : requestedDepth,
		{ workspaceFiles: Object.keys(sourceContent) },
	);
	// Keep the policy separate from its resolved coverage so a completed auto wiki can grow.
	generation.requestedDepth =
		continuing && (input.depth === undefined || input.depth === "auto")
			? (savedPlan?.requestedDepth ?? existingMeta?.generation?.requestedDepth ?? savedDepth ?? requestedDepth)
			: requestedDepth;
	const depthChanged = Boolean(
		savedPlan && (savedDepth ? savedDepth !== generation.depth : input.depth !== undefined && input.depth !== "auto"),
	);
	const sourceGitHead = currentWikiGitHead(cwd) ?? undefined;
	const resolved = resolvePlan({
		cwd,
		stagingDir: staging.dir,
		adopted: staging.adopted,
		mode,
		candidate: generation.plan,
		codewiki,
		depth: generation.depth,
		previousPlan: existingMeta?.plan,
		sourceContent,
		gitHead: existingMeta?.gitHead ?? null,
		allowDraftReuse: !depthChanged && !input.replan,
	});
	if (input.retryPending && !resolved.resumed && !existingMeta?.plan) {
		if (!staging.adopted) removeDir(staging.dir);
		const problem = "no saved wiki plan to retry; run `pancode context wiki` first";
		const required = areaCoverageCounts(generation.plan, generation.plan).required;
		milestones.record("planned", { ok: false, count: 0, total: required, detail: problem });
		progress(input, { phase: "done", status: "failed", message: "wiki generation failed", detail: problem });
		return failed([problem], listWikiPagesInDir(wikiDir(cwd)).length);
	}
	if (depthChanged) {
		resolved.plan = {
			...resolved.plan,
			pages: resolved.plan.pages.map((page) => ({ ...page, status: "pending", attempts: 0 })),
		};
		resolved.resumed = false;
	}
	// Anchors whose files moved or went away cannot be owed by the gate, or no later update could ever pass it.
	resolved.plan = validateWikiPlanAnchors(resolved.plan, cwd, (page, sources) =>
		progress(input, { phase: "generate", status: "completed", ...rejectedAnchors(page, sources) }),
	);
	resolved.plan.depth = generation.depth;
	resolved.plan.requestedDepth = generation.requestedDepth;
	const coverageBaseline: WikiPlan =
		!savedPlan || depthChanged || input.replan
			? generation.plan
			: {
					...resolved.plan,
					pages: [
						...resolved.plan.pages,
						...resolved.unclaimedAreas.filter((area) => !resolved.plan.pages.some((existing) => existing.path === area.path)),
					],
				};
	const requiredAreas = areaCoverageCounts(coverageBaseline, coverageBaseline).required;
	const owed = resolved.plan.pages.filter((page) => page.status !== "written").length;
	progress(input, {
		phase: "codewiki",
		status: "running",
		message: `selected ${generation.depth} wiki strategy`,
		detail:
			`${generation.sourceFiles} source files; ${generation.sourceLines} lines; ` +
			`${resolved.plan.pages.length} pages planned; ${owed} to write` +
			(resolved.resumed ? "; resuming an interrupted run" : "") +
			(depthChanged
				? `; coverage changed from ${savedDepth ?? "unspecified"} to ${generation.depth}; prior pages requeued with prose retained`
				: ""),
	});
	resolved.plan = { ...resolved.plan, sourceTreeHash, sourceContent };
	if (sourceGitHead) resolved.plan.sourceGitHead = sourceGitHead;
	else delete resolved.plan.sourceGitHead;
	writeWikiPlanFile(staging.dir, resolved.plan);

	const beforeHash = computeWikiContentHash(cwd);

	if (!input.generate) {
		const problem = "wiki generation requires a model runtime";
		milestones.record("planned", { ok: false, count: 0, total: requiredAreas, detail: problem });
		progress(input, { phase: "generate", status: "failed", message: problem });
		progress(input, { phase: "done", status: "failed", message: "wiki generation failed" });
		return failed([problem], listWikiPagesInDir(wikiDir(cwd)).length);
	}

	const legacyAnchorless = new Set(
		resolved.plan.pages.filter((page) => page.sources.length === 0).map((page) => page.path),
	);
	const gateBasis = { coverageBaseline, legacyAnchorless, cwd, replan: input.replan === true };
	const alreadyWrittenBeforeRun = new Set(
		resolved.plan.pages.filter((page) => page.status === "written").map((page) => page.path),
	);

	let approvedPlan: WikiPlan | undefined;
	let observedWriterPool: WikiWriterPool | undefined;
	const preparePlan = (proposed: WikiPlan, pool?: WikiWriterPool): WikiPlan => {
		if (pool !== undefined) observedWriterPool = pool;
		if (milestones.has("planned") && approvedPlan !== undefined) return approvedPlan;
		const gate = evaluatePlannedGate({
			proposed,
			trustedSeed: resolved.plan,
			...gateBasis,
			trustProposedProgress: false,
		});
		if (!gate.ok) {
			milestones.record("planned", {
				ok: false,
				count: gate.covered,
				total: gate.required,
				detail: gate.diagnostic,
			});
			throw new WikiMilestoneGateError("planned", gate.diagnostic);
		}
		milestones.record("planned", {
			ok: true,
			count: gate.covered,
			total: gate.required,
			...(gate.fellBack ? { detail: "rejected unusable plan revision; using validated trusted seed" } : {}),
		});
		approvedPlan = gate.plan;
		return gate.plan;
	};

	const stoppedResult = (): RunWikiGenerateResult => {
		const checkpoint = readWikiPlanFile(staging.dir) ?? resolved.plan;
		const written = checkpoint.pages.filter((page) => page.status === "written").length;
		const writtenThisRun = checkpoint.pages.filter(
			(page) => page.status === "written" && !alreadyWrittenBeforeRun.has(page.path),
		).length;
		const pending = checkpoint.pages.length - written;
		recordActiveFailure(milestones, requiredAreas, checkpoint, "wiki generation stopped");
		progress(input, {
			phase: "done",
			status: "completed",
			message: "wiki generation stopped",
			detail: `${written} written, ${pending} pending; staged work kept at ${staging.dir}`,
		});
		return { status: "noop", stopped: true, pages: written, pending, writtenThisRun };
	};

	if (input.signal?.aborted) return stoppedResult();

	progress(input, {
		phase: "generate",
		status: "started",
		message: mode === "init" ? "drafting project wiki" : "updating project wiki",
	});
	try {
		await input.generate({
			cwd,
			mode,
			outputDir: staging.dir,
			codewiki,
			generation,
			plan: resolved.plan,
			resumed:
				!input.replan &&
				!depthChanged &&
				resolved.unclaimedAreas.length === 0 &&
				(resolved.resumed || continuing || savedPlan !== undefined),
			...(input.retryPending ? { retryPending: true } : {}),
			...(input.replan ? { replan: true } : {}),
			...(input.onlyPages ? { onlyPages: input.onlyPages } : {}),
			...(input.maxPages !== undefined ? { maxPages: input.maxPages } : {}),
			...(input.signal ? { signal: input.signal } : {}),
			unclaimedAreas: resolved.unclaimedAreas,
			preparePlan,
			...(input.decisions ? { decisions: input.decisions } : {}),
			gitHead: existingMeta?.gitHead ?? null,
			...(input.onProgress ? { progress: input.onProgress } : {}),
		});
	} catch (err) {
		if (input.signal?.aborted) return stoppedResult();
		// A page dispatch that times out or fails never reaches here: the
		// dispatch layer records it in the plan and moves to the next page. A
		// throw is therefore genuinely unexpected, and the state of the staged
		// tree is unknown. So the live wiki is left exactly as it was, and the
		// staging tree is kept rather than deleted: its finished pages and its
		// plan are what the next run resumes from instead of restarting.
		const problem = err instanceof Error ? err.message : String(err);
		if (!(err instanceof WikiMilestoneGateError)) {
			const checkpoint = readWikiPlanFile(staging.dir) ?? resolved.plan;
			recordActiveFailure(milestones, requiredAreas, checkpoint, problem);
		}
		progress(input, { phase: "generate", status: "failed", message: "wiki generator failed", detail: problem });
		progress(input, {
			phase: "done",
			status: "failed",
			message: "wiki generation failed",
			detail: `staged work kept at ${staging.dir}; rerun to resume`,
		});
		return failed([problem], listWikiPagesInDir(wikiDir(cwd)).length);
	}
	if (input.signal?.aborted) return stoppedResult();
	progress(input, { phase: "generate", status: "completed", message: "wiki generator completed" });

	let checkpoint = readWikiPlanFile(staging.dir) ?? resolved.plan;
	if (!milestones.has("planned")) {
		const gate = evaluatePlannedGate({
			proposed: checkpoint,
			trustedSeed: resolved.plan,
			...gateBasis,
			trustProposedProgress: true,
		});
		if (!gate.ok) {
			milestones.record("planned", {
				ok: false,
				count: gate.covered,
				total: gate.required,
				detail: gate.diagnostic,
			});
			progress(input, {
				phase: "done",
				status: "failed",
				message: "wiki generation failed",
				detail: gate.diagnostic,
			});
			return failed([gate.diagnostic], listWikiPagesInDir(wikiDir(cwd)).length);
		}
		milestones.record("planned", {
			ok: true,
			count: gate.covered,
			total: gate.required,
			...(gate.fellBack ? { detail: "rejected unusable checkpoint plan; using validated trusted seed" } : {}),
		});
		checkpoint = gate.plan;
	} else if (approvedPlan !== undefined && planShapeSignature(checkpoint) !== planShapeSignature(approvedPlan)) {
		const recheck = evaluatePlannedGate({
			proposed: checkpoint,
			trustedSeed: approvedPlan,
			...gateBasis,
			trustProposedProgress: true,
		});
		if (!recheck.ok || recheck.fellBack) {
			const problem =
				"wiki checkpoint plan shape diverged from the validated plan after preparePlan; rerun with `pancode context wiki --replan`";
			milestones.record("written", {
				ok: false,
				count: 0,
				total: checkpoint.pages.length,
				detail: problem,
			});
			progress(input, { phase: "done", status: "failed", message: "wiki generation failed", detail: problem });
			return failed([problem], listWikiPagesInDir(wikiDir(cwd)).length);
		}
		checkpoint = recheck.plan;
	}

	// Replanning explicitly retires old planned publications. Other writer
	// additions remain available, including pages linked by completed work.
	for (const path of checkpoint.retiredPages ?? []) rmSync(join(staging.dir, path), { force: true });
	// Capture citation evidence before assembly removes missing paths from
	// routing metadata. Failed refreshes and no-op runs must retain it.
	const currentContent = captureWikiSourceContent(cwd);
	const { workedPlan, writtenCount, totalCount } = revalidateWrittenPages({
		checkpoint,
		stagingDir: staging.dir,
		cwd,
		sourceContent,
		currentContent,
		sourceTreeHash,
		sourceGitHead,
	});
	const leftOut = pagesLeftOut(approvedPlan ?? resolved.plan, input);
	milestones.record("written", {
		ok: totalCount > 0 && workedPlan.pages.every((page) => page.status === "written" || leftOut.has(page.path)),
		count: writtenCount,
		total: totalCount,
	});

	let report: ReturnType<typeof assembleWikiTree>;
	let finalPlan: WikiPlan;
	let assembly: ReturnType<typeof verifyAssembledStaging>;
	try {
		report = assembleWikiTree({ dir: staging.dir, sourceRoot: cwd, plan: workedPlan });
		finalPlan = reconcilePlan(workedPlan, staging.dir);
		delete finalPlan.retiredPages;
		assembly = verifyAssembledStaging(staging.dir, report, finalPlan);
	} catch (err) {
		const problem = `wiki assembly failed: ${err instanceof Error ? err.message : String(err)}`;
		recordActiveFailure(milestones, requiredAreas, workedPlan, problem);
		progress(input, { phase: "done", status: "failed", message: "wiki assembly failed", detail: problem });
		return failed([problem], listWikiPagesInDir(wikiDir(cwd)).length);
	}
	if (!assembly.ok) {
		const detail = assembly.problems.join("; ");
		milestones.record("assembled", {
			ok: false,
			count: assembly.validArtifacts,
			total: assembly.requiredArtifacts,
			detail,
		});
		progress(input, {
			phase: "done",
			status: "failed",
			message: "wiki assembly check failed",
			detail,
		});
		return failed(assembly.problems, listWikiPagesInDir(wikiDir(cwd)).length);
	}
	milestones.record("assembled", {
		ok: true,
		count: assembly.validArtifacts,
		total: assembly.requiredArtifacts,
	});

	const pendingCount = finalPlan.pages.filter((page) => page.status !== "written").length;
	const writtenThisRun = finalPlan.pages.filter(
		(page) => page.status === "written" && !alreadyWrittenBeforeRun.has(page.path),
	).length;
	progress(input, {
		phase: "state",
		status: "running",
		message: `assembled ${report.pages.length} page${report.pages.length === 1 ? "" : "s"}`,
		detail:
			`${report.repaired} repaired; ${report.issues.length} unresolved reference${report.issues.length === 1 ? "" : "s"}` +
			(report.dropped.length > 0 ? `; ${report.dropped.length} empty page dropped` : "") +
			(pendingCount > 0 ? `; ${pendingCount} page${pendingCount === 1 ? "" : "s"} still to write` : ""),
	});

	const failPublication = (problemsList: string[], message = "wiki publication failed"): RunWikiGenerateResult => {
		const detail = problemsList.join("; ");
		recordActiveFailure(milestones, requiredAreas, finalPlan, detail);
		progress(input, { phase: "done", status: "failed", message, detail });
		return failed(problemsList, listWikiPagesInDir(wikiDir(cwd)).length);
	};

	let afterHash: string;
	let sameLiveContent: boolean;
	try {
		afterHash = computeWikiContentHashOfDir(staging.dir);
		sameLiveContent = afterHash === beforeHash && existingMeta !== null && computeWikiContentHash(cwd) === beforeHash;
	} catch (err) {
		return failPublication([`wiki publication failed: ${err instanceof Error ? err.message : String(err)}`]);
	}
	const stagedPages = assembly.stagedPages;
	// Unresolved references are reported, not fatal. They are repaired in the
	// pages' marker comments and dropped from the routing metadata, so they
	// reach the operator and the next update run without costing this one.
	const problems = report.issues.map((issue) => `${issue.page} has an unresolved ${issue.kind}: ${issue.reference}`);

	const unchanged = afterHash === beforeHash && existingMeta !== null;
	const pendingPublishedPage = finalPlan.pages.some(
		(page) => page.status !== "written" && stagedPages.some((available) => available.path === page.path),
	);
	const prospectiveMilestones = milestones.prospective("published", { ok: true, count: 1, total: 1 });
	const meta: WikiMeta = {
		version: 1,
		updatedAt: unchanged ? existingMeta.updatedAt : new Date().toISOString(),
		gitHead: pendingPublishedPage ? (existingMeta?.gitHead ?? null) : currentWikiGitHead(cwd),
		...(pendingPublishedPage
			? existingMeta?.sourceTreeHash
				? { sourceTreeHash: existingMeta.sourceTreeHash }
				: {}
			: { sourceTreeHash }),
		model: unchanged ? existingMeta.model : input.model,
		contentHash: afterHash,
		pages: stagedPages,
		generation: {
			requestedDepth: generation.requestedDepth,
			depth: generation.depth,
			sourceFiles: generation.sourceFiles,
			sourceLines: generation.sourceLines,
			pagesPlanned: finalPlan.pages.length,
			pagesWritten: finalPlan.pages.length - pendingCount,
		},
		plan: finalPlan,
		milestones: prospectiveMilestones,
		...(observedWriterPool !== undefined ? { writerPool: observedWriterPool } : {}),
	};

	const done = (status: "generated" | "noop"): RunWikiGenerateResult => ({
		status,
		pages: stagedPages.length,
		pending: pendingCount,
		writtenThisRun,
		...(problems.length > 0 ? { problems } : {}),
	});

	// The staged content decides the outcome, never whatever raced into
	// .pancode/wiki: only what the harness staged and assembled is trusted. When
	// the assembled tree matches the live wiki byte for byte there is nothing
	// to swap, so metadata is refreshed in place.
	if (sameLiveContent) {
		try {
			writeWikiMeta(cwd, meta);
			const verified = readWikiMeta(cwd);
			if (verified === null || verified.contentHash !== afterHash) {
				throw new Error("wiki metadata verification failed after no-op refresh");
			}
			rmSync(join(wikiDir(cwd), WIKI_PLAN_FILE), { force: true });
			removeDir(staging.dir);
		} catch (err) {
			return failPublication([`wiki metadata refresh failed: ${err instanceof Error ? err.message : String(err)}`]);
		}
		milestones.record("published", { ok: true, count: 1, total: 1 });
		progress(input, {
			phase: "state",
			status: "completed",
			message: "wiki unchanged; progress recorded",
			detail: wikiMetaPath(cwd),
		});
		progress(input, { phase: "done", status: "completed", message: "wiki unchanged" });
		return done("noop");
	}

	let stagedVerified: boolean;
	try {
		// Keep the checkpoint until the complete publication is prepared. A crash
		// during either rename can then recover the last good content/metadata pair.
		writeWikiPlanFile(staging.dir, finalPlan);
		writeWikiMetaInDir(staging.dir, meta);
		const stagedMeta = readWikiMetaInDir(staging.dir);
		stagedVerified =
			stagedMeta !== null &&
			stagedMeta.contentHash === afterHash &&
			computeWikiContentHashOfDir(staging.dir) === afterHash;
	} catch (err) {
		return failPublication([`wiki publication failed: ${err instanceof Error ? err.message : String(err)}`]);
	}
	if (!stagedVerified) {
		return failPublication(
			["staged wiki metadata or content hash verification failed before promotion"],
			"wiki promotion failed",
		);
	}
	progress(input, { phase: "state", status: "running", message: "promoting wiki" });
	let promoted: PromoteResult;
	try {
		promoted = promoteStaging(cwd, staging.dir);
		if (promoted.ok) rmSync(join(wikiDir(cwd), WIKI_PLAN_FILE), { force: true });
	} catch (err) {
		return failPublication(
			[`wiki promotion failed: ${err instanceof Error ? err.message : String(err)}`],
			"wiki promotion failed",
		);
	}
	if (!promoted.ok) {
		return failPublication(promoted.problems, "wiki promotion failed");
	}
	milestones.record("published", { ok: true, count: 1, total: 1 });
	progress(input, { phase: "state", status: "completed", message: "wiki metadata written" });
	progress(input, {
		phase: "done",
		status: "completed",
		message: pendingCount > 0 ? "wiki partially generated" : "wiki generated",
		...(pendingCount > 0
			? {
					detail: `${pendingCount} page${pendingCount === 1 ? "" : "s"} remain; run \`pancode context wiki ${finalPlan.pages.some((page) => page.status !== "written" && page.attempts >= MAX_PAGE_ATTEMPTS) ? "--retry-pending" : "--update"}\` to retry`,
				}
			: {}),
	});
	return done("generated");
}
