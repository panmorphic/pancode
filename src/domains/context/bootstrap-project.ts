// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic

import { existsSync, readFileSync } from "node:fs";
import { join, parse, resolve } from "node:path";
import { isReleaseOnlyWorkflow, readCiFileRuns } from "../../core/ci-commands.js";
import { INTEROP_AGENT_KINDS } from "../../core/interop-agents.js";
import { resolveJsPackageManager as packageManager } from "../../core/js-toolchain.js";
import { readJsonFile } from "../../core/json-file.js";
import { type TomlFileReader, tomlTableAt } from "../../core/toml.js";
import { pythonProposals } from "../safety/index.js";
import type { ProjectType } from "../session/workspace/project-type.js";
import { type AdoptionScanResult, RULE_KEYWORDS } from "./adoption.js";
import type { BootstrapGenerateInput } from "./bootstrap-types.js";
import type { Codewiki } from "./codewiki/schema.js";
import type { PancodeMdSection } from "./pancode-md.js";
import { type ProjectPreloadClass, selectProjectPreload } from "./preload.js";
import { type ProjectMetadata, readmeTitle, readProjectMetadata } from "./project-metadata.js";
import { renderPromptContext } from "./prompt-context.js";
import type { SiblingContextFile } from "./sibling-files.js";
import { contradictingFact, treeFacts } from "./tree-facts.js";

function stringField(value: unknown, key: string): string | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const field = (value as Record<string, unknown>)[key];
	return typeof field === "string" && field.trim().length > 0 ? field.trim() : null;
}

function titleFromPackageName(raw: string): string {
	const base = raw.includes("/") ? (raw.split("/").pop() ?? raw) : raw;
	return base
		.split(/[-_]+/)
		.filter(Boolean)
		.map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
		.join(" ");
}

const README_NAME_CANDIDATES: ReadonlyArray<string> = [
	"README.md",
	"README.rst",
	"README.adoc",
	"README.asciidoc",
	"README.org",
	"README.txt",
	"README.markdown",
	"README",
	"readme.md",
	"readme.rst",
	"readme.txt",
];

function readmeHeadingName(cwd: string): string | null {
	for (const candidate of README_NAME_CANDIDATES) {
		const path = join(cwd, candidate);
		if (!existsSync(path)) continue;
		try {
			const content = readFileSync(path, "utf8");
			if (content.trim().length > 0) return readmeTitle(content);
		} catch {
			// Unreadable README: keep checking remaining candidates or fall back to the slug.
		}
	}
	return null;
}

function slugKey(value: string): string {
	return value.toLowerCase().replace(/[\s_-]+/g, "");
}

/**
 * Package identifiers in `package.json`, `pyproject.toml`, and `Cargo.toml` are
 * commonly lowercase slugs that cannot carry mixed-case spellings like `PanCode`
 * or `PanVoice`. When a root README heading spells the same identifier with
 * uppercase letters, keep the author's spelling and leave unrelated slugs alone.
 */
function packageDisplayName(declared: string, cwd: string): string {
	const titled = titleFromPackageName(declared);
	const key = slugKey(titled);
	if (key.length === 0) return titled;
	const heading = readmeHeadingName(cwd);
	if (heading && /[A-Z]/.test(heading) && slugKey(heading) === key) return heading.slice(0, 80);
	return titled;
}

const PACKAGE_SLUG_MANIFESTS: ReadonlySet<string> = new Set(["pyproject.toml", "Cargo.toml"]);

/**
 * A name a manifest chose is already the project's own spelling; a name read
 * off a package identifier or a directory is a slug that has to be titled.
 * `package.json` names always go through `packageDisplayName`; `pyproject.toml`
 * and `Cargo.toml` allow mixed-case names, so only lowercase slugs from them
 * are resolved against the README heading and titled.
 */
function projectNameFrom(metadata: ProjectMetadata, cwd: string): string {
	const declared = metadata.name;
	if (declared) {
		if (
			metadata.nameSource === "package.json" ||
			(metadata.nameSource !== null && PACKAGE_SLUG_MANIFESTS.has(metadata.nameSource) && !/[A-Z]/.test(declared))
		) {
			return packageDisplayName(declared, cwd);
		}
		return declared.slice(0, 80);
	}
	return titleFromPackageName(parse(cwd).base || "Project");
}

