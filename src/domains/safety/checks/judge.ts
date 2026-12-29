// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { sha256Hex } from "../../../core/hash.js";
import type { DeclaredNumericCompare, DeclaredPerfBudget } from "./catalog.js";
import {
	compareNumeric,
	extractNumericPayloadText,
	type NumericCompareReport,
	parseNumericPayload,
} from "./numeric.js";
import {
	capturePerfEnvironment,
	evaluatePerfBudget,
	type PerfBaseline,
	type PerfBudgetReport,
	type PerfEnvironment,
	parsePerfBaseline,
} from "./perf.js";
import type { ReproduceReport } from "./reproduce.js";
import { readRegularFileText } from "./toolchain.js";

/** The structured verdict a numeric-compare, perf-budget or reproduce check records beside the command facts. */
export type DeclaredCheckReport = NumericCompareReport | PerfBudgetReport | ReproduceReport;

/**
 * Output ceiling for a judged check's command. A numeric payload may carry up
 * to NUMERIC_PAYLOAD_CAPS.elements numbers, which as printed JSON can exceed
 * the safe-exec default of 600 KB by a wide margin, so the judged path has its
 * own bound. The runner retains the whole capture in memory as a string until
 * judgement, so this constant is also the memory bound one judged check may
 * hold; output past it ends the command before judgement. Baseline recording
 * runs the same command under the same ceiling, and a reference or baseline
 * file is refused past it before being read, so no judged input exceeds it.
 */
export const JUDGED_CHECK_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

/** The exit status pytest (`NO_TESTS_COLLECTED`) and unittest (`NO TESTS RAN`, Python 3.12+) give a run that collected no test. */
export const NO_TESTS_COLLECTED_EXIT = 5;

/** `uv run` options that take a value, so the token after one is not the command. */
const UV_RUN_VALUE_OPTIONS = new Set([
	"--with",
	"--with-editable",
	"--with-requirements",
	"--python",
	"-p",
	"--project",
	"--directory",
	"--package",
	"--extra",
	"--group",
	"--only-group",
	"--no-group",
	"--env-file",
	"--index",
	"--default-index",
	"--index-url",
	"--extra-index-url",
	"--find-links",
	"-f",
	"--cache-dir",
	"--config-file",
]);

/** Python options that take a value before `-m`. */
const PYTHON_VALUE_OPTIONS = new Set(["-W", "-X", "--check-hash-based-pycs"]);

export function executableName(arg: string | undefined): string {
	return (
		(arg ?? "")
			.split(/[\\/]/u)
			.pop()
			?.replace(/\.exe$/iu, "") ?? ""
	);
}

/** Where the launched command starts: after `uv run [options] [--]`, `poetry run [--]` or `pipenv run [--]`, else 0. */
function launchedCommandIndex(argv: ReadonlyArray<string>): number {
	const launcher = executableName(argv[0]);
	if (argv[1] !== "run" || !["uv", "poetry", "pipenv"].includes(launcher)) return 0;
	let index = 2;
	while (launcher === "uv" && argv[index]?.startsWith("-") === true && argv[index] !== "--") {
		const option = argv[index] ?? "";
		index += UV_RUN_VALUE_OPTIONS.has(option) ? 2 : 1;
	}
	return argv[index] === "--" ? index + 1 : index;
}

/**
 * Which Python test runner an argv runs, pytest or unittest, read from its start: an optional `uv run`, `poetry run` or
 * `pipenv run` launcher, then a Python interpreter with `-m pytest|unittest`, or a `pytest` / `py.test` executable. A
 * `-m pytest` handed to anything else (`npm run pytest`, a script given `-m pytest`) is not a Python test runner.
 * `module` is the index of `-m`, absent for a pytest executable.
 */
export function pythonTestRunnerAt(
	argv: ReadonlyArray<string>,
): { runner: "pytest" | "unittest"; module?: number } | null {
	let index = launchedCommandIndex(argv);
	const executable = executableName(argv[index]);
	if (/^py\.?test$/u.test(executable)) return { runner: "pytest" };
	if (!/^python(?:\d+(?:\.\d+)?)?$/u.test(executable)) return null;
	index += 1;
	while (index < argv.length && argv[index] !== "-m") {
		const option = argv[index] ?? "";
		// A script path or `-c` code before `-m` means the interpreter runs that instead.
		if (!option.startsWith("-") || option === "-c" || option === "-") return null;
		index += PYTHON_VALUE_OPTIONS.has(option) ? 2 : 1;
	}
	const module = argv[index + 1];
	return argv[index] === "-m" && (module === "pytest" || module === "unittest")
		? { runner: module, module: index }
		: null;
}

export function pythonTestRunner(argv: ReadonlyArray<string>): "pytest" | "unittest" | null {
	return pythonTestRunnerAt(argv)?.runner ?? null;
}

