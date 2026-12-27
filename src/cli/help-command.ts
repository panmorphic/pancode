// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `pancode help [<path>...] [--json]` (SPEC 6.15, review R09).
 *
 * `help --json` prints the command manifest: one entry per canonical leaf path, built from the light specs in
 * `src/cli/specs/` alone, so it loads no command implementation. `help <path>` prints that path's own help by running
 * `pancode <path> --help` in a child, which keeps this module free of every command graph too.
 *
 * Behavioral facts (`effects`, `outputs`, `exit`, `longRunning`, `stdin`, `successMeans`, `defaultAction`, `exempt`)
 * are read from each spec with defaults when absent; `positionals` and `flags` are what the spec declares, except for
 * `run`, whose module lists its own.
 */
import { spawnSync } from "node:child_process";
import { EXIT_CODES } from "../core/exit-codes.js";
import { readCommand } from "./lib/flags.js";
import type {
	CommandEffect,
	CommandOutput,
	CommandSpec,
	CommandSpecLoaders,
	FlagDeclaration,
	ManifestFlag,
	ManifestPositional,
	ManifestValue,
} from "./lib/help.js";
import { commandArguments, positionalName } from "./lib/help.js";
import { jsonDocument, writeCliFailure, writeJson } from "./lib/json-out.js";
import { ERROR_SLUGS } from "./lib/slugs.js";
import { specTree } from "./lib/spec-tree.js";
import { spec as helpSpec } from "./specs/help.js";
import { SCHEMA_NAMES } from "./specs/schema.js";

const HELP_PATH = ["help"] as const;

const HELP = `pancode help [<command> [<subcommand>...]] [--all]
pancode help --json [<command> [<subcommand>...]]
pancode help run --topics

Print a command's help, as pancode <command> --help does. With no command, the root help;
--all adds every command path.

--json prints the command manifest as one JSON document (version 1, schema: pancode schema help):
every canonical leaf path with its aliases, summary, positionals, stdin use, flags (value type,
placement, which run mode a flag applies to, conflicts, deprecation), effects, outputs and the
schema of each, exit codes, whether it runs long, and what a zero exit means. A path narrows it
to that path and the leaves under it. Reading the manifest loads no command implementation.

--topics prints run's full reference prose.
`;

interface ManifestLeaf {
	path: string[];
	aliases: string[][];
	hidden: boolean;
	kind: "leaf" | "group";
	/** C2: a group that runs a read when given no subcommand. */
	defaultAction?: boolean;
	/** C1: a private wire entry that need not answer `--help`. */
	exempt?: string;
	summary: string;
	usage?: string;
	positionals: ManifestPositional[];
	stdin: NonNullable<CommandSpec["stdin"]>;
	flags: ManifestFlag[];
	effects: CommandEffect[];
	outputs: CommandOutput[];
	exit: { codes: number[]; exitCodeMap?: Record<string, number> };
	longRunning: boolean;
	successMeans: NonNullable<CommandSpec["successMeans"]>;
}

const DEFAULT_EFFECTS: readonly CommandEffect[] = ["read", "write-local"];
const DEFAULT_EXIT_CODES: readonly number[] = [0, 1, 2];

function defaultOutputs(usage: string | undefined): CommandOutput[] {
	return usage?.includes("--json") === true ? [{ format: "text" }, { format: "json" }] : [{ format: "text" }];
}

function flagValue(flag: FlagDeclaration): ManifestValue {
	if (flag.kind === "count") return "number";
	return flag.kind === "value" ? (flag.choices ?? flag.type ?? "string") : flag.kind;
}