export function projectName(cwd: string, tomlFiles: TomlFileReader): string {
	return projectNameFrom(readProjectMetadata(cwd, tomlFiles), cwd);
}

function projectTypeLabel(projectType: ProjectType): string {
	switch (projectType) {
		case "typescript":
			return "TypeScript/Node.js";
		case "javascript":
			return "JavaScript/Node.js";
		case "python":
			return "Python";
		case "rust":
			return "Rust";
		case "go":
			return "Go";
		case "c":
			return "C";
		case "c++":
			return "C++";
		case "java":
			return "Java";
		case "ruby":
			return "Ruby";
		case "c#":
			return "C#";
		case "polyglot":
			return "polyglot";
		case "dotfiles":
			return "dotfiles";
		case "unknown":
			return "software";
	}
}

/** Only project-wide instructions may become unconditional handbook rules. */
export function handbookInstructionFiles(input: BootstrapGenerateInput): SiblingContextFile[] {
	const projectPaths = new Set(
		INTEROP_AGENT_KINDS.flatMap((kind) =>
			[...kind.instructionFiles, ...(kind.rootInstructionFiles ?? [])].map((file) => resolve(input.cwd, file)),
		),
	);
	const allowed = new Set(
		input.adoption.sources
			.filter((source) => {
				if (source.kind !== "instructions") return false;
				if (source.scope === "project") return projectPaths.has(source.path);
				return input.adoption.includeGlobal && source.path === resolve(input.adoption.homeDir, ".codex/AGENTS.md");
			})
			.map((source) => source.path),
	);
	return input.siblingFiles.filter((file) => allowed.has(file.path));
}

function allContextText(files: ReadonlyArray<SiblingContextFile>): string {
	return files.map((file) => file.content).join("\n\n");
}

interface DeterministicIdentity {
	/** The identity sentence the deterministic path produces. */
	text: string;
	/**
	 * True when nothing but the project name and the stack label reached the
	 * sentence, so `text` is the bare `<name> is a <stack> project.` template.
	 * That happens only when no manifest, no research metadata, and no README
	 * variant in this repository describes it at all. The flag is what decides
	 * whether a model-authored identity is allowed to win, so the caller never
	 * has to pattern-match the rendering.
	 */
	bare: boolean;
	/** Repo-relative file the description came from, or null when bare. */
	descriptionSource: string | null;
}

export function resolveDefaultIdentity(
	cwd: string,
	projectType: ProjectType,
	files: ReadonlyArray<SiblingContextFile>,
	tomlFiles: TomlFileReader,
): DeterministicIdentity {
	const metadata = readProjectMetadata(cwd, tomlFiles);
	const name = projectNameFrom(metadata, cwd);
	const context = allContextText(files);
	if (/PanCode owns the agent loop/i.test(context) && /pi-(?:ai|SDK)/i.test(context)) {
		return {
			text: [
				"PanCode is systems software for coding agents.",
				"pi-ai is accessed through the engine boundary.",
				"PanCode owns the agent loop, TUI, session format, tool registry, and identity.",
			].join(" "),
			bare: false,
			descriptionSource: null,
		};
	}
	const stack = projectTypeLabel(projectType);
	const head = `${name} is a ${stack} project.`;
	const description = metadata.description;
	if (!description) return { text: head.slice(0, 600), bare: true, descriptionSource: null };
	const cleaned = description.replace(/\.$/, "").trim();
	// A description is usually a noun phrase; one opening with an article
	// ("A coding agent for science") read as a verbless sentence after the head.
	const phrase = /^(?:A|An|The)\s/.test(cleaned) ? `${cleaned[0]?.toLowerCase() ?? ""}${cleaned.slice(1)}` : cleaned;
	const role = /^[a-z]/.test(phrase) ? `It is ${phrase}.` : `${phrase}.`;
	return { text: `${head} ${role}`.slice(0, 600), bare: false, descriptionSource: metadata.descriptionSource };
}

/**
 * Identity precedence for a stabilized handbook, below an existing `PANCODE.md`
 * identity, which always wins. The deterministic sentence is evidence read off
 * the repository, so it outranks anything the model wrote. The single exception
 * is the bare case: with no `package.json` description and no `README.md`
 * summary the deterministic path can only say `<name> is a <stack> project.`,
 * which tells a reader nothing the directory name did not. A model sentence is
 * strictly better than that, and only than that.
 */
