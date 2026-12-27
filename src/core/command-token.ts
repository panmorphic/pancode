// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { commandName } from "./command-words.js";

/**
 * The programs that run the command written after them, one row each, and the one reader that says where that command
 * starts. Options are written as `-u:` (takes the next word, or the rest of its own), `-i?` (takes only the rest of
 * its own) and `-v` (stands alone); a long option may always carry `=value`.
 */
interface Wrapper {
	/** Options that leave the command, its directory and its exit status as they are without the wrapper. */
	readonly plain?: string;
	/** Options of known shape that change something else: a file written, a detached run, no run at all. */
	readonly other?: string;
	/** Options that run the command in another directory, or from a string split again. */
	readonly moves?: string;
	/** Options that name the text the words from input replace, `{}` when none does. */
	readonly fills?: string;
	/** The word between the options and the command: a duration, a CPU mask, a priority, a lock file. */
	readonly operand?: RegExp;
	/** `NAME=value` words may stand before the command. */
	readonly assigns?: true;
	/** What the command's own words do not tell: another user, words read from input, or an effect of the wrapper. */
	readonly changes?: "user" | "input" | "effect";
}

const WRAPPERS: ReadonlyMap<string, Wrapper> = new Map<string, Wrapper>([
	["command", { plain: "-p", other: "-v -V" }],
	["builtin", {}],
	["exec", { other: "-c -l -a:" }],
	["time", { plain: "-p --portability -v --verbose -q --quiet -f: --format:", other: "-o: --output: -a --append" }],
	[
		"env",
		{
			plain: "- -i --ignore-environment -v --debug -u: --unset:",
			moves: "-C: --chdir: -S: --split-string:",
			assigns: true,
		},
	],
	["nohup", {}],
	["setsid", { plain: "-w --wait -c --ctty", other: "-f --fork" }],
	["nice", { plain: "-n: --adjustment:" }],
	["ionice", { plain: "-t --ignore -c: --class: -n: --classdata:", other: "-p: --pid: -P: --pgid: -u: --uid:" }],
	["stdbuf", { plain: "-i: --input: -o: --output: -e: --error:" }],
	["unbuffer", { plain: "-p" }],
	[
		"timeout",
		{
			plain: "-v --verbose --preserve-status -p --foreground -f -k: --kill-after: -s: --signal:",
			operand: /^\d+(?:\.\d+)?[smhd]?$/u,
		},
	],
	["taskset", { plain: "-a --all-tasks -c --cpu-list", other: "-p --pid", operand: /./u }],
	[
		"chrt",
		{
			plain:
				"-a --all-tasks -b --batch -d --deadline -f --fifo -i --idle -o --other -r --rr -R --reset-on-fork -v --verbose -T: --sched-runtime: -P: --sched-period: -D: --sched-deadline:",
			other: "-m --max -p --pid",
			operand: /^\d+$/u,
		},
	],
	[
		"xvfb-run",
		{
			other:
				"-a --auto-servernum -l --listen-tcp -e: --error-file: -f: --auth-file: -n: --server-num: -p: --xauth-protocol: -s: --server-args: -w: --wait:",
			changes: "effect",
		},
	],
	[
		"flock",
		{
			other:
				"-s --shared -x -e --exclusive -n --nb --nonblock -u --unlock -o --close -F --no-fork --verbose -w: --wait: --timeout: -E: --conflict-exit-code:",
			operand: /./u,
			changes: "effect",
		},
	],
	[
		"watch",
		{
			other:
				"-b --beep -c --color -C --no-color -d --differences -e --errexit -g --chgexit -p --precise -r --no-rerun -t --no-title -w --no-wrap -x --exec -n: --interval: -q: --equexit: -s: --shotsdir:",
			changes: "effect",
		},
	],
	["busybox", { changes: "effect" }],
	["corepack", {}],
	[
		"sudo",
		{
			plain:
				"-E --preserve-env -H --set-home -k --reset-timestamp -n --non-interactive -P -S --stdin -A --askpass -u: --user: -g: --group: -p: --prompt: -C: --close-from: -r: --role: -t: --type: -T: --command-timeout:",
			other:
				"-b --background -B --bell -e --edit -i --login -K --remove-timestamp -l --list -N --no-update -s --shell -v --validate -h: --host: -R: --chroot: -U: --other-user:",
			moves: "-D: --chdir:",
			assigns: true,
			changes: "user",
		},
	],
	["doas", { plain: "-n -u:", other: "-a: -C: -L -s", changes: "user" }],
	[
		"xargs",
		{
			plain:
				"-0 --null -r --no-run-if-empty -t --verbose -x --exit -o --open-tty -n: --max-args: -L: --max-lines -s: --max-chars: -P: --max-procs: -d: --delimiter: -E: --eof -a: --arg-file:",
			fills: "-I: -i? --replace",
			other: "-e? -l? -p --interactive --process-slot-var: --show-limits -J: -R:",
			changes: "input",
		},
	],
]);

