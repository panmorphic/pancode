// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * A run's result quality and verification facts, derived from its in-memory draft at settlement. The run's findings
 * are its assessment's, journaled as evidence.assessed (src/domains/evidence/assessment.ts, #434).
 */

import type { CallFact, TurnAuthoredCheckSummary } from "../../core/call-fact.js";
import { canonicalJsonStrict } from "../../core/canonical-json.js";
import { sha256Hex } from "../../core/hash.js";
import { OBSERVED_COMMAND_PREFIX } from "../../core/telemetry/trust-vocabulary.js";
import { ToolNames } from "../../core/tool-names.js";
import { isRecord } from "../../core/type-guards.js";
import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import { createRedactionTally, redactSecretsText } from "../../lib/secrets/redact.js";
import { isVerifyListing } from "../../tools/verify/surface.js";
import type { CheckFreshness, RunEffects } from "../safety/run-effects.js";
import type {
	RunHostVerification,
	RunResultContractFact,
	RunResultDraft,
	RunResultQuality,
	RunResultTypedValidationFact,
	RunResultUnclassifiedCommands,
	RunResultVerification,
} from "./types.js";

function canonicalResponseSchemaDigest(schema: Record<string, unknown>): string {
	return sha256Hex(canonicalJsonStrict(schema));
}

interface CreateRunResultQualityInput {
	responseSchema?: Record<string, unknown>;
	runtimeEnforceable: boolean;
	enforcementPassed: boolean | null;
	typedValidations?: ReadonlyArray<RunResultTypedValidationFact>;
	resultContract?: RunResultContractFact | null;
}

/** One parent-verified CallFact settled during a worker run. */
export interface VerifiedCallFact {
	readonly tool: string;
	readonly fact: CallFact;
	/** Keep narrow retries (script args, browser, path) distinct even when verify resolves no argv. */
	readonly checkIdentity?: string | null;
}

/** Whether the tool's latest executed call ran on the run's final tree, so its aggregate can speak for that tree. */
function toolRanOnFinalTree(freshness: CheckFreshness, tool: string): boolean {
	return !freshness.mutationObserved || freshness.tools.has(tool);
}

function typedValidationFactsFromToolStats(
	toolStats: ReadonlyArray<Pick<RunResultDraft["toolStats"][number], "tool" | "count" | "ok" | "errors" | "blocked">>,
	freshness: CheckFreshness,
): RunResultTypedValidationFact[] {
	return toolStats
		.filter((stat) => stat.tool === "verify" && stat.count > stat.blocked && toolRanOnFinalTree(freshness, stat.tool))
		.map((stat) => ({
			sourceId: "tool:verify",
			validatorDigest: sha256Hex(canonicalJsonStrict(stat)),
			passed: stat.ok === stat.count - stat.blocked && stat.errors === 0,
		}));
}

/** One finished `verify` call (still consumed by headless run records until that lane folds onto CallFact). */
export interface VerifyCallOutcome {
	toolCallId?: string;
	check: string | null;
	outcome: "ok" | "error" | "blocked" | "unresolved" | null;
	listing?: true;
}

/** What a started `verify` call's own arguments name, kept until its finish arrives. */
export interface VerifyCallStart {
	check: string | null;
	/** The call names no check, so the tool only lists the declared checks ({@link isVerifyListing}). */
	listing: boolean;
}

export function verifyCallStart(args: unknown): VerifyCallStart {
	return { check: verifyCheckIdentity(args), listing: isVerifyListing(args) };
}

/** One finished `verify` call, tied to what its start named (still used by headless run records). */
export function settledVerifyCall(
	start: VerifyCallStart | undefined,
	outcome: VerifyCallOutcome["outcome"],
	toolCallId: string | null,
): VerifyCallOutcome {
	return {
		...(toolCallId === null ? {} : { toolCallId }),
		check: start?.check ?? null,
		outcome,
		...(start?.listing === true ? { listing: true as const } : {}),
	};
}

/**
 * Argument fields that change what a `verify` call checks. `timeout_ms` and
 * `max_output_bytes` only bound the same check, so a retry with more time is
 * still that check. `args` narrows a script (`test` against one file) and
 * `browser` weakens a frontend check, so either one makes a different check:
 * a narrower pass must never clear a wider failure.
 */
const VERIFY_IDENTITY_FIELDS = ["check", "path", "cwd", "browser"] as const;

function verifyScriptArgs(value: unknown): unknown {
	// The tool accepts `args` as a JSON-encoded array from weak models
	// (`prepareVerifyArguments`), so both spellings must name one check.
	if (typeof value !== "string") return value;
	try {
		const parsed = JSON.parse(value) as unknown;
		return Array.isArray(parsed) ? parsed : value;
	} catch {
		// A malformed string is still a distinct argument; keying on it as given
		// keeps it apart from every other spelling.
		return value;
	}
}

