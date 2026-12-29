// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { sha256Hex } from "../../core/hash.js";
import { gitExecFileSync, gitVia } from "../../core/internal-git-run.js";
import { runCommandVector } from "../../core/safe-exec.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { redactCommandOutputSecrets } from "../../lib/secrets/redact.js";
import { OUTPUT_TAIL_BYTES } from "./host-verification-runner.js";
import type { RunHostVerificationCheck } from "./types.js";

/** Lockfiles whose agreement lets the base replay borrow the task's installed dependencies. */
const DEPENDENCY_MANIFESTS = [
	"package.json",
	"package-lock.json",
	"npm-shrinkwrap.json",
	"pnpm-lock.yaml",
	"yarn.lock",
	"bun.lock",
	"bun.lockb",
];

/** Each manifest is absent on both sides or has the same blob id; hashes avoid reading lockfiles into memory. */
export async function manifestsMatchBase(root: string, base: string): Promise<boolean> {
	const git = (args: string[]) =>
		gitVia(runCommandVector, ["-C", root, ...args], { timeoutMs: 5_000, maxOutputBytes: 1_024 });
	try {
		return await manifestsMatch(root, base, git);
	} catch {
		// PanCode refused its own hash-object after config drift: unproven manifests do not match.
		return false;
	}
}

async function manifestsMatch(
	root: string,
	base: string,
	git: (args: string[]) => ReturnType<typeof runCommandVector>,
): Promise<boolean> {
	for (const name of DEPENDENCY_MANIFESTS) {
		const atBase = await git(["rev-parse", "--verify", "-q", `${base}:${name}`]);
		const baseId = atBase.exitCode === 0 ? atBase.stdout.trim() : null;
		if (!existsSync(join(root, name))) {
			if (baseId !== null) return false;
			continue;
		}
		if (baseId === null) return false;
		const inTask = await git(["hash-object", "--", name]);
		if (inTask.exitCode !== 0 || inTask.stdout.trim() !== baseId) return false;
	}
	return true;
}

/**
 * Base replays of whole-repo checks, one per base commit, check command, cwd
 * and environment, so every task cut from one base pays for each failing
 * check's base run once. In flight they are shared in memory; once complete
 * they are kept under the state root, so another session on the machine reuses
 * them too. Both are bounded.
 */
export interface BaseReplay {
	exitCode: number | null;
	incomplete: boolean;
	/** Why the check could not start on the base tree; never cached, never compared. */
	startFailed?: string;
	/** The base run's output as {@link outputLines}. */
	lines: string[];
}

// Earlier replays did not bind Node failure diagnostics to individual test names.
const BASE_REPLAY_VERSION = 4;

export const BASE_REPLAY_CACHE_MAX = 64;

export const BASE_REPLAY_LINES_MAX = 20_000;

export const baseReplayCache = new Map<string, Promise<BaseReplay>>();

function baseReplayPath(stateDir: string, key: string): string {
	return join(stateDir, "dispatch-verification-base", `${key}.json`);
}

export function readBaseReplay(stateDir: string, key: string): BaseReplay | undefined {
	try {
		const parsed = JSON.parse(readFileSync(baseReplayPath(stateDir, key), "utf8")) as {
			version?: unknown;
			exitCode?: unknown;
			lines?: unknown;
		};
		if (
			parsed.version !== BASE_REPLAY_VERSION ||
			typeof parsed.exitCode !== "number" ||
			!Array.isArray(parsed.lines) ||
			!parsed.lines.every((line) => typeof line === "string")
		)
			return undefined;
		return { exitCode: parsed.exitCode, incomplete: false, lines: parsed.lines as string[] };
	} catch {
		// A missing or damaged entry is a miss; the base runs again.
		return undefined;
	}
}

