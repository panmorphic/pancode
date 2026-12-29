// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Claimed validations, measured against the commands the run actually ran.
 *
 * E7 grounded `mutatedPaths` against the run's own tool events. The same defect
 * lives one field over. Observed live (receipt 1yd79n91i9b0): a `verifier-report`
 * sealed `{"verdict":"pass","checks":[{"name":"npm run typecheck","passed":true,
 * "evidence":"exit 0"}]}` on a project with no `typecheck` script, from a run
 * whose complete tool list was six reads and a grep. No shell call ran at all,
 * and the receipt still carried `quality: pass`.
 *
 * `validateVerifier` derives quality from the verdict alone, and the mutation
 * validator only asks whether *some* validation command ran, not whether the
 * named one did. This module answers the narrower question, using the same
 * canonical command identity the finish-contract gate and `run-effects` use, so
 * a claim and an execution are compared under one notion of "the same check".
 *
 * A remark such as "(12 passing)" is not part of a command. Its arguments
 * are: a file selection never answers for the whole suite, or vice versa.
 * An unmatched claim only becomes a correctness downgrade when the run executed
 * no checking call at all; a run that ran commands the canonical detector does
 * not recognize gets `unmatched-command`, which is reported and never used to
 * take a quality label away. That distinction was bought live: a coder verified
 * its own fix with `node -e "import('./src/sum.js')..."`, real work that
 * `detectValidationCommand` does not enumerate, and calling that a fabricated
 * check would be the same false-confidence defect pointed the other way.
 *
 * Because a miss here costs a line of receipt noise rather than an open gate,
 * this module reads claims under the wider `grounding` vocabulary: read
 * verification (`git diff`), ad-hoc checks (`node -e`), and the runners the
 * strict set omits (`npx vitest`, `tsc --noEmit`). The finish contract and the
 * mutation-report validator keep the strict vocabulary, where a match is spent
 * on a gate and `git diff` must not satisfy one.
 *
 * Only passing claims are checked: a check the worker reports as failed is a
 * report against its own interest and needs no corroboration.
 */

import { parseVerifierPayload } from "../../core/json-payload.js";
import { withoutLeadingCdTo } from "../../core/leading-cd.js";
import type { ValidationGroundingBasis } from "../../core/telemetry/run-vocabulary.js";
import { ToolNames } from "../../core/tool-names.js";
import { parseVerifierResult } from "../agents/index.js";
import { stripTrailingValidationProse } from "../agents/result-contract-builder-report.js";
import type { ResultContract } from "../agents/result-contract-types.js";
import { packageScriptId } from "../safety/finish-entries.js";
import { typedValidationSummary } from "../safety/finish-validation-evidence.js";
import { checkWritesTree, verifyArgumentScope } from "../safety/index.js";
import { checkIdentity, detectValidationCommand, observedValidationCommand } from "../safety/protected-artifacts.js";
import type { RunEffectsRecorder } from "../safety/run-effects.js";

/** Contract kinds whose terminal payload carries a correctness claim to ground. */
const GROUNDED_CONTRACT_KINDS: ReadonlySet<ResultContract["kind"]> = new Set([
	"verifier-report",
	"review-verdict",
	"mutation-report",
]);

/** Claimed check names quoted back in one outcome detail before it is truncated. */
const UNGROUNDED_NAME_LIMIT = 4;

