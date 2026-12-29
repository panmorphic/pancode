// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, lstatSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { gitCommitAttributionEnabled, landCommitAttribution } from "../../../core/git-commit-attribution.js";
import { withoutRepositoryEnv } from "../../../core/internal-git.js";
import type { LandingReceipt } from "../../../core/telemetry/run-schemas.js";
import {
	captureWikiLandingAfter,
	captureWikiLandingBefore,
	scheduleWikiLandingOffer,
	type WikiLandingCapture,
	type WikiLandingExpected,
} from "../../context/index.js";
import type { TaskWorktree } from "./task-worktree.js";
import { checkTaskWorktreeHead } from "./task-worktree-ownership.js";
import { WORKTREE_DESTINATION_BUSY } from "./task-worktree-reasons.js";
import { hostCommitIdentity, nullDelimitedPaths } from "./worktree-commit.js";
import { git, gitBytes, gitErrorOutput, gitFailureReason, WORKTREE_DIFF_LIMIT } from "./worktree-git.js";

/** Git refuses local edits before checkout. An unknown failure is not evidence it began writing either. */
function checkoutWriteFailed(error: unknown): boolean {
	const diagnostic =
		gitErrorOutput(error, "stderr") ||
		(error instanceof Error ? error.message.replace(/^SSH (?:work return \(ff-only-merge\)|change return): /u, "") : "");
	return /(?:^|\n)(?:error|fatal): (?:unable to (?:create|write|unlink) (?:old |new )?file |cannot create directory at |unable to unlink old ')/u.test(
		diagnostic,
	);
}

