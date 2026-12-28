// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * Tracks who wrote files in this session (this agent, a dispatched worker, or an opaque shell command) and resolves
 * which files a check call executes — through wrappers (`bash -c`, `eval`, `uv run`, `npx`), package scripts
 * (`npm test`, `npm run <added>`), makefiles, test runners (`node --test`, `pytest`, `vitest`, ...), stdin/pipe
 * feeds, and renamed/copied scripts. What the host cannot resolve is marked unknown, never independent.
 */

import { type Dirent, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import {
	type CallFact,
	type CallFactChanges,
	type CallFactToolResultView,
	type CallFactWorkerAuthored,
	isCallFact,
} from "../../core/call-fact.js";
import { basenameToken, commandTokenIndex, WRAPPER_NAMES } from "../../core/command-token.js";
import { judgeByText } from "../../core/path-canonical.js";
import { isSameOrDescendant } from "../../core/path-containment.js";
import {
	type ShellToken,
	scanShellLike,
	shellCommandArguments,
	shellCommandWords,
	splitSegments,
} from "../../core/shell-scan.js";
import { isTestFilePath } from "../../core/test-paths.js";
import { ToolNames } from "../../core/tool-names.js";
import { effectiveToolCall } from "../../core/tool-surface.js";
import { isRecord } from "../../core/type-guards.js";
import { type CallClassification, callVerdict } from "./check-classifier.js";
import { extractCommandWriteTargets } from "./command-path-walks.js";
import { statSync } from "./judged-files.js";
import { checkIdentity, observedValidationCommand } from "./protected-artifacts.js";
import { runScriptCommand } from "./run-script-command.js";
import { INNER_SHELL_MAX_DEPTH, segmentShellInvocation } from "./shell-segments.js";
import { pathArgs } from "./validation-check-match.js";

const SCRIPT_INTERPRETERS =
	/^(?:python[0-9.]*|pypy[0-9.]*|node|bash|sh|zsh|dash|ksh|ash|ruby|perl|php|Rscript|deno|bun|tsx|ts-node|lua|julia)$/u;

const ENV_RUNNERS = new Set(["uv", "poetry", "pipenv", "pdm", "hatch", "rye"]);
const ENV_RUNNER_VALUE_OPTIONS = new Set([
	"--with",
	"-w",
	"--with-requirements",
	"--with-editable",
	"--python",
	"-p",
	"--project",
	"--directory",
	"--package",
	"--env-file",
	"--extra",
	"--group",
	"--only-group",
	"--index",
	"--from",
]);

const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const PACKAGE_DIR_OPTIONS = new Set(["--prefix", "-C", "--dir", "--cwd"]);
const PACKAGE_BUILTIN_SUBCOMMANDS = new Set([
	"install",
	"i",
	"ci",
	"add",
	"remove",
	"rm",
	"uninstall",
	"un",
	"update",
	"up",
	"upgrade",
	"exec",
	"dlx",
	"x",
	"init",
	"create",
	"publish",
	"pack",
	"login",
	"logout",
	"config",
	"cache",
	"store",
	"audit",
	"outdated",
	"list",
	"ls",
	"why",
	"info",
	"view",
	"link",
	"unlink",
	"patch",
	"dedupe",
	"prune",
	"version",
	"help",
	"rebuild",
]);

const TEST_RUNNER_BINARIES = new Set(["pytest", "py.test", "vitest", "jest", "mocha", "rspec", "phpunit"]);
const TEST_SUBCOMMAND_BINARIES = new Set(["go", "cargo", "bun", "deno", "playwright"]);
const MAKEFILE_NAMES = ["GNUmakefile", "makefile", "Makefile"];
const NODE_LOADER_FLAGS = new Set(["--import", "-r", "--require", "--loader", "--experimental-loader"]);
const INLINE_INTERPRETER_FLAGS = new Set(["-e", "--eval", "-p", "--print", "-c"]);

const BASELINE_SKIP_DIRS = new Set([
	".git",
	"node_modules",
	"dist",
	"build",
	".venv",
	"venv",
	"__pycache__",
	"target",
	".next",
	".turbo",
	".cache",
]);
const BASELINE_MAX_FILES = 5_000;
const BASELINE_MAX_MS = 50;

interface WorkerIdentity {
	readonly agentId: string;
	readonly runId: string;
}

interface OpaqueWriteWindow {
	readonly startMs: number;
	readonly endMs: number;
}

interface TestRunnerInvocation {
	readonly dir: string;
	readonly explicitTargets: readonly string[];
}

interface ShellInspectionState {
	readonly files: string[];
	readonly testRunners: TestRunnerInvocation[];
	readonly manifestAuthored: Set<string>;
	unknown: boolean;
	sawDynamicScript: boolean;
	sawWrappedCheck: boolean;
	/** True when every executed script segment redirected stdout/stderr directly to a non-script workspace file. */
	allScriptSegmentsRedirectOutput: boolean;
	sawScriptSegment: boolean;
}

export interface CheckAuthorshipReading {
	readonly authored: readonly string[];
	readonly authoredBy: readonly CallFactWorkerAuthored[];
	readonly authorshipUnknown: boolean;
	/** Non-null when a non-vocabulary call ran an authored/worker/wrapped check and should carry `fact.check`. */
	readonly synthetic?: { readonly identity: string; readonly name: string; readonly settled: boolean };
}

function tryRealpath(target: string): string | null {
	try {
		return judgeByText(() => realpathSync(target));
	} catch {
		// Missing or unreadable target falls back to its lexical path.
		return null;
	}
}

function pathKeys(target: string): string[] {
	const resolved = path.resolve(target);
	const real = tryRealpath(resolved);
	return real !== null && real !== resolved ? [resolved, real] : [resolved];
}

function statFingerprint(target: string): string | null {
	try {
		const stats = judgeByText(() => statSync(target));
		return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
	} catch {
		// Missing or inaccessible file has no stat fingerprint.
		return null;
	}
}

function isDirectoryPath(target: string): boolean {
	try {
		return judgeByText(() => statSync(target)).isDirectory();
	} catch {
		// Missing path is not an existing directory.
		return false;
	}
}

function readPackageScripts(pkgJsonPath: string): ReadonlyMap<string, string> | null {
	try {
		const raw = judgeByText(() => readFileSync(pkgJsonPath, "utf8"));
		const parsed = JSON.parse(raw) as unknown;
		if (!isRecord(parsed) || !isRecord(parsed.scripts)) return new Map();
		const map = new Map<string, string>();
		for (const [key, value] of Object.entries(parsed.scripts)) {
			if (typeof value === "string") map.set(key, value);
		}
		return map;
	} catch {
		// Missing or invalid package.json cannot supply scripts.
		return null;
	}
}

function findNearestPackageJson(startDir: string, stopRoot: string): string | null {
	let dir = path.resolve(startDir);
	const limit = path.resolve(stopRoot);
	for (let depth = 0; depth < 32; depth += 1) {
		const candidate = path.join(dir, "package.json");
		if (statFingerprint(candidate) !== null) return candidate;
		if (dir === limit || !isSameOrDescendant(dir, limit)) break;
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return null;
}

function snapshotWorkspaceFiles(root: string): Map<string, string> | "overflow" {
	const started = Date.now();
	const out = new Map<string, string>();
	const stack: string[] = [path.resolve(root)];
	while (stack.length > 0) {
		if (out.size >= BASELINE_MAX_FILES || Date.now() - started >= BASELINE_MAX_MS) return "overflow";
		const dir = stack.pop() as string;
		let entries: Dirent[];
		try {
			entries = judgeByText(() => readdirSync(dir, { withFileTypes: true }));
		} catch {
			// Unreadable directory is skipped; bounded snapshot keeps walking.
			continue;
		}
		for (const entry of entries) {
			if (out.size >= BASELINE_MAX_FILES || Date.now() - started >= BASELINE_MAX_MS) return "overflow";
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (!BASELINE_SKIP_DIRS.has(entry.name)) stack.push(full);
				continue;
			}
			const fp = statFingerprint(full);
			if (fp !== null) {
				out.set(full, fp);
				const real = tryRealpath(full);
				if (real !== null && real !== full) out.set(real, fp);
			}
		}
	}
	return out;
}

function isDynamicToken(token: ShellToken): boolean {
	if (token.substitutions?.length || token.hiddenContent || token.unterminated || token.homeRelative) return true;
	if (token.spans !== undefined) {
		return token.spans.some(({ kind, text }) => kind !== "literal" && /[$`]/u.test(text));
	}
	return !token.quoted && /[$`]/u.test(token.value);
}

/**
 * Extract `cp`/`mv`/`install`/`git mv` destinations when the target is a directory (`mv a.py scripts/` -> `scripts/a.py`).
 */
function copyMoveIntoDirectoryTargets(command: string, base: string): string[] {
	const out: string[] = [];
	let dir = path.resolve(base);
	for (const segment of splitSegments(scanShellLike(command, true))) {
		const words = shellCommandArguments(segment);
		const cmdIdx = commandTokenIndex(words);
		if (cmdIdx === null) continue;
		const head = basenameToken(words[cmdIdx]);
		if (head === "cd" && words[cmdIdx + 1] !== undefined) {
			dir = path.resolve(dir, words[cmdIdx + 1] as string);
			continue;
		}
		const isGitMv = head === "git" && words[cmdIdx + 1] === "mv";
		if (head !== "cp" && head !== "mv" && head !== "install" && !isGitMv) continue;
		const operands = pathArgs(words, isGitMv ? cmdIdx + 1 : cmdIdx);
		if (operands.length < 2) continue;
		const destRaw = operands.at(-1) as string;
		const destAbs = path.resolve(dir, destRaw);
		if (destRaw.endsWith("/") || isDirectoryPath(destAbs)) {
			for (const src of operands.slice(0, -1)) {
				out.push(path.resolve(destAbs, path.basename(src)));
			}
		}
	}
	return out;
}

const WRAPPER_NAME_SET: ReadonlySet<string> = new Set(WRAPPER_NAMES);

/** Unwrap leading wrappers (`env`, `time`, `timeout`, `nice`, `uv run`, `npx`, `npm exec`, etc.). */
function unwrapCommandTokens(tokens: ReadonlyArray<ShellToken>): {
	tokens: ReadonlyArray<ShellToken>;
	underRunner: boolean;
} {
	let slice = tokens;
	let underRunner = false;
	for (let guard = 0; guard < 8 && slice.length > 0; guard += 1) {
		const words = slice.map((t) => t.value);
		const idx = commandTokenIndex(words);
		if (idx === null) return { tokens: [], underRunner };
		slice = slice.slice(idx);
		const head = basenameToken(slice[0]?.value);
		if (WRAPPER_NAME_SET.has(head) || head === "command" || head === "exec" || head === "nohup") {
			let next = 1;
			while (next < slice.length) {
				const w = slice[next]?.value ?? "";
				if (w === "--") {
					next += 1;
					break;
				}
				if (head === "timeout" && !w.startsWith("-") && next === 1) {
					next += 1;
					continue;
				}
				if (
					(head === "env" && (w === "-C" || w === "--chdir" || w === "-u" || w === "--unset")) ||
					(head === "timeout" && (w === "-k" || w === "-s" || w === "--signal" || w === "--kill-after")) ||
					(head === "nice" && w === "-n")
				) {
					next += 2;
					continue;
				}
				if (w.startsWith("-") || (head === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(w))) {
					next += 1;
					continue;
				}
				break;
			}
			slice = slice.slice(next);
			continue;
		}
		if (ENV_RUNNERS.has(head) && slice[1]?.value === "run") {
			let next = 2;
			while (next < slice.length && (slice[next]?.value ?? "").startsWith("-")) {
				next += ENV_RUNNER_VALUE_OPTIONS.has(slice[next]?.value ?? "") ? 2 : 1;
			}
			slice = slice.slice(next);
			underRunner = true;
			continue;
		}
		if (head === "bundle" && slice[1]?.value === "exec") {
			slice = slice.slice(2);
			underRunner = true;
			continue;
		}
		if (head === "npx" || head === "bunx") {
			let next = 1;
			while (next < slice.length && (slice[next]?.value ?? "").startsWith("-")) {
				const opt = slice[next]?.value ?? "";
				next += opt === "-p" || opt === "--package" ? 2 : 1;
			}
			slice = slice.slice(next);
			underRunner = true;
			continue;
		}
		if (PACKAGE_MANAGERS.has(head) && (slice[1]?.value === "exec" || slice[1]?.value === "dlx")) {
			let next = 2;
			while (next < slice.length && (slice[next]?.value ?? "").startsWith("-")) {
				if (slice[next]?.value === "--") {
					next += 1;
					break;
				}
				next += 1;
			}
			slice = slice.slice(next);
			underRunner = true;
			continue;
		}
		break;
	}
	return { tokens: slice, underRunner };
}

function stdinRedirectFile(segment: ReadonlyArray<ShellToken>, directory: string): { file?: string; unknown?: true } {
	for (let index = 0; index < segment.length - 1; index += 1) {
		const op = segment[index];
		const target = segment[index + 1];
		if (!op?.operator || op.value !== "<" || target === undefined || target.operator) continue;
		if (isDynamicToken(target)) return { unknown: true };
		return { file: path.resolve(directory, target.value) };
	}
	return {};
}

function makefilesFromTokens(
	tokens: ReadonlyArray<ShellToken>,
	directory: string,
): { files: string[]; unknown: boolean } {
	let dir = directory;
	const named: string[] = [];
	let unknown = false;
	for (let index = 1; index < tokens.length; index += 1) {
		const tok = tokens[index] as ShellToken;
		const word = tok.value;
		if (word === "-C" || word === "--directory") {
			const val = tokens[++index];
			if (val === undefined || isDynamicToken(val)) unknown = true;
			else dir = path.resolve(dir, val.value);
			continue;
		}
		if (word.startsWith("--directory=")) {
			if (isDynamicToken(tok)) unknown = true;
			else dir = path.resolve(dir, word.slice("--directory=".length));
			continue;
		}
		if (word === "-f" || word === "--file" || word === "--makefile") {
			const val = tokens[++index];
			if (val === undefined || isDynamicToken(val)) unknown = true;
			else named.push(val.value);
			continue;
		}
		if (word.startsWith("--file=")) {
			if (isDynamicToken(tok)) unknown = true;
			else named.push(word.slice("--file=".length));
			continue;
		}
		if (word.startsWith("--makefile=")) {
			if (isDynamicToken(tok)) unknown = true;
			else named.push(word.slice("--makefile=".length));
		}
	}
	const candidates =
		named.length > 0
			? named.map((name) => path.resolve(dir, name))
			: MAKEFILE_NAMES.map((name) => path.resolve(dir, name)).filter((p) => statFingerprint(p) !== null);
	return { files: candidates, unknown };
}

function parsePackageScriptInvocation(
	program: string,
	tokens: ReadonlyArray<ShellToken>,
	directory: string,
	cwd: string,
): { pkgJsonPath: string | null; scriptName: string | null; unknown: boolean } | null {
	let dir = directory;
	let index = 1;
	while (index < tokens.length) {
		const tok = tokens[index] as ShellToken;
		const word = tok.value;
		if (PACKAGE_DIR_OPTIONS.has(word)) {
			const val = tokens[index + 1];
			if (val === undefined || isDynamicToken(val)) return { pkgJsonPath: null, scriptName: null, unknown: true };
			dir = path.resolve(dir, val.value);
			index += 2;
			continue;
		}
		const eqDir = [...PACKAGE_DIR_OPTIONS].find((opt) => word.startsWith(`${opt}=`));
		if (eqDir !== undefined) {
			if (isDynamicToken(tok)) return { pkgJsonPath: null, scriptName: null, unknown: true };
			dir = path.resolve(dir, word.slice(eqDir.length + 1));
			index += 1;
			continue;
		}
		if (word.startsWith("-")) {
			index += 1;
			continue;
		}
		break;
	}
	const subTok = tokens[index];
	if (subTok === undefined) return null;
	if (isDynamicToken(subTok)) return { pkgJsonPath: null, scriptName: null, unknown: true };
	const sub = subTok.value;
	let scriptName: string | null = null;
	if (sub === "run" || sub === "run-script") {
		let sIdx = index + 1;
		while (sIdx < tokens.length && (tokens[sIdx]?.value ?? "").startsWith("-")) sIdx += 1;
		const nameTok = tokens[sIdx];
		if (nameTok === undefined) return null;
		if (isDynamicToken(nameTok)) return { pkgJsonPath: null, scriptName: null, unknown: true };
		scriptName = nameTok.value;
	} else if ((sub === "test" || sub === "t") && program !== "bun") {
		scriptName = "test";
	} else if (sub === "start") {
		scriptName = "start";
	} else if ((program === "pnpm" || program === "yarn") && !PACKAGE_BUILTIN_SUBCOMMANDS.has(sub)) {
		const pkgPath = findNearestPackageJson(dir, cwd);
		const scripts = pkgPath !== null ? readPackageScripts(pkgPath) : null;
		if (scripts?.has(sub) === true) return { pkgJsonPath: pkgPath, scriptName: sub, unknown: false };
		return null;
	} else {
		return null;
	}
	return { pkgJsonPath: findNearestPackageJson(dir, cwd), scriptName, unknown: false };
}

function isTestRunnerSegment(program: string, tokens: ReadonlyArray<ShellToken>): { argStart: number } | null {
	if (TEST_RUNNER_BINARIES.has(program)) {
		const sub = tokens[1]?.value;
		return { argStart: program === "vitest" && (sub === "run" || sub === "watch") ? 2 : 1 };
	}
	if (TEST_SUBCOMMAND_BINARIES.has(program) && tokens[1]?.value === "test") return { argStart: 2 };
	if (program === "node" && tokens.some((tok) => tok.value === "--test")) return { argStart: 1 };
	if (/^(?:python[0-9.]*|pypy[0-9.]*)$/u.test(program)) {
		const mIdx = tokens.findIndex((tok, i) => i > 0 && tok.value === "-m");
		const mod = mIdx > 0 ? tokens[mIdx + 1]?.value : undefined;
		if (mod === "pytest" || mod === "unittest") return { argStart: mIdx + 2 };
	}
	return null;
}

function collectTestRunnerTargets(
	tokens: ReadonlyArray<ShellToken>,
	argStart: number,
	directory: string,
): { files: string[]; explicitTargets: string[]; unknown: boolean } {
	const files: string[] = [];
	const explicitTargets: string[] = [];
	let unknown = false;
	for (let index = argStart; index < tokens.length; index += 1) {
		const tok = tokens[index] as ShellToken;
		const word = tok.value;
		if (word === "--") continue;
		if (NODE_LOADER_FLAGS.has(word)) {
			const val = tokens[++index];
			if (val === undefined || isDynamicToken(val)) unknown = true;
			else files.push(path.resolve(directory, val.value));
			continue;
		}
		const eqLoader = [...NODE_LOADER_FLAGS].find((flag) => word.startsWith(`${flag}=`));
		if (eqLoader !== undefined) {
			if (isDynamicToken(tok)) unknown = true;
			else files.push(path.resolve(directory, word.slice(eqLoader.length + 1)));
			continue;
		}
		if (word.startsWith("-")) {
			// Skip common value flags so their argument is not misread as a test file path.
			if (
				word === "-k" ||
				word === "-m" ||
				word === "-t" ||
				word === "-p" ||
				word === "-s" ||
				word === "-c" ||
				word === "--config" ||
				word === "--test-name-pattern" ||
				word === "--reporter" ||
				word === "-o" ||
				word === "--rootdir"
			) {
				index += 1;
			}
			continue;
		}
		if (word === "discover" || word === "./..." || word === "...") continue;
		if (isDynamicToken(tok)) {
			unknown = true;
			continue;
		}
		const abs = path.resolve(directory, word);
		explicitTargets.push(abs);
		if (!isDirectoryPath(abs)) files.push(abs);
	}
	return { files, explicitTargets, unknown };
}

function workerRunsFromResult(result: CallFactToolResultView | undefined): Array<{
	agentId: string;
	runId: string;
	cwd: string | null;
	mode: "worktree" | "current";
	changedPaths: string[];
}> {
	const runs = result?.details?.runs;
	if (!Array.isArray(runs)) return [];
	const out: Array<{
		agentId: string;
		runId: string;
		cwd: string | null;
		mode: "worktree" | "current";
		changedPaths: string[];
	}> = [];
	for (const entry of runs) {
		if (!isRecord(entry)) continue;
		const agentId = typeof entry.agentId === "string" && entry.agentId.length > 0 ? entry.agentId : null;
		const runId = typeof entry.runId === "string" && entry.runId.length > 0 ? entry.runId : null;
		if (agentId === null || runId === null) continue;
		const placement = isRecord(entry.placement) ? entry.placement : null;
		if (placement !== null) {
			if (placement.mode === "worktree" && placement.applied === true && Array.isArray(placement.changedPaths)) {
				const paths = placement.changedPaths.filter((p): p is string => typeof p === "string" && p.length > 0);
				if (paths.length > 0) out.push({ agentId, runId, cwd: null, mode: "worktree", changedPaths: paths });
				continue;
			}
			if (placement.mode === "current" && Array.isArray(placement.changedPaths)) {
				const paths = placement.changedPaths.filter((p): p is string => typeof p === "string" && p.length > 0);
				const cwd = typeof placement.cwd === "string" && placement.cwd.length > 0 ? placement.cwd : null;
				if (paths.length > 0) out.push({ agentId, runId, cwd, mode: "current", changedPaths: paths });
				continue;
			}
		}
		const worktree = isRecord(entry.worktree) ? entry.worktree : null;
		if (worktree?.applied === true && Array.isArray(worktree.changedPaths)) {
			const paths = worktree.changedPaths.filter((p): p is string => typeof p === "string" && p.length > 0);
			if (paths.length > 0) out.push({ agentId, runId, cwd: null, mode: "worktree", changedPaths: paths });
			continue;
		}
		const checkout = isRecord(entry.checkoutChanges) ? entry.checkoutChanges : null;
		if (checkout !== null && Array.isArray(checkout.changedPaths)) {
			const paths = checkout.changedPaths.filter((p): p is string => typeof p === "string" && p.length > 0);
			const cwd = typeof checkout.cwd === "string" && checkout.cwd.length > 0 ? checkout.cwd : null;
			if (paths.length > 0) out.push({ agentId, runId, cwd, mode: "current", changedPaths: paths });
		}
	}
	return out;
}

export interface SessionAuthorTracker {
	beforeCall(tool: string, args: Record<string, unknown> | undefined, cwd: string): number;
	recordSelfChanges(
		changes: CallFactChanges,
		shellCommand: string | null,
		base: string,
		startMs: number,
		endMs: number,
	): void;
	recordWorkerChanges(result: CallFactToolResultView | undefined, cwd: string): void;
	inspectCheck(input: {
		tool: string;
		args: Record<string, unknown> | undefined;
		reading: CallClassification;
		cwd: string;
		outcome: "passed" | "failed" | "timed_out" | "stopped" | "capped" | "none";
		echoed: number | null;
		startedOnCurrentTree: boolean;
	}): CheckAuthorshipReading;
	seedFromEntries(entries: ReadonlyArray<unknown>, cwd: string): void;
	clear(): void;
}

interface AuthorLookup {
	readonly selfAuthored: ReadonlySet<string>;
	readonly workerAuthored: ReadonlyMap<string, WorkerIdentity>;
	isSelfAuthored(target: string): boolean;
	workerAuthorOf(target: string): WorkerIdentity | undefined;
	isPackageScriptAuthored(pkgPath: string, scriptName: string, currentBody: string | undefined): boolean;
	classifyFile(
		target: string,
	): { kind: "self" } | { kind: "worker"; worker: WorkerIdentity } | { kind: "unknown" } | { kind: "independent" };
}

function segmentRedirectWriteTargets(segment: ReadonlyArray<ShellToken>, directory: string): string[] {
	const targets: string[] = [];
	for (let index = 0; index < segment.length - 1; index += 1) {
		const op = segment[index];
		const target = segment[index + 1];
		if (
			op?.operator &&
			(op.value === ">" || op.value === ">>" || op.value === ">|" || op.value === "&>" || op.value === "&>>") &&
			target !== undefined &&
			!target.operator &&
			target.value !== "/dev/null"
		) {
			targets.push(path.resolve(directory, target.value));
		}
	}
	return targets;
}

function referencedAuthoredInInlineCode(code: string, directory: string, lookup: AuthorLookup): string[] {
	const found: string[] = [];
	if (lookup.selfAuthored.size === 0 && lookup.workerAuthored.size === 0) return found;
	for (const match of code.matchAll(/["'`]([^"'`\r\n]{1,260})["'`]/gu)) {
		const literal = match[1];
		if (literal === undefined || literal.length === 0 || !/[./\\]|[A-Za-z0-9_-]+\.[A-Za-z]{1,6}$/u.test(literal))
			continue;
		const resolved = path.resolve(directory, literal);
		if (lookup.isSelfAuthored(resolved) || lookup.workerAuthorOf(resolved) !== undefined) {
			found.push(resolved);
		}
	}
	return found;
}

function authoredTestFilesUnder(
	dir: string,
	explicitTargets: readonly string[],
	cwd: string,
	lookup: AuthorLookup,
): { self: string[]; workers: Map<string, { agentId: string; runId: string; paths: Set<string> }> } {
	const self = new Set<string>();
	const workers = new Map<string, { agentId: string; runId: string; paths: Set<string> }>();
	const explicitDirs = explicitTargets.filter((target) => isDirectoryPath(target));
	const roots = explicitTargets.length > 0 ? explicitDirs : [path.resolve(dir), path.resolve(cwd)];
	if (roots.length === 0) return { self: [], workers };
	const inRoots = (abs: string): boolean => roots.some((root) => isSameOrDescendant(abs, root));
	const matchesTest = (abs: string): boolean => {
		if (!inRoots(abs)) return false;
		const rel = path.relative(cwd, abs).split(path.sep).join("/");
		return isTestFilePath(rel) || isTestFilePath(abs.split(path.sep).join("/"));
	};
	const seenSelf = new Set<string>();
	for (const target of lookup.selfAuthored) {
		if (!matchesTest(target)) continue;
		const canonical = tryRealpath(target) ?? target;
		if (seenSelf.has(canonical)) continue;
		seenSelf.add(canonical);
		self.add(target);
	}
	const seenWorker = new Set<string>();
	for (const [target, worker] of lookup.workerAuthored) {
		if (!matchesTest(target)) continue;
		const canonical = tryRealpath(target) ?? target;
		if (seenWorker.has(canonical)) continue;
		seenWorker.add(canonical);
		const key = `${worker.agentId}\0${worker.runId}`;
		const group = workers.get(key) ?? { agentId: worker.agentId, runId: worker.runId, paths: new Set<string>() };
		group.paths.add(target);
		workers.set(key, group);
	}
	return { self: [...self], workers };
}

function inspectShellCommand(
	command: string,
	startDir: string,
	cwd: string,
	depth: number,
	state: ShellInspectionState,
	lookup: AuthorLookup,
): void {
	if (depth > INNER_SHELL_MAX_DEPTH + 1) {
		state.unknown = true;
		return;
	}
	let directory = path.resolve(startDir);
	const tokens = scanShellLike(command, true);
	const segments = splitSegments(tokens);
	const segmentEndedWithPipe: boolean[] = [];
	{
		let segIdx = 0;
		for (const tok of tokens) {
			if (
				tok.operator &&
				(tok.value === "|" ||
					tok.value === "|&" ||
					tok.value === "&&" ||
					tok.value === "||" ||
					tok.value === ";" ||
					tok.value === "\n" ||
					tok.value === "&")
			) {
				segmentEndedWithPipe[segIdx] = tok.value === "|" || tok.value === "|&";
				segIdx += 1;
			}
		}
	}
	let prevPipeCatFiles: string[] | null = null;
	let prevWasPipe = false;

	for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
		const segment = segments[segIdx] as ShellToken[];
		const wordTokens = shellCommandWords(segment);
		const incomingPipe = prevWasPipe;
		const incomingCatFiles = prevPipeCatFiles;
		prevWasPipe = segmentEndedWithPipe[segIdx] === true;
		prevPipeCatFiles = null;

		if (wordTokens.length === 0) continue;
		const { tokens: unwrapped, underRunner } = unwrapCommandTokens(wordTokens);
		if (unwrapped.length === 0) continue;
		const headTok = unwrapped[0] as ShellToken;
		if (isDynamicToken(headTok)) {
			state.unknown = true;
			state.sawDynamicScript = true;
			continue;
		}
		const head = headTok.value;
		const program = basenameToken(head);

		if (program === "cd") {
			const target = unwrapped[1];
			if (target !== undefined) {
				if (isDynamicToken(target)) state.unknown = true;
				else directory = path.resolve(directory, target.value);
			}
			continue;
		}

		if (program === "cat" && prevWasPipe) {
			const catFiles: string[] = [];
			let ok = true;
			for (const tok of unwrapped.slice(1)) {
				if (tok.value.startsWith("-")) continue;
				if (isDynamicToken(tok)) {
					ok = false;
					break;
				}
				catFiles.push(path.resolve(directory, tok.value));
			}
			if (ok && catFiles.length > 0) prevPipeCatFiles = catFiles;
			continue;
		}

		if (program === "source" || program === ".") {
			const target = unwrapped[1];
			if (target === undefined || isDynamicToken(target)) {
				state.unknown = true;
				state.sawDynamicScript = true;
			} else {
				state.files.push(path.resolve(directory, target.value));
				state.sawScriptSegment = true;
				if (extractCommandWriteTargets(segment.map((t) => t.value).join(" ")).length === 0) {
					state.allScriptSegmentsRedirectOutput = false;
				}
			}
			continue;
		}

		const rawArgv = wordTokens.map((t) => t.value);
		const shellInv = segmentShellInvocation(rawArgv);
		if (shellInv.kind !== "none") {
			if (shellInv.kind === "inline") {
				if (shellInv.script === undefined) {
					state.unknown = true;
					state.sawDynamicScript = true;
				} else {
					inspectShellCommand(shellInv.script, directory, cwd, depth + 1, state, lookup);
					if (callVerdict(ToolNames.Bash, { command: shellInv.script }) === "check") {
						state.sawWrappedCheck = true;
					}
				}
				continue;
			}
			if (shellInv.kind === "file") {
				const fileTok = unwrapped.find((tok, i) => i > 0 && tok.value === shellInv.path);
				if (fileTok !== undefined && isDynamicToken(fileTok)) {
					state.unknown = true;
					state.sawDynamicScript = true;
				} else {
					const abs = path.resolve(directory, shellInv.path);
					state.files.push(abs);
					state.sawScriptSegment = true;
					if (segmentRedirectWriteTargets(segment, directory).every((t) => t === abs)) {
						state.allScriptSegmentsRedirectOutput = false;
					}
				}
				continue;
			}
			if (shellInv.kind === "stdin") {
				const redir = stdinRedirectFile(segment, directory);
				if (redir.unknown) {
					state.unknown = true;
					state.sawDynamicScript = true;
				} else if (redir.file !== undefined) {
					state.files.push(redir.file);
					state.sawScriptSegment = true;
					state.allScriptSegmentsRedirectOutput = false;
				} else if (incomingPipe) {
					if (incomingCatFiles !== null) {
						state.files.push(...incomingCatFiles);
						state.sawScriptSegment = true;
						state.allScriptSegmentsRedirectOutput = false;
					} else {
						state.unknown = true;
						state.sawDynamicScript = true;
					}
				}
				continue;
			}
			state.unknown = true;
			state.sawDynamicScript = true;
			continue;
		}

		if (program === "make" || program === "gmake") {
			const mk = makefilesFromTokens(unwrapped, directory);
			state.files.push(...mk.files);
			if (mk.unknown) state.unknown = true;
			continue;
		}

		if (PACKAGE_MANAGERS.has(program)) {
			const pkgInv = parsePackageScriptInvocation(program, unwrapped, directory, cwd);
			if (pkgInv !== null) {
				if (pkgInv.unknown || pkgInv.pkgJsonPath === null || pkgInv.scriptName === null) {
					state.unknown = true;
					state.sawWrappedCheck = true;
					continue;
				}
				const scripts = readPackageScripts(pkgInv.pkgJsonPath);
				const body = scripts?.get(pkgInv.scriptName);
				const preBody = scripts?.get(`pre${pkgInv.scriptName}`);
				const postBody = scripts?.get(`post${pkgInv.scriptName}`);
				const entryAuthored =
					lookup.isPackageScriptAuthored(pkgInv.pkgJsonPath, pkgInv.scriptName, body) ||
					(preBody !== undefined &&
						lookup.isPackageScriptAuthored(pkgInv.pkgJsonPath, `pre${pkgInv.scriptName}`, preBody)) ||
					(postBody !== undefined &&
						lookup.isPackageScriptAuthored(pkgInv.pkgJsonPath, `post${pkgInv.scriptName}`, postBody));
				if (body === undefined) {
					if (entryAuthored) {
						state.files.push(pkgInv.pkgJsonPath);
						state.manifestAuthored.add(path.resolve(pkgInv.pkgJsonPath));
					} else {
						state.unknown = true;
					}
					state.sawWrappedCheck = true;
					continue;
				}
				const pkgDir = path.dirname(pkgInv.pkgJsonPath);
				const beforeFilesCount = state.files.length;
				if (preBody !== undefined) inspectShellCommand(preBody, pkgDir, cwd, depth + 1, state, lookup);
				inspectShellCommand(body, pkgDir, cwd, depth + 1, state, lookup);
				if (postBody !== undefined) inspectShellCommand(postBody, pkgDir, cwd, depth + 1, state, lookup);
				const innerFiles = state.files.slice(beforeFilesCount);
				const innerFoundAuthored = innerFiles.some((file) => {
					const cls = lookup.classifyFile(file);
					return cls.kind === "self" || cls.kind === "worker";
				});
				if (entryAuthored) {
					state.sawWrappedCheck = true;
					state.sawScriptSegment = true;
					state.allScriptSegmentsRedirectOutput = false;
					if (!innerFoundAuthored) {
						state.files.push(pkgInv.pkgJsonPath);
						state.manifestAuthored.add(path.resolve(pkgInv.pkgJsonPath));
					}
				}
				continue;
			}
		}

		const testRunner = isTestRunnerSegment(program, unwrapped);
		if (testRunner !== null) {
			const targets = collectTestRunnerTargets(unwrapped, testRunner.argStart, directory);
			state.files.push(...targets.files);
			state.testRunners.push({ dir: directory, explicitTargets: targets.explicitTargets });
			if (targets.unknown) state.unknown = true;
			continue;
		}

		if (program === "jupyter" || program === "jupyter-nbconvert" || program === "nbconvert" || program === "papermill") {
			const nbStart = program === "jupyter" ? 2 : 1;
			const executes =
				program === "papermill" ||
				(program === "jupyter" && unwrapped[1]?.value === "execute") ||
				unwrapped.slice(nbStart).some((tok) => tok.value === "--execute");
			if (executes) {
				for (const tok of unwrapped.slice(nbStart)) {
					if (tok.value.startsWith("-")) continue;
					if (isDynamicToken(tok)) state.unknown = true;
					else if (tok.value.toLowerCase().endsWith(".ipynb")) {
						state.files.push(path.resolve(directory, tok.value));
						state.sawScriptSegment = true;
						state.allScriptSegmentsRedirectOutput = false;
						if (program === "papermill") break;
					}
				}
			}
			continue;
		}

		if (SCRIPT_INTERPRETERS.test(program)) {
			let scriptTok: ShellToken | undefined;
			let sawInline = false;
			let inlineCode: string | undefined;
			let moduleName: string | undefined;
			for (let index = 1; index < unwrapped.length; index += 1) {
				const tok = unwrapped[index] as ShellToken;
				const word = tok.value;
				if (word === "--") {
					scriptTok = unwrapped[index + 1];
					break;
				}
				if (NODE_LOADER_FLAGS.has(word)) {
					const val = unwrapped[++index];
					if (val === undefined || isDynamicToken(val)) state.unknown = true;
					else state.files.push(path.resolve(directory, val.value));
					continue;
				}
				const eqLoader = [...NODE_LOADER_FLAGS].find((flag) => word.startsWith(`${flag}=`));
				if (eqLoader !== undefined) {
					if (isDynamicToken(tok)) state.unknown = true;
					else state.files.push(path.resolve(directory, word.slice(eqLoader.length + 1)));
					continue;
				}
				if (word === "-m" && /^(?:python[0-9.]*|pypy[0-9.]*)$/u.test(program)) {
					const modTok = unwrapped[index + 1];
					if (modTok === undefined || isDynamicToken(modTok)) {
						state.unknown = true;
						state.sawDynamicScript = true;
					} else {
						moduleName = modTok.value;
					}
					break;
				}
				if (INLINE_INTERPRETER_FLAGS.has(word)) {
					sawInline = true;
					inlineCode = unwrapped[index + 1]?.value;
					break;
				}
				if (word.startsWith("-")) continue;
				if (index === 1 && (program === "deno" || program === "bun") && word === "run") continue;
				scriptTok = tok;
				break;
			}
			if (moduleName !== undefined) {
				const modRel = moduleName.replaceAll(".", "/");
				const candidates = [path.resolve(directory, `${modRel}.py`), path.resolve(directory, modRel, "__main__.py")];
				for (const candidate of candidates) {
					if (
						lookup.isSelfAuthored(candidate) ||
						lookup.workerAuthorOf(candidate) !== undefined ||
						statFingerprint(candidate) !== null
					) {
						state.files.push(candidate);
						state.sawScriptSegment = true;
						state.allScriptSegmentsRedirectOutput = false;
					}
				}
				continue;
			}
			if (sawInline) {
				if (inlineCode !== undefined) {
					const refs = referencedAuthoredInInlineCode(inlineCode, directory, lookup);
					if (refs.length > 0) {
						state.files.push(...refs);
						state.sawScriptSegment = true;
						if (segmentRedirectWriteTargets(segment, directory).length === 0) {
							state.allScriptSegmentsRedirectOutput = false;
						}
					}
				}
				continue;
			}
			if (scriptTok !== undefined) {
				if (isDynamicToken(scriptTok)) {
					state.unknown = true;
					state.sawDynamicScript = true;
				} else {
					const abs = path.resolve(directory, scriptTok.value);
					state.files.push(abs);
					state.sawScriptSegment = true;
					const redirects = segmentRedirectWriteTargets(segment, directory);
					if (redirects.every((target) => target === abs)) {
						state.allScriptSegmentsRedirectOutput = false;
					}
				}
			} else {
				const redir = stdinRedirectFile(segment, directory);
				if (redir.unknown) {
					state.unknown = true;
					state.sawDynamicScript = true;
				} else if (redir.file !== undefined) {
					state.files.push(redir.file);
					state.sawScriptSegment = true;
					state.allScriptSegmentsRedirectOutput = false;
				} else if (incomingPipe && incomingCatFiles !== null) {
					state.files.push(...incomingCatFiles);
					state.sawScriptSegment = true;
					state.allScriptSegmentsRedirectOutput = false;
				}
			}
			continue;
		}

		if (head.includes("/") || (underRunner && /\.[A-Za-z0-9]+$/u.test(head))) {
			const abs = path.resolve(directory, head);
			state.files.push(abs);
			state.sawScriptSegment = true;
			const redirects = segmentRedirectWriteTargets(segment, directory);
			if (redirects.every((target) => target === abs)) {
				state.allScriptSegmentsRedirectOutput = false;
			}
		}
	}
}

export function createSessionAuthorTracker(): SessionAuthorTracker {
	const selfAuthored = new Set<string>();
	const workerAuthored = new Map<string, WorkerIdentity>();
	const opaqueWrites: OpaqueWriteWindow[] = [];
	const packageScriptsBaseline = new Map<string, ReadonlyMap<string, string> | null>();
	let preOpaqueBaseline: Map<string, string> | "overflow" | null = null;
	let seededFromResume = false;

	const markSelf = (target: string): void => {
		for (const key of pathKeys(target)) {
			selfAuthored.add(key);
			workerAuthored.delete(key);
		}
	};

	const markWorker = (target: string, worker: WorkerIdentity): void => {
		for (const key of pathKeys(target)) {
			workerAuthored.set(key, worker);
			selfAuthored.delete(key);
		}
	};

	const isSelfAuthored = (target: string): boolean => pathKeys(target).some((key) => selfAuthored.has(key));

	const workerAuthorOf = (target: string): WorkerIdentity | undefined => {
		for (const key of pathKeys(target)) {
			const worker = workerAuthored.get(key);
			if (worker !== undefined) return worker;
		}
		return undefined;
	};

	const snapshotPackageBaseline = (pkgPath: string): void => {
		const resolved = path.resolve(pkgPath);
		if (packageScriptsBaseline.has(resolved)) return;
		packageScriptsBaseline.set(resolved, readPackageScripts(resolved));
	};

	const isPackageScriptAuthored = (pkgPath: string, scriptName: string, currentBody: string | undefined): boolean => {
		const resolved = path.resolve(pkgPath);
		const touched = isSelfAuthored(resolved) || createdOrModifiedByOpaque(resolved) === "authored";
		if (!touched) return false;
		if (!packageScriptsBaseline.has(resolved)) {
			// Resumed session or untracked baseline: fail closed when package.json was authored.
			return true;
		}
		const before = packageScriptsBaseline.get(resolved);
		if (before === null || before === undefined) return true;
		return before.get(scriptName) !== currentBody;
	};

	const createdOrModifiedByOpaque = (target: string): "authored" | "clean" | "unknown" => {
		if (opaqueWrites.length === 0) return "clean";
		const resolved = path.resolve(target);
		const currentFp = statFingerprint(resolved);
		if (currentFp === null) return "unknown";
		if (preOpaqueBaseline !== null && preOpaqueBaseline !== "overflow") {
			const keys = pathKeys(resolved);
			const matchedKey = keys.find((k) => preOpaqueBaseline !== "overflow" && preOpaqueBaseline?.has(k));
			if (matchedKey === undefined) return "authored";
			return preOpaqueBaseline.get(matchedKey) === currentFp ? "clean" : "authored";
		}
		try {
			const stats = judgeByText(() => statSync(resolved));
			const ctime = stats.ctimeMs;
			const mtime = stats.mtimeMs;
			for (const win of opaqueWrites) {
				// Account for Linux CLOCK_REALTIME_COARSE (~4-10ms behind Date.now()).
				if (ctime >= win.startMs - 15 || mtime >= win.startMs - 15) return "authored";
			}
			return seededFromResume ? "unknown" : "clean";
		} catch {
			// Unreadable stat after an opaque write cannot establish independence.
			return "unknown";
		}
	};

	const classifyFile = (
		target: string,
	): { kind: "self" } | { kind: "worker"; worker: WorkerIdentity } | { kind: "unknown" } | { kind: "independent" } => {
		if (isSelfAuthored(target)) return { kind: "self" };
		const worker = workerAuthorOf(target);
		if (worker !== undefined) return { kind: "worker", worker };
		const opaque = createdOrModifiedByOpaque(target);
		if (opaque === "authored") return { kind: "self" };
		if (opaque === "unknown") return { kind: "unknown" };
		return { kind: "independent" };
	};

	const lookup: AuthorLookup = {
		selfAuthored,
		workerAuthored,
		isSelfAuthored,
		workerAuthorOf,
		isPackageScriptAuthored,
		classifyFile,
	};

	const replayFact = (fact: CallFact, command: string | null, base: string, startMs: number, endMs: number): void => {
		if (fact.steps !== undefined && fact.steps.length > 0) {
			for (const step of fact.steps) replayFact(step, null, base, startMs, endMs);
			return;
		}
		if (fact.changes.kind === "paths") {
			for (const target of fact.changes.paths) markSelf(target);
			if (command !== null) {
				for (const dest of copyMoveIntoDirectoryTargets(command, base)) markSelf(dest);
			}
			return;
		}
		if (fact.changes.kind === "unknown") {
			for (const target of fact.changes.paths ?? []) markSelf(target);
			if (command !== null) {
				for (const dest of copyMoveIntoDirectoryTargets(command, base)) markSelf(dest);
			}
			opaqueWrites.push({ startMs, endMs });
		}
	};

	return {
		beforeCall(tool, args, cwd) {
			const startMs = Date.now();
			const base = typeof args?.cwd === "string" && args.cwd.length > 0 ? path.resolve(cwd, args.cwd) : cwd;
			const rootPkg = findNearestPackageJson(base, cwd);
			if (rootPkg !== null) snapshotPackageBaseline(rootPkg);
			if (typeof args?.path === "string" && path.basename(args.path) === "package.json") {
				snapshotPackageBaseline(path.resolve(base, args.path));
			}
			if (preOpaqueBaseline === null && (tool === ToolNames.Bash || tool === ToolNames.RunScript)) {
				const verdict = callVerdict(tool, args);
				if (verdict !== "inspection" && verdict !== "check") {
					preOpaqueBaseline = snapshotWorkspaceFiles(cwd);
				}
			}
			return startMs;
		},

		recordSelfChanges(changes, shellCommand, base, startMs, endMs) {
			if (changes.kind === "none") return;
			const paths = changes.paths ?? [];
			for (const target of paths) markSelf(target);
			if (shellCommand !== null) {
				for (const dest of copyMoveIntoDirectoryTargets(shellCommand, base)) markSelf(dest);
			}
			if (changes.kind === "unknown") {
				opaqueWrites.push({ startMs, endMs });
			}
		},

		recordWorkerChanges(result, cwd) {
			for (const run of workerRunsFromResult(result)) {
				const base = run.mode === "current" && run.cwd !== null ? run.cwd : cwd;
				for (const changed of run.changedPaths) {
					markWorker(path.resolve(base, changed), { agentId: run.agentId, runId: run.runId });
				}
			}
		},

		inspectCheck({ tool, args, reading, cwd, outcome, echoed, startedOnCurrentTree }) {
			const state: ShellInspectionState = {
				files: [],
				testRunners: [],
				manifestAuthored: new Set(),
				unknown: false,
				sawDynamicScript: false,
				sawWrappedCheck: false,
				allScriptSegmentsRedirectOutput: true,
				sawScriptSegment: false,
			};
			const rawCommand =
				reading.shellCommand ??
				(tool === ToolNames.Bash && typeof args?.command === "string" ? args.command : null) ??
				(tool === ToolNames.RunScript ? runScriptCommand(args) : null);

			if (tool === ToolNames.RunScript && typeof args?.script === "string" && args.script.trim().length > 0) {
				state.files.push(path.resolve(reading.base, args.script.trim()));
				state.sawScriptSegment = true;
				state.allScriptSegmentsRedirectOutput = false;
			}
			if (rawCommand !== null && rawCommand.trim().length > 0) {
				inspectShellCommand(rawCommand, reading.base, cwd, 0, state, lookup);
			}

			const selfSet = new Set<string>();
			const selfCanonical = new Set<string>();
			const workerGroups = new Map<string, { agentId: string; runId: string; paths: Set<string> }>();
			const workerCanonical = new Set<string>();
			let authorshipUnknown = state.unknown;

			const addSelf = (file: string): void => {
				const canonical = tryRealpath(file) ?? path.resolve(file);
				if (selfCanonical.has(canonical)) return;
				selfCanonical.add(canonical);
				selfSet.add(path.resolve(file));
			};
			const addWorker = (file: string, worker: WorkerIdentity): void => {
				const canonical = tryRealpath(file) ?? path.resolve(file);
				const dedupeKey = `${worker.agentId}\0${worker.runId}\0${canonical}`;
				if (workerCanonical.has(dedupeKey)) return;
				workerCanonical.add(dedupeKey);
				const key = `${worker.agentId}\0${worker.runId}`;
				const group = workerGroups.get(key) ?? {
					agentId: worker.agentId,
					runId: worker.runId,
					paths: new Set<string>(),
				};
				group.paths.add(path.resolve(file));
				workerGroups.set(key, group);
			};

			for (const file of state.files) {
				if (state.manifestAuthored.has(path.resolve(file))) {
					addSelf(file);
					continue;
				}
				const cls = classifyFile(file);
				if (cls.kind === "self") addSelf(file);
				else if (cls.kind === "worker") addWorker(file, cls.worker);
				else if (cls.kind === "unknown") authorshipUnknown = true;
			}

			for (const runner of state.testRunners) {
				const discovered = authoredTestFilesUnder(runner.dir, runner.explicitTargets, cwd, lookup);
				for (const file of discovered.self) addSelf(file);
				for (const group of discovered.workers.values()) {
					for (const file of group.paths) addWorker(file, { agentId: group.agentId, runId: group.runId });
				}
			}

			const authored = [...selfSet];
			const authoredBy: CallFactWorkerAuthored[] = [...workerGroups.values()].map((group) => ({
				agentId: group.agentId,
				runId: group.runId,
				paths: [...group.paths],
			}));
			// If we already positively attributed authorship to self or a worker, clear unknown.
			const finalUnknown = authored.length === 0 && authoredBy.length === 0 && authorshipUnknown;

			if (reading.verdict === "check") {
				return { authored, authoredBy, authorshipUnknown: finalUnknown };
			}

			// Non-vocabulary execution (e.g. `node x.mjs`, `bash -c "node x.mjs"`, added npm script, `run_script`):
			// emit a synthetic check fact when it ran an authored/worker script or wrapped check without redirecting to data.
			const checkLabel =
				rawCommand ??
				(tool === ToolNames.RunScript && typeof args?.script === "string" && args.script.trim().length > 0
					? `run_script ${args.script.trim()}`
					: null);
			const pureScriptRun = state.sawScriptSegment && !state.allScriptSegmentsRedirectOutput;
			const shouldSynthesize =
				(tool === ToolNames.Bash || tool === ToolNames.RunScript) &&
				checkLabel !== null &&
				((pureScriptRun && (authored.length > 0 || authoredBy.length > 0)) ||
					(state.sawWrappedCheck && (authored.length > 0 || authoredBy.length > 0 || finalUnknown)) ||
					(state.sawDynamicScript && finalUnknown));
			if (!shouldSynthesize) {
				return { authored: [], authoredBy: [], authorshipUnknown: false };
			}

			const prefix = reading.base === cwd ? "" : `cwd=${reading.base}: `;
			const observed = observedValidationCommand(checkLabel);
			const name = `${prefix}${observed}`;
			const identity = `${prefix}${checkIdentity(observed)}`;
			const verdictReached = outcome === "passed" || outcome === "failed";
			const statusAttributable = echoed !== null || reading.shell?.statusAttributable !== false;
			const outsideCwd = reading.shell?.outsideCwd === true;
			const settled = verdictReached && startedOnCurrentTree && statusAttributable && !outsideCwd;
			return {
				authored,
				authoredBy,
				authorshipUnknown: finalUnknown,
				synthetic: { identity, name, settled },
			};
		},

		seedFromEntries(entries, cwd) {
			selfAuthored.clear();
			workerAuthored.clear();
			opaqueWrites.length = 0;
			packageScriptsBaseline.clear();
			preOpaqueBaseline = null;
			seededFromResume = entries.length > 0;
			const calls = new Map<string, { startMs: number; tool: string; args?: Record<string, unknown> }>();
			for (const entry of entries) {
				if (!isRecord(entry) || entry.kind !== "message") continue;
				const payload = isRecord(entry.payload) ? entry.payload : null;
				if (payload === null) continue;
				const ts = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
				const atMs = Number.isFinite(ts) ? ts : 0;
				if (entry.role === "tool_call") {
					const id = typeof payload.toolCallId === "string" ? payload.toolCallId : null;
					const name = typeof payload.name === "string" ? payload.name : null;
					if (id !== null && name !== null) {
						const eff = effectiveToolCall(name, isRecord(payload.args) ? payload.args : undefined);
						calls.set(id, { startMs: atMs, tool: eff.toolName, ...(eff.args ? { args: eff.args } : {}) });
					}
					continue;
				}
				if (entry.role !== "tool_result") continue;
				const id = typeof payload.toolCallId === "string" ? payload.toolCallId : null;
				const call = id !== null ? calls.get(id) : undefined;
				const toolName =
					call?.tool ??
					(typeof payload.toolName === "string"
						? effectiveToolCall(payload.toolName, undefined, isRecord(payload.result) ? payload.result.details : undefined)
								.toolName
						: "");
				const resultView = isRecord(payload.result) ? (payload.result as unknown as CallFactToolResultView) : undefined;
				if (toolName === ToolNames.Dispatch || toolName === ToolNames.Monitor) {
					this.recordWorkerChanges(resultView, cwd);
					continue;
				}
				if (!isCallFact(payload.fact)) continue;
				const base =
					typeof call?.args?.cwd === "string" && call.args.cwd.length > 0 ? path.resolve(cwd, call.args.cwd) : cwd;
				const command = toolName === ToolNames.Bash && typeof call?.args?.command === "string" ? call.args.command : null;
				replayFact(payload.fact, command, base, call?.startMs ?? atMs, atMs);
			}
		},

		clear() {
			selfAuthored.clear();
			workerAuthored.clear();
			opaqueWrites.length = 0;
			packageScriptsBaseline.clear();
			preOpaqueBaseline = null;
			seededFromResume = false;
		},
	};
}