/** The manifest rows of the operands and flags a spec declares, with each conflict named from both sides. */
function declaredArguments(spec: CommandSpec): { positionals: ManifestPositional[]; flags: ManifestFlag[] } {
	const args = new Map(commandArguments(spec).map((arg) => [arg.name, arg]));
	return {
		positionals: (spec.positionals ?? []).map((positional) => ({
			name: positional.name ?? positionalName(positional),
			required: positional.optional !== true,
			variadic: positional.variadic === true,
		})),
		flags: [
			...Object.entries(spec.flags ?? {})
				.filter(([, flag]) => flag.hidden !== true)
				.map(([word, flag]) => {
					const name = `--${word}`;
					const conflicts = args.get(name)?.conflicts.filter((other) => args.get(other)?.hidden !== true) ?? [];
					return {
						name,
						...(flag.short !== undefined ? { aliases: [`-${flag.short}`] } : {}),
						value: flagValue(flag),
						...(flag.kind === "value" && flag.repeatable ? { repeatable: true } : {}),
						...(flag.placement !== undefined ? { placement: flag.placement } : {}),
						...(flag.persistence !== undefined ? { persistence: flag.persistence } : {}),
						...(conflicts.length > 0 ? { conflicts } : {}),
					};
				}),
			{ name: "--help", aliases: ["-h"], value: "boolean" },
		],
	};
}

function leafEntry(
	path: string[],
	spec: CommandSpec,
	options: {
		hidden: boolean;
		kind: "leaf" | "group";
		inheritedEffects: readonly CommandEffect[];
		positionals?: ReadonlyArray<ManifestPositional>;
		flags?: ReadonlyArray<ManifestFlag>;
	},
): ManifestLeaf {
	const declared = declaredArguments(spec);
	const { positionals = declared.positionals, flags = declared.flags } = options;
	// A bare group takes nothing itself, so it has no usage line of its own.
	const usage = spec.flags !== undefined || spec.usage !== spec.path.join(" ") ? spec.usage : undefined;
	const exit =
		spec.exit !== undefined
			? {
					codes: [...spec.exit.codes],
					...(spec.exit.exitCodeMap !== undefined ? { exitCodeMap: { ...spec.exit.exitCodeMap } } : {}),
				}
			: { codes: [...DEFAULT_EXIT_CODES] };
	return {
		path,
		aliases: [],
		hidden: options.hidden,
		kind: options.kind,
		...(options.kind === "group" ? { defaultAction: path.length === 1 && spec.defaultAction === true } : {}),
		...(spec.exempt !== undefined ? { exempt: spec.exempt } : {}),
		summary: spec.summary,
		...(usage !== undefined ? { usage } : {}),
		positionals: [...positionals],
		stdin: spec.stdin ?? "none",
		flags: [...flags],
		effects: [...(spec.effects ?? options.inheritedEffects)],
		outputs: spec.outputs !== undefined ? [...spec.outputs] : defaultOutputs(usage),
		exit,
		longRunning: spec.longRunning ?? false,
		successMeans: spec.successMeans ?? "completed",
	};
}

/** Every canonical leaf, top-level commands first in declaration order, then nested leaves by path. */
async function buildManifest(specs: CommandSpecLoaders): Promise<ManifestLeaf[]> {
	const { tops, nested } = await specTree(specs);
	const hiddenTop = new Set(tops.filter((top) => top.spec.hidden).map((top) => top.name));
	const topEffects = new Map<string, readonly CommandEffect[]>(
		tops.map((top) => [top.name, top.spec.effects ?? DEFAULT_EFFECTS]),
	);
	const parents = new Set<string>();
	for (const key of nested.keys()) {
		const words = key.split(" ");
		for (let end = 1; end < words.length; end += 1) parents.add(words.slice(0, end).join(" "));
	}
	const entries: ManifestLeaf[] = tops.map((top) =>
		leafEntry([top.name], top.spec, {
			hidden: top.spec.hidden,
			kind: parents.has(top.name) ? "group" : "leaf",
			inheritedEffects: DEFAULT_EFFECTS,
			...(top.positionals !== undefined ? { positionals: top.positionals } : {}),
			...(top.flags !== undefined ? { flags: top.flags } : {}),
		}),
	);
	for (const key of [...nested.keys()].sort()) {
		const leaf = nested.get(key);
		if (leaf === undefined) continue;
		const path = key.split(" ");
		entries.push(
			leafEntry(path, leaf, {
				hidden: hiddenTop.has(path[0] ?? ""),
				kind: parents.has(key) ? "group" : "leaf",
				inheritedEffects: topEffects.get(path[0] ?? "") ?? DEFAULT_EFFECTS,
			}),
		);
	}
	return entries;
}

