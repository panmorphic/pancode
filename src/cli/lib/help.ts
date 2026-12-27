// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Light command metadata (spec stubs) and the help request test (CLI
 * convention C1). A spec under `src/cli/specs/` holds what root help and
 * `help --json` need without importing the command's implementation.
 *
 * Leaf of the CLI lib: imports types only.
 */
import type { DurationUnit } from "../../core/duration.js";

/** What a command may touch when it runs, declared on its spec for `help --json`. */
export type CommandEffect = "read" | "write-local" | "network" | "model" | "destructive";

/** One output surface a command can write, with its published schema name when it has one. */
export interface CommandOutput {
	readonly format: "text" | "json" | "stream-json";
	readonly schema?: string;
}

interface FlagBase {
	/** A one-letter alias such as `y` for `-y`. */
	readonly short?: string;
	/** Must be given. Among flags that conflict with each other, one of them must. */
	readonly required?: boolean;
	/** What this flag does not go with, as printed: `--quiet` or `<task>`. Naming it on one side is enough. */
	readonly conflicts?: readonly string[];
	/** The flag this one refines, as printed: it is refused without it, and prints inside its bracket. */
	readonly needs?: string;
	/** Parsed but published nowhere: what PanCode passes to its own processes. */
	readonly hidden?: boolean;
	/** `both` when the root side of the command is accepted too (C18). */
	readonly placement?: "leaf" | "both";
	/** How long what the flag carries lives: `persisted` when the command writes it to disk (SPEC 6.4, review R08). */
	readonly persistence?: "ephemeral" | "persisted";
}

/** One flag of a leaf. `value` names what it takes in the usage line: `value: "text"` prints `<text>`. */
export type FlagDeclaration =
	| (FlagBase & { readonly kind: "boolean" })
	| (FlagBase & {
			readonly kind: "value";
			readonly value?: string;
			readonly choices?: readonly string[];
			readonly type?: "number" | "path";
			/** A token starting with `--` is a value too. */
			readonly freeText?: boolean;
			readonly repeatable?: boolean;
			/** The flag may stand alone, and then parses as `true`. */
			readonly bare?: boolean;
			/** What the value looks like. After a bare flag, a token that does not match is the next argument. */
			readonly pattern?: RegExp;
	  })
	/** `max` is in milliseconds. */
	| (FlagBase & {
			readonly kind: "duration";
			readonly bareUnit: DurationUnit;
			readonly allowZero?: boolean;
			readonly max?: number;
	  })
	/** A whole number from `min` (1 when absent) to `max`. */
	| (FlagBase & { readonly kind: "count"; readonly value?: string; readonly min?: number; readonly max?: number });

/** Declarations keyed by long name without dashes: `{ json: { kind: "boolean" } }` declares `--json`. */
export type FlagDeclarations = Readonly<Record<string, FlagDeclaration>>;

/** One operand: `{ name: "id" }` prints `<id>`, and `{ choices: ["on", "off"] }` prints `on|off`. */
export type PositionalDeclaration = { readonly optional?: boolean; readonly variadic?: boolean } & (
	| { readonly name: string; readonly choices?: never }
	| { readonly choices: readonly string[]; readonly name?: never }
);

export interface CommandSpec {
	/** The command path after `pancode`, such as `["fleet"]` or `["session", "history"]`. */
	readonly path: readonly [string, ...string[]];
	/** One line, lower case, no trailing period. */
	readonly summary: string;
	/** Absent from the default root help; the command still resolves. */
	readonly hidden: boolean;
	/** The operands and flags the command takes: what it parses, its usage line and its `help --json` rows. */
	readonly positionals?: readonly PositionalDeclaration[];
	readonly flags?: FlagDeclarations;
	/**
	 * The leaf's synopsis without the `pancode` prefix. A group that lists its leaves in its own `--help` renders
	 * that list from these, so its help, root `--help --all` and `help --json` read one tree.
	 */
	readonly usage?: string;
	readonly effects?: readonly CommandEffect[];
	readonly outputs?: readonly CommandOutput[];
	readonly exit?: { readonly codes: readonly number[]; readonly exitCodeMap?: Readonly<Record<string, number>> };
	readonly longRunning?: boolean;
	readonly stdin?: "none" | "task" | "secret" | "data";
	readonly successMeans?: "completed" | "accepted" | "allChildrenPassed";
	readonly defaultAction?: boolean;
	readonly exempt?: string;
	readonly source?: "spec";
}

