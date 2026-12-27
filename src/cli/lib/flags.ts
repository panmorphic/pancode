// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Declarative flag parsing for a CLI leaf (CLI conventions C4 and C5).
 *
 * - Every value flag accepts `--flag value` and `--flag=value`.
 * - A value flag never takes a token starting with `--` as its value unless the
 *   flag is declared free text (`run --verify`).
 * - A flag the leaf does not declare is an `unknown_flag` error, never ignored.
 * - An empty value is a missing one: `--out=$UNSET` never means "no path".
 * - `--` ends the flags; `-` alone is a positional (stdin by convention).
 *
 * `readCommand` reads a whole command from its spec and reports what is wrong. `parseCommandFlags` is its flag half,
 * whose errors come back as values.
 * Leaf of the CLI lib: imports only other CLI lib modules and light core leaves.
 */

import { parseDuration } from "../../core/duration.js";
import { EXIT_CODES } from "../../core/exit-codes.js";
import { didYouMean } from "./did-you-mean.js";
import {
	type CommandSpec,
	commandArguments,
	type FlagDeclaration,
	type FlagDeclarations,
	helpRequested,
	type PositionalDeclaration,
	positionalName,
} from "./help.js";
import { type TextSink, writeCliFailure } from "./json-out.js";
import type { ErrorSlug } from "./slugs.js";

type Text<F> = F extends { readonly choices: readonly (infer C)[] } ? C : string;

type FlagValue<F extends FlagDeclaration> = F extends { readonly kind: "boolean" }
	? boolean
	: F extends { readonly kind: "duration" | "count" }
		? number
		: F extends { readonly repeatable: true }
			? Text<F>[]
			: F extends { readonly bare: true }
				? Text<F> | true
				: Text<F>;

/** Parsed values keyed like the declarations; an absent flag is absent. Durations are whole milliseconds. */
type FlagValues<D extends FlagDeclarations> = { [K in keyof D]?: FlagValue<D[K]> };

/** Flags `readCommand` refuses to go without. One of several rivals may be absent, so those stay optional. */
type RequiredFlags<D extends FlagDeclarations> = {
	[K in keyof D]: D[K] extends { readonly required: true; readonly conflicts?: never } ? K : never;
}[keyof D];

type FlagParseFailure = { readonly ok: false; readonly slug: ErrorSlug; readonly message: string };
type FlagParseResult<D extends FlagDeclarations> =
	| { readonly ok: true; readonly flags: FlagValues<D>; readonly positional: string[] }
	| FlagParseFailure;

type Operands<P> = P extends readonly [infer Head, ...infer Tail]
	? Head extends { readonly variadic: true }
		? Text<Head>[]
		: Head extends { readonly optional: true }
			? [Text<Head>?, ...Operands<Tail>]
			: [Text<Head>, ...Operands<Tail>]
	: [];

type FlagsOf<S> = S extends { readonly flags: infer D extends FlagDeclarations } ? D : Record<never, never>;

type DeclaredFlags<D extends FlagDeclarations> = FlagValues<D> & { [K in RequiredFlags<D>]: FlagValue<D[K]> };

/** The flags `readCommand` returns for a spec: `CommandFlags<typeof LAND>`. */
export type CommandFlags<S> = DeclaredFlags<FlagsOf<S>>;

interface ParsedCommand<S extends CommandSpec> {
	readonly flags: CommandFlags<S>;
	readonly positional: S extends { readonly positionals: infer P } ? Operands<P> : [];
	/** Report what the declaration cannot say is wrong, as the parser reports its own findings; returns the exit code. */
	readonly usageError: (message: string, slug?: ErrorSlug) => number;
}

/** `text`, `text or json`, `text, json or stream-json`. */
function choiceList(choices: readonly string[]): string {
	return choices.length < 2 ? choices.join("") : `${choices.slice(0, -1).join(", ")} or ${choices.at(-1)}`;
}