interface ValidationGrounding {
	/** Passing validation claims the terminal result carried. */
	claimed: number;
	/** Claims matched to a command this run ran to a clean exit. */
	grounded: number;
	/** Claim names with no matching execution, stably ordered, bounded. */
	ungrounded: ReadonlyArray<string>;
	/** Diagnostic only: a matching failed execution is not an absent execution or a pass. */
	refuted?: ReadonlyArray<{ name: string; check: string }>;
	/**
	 * Why the unmatched claims are unmatched. `no-command-executed` means the run
	 * ran nothing that could have checked anything, which is the only basis that
	 * takes a quality label away. `unmatched-command` means it ran something the
	 * canonical detector does not enumerate, which is reported and nothing more.
	 * `unattributable-status` means an unmatched claim names a command the run
	 * ran, but the call's exit status was a later command's (`make test; echo
	 * EXIT=$?`), so nothing observed says it passed; reported, never a downgrade.
	 * `unobserved-lane` means the run's tool lane was not observed (a CLI subprocess), so nothing can match or rule out
	 * an execution (DESIGN 4.8 V1: unobserved, never zero); the claims read unknown, never ungrounded.
	 * `grounded` means every claim matched an executed command.
	 */
	basis: ValidationGroundingBasis;
	/** Paths edited after a matching check passed when `basis === "stale-after-edit"` (264). */
	staleEditedPaths?: ReadonlyArray<string>;
}

export interface ValidationGroundingInput {
	cwd?: string;
	contractKind: ResultContract["kind"] | null;
	/** The run's terminal assistant text, or null when none was captured. */
	output: string | null;
	/** Canonical validation commands the run ran to a clean exit. */
	executedCommands: ReadonlySet<string>;
	/** Settled checks on this revision, including failures which cannot ground a passing claim. */
	currentChecks?: ReturnType<RunEffectsRecorder["currentCheckCalls"]>;
	/** Commands that ran in a bash call whose exit status was not theirs; they ground no claim (bt-9). */
	unattributableCommands?: ReadonlySet<string>;
	/** Successful shell and typed-verification calls this run made, matched or not. */
	executedCheckingCalls: number;
	/** False when PanCode did not see the run's tool calls (a CLI subprocess): zero executions then says nothing. */
	toolLaneObserved?: boolean;
	/** The gates a verifier's task declared; `verify <id>` ran the gate's command text. */
	taskGates?: ReadonlyArray<{ id: string; text: string }>;
	/** Passing `verify` runs on the run's final tree (`CheckFreshness.verifyRuns`): check id and resolved command. */
	verifyRuns?: ReadonlyArray<{ check: string; command: string }>;
	/** Passing `verify` runs invalidated by a later edit, with the paths edited after them (264). */
	staleVerifyRuns?: ReadonlyArray<{ check: string; command: string; editedAfter: ReadonlyArray<string> }>;
	/** Attributable verification commands invalidated by a later edit, with the paths edited after them (264b). */
	staleCommands?: ReadonlyArray<{ command: string; editedAfter: ReadonlyArray<string> }>;
	/** True when the run was asked to change nothing; its verifier report's inspection prose then reports reads. */
	readOnly?: boolean;
}

interface ClaimedValidation {
	name: string;
	evidence?: string;
}

type CurrentCheck = NonNullable<ValidationGroundingInput["currentChecks"]>[number];

/** Only an unqualified verify call ran the check as declared. Its resolved argv always stands for itself. */
function observedNames(call: CurrentCheck, gates: ValidationGroundingInput["taskGates"]): string[] {
	const [first, resolved] = call.keys;
	if (!first) return [];
	const verify = call.tool === ToolNames.Verify;
	const scope = verify && verifyArgumentScope(call.args);
	if (scope) return scope.argv === null ? [] : [scope.name, ...(resolved ? [resolved] : [])];
	const names = call.plainCommand ? [call.plainCommand, ...call.keys] : [...call.keys];
	const ids = verify ? [first] : call.declared.map((check) => check.id);
	const script = packageScriptId(call.plainCommand ?? first);
	if (script) ids.push(script);
	for (const id of ids) {
		names.push(id, `verify ${id}`);
		const gate = gates?.find((candidate) => candidate.id === id);
		if (gate) names.push(gate.text);
	}
	return names;
}

