// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { relative, resolve, sep } from "node:path";
import { expandHome } from "../../core/expand-home.js";
import { pancodeProjectRoot } from "../../core/project-root.js";
import { isNonSourcePath, isProsePath } from "../../core/test-paths.js";
import { ToolNames } from "../../core/tool-names.js";
import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import { redactSecretString } from "../../lib/secrets/redaction.js";
import type { DeclaredCheckSourceRef } from "../../tools/verify/catalog.js";
import { assessQualityPolicy, loadQualityPolicy, type QualityFinding } from "../../tools/verify/quality-policy.js";
import { noCheckFor } from "../../tools/verify/resolve.js";
import type { UserTaskAcceptance } from "../user-tasks/acceptance.js";
import { callVerdict } from "./check-classifier.js";
import {
	acceptanceCheckPassed,
	type DeclaredVerifierCommand,
	declaredVerifierCommands,
	isPancodeConfigurationPath,
	isWithinWorkspace,
} from "./declared-checks.js";
import {
	capabilityEntries,
	DEFAULT_RECENT_ENTRY_LIMIT,
	latestUserText,
	operatorRequestedDeletion,
	recentEntries,
} from "./finish-entries.js";
import { changedFilesRunAfterEdit } from "./finish-executed-files.js";
import { mutatingReceipts } from "./finish-mutations.js";
import { collectValidationEvidence } from "./finish-validation-evidence.js";
import { type RunCheckFacts, runCheckFacts } from "./observed-checks.js";
import { observedValidationCommand } from "./protected-artifacts.js";
import type { Rigor } from "./rigor.js";

export const FINISH_CONTRACT_ADVISORY_MESSAGE =
	"[PanCode] finish-contract advisory: you changed files this turn without recording validation evidence or a limitation receipt. Report the change as unverified. Run checks only within the operator's authorized scope; this advisory does not authorize tests, scripts, or additional tools.";
export const FINISH_CONTRACT_DECLARED_CHECKS_PREFIX = " Declared checks: ";
export const FINISH_CONTRACT_RUN_CHECKS_PREFIX = " Run checks: ";
export const FINISH_CONTRACT_RAN_CHANGED_PREFIX = " Ran after the edit: ";
export const FINISH_CONTRACT_RETIRED_SUFFIX =
	" Checks passed earlier in this turn, but a later call that may change the tree came after them; run a check after the last change.";
export const FINISH_CONTRACT_COVERAGE_ADVISORY_MESSAGE =
	"[PanCode] finish-contract advisory: checks passed; behavior coverage unverified. Passing receipts establish the recorded checks, not every changed behavior. This is a reporting advisory; finish without automatically running additional checks. It grants no additional authority.";
export const FINISH_CONTRACT_NO_CHECKS_ADVISORY_MESSAGE =
	"[PanCode] finish-contract advisory: no test, lint or build is declared for this change, and PanCode did not judge the commands the turn ran. It grants no additional authority.";
export const FINISH_CONTRACT_FAILED_CHECK_ADVISORY_MESSAGE =
	"[PanCode] finish-contract advisory: a check failed after the last change; behavior coverage unverified. Its red outcome stands in the receipt beside any passing check. This is a reporting advisory; finish without automatically running additional checks. It grants no additional authority.";
export const FINISH_CONTRACT_EVIDENCE_SCOPE_ADVISORY_MESSAGE =
	"[PanCode] finish-contract advisory: validation evidence recorded; behavior coverage unverified. This is a reporting advisory; finish without automatically running additional checks. It grants no additional authority.";

const FAILED_CHECK_LABEL_MAX = 120;

export function retiredChecksNote(retired: { checks: ReadonlyArray<string>; change: string }): string {
	const [first = "a check"] = retired.checks;
	const more = retired.checks.length > 1 ? ` and ${retired.checks.length - 1} more` : "";
	return `${first}${more} passed before ${retired.change}, and no check ran after it`;
}

export type FinishContractEvidenceKind =
	| "validation_command"
	| "protected_artifact"
	| "dispatch_run_record"
	| "limitation";

export interface ValidationExecutionEvidence {
	source?: DeclaredCheckSourceRef;
	cwd?: string;
	argv?: ReadonlyArray<string>;
	durationMs?: number;
}

export interface FinishContractEvidence extends ValidationExecutionEvidence {
	kind: FinishContractEvidenceKind;
	summary: string;
	check?: string;
	paths?: ReadonlyArray<string>;
	turnId?: string;
}

