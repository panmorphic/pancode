// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { resolveJsPackageManager as packageManager } from "../../core/js-toolchain.js";
import { parseTomlDocument, tomlTableAt } from "../../core/toml.js";

/**
 * One value the repository itself declares: the package manager its lockfile
 * selects, the runner its test script invokes, its formatter, TypeScript
 * strictness and Node engine. A handbook rule asserting another value is
 * contradicted by the tree and never adopted.
 */
export interface TreeFact {
	key: TreeFactKey;
	value: string;
	/** Where the value was read, for the ledger and the adoption conflict report. */
	source: string;
}

export type TreeFactKey = "package-manager" | "test-runner" | "formatter" | "ts-strict" | "node-engine" | "scripts";

const LOCKFILES: ReadonlyArray<readonly [string, string]> = [
	["pnpm-lock.yaml", "pnpm"],
	["yarn.lock", "yarn"],
	["bun.lock", "bun"],
	["bun.lockb", "bun"],
	["package-lock.json", "npm"],
];

function readJson(path: string): Record<string, unknown> | null {
	try {
		if (!statSync(path).isFile() || statSync(path).size > 1024 * 1024) return null;
		// tsconfig and biome files allow comments and trailing commas.
		const text = readFileSync(path, "utf8")
			.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_match, string?: string) => string ?? "")
			.replace(/,(\s*[}\]])/g, "$1");
		const parsed: unknown = JSON.parse(text);
		return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

function readToml(path: string): ReturnType<typeof parseTomlDocument> {
	try {
		const stats = statSync(path);
		if (!stats.isFile() || stats.size > 1024 * 1024) return null;
		return parseTomlDocument(readFileSync(path, "utf8"));
	} catch {
		return null;
	}
}

const RUNNER_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
	[/\bvitest\b/, "vitest"],
	[/\bjest\b/, "jest"],
	[/\bmocha\b/, "mocha"],
	[/\b(?:node|tsx)\b[^&|;]*\s--test\b/, "node:test"],
	[/\bpytest\b/, "pytest"],
	[/\bcargo test\b/, "cargo test"],
	[/\bgo test\b/, "go test"],
];

function runnerOf(command: string): string | undefined {
	return RUNNER_PATTERNS.find(([pattern]) => pattern.test(command))?.[1];
}

