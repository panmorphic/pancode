// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { ApprovalAnswer, ApprovalAnswerFacts } from "../../core/views/approval-words.js";
import {
	actionClassWords,
	approvalAnswers,
	DECISION_TIER_LABELS,
	lastingApproval,
	SESSION_CODE_CONSENT_RULE_ID,
	SESSION_CODE_CONSENT_TEXT,
	SESSION_CODE_CONSENT_TIER_LABEL,
	TERMINAL_SURFACE_EFFECT_TEXT,
	TERMINAL_SURFACE_RULE_ID,
	WORKER_ASK_CONSEQUENCE,
} from "../../core/views/approval-words.js";
import type { AutonomyExposure } from "../../lib/autonomy/autonomy.js";
import { ACTION_CLASSES, type ActionClass } from "./action-classifier.js";

/** Closed consequence categories used only to explain an already-made decision request. */
const DECISION_TIERS = ["conversation", "workspace", "outward", "safety-net", "system", "worker"] as const;

type DecisionTier = (typeof DECISION_TIERS)[number];
type DecisionSemanticToken = "accent" | "action" | "warning";
type DecisionRequestKind = "question" | "permission";
type DecisionAffectedScope = "conversation" | "workspace" | "outside-workspace" | "unknown" | "outward" | "system";

/** How far a call reaches when its class keeps it off this machine's system tier; `unknown` when no fact says. */
type DecisionCallReach = "workspace" | "outside-workspace" | "unknown";
type DecisionReversibility = "reversible" | "limited" | "unknown";

type DecisionAxis = { kind: "answer" } | { kind: "autonomy"; level: string } | { kind: "safety-net"; ruleId: string };

type DecisionOrigin =
	| { kind: "main" }
	| {
			kind: "worker";
			agentId: string;
			runId: string;
			/** The main turn is waiting on this run, so ending the turn ends the worker too. */
			endsWithTurn?: boolean;
	  };

/**
 * Facts the host has already authenticated or derived from enforced policy.
 * No model-authored title, question, reason, summary, or option label belongs
 * here, so prose has no path to the tier selection.
 */
export interface TrustedDecisionFacts extends ApprovalAnswerFacts {
	requestKind: DecisionRequestKind;
	axis: DecisionAxis;
	exposure: AutonomyExposure;
	affectedScope: DecisionAffectedScope;
	reversibility: DecisionReversibility;
	origin: DecisionOrigin;
	tool?: string;
	actionClass?: ActionClass;
}

/**
 * This projection contains display data only. Registry admission and interview
 * settlement never consume it, and it contains no allow, deny, or autonomy
 * disposition that an execution layer could mistake for authority.
 */
export interface DecisionPresentation {
	tier: DecisionTier;
	tierLabel: string;
	title: string;
	/** What is being decided, as a short noun phrase for a title that already names who asks. */
	kind: string;
	semanticToken: DecisionSemanticToken;
	authorizationCopy: string;
	consequenceCopy: string;
	reversibilityCopy: string;
	/** The host fact `reversibilityCopy` words, for a surface that keys a row on it. */
	reversibility?: DecisionReversibility;
	requestedByCopy: string;
	/** What a permission request can be answered with; empty for a question, which its own options answer. */
	answers: ReadonlyArray<ApprovalAnswer>;
}

const ACTION_CLASS_SET: ReadonlySet<string> = new Set(ACTION_CLASSES);

/** Unknown or malformed action classes classify conservatively as unknown. */
export function decisionActionClass(value: unknown): ActionClass {
	return typeof value === "string" && ACTION_CLASS_SET.has(value as ActionClass) ? (value as ActionClass) : "unknown";
}

function actionConsequence(
	actionClass: ActionClass,
	reach: DecisionCallReach,
): {
	affectedScope: DecisionAffectedScope;
	reversibility: DecisionReversibility;
} {
	switch (actionClass) {
		case "read":
			return { affectedScope: reach, reversibility: "reversible" };
		case "write":
			// No fact on the ask says a snapshot covers the file (an untracked one may have none), so no undo is promised.
			return { affectedScope: reach, reversibility: "limited" };
		case "execute":
		case "dispatch":
			return { affectedScope: reach, reversibility: "limited" };
		case "destructive":
		case "system_modify":
		case "git_destructive":
		case "unknown":
			return { affectedScope: "system", reversibility: "unknown" };
	}
}