export interface FinishContractVerificationScope {
	behaviorCoverage: "unknown";
	passedChecks: ReadonlyArray<string>;
	acceptance: ReadonlyArray<{ check: string; state: "passed" | "limited" | "unverified" }>;
	limitations: ReadonlyArray<FinishContractEvidence>;
}

export type FinishContractReason =
	| "no_mutation"
	| "no_net_mutation"
	| "deletion_only"
	| "prose_only"
	| "validation_evidence"
	| "explicit_limitation"
	| "no_checks_declared"
	| "unvalidated_mutation";

export type FinishContractAssessment =
	| {
			kind: "ok";
			reason: Exclude<FinishContractReason, "unvalidated_mutation">;
			evidence: ReadonlyArray<FinishContractEvidence>;
			mutatedPaths: ReadonlyArray<string>;
			quality?: ReadonlyArray<QualityFinding>;
			verificationScope?: FinishContractVerificationScope;
			advisory?: string;
	  }
	| {
			kind: "engage";
			reason: "unvalidated_mutation";
			message: string;
			evidence: ReadonlyArray<FinishContractEvidence>;
			mutatedPaths: ReadonlyArray<string>;
			quality?: ReadonlyArray<QualityFinding>;
			verificationScope?: FinishContractVerificationScope;
			failedAfterEdit?: ReadonlyArray<string>;
			retiredBy?: { checks: ReadonlyArray<string>; change: string };
			policyUnassessable?: true;
	  };

export interface SessionVerifier {
	id: string;
	command: string;
}

export interface FinishContractInput {
	sessionEntries?: ReadonlyArray<unknown>;
	sessionVerifiers?: ReadonlyArray<SessionVerifier>;
	assistantTurnId?: string | null;
	recentEntryLimit?: number;
	windowStartTurnId?: string;
	rigor?: Rigor;
	activeAcceptance?: UserTaskAcceptance;
	workspaceRoot?: string;
	unchangedPaths?: ReadonlySet<string>;
	readGitHelpers?: () => boolean;
}

export interface MutationCandidate {
	toolCallId: string;
	paths: string[];
	writes: string[];
	settledWrites: string[];
	shell: boolean;
}

const windowOf = (input: FinishContractInput) =>
	recentEntries(
		input.sessionEntries ?? [],
		input.assistantTurnId ?? null,
		input.recentEntryLimit ?? DEFAULT_RECENT_ENTRY_LIMIT,
		input.windowStartTurnId,
	);

const foldWindow = (
	input: FinishContractInput,
	window: ReadonlyArray<unknown>,
	declared: ReadonlyArray<DeclaredVerifierCommand>,
): RunCheckFacts => {
	const root = resolve(input.workspaceRoot ?? ".");
	const extra = (input.activeAcceptance?.verification ?? []).flatMap(({ check }) => {
		const words = ["npm", "run", check];
		return /^[a-z0-9][a-z0-9._:-]*$/u.test(check) && callVerdict(ToolNames.Bash, { command: words.join(" ") }) !== "check"
			? [{ id: check, segments: [words], cwd: root, session: true }]
			: [];
	});
	return runCheckFacts(window, root, [...declared, ...extra]);
};

function operatorLabel(text: string): string {
	const label = sanitizeCallTargetText(redactSecretString(text)).trim();
	return label.length > FAILED_CHECK_LABEL_MAX ? `${label.slice(0, FAILED_CHECK_LABEL_MAX - 1)}…` : label;
}

/** Whether a check's last outcome is red with no change since it ran. */
export function standingFailedCheck(input: FinishContractInput): boolean {
	if (input.workspaceRoot === undefined) return false;
	return (
		foldWindow(input, windowOf(input), declaredVerifierCommands(input.workspaceRoot, input.sessionVerifiers)).failing
			.length > 0
	);
}