/** Remove report notation only. In `verify test (npm test -- file)` the command specifies the selection. */
export function validationClaimCommand(name: string, cwd?: string): string {
	const label = name.trim().replace(/:\s+\d+(?:\/\d+)?\s+(?:pass(?:ed|ing)?|tests? passed)\b.*$/iu, "");
	const bare = stripTrailingValidationProse(label);
	const annotation = label.slice(bare.length).trim();
	const inner = annotation.startsWith("(") && annotation.endsWith(")") ? annotation.slice(1, -1).trim() : "";
	const command = inner && /^(?:verify\b|[\w.:-]+(?: check)?$)/iu.test(bare) && namesCommand(inner) ? inner : bare;
	const unquoted = command.replace(/^verify:\s*/u, "").replace(/^`([^`]+)`$/u, "$1");
	const id = /^verify check(?:=|\s+)['"`]?([\w.:-]+)['"`]?$/iu.exec(unquoted)?.[1];
	return id ? `verify ${id}` : withoutLeadingCdTo(unquoted, cwd);
}

const identity = (command: string) => checkIdentity(observedValidationCommand(command));

function namesCommand(label: string): boolean {
	return (
		detectValidationCommand(label, "grounding").kind === "validation" || /^(?:npm|pnpm|yarn|verify)\s+/u.test(label)
	);
}

/** The detector labels entire families ("node --test", "pytest"). Only the settled calls retain their selectors. */
function currentMatcher(input: ValidationGroundingInput) {
	const calls = (input.toolLaneObserved === false ? [] : (input.currentChecks ?? [])).map((call) => {
		const names = observedNames(call, input.taskGates);
		const [check = "", command = ""] = call.keys;
		return {
			check: names[0] ?? check,
			passed: call.passed,
			identities: new Set(names.map(identity)),
			verify: call.tool === ToolNames.Verify && names.includes(check) ? [{ check, command }] : [],
		};
	});
	return (claim: ClaimedValidation) => {
		const label = validationClaimCommand(claim.name, input.cwd);
		const command = namesCommand(label);
		const key = identity(label);
		const exact = calls.filter((call) => call.identities.has(key)).slice(-1);
		const matching = command || exact.length ? exact : calls.filter((call) => groundedByVerifyRun(claim, call.verify));
		const failed = matching.find((call) => !call.passed);
		if (failed) return { command: command || exact.length > 0, passed: false, refuted: failed.check };
		if (matching.length) return { command, passed: true };
		// Inspection-only calls have no settled check. Never fall back from a real check to a runner label.
		const inspection = /^(?:git (?:diff|status)|node -e)\b/u.test(label) || /^(?:tool:)?verify$/iu.test(label);
		if (inspection) return { command, passed: isExecuted(label, input.executedCommands) };
		if (input.currentChecks) return { command, passed: false };
		const passed =
			[...input.executedCommands].some((ran) => identity(ran) === key) ||
			(input.verifyRuns ?? []).some((run) => identity(run.command) === key);
		return { command, passed };
	};
}

/** Failed declarations to report, not work the builder is authorized to fix. */
export function missingFailedChecks(output: string, calls: readonly CurrentCheck[]): string[] {
	const parsed = parseVerifierPayload(output);
	if (!parsed.ok) return [];
	const entries = parsed.value.validations;
	const reported = new Set<string>();
	if (Array.isArray(entries))
		for (const entry of entries) {
			if (entry?.passed === false && entry.baseline !== true && typeof entry.name === "string")
				reported.add(identity(validationClaimCommand(entry.name)));
		}
	const missing = new Set<string>();
	for (const call of calls) {
		if (call.passed || (call.tool !== ToolNames.Verify && !call.declared.length)) continue;
		const names = observedNames(call, undefined);
		if (names[0] && !names.some((name) => reported.has(identity(name)))) missing.add(names[0]);
	}
	return [...missing].slice(0, UNGROUNDED_NAME_LIMIT);
}

/**
 * A typed check ran as `verify <id>`, and a report names it by that id or, for
 * a task gate, by the command the task wrote. Both name the same execution.
 */
