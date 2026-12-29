// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { sha256Hex } from "../../core/hash.js";
import { gitExecFileSync } from "../../core/internal-git-run.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { withStateFileLockSync } from "../../core/state-file-lock.js";
import { DERIVED_CACHE } from "../../core/workspace-files.js";
import { PLAYBOOK_COMMAND_BASE_ENV, type PlaybookCommand } from "../agents/playbook-commands.js";
import { readVerifiedRun } from "../telemetry/run-record.js";
import type { ResolvedCheck } from "./host-verification-scope.js";
import type { RunHostVerificationCheck } from "./types.js";
import { snapshotTree } from "./worktree/task-land.js";
import { captureWorkspaceSnapshot, checkOutputPaths } from "./write-boundary.js";

// Store only a pointer. The sealed run, not the mutable index, owns the check result.
const MEMO_VERSION = 5;

interface MemoEntry {
	key: string;
	runId: string;
	index: number;
}

interface MemoFile {
	version: typeof MEMO_VERSION;
	entries: MemoEntry[];
}

function repositoryRoot(cwd: string): string {
	return gitExecFileSync(["-C", cwd, "rev-parse", "--show-toplevel"], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 30_000,
	}).trim();
}

function listFiles(root: string, ...args: string[]): string {
	return gitExecFileSync(["-C", root, "ls-files", ...args], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 30_000,
		maxBuffer: 64 * 1024 * 1024,
	});
}

/** Untracked files git does not ignore under `root`; undefined when git cannot list them. */
function untrackedPaths(root: string): Set<string> | undefined {
	try {
		const listed = listFiles(root, "--others", "--exclude-standard", "-z");
		return new Set(listed.split("\0").filter((entry) => entry.length > 0));
	} catch {
		return undefined;
	}
}

/** The untracked bytes a check's tree may hash; a workspace snapshot leaves out a file above the same size. */
const MAX_UNTRACKED_BYTES = 16 * 1024 * 1024;

/**
 * The tree id of what a checkout holds, untracked files included, written outside the repository's object store since
 * those may be secrets. Undefined when it could not name what the check read: too many untracked bytes, a file git was
 * told not to compare (assume-unchanged, skip-worktree), or a git failure.
 */
function contentTree(root: string, head: string, untracked: ReadonlySet<string>): string | undefined {
	try {
		if (/^[a-zS] /mu.test(listFiles(root, "-v"))) return undefined;
		const paths = [...untracked].map((path) => join(root, path));
		if (paths.reduce((bytes, path) => bytes + lstatSync(path).size, 0) > MAX_UNTRACKED_BYTES) return undefined;
		return snapshotTree(root, head, paths, true);
	} catch {
		return undefined;
	}
}

/**
 * The checkout a check judged: its root, HEAD, a digest of HEAD plus working-tree content, and how many untracked
 * files it held, which HEAD alone does not name. `withContent` adds the Git tree id of all of it (#105).
 */