/** Reads an approval request view, or the same facts of a request that has none. */
export function decisionFactsForPermission(input: {
	tool: string;
	actionClass: ActionClass;
	axis: { kind: "net"; ruleId: string } | { kind: "autonomy"; level: string };
	origin: DecisionOrigin;
	exposure?: AutonomyExposure;
	sandboxed?: true;
	workers?: number;
	egressOriginCount?: number;
	artifact?: { kind: string };
	escapeScope?: { consequence: string };
	/** How far the call reaches (`mainCallReach`); absent, as for a worker ask that carries no path facts, is unknown. */
	reach?: DecisionCallReach;
}): TrustedDecisionFacts {
	const exposure = input.exposure ?? "local";
	const consequence = actionConsequence(input.actionClass, input.reach ?? "unknown");
	const terminalSurface = input.axis.kind === "net" && input.axis.ruleId === TERMINAL_SURFACE_RULE_ID;
	return {
		requestKind: "permission",
		axis: input.axis.kind === "net" ? { kind: "safety-net", ruleId: input.axis.ruleId } : input.axis,
		exposure,
		affectedScope: exposure === "outward" ? "outward" : consequence.affectedScope,
		reversibility: exposure === "outward" || terminalSurface ? "limited" : consequence.reversibility,
		origin: input.origin,
		tool: input.tool,
		actionClass: input.actionClass,
		...(input.sandboxed === true ? { sandboxed: true as const } : {}),
		...(input.workers !== undefined ? { workers: input.workers } : {}),
		...(input.egressOriginCount !== undefined ? { egressOriginCount: input.egressOriginCount } : {}),
		...(input.artifact !== undefined ? { artifact: input.artifact.kind } : {}),
		...(input.escapeScope !== undefined ? { sessionScope: input.escapeScope.consequence } : {}),
	};
}

export function decisionFactsForAnswer(exposure: AutonomyExposure): TrustedDecisionFacts {
	return {
		requestKind: "question",
		axis: { kind: "answer" },
		exposure,
		affectedScope: exposure === "outward" ? "outward" : "conversation",
		reversibility: exposure === "outward" ? "limited" : "reversible",
		origin: { kind: "main" },
	};
}

function classifyTier(facts: TrustedDecisionFacts): DecisionTier {
	if (facts.origin.kind === "worker") return "worker";
	if (facts.affectedScope === "system") return "system";
	if (facts.exposure === "outward" || facts.affectedScope === "outward") return "outward";
	if (facts.axis.kind === "safety-net") return "safety-net";
	if (facts.requestKind === "permission") return "workspace";
	return "conversation";
}

/** The once-per-session test-runner ask. */
function isSessionCodeConsent(facts: TrustedDecisionFacts): boolean {
	return (
		facts.origin.kind === "main" && facts.axis.kind === "safety-net" && facts.axis.ruleId === SESSION_CODE_CONSENT_RULE_ID
	);
}

function tierIdentity(
	tier: DecisionTier,
	facts: TrustedDecisionFacts,
): {
	tierLabel: string;
	title: string;
	kind: string;
	semanticToken: DecisionSemanticToken;
} {
	switch (tier) {
		case "conversation":
			return {
				tierLabel: DECISION_TIER_LABELS.conversation,
				title: "Answer a question",
				kind: "question",
				semanticToken: "accent",
			};
		case "workspace":
			return {
				tierLabel: DECISION_TIER_LABELS.workspace,
				...(facts.affectedScope === "outside-workspace"
					? { title: "Approve action outside the workspace", kind: "action outside the workspace" }
					: facts.affectedScope === "workspace"
						? { title: "Approve workspace action", kind: "workspace action" }
						: { title: "Approve action", kind: "action" }),
				semanticToken: "action",
			};
		case "outward":
			return {
				tierLabel: DECISION_TIER_LABELS.outward,
				title: "Confirm outward consequence",
				kind: "outward consequence",
				semanticToken: "warning",
			};
		case "safety-net":
			if (isSessionCodeConsent(facts)) {
				return {
					tierLabel: SESSION_CODE_CONSENT_TIER_LABEL,
					title: "Allow test runners this session",
					kind: "test runner consent",
					semanticToken: "warning",
				};
			}
			return {
				tierLabel: DECISION_TIER_LABELS["safety-net"],
				title: "Safety-net confirmation",
				kind: "safety net check",
				semanticToken: "warning",
			};
		case "system":
			return {
				tierLabel: DECISION_TIER_LABELS.system,
				title: "Approve system change",
				kind: "system change",
				semanticToken: "warning",
			};
		case "worker":
			return {
				tierLabel: DECISION_TIER_LABELS.worker,
				title: "Worker needs approval",
				kind: "worker call",
				semanticToken: "action",
			};
	}
}

function requestedByCopy(facts: TrustedDecisionFacts): string {
	const requester =
		facts.origin.kind === "worker" ? `worker ${facts.origin.agentId} (run ${facts.origin.runId})` : "main agent";
	if (facts.axis.kind === "answer") return requester;
	if (isSessionCodeConsent(facts)) return `${requester} through ${SESSION_CODE_CONSENT_TEXT}`;
	if (facts.axis.kind === "safety-net") return `${requester} through safety-net rail ${facts.axis.ruleId}`;
	return `${requester} through autonomy level (${facts.axis.level})`;
}