export function parseCommandFlags<const D extends FlagDeclarations>(
	argv: ReadonlyArray<string>,
	declarations: D,
): FlagParseResult<D> {
	const values: Record<string, boolean | number | string | string[]> = {};
	const positional: string[] = [];
	const byShort = new Map<string, string>();
	for (const [name, declaration] of Object.entries(declarations)) {
		if (declaration.short !== undefined) byShort.set(declaration.short, name);
	}
	const usage = (message: string): FlagParseFailure => ({ ok: false, slug: "usage", message });

	for (let i = 0; i < argv.length; i += 1) {
		const token = argv[i] as string;
		if (token === "--") {
			positional.push(...argv.slice(i + 1));
			break;
		}
		if (token === "-" || !token.startsWith("-")) {
			positional.push(token);
			continue;
		}
		const isLong = token.startsWith("--");
		const equals = isLong ? token.indexOf("=") : -1;
		const spelled = equals === -1 ? token : token.slice(0, equals);
		const name = isLong ? spelled.slice(2) : byShort.get(spelled.slice(1));
		const declaration = name === undefined ? undefined : declarations[name];
		if (name === undefined || declaration === undefined) {
			const suggestion = isLong
				? didYouMean(
						spelled,
						Object.keys(declarations)
							.filter((known) => declarations[known]?.hidden !== true)
							.map((known) => `--${known}`),
					)
				: "";
			return { ok: false, slug: "unknown_flag", message: `unknown flag: ${spelled}${suggestion}` };
		}
		if (declaration.kind === "boolean") {
			if (equals !== -1) return usage(`${spelled} takes no value`);
			values[name] = true;
			continue;
		}
		let raw: string;
		if (equals !== -1) raw = token.slice(equals + 1);
		else {
			const next = argv[i + 1];
			const freeText = declaration.kind === "value" && declaration.freeText === true;
			const bare = declaration.kind === "value" && declaration.bare === true;
			const pattern = declaration.kind === "value" && bare ? declaration.pattern : undefined;
			const absent =
				next === undefined ||
				(next.startsWith(bare ? "-" : "--") && !freeText) ||
				(pattern !== undefined && !pattern.test(next));
			if (absent && bare) {
				values[name] = true;
				continue;
			}
			if (absent) return usage(`${spelled} requires a value`);
			raw = next;
			i += 1;
		}
		if (raw.length === 0) return usage(`${spelled} requires a value`);
		const repeatable = declaration.kind === "value" && declaration.repeatable === true;
		const previous = values[name];
		if (previous !== undefined && !repeatable) return usage(`${spelled} given more than once`);
		if (declaration.kind === "duration") {
			const duration = parseDuration(raw, {
				bareUnit: declaration.bareUnit,
				...(declaration.allowZero !== undefined ? { allowZero: declaration.allowZero } : {}),
			});
			if (!duration.ok) return usage(`${spelled}: ${duration.message}`);
			if (declaration.max !== undefined && duration.ms > declaration.max) {
				return usage(`${spelled} must be no longer than ${Math.floor(declaration.max / 1000)} seconds`);
			}
			values[name] = duration.ms;
		} else if (declaration.kind === "count") {
			const { min = 1, max } = declaration;
			const count = Number(raw);
			if (!/^\d+$/u.test(raw) || !Number.isSafeInteger(count) || count < min || (max !== undefined && count > max)) {
				return usage(
					`${spelled} takes a whole number ${max !== undefined ? `from ${min} to ${max}` : `of ${min} or more`}`,
				);
			}
			values[name] = count;
		} else if (declaration.choices !== undefined && !declaration.choices.includes(raw)) {
			return usage(`${spelled} takes ${choiceList(declaration.choices)}, got '${raw}'`);
		} else if (declaration.pattern?.test(raw) === false) {
			return usage(`${spelled} takes <${declaration.value}>, got '${raw}'`);
		} else if (repeatable) {
			values[name] = [...(Array.isArray(previous) ? previous : []), raw];
		} else {
			values[name] = raw;
		}
	}
	return { ok: true, flags: values as FlagValues<D>, positional };
}

