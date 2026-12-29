// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { gitExecFileSync } from "../../core/internal-git-run.js";
import { jsPackageManagerOf } from "../../core/js-toolchain.js";
import { relativePathEscapes } from "../../core/path-containment.js";
import { CMD_LINE_MAX, win32Program } from "../../core/self-update.js";
import { isTestFilePath } from "../../core/test-paths.js";
import { isVerificationScriptName, isWriteCapableScriptName } from "../../core/verification-scripts.js";
import { parsePackageJson } from "../safety/index.js";
import type { DispatchRequest } from "./contract.js";
import { taskWorktreeManifestsChanged } from "./worktree/task-worktree-dependencies.js";

export type ResolvedCheck = NonNullable<DispatchRequest["resolvedVerification"]>[number];

/** A plain invocation, never a narrowed script, arbitrary package command, or runner with injected flags. */
export function nodeTestCommand(argv: readonly string[]): boolean {
	const [program, verb, script] = argv;
	if (program === "node") return verb === "--test" && argv.length === 2;
	if (program !== "npm" && program !== "pnpm" && program !== "yarn") return false;
	if (verb === "test") return argv.length === 2;
	return (
		verb === "run" &&
		argv.length === 3 &&
		!!script &&
		/^[\w:.-]+$/u.test(script) &&
		isVerificationScriptName(script) &&
		!isWriteCapableScriptName(script)
	);
}

const NODE_TEST_NAME = /(?:^|\/)(?:test(?:[-_][^/]*)?|[^/]+[-_]test)\.[cm]?[jt]s$/iu;

export interface WorkerTestSelection {
	files: readonly string[];
	worktree: { path: string; base: string };
}

/** Check both sides after the slot wait. A symlink in either checkout could name a different test, or escape it. */
export function confinedTestSelection(check: ResolvedCheck, { files, worktree }: WorkerTestSelection): boolean {
	try {
		const root = realpathSync(worktree.path);
		const cwd = realpathSync(check.cwd);
		if (relativePathEscapes(relative(root, cwd))) return false;
		if (check.argv[0] === "npm") {
			// Only an unadorned Node test script forwards these operands as test paths.
			const pkg = parsePackageJson(join(cwd, "package.json"), root);
			if (!pkg.ok || pkg.scripts.test !== "node --test" || pkg.scripts.pretest || pkg.scripts.posttest) return false;
		}
		const names = new Set<string>();
		for (const file of files) {
			const absolute = resolve(cwd, file);
			const name = relative(root, absolute).split(sep).join("/");
			if (relativePathEscapes(name) || (!isTestFilePath(name) && !NODE_TEST_NAME.test(name))) return false;
			if (realpathSync(absolute) !== absolute || !statSync(absolute).isFile()) return false;
			names.add(name);
		}
		if (!names.size) return false;
		const listed = gitExecFileSync(["-C", root, "--literal-pathspecs", "ls-tree", "-z", worktree.base, "--", ...names], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 5000,
		});
		for (const entry of listed.split("\0")) {
			if (/^100(?:644|755) blob [0-9a-f]+\t/u.test(entry)) names.delete(entry.slice(entry.indexOf("\t") + 1));
		}
		return names.size === 0;
	} catch {
		// Missing files and an unreadable base do not prove the requested selection.
		return false;
	}
}