export function stabilizedIdentity(
	input: BootstrapGenerateInput,
	modelIdentity: unknown,
	tomlFiles: TomlFileReader,
): string {
	const deterministic = resolveDefaultIdentity(input.cwd, input.projectType, handbookInstructionFiles(input), tomlFiles);
	const model = typeof modelIdentity === "string" ? modelIdentity.trim() : "";
	if (deterministic.bare && model.length > 0) return model;
	return deterministic.text;
}

export function pushUnique(target: string[], value: string): void {
	if (target.includes(value)) return;
	target.push(value);
}

const SKIP_BULLET_PATTERNS = [/^marker\s*[:=]/i, /marker[-_:]\s*\w+-\w+/i, /^todo\b/i, /^note\b/i, /^example\b/i];

function harvestSiblingBullets(files: ReadonlyArray<SiblingContextFile>): string[] {
	const out: string[] = [];
	for (const file of files) {
		for (const rawLine of file.content.split("\n")) {
			const match = /^[\s>]*[-*]\s+(.+?)\s*$/.exec(rawLine);
			if (!match) continue;
			const bullet = match[1]?.trim();
			if (!bullet || bullet.length < 5) continue;
			if (bullet.length > 200) continue;
			if (SKIP_BULLET_PATTERNS.some((re) => re.test(bullet))) continue;
			if (!RULE_KEYWORDS.test(bullet)) continue;
			out.push(bullet);
		}
	}
	return out;
}

function isJsTsFile(file: Codewiki["files"][number]): boolean {
	return file.lang === "typescript" || file.lang === "javascript";
}

/**
 * The extension local imports actually carry, measured from the JS/TS specifiers
 * the indexer already extracted. Reported as a repo-wide convention only when
 * JS/TS is the primary source language and a clear majority carries the
 * extension, so a non-JS/TS repo with a minor web subdir or a repo mid-migration
 * is described as having no rule rather than the wrong one.
 */
function localImportExtension(codewiki: Codewiki): string | null {
	const language = codewiki.language;
	if (language !== "typescript" && language !== "javascript" && language !== "polyglot" && language !== "unknown") {
		return null;
	}
	let sourceFiles = 0;
	let jsTsFiles = 0;
	const counts = new Map<string, number>();
	let total = 0;
	for (const file of codewiki.files) {
		if (file.lang !== "config") sourceFiles += 1;
		if (!isJsTsFile(file)) continue;
		jsTsFiles += 1;
		for (const specifier of file.imports) {
			if (!specifier.startsWith(".")) continue;
			total += 1;
			const extension = /\.([A-Za-z0-9]+)$/.exec(specifier)?.[1];
			const key = extension === undefined ? "" : `.${extension}`;
			counts.set(key, (counts.get(key) ?? 0) + 1);
		}
	}
	const minShare = language === "polyglot" ? 0.7 : 0.5;
	if (sourceFiles === 0 || jsTsFiles / sourceFiles <= minShare) return null;
	if (total < 4) return null;
	for (const [extension, count] of counts) {
		if (extension.length > 0 && count / total >= 0.8) return extension;
	}
	return null;
}