function withTypedCheckNames(
	executed: ReadonlySet<string>,
	gates: ReadonlyArray<{ id: string; text: string }>,
): ReadonlySet<string> {
	const names = new Set(executed);
	for (const command of executed) {
		const id = /^verify (\S+)$/u.exec(command)?.[1];
		if (id === undefined || id === "frontend") continue;
		names.add(id);
		const gate = gates.find((candidate) => candidate.id === id);
		if (gate === undefined) continue;
		names.add(gate.text);
		// A claim naming the gate's command is read as its canonical spelling.
		names.add(claimIdentity(gate.text));
	}
	return names;
}

function normalize(value: string): string {
	return value
		.trim()
		.replace(/\s+/gu, " ")
		.toLowerCase()
		.replace(/\b(?:npm|pnpm|yarn) (?:run )?test(?=\s|$|[^\w:-]|:(?:\s|$))/gu, "npm run test");
}

/**
 * The canonical command a claim names, or its normalized text when the claim
 * is not spelled as a shell command ("typecheck", "unit tests").
 */
function claimIdentity(name: string): string {
	const detected = detectValidationCommand(name, "grounding");
	return detected.kind === "validation" ? normalize(detected.matched) : normalize(name);
}

function claimedValidations(output: string | null): ClaimedValidation[] {
	if (output === null) return [];
	// Read as the verifier contract reads it, so a report it accepted cannot yield
	// no claims here and seal a fabricated pass as measured.
	const parsed = parseVerifierPayload(output);
	if (!parsed.ok) return [];
	const record = parsed.value;
	const entries = record.checks ?? record.validations;
	if (!Array.isArray(entries)) return [];
	const names: ClaimedValidation[] = [];
	for (const entry of entries) {
		if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
		const check = entry as Record<string, unknown>;
		if (check.passed !== true || typeof check.name !== "string") continue;
		// A baseline ran before the change, so it claims nothing about the changed tree (bt-17).
		if (check.baseline === true) continue;
		const name = check.name.trim();
		if (name.length === 0) continue;
		names.push(typeof check.evidence === "string" ? { name, evidence: check.evidence } : { name });
	}
	return names;
}

function contains(text: string, command: string): boolean {
	let start = text.indexOf(command);
	while (start >= 0) {
		const before = text[start - 1];
		const end = start + command.length;
		const after = text[end];
		const beforeBoundary = before === undefined || !/[\w:-]/u.test(before);
		const afterBoundary =
			after === undefined ||
			!/[\w:-]/u.test(after) ||
			(after === ":" && (text[end + 1] === undefined || /\s/u.test(text[end + 1] ?? "")));
		if (beforeBoundary && afterBoundary) return true;
		start = text.indexOf(command, start + 1);
	}
	return false;
}

/**
 * The identities of the typed checks a claim names as `verify <id>`, spelled as the run records a verify call.
 * Read from the claim's own text, because a claim such as `verify python-unittest (python3 -m unittest ...)`
 * also spells a command, and its canonical identity keeps only that command.
 */
function namedVerifyChecks(name: string): string[] {
	const identities: string[] = [];
	for (const match of normalize(name).matchAll(/(?:^|[^\w:-])verify ([a-z0-9][a-z0-9._:-]*)/gu)) {
		const id = match[1]?.replace(/[.:]+$/u, "") ?? "";
		const identity = typedValidationSummary("verify", { args: { check: id } });
		if (identity !== null) identities.push(normalize(identity));
	}
	return identities;
}

function isExecuted(name: string, executed: ReadonlySet<string>): boolean {
	const claim = claimIdentity(name);
	if (claim.length === 0) return true;
	// A report may name the typed verifier itself. Its successful tool result
	// is recorded separately from the resolved shell command it ran.
	if (claim === "verify" || claim === "tool:verify") return executed.has("tool:verify");
	const verifyChecks = namedVerifyChecks(name);
	for (const command of executed) {
		if (command === "tool:verify") continue;
		const ran = normalize(command);
		if (ran.length === 0) continue;
		if (contains(claim, ran) || contains(ran, claim) || verifyChecks.includes(ran)) return true;
	}
	return false;
}