/** The deterministic facts of the tree at `cwd`; `ciCommands` are the CI run lines already inventoried. */
export function treeFacts(cwd: string, ciCommands: ReadonlyArray<string> = []): TreeFact[] {
	const facts: TreeFact[] = [];
	const manifest = readJson(join(cwd, "package.json"));
	const lockfile = LOCKFILES.find(([file]) => existsSync(join(cwd, file)));
	let pyprojectLoaded = false;
	let pyprojectDoc: ReturnType<typeof parseTomlDocument> = null;
	const pyproject = (): ReturnType<typeof parseTomlDocument> => {
		if (!pyprojectLoaded) {
			pyprojectDoc = readToml(join(cwd, "pyproject.toml"));
			pyprojectLoaded = true;
		}
		return pyprojectDoc;
	};
	if (manifest !== null || lockfile !== undefined) {
		const declared = typeof manifest?.packageManager === "string";
		facts.push({
			key: "package-manager",
			value: packageManager(cwd),
			source: declared ? "package.json packageManager" : (lockfile?.[0] ?? "package.json"),
		});
	} else if (!existsSync(join(cwd, "package.json"))) {
		if (existsSync(join(cwd, "uv.lock"))) {
			facts.push({ key: "package-manager", value: "uv", source: "uv.lock" });
		} else if (existsSync(join(cwd, "poetry.lock"))) {
			facts.push({ key: "package-manager", value: "poetry", source: "poetry.lock" });
		} else {
			const doc = pyproject();
			if (doc !== null && tomlTableAt(doc, ["tool", "poetry"]) !== null) {
				facts.push({ key: "package-manager", value: "poetry", source: "pyproject.toml [tool.poetry]" });
			}
		}
	}
	const scripts =
		manifest?.scripts !== null && typeof manifest?.scripts === "object" && !Array.isArray(manifest?.scripts)
			? Object.fromEntries(
					Object.entries(manifest.scripts as Record<string, unknown>).filter(
						(entry): entry is [string, string] => typeof entry[1] === "string",
					),
				)
			: {};
	const testCommands = [
		...Object.entries(scripts)
			.filter(([name]) => name === "test" || name.startsWith("test:"))
			.map(([name, command]) => ({ command, source: `package.json scripts.${name}` })),
		...ciCommands.map((command) => ({ command, source: "CI" })),
	];
	const runners = new Map<string, string>();
	for (const { command, source } of testCommands) {
		const runner = runnerOf(command);
		if (runner !== undefined && !runners.has(runner)) runners.set(runner, source);
	}
	// Two runners in one tree leave no single value a rule could contradict.
	if (runners.size === 1) {
		const [value, source] = [...runners][0] ?? ["", ""];
		facts.push({ key: "test-runner", value, source });
	}
	const biome = ["biome.json", "biome.jsonc"].find((file) => existsSync(join(cwd, file)));
	const prettier =
		[".prettierrc", ".prettierrc.json", ".prettierrc.js", ".prettierrc.yaml", "prettier.config.js"].find((file) =>
			existsSync(join(cwd, file)),
		) ?? (manifest?.prettier !== undefined ? "package.json prettier" : undefined);
	if (biome !== undefined && prettier === undefined) facts.push({ key: "formatter", value: "biome", source: biome });
	if (prettier !== undefined && biome === undefined)
		facts.push({ key: "formatter", value: "prettier", source: prettier });
	if (biome === undefined && prettier === undefined) {
		const doc = pyproject();
		const ruffFile = ["ruff.toml", ".ruff.toml"].find((file) => existsSync(join(cwd, file)));
		const ruffTable =
			ruffFile !== undefined ? readToml(join(cwd, ruffFile)) : doc !== null ? tomlTableAt(doc, ["tool", "ruff"]) : null;
		const inCi = (pattern: RegExp): string | undefined =>
			ciCommands.some((command) => pattern.test(command)) ? "CI" : undefined;
		const ruffFormat =
			ruffTable !== null && tomlTableAt(ruffTable, ["format"]) !== null
				? (ruffFile ?? "pyproject.toml [tool.ruff.format]")
				: inCi(/\bruff format\b/);
		const black =
			doc !== null && tomlTableAt(doc, ["tool", "black"]) !== null
				? "pyproject.toml [tool.black]"
				: inCi(/(?:^|[;&|] ?|\brun |\buvx |-m )black\s/);
		// Ruff configured without a format table may only lint: it names no formatter, and beside black it leaves the choice open.
		if (ruffFormat !== undefined && black === undefined)
			facts.push({ key: "formatter", value: "ruff", source: ruffFormat });
		if (black !== undefined && ruffFormat === undefined && ruffTable === null)
			facts.push({ key: "formatter", value: "black", source: black });
	}
	const compilerOptions = readJson(join(cwd, "tsconfig.json"))?.compilerOptions;
	if (compilerOptions !== null && typeof compilerOptions === "object") {
		const strict = (compilerOptions as Record<string, unknown>).strict;
		if (typeof strict === "boolean") facts.push({ key: "ts-strict", value: String(strict), source: "tsconfig.json" });
	}
	const engines = manifest?.engines;
	if (engines !== null && typeof engines === "object") {
		const node = (engines as Record<string, unknown>).node;
		if (typeof node === "string") facts.push({ key: "node-engine", value: node, source: "package.json engines.node" });
	}
	if (Object.keys(scripts).length > 0)
		facts.push({ key: "scripts", value: Object.keys(scripts).join(", "), source: "package.json scripts" });
	return facts;
}

