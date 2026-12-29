// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { lstatSync, realpathSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { landCommitAttribution } from "../../../core/git-commit-attribution.js";
import { withoutRepositoryEnv } from "../../../core/internal-git.js";
import { relativePathEscapes } from "../../../core/path-containment.js";
import { DERIVED_CACHE } from "../../../core/workspace-files.js";
import { BUILD_OUTPUT_PATHS } from "../../safety/index.js";
import type { TaskWorktreePreview } from "./task-worktree-preview.js";
import { git, gitAsync, gitBytes, gitBytesAsync, gitFailureReason, WORKTREE_DIFF_LIMIT } from "./worktree-git.js";

/** Identity of commits the host makes on a task branch, and of worker commits when the repository names none. */
export const COMMIT_IDENTITY = "pancode-task";

/**
 * `-c` overrides for a commit the host makes on the operator's behalf. The
 * checkout's own identity authors it, the same identity the main agent's
 * commits carry; `identity` fills in only what is not configured, so a
 * merged task never lands under a synthetic author the operator did not pick.
 */
export function hostCommitIdentity(cwd: string, identity: string): string[] {
	const values = new Map<string, string>();
	try {
		// Like config --get, the last matching value wins, including a local empty override.
		const entries = git(cwd, ["config", "--null", "--get-regexp", "^user\\.(name|email)$"]);
		for (const entry of entries.split("\0")) {
			if (!entry) continue;
			const split = entry.indexOf("\n");
			values.set(split < 0 ? entry : entry.slice(0, split), split < 0 ? "" : entry.slice(split + 1).trim());
		}
	} catch {
		// No matching configuration: supply both fallbacks.
	}
	const config: string[] = [];
	if (!values.get("user.name")) config.push("-c", `user.name=${identity}`);
	if (!values.get("user.email")) config.push("-c", `user.email=${identity}@local`);
	return config;
}

export interface GitIdent {
	name: string;
	email: string;
}

/**
 * The author and committer a host commit at `cwd` would record, spelled out for
 * a commit made elsewhere (an SSH host's worktree) that lands in this
 * checkout. Git resolves them with the `hostCommitIdentity` fill-ins, so
 * GIT_AUTHOR_* and GIT_COMMITTER_* environment, author.* and committer.*
 * config, and user.* config win exactly as they would for a local commit.
 */
export function hostCommitIdents(cwd: string, identity: string): { author: GitIdent; committer: GitIdent } {
	const fallback = { name: identity, email: `${identity}@local` };
	const config = hostCommitIdentity(cwd, identity);
	const resolveIdent = (kind: "GIT_AUTHOR_IDENT" | "GIT_COMMITTER_IDENT"): GitIdent => {
		try {
			const raw = git(cwd, [...config, "-c", "user.useConfigOnly=true", "var", kind]);
			const match = /^(.+?) <([^<>]*)> \d+ [-+]\d{4}$/u.exec(raw);
			return match?.[1] !== undefined && match[2] !== undefined ? { name: match[1], email: match[2] } : fallback;
		} catch {
			return fallback;
		}
	};
	return { author: resolveIdent("GIT_AUTHOR_IDENT"), committer: resolveIdent("GIT_COMMITTER_IDENT") };
}

/** What a host commit of a worker's worktree took, and the new files it left out. */
export interface WorktreeCommit {
	committed: boolean;
	/**
	 * Why Git refused to stage or commit the work (a signing key it cannot use, a locked index), in Git's own words, or
	 * null. The work then lies uncommitted in the worktree, and the rest of this record names what the commit would
	 * have left out, so a later landing takes the same files.
	 */
	refused: string | null;
	/** Files still untracked after the host commit, top-relative and sorted, excluding runtime state. */
	leftUncommitted: string[];
	/** Authored files the repository's ignore rules kept out of the commit; see `ignoredAuthoredPaths`. */
	ignoredAuthored: string[];
	/** The commit and stamps from that same post-commit listing, for guarded cleanup. */
	accounted: TaskWorktreePreview;
	/** With `mergeRoots`: what changed outside them and stays uncommitted, top-relative and sorted. */
	outsideRoots: string[];
}

/** What a person reads when {@link WorktreeCommit.refused} is set: where the work lies and what lands it afterwards. */
export function commitRefusalText(path: string, refused: string, branch: string): string {
	return `Git refused to commit the work: ${refused}; it lies uncommitted in ${path}, and once Git can commit there (or you committed it there yourself), \`pancode fleet land ${branch} --yes\` lands it`;
}