export const WRAPPER_NAMES: ReadonlyArray<string> = [...WRAPPERS.keys()];

/** Each wrapper's options by name: how a value is written, and which list of its row names it. */
const OPTIONS: ReadonlyMap<string, ReadonlyMap<string, { value: string; kind: string }>> = new Map(
	[...WRAPPERS].map(([name, row]) => [
		name,
		new Map(
			(["plain", "other", "moves", "fills"] as const).flatMap((kind) =>
				(row[kind]?.split(" ") ?? []).map((option) => {
					const value = /[:?]$/u.exec(option)?.[0] ?? "";
					return [value === "" ? option : option.slice(0, -1), { value, kind }] as const;
				}),
			),
		),
	]),
);

/** Package managers `corepack <manager>` runs with the rest of the words unchanged (CLI-P24). */
const COREPACK_MANAGERS: ReadonlySet<string> = new Set(["npm", "npx", "pnpm", "yarn"]);

export interface WrapperReading {
	readonly name: string;
	/** The wrapper as written, a path included. */
	readonly word: string;
	readonly changes: Wrapper["changes"];
	/** Where the command it runs starts, or null when none follows or the wrapper only describes it. */
	readonly next: number | null;
	/** Whether the command runs as it would without the wrapper, but for what `changes` names. */
	readonly plain: boolean;
	/** False when an option is not in the table: it is taken as one word, and `next` is a guess. */
	readonly readable: boolean;
	/** Words that stand between its options and the command. */
	readonly operands: 0 | 1;
	/** Values of the options that move the command, with the word that holds each and where in it the value starts. */
	readonly moves: ReadonlyArray<{ option: string; value: string; index: number; prefix: number }>;
	/** The string it hands `sh -c`: what follows `flock FILE -c`, or the words `watch` joins. */
	readonly script: string | undefined;
	/** The text the words from input replace, when an option names it. */
	readonly fills: string | undefined;
}

/** A word a shell reads back as it stands. */
const PLAIN_WORD = /^[\w@%+=:,./-]+$/u;

/** Reads the wrapper standing at `at`, named bare or by path; undefined when the word there is none. */
export function readWrapper(argv: ReadonlyArray<string>, at: number): WrapperReading | undefined {
	const name = commandName(argv[at] ?? "");
	const row = WRAPPERS.get(name);
	const options = OPTIONS.get(name);
	if (row === undefined || options === undefined) return undefined;
	const moves: Array<{ option: string; value: string; index: number; prefix: number }> = [];
	let plain = true;
	let readable = true;
	let split = false;
	let joins = name === "watch";
	let fills: string | undefined;
	let index = at + 1;
	for (; !split; index += 1) {
		const word = argv[index] ?? "";
		if (word === "--") {
			index += 1;
			break;
		}
		if (!word.startsWith("-") || (word === "-" && !options.has("-"))) break;
		// `nice -5` and `nice --5` name the adjustment itself.
		if (name === "nice" && /^--?\d+$/u.test(word)) continue;
		const long = word.startsWith("--") || word === "-";
		for (let letter = 1; letter < (long ? 2 : word.length); letter += 1) {
			const equals = long ? word.indexOf("=") : -1;
			const option = long ? word.slice(0, equals === -1 ? undefined : equals) : `-${word[letter]}`;
			const known = options.get(option);
			if (option === "-x" || option === "--exec") joins = false;
			if (known?.kind !== "plain" && known?.kind !== "fills") plain = false;
			if (known === undefined) {
				readable = false;
				break;
			}
			if (known.value === "" && equals === -1) continue;
			const attached = long ? equals + 1 : letter + 1 < word.length ? letter + 1 : 0;
			if (attached === 0) {
				if (known.value === "?") break;
				index += 1;
			}
			const value = argv[index]?.slice(attached);
			if (value === undefined) plain = false;
			else if (known.kind === "moves") moves.push({ option, value, index, prefix: attached });
			else if (known.kind === "fills") fills = value;
			// What follows `env -S STR` belongs to the command STR starts.
			split = option === "-S" || option === "--split-string";
			break;
		}
	}
	if (row.assigns) while (isEnvAssignment(argv[index] ?? "")) index += 1;
	if (row.operand !== undefined) {
		if (!row.operand.test(argv[index] ?? "")) plain = false;
		index += 1;
	}
	const words = argv.slice(index);
	let script: string | undefined;
	if (joins && !words.every((word) => PLAIN_WORD.test(word))) script = words.join(" ");
	else if (name === "flock" && /^(?:-c|--command)$/u.test(words[0] ?? "")) script = words[1];
	// A dash word after the operand is no command, and a quoted first word of `watch` is more than one.
	const describes =
		(row.operand !== undefined && words[0]?.startsWith("-") === true) ||
		(script !== undefined && !PLAIN_WORD.test(words[0] ?? "")) ||
		(name === "command" && argv.slice(at + 1, index).some((word) => /^-[a-zA-Z]*[vV]/u.test(word))) ||
		(name === "corepack" && !COREPACK_MANAGERS.has(argv[index] ?? ""));
	return {
		name,
		word: argv[at] ?? "",
		changes: row.changes,
		next: describes || index >= argv.length ? null : index,
		plain: plain && !describes,
		readable,
		operands: row.operand === undefined ? 0 : 1,
		moves,
		script,
		fills,
	};
}