const VERB = String.raw`\b(?:always\s+|must\s+|should\s+|prefer\s+|use\s+|run\s+)*(?:use|prefer|run|format with|formatted with)\s+`;

const NEGATION_RE =
	/\b(?:not|never|no longer|avoid|instead of|rather than)\b|\b(?:don|doesn|isn|aren|shouldn|mustn)['’]?t\b/;

/** The clause of `text` that ends at `index`: what precedes it back to the last sentence, semicolon or colon break. */
function clauseBefore(text: string, index: number): string {
	return (
		text
			.slice(0, index)
			.split(/[;,:.!?]\s/)
			.at(-1) ?? ""
	);
}

/**
 * The first of `values` a rule asserts in a clause that does not negate it: "Do
 * not use npm; use pnpm" asserts pnpm, and "Never use yarn" asserts nothing.
 */
function assertedValue(normalized: string, values: string): string | undefined {
	for (const match of normalized.matchAll(new RegExp(`${VERB}(${values})\\b`, "g"))) {
		if (!NEGATION_RE.test(clauseBefore(normalized, match.index))) return match[1];
	}
	return undefined;
}

const BRINGS_IN =
	"add|adds|adding|create|creates|creating|introduce|introduces|reintroduce|restore|install|installs|import|imports|use|uses|using|depend on|require|requires|vendor|bring back|commit|check in|run|runs|running|execute|executes|executing|invoke|invokes|invoking|call|calls|calling|start|starts|starting|restart|restarts|restarting|trigger|triggers|triggering";

/** Words that open a new condition, so a negation before them does not govern what follows. */
const CONDITION_BREAK_RE = /\b(?:without|before|after|from|when|whenever|unless|until|while|if|so|but)\b/;

/** The bring-in verb directly governing the citation: at most an article or earlier citations of the same list between them. */
const GOVERNED_RE = new RegExp(
	`\\b(?:${BRINGS_IN})\\s+(?:(?:a|an|the|any|another|new|back)\\s+)*(?:\`[^\`]*\`\\s*(?:(?:,|or|and|nor)\\s*)?)*$`,
);

/**
 * Whether the rule forbids bringing in what it cites at `index`: "Never add
 * `lodash`" or "Do not create `src/x.js`". Such a citation names something the
 * tree should not hold, so its absence does not make the rule stale. The verb
 * must take the citation as its object under the negation: "Never commit
 * without running `x`" and "Never import from `y`" cite what must exist.
 */
export function forbidsCitation(text: string, index: number): boolean {
	const clause = (clauseBefore(text.toLowerCase(), index).split(CONDITION_BREAK_RE).at(-1) ?? "").trimStart();
	const verb = GOVERNED_RE.exec(clause);
	return verb !== null && NEGATION_RE.test(clause.slice(0, verb.index));
}

const JS_PACKAGE_MANAGERS: ReadonlySet<string> = new Set(["pnpm", "npm", "yarn", "bun"]);
const PYTHON_PACKAGE_MANAGERS: ReadonlySet<string> = new Set(["uv", "poetry", "pip", "pipenv", "pdm"]);
const JS_FORMATTERS: ReadonlySet<string> = new Set(["prettier", "biome"]);
const PYTHON_FORMATTERS: ReadonlySet<string> = new Set(["ruff", "black"]);

const PY_FORMATTER_RE = new RegExp(
	`${VERB}(black)(?![-\\s]box\\b)\\b|\\b(?:format|formatted)\\s+with\\s+(ruff)\\b|\\b(ruff)\\s+format\\b`,
	"g",
);

function assertedPythonFormatter(normalized: string): string | undefined {
	for (const match of normalized.matchAll(PY_FORMATTER_RE)) {
		if (!NEGATION_RE.test(clauseBefore(normalized, match.index))) return match[1] ?? match[2] ?? match[3];
	}
	return undefined;
}

/** The tree-fact values a rule asserts, for the keys the table can check. */
export function factClaims(text: string): Array<{ key: TreeFactKey; value: string }> {
	const normalized = text.toLowerCase().replace(/`/g, "");
	const claims: Array<{ key: TreeFactKey; value: string }> = [];
	const jsManager = assertedValue(normalized, "pnpm|npm|yarn|bun");
	if (jsManager) claims.push({ key: "package-manager", value: jsManager });
	const pyManager = assertedValue(normalized, "uv|poetry|pip|pipenv|pdm");
	if (pyManager) claims.push({ key: "package-manager", value: pyManager });
	const runner = assertedValue(normalized, "node:test|vitest|jest|mocha|pytest|cargo test|go test");
	if (runner) claims.push({ key: "test-runner", value: runner });
	const jsFormatter = assertedValue(normalized, "prettier|biome");
	if (jsFormatter) claims.push({ key: "formatter", value: jsFormatter });
	const pyFormatter = assertedPythonFormatter(normalized);
	if (pyFormatter) claims.push({ key: "formatter", value: pyFormatter });
	if (/\bstrict(?:\s+mode)?\s+(?:is\s+)?(?:off|disabled)\b|\bstrict"?\s*:\s*false\b|\bnot\s+strict\b/.test(normalized))
		claims.push({ key: "ts-strict", value: "false" });
	else if (/\bstrict(?:\s+mode)?\s+(?:is\s+)?(?:on|enabled)\b|\bstrict"?\s*:\s*true\b/.test(normalized))
		claims.push({ key: "ts-strict", value: "true" });
	const node = /\bnode(?:\.js)?\s*(?:v|>=\s*|version\s+)?(\d{1,2})(?:\.\d+)*\b/.exec(normalized)?.[1];
	if (node) claims.push({ key: "node-engine", value: node });
	return claims;
}

/** JS and Python toolchains share `package-manager` and `formatter` keys without contradicting across ecosystems. */
function sameToolchainFamily(key: TreeFactKey, claimValue: string, factValue: string): boolean {
	if (key === "package-manager") {
		return (
			(JS_PACKAGE_MANAGERS.has(claimValue) && JS_PACKAGE_MANAGERS.has(factValue)) ||
			(PYTHON_PACKAGE_MANAGERS.has(claimValue) && PYTHON_PACKAGE_MANAGERS.has(factValue))
		);
	}
	if (key === "formatter") {
		return (
			(JS_FORMATTERS.has(claimValue) && JS_FORMATTERS.has(factValue)) ||
			(PYTHON_FORMATTERS.has(claimValue) && PYTHON_FORMATTERS.has(factValue))
		);
	}
	return true;
}

/** Whether two asserted claims disagree within the same toolchain family. */
export function claimsConflict(
	a: { key: TreeFactKey; value: string },
	b: { key: TreeFactKey; value: string },
): boolean {
	return a.key === b.key && a.value !== b.value && sameToolchainFamily(a.key, a.value, b.value);
}

/** Whether a claimed value disagrees with a fact of the same key. */
function claimContradicts(claim: { key: TreeFactKey; value: string }, fact: TreeFact): boolean {
	if (claim.key !== fact.key) return false;
	if (claim.key === "node-engine") {
		// A rule naming a Node major below the engine's minimum states a version the tree refuses.
		const minimum = Number(/\d+/.exec(fact.value)?.[0] ?? Number.NaN);
		return Number.isFinite(minimum) && Number(claim.value) < minimum;
	}
	if (!sameToolchainFamily(claim.key, claim.value, fact.value)) return false;
	return claim.value !== fact.value;
}

/** The first tree fact a rule contradicts. */
export function contradictingFact(text: string, facts: ReadonlyArray<TreeFact>): TreeFact | undefined {
	for (const claim of factClaims(text)) {
		const fact = facts.find((candidate) => claimContradicts(claim, candidate));
		if (fact) return fact;
	}
	return undefined;
}
