// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Permission card view model: risk scale, decision presentation, and choice consequences.
 */

import {
	type ApprovalAnswer,
	lastingApproval,
	TERMINAL_SURFACE_RULE_ID,
	workerAuthorityWords,
} from "../core/views/approval-words.js";
import { credentialedCallKind } from "../domains/safety/call-consequence.js";
import {
	classifyDecisionPresentation,
	type DecisionPresentation,
	decisionFactsForPermission,
} from "../domains/safety/decision-presentation.js";
import { ESCAPE_SCOPE_OPTION_PREFIX } from "../domains/safety/escape-scope.js";
import { SANDBOX_ESCAPE_RULE_ID } from "../domains/safety/sandbox-escape.js";
import type { ApprovalRequestView } from "../session-control/approval-request-view.js";
import type { IslandRisk } from "./decision-island.js";
import { approvedWorkers } from "./dispatch-plan-summary.js";
import {
	PERMISSION_STOP_KEY,
	permissionKeyLabel,
	permissionSessionMenuLabel,
	REVIEW_CONFIRM_KEY,
} from "./permission-hint.js";
import { type choiceRows, GLYPH } from "./theme/index.js";

/** Milliseconds before an unanswered card denies itself (#421), `held` once present, null without a window. */
export type PermissionCountdown = number | "held" | null;

/** A worker ask whose window dispatch runs, so a key can hold it; a bare number runs inside the worker where no key reaches. */
export interface WorkerWindowCountdown {
	remainingMs: number;
	held: boolean;
}

export type CardCountdown = PermissionCountdown | WorkerWindowCountdown;

export function isWorkerWindow(countdown: CardCountdown): countdown is WorkerWindowCountdown {
	return typeof countdown === "object" && countdown !== null;
}

/** Three-step risk scale: error (escape/destructive/outward/credentials), info (read/sandboxed/previewable workspace write), warning otherwise. */
export function permissionRiskTone(view: ApprovalRequestView): IslandRisk {
	const { actionClass } = view;
	const ruleId = view.axis.kind === "net" ? view.axis.ruleId : null;
	if (
		!["read", "write", "execute", "dispatch"].includes(actionClass) ||
		view.escapeReason !== undefined ||
		ruleId === SANDBOX_ESCAPE_RULE_ID ||
		view.exposure === "outward" ||
		credentialedCallKind(view.consequence) !== null
	)
		return "error";
	const contained =
		// A read-class terminal ask still acts on a surface another session or the operator owns.
		(actionClass === "read" && ruleId !== TERMINAL_SURFACE_RULE_ID) ||
		(actionClass === "execute" && view.sandboxed === true) ||
		(actionClass === "write" && view.reach === "workspace" && view.mutation !== undefined);
	return contained ? "info" : "warning";
}

export function workerGrantAuthority(view: ApprovalRequestView): string | null {
	const grant = view.workerGrant;
	if (grant === undefined && view.origin.kind !== "worker") return null;
	return workerAuthorityWords(grant?.authority, grant?.forwardedByMain === true, grant?.fromJudge === true);
}

export function permissionDecisionPresentation(view: ApprovalRequestView): DecisionPresentation {
	return classifyDecisionPresentation(decisionFactsForPermission({ ...view, workers: approvedWorkers(view) }));
}

/** Mutating file tools; a card for one without a preview owes the operator a reason. */
export function isFileMutationTool(tool: string): boolean {
	return tool === "write" || tool === "edit";
}

export const STOP_VERB = "deny and end turn";

/** Strips the session-option prefix from an escape scope label so the scope words read directly on the card. */
export function escapeScopeWords(label: string): string {
	return label.startsWith(ESCAPE_SCOPE_OPTION_PREFIX)
		? label.slice(ESCAPE_SCOPE_OPTION_PREFIX.length).trimStart()
		: label;
}

/** The key and verb each answer has on this card, in the order the rows are drawn. */
const ANSWER_KEYS: ReadonlyArray<readonly [ApprovalAnswer["id"], key: () => string, verb: string]> = [
	["allow-once", () => "Enter", "allow"],
	["allow-session-scope", permissionSessionMenuLabel, "allow for this session"],
	["reject-once", () => "Esc", "deny"],
	["reject-and-stop", () => permissionKeyLabel(PERMISSION_STOP_KEY), STOP_VERB],
];

/**
 * The card's answers; on a lasting approval Enter reviews and the consequence moves behind the review's `y` (keys spec
 * row A). With no main turn to end, a worker card's stop would only deny, so it has no row.
 */
export function permissionChoices(
	{ answers, tier }: DecisionPresentation,
	mainTurn?: boolean,
): Parameters<typeof choiceRows>[1] {
	const lasting = lastingApproval(answers);
	return ANSWER_KEYS.flatMap(([id, key, verb]) => {
		const answer = answers.find((offered) => offered.id === id);
		const stop = id === "reject-and-stop";
		if (answer === undefined || (stop && tier === "worker" && mainTurn === false)) return [];
		const { consequence } = answer;
		return answer === lasting
			? [{ key: key(), verb: "review", consequence: `then ${REVIEW_CONFIRM_KEY}: ${consequence}` }]
			: [{ key: key(), verb, consequence, ...(stop ? { tone: "error" as const } : {}) }];
	});
}

/** The task row's value: the operator's words are theirs; a dispatch read-root ask names the dispatched task (CLI-P35). */
export function taskRowValue(task: NonNullable<ApprovalRequestView["task"]>): string {
	if (task.dispatch !== undefined) {
		const { position, count } = task.dispatch;
		if (/^\(\d+ tasks read this root\)/u.test(task.text)) return `dispatch: "${task.text}"`;
		return `dispatch${count > 1 ? ` task ${position} of ${count}` : ""}: "${task.text}"`;
	}
	return `"${task.text}" ${GLYPH.sep} you${task.via === undefined ? "" : ` ${GLYPH.sep} via ${task.via}`}`;
}