/** How many left-out paths a receipt names; the count still covers all of them. */
export const LEFT_UNCOMMITTED_LIST_LIMIT = 20;

const GIT_PATHSPEC_BATCH = 256;
const UNTRACKED_ARGS = ["ls-files", "--others", "--exclude-standard", "-z"];

export function untrackedPaths(path: string): string[] {
	return nullDelimitedPaths(gitBytes(path, UNTRACKED_ARGS, WORKTREE_DIFF_LIMIT));
}

/** The reports a coverage run writes anew each time. Only for ignored paths: a source folder can have the same name. */
const COVERAGE_REPORT = /(?:^|\/)(?:coverage|htmlcov|\.nyc_output)\//u;

/** A cache or report a check leaves, or a generated tree PanCode lets nobody write into by hand and links into worktrees itself. */
function derivedPath(entry: string): boolean {
	return (
		DERIVED_CACHE.test(entry) ||
		COVERAGE_REPORT.test(entry) ||
		BUILD_OUTPUT_PATHS.some((tree) => `/${entry}`.includes(`/${tree}`))
	);
}

/** The files Git ignores in the worktree at `path` that are no cache and no build tree; a folder of many by its name. */
function ignoredPaths(path: string): string[] {
	const list = (...args: string[]) =>
		nullDelimitedPaths(gitBytes(path, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", ...args])).filter(
			(entry) => !derivedPath(entry),
		);
	const entries = list("--directory");
	if (entries.length === 0 || entries.length > LEFT_UNCOMMITTED_LIST_LIMIT) return entries;
	const files = list("--", ...entries.map((entry) => `:(top,literal)${entry}`));
	return files.length > LEFT_UNCOMMITTED_LIST_LIMIT ? entries : files;
}

/**
 * Files of a run that git never lists, so no host commit takes them: the
 * repository ignores them, or they sit in a submodule's folder. They are never
 * forced into history and never copied into the checkout, so they live only in
 * the worktree, which must outlive the landing. Every file Git ignores counts,
 * because a shell command leaves no write record, except in the caches, coverage
 * reports and build trees that would keep every worktree of a project that has
 * them; a file the run wrote there by a mutation call (`authoredPaths`) counts as well.
 */
export function ignoredAuthoredPaths(
	path: string,
	authoredPaths: Iterable<string> | null,
	excludedPaths: ReadonlyArray<string> = [],
): string[] {
	const excluded = new Set(excludedPaths);
	const ignored = ignoredPaths(path);
	const named = (entry: string) => ignored.some((dir) => entry === dir || (dir.endsWith("/") && entry.startsWith(dir)));
	const authored = [...worktreeRelativePaths(path, authoredPaths ?? [])].filter(
		(entry) => !named(entry) && lstatSync(join(path, entry), { throwIfNoEntry: false })?.isDirectory() === false,
	);
	const listed = new Set<string>();
	for (let index = 0; index < authored.length; index += GIT_PATHSPEC_BATCH) {
		const batch = authored.slice(index, index + GIT_PATHSPEC_BATCH);
		for (const entry of nullDelimitedPaths(
			gitBytes(path, [
				"ls-files",
				"--cached",
				"--others",
				"--exclude-standard",
				"-z",
				"--",
				...batch.map((entry) => `:(top,literal)${entry}`),
			]),
		))
			listed.add(entry);
	}
	return [...ignored.map((entry) => entry.replace(/\/$/u, "")), ...authored.filter((entry) => !listed.has(entry))]
		.filter((entry) => !excluded.has(entry))
		.sort();
}

/** Top-relative POSIX spellings of the absolute `paths` that sit inside the worktree at `path`. */
function worktreeRelativePaths(path: string, paths: Iterable<string>): Set<string> {
	const roots = new Set([resolve(path)]);
	try {
		roots.add(realpathSync(path));
	} catch {
		// A worktree that cannot be canonicalized is matched by its given spelling only.
	}
	const inside = new Set<string>();
	for (const candidate of paths) {
		for (const root of roots) {
			const rel = relative(root, resolve(candidate));
			if (rel.length === 0 || relativePathEscapes(rel)) continue;
			inside.add(rel.split(sep).join("/"));
		}
	}
	return inside;
}

/**
 * Commit a worker's worktree as the host. The commit takes changes to tracked
 * files, whatever the worker staged through the git capability, and the
 * untracked files in `authoredPaths`, which are the host-observed targets of the
 * run's own successful mutation calls. Every other new file is a byproduct
 * (`__pycache__`, object files, build outputs) that the worker never chose to
 * ship, so it stays out and is reported instead: committed, it lands beside the
 * fix and collides with the destination's own untracked copies at merge.
 *
 * `authoredPaths: null` means the host holds no complete write record for the
 * run, so it cannot tell an authored file from a byproduct and takes every
 * untracked file.
 *
 * Git refusing is an answer, not a throw: `refused` carries it, and every caller says it and keeps the worktree.
 *
 * The index and work tree writes run off the event loop (a fresh worktree's `git add -u` rehashes every file) but in
 * one awaited sequence: callers never run two of these against one worktree at once.
 */
export async function commitWorktreePath(
	path: string,
	identity: string,
	message: string,
	scope: {
		authoredPaths: Iterable<string> | null;
		excludedPaths?: ReadonlyArray<string>;
		/**
		 * Absolute write boundaries the commit is limited to (fleet M7): changes outside them stay in the worktree,
		 * uncommitted. Absent, or a root that is the worktree itself, takes the whole tree.
		 */
		mergeRoots?: ReadonlyArray<string>;
		/** Recipe id of the agent that materially authored this worktree's changes, when known. */
		agentId?: string;
	},
): Promise<WorktreeCommit> {
	const excludedPaths = scope.excludedPaths ?? [];
	const authoredPaths = scope.authoredPaths === null ? null : [...scope.authoredPaths];
	const roots = mergeRootSpecs(path, scope.mergeRoots);
	const inRoots = (entry: string): boolean =>
		roots === null || roots.some((root) => entry === root || entry.startsWith(`${root}/`));
	let committed = false;
	let refused: string | null = roots?.length === 0 ? "no declared write root is inside this worktree" : null;
	const unlessRefused = async (step: () => Promise<void>): Promise<void> => {
		if (refused !== null) return;
		try {
			await step();
		} catch (error) {
			refused = gitFailureReason(error, error instanceof Error ? error.message : String(error));
		}
	};
	await unlessRefused(async () => {
		// Runtime state can already be staged by a worker. Reset only these exact
		// index entries, leaving their working files and every authored path intact.
		if (excludedPaths.length > 0) {
			await gitAsync(path, ["reset", "-q", "HEAD", "--", ...excludedPaths.map((entry) => `:(top,literal)${entry}`)]);
		}
		// A worker may have staged a path outside its roots; only the roots merge back, so it leaves the index.
		if (roots !== null)
			await gitAsync(path, ["reset", "-q", "HEAD", "--", ".", ...roots.map((root) => `:(top,exclude,literal)${root}`)]);
		// Git 2.53 rejects unmatched `add -u` pathspecs, including "." in a new-files-only tree.
		// No pathspec updates the whole index. For bounded writes select actual tracked edits first:
		// an empty selection must never turn into an unrestricted add.
		if (roots === null && excludedPaths.length === 0) {
			await gitAsync(path, ["add", "-u"]);
			return;
		}
		const modified = await gitBytesAsync(
			path,
			[
				"ls-files",
				"--modified",
				"-z",
				"--",
				...(roots ?? []).map((root) => `:(top,literal)${root}`),
				...excludedPaths.map((entry) => `:(top,exclude,literal)${entry}`),
			],
			WORKTREE_DIFF_LIMIT,
		);
		if (modified.length > 0)
			await gitBytesAsync(path, ["--literal-pathspecs", "add", "-u", "--pathspec-from-file=-", "--pathspec-file-nul"], {
				input: modified,
			});
	});
	const excluded = new Set(excludedPaths);
	const untracked = untrackedPaths(path).filter((entry) => !excluded.has(entry));
	const authored = authoredPaths === null ? new Set(untracked) : worktreeRelativePaths(path, authoredPaths);
	const take = untracked.filter((entry) => authored.has(entry) && inRoots(entry));
	await unlessRefused(async () => {
		for (let index = 0; index < take.length; index += GIT_PATHSPEC_BATCH) {
			const batch = take.slice(index, index + GIT_PATHSPEC_BATCH);
			await gitAsync(path, ["add", "--", ...batch.map((entry) => `:(top,literal)${entry}`)]);
		}
		const staged = await gitAsync(path, ["diff", "--cached", "--quiet"]).then(
			() => false,
			(error: unknown) => {
				if ((error as { status?: number }).status === 1) return true;
				throw error;
			},
		);
		if (staged) {
			const { authorship, message: attributed } = landCommitAttribution(
				path,
				message,
				scope.agentId === undefined ? {} : { agentId: scope.agentId },
			);
			await gitAsync(
				path,
				[...hostCommitIdentity(path, identity), "commit", "--quiet", "-m", attributed, "--no-verify"],
				authorship === null ? {} : { env: { ...withoutRepositoryEnv(), ...authorship.env } },
			);
			committed = true;
		}
	});
	// After a refusal a file the commit meant to take can still be untracked, or tracked and changed: it is not left out.
	const taken = new Set(take);
	const [commit, remaining, tracked] = await Promise.all([
		gitAsync(path, ["rev-parse", "HEAD"]),
		gitBytesAsync(path, UNTRACKED_ARGS, WORKTREE_DIFF_LIMIT),
		roots === null
			? null
			: gitBytesAsync(path, ["diff", "--name-only", "--no-renames", "-z", "HEAD"], WORKTREE_DIFF_LIMIT),
	]);
	const leftUncommitted = nullDelimitedPaths(remaining).filter((entry) => !excluded.has(entry) && !taken.has(entry));
	const ignoredAuthored = ignoredAuthoredPaths(path, authoredPaths, excludedPaths);
	// What the run meant to change outside its roots: tracked edits, and files it authored there. A byproduct
	// (a cache, a build output) stays the leftUncommitted it always was.
	const outsideRoots =
		tracked === null
			? []
			: [
					...new Set([
						...nullDelimitedPaths(tracked).filter((entry) => !inRoots(entry)),
						...leftUncommitted.filter((entry) => authored.has(entry) && !inRoots(entry)),
					]),
				].sort();
	const outside = new Set(outsideRoots);
	// An authored file outside the roots is left out of what cleanup accounted for, so the worktree holding it is
	// kept rather than removed; tracked edits keep it as uncommitted changes already.
	const left = leftUncommitted.filter((entry) => !outside.has(entry));
	const { stamps } = untrackedState(path, left);
	return {
		committed,
		refused,
		leftUncommitted: left,
		ignoredAuthored,
		accounted: {
			commit,
			untracked: stamps,
			...(ignoredAuthored.length > 0 ? { ignored: ignoredAuthored } : {}),
		},
		outsideRoots,
	};
}

/** Top-relative spellings of the roots inside the worktree, or null when a root covers the whole tree. */
function mergeRootSpecs(path: string, mergeRoots: ReadonlyArray<string> | undefined): string[] | null {
	if (mergeRoots === undefined || mergeRoots.length === 0) return null;
	const specs = [
		...worktreeRelativePaths(
			path,
			mergeRoots.map((root) => root.replace(/\/+$/u, "")),
		),
	];
	const whole = mergeRoots.some((root) => {
		const rel = relative(resolve(path), resolve(root));
		return rel.length === 0;
	});
	return whole ? null : specs.sort();
}

export function nullDelimitedPaths(bytes: Buffer): string[] {
	return bytes.toString("utf8").split("\0").filter(Boolean).sort();
}

export const GONE_STAMP = "gone";

/**
 * Each untracked file's inode stamp. ctime moves on every write, rename and
 * chmod and cannot be set back, so an equal stamp means the file did not change.
 * Directory stamps cannot detect edits to descendants, so directories prevent
 * destructive cleanup. Ignored files stay out, as they do from every host commit.
 */
export function untrackedState(
	path: string,
	paths = untrackedPaths(path),
): { stamps: Map<string, string>; directories: string[] } {
	const stamps = new Map<string, string>();
	const directories: string[] = [];
	for (const entry of paths) {
		let stamp = GONE_STAMP;
		try {
			const stat = lstatSync(join(path, entry), { bigint: true });
			if (stat.isDirectory()) directories.push(entry);
			stamp = `${stat.mode}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
		} catch (error) {
			// Only a vanished file is safe to omit from destructive cleanup.
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		stamps.set(entry, stamp);
	}
	return { stamps, directories };
}