/**
 * A verify run on the final tree grounds a claim that names its check id, in the claim or its evidence ("test check",
 * "verify check 'test'"), or names the command the check resolved to, even inside a parenthetical such as
 * `test check (python3 -m unittest, after change)`, which the whole-claim reading does not detect (bt-9).
 */
function groundedByVerifyRun(
	claim: ClaimedValidation,
	runs: ReadonlyArray<{ check: string; command: string }>,
): boolean {
	const name = normalize(claim.name);
	const evidence = claim.evidence === undefined ? "" : normalize(claim.evidence);
	const named = claim.name
		.split(/[(),;]/u)
		.map((part) => detectValidationCommand(part, "grounding"))
		.flatMap((detected) => (detected.kind === "validation" ? [normalize(detected.matched)] : []));
	for (const run of runs) {
		const id = normalize(run.check);
		if (id.length > 0 && (contains(name, id) || contains(evidence, id))) return true;
		const ran = detectValidationCommand(run.command, "grounding");
		if (ran.kind === "validation" && named.includes(normalize(ran.matched))) return true;
	}
	return false;
}

/**
 * A check a run performs, named as a noun: "unit tests", "typecheck", "lint". The bare noun "check" is not one: it
 * names a criterion ("Style check", "Evidence check"), which a read-only report judges by reading.
 */
const CHECK_NOUN =
	/\b(?:tests?|testing|specs?|type[- ]?check(?:s|ing)?|lint(?:s|ing)?|builds?|compil(?:e|es|ing)|smoke)\b/iu;
const ENDS_IN_CHECK_NOUN = new RegExp(`${CHECK_NOUN.source}(?:\\s+checks?)?\\W*$`, "iu");
/** A singular regression test named as an inspection criterion ("regression test", "the test is a real regression test"). */
const REGRESSION_TEST_END = /\bregression\s+test\W*$/iu;
/** Words that say a check ran or how it ended: "tests pass", "build succeeds", "no lint errors". */
const RUN_OUTCOME =
	/\b(?:pass(?:es|ed|ing)?|green|succeed(?:s|ed)?|successful(?:ly)?|clean|ok|ran|runs?|exit(?:s|ed)?|errors?|failures?|warnings?)\b/iu;
/** A check named by its run: "tested", "built", "linted". */
const CHECK_RAN = /\b(?:tested|built|compiled|linted|type[- ]?checked)\b/iu;
/** A criterion said to have executed: "style check ran", "checks exited 0". A verdict ("passed") is not execution. */
const CHECK_EXECUTED = /\bchecks?\b.*\b(?:ran|runs?|executed|exit(?:s|ed)?)\b/iu;

/**
 * Whether a name without a command claims a check ran: a check noun heads it ("unit tests", "typecheck", "lint
 * check"), a run outcome goes with it ("tests pass", "lint clean"), or it says the check ran ("tested", "style check
 * ran"). A check noun that only qualifies what was read ("test coverage", "spec compliance"), a singular regression
 * test criterion ("regression test", "the test is a real regression test") and a criterion name ("Style check") claim
 * no run.
 */
function claimsCheckRun(name: string): boolean {
	if (CHECK_RAN.test(name) || CHECK_EXECUTED.test(name)) return true;
	const trimmed = name.trim();
	return (
		CHECK_NOUN.test(name) &&
		((ENDS_IN_CHECK_NOUN.test(trimmed) && !REGRESSION_TEST_END.test(trimmed)) || RUN_OUTCOME.test(name))
	);
}

