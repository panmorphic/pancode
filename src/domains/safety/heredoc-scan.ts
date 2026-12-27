// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { basenameToken, commandTokenIndex } from "../../core/command-token.js";
import { heredocReader } from "../../core/heredoc-reader.js";
import type { ShellToken } from "../../core/shell-scan.js";
import {
	type HeredocBody,
	heredocBodies,
	heredocIsData,
	SHELL_REDIRECTIONS,
	SHELL_WRITE_REDIRECTIONS,
	scanShellLike,
	scanShellText,
	shellCommandArguments,
	shellCommandWords,
	splitSegments,
	withoutBodies,
	writtenFiles,
} from "../../core/shell-scan.js";
import { readCommand, stepsOf } from "./command-reading.js";
import { readOnlyInspectionStep } from "./read-only-steps.js";
import { INNER_SHELL_MAX_DEPTH, SHELL_SETUP_STEPS, segmentShellScript } from "./shell-segments.js";

/** Writers that run none of the files they touch, so a data here-document's file stays unrun by them. */
const NON_RUNNING_WRITERS: ReadonlySet<string> = new Set([
	"cat",
	"tee",
	"cp",
	"mv",
	"rm",
	"rmdir",
	"mkdir",
	"touch",
	"ln",
	"chmod",
	"chown",
	"chgrp",
	"truncate",
	"unlink",
]);

/**
 * A file name a step may run as a shell script without naming it (bt-low1): a `.sh`, `.bash`, `.zsh` or `.mk` file,
 * or a name with no extension, such as a Makefile, a git hook, a `bin/` tool or `.envrc`.
 */
function shellRunnableOutput(output: string): boolean {
	const name = basenameToken(output);
	return /\.(?:sh|bash|zsh|ksh|mk)$/iu.test(name) || !name.slice(1).includes(".");
}

/**
 * Whether a step of the command, bodies removed, may run a file it does not name: anything but shell setup, read-only
 * inspection and {@link NON_RUNNING_WRITERS}, or any step with a substitution (`make`, `npm test`, `git commit`'s
 * hooks, `for f in *.sh`).
 */
function mayRunUnnamedFile(command: string): boolean {
	return stepsOf(readCommand(command).tokens).some((step) => {
		if (step.tokens.some((token) => (token.substitutions?.length ?? 0) > 0 || token.hiddenContent === true)) return true;
		if (step.index === null) return false;
		const argv = step.argv.slice(step.index);
		const [first = ""] = argv;
		if (SHELL_SETUP_STEPS.has(first)) return first === "source" || first === ".";
		return !NON_RUNNING_WRITERS.has(basenameToken(first)) && !readOnlyInspectionStep(argv, true);
	});
}

/**
 * Whether the command, bodies removed, may run a file a data here-document
 * wrote: another word names the file, a function, alias, or PATH change
 * may make `cat` or `tee` something else, or the file is a script some step
 * may run unnamed ({@link shellRunnableOutput}, {@link mayRunUnnamedFile}).
 */
function mayRunHeredocOutputs(command: string, outputs: ReadonlyArray<string>): boolean {
	if (mayRedefineHeredocCopier(command)) return true;
	if (outputs.some(shellRunnableOutput) && mayRunUnnamedFile(command)) return true;
	const text = command.toLowerCase();
	const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;
	for (const output of outputs) {
		const name = basenameToken(output);
		if (name === "") return true;
		const written = outputs.reduce((sum, other) => sum + count(other.toLowerCase(), name), 0);
		if (count(text, name) > written) return true;
	}
	return false;
}

/** Command words that can redefine a command, set a variable, or run text as code. */
const HEREDOC_REDEFINERS: ReadonlySet<string> = new Set([
	"alias",
	"unalias",
	"shopt",
	"function",
	"source",
	".",
	"eval",
	"enable",
	"hash",
	"builtin",
	"command",
	"exec",
	"trap",
	"read",
	"mapfile",
	"readarray",
	"unset",
	"coproc",
]);

/**
 * `source .venv/bin/activate`: it redefines no reader, by the maintainer's word. Only a file of that name in a `bin`
 * folder, written out, since an expansion may name another.
 */