export function inferConventions(cwd: string, files: ReadonlyArray<SiblingContextFile>, codewiki: Codewiki): string[] {
	const conventions: string[] = [];
	const context = allContextText(files);
	const pkg = readJsonFile(join(cwd, "package.json"));
	const packageText = typeof pkg === "object" && pkg !== null ? JSON.stringify(pkg) : "";
	// A convention here is read as fact on every turn, so it is measured or it
	// is not stated. The stack alone decides nothing: a repository that imports
	// `./money.ts` under allowImportingTsExtensions is told to break its own
	// build by a rule inferred from the presence of a tsconfig.
	const importExtension = localImportExtension(codewiki);
	if (importExtension !== null) {
		pushUnique(conventions, `Local imports end in \`${importExtension}\`.`);
	}
	if (/node:test/i.test(context) || /node --import tsx --test|node --test/.test(packageText)) {
		pushUnique(conventions, "Tests use `node:test`.");
	}
	// An uncited sibling bullet is kept only when no tree fact contradicts it; a cited one is adopted
	// only through the verified authored-rule pass, which checks its citations against the tree.
	const facts = treeFacts(cwd);
	for (const bullet of harvestSiblingBullets(files)) {
		if (!/`[^`\n]+`/.test(bullet) && !contradictingFact(bullet, facts)) pushUnique(conventions, bullet);
	}
	return conventions.slice(0, 6);
}

export function indexedSourceFileCount(codewiki: Codewiki): number {
	return codewiki.files.filter((file) => file.lang !== "config").length;
}

/** Measure how the session compiler will preload the on-disk project context. */
export function measureProjectPreload(cwd: string): ProjectPreloadClass {
	const promptContext = renderPromptContext(cwd);
	return selectProjectPreload(promptContext, null, { cwd }).classification;
}

export function packageScripts(cwd: string): Record<string, string> {
	const pkg = readJsonFile(join(cwd, "package.json"));
	if (typeof pkg !== "object" || pkg === null || Array.isArray(pkg)) return {};
	const scripts = (pkg as Record<string, unknown>).scripts;
	if (typeof scripts !== "object" || scripts === null || Array.isArray(scripts)) return {};
	const out: Record<string, string> = {};
	for (const [name, command] of Object.entries(scripts)) {
		if (typeof command === "string" && command.trim().length > 0) out[name] = command.trim();
	}
	return out;
}

/** A script whose command rewrites the tree cannot serve as a verification gate. */
const MUTATING_SCRIPT_RE = /(?:^|\s)--(?:fix|write)(?:\s|$)/;

/** What each kind of CMake preset is for and the command that takes it, in the order a build uses them. */
const CMAKE_PRESET_KINDS = [
	["configurePresets", "configure", "cmake --preset"],
	["buildPresets", "build", "cmake --build --preset"],
	["testPresets", "test", "ctest --preset"],
] as const;

/**
 * The first preset of each kind that CMake accepts on the command line, which
 * leaves out the hidden ones other presets inherit. The kinds do not depend on
 * each other, because a build preset often rests on a hidden configure preset.
 * Without a preset file there is no line: only the project knows its toolchain.
 */
function cmakePresetLines(cwd: string): string[] {
	const file = readJsonFile(join(cwd, "CMakePresets.json")) as Record<string, unknown> | null;
	const steps = CMAKE_PRESET_KINDS.flatMap(([kind, step, command]) => {
		const declared = file?.[kind];
		if (!Array.isArray(declared)) return [];
		const name = declared
			.filter((preset) => preset?.hidden !== true)
			.map((preset) => stringField(preset, "name"))
			.find((candidate) => candidate !== null);
		return name ? [`${step} with \`${command} ${name}\``] : [];
	});
	return steps.length > 0 ? [`CMake presets: ${steps.join(", ")}.`] : [];
}

/**
 * A Python project can declare its test runner in several places, and no runner
 * is named unless one of them does: a tox configuration declares `tox`, a pytest
 * configuration or dependency declares `pytest`, and test modules under
 * `tests/` with neither declare the standard-library unittest runner. A uv
 * project runs each through `uv run`, because a bare interpreter does not see
 * the project environment. Tox wins when both are declared because it
 * typically wraps the pytest run. Detection is shared with the verify tool's
 * derived checks, so the handbook names the command verify would run.
 */
function pythonVerificationLines(cwd: string, tomlFiles: TomlFileReader): string[] {
	const launcher = existsSync(join(cwd, "uv.lock")) ? "uv run " : "";
	const pyproject = tomlFiles.read("pyproject.toml");
	if (existsSync(join(cwd, "tox.ini")) || (pyproject !== null && tomlTableAt(pyproject, ["tool", "tox"]))) {
		return [`Run \`${launcher}tox\`.`];
	}
	if (
		existsSync(join(cwd, "pytest.ini")) ||
		(pyproject !== null && tomlTableAt(pyproject, ["tool", "pytest", "ini_options"]))
	) {
		return [`Run \`${launcher}pytest\`.`];
	}
	const derived = pythonProposals(cwd, []).find((proposal) => proposal.tags.includes("test"));
	return derived ? [`Run the Python tests with \`${derived.command.join(" ")}\`.`] : [];
}

/** CI steps that prepare the machine rather than judge the change. */
const CI_SETUP_RE =
	/^(?:uv\s+(?:sync|venv|pip|python\s+install)|pip3?\s+install|python3?\s+-m\s+pip\b|(?:npm|pnpm|yarn|bun)\s+(?:ci|install)\b|yarn$|corepack\b|sudo\b|apt(?:-get)?\b|brew\b|curl\b|wget\b|git\s+(?:config|fetch|clone|submodule)\b|cd\b|echo\b|export\b|mkdir\b|cp\b|mv\b|rm\b|ls\b|cat\b)/;