const HUNK_HEADER = /@@\s*-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s*@@/gu;
const NECESSITY_CHECK = /^necessity:\s*(\S+)\s+(.*)$/iu;
/** A repo-relative file path (with extension and optional line or symbol suffix) cited by a necessity check. */
const CITED_FILE_PATH = /^(?!\.{1,2}\/|\/)(?:[\w.-]+\/)*[\w.-]+\.[a-z][a-z0-9]{0,9}(?::\d+(?:-\d+)?|#[\w.$]+)?$/iu;
/**
 * An executable or script path (`./gradlew`, `./bin/test`, `../scripts/check.sh`, `/usr/bin/check`, `scripts/check.sh`,
 * `bin/test`, `tools/check.sh`), without matching English slash pairs (`limit/tail`, `read/write`) or slash commands.
 */
const SCRIPT_PATH =
	/(?:^|[\s(`"'[])(?:\.\.?\/[\w./-]+|\/[\w.-]+\/[\w./-]+|(?:scripts|bin|sbin|libexec|node_modules)\/[\w./-]+|[\w.-]+(?:\/[\w.-]+)+\.(?:sh|bash|zsh|ksh|fish|bat|cmd|ps1|exe|bin|run)(?=$|[\s),;:`"'\]]))/iu;

/** A claim naming a writing formatter (--write/--fix), which is no check. */
function isWriteModeClaim(name: string): boolean {
	return checkWritesTree(
		name
			.trim()
			.replace(/^[`'"]+|[`'"]+$/gu, "")
			.split(/\s+/u),
	);
}

/**
 * A passing claim that is inspection prose, not a validation: it names no command the grounding vocabulary detects (in
 * the whole claim or one of its parenthesised or listed parts) and no `verify`, and it reads as an inspection ("Inspect
 * supplied Scout findings", "read src/math.ts", a reviewer's "clamp implementation and scope", "test coverage",
 * "no caller relies on limit/tail 0" or "the test is a real regression test") or names neither a script path nor a
 * check run ("fixture"). The reviewer recipe's judgement check, `necessity: <path> <hunk or symbol>`, cites a hunk or
 * source file, so its path is no script (321, 344); only that shape is one, and the words beside its cited path or hunk
 * header still read as any name. It neither grounds nor lowers assurance (DESIGN 4.8): a builder's rests on its
 * change, a reviewer's on the reads the cited-evidence obligation counts. "tests pass", "npm test: 12 passing",
 * "./gradlew", "scripts/check.sh", "./bin/test", "necessity: npm test", "necessity: ./gradlew" and
 * "unit tests pass (necessity)" stay claims, so a check claimed and never run is still ungrounded.
 */
function isInspectionProse(name: string): boolean {
	const trimmed = name.trim();
	if (/^(?:tool:)?verify$/iu.test(trimmed) || namedVerifyChecks(trimmed).length > 0) return false;
	const parts = [trimmed, ...trimmed.split(/[(),;:`"']/u)];
	if (parts.some((part) => detectValidationCommand(part, "grounding").kind === "validation")) return false;
	if (isWriteModeClaim(trimmed)) return false;
	const necessity = NECESSITY_CHECK.exec(trimmed);
	if (necessity !== null) {
		const target = (necessity[1] ?? "").replace(/^`|`$|[:,]+$/gu, "");
		const detail = necessity[2] ?? "";
		const uncited = detail.replace(HUNK_HEADER, " ");
		const hasHunk = uncited !== detail;
		if ((hasHunk && !/^(?:\.\.?\/|\/)/u.test(target)) || (CITED_FILE_PATH.test(target) && !SCRIPT_PATH.test(target))) {
			return !SCRIPT_PATH.test(uncited) && !claimsCheckRun(uncited);
		}
	}
	if (
		/^(?:read|inspect(?:ed)?|review(?:ed)?|source|file)\b|^checked\s+\S+\.(?:[cm]?[jt]sx?|md|txt|json|yaml|yml)\b/iu.test(
			trimmed,
		)
	)
		return true;
	if (SCRIPT_PATH.test(trimmed)) return false;
	return !claimsCheckRun(trimmed);
}

/**
 * Contract kinds whose inspection prose is not a validation claim. A verifier's checks are claims of runs, except in a
 * read-only run, where a check that names no command ("README.md line count", "claim coverage") is what it read.
 */
const INSPECTION_CONTRACT_KINDS: ReadonlySet<ResultContract["kind"]> = new Set(["mutation-report", "review-verdict"]);

function readsInspectionProse(input: ValidationGroundingInput): boolean {
	if (input.contractKind === null) return false;
	return (
		INSPECTION_CONTRACT_KINDS.has(input.contractKind) ||
		(input.contractKind === "verifier-report" && input.readOnly === true)
	);
}

/**
 * Fold a terminal result's passing validation claims against the run's executed
 * commands. Returns null when there is nothing to ground, which is every
 * contract kind that carries no correctness claim and every result that named
 * no passing check.
 */
export function groundClaimedValidations(input: ValidationGroundingInput): ValidationGrounding | null {
	if (input.contractKind === null || !GROUNDED_CONTRACT_KINDS.has(input.contractKind)) return null;
	// Hoare machine claims use exact native proof records, while argued obligations claim no command execution.
	if (input.contractKind === "verifier-report" && parseVerifierResult(input.output)?.assurance !== undefined)
		return null;
	const match = currentMatcher(input);
	// A claim an execution matches named that execution, whatever its wording.
	const readsInspection = readsInspectionProse(input);
	const claims = claimedValidations(input.output)
		.map((claim) => ({ ...claim, ...match(claim) }))
		.filter((claim) => !readsInspection || claim.passed || claim.command || !isInspectionProse(claim.name));
	if (claims.length === 0) return null;
	const ungrounded: string[] = [];
	const refuted: Array<{ name: string; check: string }> = [];
	const staleEdited: string[] = [];
	const recordEdited = (paths: ReadonlyArray<string>): void => {
		for (const editedPath of paths) if (!staleEdited.includes(editedPath)) staleEdited.push(editedPath);
	};
	let grounded = 0;
	let allStale = true;
	let unattributable = false;
	for (const claim of claims) {
		if (claim.passed) {
			grounded += 1;
			continue;
		}
		if (!ungrounded.includes(claim.name)) {
			ungrounded.push(claim.name);
			if (claim.refuted && ungrounded.length <= UNGROUNDED_NAME_LIMIT)
				refuted.push({ name: claim.name, check: claim.refuted });
		}
		let claimStale = false;
		for (const run of input.staleVerifyRuns ?? []) {
			if (!groundedByVerifyRun(claim, [run])) continue;
			claimStale = true;
			recordEdited(run.editedAfter);
		}
		for (const entry of input.staleCommands ?? []) {
			const names = input.taskGates?.length
				? withTypedCheckNames(new Set([entry.command]), input.taskGates)
				: new Set([entry.command]);
			if (!isExecuted(claim.name, names)) continue;
			claimStale = true;
			recordEdited(entry.editedAfter);
		}
		if (!claimStale) allStale = false;
		if (input.unattributableCommands !== undefined && isExecuted(claim.name, input.unattributableCommands))
			unattributable = true;
	}
	const basis: ValidationGroundingBasis =
		ungrounded.length === 0
			? "grounded"
			: input.toolLaneObserved === false
				? "unobserved-lane"
				: input.executedCheckingCalls === 0
					? "no-command-executed"
					: allStale
						? "stale-after-edit"
						: unattributable
							? "unattributable-status"
							: "unmatched-command";
	return {
		claimed: claims.length,
		grounded,
		ungrounded: ungrounded.slice(0, UNGROUNDED_NAME_LIMIT),
		...(refuted.length ? { refuted } : {}),
		basis,
		...(basis === "stale-after-edit" && staleEdited.length > 0
			? { staleEditedPaths: staleEdited.slice(0, UNGROUNDED_NAME_LIMIT) }
			: {}),
	};
}

/**
 * One gate verdict check (M10): whether its claim names a validation command, and whether a run this gate observed
 * grounds it, under the same matching as the claims above. Unattributable runs ground nothing.
 */
export function groundGateCheck(
	input: ValidationGroundingInput,
	claim: ClaimedValidation,
): { command: boolean; ran: boolean } {
	const match = currentMatcher(input)(claim);
	const command = match.command || namedVerifyChecks(claim.name).length > 0;
	return { command, ran: command && match.passed };
}

/**
 * The note a read-only verifier report seals when no checking call passed and none of its passing claims names a
 * run: the report did its read-only job, so the run succeeds, but its pass rests on what it read and not on a check,
 * so its quality seals unmeasured instead of reading as checks passed. Null for any other run or report.
 */
export function readOnlyObservationNote(
	input: ValidationGroundingInput,
	grounding: ValidationGrounding | null,
): string | null {
	if (input.contractKind !== "verifier-report" || input.readOnly !== true) return null;
	if (grounding !== null || input.executedCheckingCalls > 0 || input.toolLaneObserved === false) return null;
	if (parseVerifierResult(input.output)?.assurance !== undefined) return null;
	if (input.currentChecks?.some((check) => !check.passed))
		return "a check ran and failed: the read-only verdict reports what was inspected, not a passing validation";
	const observed = claimedValidations(input.output).length;
	return observed === 0
		? "no command ran: a read-only check reports what it read"
		: `no command ran: a read-only check reports what it read (${observed} ${observed === 1 ? "observation" : "observations"})`;
}

export function cloneValidationGrounding(grounding: ValidationGrounding): {
	claimed: number;
	grounded: number;
	ungrounded: string[];
	basis: ValidationGroundingBasis;
	staleEditedPaths?: string[];
} {
	return {
		claimed: grounding.claimed,
		grounded: grounding.grounded,
		ungrounded: [...grounding.ungrounded],
		basis: grounding.basis,
		...(grounding.staleEditedPaths !== undefined ? { staleEditedPaths: [...grounding.staleEditedPaths] } : {}),
	};
}

/** True when the sealed quality label may not rest on these claims. */
export function invalidatesQuality(grounding: ValidationGrounding): boolean {
	return grounding.ungrounded.length > 0 && grounding.basis === "no-command-executed";
}

/** One line naming claims with no passing execution on the final tree. */
export function describeUngroundedValidations(grounding: ValidationGrounding): string {
	const named = grounding.ungrounded.map((name) => JSON.stringify(name)).join(", ");
	const msg = (kind: string, detail: string): string =>
		`${kind}: this run claimed ${named} passed${detail} (${grounding.grounded}/${grounding.claimed} claims grounded)`;
	if (grounding.basis === "unobserved-lane")
		return msg("unobserved validation", " in a tool lane PanCode does not observe, so no execution backs or refutes it");
	if (grounding.refuted?.length) {
		const failed = grounding.refuted.map(({ check }) => JSON.stringify(check)).join(", ");
		return msg("refuted validation", `; ${failed} ran and failed on the final tree`);
	}
	if (grounding.basis === "stale-after-edit") {
		const edited = grounding.staleEditedPaths?.length ? ` to ${grounding.staleEditedPaths.join(", ")}` : "";
		return msg("stale validation", `, but it passed before an edit${edited}; rerun it`);
	}
	if (grounding.basis === "unattributable-status")
		return msg("unattributable validation", "; it ran the check, but the command's exit status was not the check's");
	if (grounding.basis === "no-command-executed")
		return msg("unverifiable validation", " and executed no command at all");
	const writeMode = grounding.ungrounded.length > 0 && grounding.ungrounded.every(isWriteModeClaim);
	return msg(
		"unmatched validation",
		writeMode
			? "; it ran a writing formatter (--write/--fix), which does not count as a check; run the project's lint or check command"
			: "; it did run commands, but none PanCode recognizes as that check",
	);
}
