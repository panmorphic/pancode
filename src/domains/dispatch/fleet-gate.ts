// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { jsToolchainUnavailable } from "../../core/js-toolchain.js";
import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import { collectedNoTests } from "../safety/index.js";
import { CODE_STEP_CLEANUP_FAILURES, CODE_STEP_EXCERPT_MAX_BYTES, type runCodeStep } from "./code-step.js";
import type { ReviewGateDecision } from "./gate-decisions.js";

/** Only the test's own failing exit proves it can discriminate; a failed runner proves nothing. */
export function gateBaselineFailure({ launched, record, report, rawOutput }: Awaited<ReturnType<typeof runCodeStep>>) {
	if (record.canceled) return "gate_baseline_canceled";
	if (record.timedOut) return "gate_baseline_timed_out";
	if (!launched || record.signal !== null) return "gate_baseline_unavailable";
	if (report.passed) return "gate_not_discriminating";
	// A shell or sandbox may have started even though the requested executable did not.
	if (
		record.exitCode <= 0 ||
		record.exitCode === 126 ||
		record.exitCode === 127 ||
		(record.confinement === "sandboxed" && /^(?:bwrap|sandbox-exec):/mu.test(rawOutput)) ||
		CODE_STEP_CLEANUP_FAILURES.some((failure) => rawOutput.includes(failure)) ||
		jsToolchainUnavailable(record.argv, rawOutput, launched) !== null ||
		collectedNoTests(record.argv, record.exitCode, rawOutput)
	)
		return "gate_baseline_unavailable";
	return null;
}

/**
 * The red half of a test-first step (`expect: red`): its grade passed only a check the host observed failing, so a
 * run that is not compromised proved no red, and handing on a test that already passes states nothing.
 */
export function expectRedFailure(assurance: string | undefined): "expected_red_not_observed" | null {
	return assurance === "compromised" ? null : "expected_red_not_observed";
}

export function gateFailureLines(output: string): string {
	const lines = output
		.split("\n")
		.filter((line) => line.startsWith("FAIL"))
		.join("\n");
	if (Buffer.byteLength(lines, "utf8") <= CODE_STEP_EXCERPT_MAX_BYTES) return lines;
	return Buffer.from(lines, "utf8").subarray(0, CODE_STEP_EXCERPT_MAX_BYTES).toString("utf8");
}

/**
 * A loop cycle's gate line, then each check the reviewer failed in its own words, so a `revise` or `fail` says why
 * where it is announced instead of only in `fleet view` (R2-F17). The reviewer's text is model output, so it is
 * neutralized to one line.
 */
export function loopGateNotice(
	loopId: string,
	cycle: number,
	decided: Pick<ReviewGateDecision, "draft" | "failedChecks">,
	decisionPath: string,
): string {
	const detail = decided.draft.detail === undefined ? "" : ` (${decided.draft.detail})`;
	return [
		`loop ${loopId} cycle ${cycle}: ${decided.draft.outcome}${detail} decision=${decisionPath}`,
		...decided.failedChecks.map(
			(check) => `  failed check ${sanitizeCallTargetText(check.name)}: ${sanitizeCallTargetText(check.evidence)}`,
		),
	].join("\n");
}