export function comparableTestTree(worktree: { path: string; base: string }): boolean {
	const changed = taskChangedPaths(worktree, true);
	if (!changed?.length || taskWorktreeManifestsChanged(worktree)) return false;
	return !changed.some((file) => {
		const path = relative(worktree.path, file).replaceAll("\\", "/");
		return (
			isTestFilePath(path) ||
			NODE_TEST_NAME.test(path) ||
			/(?:^|\/)(?:test[^/]*\.py|conftest\.py|\.?pytest\.(?:ini|toml)|pyproject\.toml|setup\.cfg|tox\.ini|(?:pytest|unittest)(?:\.py|\/.+))$/u.test(
				path,
			) ||
			/(?:^|\/)(?:tests?|__tests__|specs?|__snapshots__)\//iu.test(path) ||
			/(?:^|\/)(?:.*\.snap|(?:jest|vitest|mocha|playwright|vite|node(?:\.test)?)\.config\.[^/]+|\.mocharc[^/]*|tsconfig[^/]*\.json|\.yarnrc[^/]*|\.npmrc|package(?:-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|\.pancode\/verifiers\.yaml)$/iu.test(
				path,
			)
		);
	});
}

/**
 * Per-task scoping of lint and format checks.
 *
 * A declared command check is a lint or format check when its command runs a
 * known file-taking linter or formatter (biome, eslint, prettier, ruff, black,
 * stylelint) directly, through `npx`/`bunx`, or through `pnpm|npm|yarn exec`;
 * or when it is exactly `<npm|pnpm|yarn|bun> run <script>` and the
 * package.json script is a single such command with no shell operators,
 * quoting or globs (`biome check .`, not `biome check . && tsc`). The declared
 * id is not used: a name says nothing about how the command takes paths.
 *
 * For a task with a task worktree, such a check runs on the files the task
 * changed relative to its base commit (`git diff <base>` plus untracked files),
 * limited to those under the check's cwd: bare `.` path arguments are dropped
 * and each changed file is appended as `./<path>` (biome also gets
 * `--no-errors-on-unmatched`). A list longer than a command line takes leaves the
 * check whole, as its reported argv shows. A task that changed no such file passes
 * the check without running it. Every other check, typecheck included, runs whole-repo as
 * declared, and a whole-repo check takes the machine's verification slot (see
 * src/domains/dispatch/verification-slot.ts) while a scoped one does not.
 */
const LINT_FORMAT_TOOLS = new Set(["biome", "eslint", "prettier", "ruff", "black", "stylelint"]);

const SCRIPT_UNSAFE_RE = /[&|;<>`$()'"\\\n*?{}]/u;

const SCOPED_PATHS_MAX = 1_000;

/** Scoped checks whose task changed no file under them; they pass without running. */
export const nothingChanged = new WeakSet<ResolvedCheck>();

/** Checks narrowed to a task's changed files; they run without the verification slot. */
export const scopedToTask = new WeakSet<ResolvedCheck>();

/** Index of the linter or formatter in `argv`, or -1. */
function lintFormatToolIndex(argv: ReadonlyArray<string>): number {
	const head = basename(argv[0] ?? "");
	let index = 0;
	if (head === "npx" || head === "bunx") index = 1;
	else if ((head === "pnpm" || head === "npm" || head === "yarn") && argv[1] === "exec") index = 2;
	while (index > 0 && argv[index]?.startsWith("-") === true) index += 1;
	const tool = argv[index];
	return tool !== undefined && LINT_FORMAT_TOOLS.has(basename(tool)) ? index : -1;
}

/** The command a lint or format check runs when it can take paths, or null when it is not one. */
export function lintFormatScopeArgv(check: Pick<ResolvedCheck, "argv" | "cwd" | "kind">): string[] | null {
	if (check.kind !== undefined && check.kind !== "command") return null;
	if (lintFormatToolIndex(check.argv) >= 0) return [...check.argv];
	const [runner = "", verb, name, ...rest] = check.argv;
	const manager = jsPackageManagerOf(check.argv);
	if (manager === null || verb !== "run" || name === undefined || rest.length > 0) return null;
	const command = lintScriptSegments(check.cwd, name)?.[0];
	if (command === undefined) return null;
	// Yarn 1's `exec` drops the command's flags and paths; `run` reaches an installed binary in Yarn and Bun alike, unless
	// a script has the tool's name, which could then write files.
	const runs = manager === "yarn" || manager === "bun";
	if (runs && packageScripts(check.cwd)[command[0] ?? ""] !== undefined) return null;
	return [runner, ...(runs ? ["run"] : manager === "npm" ? ["exec", "--"] : ["exec"]), ...command];
}

function packageScripts(cwd: string): Record<string, unknown> {
	try {
		const manifest = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { scripts?: Record<string, unknown> };
		return manifest.scripts ?? {};
	} catch {
		return {};
	}
}

/**
 * A package script's `&&`-joined commands as token lists when its first command
 * runs a known linter or formatter, else null. `biome check . && node --import
 * tsx scripts/ci/check-hygiene.ts` yields the Biome run and the hygiene check.
 */
function lintScriptSegments(cwd: string, name: string): string[][] | null {
	const script = packageScripts(cwd)[name];
	if (typeof script !== "string") return null;
	const parts = script.split("&&").map((part) => part.trim());
	if (parts.some((part) => part === "" || SCRIPT_UNSAFE_RE.test(part))) return null;
	const segments = parts.map((part) => part.split(/\s+/u));
	if (!LINT_FORMAT_TOOLS.has(segments[0]?.[0] ?? "")) return null;
	return segments;
}

/**
 * The whole-repo commands a package lint script runs after its linter, such
 * as the repository hygiene check, as checks of their own. Scoping narrows the
 * linter to the task's files; these still run on the whole task worktree and
 * are compared with the base like any whole-repo check.
 */
export function lintScriptFollowUpChecks(check: ResolvedCheck): ResolvedCheck[] {
	if (check.kind !== undefined && check.kind !== "command") return [];
	const [, verb, name, ...rest] = check.argv;
	if (jsPackageManagerOf(check.argv) === null || verb !== "run" || name === undefined || rest.length > 0) return [];
	const segments = lintScriptSegments(check.cwd, name);
	return (segments ?? []).slice(1).map((argv) => ({ ...check, check: `${check.check}: ${argv.join(" ")}`, argv }));
}

/** Absolute paths of the files a task worktree changed against its base, or null when Git cannot say. */
function taskChangedPaths(worktree: { path: string; base: string }, includeDeleted = false): string[] | null {
	const git = (args: string[]) =>
		gitExecFileSync(["-C", worktree.path, ...args], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 30_000,
			maxBuffer: 16 * 1024 * 1024,
		});
	try {
		const names = [
			...git(["diff", "--name-only", "--no-renames", "-z", worktree.base, "--"]).split("\0"),
			...git(["ls-files", "--others", "--exclude-standard", "-z"]).split("\0"),
		];
		const paths = new Set<string>();
		for (const name of names) {
			if (name === "") continue;
			const path = resolve(worktree.path, name);
			// A deleted file has nothing left to lint.
			if (includeDeleted || statSync(path, { throwIfNoEntry: false })?.isFile() === true) paths.add(path);
		}
		return [...paths].sort();
	} catch {
		return null;
	}
}

/**
 * Whether the system starts a command with these arguments. A Windows program takes 32767 characters, a `.cmd` 8191,
 * and npm passes its arguments on through cmd a second time, with `^^^` before each character cmd would read.
 */
function commandLineFits(argv: ReadonlyArray<string>, cwd: string): boolean {
	if (process.platform !== "win32") return true;
	if (!/\.(?:cmd|bat)$/iu.test(win32Program(argv[0] ?? "", cwd, process.env) ?? ""))
		return argv.join(" ").length + 4 * argv.length < 32_000;
	const read = /[\s!%^&()<>|"]/gu;
	const words = argv.map((arg) => (arg.search(read) < 0 ? arg : `"${arg}"`.replace(read, "^^^$&")));
	return cwd.length + words.join(" ").length < CMD_LINE_MAX;
}

/** The check to run for this task: a lint or format check narrowed to `changed`, else the check as declared. */
function scopeCheckToTask(check: ResolvedCheck, changed: ReadonlyArray<string> | null): ResolvedCheck {
	if (changed === null) return check;
	const argv = lintFormatScopeArgv(check);
	if (argv === null) return check;
	const inside = changed.flatMap((path) => {
		const rel = relative(check.cwd, path);
		return rel === "" || relativePathEscapes(rel) ? [] : [`./${rel}`];
	});
	if (inside.length > SCOPED_PATHS_MAX) return check;
	if (inside.length === 0) {
		const scoped = { ...check, argv: [...check.argv] };
		nothingChanged.add(scoped);
		return scoped;
	}
	const toolIndex = argv.findIndex((arg) => LINT_FORMAT_TOOLS.has(basename(arg)));
	const scopedArgv = argv.filter((arg, index) => index <= toolIndex || (arg !== "." && arg !== "./"));
	if (basename(argv[toolIndex] ?? "") === "biome" && !scopedArgv.includes("--no-errors-on-unmatched"))
		scopedArgv.push("--no-errors-on-unmatched");
	const scoped = { ...check, argv: [...scopedArgv, ...inside] };
	if (!commandLineFits(scoped.argv, check.cwd)) return check;
	scopedToTask.add(scoped);
	return scoped;
}

/** A request's declared checks as this task runs them; see {@link scopeCheckToTask}. */
export function taskChecks(request: Pick<DispatchRequest, "resolvedVerification" | "taskWorktree">): ResolvedCheck[] {
	const checks = request.resolvedVerification ?? [];
	const worktree = request.taskWorktree;
	if (worktree === undefined || !checks.some((check) => lintFormatScopeArgv(check) !== null)) return [...checks];
	// Scoping and the follow-up steps come from the worktree's package scripts, which the
	// worker can edit; once a manifest or package-manager config differs from the base,
	// every check runs exactly as declared.
	if (taskWorktreeManifestsChanged(worktree)) return [...checks];
	const changed = taskChangedPaths(worktree);
	return checks.flatMap((check) => {
		const scoped = scopeCheckToTask(check, changed);
		return scoped === check ? [check] : [scoped, ...lintScriptFollowUpChecks(check)];
	});
}