/** How a flag carries its value in `help --json`: a switch, free text, a number, a duration (C11), a path or one of a set. */
export type ManifestValue = "boolean" | "string" | "number" | "duration" | "path" | readonly string[];

/** A positional operand row in `help --json`. */
export interface ManifestPositional {
	readonly name: string;
	readonly required: boolean;
	readonly variadic: boolean;
}

/** A flag row in `help --json`: name, aliases, value, repeatable, `both` when the root side is accepted too (C18). */
export interface ManifestFlag {
	readonly name: string;
	readonly aliases?: readonly string[];
	readonly value: ManifestValue;
	readonly repeatable?: boolean;
	readonly placement?: "leaf" | "both";
	readonly appliesTo?: "main" | "agent" | "both";
	readonly conflicts?: readonly string[];
}

/**
 * One flag a spec curates for `help --json` (SPEC 6.4, review R08). `placement` says where the flag may stand;
 * `persistence` says how long what it carries lives: `persisted` when the command writes it to disk, `ephemeral` when
 * it lives in memory for this process. Absent means the spec does not say.
 */
export interface FlagSpec {
	readonly name: string;
	readonly aliases?: readonly string[];
	readonly value: ManifestValue;
	readonly repeatable?: boolean;
	readonly placement?: "leaf" | "both";
	readonly persistence?: "ephemeral" | "persisted";
	readonly conflicts?: readonly string[];
}

/**
 * Curated flags for one leaf path, exported by a spec module as `leafFlags`. `help --json` lays each row over the flag
 * of the same name it reads from the leaf's synopsis and adds the rows the synopsis does not name.
 */
export interface LeafFlagsSpec {
	readonly path: readonly [string, ...string[]];
	readonly flags: readonly FlagSpec[];
}

/** Shape of a light command spec module under `src/cli/specs/`. */
export interface CommandSpecModule {
	readonly spec: CommandSpec;
	readonly leaves?: ReadonlyArray<CommandSpec>;
	readonly leafFlags?: ReadonlyArray<LeafFlagsSpec>;
	/** Explicit positionals when the top-level command's synopsis is not parsed by `help --json`. */
	readonly positionals?: ReadonlyArray<ManifestPositional>;
	/** Explicit full flag list when the top-level command's synopsis is not parsed by `help --json`. */
	readonly flags?: ReadonlyArray<ManifestFlag>;
}

export type CommandSpecLoader = () => Promise<CommandSpecModule>;

export type CommandSpecLoaders = ReadonlyMap<string, CommandSpecLoader>;

/** An operand or flag of a command as its usage line prints it, with its conflicts named from either side. */
interface CommandArgument {
	readonly name: string;
	readonly text: string;
	readonly required: boolean;
	readonly repeatable: boolean;
	readonly hidden: boolean;
	readonly needs: string | undefined;
	readonly conflicts: readonly string[];
}

export function positionalName(positional: PositionalDeclaration): string {
	return positional.choices?.join("|") ?? `<${positional.name}>`;
}

function flagText(name: string, flag: FlagDeclaration): string {
	if (flag.kind === "boolean") return `--${name}`;
	if (flag.kind === "duration") return `--${name} <duration>`;
	const value = flag.kind === "value" && flag.choices !== undefined ? flag.choices.join("|") : `<${flag.value ?? "n"}>`;
	return flag.kind === "value" && flag.bare === true ? `--${name} [${value}]` : `--${name} ${value}`;
}

