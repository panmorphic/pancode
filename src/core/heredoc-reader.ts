// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { basenameToken, commandTokenIndex } from "./command-token.js";
import type { ShellToken } from "./shell-scan.js";

/**
 * Who reads a here-document body: a shell, a program that is no shell, a command that only passes the text on (to its
 * output, to files, or nowhere), or a reader nothing here knows. Only a program's body and a copied one are data.
 */
export type HeredocReader = "shell" | "program" | "copied" | "unknown";

const readers = (reader: HeredocReader, names: string): Array<[string, HeredocReader]> =>
	names.split(" ").map((name) => [name, reader]);

const INTERPRETERS = "python pypy node deno bun tsx ts-node ruby perl php lua luajit julia r rscript";
const DATABASES = "psql mysql mariadb sqlite duckdb";

/** Readers by name, a version suffix dropped (`python3.12`). */
const HEREDOC_READERS: ReadonlyMap<string, HeredocReader> = new Map([
	...readers("shell", "sh bash dash zsh ksh mksh ash fish csh tcsh rbash busybox source . eval exec xargs parallel"),
	...readers("shell", "make gmake ssh su runuser script expect at batch crontab"),
	...readers("program", `${INTERPRETERS} ${DATABASES} bc gh glab curl patch openssl gpg wc`),
	...readers("copied", "cat tee : true false echo printf pwd grep egrep fgrep rg head tail sort uniq cut tr nl rev"),
	...readers("copied", "tac fold fmt column paste comm diff cmp md5sum sha1sum sha256sum jq yq iconv base64 xxd od"),
]);

/** Commands that never read their input, so nothing of a body reaches the next stage. */
const NON_READERS: ReadonlySet<string> = new Set([":", "true", "false", "echo", "printf", "pwd"]);

/**
 * Each is matched against a program's name and one argument. Code on the line may hand the input to a shell: a short
 * option with a code letter anywhere (`-ne'system$_'`, and by its looks `-Werror`), a long one, a subcommand, `<(...)`.
 */
const RUNS_CODE = /^\S+ (?:-(?!-).*[ceEprR]|--(?:ev|pri|proc|run)|(?:eval|exec|task|timeit|x)$|<\()|^php\S* -B/su;
/** A database client starts one itself: `\! sh`, `` \set x `sh` ``, `-o '|sh'`, `.shell sh`, `system sh`. */
const RUNS_SHELL = /[\\`]|\|.|\s\.s[hy]|system\s/isu;
/** A list of file names is opened, not read; `sort` starts a program to compress with, `gh codespace ssh` a shell. */
const OPENS_NAMES = /^(?:wc|sort) --(?:f|co)|^\S+ (?:--files0.*|ssh)$/su;

const unversioned = (name: string): string => name.replace(/[\d.]+$/u, "");
const readerNamed = (word: string): HeredocReader | undefined => {
	const name = basenameToken(word);
	return HEREDOC_READERS.get(name) ?? HEREDOC_READERS.get(unversioned(name));
};

/**
 * The reader of a here-document on the first of `stages`: the words of each command of its pipeline from there on. A
 * later stage that is a shell runs whatever the first one prints, and what a copying command prints the next one reads.
 */
export function heredocReader(stages: ReadonlyArray<ReadonlyArray<ShellToken>>): HeredocReader {
	const [words = [], ...rest] = stages;
	const next = rest.length > 0 ? heredocReader(rest) : null;
	const argv = words.map((token) => token.value);
	const at = commandTokenIndex(argv);
	const word = at === null ? "" : (argv[at] ?? "");
	const args = argv.slice((at ?? -1) + 1);
	const name = basenameToken(word);
	const named = readerNamed(word);
	// `docker exec -i c sh` and `bun run sh` name the shell they start.
	const starts = named === undefined || name === "bun";
	if ([next, named].includes("shell") || (starts && args.some((arg) => readerNamed(arg) === "shell"))) return "shell";
	// A workspace file named like a reader may be any program; an environment's `bin/python` is that interpreter.
	if (at === null || words[at]?.hiddenContent || /[$`]/u.test(word) || /^(?!.*\bbin\/[^/]+$).*\//u.test(word))
		return "unknown";
	// `uv run python -` reads as `python -`, and `uv run -` is Python itself.
	if (/^(?:uv|poetry|pdm|pipenv)$/u.test(name) && args[0] === "run") {
		const inner = args.findIndex((arg, index) => index > 0 && (arg === "-" || !arg.startsWith("-")));
		if (args[inner] === "-") return "program";
		return inner === -1 ? "unknown" : heredocReader([words.slice(at + 1 + inner), ...rest]);
	}
	if (name === "git") return args[0] === "commit" && commitReadsMessage(args.slice(1)) ? "copied" : "unknown";
	const among = (names: string): boolean => names.split(" ").includes(unversioned(name));
	const turns = among(INTERPRETERS) ? RUNS_CODE : among(DATABASES) ? RUNS_SHELL : OPENS_NAMES;
	if (args.some((arg) => turns.test(`${name} ${arg}`))) return "unknown";
	return named === "copied" && next !== null && !NON_READERS.has(name) ? next : (named ?? "unknown");
}