/** Action-scoped completion contract over one Fact fold of the turn window. */
export function assessFinishContract(input: FinishContractInput): FinishContractAssessment {
	const window = windowOf(input);
	const declared = declaredVerifierCommands(input.workspaceRoot, input.sessionVerifiers);
	let cachedFacts: RunCheckFacts | undefined;
	const getFacts = () => {
		cachedFacts ??= foldWindow(input, window, declared);
		return cachedFacts;
	};
	const assessment = assessMutation(input, window, declared, getFacts);
	if (!assessment.mutatedPaths.length || assessment.reason === "deletion_only" || assessment.reason === "prose_only")
		return assessment;
	const limitations = assessment.evidence.filter((i) => i.kind === "limitation");
	const passedChecks = [
		...assessment.evidence.filter((i) => i.kind === "validation_command").map((i) => i.check ?? i.summary),
		...(assessment.quality?.filter((f) => f.state === "passed").map((f) => f.check) ?? []),
	];
	const limited = new Set(limitations.flatMap((i) => i.paths ?? []));
	const verificationScope: FinishContractVerificationScope = {
		behaviorCoverage: "unknown",
		passedChecks: [...new Set(passedChecks)],
		acceptance: (input.activeAcceptance?.verification ?? []).map((req) => ({
			check: req.check,
			state: assessment.evidence.some((i) => acceptanceCheckPassed(i, req, input.workspaceRoot))
				? "passed"
				: limited.has(req.check)
					? "limited"
					: "unverified",
		})),
		limitations,
	};
	const hasPassed = passedChecks.length > 0;
	const hasEvidence = hasPassed || assessment.evidence.some((i) => i.kind !== "limitation");
	const failedStanding = input.workspaceRoot !== undefined && getFacts().failing.length > 0;
	return {
		...assessment,
		verificationScope,
		...(assessment.kind === "ok" && hasEvidence
			? {
					advisory: !hasPassed
						? FINISH_CONTRACT_EVIDENCE_SCOPE_ADVISORY_MESSAGE
						: failedStanding
							? FINISH_CONTRACT_FAILED_CHECK_ADVISORY_MESSAGE
							: FINISH_CONTRACT_COVERAGE_ADVISORY_MESSAGE,
				}
			: {}),
	};
}