/**
 * The canonical identity of the check one `verify` call ran, read from the
 * call's own arguments. Two calls with the same identity ran the same check,
 * so the later one's outcome supersedes the earlier one's. Null when the
 * arguments are not an object or cannot be represented.
 */
export function verifyCheckIdentity(args: unknown): string | null {
	if (args === null || typeof args !== "object" || Array.isArray(args)) return null;
	const record = args as Record<string, unknown>;
	const identity: Record<string, unknown> = {};
	for (const field of VERIFY_IDENTITY_FIELDS) {
		const value = record[field];
		if (typeof value === "string" && value.trim().length > 0) identity[field] = value.trim();
	}
	const scriptArgs = verifyScriptArgs(record.args);
	if (scriptArgs !== undefined && !(Array.isArray(scriptArgs) && scriptArgs.length === 0)) identity.args = scriptArgs;
	try {
		return canonicalJsonStrict(identity);
	} catch {
		// A value canonical JSON refuses cannot name a check; the call falls back
		// to the conservative per-tool aggregate instead.
		return null;
	}
}

function typedVerifyFact(
	check: string | null,
	outcomes: ReadonlyArray<string | null>,
	passed: boolean,
): RunResultTypedValidationFact {
	const evidence = { tool: "verify", check, outcomes };
	return {
		sourceId: "tool:verify",
		validatorDigest: sha256Hex(canonicalJsonStrict(evidence)),
		passed,
	};
}

/** Headless run records' verify-call projection (kept until the headless lane folds onto CallFact). */
export function typedValidationFactsFromVerifyCalls(
	toolStats: ReadonlyArray<Pick<RunResultDraft["toolStats"][number], "tool" | "count" | "ok" | "errors" | "blocked">>,
	calls: ReadonlyArray<VerifyCallOutcome>,
	freshness: CheckFreshness,
): RunResultTypedValidationFact[] {
	if (!calls.some((call) => call.check !== null && call.outcome !== null))
		return typedValidationFactsFromToolStats(toolStats, freshness);
	const byCheck = new Map<string, Array<"ok" | "error">>();
	const unattributed: Array<string | null> = [];
	for (const call of calls) {
		if (call.listing === true || call.outcome === "blocked" || call.outcome === "unresolved") continue;
		if (freshness.mutationObserved && (call.toolCallId === undefined || !freshness.verifyCalls.has(call.toolCallId)))
			continue;
		if (call.check === null || call.outcome === null) {
			unattributed.push(call.outcome);
			continue;
		}
		const outcomes = byCheck.get(call.check) ?? [];
		outcomes.push(call.outcome);
		byCheck.set(call.check, outcomes);
	}
	const facts = [...byCheck].map(([check, outcomes]) => typedVerifyFact(check, outcomes, outcomes.at(-1) === "ok"));
	if (unattributed.length > 0)
		facts.push(
			typedVerifyFact(
				null,
				unattributed,
				unattributed.every((outcome) => outcome === "ok"),
			),
		);
	return facts;
}

function checkRevision(fact: CallFact): number {
	return fact.changes.kind === "none" ? fact.revision : (fact.revisionAfter ?? fact.revision);
}

/** Typed validation facts (`tool:verify` and `command:*`) from parent-verified CallFacts on `finalRevision`. */
export function typedValidationFactsFromCallFacts(
	calls: ReadonlyArray<VerifiedCallFact>,
	finalRevision: number,
	baselineFailures?: ReadonlyMap<string, string>,
): RunResultTypedValidationFact[] {
	const verify = new Map<string, string[]>();
	const commands = new Map<string, { name: string; passed: boolean }>();
	for (const { tool, fact, checkIdentity } of calls) {
		if (fact.delivery !== "ran" || !fact.check?.settled || checkRevision(fact) !== finalRevision) continue;
		if (fact.outcome !== "passed" && fact.outcome !== "failed") continue;
		const passed = fact.outcome === "passed";
		if (tool === ToolNames.Verify) {
			const key = checkIdentity ?? fact.check.identity;
			const outcomes = verify.get(key) ?? [];
			outcomes.push(passed ? "ok" : "error");
			verify.set(key, outcomes);
		}
		commands.set(fact.check.identity, { name: fact.check.name, passed });
	}
	const facts = [...verify].map(([key, outcomes]) => typedVerifyFact(key, outcomes, outcomes.at(-1) === "ok"));
	for (const { name, passed } of commands.values())
		if (passed || !baselineFailures?.has(name)) facts.push(typedCommandFact(name, passed));
	return facts;
}