/**
 * What an approval of a sandboxed call leaves in place: the OS sandbox it runs
 * in. Approving answers the ask; it does not widen the sandbox's writable roots.
 */
const SANDBOX_STILL_APPLIES = "The call still runs inside the OS sandbox, so a write outside its writable roots fails.";

function authorizationCopy(facts: TrustedDecisionFacts, answers: ReadonlyArray<ApprovalAnswer>): string {
	if (facts.requestKind === "question") {
		return facts.exposure === "outward"
			? "Your response records an answer about an outward step. It does not publish or send anything by itself."
			: "Your response records an answer for this interview. It grants no tool authority.";
	}
	const lasting = lastingApproval(answers);
	if (lasting !== undefined) return `${lasting.consequence} The autonomy level does not change.`;
	const tool = facts.tool ?? "the presented tool";
	// The class reads as what it does (`runs a command`), the way the card's identity row says it.
	const effect =
		facts.axis.kind === "safety-net" && facts.axis.ruleId === TERMINAL_SURFACE_RULE_ID
			? TERMINAL_SURFACE_EFFECT_TEXT
			: actionClassWords(facts.actionClass ?? "unknown", facts.workers);
	const contained = facts.sandboxed === true ? ` ${SANDBOX_STILL_APPLIES}` : "";
	if (facts.origin.kind === "worker") {
		return `Approval allows this one call to ${tool}, which ${effect}. An identical call in this worker run asks again. Each call still passes the safety net.${contained} The autonomy level does not change.`;
	}
	if (tool === "ask_user" && facts.exposure === "outward") {
		return "Approval opens this one outward-decision interview. It does not publish or send anything by itself.";
	}
	return `Approval allows this one call to ${tool}, which ${effect}.${contained} It does not change the autonomy level.`;
}

function consequenceCopy(facts: TrustedDecisionFacts, tier: DecisionTier): string {
	switch (tier) {
		case "conversation":
			return "The answer stays in this session's decision record.";
		case "workspace":
			if (facts.affectedScope === "outside-workspace")
				return facts.actionClass === "read"
					? "The call reads outside the workspace without changing anything."
					: "The call can affect files or processes outside the workspace.";
			if (facts.affectedScope === "workspace")
				return facts.actionClass === "read"
					? "The call reads within the workspace without mutating it."
					: "The call can affect files or processes inside the workspace.";
			return facts.actionClass === "read"
				? "The call reads without changing anything. PanCode cannot tell whether it stays in the workspace."
				: "The call can affect files or processes. PanCode cannot tell whether they stay in the workspace.";
		case "outward":
			return "The resulting step can reach people or systems outside the workspace.";
		case "safety-net":
			if (isSessionCodeConsent(facts)) {
				return "A test runner executes repository code under your account without a sandbox, whoever wrote it: this session, an earlier one, a worker or a checkout.";
			}
			return "The safety net holds this kind of call for your decision at every autonomy level.";
		case "system":
			return "The call can change state outside the workspace or state the classifier cannot safely bound.";
		case "worker":
			return WORKER_ASK_CONSEQUENCE;
	}
}

function reversibilityCopy(facts: TrustedDecisionFacts): string {
	if (facts.requestKind === "question") {
		return facts.reversibility === "reversible"
			? "Reversible: yes. The recorded answer can be superseded later."
			: "Reversible: not guaranteed. An outward step that later uses this answer may have lasting effects.";
	}
	if (facts.actionClass === "read" && facts.reversibility === "reversible") {
		return "Reversible: yes. This call does not mutate the workspace.";
	}
	switch (facts.reversibility) {
		case "reversible":
			return "Reversible: yes. Workspace changes can be reviewed and reverted.";
		case "limited":
			return "Reversible: not guaranteed. Effects that already ran, or that reached anything outside this machine, may remain.";
		case "unknown":
			return "Reversible: unknown. Treat the effect as not safely reversible.";
	}
}

/** Pure presentation classifier. It performs no I/O and has no execution authority. */
export function classifyDecisionPresentation(facts: TrustedDecisionFacts): DecisionPresentation {
	const tier = classifyTier(facts);
	const answers = facts.requestKind === "permission" ? approvalAnswers(facts, tier) : [];
	return {
		tier,
		...tierIdentity(tier, facts),
		authorizationCopy: authorizationCopy(facts, answers),
		consequenceCopy: consequenceCopy(facts, tier),
		reversibilityCopy: reversibilityCopy(facts),
		reversibility: facts.reversibility,
		requestedByCopy: requestedByCopy(facts),
		answers,
	};
}
