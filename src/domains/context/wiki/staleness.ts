// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { realpathSync } from "node:fs";
import { gitExecFileSync } from "../../../core/internal-git-run.js";
import { redactSecretString } from "../../../lib/secrets/redaction.js";
import type { WikiMeta } from "./meta.js";
import { resolveContainedWikiFile } from "./source-pack.js";

/** Above Node's 1 MiB default, so a large change set is listed rather than reported as unavailable. */
const GIT_PATH_LIST_MAX_BYTES = 128 * 1024 * 1024;
const GIT_OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const PATH_WILDCARD_RE = /[*?[\]]/;
const WIKI_DIFF_MAX_PATHS = 64;
const WIKI_DIFF_MAX_ARGV_BYTES = 16 * 1024;
const WIKI_DIFF_TIMEOUT_MS = 3_000;
const WIKI_DIFF_MAX_BUFFER_BYTES = 256 * 1024;
const WIKI_DIFF_MAX_OUTPUT_BYTES = 12 * 1024;
const WIKI_DIFF_TRUNCATION_MARKER = "\n[diff truncated to 12 KiB; inspect current numbered sources directly]";

function splitNullTerminatedPaths(output: string): string[] {
	return output.split("\0").filter((path) => path.length > 0);
}

function collectChangedPaths(cwd: string, gitHead: string): Set<string> {
	const committed = gitExecFileSync(["diff", "--name-only", "-z", `${gitHead}..HEAD`], {
		cwd,
		encoding: "utf8",
		maxBuffer: GIT_PATH_LIST_MAX_BYTES,
		stdio: ["ignore", "pipe", "ignore"],
	});
	const trackedWorking = gitExecFileSync(["diff", "--name-only", "-z", "HEAD"], {
		cwd,
		encoding: "utf8",
		maxBuffer: GIT_PATH_LIST_MAX_BYTES,
		stdio: ["ignore", "pipe", "ignore"],
	});
	const untracked = gitExecFileSync(["ls-files", "--others", "--exclude-standard", "-z"], {
		cwd,
		encoding: "utf8",
		maxBuffer: GIT_PATH_LIST_MAX_BYTES,
		stdio: ["ignore", "pipe", "ignore"],
	});
	return new Set([
		...splitNullTerminatedPaths(committed),
		...splitNullTerminatedPaths(trackedWorking),
		...splitNullTerminatedPaths(untracked),
	]);
}

/**
 * Repository-relative paths that changed since the wiki was written, committed
 * and working-tree alike. This is what scopes an update run: a page is rewritten
 * when one of the sources its front matter claims appears here, which replaces
 * asking a model to guess which pages a diff invalidates. Uncapped, because a
 * capped list would silently mark changed pages current. Null means comparison
 * is unavailable; an empty array means Git confirmed no changed paths.
 */
export function changedPathsSince(cwd: string, gitHead: string | null): string[] | null {
	if (!gitHead) return null;
	try {
		return [...collectChangedPaths(cwd, gitHead)];
	} catch {
		return null;
	}
}

interface WikiCompleteness {
	pagesPlanned: number;
	pagesWritten: number;
	/** Planned pages the promoted wiki has not written yet. */
	owed: number;
}

/**
 * How much of the plan the promoted wiki actually covers. A page is the unit of
 * work now, so a run that loses pages to a deadline still promotes what it
 * finished and records the rest as owed. That makes "incomplete" a normal
 * resting state, distinct from "stale": an incomplete wiki can be perfectly
 * current with the tree and still be missing most of its pages.
 *
 * Null when no wiki exists or when its metadata carries no readable generation counts,
 * which is indistinguishable from complete and must not be reported as owing.
 */
export function wikiCompletenessFromMeta(meta: WikiMeta | null): WikiCompleteness | null {
	const generation = meta?.generation;
	if (!generation) return null;
	return {
		pagesPlanned: generation.pagesPlanned,
		pagesWritten: generation.pagesWritten,
		owed: Math.max(0, generation.pagesPlanned - generation.pagesWritten),
	};
}

function truncateUtf8WithMarker(text: string, maxBytes: number, marker: string): string {
	const bytes = Buffer.from(text, "utf8");
	if (bytes.byteLength <= maxBytes) return text;
	const markerBytes = Buffer.byteLength(marker, "utf8");
	const budget = Math.max(0, maxBytes - markerBytes);
	let end = Math.min(budget, bytes.byteLength);
	while (end > 0 && end < bytes.byteLength && ((bytes[end] ?? 0) & 0xc0) === 0x80) {
		end -= 1;
	}
	return `${bytes.subarray(0, end).toString("utf8")}${marker}`;
}

/**
 * Return a bounded, secret-redacted Git diff since `gitHead` scoped strictly to
 * validated, contained repository files for a single wiki page revision.
 *
 * Returns `null` on invalid OID, missing/unsafe paths, empty diff, missing Git,
 * timeout, buffer overflow, or any error so callers fall back to ordinary
 * revision without certifying freshness.
 */
export function wikiPageDiff(cwd: string, gitHead: string, paths: readonly string[]): string | null {
	if (!GIT_OID_RE.test(gitHead) || paths.length === 0) return null;

	let rootReal: string;
	try {
		rootReal = realpathSync(cwd);
	} catch {
		return null;
	}

	const fixedArgs = ["--literal-pathspecs", "diff", "--no-color", "--no-renames", "--unified=2", gitHead, "--"];
	let argvBytes = fixedArgs.reduce((sum, arg) => sum + Buffer.byteLength(arg, "utf8") + 1, 0);
	const seen = new Set<string>();
	const safePaths: string[] = [];

	for (const rawPath of paths) {
		if (safePaths.length >= WIKI_DIFF_MAX_PATHS) break;
		if (!rawPath || rawPath.startsWith(":") || PATH_WILDCARD_RE.test(rawPath)) continue;
		const resolved = resolveContainedWikiFile(cwd, rawPath, rootReal);
		if (!resolved || seen.has(resolved.normalized)) continue;
		const argBytes = Buffer.byteLength(resolved.normalized, "utf8") + 1;
		if (argvBytes + argBytes > WIKI_DIFF_MAX_ARGV_BYTES) continue;
		seen.add(resolved.normalized);
		safePaths.push(resolved.normalized);
		argvBytes += argBytes;
	}

	if (safePaths.length === 0) return null;

	let rawDiff: string;
	try {
		rawDiff = gitExecFileSync([...fixedArgs, ...safePaths], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: WIKI_DIFF_TIMEOUT_MS,
			maxBuffer: WIKI_DIFF_MAX_BUFFER_BYTES,
		});
	} catch {
		return null;
	}

	const trimmed = rawDiff.trimEnd();
	if (trimmed.length === 0) return null;
	const redacted = redactSecretString(trimmed);
	return truncateUtf8WithMarker(redacted, WIKI_DIFF_MAX_OUTPUT_BYTES, WIKI_DIFF_TRUNCATION_MARKER);
}
