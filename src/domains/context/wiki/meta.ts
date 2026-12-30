// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gitExecFileSync } from "../../../core/internal-git-run.js";
import { safeResourceWrite } from "../../../core/safe-resource-write.js";
import { isRecord } from "../../../core/type-guards.js";
import { type WikiPage, wikiDir, wikiMarkdownFilesInDir } from "./layout.js";
import { WIKI_MILESTONE_ORDER, type WikiMilestone } from "./milestones.js";
import { isWikiDepth, MAX_PLAN_PAGES, type ResolvedWikiDepth, type WikiDepth, type WikiPlan } from "./plan.js";
import { sanitizeWikiPlan, withoutStaleCapMarkers } from "./plan-store.js";

/**
 * What the generator observed and chose for this artifact. Page and section
 * counts are outcomes, not targets: they record what the repository produced
 * at the resolved depth so an operator can see whether a run finished.
 */
export interface WikiMetaGeneration {
	requestedDepth: WikiDepth;
	depth: ResolvedWikiDepth;
	sourceFiles: number;
	sourceLines: number;
	/** Pages the plan calls for. */
	pagesPlanned: number;
	/** Pages the plan records as written. Below `pagesPlanned` means work remains. */
	pagesWritten: number;
}

export interface WikiWriterPool {
	concurrency: number;
	targets: readonly { connection: string; model: string; slots: number; thinkingLevel?: string }[];
}

export interface WikiMeta {
	version: 1;
	updatedAt: string;
	gitHead: string | null;
	sourceTreeHash?: string;
	model: string;
	contentHash: string;
	pages: WikiPage[];
	generation?: WikiMetaGeneration;
	/**
	 * The page plan this wiki was built from. Carrying it here is what lets a
	 * later run resume: it knows the intended structure and which pages are
	 * still owed without re-deriving either.
	 */
	plan?: WikiPlan;
	/** Ordered milestone diagnostics observed when this publication was produced. */
	milestones?: readonly WikiMilestone[];
	/** Resolved writer-pool capacity for the invocation that produced this publication. */
	writerPool?: WikiWriterPool;
}

type WikiMetaValidation = { ok: true; value: WikiMeta } | { ok: false; problems: string[] };

function compareStrings(a: string, b: string): number {
	return a.localeCompare(b);
}

function stringValue(value: unknown): string | null {
	return typeof value === "string" && value.trim().length > 0 ? value : null;
}

const MAX_MILESTONE_COUNT = 1_000_000;
const MAX_IDENTIFIER_CHARS = 200;
const MAX_THINKING_LEVEL_CHARS = 64;

function nonNegativeSafeInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function boundedIdentifier(value: unknown, maxChars = MAX_IDENTIFIER_CHARS): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (trimmed.length === 0 || trimmed.length > maxChars || /[\p{Cc}\p{Cf}]/u.test(trimmed)) return null;
	return trimmed;
}

function parseMilestones(value: unknown): readonly WikiMilestone[] | undefined {
	if (!Array.isArray(value) || value.length !== WIKI_MILESTONE_ORDER.length) return undefined;
	const parsed: WikiMilestone[] = [];
	for (let index = 0; index < WIKI_MILESTONE_ORDER.length; index += 1) {
		const entry = value[index];
		const expected = WIKI_MILESTONE_ORDER[index];
		if (!isRecord(entry) || expected === undefined || entry.name !== expected) return undefined;
		const { ok, count, total } = entry;
		if (
			typeof ok !== "boolean" ||
			!nonNegativeSafeInteger(count) ||
			!nonNegativeSafeInteger(total) ||
			count > total ||
			total > MAX_MILESTONE_COUNT
		) {
			return undefined;
		}
		parsed.push({ name: expected, ok, count, total });
	}
	return parsed;
}