export function commandArguments(spec: Pick<CommandSpec, "positionals" | "flags">): CommandArgument[] {
	const declared: CommandArgument[] = [
		...(spec.positionals ?? []).map((positional) => ({
			name: positionalName(positional),
			text: `${positionalName(positional)}${positional.variadic === true ? "..." : ""}`,
			required: positional.optional !== true,
			repeatable: false,
			hidden: false,
			needs: undefined,
			conflicts: [],
		})),
		...Object.entries(spec.flags ?? {}).map(([name, flag]) => ({
			name: `--${name}`,
			text: flagText(name, flag),
			required: flag.required === true,
			repeatable: flag.kind === "value" && flag.repeatable === true,
			hidden: flag.hidden === true,
			needs: flag.needs,
			conflicts: flag.conflicts ?? [],
		})),
	];
	return declared.map((arg) => ({
		...arg,
		conflicts: declared
			.filter((other) => other.conflicts.includes(arg.name) || arg.conflicts.includes(other.name))
			.map((other) => other.name),
	}));
}

/** `fleet stop <fleetRootId> [--json] [--reason <text>]`; arguments that all exclude each other share one bracket. */
function renderUsage(spec: CommandSpec): string {
	const args = commandArguments(spec).filter((arg) => !arg.hidden);
	const rivals = (arg: CommandArgument) => args.filter((other) => other === arg || arg.conflicts.includes(other.name));
	const render = (within: string | undefined): string => {
		const shown = new Set<CommandArgument>();
		return args
			.filter((arg) => arg.needs === within)
			.map((arg) => {
				if (shown.has(arg)) return "";
				const group = rivals(arg);
				const exclusive = group.every(
					(other) => other.needs === within && rivals(other).every((third) => group.includes(third)),
				);
				const members = exclusive && group.every((other) => rivals(other).length === group.length) ? group : [arg];
				for (const member of members) shown.add(member);
				const text = members.map((member) => `${member.text}${render(member.name)}`).join(" | ");
				const required = members.some((member) => member.required);
				const bracketed = required ? (members.length > 1 ? `(${text})` : text) : `[${text}]`;
				return ` ${bracketed}${arg.repeatable ? "..." : ""}`;
			})
			.join("");
	};
	return `${spec.path.join(" ")}${render(undefined)}`;
}

export function defineCommandSpec<const S extends CommandSpec>(spec: S): S & { readonly usage: string } {
	return Object.freeze({ ...spec, usage: spec.usage ?? renderUsage(spec) });
}

/** One visible command of a group, with what it takes given in reading order. */
export const defineLeaf = <
	const P extends CommandSpec["path"],
	const O extends readonly PositionalDeclaration[],
	const F extends FlagDeclarations,
>(
	path: P,
	positionals: O,
	flags: F,
	summary = "",
	effects?: CommandSpec["effects"],
) =>
	defineCommandSpec({ path, summary, hidden: false, positionals, flags, ...(effects !== undefined ? { effects } : {}) });

type Words<P extends string> = P extends `${infer Head} ${infer Tail}` ? readonly [Head, ...Words<Tail>] : readonly [P];

/** The leaf at a space-joined command path, failing loudly if renamed or omitted. */
export function leafSpec<S extends CommandSpec, const P extends string>(
	leaves: ReadonlyArray<S>,
	path: P,
): Extract<S, { readonly path: Words<P> }> {
	const leaf = leaves.find((candidate) => candidate.path.join(" ") === path);
	if (leaf === undefined) throw new Error(`missing command spec for ${path}`);
	return leaf as Extract<S, { readonly path: Words<P> }>;
}

/** `--help` or `-h` among a command's own arguments, before any `--`. */
export function helpRequested(args: ReadonlyArray<string>): boolean {
	const end = args.indexOf("--");
	const options = end === -1 ? args : args.slice(0, end);
	return options.includes("--help") || options.includes("-h");
}

/** Look up a leaf synopsis by its space-joined command path, failing loudly if renamed or omitted. */
export function leafUsage(leaves: ReadonlyArray<CommandSpec>, path: string): string {
	const usage = leaves.find((leaf) => leaf.path.join(" ") === path)?.usage;
	if (usage === undefined) throw new Error(`missing spec usage for ${path}`);
	return usage;
}