const sourcesActivate = ([name = "", file = ""]: ReadonlyArray<string>): boolean =>
	/^(?:source|\.)$/u.test(name) && /^(?:[^$`{*?[]*\/)?bin\/activate$/u.test(file);

/** What may run after a here-document is copied into a file: readers that run no file and write none. */
const HEREDOC_INERT_READERS: ReadonlySet<string> = new Set([
	"cat",
	"tee",
	"echo",
	"printf",
	"mkdir",
	"ls",
	"wc",
	"head",
	"tail",
	"grep",
	"diff",
	"cmp",
	"stat",
	"true",
	"false",
	":",
	"pwd",
	"test",
	"[",
]);

/** Variables whose value changes what a later command word runs or how a line splits. */
const HEREDOC_DANGEROUS_NAMES =
	/^(?:PATH|BASH_ENV|ENV|IFS|CDPATH|SHELLOPTS|BASHOPTS|PROMPT_COMMAND|BASH_FUNC_.*|LD_PRELOAD|LD_LIBRARY_PATH)$/u;

/** Words before a command that run nothing themselves: grouping, negation and the reserved words around a command. */
const HEREDOC_LEADING_WORDS: ReadonlySet<string> = new Set([
	"{",
	"}",
	"!",
	"if",
	"then",
	"else",
	"elif",
	"fi",
	"do",
	"done",
	"while",
	"until",
	"time",
]);

/** Declaring words that only set the plain variables they name. */
const HEREDOC_SETTERS: ReadonlySet<string> = new Set(["export", "declare", "typeset", "local", "readonly"]);

/** Prose extensions exempt from trust-authority content scanning outside `.pancode`/hooks (decision 52, item 223). */
const PROSE_TRUST_EXT = /\.(?:md|txt|rst|adoc)$/iu;

/** Executable basenames (case-insensitive) whose written content is scanned for trust mutations (item 223). */
const EXECUTABLE_TRUST_NAMES: ReadonlySet<string> = new Set([
	"makefile",
	"gnumakefile",
	"justfile",
	"rakefile",
	"package.json",
	".envrc",
	".bashrc",
	".bash_profile",
	".zshrc",
	".profile",
]);

/** Prose extensionless basenames that are never executable scripts. */
const PROSE_EXTENSIONLESS_NAMES: ReadonlySet<string> = new Set([
	"readme",
	"license",
	"licence",
	"changelog",
	"notice",
	"authors",
	"contributing",
	"copying",
]);

/** Script extensions whose written content can execute (case-insensitive, item 223). */
const EXECUTABLE_TRUST_EXT = /\.(?:sh|bash|zsh|ksh|dash|fish|mk|ps1|bat|cmd|command|py|rb|pl)$/iu;

/**
 * Whether a file target can execute (scripts, Makefile, hooks, package.json, `.envrc`, `.pancode/**`, shebang, or
 * extensionless non-prose file; case-insensitive). Prose and ordinary source/config files (`.md`, `.txt`, `.rst`,
 * `.adoc`, `.ts`, `.yaml`) outside `.pancode`/hooks stay free (decision 52, item 223).
 */
export function isExecutableTrustTarget(filePath: string, content?: string): boolean {
	const parts = filePath.toLowerCase().split(/[\\/]/u).filter(Boolean);
	if (parts.some((part, i) => part === ".pancode" || part === ".husky" || (part === ".git" && parts[i + 1] === "hooks")))
		return true;
	const base = parts.at(-1) ?? "";
	if (base.length === 0 || PROSE_TRUST_EXT.test(base)) return false;
	return (
		EXECUTABLE_TRUST_NAMES.has(base) ||
		EXECUTABLE_TRUST_EXT.test(base) ||
		content?.trimStart().startsWith("#!") === true ||
		(!base.slice(1).includes(".") && !PROSE_EXTENSIONLESS_NAMES.has(base))
	);
}

/**
 * Whether the rest of a call (`text`, its quoted here-document bodies removed) is read in full, so the bodies it feeds
 * stay data (row 261): an allow-list that only ever keeps a body read as commands, applied on top of the older checks.
 * Every step's command word is written plainly, holds no `$` or backtick, and cannot redefine a command or run text
 * ({@link HEREDOC_REDEFINERS}; `export` and its kin only of plain names, none that steers lookup or splitting); no
 * step opens a subshell or defines a function, and no word is an ANSI-C string. When a body is copied into files
 * (`outputs`), none lands in `.git` or `.husky`, and every step after the first copy is a pure reader
 * ({@link HEREDOC_INERT_READERS}) with no `$`, backtick or substitution, named unlike any copy, writing nowhere but those
 * copies, `/dev/null` or another descriptor; a copy named with `$` is trusted only when nothing runs after it. With
 * `activates`, a step may be {@link sourcesActivate}.
 */
function heredocDataTrusted(text: string, outputs: ReadonlyArray<string>, activates = false): boolean {
	if (outputs.some((output) => output.split(/[\\/]/u).some((part) => /^(?:\.git|\.husky)/iu.test(part)))) return false;
	if (namedByAnotherStep(text, outputs)) return false;
	const written = new Set(outputs);
	const names = new Set(outputs.map((output) => basenameToken(output)));
	const tokens = readCommand(text).tokens;
	if (
		tokens.some(
			(token, index) =>
				token.unterminated === true ||
				token.hiddenContent === true ||
				(token.operator && (token.value === "(" || token.value === ")")) ||
				// A group's output goes to a pipe or a file, and so does what a reader in it prints.
				(/^(?:\}|done|fi|esac)$/u.test(token.value) && /^(?:\d|\||[<>]|&>)/u.test(tokens[index + 1]?.value ?? "")),
		)
	)
		return false;
	let copied = false;
	for (const segment of splitSegments(tokens)) {
		const words = segment.filter(
			(token, index) =>
				!token.operator &&
				!(segment[index - 1]?.operator === true && SHELL_REDIRECTIONS.has(segment[index - 1]?.value ?? "")),
		);
		const targets = segment.flatMap((token, index) =>
			token.operator && SHELL_WRITE_REDIRECTIONS.has(token.value) ? [segment[index + 1]?.value ?? ""] : [],
		);
		const raw = (token: ShellToken): string => text.slice(token.start, token.end);
		// Read past what runs nothing itself, braces, `!`, reserved words and assignments, to the command (r261f-2).
		let at = 0;
		for (; at < words.length; at += 1) {
			const word = words[at] as ShellToken;
			const assignment = /^([A-Za-z_]\w*)\+?=/u.exec(raw(word));
			if (assignment !== null) {
				if (HEREDOC_DANGEROUS_NAMES.test(assignment[1] ?? "")) return false;
				continue;
			}
			if (raw(word) !== word.value || !HEREDOC_LEADING_WORDS.has(word.value)) break;
		}
		const head = words[at];
		const args = words.slice(at + 1);
		if (head !== undefined) {
			if (raw(head) !== head.value || /[$`]/u.test(head.value)) return false;
			if (HEREDOC_SETTERS.has(head.value)) {
				for (const word of args) {
					if (word.value.startsWith("-")) continue;
					const name = /^([A-Za-z_]\w*)(?:\+?=|$)/u.exec(raw(word));
					if (name === null || HEREDOC_DANGEROUS_NAMES.test(name[1] ?? "")) return false;
				}
			} else if (HEREDOC_REDEFINERS.has(head.value)) {
				if (!activates || !sourcesActivate(words.slice(at).map(({ value }) => value))) return false;
			}
			if (head.value === "printf" && words.some((word) => word.value.startsWith("-v"))) return false;
		}
		const copies =
			targets.some((target) => written.has(target)) ||
			(head?.value === "tee" && args.some((word) => written.has(word.value)));
		if (copied && head !== undefined) {
			// After a copy nothing may run it, rewrite it elsewhere, or be named like it.
			if (segment.some((token) => /[$`]/u.test(raw(token)) || (token.substitutions?.length ?? 0) > 0)) return false;
			if (outputs.some((output) => /[$`]/u.test(output))) return false;
			if (names.has(basenameToken(head.value))) return false;
			const asksVersion = args.length === 1 && /^(?:--version|-V)$/u.test(args[0]?.value ?? "");
			if (!asksVersion && !HEREDOC_INERT_READERS.has(head.value)) return false;
			// `wc --files0-from` opens the names a copied body holds.
			if (head.value === "wc" && args.some((word) => word.value.startsWith("--f"))) return false;
			if (targets.some((target) => !written.has(target) && target !== "/dev/null" && !/^(?:\d+-?|-)$/u.test(target)))
				return false;
			if (head.value === "tee" && args.some((word) => !word.value.startsWith("-") && !written.has(word.value)))
				return false;
		}
		if (copies) copied = true;
	}
	return true;
}

/**
 * {@link heredocDataTrusted} for a program's body inside `$(...)` or backticks. What the program prints reaches the
 * command around it and may be kept in a variable, so every level of `text` is read, and none of its steps is a shell,
 * takes its name from an expansion, or names a file the line writes.
 */
function nestedDataTrusted(text: string): boolean {
	const { deep, unparsed } = readCommand(text);
	const steps = splitSegments(deep);
	const files = writtenFiles(steps).map(({ value }) => value);
	const runsText = (step: ReadonlyArray<ShellToken>): boolean => {
		const words = shellCommandWords(step);
		const argv = words.map(({ value }) => value);
		const command = argv.slice(commandTokenIndex(argv) ?? argv.length);
		return /[$`]/u.test(command[0] ?? "") || (heredocReader([words]) === "shell" && !sourcesActivate(command));
	};
	const trusted = (level: string): boolean =>
		heredocDataTrusted(level, [], true) &&
		!namedByAnotherStep(level, files) &&
		readCommand(level).tokens.every((token) => (token.substitutions ?? []).every(trusted));
	// A here-document another command reads still has its text in the line.
	const unplaced = deep.some((token) => token.operator && token.value === "<<");
	return !unparsed && !unplaced && !steps.some(runsText) && trusted(text);
}

/** A redefined recipient need not treat stdin as data, even when its original command did. */
function mayRedefineHeredocCopier(command: string): boolean {
	return /\bPATH=|\b(?:alias|function|source|eval|enable|hash)\b|\(\s*\)|(?:^|[\s;&|])\.[ \t]/u.test(command);
}

/**
 * Who asks: the safety rails; the rules that judge a script where it is written (trust, damage patterns, hidden
 * content), for which a body copied into a file that can execute stays commands; the secret-path rules, for which a
 * program's body may name a file it opens, so only a copied one is data; or a reading of what the call writes (a check's
 * exit scope, the finish contract, a `>` in a body), which also takes a quoted body as data unless a later step may run
 * its copy ({@link mayRunHeredocOutputs}).
 */
export type HeredocRule = "rails" | "scripts" | "paths" | "writes";

let scriptsHeld = false;

/**
 * Run a judgement of a call, given whether a sandbox holds that call. Only then is a program's here-document data to the
 * damage rules; outside one, and outside a judgement, they read the script for what it deletes or pushes.
 */
export function judgeScripts<T>(held: boolean, judge: () => T): T {
	const outer = scriptsHeld;
	scriptsHeld = held;
	try {
		return judge();
	} finally {
		scriptsHeld = outer;
	}
}

/** Whether a step that is no plain reader names one of `files`, so it may run it. */
function namedByAnotherStep(text: string, files: ReadonlyArray<string>): boolean {
	const names = files.map((file) => basenameToken(file).toLowerCase());
	return splitSegments(readCommand(text).tokens).some((segment) => {
		const words = shellCommandArguments(segment);
		const at = commandTokenIndex(words);
		if (at === null || HEREDOC_INERT_READERS.has(words[at] ?? "")) return false;
		return words.some((word) => names.some((name) => name === "" || word.toLowerCase().includes(name)));
	});
}

/**
 * The here-document bodies of `command` that `rule` reads as text for their reader, not as commands. A rule a script's
 * words cannot break (trust, settings, what reaches outward) passes `held` itself: to it a program's body is always data.
 */
export function dataHeredocBodies(command: string, rule: HeredocRule, held = scriptsHeld): HeredocBody[] {
	if (!command.includes("<<")) return [];
	const bodies = heredocBodies(command);
	const data = bodies.filter(heredocIsData);
	if (data.length === 0) return data;
	const outside = withoutBodies(command, bodies);
	// A here-document the scanner could not place leaves its body in the line.
	if (readCommand(outside).tokens.some((token) => token.operator && token.value === "<<")) return [];
	const copies = data.flatMap((body) => (body.reader === "copied" ? body.copies : []));
	const plain = heredocDataTrusted(outside, [], true);
	const copied = plain && heredocDataTrusted(outside, copies);
	const nested = plain && data.some((body) => body.nested) && nestedDataTrusted(outside);
	const written = rule === "writes" && !mayRunHeredocOutputs(outside, copies);
	return data.filter((body) => {
		if (written && body.quoted && !body.nested) return true;
		// What a program prints is not its body, so only a step that names the file it went to counts.
		if (body.reader === "program")
			return (
				(held || rule === "writes") &&
				rule !== "paths" &&
				(body.nested ? nested : plain && !namedByAnotherStep(outside, body.copies))
			);
		return copied && (rule !== "scripts" || !body.copies.some((copy) => isExecutableTrustTarget(copy, body.text)));
	});
}

/** The command without the here-document bodies `rule` reads as data; the substitutions the shell runs in one stay. */
export const withoutDataHeredocBodies = (command: string, rule: HeredocRule = "rails", held = scriptsHeld): string =>
	withoutBodies(command, dataHeredocBodies(command, rule, held), true);

/**
 * A command with its locale quotes (`$"..."`) read as the plain double quotes
 * bash runs them as when no message catalog translates them, or null (#419).
 * Every `$"` is rewritten, so the result is accepted only when it scans to the
 * same words and operators as the original and hides nothing: a `$"` that was
 * not a locale opener (inside single quotes, after a backslash) changes a word
 * and is refused, as is an ANSI-C escape that cannot be decoded.
 */
export function decodedLocaleQuoting(command: string): string | null {
	const decoded = command.replaceAll('$"', '"');
	if (decoded === command) return null;
	const before = readCommand(command).deep;
	const after = readCommand(decoded).deep;
	if (after.some((token) => token.hiddenContent) || before.length !== after.length) return null;
	const same = before.every(
		(token, index) => token.value === after[index]?.value && token.operator === after[index]?.operator,
	);
	return same ? decoded : null;
}

/**
 * The words of a command for the secret-path rail, those of its here-document bodies from `bodyStart` on read apart from
 * the rest. A copied body names no file. A program's body may open one, so its words stay; its bare wildcards (`/**`) do
 * not count, since no shell fills them in.
 */
export function scanCredentialHeredocTokens(
	command: string,
): { tokens: ShellToken[]; topLevelCount: number; bodyStart: number } | null {
	const bodies = heredocBodies(command);
	if (bodies.length === 0) return null;
	const data = new Set(dataHeredocBodies(command, "rails", true).map((body) => body.start));
	const heads = new Set(bodies.flatMap((body) => body.head));
	// A program's body in a substitution is blanked where it stands, but for what the shell runs in it.
	let text = command;
	const blank = (from: number, to: number): void => {
		text = `${text.slice(0, from)}${" ".repeat(to - from)}${text.slice(to)}`;
	};
	for (const body of bodies.filter(({ nested, start }) => nested && data.has(start))) {
		blank(body.head[0] ?? 0, body.headEnd);
		let from = body.start;
		for (const found of body.substitutions) {
			blank(from, found.start);
			from = found.start + found.text.length;
		}
		blank(from, body.end);
	}
	const flat = bodies.filter(({ nested }) => !nested);
	const top = scanShellText(text, flat).filter((token) => !heads.has(token.start));
	const outer = scanTokensDeep(top);
	const inert: ShellToken[] = [];
	for (const body of bodies) {
		const isData = data.has(body.start);
		if (isData ? body.reader === "copied" : body.nested) continue;
		let text = body.text;
		for (const sub of body.substitutions) text = text.replace(sub.text, " ".repeat(sub.text.length));
		for (const chunk of isData ? text.split("\n") : [text]) {
			const words = scanShellText(chunk);
			for (const [index, token] of scanTokensDeep(words).entries()) {
				if (!token.operator) (isData && index < words.length && !token.substitutions?.length ? inert : outer).push(token);
			}
		}
	}
	return { tokens: outer.concat(inert), topLevelCount: top.length, bodyStart: outer.length };
}

/** Expand a pre-scanned token slice through substitutions and inline shell scripts up to `INNER_SHELL_MAX_DEPTH`. */
function scanTokensDeep(tokens: ReadonlyArray<ShellToken>, depth = 0): ShellToken[] {
	if (depth >= INNER_SHELL_MAX_DEPTH) return [...tokens];
	const inner = tokens.flatMap((token) =>
		(token.substitutions ?? []).flatMap((script) => [
			{ value: ";", operator: true, quoted: false, start: token.start, end: token.start },
			...scanTokensDeep(scanShellLike(script), depth + 1),
		]),
	);
	for (const segment of splitSegments(tokens)) {
		const script = segmentShellScript(shellCommandArguments(segment));
		if (typeof script === "string") {
			inner.push({ value: ";", operator: true, quoted: false, start: 0, end: 0 });
			for (const nested of scanTokensDeep(scanShellLike(script), depth + 1)) inner.push(nested);
		}
	}
	return [...tokens, ...inner];
}