function parseWriterPool(value: unknown): WikiWriterPool | undefined {
	if (!isRecord(value)) return undefined;
	const { concurrency, targets } = value;
	if (
		!nonNegativeSafeInteger(concurrency) ||
		concurrency < 1 ||
		concurrency > MAX_PLAN_PAGES ||
		!Array.isArray(targets) ||
		targets.length === 0 ||
		targets.length > MAX_PLAN_PAGES
	) {
		return undefined;
	}
	const parsedTargets: Array<{ connection: string; model: string; slots: number; thinkingLevel?: string }> = [];
	for (const entry of targets) {
		if (!isRecord(entry)) return undefined;
		const connection = boundedIdentifier(entry.connection);
		const model = boundedIdentifier(entry.model);
		const slots = entry.slots;
		if (connection === null || model === null || !nonNegativeSafeInteger(slots) || slots < 1 || slots > MAX_PLAN_PAGES) {
			return undefined;
		}
		let thinkingLevel: string | undefined;
		if (entry.thinkingLevel !== undefined) {
			const parsedThinking = boundedIdentifier(entry.thinkingLevel, MAX_THINKING_LEVEL_CHARS);
			if (parsedThinking === null) return undefined;
			thinkingLevel = parsedThinking;
		}
		parsedTargets.push({
			connection,
			model,
			slots,
			...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
		});
	}
	return { concurrency, targets: parsedTargets };
}

/**
 * Parse the generation block, or drop it. It is a diagnostic record, so a
 * shape this version of PanCode does not recognize costs an operator a status
 * line; treating it as corruption would instead discard a usable wiki and
 * silently regenerate it from scratch.
 */
function parseGeneration(value: unknown): WikiMetaGeneration | undefined {
	if (!isRecord(value)) return undefined;
	const { requestedDepth, depth, sourceFiles, sourceLines, pagesPlanned, pagesWritten } = value;
	if (
		!isWikiDepth(requestedDepth) ||
		!isWikiDepth(depth) ||
		depth === "auto" ||
		!nonNegativeSafeInteger(sourceFiles) ||
		!nonNegativeSafeInteger(sourceLines) ||
		!nonNegativeSafeInteger(pagesPlanned) ||
		!nonNegativeSafeInteger(pagesWritten)
	) {
		return undefined;
	}
	return {
		requestedDepth: requestedDepth as WikiDepth,
		depth: depth as ResolvedWikiDepth,
		sourceFiles,
		sourceLines,
		pagesPlanned,
		pagesWritten,
	};
}

function normalizePages(pages: ReadonlyArray<WikiPage>): WikiPage[] {
	return pages
		.map((page) => ({ path: page.path, title: page.title, ...(page.summary ? { summary: page.summary } : {}) }))
		.sort((a, b) => a.path.localeCompare(b.path));
}

export function wikiMetaPath(cwd: string): string {
	return join(wikiDir(cwd), "meta.json");
}