/**
 * Whether the runner's own summary says it collected no test and nothing failed: unittest's `NO TESTS RAN` (a
 * `setUpClass` or `setUpModule` error also exits 5 on Python 3.12+, but prints `FAILED`), or pytest's `no tests ran`
 * / `collected 0 items` with no failure or error section.
 */
function reportsNoTests(output: string): boolean {
	if (/^FAILED\b|^ERROR:|\b\d+ (?:failed|errors?)\b|=+ (?:ERRORS|FAILURES) =+/mu.test(output)) return false;
	return /^NO TESTS RAN\s*$/mu.test(output) || /\bno tests ran\b|^collected 0 items\b/mu.test(output);
}

/**
 * A pytest or unittest run that exited 5 and whose own summary says no test was collected judged nothing: a
 * script-style test file with module-level asserts is not a test case either runner collects (CLI-P51). Exit 5
 * alone is not enough, since a fixture error or `sys.exit(5)` can give it too. Host verification seals the same
 * run as not run.
 */
export function collectedNoTests(argv: ReadonlyArray<string>, exitCode: number | null, output: string): boolean {
	return exitCode === NO_TESTS_COLLECTED_EXIT && pythonTestRunner(argv) !== null && reportsNoTests(output);
}

/**
 * Read a sealed judged-check file (a numeric reference or perf baseline) by
 * absolute path under the same cap and regular-file rule as `readCheckFile`.
 * Undefined when it is absent or cannot be read. Admission digests what this
 * returns and host verification judges it, so both see the same bytes.
 */
export function readJudgedFile(absolutePath: string): string | undefined {
	try {
		const read = readRegularFileText(absolutePath, JUDGED_CHECK_MAX_OUTPUT_BYTES);
		return read.ok ? read.text : undefined;
	} catch {
		return undefined;
	}
}

/** The sha256 of a judged check file's text, null when it is absent: the digest a judged report records for it. */
export function judgedFileSha256(text: string | undefined): string | null {
	return text === undefined ? null : sha256Hex(text);
}

/**
 * Judge a numeric-compare command's stdout against reference text already
 * read from disk. Pure. The report records the identity of both texts it
 * judged: the reference's digest and size beside the caller's label (and its
 * path when the caller names one), and the digest and size of the payload
 * text extracted from stdout.
 */
export function judgeNumericTexts(
	stdout: string,
	referenceText: string,
	tolerance: DeclaredNumericCompare["tolerance"],
	referenceLabel: string,
	referencePath?: string,
): NumericCompareReport | Error {
	const reference = parseNumericPayload(referenceText, referenceLabel);
	if (reference instanceof Error) return reference;
	const payloadText = extractNumericPayloadText(stdout);
	const actual = parseNumericPayload(payloadText, "command output");
	if (actual instanceof Error) return actual;
	return {
		...compareNumeric(actual, reference, tolerance),
		reference: {
			source: referenceLabel,
			...(referencePath !== undefined ? { path: referencePath } : {}),
			sha256: sha256Hex(referenceText),
			bytes: Buffer.byteLength(referenceText, "utf8"),
		},
		actual: { sha256: sha256Hex(payloadText), bytes: Buffer.byteLength(payloadText, "utf8") },
	};
}

interface JudgePerfOptions {
	/** The judging host; captured from this process when omitted. Tests inject one for determinism. */
	environment?: PerfEnvironment;
}

/**
 * Judge a measured wall time against a budget, or against baseline text
 * already read from disk. Pure given `options.environment`. A baseline
 * judgement records the baseline file's identity and compares its recorded
 * host against the judging host; that comparison is reported, never enforced.
 */
export function judgePerfTexts(
	measuredMs: number,
	perf: DeclaredPerfBudget,
	baselineText: string | undefined,
	baselineLabel: string,
	options: JudgePerfOptions = {},
): PerfBudgetReport | Error {
	let baseline: PerfBaseline | undefined;
	let provenance: PerfBudgetReport["baseline"];
	if (perf.baseline !== undefined) {
		if (baselineText === undefined) {
			return new Error(`${baselineLabel} is missing; record it with \`pancode verifiers baseline <id>\``);
		}
		const parsed = parsePerfBaseline(baselineText, baselineLabel);
		if (parsed instanceof Error) return parsed;
		baseline = parsed;
		provenance = {
			path: perf.baseline,
			sha256: sha256Hex(baselineText),
			bytes: Buffer.byteLength(baselineText, "utf8"),
			...(parsed.recordedAt !== undefined ? { recordedAt: parsed.recordedAt } : {}),
			...(parsed.check !== undefined ? { check: parsed.check } : {}),
		};
	}
	const report = evaluatePerfBudget(measuredMs, {
		...(perf.budget !== undefined ? { budget: perf.budget } : {}),
		...(baseline !== undefined ? { baseline, environment: options.environment ?? capturePerfEnvironment() } : {}),
		...(perf.tolerance?.relative !== undefined ? { relative: perf.tolerance.relative } : {}),
	});
	if (report instanceof Error || provenance === undefined) return report;
	return { ...report, baseline: provenance };
}