/** What the declarations say about the arguments together: how many operands, what is missing, what does not go together. */
function argumentFault(spec: CommandSpec, flags: object, positional: readonly string[]): FlagParseFailure | null {
	const usage = (message: string): FlagParseFailure => ({ ok: false, slug: "usage", message });
	const operands: readonly PositionalDeclaration[] = spec.positionals ?? [];
	if (positional.length > operands.length && operands.at(-1)?.variadic !== true) {
		return usage(`unexpected argument: ${positional[operands.length]}`);
	}
	const given = new Set(Object.keys(flags).map((name) => `--${name}`));
	for (const [index, operand] of operands.entries()) {
		const text = positional[index];
		if (text === undefined) continue;
		if (operand.choices !== undefined && !operand.choices.includes(text)) {
			return usage(`expected ${choiceList(operand.choices)}, got '${text}'`);
		}
		given.add(positionalName(operand));
	}
	const args = commandArguments(spec);
	for (const arg of args) {
		const rival = arg.conflicts.find((name) => given.has(name));
		if (given.has(arg.name)) {
			if (rival !== undefined) {
				return { ok: false, slug: "flag_conflict", message: `${arg.name} does not go with ${rival}` };
			}
			if (arg.needs !== undefined && !given.has(arg.needs)) return usage(`${arg.name} requires ${arg.needs}`);
			continue;
		}
		if (!arg.required || rival !== undefined) continue;
		const either = args.filter((other) => other === arg || arg.conflicts.includes(other.name));
		return usage(`missing ${choiceList(either.map((other) => other.text))}`);
	}
	return null;
}

/**
 * A group's arguments with its command words first: `archive --json import x` reads as `archive import --json x`, so
 * every command finds its verb in the same place. A flag before the verb takes the next word when each command that
 * declares it gives it a value.
 */
export function commandWordsFirst(
	commands: ReadonlyArray<CommandSpec>,
	group: string,
	argv: ReadonlyArray<string>,
): string[] {
	const path = [group];
	const flags: string[] = [];
	let at = 0;
	for (let token = argv[0]; token !== undefined && token !== "--"; token = argv[at]) {
		if (token.startsWith("-") && token !== "-") {
			const name = token.slice(2);
			const declared = commands.flatMap((command) => command.flags?.[name] ?? []);
			const valued = declared.every((flag) => flag.kind !== "boolean" && !(flag.kind === "value" && flag.bare === true));
			const end = at + (declared.length > 0 && valued ? 2 : 1);
			flags.push(...argv.slice(at, end));
			at = end;
			continue;
		}
		const deeper = [...path, token];
		if (!commands.some((command) => deeper.every((word, index) => command.path[index] === word))) break;
		path.push(token);
		at += 1;
	}
	return [...path.slice(1), ...flags, ...argv.slice(at)];
}

/**
 * Read one command's own arguments as its spec declares them. Returns the exit code instead when the command is
 * already answered: `--help` printed `help`, or the arguments were refused.
 */
export function readCommand<const S extends CommandSpec>(
	spec: S,
	argv: ReadonlyArray<string>,
	help = `pancode ${spec.usage}\n\n${spec.summary}\n`,
	streams: { readonly stdout: TextSink; readonly stderr: TextSink } = process,
): ParsedCommand<S> | number {
	if (helpRequested(argv)) {
		streams.stdout.write(help);
		return EXIT_CODES.success;
	}
	const refuse = ({ slug, message }: Omit<FlagParseFailure, "ok">): number => {
		writeCliFailure({ path: spec.path, slug, message, json: argv.includes("--json") }, streams);
		return EXIT_CODES.notStarted;
	};
	const parsed = parseCommandFlags(argv, spec.flags ?? {});
	if (!parsed.ok) return refuse(parsed);
	const fault = argumentFault(spec, parsed.flags, parsed.positional);
	if (fault !== null) return refuse(fault);
	return {
		flags: parsed.flags as CommandFlags<S>,
		positional: parsed.positional as ParsedCommand<S>["positional"],
		usageError: (message, slug = "usage") => refuse({ slug, message }),
	};
}