function onDisk(path: string): boolean {
	// A dangling symlink is the operator's too. Only absence counts, not a failed inspection.
	return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

/** A clean diff can hide filter conversions, file modes and symlinks. Require the exact incoming blob on disk. */
function matchesCheckoutWrite(top: string, entry: string, target: string): boolean {
	const path = join(top, entry);
	const before = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	if (!before?.isFile() || before.nlink !== 1n || realpathSync(dirname(path)) !== dirname(path)) return false;
	const mode = (before.mode & 0o7777n).toString(8);
	if (mode !== "644" && mode !== "755") return false;
	const oid = git(top, ["hash-object", "--no-filters", "--", entry]);
	const tree = git(top, ["ls-tree", "-z", target, "--", `:(literal)${entry}`]);
	if (tree !== `100${mode} blob ${oid}\t${entry}\0`) return false;
	const after = lstatSync(path, { bigint: true });
	return before.ino === after.ino && before.dev === after.dev && before.ctimeNs === after.ctimeNs;
}

/**
 * Git checks every path of a merge before it writes one, but a write that then fails (a folder the operator may not
 * write, a full disk) stops it halfway: HEAD stays, and the files it had replaced read as the operator's own edits,
 * which every later landing refuses over. A path changing after this snapshot alone proves nothing: another
 * writer may have arrived before Git. Preserve anything we cannot attribute to an interrupted checkout.
 */
function prepareCheckoutMerge(top: string, head: string, ref: string, target: string, options: string[]) {
	const args = [
		"merge",
		// An autostash merges over the operator's WIP, exits 0 and leaves the restore conflicted; refuse instead.
		"--no-autostash",
		"--no-overwrite-ignore",
		"--no-squash",
		"--commit",
		"--no-edit",
		"--no-verify",
		...options,
		target,
	];
	const changed = (range: string): string[] =>
		nullDelimitedPaths(gitBytes(top, ["diff", "--name-only", "--no-renames", "-z", range], WORKTREE_DIFF_LIMIT));
	const edited = new Set(changed(head));
	const incoming = changed(`${head}...${target}`).filter((entry) => !edited.has(entry));
	const absent = new Set(incoming.filter((entry) => !onDisk(join(top, entry))));
	const remaining = (): string[] => {
		const dirty = new Set(changed(head));
		return incoming.filter((entry) => dirty.has(entry) || (absent.has(entry) && onDisk(join(top, entry))));
	};
	const undo = (error: unknown) => {
		try {
			if (git(top, ["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"]) !== `${head}\n${ref}`)
				return `HEAD changed; preserved the checkout in ${top}`;
			let left = remaining();
			if (left.length && checkoutWriteFailed(error)) {
				// A partial checkout leaves the old index. Never restore from a different or newly staged index.
				git(top, ["diff", "--cached", "--quiet", head]);
				for (const entry of left) {
					if (!matchesCheckoutWrite(top, entry, target)) continue;
					// Never remove a directory: other writers may have added siblings under it.
					if (absent.has(entry)) unlinkSync(join(top, entry));
					else git(top, ["checkout-index", "-f", "--", entry]);
				}
				left = remaining();
			}
			if (left.length === 0) return "";
			return `preserved changes in ${top}: ${left.slice(0, 10).join(", ")}${left.length > 10 ? ` and ${left.length - 10} more` : ""}; inspect before retrying`;
		} catch {
			return `could not verify the interrupted checkout in ${top}; preserved remaining changes for inspection`;
		}
	};
	return { args, undo };
}

/**
 * Both SSH transports return into the owned task tree, never the operator's checkout.
 * Leave the final landing, wiki notification and receipt to the normal task merge.
 */
export async function fastForwardReturnedWork(
	worktree: TaskWorktree,
	target: string,
	run: (cwd: string, args: string[]) => Promise<string>,
): Promise<void> {
	const head = checkTaskWorktreeHead(worktree);
	if (!head.ok) throw new Error(head.detail);
	if (head.commit !== (worktree.startCommit ?? worktree.base))
		throw new Error("SSH work return: task branch moved before import; preserved");
	const busy = gitOperationInProgress(git(worktree.path, ["rev-parse", "--absolute-git-dir"]));
	if (busy !== null) throw new Error(`SSH work return: a ${busy} is in progress; preserved`);
	const { args, undo } = prepareCheckoutMerge(worktree.path, head.commit, `refs/heads/${worktree.branch}`, target, [
		"--ff-only",
	]);
	try {
		await run(worktree.path, args);
	} catch (error) {
		const left = undo(error);
		if (left) throw new Error(`${error instanceof Error ? error.message : String(error)}; ${left}`);
		throw error;
	}
}

/**
 * The receipt of a landing that moved the destination from `before` to `landed`, the same commit when nothing merged.
 * Undefined when Git cannot say: the destination has already moved, so an unreadable receipt never fails the landing.
 */
export function landingReceipt(
	root: string,
	source: string,
	before: string,
	landed: string,
): LandingReceipt | undefined {
	try {
		const [from, after, treeBefore, tree] = git(root, [
			"rev-parse",
			before,
			landed,
			`${before}^{tree}`,
			`${landed}^{tree}`,
		]).split("\n");
		if (!from || !after || !tree) return undefined;
		return { version: 1, source, before: from, after, tree, changed: treeBefore !== tree };
	} catch {
		return undefined;
	}
}

type MergeResult =
	| { ok: true; landing?: LandingReceipt; wikiLanding?: WikiLandingCapture }
	| { ok: false; reason: string; code?: typeof WORKTREE_DESTINATION_BUSY };

export function mergeWorktreeBranch(
	root: string,
	branch: string,
	identity: string,
	/** Merge commit message; git's default names `branch`, which reads badly when it is a commit id. */
	message?: string,
	/** Recipe id of the agent that materially authored the merged branch, when known. */
	agentId?: string,
	destination?: string,
): MergeResult {
	const { authorship, message: attributed } = landCommitAttribution(
		root,
		message ?? `Merge branch '${branch}'`,
		agentId === undefined ? {} : { agentId },
	);
	const mergeMessage = gitCommitAttributionEnabled() ? attributed : message;
	return landWorktreeCommit(root, branch, {
		kind: "merge",
		config: hostCommitIdentity(root, identity),
		env: authorship?.env ?? {},
		message: mergeMessage,
		destination,
	});
}

type LandingOperation =
	| {
			kind: "merge";
			config: string[];
			env: NodeJS.ProcessEnv;
			message: string | undefined;
			destination: string | undefined;
	  }
	| {
			kind: "planned";
			destination: string;
			destinationHead: string;
			source: string;
			expected: WikiLandingExpected;
			deferWikiOffer: boolean;
			alreadyLanded: boolean;
	  };

/** One checkout mutation for a task, competition winner or precomputed fleet landing. */
export function landWorktreeCommit(root: string, target: string, operation: LandingOperation): MergeResult {
	let mergeAttempted = false;
	let targetCommit: string | undefined;
	let mergeHeadPath: string | undefined;
	let undo: ((error: unknown) => string) | undefined;
	// Conflict-path reporting parses Git diagnostics, so merge subprocesses need a stable locale.
	const planned = operation.kind === "planned";
	const mergeEnv = { ...withoutRepositoryEnv(), ...(planned ? {} : operation.env), LC_ALL: "C", LANGUAGE: "" };
	try {
		const [gitDir, top, commit, extra] = git(root, [
			"rev-parse",
			"--absolute-git-dir",
			"--show-toplevel",
			"--verify",
			"--end-of-options",
			`${target}^{commit}`,
		]).split(/\r?\n/u);
		if (!gitDir || !top || !commit || extra !== undefined) throw new Error("ambiguous landing checkout");
		targetCommit = commit;
		mergeHeadPath = join(gitDir, "MERGE_HEAD");
		// A task must not interrupt the operator's partially completed Git operation.
		const busy = gitOperationInProgress(gitDir);
		if (busy !== null) {
			return {
				ok: false,
				code: WORKTREE_DESTINATION_BUSY,
				reason: `Cannot merge: a ${busy} is already in progress in the destination checkout.`,
			};
		}
		const landingBefore = captureWikiLandingBefore(root);
		// The wiki capture is null on a detached HEAD, which a merge still moves.
		const [headBefore, ref] = landingBefore
			? [landingBefore.before, landingBefore.ref]
			: git(root, ["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"]).split(/\r?\n/u);
		if (!headBefore || !ref) throw new Error("unreadable landing destination");
		const destination = ref === "HEAD" ? "detached HEAD" : ref.replace(/^refs\/heads\//u, "");
		if (
			(operation.destination !== undefined && destination !== operation.destination) ||
			(planned && headBefore !== operation.destinationHead)
		)
			return { ok: false, reason: `${operation.destination} moved since it was planned; plan again` };
		// A no-op can still release the task branch, so it needs the same destination guard.
		if (planned && operation.alreadyLanded) {
			const landing = landingReceipt(root, operation.source, headBefore, headBefore);
			return { ok: true, ...(landing !== undefined ? { landing } : {}) };
		}
		const prepared = prepareCheckoutMerge(
			top,
			headBefore,
			ref,
			targetCommit,
			planned ? ["--ff-only", "--quiet"] : operation.message !== undefined ? ["-m", operation.message] : [],
		);
		undo = prepared.undo;
		mergeAttempted = true;
		git(root, planned ? prepared.args : [...operation.config, ...prepared.args], { env: mergeEnv });
		const expected: WikiLandingExpected = planned ? operation.expected : { kind: "ff-or-merge", target: targetCommit };
		const wikiLanding = captureWikiLandingAfter(root, landingBefore, expected);
		if (!planned || !operation.deferWikiOffer) scheduleWikiLandingOffer(wikiLanding);
		const landing = landingReceipt(root, planned ? operation.source : targetCommit, headBefore, "HEAD");
		return { ok: true, ...(landing !== undefined ? { landing } : {}), ...(wikiLanding ? { wikiLanding } : {}) };
	} catch (error) {
		const stdout = gitErrorOutput(error, "stdout");
		const conflictLines = stdout.split(/\r?\n/).filter((line) => line.startsWith("CONFLICT "));
		const status = error !== null && typeof error === "object" && "status" in error ? error.status : undefined;
		const reportsConflict = mergeAttempted && status === 1 && conflictLines.length > 0;
		let mergeLeftInProgress = false;
		// Exit 128 refuses an operator's merge, including a same-oid merge with unresolved index entries.
		// Only exit 1 can own cleanup, and the pin protects a branch moved before Git runs.
		if (mergeAttempted && targetCommit !== undefined && mergeHeadPath !== undefined) {
			try {
				if (existsSync(mergeHeadPath)) {
					if (planned || status === 128) {
						return {
							ok: false,
							code: WORKTREE_DESTINATION_BUSY,
							reason: gitFailureReason(error, "Cannot merge: a merge is already in progress in the destination checkout."),
						};
					}
					if (status === 1 && readFileSync(mergeHeadPath, "utf8").trim() === targetCommit) {
						git(root, ["merge", "--abort"], { env: mergeEnv });
					} else {
						mergeLeftInProgress = true;
					}
				}
			} catch {
				return {
					ok: false,
					reason: `Git left this task merge in progress; run git merge --abort in ${root}`,
				};
			}
		}
		const left = mergeLeftInProgress ? "" : (undo?.(error) ?? "");
		const reason = reportsConflict
			? `Merge conflict: ${conflictLines.join(" ")}`
			: gitFailureReason(error, error instanceof Error ? error.message : "Git could not merge the branch.");
		return {
			ok: false,
			reason: `${reason}${mergeLeftInProgress ? ` ; this task merge was left in progress; run git merge --abort in ${root}` : left.length > 0 ? `; ${left}` : ""}`,
		};
	}
}

/** The Git operation an operator left in progress in `gitDir`, or null when none is. */
export function gitOperationInProgress(gitDir: string): string | null {
	for (const [marker, operation] of [
		["MERGE_HEAD", "merge"],
		["CHERRY_PICK_HEAD", "cherry-pick"],
		["REVERT_HEAD", "revert"],
		["rebase-merge", "rebase"],
		["rebase-apply", "rebase"],
		["sequencer", "cherry-pick or revert sequence"],
	] as const) {
		if (existsSync(join(gitDir, marker))) return operation;
	}
	return null;
}