/** True when a passing settled check ran on an earlier tree revision before a later workspace mutation. */
export function callFactsPassRetired(calls: ReadonlyArray<VerifiedCallFact>, finalRevision: number): boolean {
	return calls.some(
		({ fact }) =>
			fact.delivery === "ran" &&
			fact.outcome === "passed" &&
			fact.check?.settled === true &&
			checkRevision(fact) < finalRevision,
	);
}

/** Create the required, JSON-clean quality block for one receipt finalization. */
export function createRunResultQuality(input: CreateRunResultQualityInput): RunResultQuality {
	const schemaDigest = input.responseSchema === undefined ? null : canonicalResponseSchemaDigest(input.responseSchema);
	return {
		version: 1,
		typedValidations: [...(input.typedValidations ?? [])]
			.map((fact) => ({ ...fact }))
			.sort(
				(left, right) =>
					left.sourceId.localeCompare(right.sourceId) || left.validatorDigest.localeCompare(right.validatorDigest),
			),
		responseSchema: {
			sourceId: schemaDigest === null ? null : `dispatch.response-schema:${schemaDigest}`,
			schemaDigest,
			runtimeEnforceable: input.responseSchema === undefined ? false : input.runtimeEnforceable,
			enforcementPassed: input.responseSchema === undefined ? null : input.enforcementPassed,
		},
		resultContract: input.resultContract ?? null,
	};
}

/**
 * Observed checks as typed facts, judged against the final tree: only clean checks and failures observed since the
 * run's last workspace mutation count, so a pass or a red from before a later edit seals no fact (bt-27b). The run
 * effects still keep earlier checks as execution evidence in `verificationCommands`, which no verdict reads as a pass.
 */
export function typedValidationFactsFromObservedEffects(
	effects: Pick<RunEffects, "validationCommands" | "validationOutcomes" | "baselineFailures">,
): RunResultTypedValidationFact[] {
	const observations: Array<[string, boolean]> = [
		...[...effects.validationCommands].map((command): [string, boolean] => [command, true]),
		...[...effects.validationOutcomes].filter(([name, passed]) => !passed && !effects.baselineFailures?.has(name)),
	];
	return observations.map(([command, passed]) => typedCommandFact(command, passed));
}

function typedCommandFact(command: string, passed: boolean): RunResultTypedValidationFact {
	return {
		// Trust references are bounded identifiers; the digest still commits to the entire command and outcome.
		sourceId: `${OBSERVED_COMMAND_PREFIX}${JSON.stringify(command).slice(1, -1)}`.slice(0, 512),
		validatorDigest: sha256Hex(canonicalJsonStrict({ command, passed })),
		passed,
	};
}

const UNCLASSIFIED_SHOWN = 5;
const UNCLASSIFIED_CHARS = 160;

/**
 * The calls the check classifier could not read that ran after the run's oldest standing check outcome, and any that
 * ran and failed (x8-2), as the receipt discloses them: the count, and the first few commands redacted and cut to one
 * bounded line. They neither settled nor cleared that outcome, so the disclosure sits beside the verdict and never
 * changes it. Null when none ran.
 */
export function unclassifiedAfterLastCheck(
	effects: Pick<RunEffects, "unclassifiedAfterLastCheck">,
): RunResultUnclassifiedCommands | null {
	const commands = effects.unclassifiedAfterLastCheck ?? [];
	if (commands.length === 0) return null;
	const tally = createRedactionTally();
	return {
		count: commands.length,
		commands: commands.slice(0, UNCLASSIFIED_SHOWN).map((command) => {
			const clean = sanitizeCallTargetText(redactSecretsText(command, tally));
			return clean.length > UNCLASSIFIED_CHARS ? `${clean.slice(0, UNCLASSIFIED_CHARS - 1)}…` : clean;
		}),
	};
}

export function taskLimitOps(args: Record<string, unknown> | undefined): Record<string, unknown>[] {
	return Array.isArray(args?.ops) ? args.ops.filter((op) => isRecord(op) && op.op === "limit") : [];
}

/** A withheld call records nothing. When available, use the host-normalized reasons and paths. */
export function settledTaskLimits(
	ops: ReadonlyArray<Record<string, unknown>>,
	result: unknown,
): ReadonlyArray<Record<string, unknown>> {
	const details = isRecord(result) && isRecord(result.details) ? result.details : undefined;
	const admission = isRecord(details?.chainAdmission) ? details.chainAdmission : undefined;
	if (
		(isRecord(result) && result.kind === "error") ||
		details?.kind === "error" ||
		details?.notExecuted !== undefined ||
		details?.unresolved === true ||
		(admission && (admission.outcome !== "ok" || admission.decision !== "allowed" || admission.unresolved === true))
	)
		return [];
	return Array.isArray(details?.limitations) ? details.limitations.filter(isRecord) : ops;
}