export function currentWikiGitHead(cwd: string): string | null {
	try {
		return gitExecFileSync(["rev-parse", "--verify", "HEAD"], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
	} catch {
		return null;
	}
}

function validateWikiMeta(value: unknown): WikiMetaValidation {
	const problems: string[] = [];
	if (!isRecord(value)) {
		return { ok: false, problems: ["meta must be a JSON object"] };
	}
	if (value.version !== 1) problems.push("version must be 1");
	const updatedAt = stringValue(value.updatedAt);
	if (!updatedAt) problems.push("updatedAt must be a non-empty string");
	const gitHead = value.gitHead;
	if (gitHead !== null && typeof gitHead !== "string") problems.push("gitHead must be a string or null");
	const sourceTreeHash = value.sourceTreeHash;
	if (sourceTreeHash !== undefined && (typeof sourceTreeHash !== "string" || !/^[a-f0-9]{64}$/.test(sourceTreeHash))) {
		problems.push("sourceTreeHash must be a sha256 hex string when present");
	}
	const model = stringValue(value.model);
	if (!model) problems.push("model must be a non-empty string");
	const contentHash = stringValue(value.contentHash);
	if (!contentHash || !/^[a-f0-9]{64}$/.test(contentHash)) {
		problems.push("contentHash must be a sha256 hex string");
	}
	if (!Array.isArray(value.pages)) {
		problems.push("pages must be an array");
	} else {
		for (const [index, page] of value.pages.entries()) {
			if (!isRecord(page)) {
				problems.push(`pages[${index}] must be an object`);
				continue;
			}
			if (!stringValue(page.path)) problems.push(`pages[${index}].path must be a non-empty string`);
			if (!stringValue(page.title)) problems.push(`pages[${index}].title must be a non-empty string`);
		}
	}
	if (problems.length > 0) return { ok: false, problems };
	const generation = parseGeneration(value.generation);
	const plan = sanitizeWikiPlan(value.plan, undefined, { trustStatus: true });
	const milestones = parseMilestones(value.milestones);
	const writerPool = parseWriterPool(value.writerPool);
	return {
		ok: true,
		value: {
			version: 1,
			updatedAt: updatedAt as string,
			gitHead: gitHead as string | null,
			...(sourceTreeHash !== undefined ? { sourceTreeHash: sourceTreeHash as string } : {}),
			model: model as string,
			contentHash: contentHash as string,
			pages: normalizePages(value.pages as WikiPage[]),
			...(generation !== undefined ? { generation } : {}),
			...(plan !== null ? { plan } : {}),
			...(milestones !== undefined ? { milestones } : {}),
			...(writerPool !== undefined ? { writerPool } : {}),
		},
	};
}

export function readWikiMeta(cwd: string): WikiMeta | null {
	return readWikiMetaInDir(wikiDir(cwd));
}

export function readWikiMetaInDir(dir: string): WikiMeta | null {
	const filePath = join(dir, "meta.json");
	if (!existsSync(filePath)) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(filePath, "utf8"));
	} catch {
		return null;
	}
	const validation = validateWikiMeta(parsed);
	return validation.ok ? validation.value : null;
}

export function writeWikiMeta(cwd: string, meta: WikiMeta): void {
	writeWikiMetaInDir(wikiDir(cwd), meta);
}

export function writeWikiMetaInDir(dir: string, meta: WikiMeta): void {
	const milestones = parseMilestones(meta.milestones);
	const writerPool = parseWriterPool(meta.writerPool);
	const normalized: WikiMeta = {
		version: 1,
		updatedAt: meta.updatedAt,
		gitHead: meta.gitHead,
		...(meta.sourceTreeHash ? { sourceTreeHash: meta.sourceTreeHash } : {}),
		model: meta.model,
		contentHash: meta.contentHash,
		pages: normalizePages(meta.pages),
		...(meta.generation !== undefined ? { generation: { ...meta.generation } } : {}),
		...(meta.plan !== undefined ? { plan: withoutStaleCapMarkers(meta.plan) } : {}),
		...(milestones !== undefined ? { milestones } : {}),
		...(writerPool !== undefined ? { writerPool } : {}),
	};
	safeResourceWrite(join(dir, "meta.json"), `${JSON.stringify(normalized)}\n`, { encoding: "utf8" });
}

/**
 * Content hash over the whole page tree. Nested sections mean the walk has to
 * recurse; the relative path is folded in so moving a page between sections
 * changes the hash even when its bytes do not.
 */
export function computeWikiContentHashOfDir(dir: string): string {
	const hash = createHash("sha256");
	for (const relPath of wikiMarkdownFilesInDir(dir).sort(compareStrings)) {
		let text = "";
		try {
			text = readFileSync(join(dir, relPath), "utf8");
		} catch {
			text = "";
		}
		hash.update(`${relPath}\0${text.length}\0`);
		hash.update(text);
		hash.update("\0");
	}
	return hash.digest("hex");
}

export function computeWikiContentHash(cwd: string): string {
	return computeWikiContentHashOfDir(wikiDir(cwd));
}