/** Leading env assignments prefixed onto a command (`FOO=1 cmd ...`). */
const LEADING_ENV_ASSIGNMENT_RE = /^(?:[A-Za-z_]\w*=(?:[^\s"';|&]*|'[^']*'|"(?:[^"\\]|\\.)*")\s+)+/;
/** Leading `env` wrapper prefixed onto a command (`env [FLAGS] [VAR=VAL ...] cmd ...`). */
const LEADING_ENV_CMD_RE = /^env(?:\s+(?:-[i0]+|-u\s+\S+|--ignore-environment|--unset(?:=\S+|\s+\S+)|--))*\s+/;
/** Global or machine-mutating tool installs that must never be named as verification gates. */
const GLOBAL_TOOL_INSTALL_RE =
	/^(?:uv(?:\s+(?:--?[A-Za-z0-9][A-Za-z0-9-]*=\S+|--?[A-Za-z0-9][A-Za-z0-9-]*(?:\s+(?!(?:tool|run)\b)(?:[^\s"'-][^\s"']*|'[^']*'|"(?:[^"\\]|\\.)*"))?))*\s+tool\s+(?:install|upgrade|uninstall)|(?:python3?\s+-m\s+)?pipx\s+(?:install|upgrade|inject)|cargo\s+b?install|go\s+install|yarn\s+global\s+add|(?:npm|pnpm|bun)\s+(?:-g|--global)\s+(?:install|i|add)|npm\s+(?:install|i|add)(?:\s+.*)?\s+(?:-g|--global)|(?:pnpm|bun)\s+add(?:\s+.*)?\s+(?:-g|--global))(?:\s|$)/;
/** A self-contained single-line POSIX `for` loop (`for f in ...; do ...; done`). */
const POSIX_FOR_LOOP_RE = /^for\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\s[^;]+;\s*do\s(.+);\s*done$/;
/** A line of assignments alone runs nothing; keep env-prefixed commands such as `CI=true npm test` (#82). */
const CI_ASSIGNMENT_RE = /^(?:[A-Za-z_]\w*=(?:[^\s"';|&]*|'[^']*'|"(?:[^"\\]|\\.)*")(?:\s+|$))+(?:#.*)?$/;

const PYTHON_LAUNCHERS: ReadonlySet<string> = new Set(["uv", "poetry", "pipenv", "pdm", "rye", "hatch", "conda"]);
/** Launcher options whose value is the next word, so `uv run --with pytest lint` runs `lint`. */
const LAUNCHER_VALUE_FLAG_RE =
	/^(?:--(?:with|with-editable|with-requirements|extra|group|only-group|no-group|package|directory|project|python|env-file|color|cache-dir|index|default-index|name|prefix)|-[pCne])$/;
const MAX_CI_GATE_COMMANDS = 8;

function stripLeadingEnv(rawSegment: string): string {
	let current = rawSegment.replace(/^(?:do|then|else)\s+/, "").trimStart();
	for (;;) {
		const next = current.replace(LEADING_ENV_ASSIGNMENT_RE, "").replace(LEADING_ENV_CMD_RE, "");
		if (next === current) return current;
		current = next;
	}
}

/** Whitespace is collapsed first: CI text is untrusted, and the patterns above backtrack over long runs of it. */
function splitCommandSegments(command: string): string[] {
	return command
		.replace(/\s+/g, " ")
		.split(/ ?(?:&&|\|\||[;&|]) ?/)
		.map(stripLeadingEnv)
		.filter((segment) => segment.length > 0);
}

function isGlobalToolInstall(command: string): boolean {
	for (const segment of splitCommandSegments(command)) {
		if (GLOBAL_TOOL_INSTALL_RE.test(segment)) return true;
	}
	return false;
}

/** Whether a command runs `tool` itself, from a `bin/` directory, as a Python module or through a launcher. */
function runsPythonTool(command: string, tool: "pytest" | "tox"): boolean {
	return splitCommandSegments(command).some((segment) => {
		const words = segment.split(" ");
		let at = 0;
		if (PYTHON_LAUNCHERS.has(words[0] ?? "")) {
			at = words.indexOf("run") + 1;
			if (at === 0) return false;
			while (words[at]?.startsWith("-")) at += LAUNCHER_VALUE_FLAG_RE.test(words[at] ?? "") ? 2 : 1;
		}
		const program = `/${words[at] ?? ""}`;
		if (program === `/${tool}` || program.endsWith(`/bin/${tool}`)) return true;
		return /\/python(?:3(?:\.\d+)?)?$/.test(program) && words[words.indexOf("-m", at) + 1] === tool;
	});
}

/**
 * Allow commands with no shell expansions, or a self-contained POSIX `for` loop
 * whose only `$` references are its own declared loop variable (such as
 * `for f in web/*.js; do node --input-type=module --check < "$f"; done`) and
 * whose loop body contains no setup/mutating commands or global tool installs.
 */
function hasOnlySafeExpansions(command: string): boolean {
	if (command.includes("`") || command.includes("${{")) return false;
	const loop = POSIX_FOR_LOOP_RE.exec(command);
	if (!loop) return !command.includes("$");
	const loopVar = loop[1];
	const loopBody = loop[2] ?? "";
	if (isGlobalToolInstall(loopBody)) return false;
	for (const segment of splitCommandSegments(loopBody)) {
		if (CI_SETUP_RE.test(segment)) return false;
	}
	for (let index = command.indexOf("$"); index !== -1; index = command.indexOf("$", index + 1)) {
		const ref = /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})/.exec(command.slice(index));
		const name = ref?.[1] ?? ref?.[2];
		if (name !== loopVar) return false;
	}
	return true;
}

/**
 * The commands each pipeline file runs, named exactly with the events that
 * start it. A repository whose gate is a script (`scripts/gate.sh`) or a make
 * target declares nothing a manifest reader sees, so without this line its
 * handbook named no command and agents recorded that they could not run the
 * tests. The line states what a file runs, never that CI gates a change, and a
 * workflow that runs only on a tag or a release is left out.
 */
function ciGateLines(cwd: string): { lines: string[]; commands: string[] } {
	const named = new Set<string>();
	const lines: string[] = [];
	for (const { file, commands, triggers } of readCiFileRuns(cwd)) {
		if (isReleaseOnlyWorkflow(triggers)) continue;
		const steps = commands
			.filter((command) => !CI_SETUP_RE.test(command) && !isGlobalToolInstall(command) && hasOnlySafeExpansions(command))
			.filter((command) => !CI_ASSIGNMENT_RE.test(command) && !named.has(command))
			.slice(0, MAX_CI_GATE_COMMANDS - named.size);
		if (steps.length === 0) continue;
		for (const command of steps) named.add(command);
		const events = triggers ? ` on ${triggers.map((entry) => `\`${entry.event}\``).join(", ")}` : "";
		lines.push(`\`${file}\` runs ${steps.map((command) => `\`${command}\``).join(", ")}${events}.`);
		if (named.size >= MAX_CI_GATE_COMMANDS) break;
	}
	if (lines.length === 0) return { lines: [], commands: [] };
	return {
		lines: [...lines, "These are workflow steps, not authorization to expand the current task."],
		commands: [...named],
	};
}

export function verificationSection(cwd: string, tomlFiles: TomlFileReader): PancodeMdSection | null {
	const scripts = packageScripts(cwd);
	const pm = packageManager(cwd);
	const hasScript = (name: string) => typeof scripts[name] === "string";
	const command = (name: string) => `\`${pm} run ${name}\``;
	// Prefer a non-mutating `:check` variant. Naming an autofixer as the gate
	// tells the agent to rewrite the working tree instead of judging it, which
	// turns a verification step into an unreviewed diff.
	const gate = (name: string): string | null => {
		if (hasScript(`${name}:check`)) return `${name}:check`;
		return hasScript(name) && !MUTATING_SCRIPT_RE.test(scripts[name] ?? "") ? name : null;
	};
	const lines: string[] = [];
	const baseline = ["typecheck", "lint", "format"]
		.map(gate)
		.filter((name): name is string => name !== null)
		.map(command);
	if (baseline.length > 0) {
		lines.push(`Available static checks: ${baseline.join(", ")}.`);
	}
	if (hasScript("build")) {
		lines.push(`Build command: ${command("build")}; rebuild when the selected validation consumes compiled output.`);
	}
	const targeted = ["test:contracts", "test:smoke", "check:boundaries"].filter(hasScript).map(command);
	if (targeted.length > 0) {
		lines.push(`Use targeted checks for narrower risk: ${targeted.join(", ")}.`);
	}
	if (hasScript("test")) {
		lines.push(`Declared test command: ${command("test")}.`);
		const selection = scripts.test;
		// Preserve literal selection rather than guessing that every test root runs in CI.
		// Oversized or Markdown-active commands remain available at their source path.
		if (selection && selection.length <= 1200 && !/[`\r\n]/.test(selection)) {
			lines.push(
				`Exact package.json#scripts.test: \`${selection}\`. Other test scripts have separate selection; check which command runs a test before claiming coverage.`,
			);
		}
	}
	if (hasScript("ci")) {
		lines.push(`Full CI command, when requested: ${command("ci")}.`);
	}
	lines.push(...cmakePresetLines(cwd));
	// Cargo and Go fix their own commands, so the manifest is enough to name them; no script has to declare one.
	const cargo = tomlFiles.read("Cargo.toml");
	if (cargo !== null && (tomlTableAt(cargo, ["package"]) || tomlTableAt(cargo, ["workspace"]))) {
		lines.push("Cargo validation commands: `cargo build` and `cargo test`.");
	}
	if (existsSync(resolve(cwd, "go.mod"))) lines.push("Go validation commands: `go build ./...` and `go test ./...`.");
	const ci = ciGateLines(cwd);
	const ciCoversPytest = ci.commands.some((cmd) => runsPythonTool(cmd, "pytest"));
	const ciCoversTox = ci.commands.some((cmd) => runsPythonTool(cmd, "tox"));
	const pythonLines = pythonVerificationLines(cwd, tomlFiles).filter((line) => {
		if (ciCoversPytest && /`[^`]*\bpytest\b[^`]*`/.test(line)) return false;
		if (ciCoversTox && /`[^`]*\btox\b[^`]*`/.test(line)) return false;
		return true;
	});
	lines.push(...pythonLines);
	lines.unshift(...ci.lines);
	if (lines.length === 0) return null;
	lines.push(
		"Choose checks relevant to the change within the user-authorized scope and authored project policy. `verify` can run declared checks; an authorized command it cannot run can be executed through `bash`.",
	);
	return { title: "Verification expectations", body: lines.join(" ") };
}

export const VERIFICATION_SECTION_RE = /\bverification\b/i;

/** Strictness flags whose meaning an agent cannot read off ordinary code. */
const TSCONFIG_STRICT_FLAGS: ReadonlyArray<readonly [string, string]> = [
	["exactOptionalPropertyTypes", "an optional property is omitted, never assigned `undefined`"],
	["noUncheckedIndexedAccess", "an index access yields `T | undefined`"],
	["noImplicitOverride", "an overriding member is marked `override`"],
	["noPropertyAccessFromIndexSignature", "an index-signature key is read with brackets"],
];

/**
 * The root `tsconfig.json` strictness flags a handbook does not already name,
 * as one convention. Two drafts in a row dropped this line, and it decides
 * whether code compiles.
 */
export function tsconfigConvention(cwd: string, handbook: string): string | null {
	let options: Record<string, unknown> = {};
	try {
		const raw = readFileSync(join(cwd, "tsconfig.json"), "utf8")
			.replace(/\/\*[\s\S]*?\*\//g, "")
			.replace(/^\s*\/\/.*$/gm, "")
			.replace(/,(\s*[}\]])/g, "$1");
		const parsed = JSON.parse(raw) as { compilerOptions?: Record<string, unknown> };
		options = parsed.compilerOptions ?? {};
	} catch {
		// No root tsconfig, or one this reader cannot parse: no convention is stated.
		return null;
	}
	const enabled = TSCONFIG_STRICT_FLAGS.filter(([flag]) => options[flag] === true && !handbook.includes(flag));
	if (enabled.length === 0) return null;
	return `\`tsconfig.json\` enables ${enabled.map(([flag, meaning]) => `\`${flag}\` (${meaning})`).join(", ")}.`;
}

export function loadBootstrapSiblingFiles(adoption: AdoptionScanResult): SiblingContextFile[] {
	return adoption.sources.map((source) => ({
		source: source.scope,
		path: source.path,
		content: source.content,
	}));
}