/** `git commit` flags that take no value and read nothing (`-p`, `-e` and `--interactive` read the terminal). */
const COMMIT_FLAGS: ReadonlySet<string> = new Set([
	"--all",
	"--quiet",
	"--verbose",
	"--signoff",
	"--no-signoff",
	"--no-verify",
	"--allow-empty",
	"--allow-empty-message",
	"--no-edit",
	"--amend",
	"--no-post-rewrite",
	"--no-gpg-sign",
	"--reset-author",
	"--only",
	"--include",
	"--status",
	"--no-status",
]);
const COMMIT_SHORT_FLAGS = /^[aqvsnoi]$/u;
/** `git commit` options whose value is the next word or follows `=`; `--file` is the message source. */
const COMMIT_VALUES: ReadonlySet<string> = new Set(["--file", "--author", "--date", "--cleanup", "--trailer"]);

/**
 * Whether `git commit` arguments (after `commit`) read standard input only as the message: one `-F`/`--file` whose
 * value is `-`, every other option known and its value consumed, so `-m --file=-` or `--author=-F-` is a value, not
 * a message source. Any other option (`--pathspec-from-file`, `-p`, an abbreviation) fails the reading.
 */
function commitReadsMessage(args: ReadonlyArray<string>): boolean {
	let files = 0;
	let stdin = false;
	const take = (option: string, value: string | undefined): boolean => {
		if (value === undefined) return false;
		if (option === "--file") {
			files += 1;
			stdin = value === "-";
		}
		return true;
	};
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index] as string;
		if (arg === "--") break;
		if (!arg.startsWith("-") || arg === "-") continue;
		if (arg.startsWith("--")) {
			const equals = arg.indexOf("=");
			const option = equals === -1 ? arg : arg.slice(0, equals);
			if (COMMIT_FLAGS.has(arg)) continue;
			if (!COMMIT_VALUES.has(option)) return false;
			if (equals === -1) index += 1;
			if (!take(option, equals === -1 ? args[index] : arg.slice(equals + 1))) return false;
			continue;
		}
		// A short cluster: flags, then at most one `F` whose value is the rest of the word or the next one.
		for (let at = 1; at < arg.length; at += 1) {
			const flag = arg[at] as string;
			if (COMMIT_SHORT_FLAGS.test(flag)) continue;
			if (flag !== "F") return false;
			const attached = at + 1 < arg.length;
			if (!attached) index += 1;
			if (!take("--file", attached ? arg.slice(at + 1) : args[index])) return false;
			break;
		}
	}
	return files === 1 && stdin;
}