export function storeBaseReplay(stateDir: string, key: string, replay: BaseReplay): void {
	const target = baseReplayPath(stateDir, key);
	const dir = dirname(target);
	safeResourceWrite(
		target,
		JSON.stringify({ version: BASE_REPLAY_VERSION, exitCode: replay.exitCode, lines: replay.lines }),
		{ encoding: "utf8", durable: false },
	);
	const stale = readdirSync(dir)
		.filter((name) => name.endsWith(".json"))
		.map((name) => ({ name, mtimeMs: statSync(join(dir, name), { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
		.sort((left, right) => right.mtimeMs - left.mtimeMs)
		.slice(BASE_REPLAY_CACHE_MAX);
	for (const entry of stale) rmSync(join(dir, entry.name), { force: true });
}

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "gu");

const PASSING_LINE_RE = /^(?:✔|✓|√|ok\b|PASS\b)/u;

// Package managers check for their own updates on a timer. The task may see the notice while the offline base
// cannot. Drop only their notices and update banners, not warnings about the project or arbitrary boxed output.
const NPM_NOTICE =
	/^npm (?:notice(?:\s|$)|warn (?:update[- ]notifier\b|new (?:major |minor |patch )?version of npm\b|to update run\b|changelog: https:\/\/github\.com\/npm\/cli\/))/iu;
const UPDATE_BOX = /^[ \t]*[╭┌]─+[╮┐][ \t]*\r?\n((?:[ \t]*│[^\r\n]*│[ \t]*\r?\n){1,16})[ \t]*[╰└]─+[╯┘][ \t]*$/gmu;
const UPDATE_TITLE = /│\s*Update available[!:]?\s+v?\d+\.\d+\.\d+\S*\s+(?:→|->|=>)\s+v?\d+\.\d+\.\d+\S*\s*│/iu;

/** Only Node's TAP test records count. Test stdout is a comment; an empty file passes as its own wrapper. */
export function nodeFileHasPass(output: string, file: string): boolean {
	const plain = output.replace(ANSI_ESCAPE_RE, "").replaceAll("\r\n", "\n");
	if (
		!/^TAP version 13$/mu.test(plain) ||
		!/^# tests [1-9]\d*$/mu.test(plain) ||
		!/^# pass [1-9]\d*$/mu.test(plain) ||
		!/^# duration_ms [\d.]+$/mu.test(plain)
	)
		return false;
	const leaf = file.split("/").at(-1);
	for (const [, name, body] of plain.matchAll(/^[ \t]*ok \d+ - (.+)\n[ \t]+---\n([\s\S]*?)^[ \t]+\.\.\.$/gmu)) {
		if (!name || !body || /\s#\s*(?:SKIP|TODO)\b/iu.test(name)) continue;
		if (!/^[ \t]+type: ['"]test['"]$/mu.test(body)) continue;
		if (name.trim().split(/[\\/]/u).at(-1) !== leaf) return true;
	}
	return false;
}

/**
 * Node's spec reporter repeats the failures with diagnostics after its summary; TAP puts them under each `not ok`.
 * Require a finished suite and one complete diagnostic per failure. A file-level crash, cancellation, or a partial
 * report cannot explain away a red. Keep assertion values (including digits) attached to the test that produced them.
 */
function nodeTestFailures(output: string): string[] {
	const tap = /^TAP version \d+\s*$/mu.test(output);
	if (!tap && !/^✖ failing tests:$/mu.test(output)) return [];
	const summaries = [...output.matchAll(/^(?:#|ℹ) fail (\d+)\s*$/gmu)];
	const failed = Number(summaries[0]?.[1]);
	if (
		summaries.length !== 1 ||
		!failed ||
		!/^(?:#|ℹ) duration_ms [\d.]+\s*$/mu.test(output) ||
		/^(?:#|ℹ) (?:cancelled|skipped|todo) [1-9]|ERR_TEST_FAILURE|uncaughtException|unhandledRejection|Bail out!|^\s*['"]test failed['"]\s*$|^\s*signal: ['"]?SIG[A-Z]+/mu.test(
			output,
		)
	)
		return [];
	const failures: string[] = [];
	const occurrences = new Map<string, number>();
	const report = tap ? output : output.slice(output.indexOf("✖ failing tests:"));
	const blocks = tap
		? report.matchAll(/^\s*not ok \d+ - ([^\n]+)\n\s*---\n([\s\S]*?)^\s*\.\.\.\s*$/gmu)
		: report.matchAll(/^✖ (.+?) \([\d.]+ms\)\n([\s\S]*?)(?=\ntest at |(?![\s\S]))/gmu);
	for (const [, name, body] of blocks) {
		if (!name || !body || (tap && !/^\s*failureType: ['"]?testCodeFailure['"]?\s*$/mu.test(body))) return [];
		const diagnostic = body
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line && !/^(?:at |duration_ms:|location:|stack:|.*\bnode:internal\/)/u.test(line))
			.join("\n");
		if (!diagnostic) return [];
		const key = `NODE ${JSON.stringify(name)} ${sha256Hex(diagnostic)}`;
		const count = (occurrences.get(key) ?? 0) + 1;
		occurrences.set(key, count);
		failures.push(`${key} #${count}`);
	}
	return failures.length === failed ? failures : [];
}

/**
 * A check's output as lines comparable across two checkouts: escape codes
 * stripped, each checkout root replaced, every digit run (line and column
 * numbers, counts, durations) replaced except for worker test comparisons,
 * whitespace collapsed, and blank or passing-test lines dropped.
 */
export function outputLines(
	output: string,
	roots: ReadonlyArray<string>,
	testFailures: "node" | "python" | false = false,
): string[] {
	const ordered = [...new Set(roots)].sort((left, right) => right.length - left.length);
	const lines = new Set<string>();
	const plain = redactCommandOutputSecrets(output).replace(ANSI_ESCAPE_RE, "");
	let comparable = plain.replace(UPDATE_BOX, (box, body: string) => (UPDATE_TITLE.test(body) ? "" : box));
	for (const root of ordered) comparable = comparable.split(root).join("<root>");
	const rows = comparable.split(/\r?\n/u).filter((line) => !NPM_NOTICE.test(line.trimStart()));
	if (testFailures === "node") return nodeTestFailures(rows.join("\n"));
	for (let line of rows) {
		line = line.replace(/\s+/gu, " ").trim();
		if (testFailures) {
			// A fixed test changes progress and totals. Keep digits in names and assertions: case_2 is not case_1 (#77).
			if (/^(?:\S+\.py )?[.EFsxX]+(?: \[\s*\d+%\])?$|^Ran \d+ tests? in [\d.]+s$/u.test(line)) continue;
			if (/^\S+::.+ PASSED \[\s*\d+%\]$/u.test(line)) continue;
			if (
				/^FAILED \((?:failures|errors)=|^(?:=+ )?\d+ (?:failed|passed|skipped|errors?)\b.* in [\d.]+s(?: =+)?$/u.test(line)
			) {
				// A skipped test leaves no failure line, so its count is the only sign that a change made one skip.
				for (const [count] of line.matchAll(/\d+ (?:skipped|xfailed|xpassed)|(?:skipped|expected failures)=\d+/gu))
					lines.add(count);
				continue;
			}
		} else line = line.replace(/\d+/gu, "N");
		if (line !== "" && !PASSING_LINE_RE.test(line)) lines.add(line);
	}
	return [...lines];
}

/** What the failing check printed on the task: its full artifact log when there is one, else the receipt tail. */
export function taskCheckOutput(check: RunHostVerificationCheck): string {
	if (check.artifactPath !== undefined) {
		try {
			const log = readFileSync(check.artifactPath, "utf8");
			// The code-step log is a header, a blank line, then the captured output.
			const body = log.indexOf("\n\n");
			if (body >= 0) return log.slice(body + 2);
		} catch {
			// Fall back to the tail sealed on the receipt.
		}
	}
	// A full tail starts mid-line; that partial line is not output the base could match.
	return Buffer.byteLength(check.outputTail, "utf8") >= OUTPUT_TAIL_BYTES - 4
		? check.outputTail.slice(check.outputTail.indexOf("\n") + 1)
		: check.outputTail;
}

export function taskRoots(path: string): string[] {
	try {
		return [path, realpathSync(path)];
	} catch {
		return [path];
	}
}

/** A failure line short enough for a receipt reason. */
export function boundedLine(line: string): string {
	return line.length > 160 ? `${line.slice(0, 157)}...` : line;
}

export function resolvedBaseSha(root: string, base: string): string | null {
	try {
		return gitExecFileSync(["-C", root, "rev-parse", "--verify", "-q", `${base}^{commit}`], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 30_000,
		}).trim();
	} catch {
		return null;
	}
}