function assessMutation(
	input: FinishContractInput,
	window: ReadonlyArray<unknown>,
	declared: ReadonlyArray<DeclaredVerifierCommand>,
	getFacts: () => RunCheckFacts,
): FinishContractAssessment {
	const { paths: touchedPaths, written } = mutatingReceipts(
		window,
		input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : undefined,
	);
	if (!touchedPaths.length) return { kind: "ok", reason: "no_mutation", evidence: [], mutatedPaths: touchedPaths };
	const mutatedPaths = (
		input.workspaceRoot ? touchedPaths.filter((p) => isWithinWorkspace(p, input.workspaceRoot as string)) : touchedPaths
	).filter((p) => !input.unchangedPaths?.has(p) && !isPancodeConfigurationPath(p, input.workspaceRoot));
	if (!mutatedPaths.length) return { kind: "ok", reason: "no_net_mutation", evidence: [], mutatedPaths };

	const okRes = (
		reason: Exclude<FinishContractReason, "unvalidated_mutation">,
		evidence: ReadonlyArray<FinishContractEvidence>,
		quality?: ReadonlyArray<QualityFinding>,
	): FinishContractAssessment => ({
		kind: "ok",
		reason,
		evidence,
		mutatedPaths,
		...(quality?.length ? { quality } : {}),
	});
	const engageRes = (
		message: string,
		evidence: ReadonlyArray<FinishContractEvidence>,
		extra: Partial<Extract<FinishContractAssessment, { kind: "engage" }>> = {},
	): FinishContractAssessment => ({
		kind: "engage",
		reason: "unvalidated_mutation",
		message,
		evidence,
		mutatedPaths,
		...extra,
	});

	const acceptanceChecks = new Set(input.activeAcceptance?.verification.map((i) => i.check) ?? []);
	const facts = getFacts();
	const evidence = collectValidationEvidence(
		facts.standingPasses,
		facts.protectedArtifacts,
		acceptanceChecks,
		input.workspaceRoot,
		declared,
	);
	const allEvidence = [...evidence, ...facts.limitations];
	let quality: QualityFinding[] = [];
	if (input.workspaceRoot) {
		const wsDir = resolve(input.workspaceRoot);
		const qualityRoot = pancodeProjectRoot(wsDir, "quality.yaml");
		const loaded = loadQualityPolicy(qualityRoot);
		if (!loaded.ok)
			return engageRes(
				`[PanCode] quality policy cannot be assessed: ${loaded.reason}. Report the change as unverified; this notice grants no additional authority.`,
				allEvidence,
				{ policyUnassessable: true },
			);
		if (loaded.policy) {
			const qPaths =
				qualityRoot === wsDir
					? mutatedPaths
					: mutatedPaths.map((f) =>
							relative(qualityRoot, resolve(wsDir, expandHome(f)))
								.split(sep)
								.join("/"),
						);
			quality = assessQualityPolicy(qualityRoot, loaded.policy, qPaths, capabilityEntries(window));
		}
		const outstanding = quality.filter((f) => f.state !== "passed" && f.state !== "limited");
		if (outstanding.length)
			return engageRes(
				`[PanCode] project quality policy has outstanding checks: ${outstanding.map((f) => `${f.rule}/${f.check}: ${f.state} (${f.message})`).join("; ")}. Run checks only within the operator's authorized scope; this notice grants no additional authority.`,
				allEvidence,
				{ quality },
			);
	}
	const required = input.rigor === "high" ? (input.activeAcceptance?.verification ?? []) : [];
	if (required.length) {
		const passes = new Set(
			required.filter((c) => evidence.some((e) => acceptanceCheckPassed(e, c, input.workspaceRoot))),
		);
		const limited = new Set(facts.limitations.flatMap((e) => e.paths ?? []));
		const missing = [...new Set(required.filter((c) => !passes.has(c) && !limited.has(c.check)).map((c) => c.check))];
		if (missing.length)
			return engageRes(
				`[PanCode] High-rigor finish gate: operator acceptance still requires passing validation for: ${missing.join(", ")}. Run each named check or include its exact id in limitation.paths.`,
				allEvidence,
				quality.length ? { quality } : {},
			);
		return okRes(passes.size === required.length ? "validation_evidence" : "explicit_limitation", allEvidence, quality);
	}
	if (quality.length)
		return okRes(
			quality.every((f) => f.state === "passed") ? "validation_evidence" : "explicit_limitation",
			allEvidence,
			quality,
		);
	if (evidence.length) return okRes("validation_evidence", allEvidence);

	const ran = changedFilesRunAfterEdit(window, mutatedPaths, input.workspaceRoot);
	const ranPaths = new Set(ran.map((r) => r.path));
	if (ran.length && mutatedPaths.every((p) => ranPaths.has(p) || isProsePath(p)))
		return okRes("validation_evidence", [
			...ran.map(
				(r): FinishContractEvidence => ({
					kind: "validation_command",
					summary: `ran ${r.path} after its last edit`,
					check: observedValidationCommand(r.command),
					paths: [r.path],
				}),
			),
			...facts.limitations,
		]);
	if (facts.limitations.length) return okRes("explicit_limitation", facts.limitations);
	if (mutatedPaths.every((p) => isProsePath(p))) return okRes("prose_only", []);
	const request = latestUserText(input.sessionEntries ?? [], input.assistantTurnId ?? null);
	if (mutatedPaths.every((p) => !written.has(p) && (isNonSourcePath(p) || operatorRequestedDeletion(p, request))))
		return okRes("deletion_only", []);

	const named = (prefix: string, session: boolean) => {
		const ids = [...new Set(declared.filter((c) => c.session === session).map((c) => c.id))];
		return ids.length ? `${prefix}${ids.join(", ")}.` : "";
	};
	const failedAfterEdit =
		input.workspaceRoot === undefined ? [] : [...new Set(facts.failedAfterChange.map(operatorLabel))].filter(Boolean);
	const retiredRaw = input.workspaceRoot === undefined ? undefined : facts.retired;
	const retiredChecks = retiredRaw ? [...new Set(retiredRaw.checks.map(operatorLabel))].filter(Boolean) : [];
	const retiredChange = retiredRaw ? operatorLabel(retiredRaw.change) : "";
	const retiredBy = retiredChecks.length && retiredChange ? { checks: retiredChecks, change: retiredChange } : null;
	if (
		input.workspaceRoot !== undefined &&
		!input.sessionVerifiers?.length &&
		!failedAfterEdit.length &&
		retiredBy === null &&
		!facts.failing.length &&
		noCheckFor(input.workspaceRoot, mutatedPaths)
	)
		return okRes("no_checks_declared", []);
	return engageRes(
		`${FINISH_CONTRACT_ADVISORY_MESSAGE}${named(FINISH_CONTRACT_DECLARED_CHECKS_PREFIX, false)}${named(FINISH_CONTRACT_RUN_CHECKS_PREFIX, true)}${ran.length ? `${FINISH_CONTRACT_RAN_CHANGED_PREFIX}${ran.map((r) => r.path).join(", ")}.` : ""}${retiredBy !== null ? FINISH_CONTRACT_RETIRED_SUFFIX : ""}`,
		[],
		{ ...(failedAfterEdit.length ? { failedAfterEdit } : {}), ...(retiredBy !== null ? { retiredBy } : {}) },
	);
}