/** The flags the root accepts before a subcommand (SPEC 6.4, C18): where each goes and how long it lives. */
const ROOT_FLAGS = [
	{ name: "--api-key", value: "string", placement: "root", persistence: "ephemeral", appliesTo: ["run", "acp"] },
	{
		name: "--no-context-files",
		aliases: ["-nc"],
		value: "boolean",
		placement: "root",
		persistence: "ephemeral",
		appliesTo: ["run", "acp"],
	},
	{ name: "--skill", value: "string", placement: "both", persistence: "ephemeral", appliesTo: ["run", "acp"] },
	{ name: "--no-skills", value: "boolean", placement: "both", persistence: "ephemeral", appliesTo: ["run", "acp"] },
	{ name: "--no-mcp", value: "boolean", placement: "root", persistence: "ephemeral", appliesTo: ["run", "acp"] },
] as const;

function runChildHelp(path: ReadonlyArray<string>, extra: ReadonlyArray<string>): number {
	const entry = process.argv[1];
	if (entry === undefined) return EXIT_CODES.failed;
	const child = spawnSync(process.execPath, [...process.execArgv, entry, ...path, "--help", ...extra], {
		stdio: "inherit",
	});
	if (child.error !== undefined) {
		writeCliFailure({ path: HELP_PATH, slug: "io", message: child.error.message, json: false });
		return EXIT_CODES.failed;
	}
	return child.status ?? EXIT_CODES.failed;
}

/**
 * The leaves `help <words>` means: the command itself with everything under it, or, when its last word is one of the
 * choices the command's own usage lists (`config trust hooks`), that command. Empty for anything else.
 */
function leavesNamed(manifest: ReadonlyArray<ManifestLeaf>, words: ReadonlyArray<string>): ManifestLeaf[] {
	const key = words.join(" ");
	const named = manifest.filter(
		(entry) => `${entry.path.join(" ")} `.startsWith(`${key} `) || entry.aliases.some((alias) => alias.join(" ") === key),
	);
	if (named.length > 0) return named;
	const at = words.length - 1;
	const command = words.slice(0, at).join(" ");
	return manifest.filter(
		(entry) =>
			entry.path.join(" ") === command &&
			entry.usage
				?.split(" ")
				[at]?.split("|")
				.includes(words[at] as string) === true,
	);
}

export async function runHelpCommand(args: ReadonlyArray<string>, specs: CommandSpecLoaders): Promise<number> {
	const command = readCommand(helpSpec, args, HELP);
	if (typeof command === "number") return command;
	const { json = false, all = false, topics = false } = command.flags;
	const words = command.positional;
	if (topics && words.join(" ") !== "run") return command.usageError("--topics applies only to help run");
	if (all && words.length > 0) return command.usageError("--all applies only to the root help");
	const manifest = words.length > 0 || json ? await buildManifest(specs) : [];
	const key = words.join(" ");
	const leaves = words.length > 0 ? leavesNamed(manifest, words) : manifest;
	if (words.length > 0 && leaves.length === 0) {
		writeCliFailure({ path: HELP_PATH, slug: "unknown_command", message: `unknown command: ${key}`, json });
		return EXIT_CODES.notStarted;
	}
	if (topics) {
		process.stdout.write((await import("./run-help.js")).RUN_TOPICS);
		return EXIT_CODES.success;
	}
	if (json) {
		writeJson(
			process.stdout,
			jsonDocument({
				schema: "help",
				leaves,
				rootFlags: ROOT_FLAGS,
				errorSlugs: ERROR_SLUGS,
				exitCodes: EXIT_CODES,
				schemas: SCHEMA_NAMES,
			}),
		);
		return EXIT_CODES.success;
	}
	if (words.length === 0) return runChildHelp([], all ? ["--all"] : []);
	return runChildHelp(words, []);
}
