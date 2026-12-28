// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { randomUUID } from "node:crypto";
import type { CompletionDeclaration, CompletionState } from "./completion.js";

/**
 * The one host-written record for how a turn ended (HOW A TURN ENDS).
 * Every field is independent: a cancelled turn can have changed files, and a completed one can still have a shell running.
 */

export const COMPLETION_FACTS = [
	"unvalidated_mutation",
	"no_checks_declared",
	"failed_check",
	"uncollected_run",
	"open_task",
	"observation_budget",
	"missing_output",
	"unavailable_check",
] as const;
export type CompletionFact = (typeof COMPLETION_FACTS)[number];

export const TURN_END_TERMINAL_KINDS = ["completed", "cancelled", "limit", "deadline", "error", "crash"] as const;
export type TurnEndTerminalKind = (typeof TURN_END_TERMINAL_KINDS)[number];

export interface TurnEndTerminal {
	readonly kind: TurnEndTerminalKind;
	readonly cause?: string;
}

/** The final reply text by ledger reference (never a copy), or none and why. */
export type TurnEndReply =
	| { readonly kind: "ref"; readonly turnId: string }
	| { readonly kind: "none"; readonly reason: string };

/** What the turn changed: none, concrete paths, or unknown. */
export type TurnEndEffects =
	| { readonly kind: "none" }
	| { readonly kind: "paths"; readonly paths: readonly string[] }
	| { readonly kind: "unknown"; readonly reason?: string };

/** Why a settled turn carries no author-supplied completion claim. */
export type TurnEndNoClaimReason = "watched" | "not_given" | "unavailable" | "fixed_surface";

/** The author's own word, or none. Never filled in by the host. */
export type TurnEndClaim =
	| ({ readonly kind: "declared" } & CompletionDeclaration)
	| { readonly kind: "none"; readonly reason: TurnEndNoClaimReason };

/** What the host's Facts say about the work; provisional while a continuation may follow, settled at settlement. */
export interface TurnEndAssessment {
	readonly status: "provisional" | "settled";
	readonly facts: readonly CompletionFact[];
	readonly verdict: CompletionState | "unknown";
	readonly missingOutputs?: readonly string[];
}

export interface TurnEndRunningHandle {
	readonly kind: "shell" | "dispatch" | "job";
	readonly id: string;
	readonly label?: string;
	/** A detached run counts as waiting only when something depends on it. */
	readonly dependedOn: boolean;
}

export interface TurnEndOutstanding {
	readonly questions: readonly string[];
	readonly approvals: readonly string[];
	readonly handles: readonly TurnEndRunningHandle[];
}

export interface TurnEnd {
	/** Stable identifier on its branch, so a row written after settlement can refer to it later. */
	readonly id: string;
	readonly terminal: TurnEndTerminal;
	readonly reply: TurnEndReply;
	readonly effects: TurnEndEffects;
	readonly claim: TurnEndClaim;
	readonly assessment: TurnEndAssessment;
	readonly outstanding: TurnEndOutstanding;
}

export const TURN_END_LABELS = ["stopped", "asking", "waiting", "delivered", "answered"] as const;
export type TurnEndLabel = (typeof TURN_END_LABELS)[number];

/** Mint a stable branch-scoped TurnEnd identifier at settlement. */
export function newTurnEndId(): string {
	return `te_${randomUUID()}`;
}

/** Whether host facts raise a doubt about the work (`no_checks_declared` alone is not a doubt). */
export function factsRaiseDoubt(facts: ReadonlyArray<CompletionFact>): boolean {
	return facts.some((fact) => fact !== "no_checks_declared");
}

/** Assess a turn's author claim (if any) against host facts; never invents a claim. */
export function assessTurnEnd(
	claim: TurnEndClaim,
	facts: ReadonlyArray<CompletionFact>,
	missingOutputs: ReadonlyArray<string> = [],
	status: TurnEndAssessment["status"] = "settled",
): TurnEndAssessment {
	const uniqueMissing = [...new Set(missingOutputs)];
	const uniqueFacts = [
		...new Set<CompletionFact>([...facts, ...(uniqueMissing.length > 0 ? ["missing_output" as const] : [])]),
	];
	const verdict: CompletionState | "unknown" =
		claim.kind === "none"
			? "unknown"
			: claim.state === "done" && factsRaiseDoubt(uniqueFacts)
				? "partly_done"
				: claim.state;
	return {
		status,
		facts: uniqueFacts,
		verdict,
		...(uniqueMissing.length > 0 ? { missingOutputs: uniqueMissing } : {}),
	};
}

/**
 * Derive the one-word label for a surface without storing it:
 * stopped, asking, waiting, delivered, answered — the first that applies.
 * A detached handle counts as waiting only when `dependedOn` is true.
 */
export function deriveTurnEndLabel(end: TurnEnd): TurnEndLabel {
	if (end.terminal.kind !== "completed") return "stopped";
	if (end.outstanding.questions.length > 0 || end.outstanding.approvals.length > 0) return "asking";
	if (end.outstanding.handles.some((handle) => handle.dependedOn)) return "waiting";
	if (end.effects.kind === "paths" ? end.effects.paths.length > 0 : end.effects.kind === "unknown") return "delivered";
	if (end.reply.kind === "ref") return "answered";
	return "stopped";
}