export function checkedTree(cwd: string, withContent = false) {
	try {
		const snapshot = captureWorkspaceSnapshot(repositoryRoot(cwd));
		const fingerprint = sha256Hex(
			JSON.stringify({
				head: snapshot.head,
				entries: [...snapshot.entries.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
			}),
		);
		const untracked = untrackedPaths(snapshot.root);
		const content = withContent && untracked ? contentTree(snapshot.root, snapshot.head, untracked) : undefined;
		const tree = {
			root: snapshot.root,
			head: snapshot.head,
			fingerprint,
			...(untracked !== undefined ? { untracked: untracked.size } : {}),
			...(content !== undefined ? { content } : {}),
		};
		return { tree, snapshot, untracked };
	} catch {
		return null;
	}
}

function memoPath(stateDir: string): string {
	return join(stateDir, "dispatch-verification-memo.json");
}

function readMemo(stateDir: string): MemoFile {
	try {
		const parsed = JSON.parse(readFileSync(memoPath(stateDir), "utf8")) as MemoFile;
		if (parsed.version === MEMO_VERSION && Array.isArray(parsed.entries)) {
			parsed.entries = parsed.entries.filter(
				(entry) =>
					typeof entry?.key === "string" &&
					typeof entry.runId === "string" &&
					Number.isSafeInteger(entry.index) &&
					entry.index >= 0,
			);
			return parsed;
		}
	} catch {
		// A damaged cache is a miss. Receipts remain the authoritative evidence.
	}
	return { version: MEMO_VERSION, entries: [] };
}

function writeMemo(stateDir: string, memo: MemoFile): void {
	safeResourceWrite(memoPath(stateDir), JSON.stringify(memo, null, 2), { encoding: "utf8", durable: false });
}

export function storeMemoEntry(stateDir: string, entry: MemoEntry): void {
	const target = memoPath(stateDir);
	withStateFileLockSync(target, () => {
		const memo = readMemo(stateDir);
		memo.entries = [entry, ...memo.entries.filter((candidate) => candidate.key !== entry.key)].slice(0, 512);
		writeMemo(stateDir, memo);
	});
}

/** The repository-relative paths inside `root` that the argv names as a `--flag=path` value. */
function argvOutputPaths(argv: ReadonlyArray<string>, cwd: string, root: string): Set<string> {
	const paths = new Set<string>();
	for (const arg of argv) {
		const value = /^--[\w-]+=(.+)$/u.exec(arg)?.[1];
		if (value === undefined) continue;
		const rel = relative(root, resolve(cwd, value));
		if (rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
			paths.add(rel.split(sep).join("/"));
	}
	return paths;
}

/**
 * Whether every change a passing check made to its checkout is an untracked file that its own argv names as a
 * `--flag=path` value (`--junitxml=report.xml`) or a derived cache. Any other change, a new file included, may be
 * source the verdict never saw, so the pass is stale (#18).
 */
export function checkOnlyWroteOutputs(
	argv: ReadonlyArray<string>,
	cwd: string,
	before: NonNullable<ReturnType<typeof checkedTree>>,
	after: NonNullable<ReturnType<typeof checkedTree>>,
): boolean {
	const named = argvOutputPaths(argv, realpathSync(cwd), before.tree.root);
	const output = (path: string) => after.untracked?.has(path) === true && (named.has(path) || DERIVED_CACHE.test(path));
	const changed = checkOutputPaths(
		before.snapshot,
		after.snapshot,
		(path) => before.untracked?.has(path) === true && output(path),
	);
	return changed?.every(output) === true;
}

export function verificationStepId(index: number, check: string): string {
	return `verification-${index + 1}-${check.replace(/[^a-z0-9._-]/giu, "_")}`;
}

/** Authenticate the requested command against the sealed execution, never against the memo's own fields (D3-2). */
export function readMemoCheck(
	stateDir: string,
	key: string,
	request: ResolvedCheck,
	tree: NonNullable<RunHostVerificationCheck["tree"]>,
): RunHostVerificationCheck | undefined {
	const entry = readMemo(stateDir).entries.find((candidate) => candidate.key === key);
	if (!entry) return undefined;
	let run: ReturnType<typeof readVerifiedRun>;
	try {
		run = readVerifiedRun(stateDir, entry.runId);
	} catch {
		// An entry whose run id is not a safe id names no run.
		return undefined;
	}
	const sealed = run?.result?.state === "resolved" ? run.result.value.hostVerification?.checks : undefined;
	const hit = sealed?.find(
		(candidate) =>
			candidate.check === request.check &&
			candidate.exitCode === 0 &&
			!candidate.memo &&
			candidate.evidenceRunId === null &&
			candidate.notRun === undefined &&
			candidate.report === undefined &&
			candidate.cwd === resolve(request.cwd) &&
			candidate.argv.length === request.argv.length &&
			candidate.argv.every((part, index) => part === request.argv[index]) &&
			candidate.tree?.fingerprint === tree.fingerprint,
	);
	if (!hit) return undefined;
	return {
		check: hit.check,
		argv: [...hit.argv],
		cwd: hit.cwd,
		exitCode: hit.exitCode,
		durationMs: hit.durationMs,
		outputTail: hit.outputTail,
		artifactPath: join(
			stateDir,
			"artifacts",
			entry.runId,
			"verification",
			`${verificationStepId(entry.index, hit.check)}.log`,
		),
		memo: true,
		evidenceRunId: entry.runId,
		tree,
	};
}

export function memoKey(
	command: PlaybookCommand,
	judgment: string,
	fingerprint: string,
	env: NodeJS.ProcessEnv,
): string {
	const names = [...PLAYBOOK_COMMAND_BASE_ENV, ...command.env];
	const values = Object.fromEntries(names.map((name) => [name, env[name] ?? null]));
	return sha256Hex(JSON.stringify({ fingerprint, judgment, env: values }));
}