/**
 * The command a wrapper runs and whose exit status it returns: `[]` when it runs none, null when its options do more
 * than that or cannot be read with certainty (`env -S`, `env -C`, `command -v`, `sudo -b`, `ionice -p`, any option
 * outside the table), undefined when the program is no wrapper or has an effect of its own (`flock`, `watch`). Callers
 * that grant something on the inner command hold a privilege wrapper, or one that takes its arguments from input,
 * against it by name.
 */
export function wrappedCommand(argv: ReadonlyArray<string>): ReadonlyArray<string> | null | undefined {
	const reading = readWrapper(argv, 0);
	if (reading === undefined || reading.changes === "effect") return undefined;
	return reading.plain ? argv.slice(reading.next ?? argv.length) : null;
}

/** Every wrapper in `argv` up to and including the word at `through`. */
export function wrappersThrough(argv: ReadonlyArray<string>, through: number): ReadonlyArray<WrapperReading> {
	return argv.slice(0, through + 1).flatMap((_word, at) => readWrapper(argv, at) ?? []);
}

/**
 * Reserved words that can stand before a command in the same segment: a brace
 * group, a negation, and the heads of if, loop, and else bodies. Without them
 * `if true; then cd /x; fi` read `then` as the command and hid the cd.
 */
export const SHELL_RESERVED_PREFIXES: ReadonlySet<string> = new Set([
	"{",
	"!",
	"if",
	"then",
	"elif",
	"else",
	"while",
	"until",
	"do",
	"time",
]);

/** Every wrapper whose command stands complete in its words. xargs adds operands no word shows. */
const showsWholeCommand = (wrapper: WrapperReading): boolean => wrapper.changes !== "input";

/** Every wrapper, xargs included: for a rule that asks which program runs, not on what. */
export const anyWrapper = (): boolean => true;

/**
 * Where the command that really runs stands in `segment`, past reserved words, assignments and the wrappers `accepts`
 * takes; null when no command stands there. A wrapper that runs nothing (`command -v rm`, a bare `env`) is the command.
 */
export function commandTokenIndex(
	segment: ReadonlyArray<string>,
	start = 0,
	accepts: (wrapper: WrapperReading) => boolean = showsWholeCommand,
): number | null {
	let index = start;
	while (index < segment.length) {
		const token = segment[index] ?? "";
		if ((token !== "time" && SHELL_RESERVED_PREFIXES.has(token)) || isEnvAssignment(token)) {
			index += 1;
			continue;
		}
		const wrapper = readWrapper(segment, index);
		if (wrapper === undefined || !accepts(wrapper) || wrapper.next === null) return index;
		index = wrapper.next;
	}
	return null;
}

/**
 * The command that really runs, through every wrapper and the `-exec`, `-execdir`, `-ok` or `-okdir` of a `find`: its
 * index, the programs passed on the way to it, and whether some of its words come from input.
 */
export function wrappedCommandIndex(argv: ReadonlyArray<string>): {
	index: number;
	passed: ReadonlyArray<Pick<WrapperReading, "word" | "changes" | "script" | "fills">>;
	fromInput: boolean;
} | null {
	const passed: Array<Pick<WrapperReading, "word" | "changes" | "script" | "fills">> = [];
	const passes = (wrapper: WrapperReading): boolean => passed.push(wrapper) > 0;
	let index = commandTokenIndex(argv, 0, passes);
	while (index !== null && basenameToken(argv[index]) === "find") {
		const from = index;
		passed.push({ word: argv[from] ?? "", changes: "input", script: undefined, fills: undefined });
		const exec = argv.findIndex((word, at) => at > from && /^-(?:exec|execdir|ok|okdir)$/u.test(word));
		index = exec === -1 ? null : commandTokenIndex(argv, exec + 1, passes);
	}
	return index === null ? null : { index, passed, fromInput: passed.some(({ changes }) => changes === "input") };
}

export const NO_WRAPPERS = (): ReadonlyArray<string> => [];

export function isEnvAssignment(token: string): boolean {
	return /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(token);
}

/** True for a command word that names a file by a relative path (`./x`, `bin/x`), not a bare name or absolute path. */
export function isRelativeCommandPath(token: string | undefined): boolean {
	if (token === undefined) return false;
	const normalized = token.replace(/\\/g, "/");
	return (
		normalized.includes("/") &&
		!normalized.startsWith("/") &&
		!normalized.startsWith("~") &&
		!/^[A-Za-z]:\//u.test(normalized)
	);
}

export function basenameToken(token: string | undefined): string {
	if (token === undefined) return "";
	const normalized = token.replace(/\\/g, "/");
	const basename = normalized.slice(normalized.lastIndexOf("/") + 1);
	return basename.toLowerCase();
}