/** Facts only shell checks the host observed answer as those commands, never as the `verify` tool (bt-45 F). */
function typedFactsBasis(facts: ReadonlyArray<RunResultTypedValidationFact>): RunResultVerification["basis"] {
	return facts.every((fact) => fact.sourceId.startsWith(OBSERVED_COMMAND_PREFIX))
		? "host-observed-command"
		: "validation-tool";
}

/**
 * Derive the receipt's descriptive evidence-confidence marker without
 * changing execution semantics. ACP agents may validate externally, so lack
 * of PanCode-observed validation is unknown rather than a negative assertion.
 * Every validation verdict comes solely from `typedValidations` (built from
 * verified CallFacts); calls without a Fact never verify or fail a run.
 */
export function deriveRunVerification(
	draft: Pick<RunResultDraft, "toolStats"> & { typedValidations?: ReadonlyArray<RunResultTypedValidationFact> },
	context: {
		capabilityClass?: string | null;
		acpDelegation?: boolean;
		checkFreshness?: Pick<CheckFreshness, "passRetired">;
		checks?: TurnAuthoredCheckSummary | undefined;
	} = {},
): RunResultVerification {
	if (context.capabilityClass === "read-only") {
		return { state: "not_applicable", basis: "read-only-agent" };
	}
	const failed = draft.typedValidations?.filter((fact) => !fact.passed) ?? [];
	if (failed.length > 0) return { state: "unverified", basis: typedFactsBasis(failed) };
	const checks = context.checks;
	if (checks?.passingChecks && !checks.independent)
		return { state: "unknown", basis: "host-observed-command", ...(checks.doubt ? { detail: checks.doubt } : {}) };
	const passed = draft.typedValidations?.filter((fact) => fact.passed) ?? [];
	if (passed.length > 0) return { state: "verified", basis: typedFactsBasis(passed) };
	if (context.acpDelegation === true) {
		return { state: "unknown", basis: "acp-external-unobserved" };
	}
	// A pass the run recorded and then changed the tree under did run; saying no check ran would misreport it (bt-c17a c).
	if (context.checkFreshness?.passRetired === true) return { state: "unverified", basis: "retired-by-change" };
	return { state: "unverified", basis: "no-validation-tool" };
}

const DISPATCH_CREDIT_DETAIL_CHARS = 1024;

/**
 * A main run that settled no check of its own credits the dispatched workers whose sealed run records passed and still
 * stand (bt-c17a b): `runs` are the task board's standing passing dispatch runs, named `run <id> agent <agent>` as the
 * headless observed line names them (bt-verify7a), so a later change by this run has already retired any it lists. A
 * run that has its own verdict, or a failing check of its own, keeps it.
 */
export function creditStandingDispatchRuns(
	verification: RunResultVerification,
	runs: ReadonlyArray<string>,
): RunResultVerification {
	if (runs.length === 0 || verification.state !== "unverified") return verification;
	if (verification.basis !== "no-validation-tool" && verification.basis !== "retired-by-change") return verification;
	const detail = runs.join("; ");
	return {
		state: "verified",
		basis: "dispatch-run-record",
		detail:
			detail.length > DISPATCH_CREDIT_DETAIL_CHARS ? `${detail.slice(0, DISPATCH_CREDIT_DETAIL_CHARS - 1)}…` : detail,
	};
}

/**
 * The run's verification once the host has judged it. The host ran the declared
 * checks on the finished tree, so its verdict outranks the worker's own evidence,
 * in the order the trust status reads them (src/domains/evidence/trust-status.ts):
 * a pass counts only when a check executed for this run and none was reused from
 * another run, and a failure only when some failing check did not also fail on the
 * task base. Any other host verdict leaves the worker's evidence standing (bt-17).
 */
export function verificationWithHostVerdict(
	verification: RunResultVerification,
	host: RunHostVerification,
): RunResultVerification {
	if (verification.state === "not_applicable") return verification;
	// A declared check no toolchain could run is unanswered, so the worker's own pass does not stand in for it (#102).
	if (host.checks.some((check) => check.notRun === "unavailable"))
		return { state: "unverified", basis: "host-verification" };
	const executed = host.checks.some((check) => !check.memo && check.notRun === undefined);
	const reused = host.checks.some((check) => check.memo);
	if (host.status === "verified" && executed && !reused) return { state: "verified", basis: "host-verification" };
	const changeFailed = host.checks.some((check) => check.exitCode !== 0 && check.baseComparison?.status !== "failed");
	if (host.status === "rejected" && changeFailed) return { state: "unverified", basis: "host-verification" };
	return verification;
}

/**
 * Evidence confidence when no sealed receipt can be read: the run has none, or
 * its integrity check failed, so nothing it claims may be reported as verified.
 */
export const UNVERIFIABLE_RUN_VERIFICATION: RunResultVerification = {
	state: "unknown",
	basis: "result-unavailable",
};
