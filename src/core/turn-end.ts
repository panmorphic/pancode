// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { randomUUID } from "node:crypto";
import type { CallFact, CallFactChanges } from "./call-fact.js";
import type { CompletionDeclaration, CompletionState } from "./completion.js";
import { isProsePath } from "./test-paths.js";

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
	/** A detached run counts as waiting only when something depends on it. */
	readonly dependedOn: boolean;
}

export interface TurnEndOutstanding {
	readonly questions: readonly string[];
	readonly approvals: readonly string[];
	readonly handles: readonly TurnEndRunningHandle[];
}

export interface TurnEndReview {
	readonly id: string;
	readonly status: "passed" | "failed" | "timed_out" | "cancelled" | "blocked" | "unparsable" | "error" | "unavailable";
	readonly model?: string;
	readonly sameModel?: boolean;
}
export interface DoubtReviewer {
	/** Ephemeral feedback for the next model request, never part of the verdict. */
	readonly opinions?: ReadonlyMap<string, string>;
	(input: {
		runId?: string;
		cwd: string;
		request: string;
		claim: string;
		facts: readonly string[];
		changedPaths: readonly string[];
		author: { connection: string; model: string };
		inheritedFlow?: unknown;
		signal?: AbortSignal;
	}): Promise<TurnEndReview>;
}

export interface TurnEnd {
	/** Stable identifier on its branch, so a row written after settlement can refer to it later. */
	readonly id: string;
	readonly terminal: TurnEndTerminal;
	readonly reply: TurnEndReply;
	readonly effects: CallFactChanges;
	readonly claim: TurnEndClaim;
	readonly assessment: TurnEndAssessment;
	readonly outstanding: TurnEndOutstanding;
	readonly doubts?: readonly string[];
	readonly doubtReturned?: true;
	readonly review?: TurnEndReview;
	readonly mailTasks?: readonly string[];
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

/** What a sealed fact still leaves open, in plain words, when no continuation note names it. */
export const COMPLETION_FACT_NOTES: Record<CompletionFact, string> = {
	unvalidated_mutation: "the change has no validation evidence yet",
	no_checks_declared: "no check is declared in this workspace, so PanCode did not judge the change",
	failed_check: "a check failed after the last change",
	uncollected_run: "detached runs are still uncollected",
	open_task: "tasks are still open",
	observation_budget: "the observation pool refused the last reads, so what they would return was not read",
	missing_output: "a file the operator asked for does not exist",
	unavailable_check: "a check could not run because its program is not installed",
};

export function formatDoubtReturnMessage(facts: ReadonlyArray<string>, host?: "finish" | "return"): string {
	const body = `Standing host facts from the last turn:\n${facts.map((f) => `- ${f}`).join("\n")}`;
	if (!host) return body;
	const instruction =
		host === "finish"
			? 'Call finish now with state (done, partly_done or not_done), limitations, anything unverified, and reply ("" if your previous reply stands).'
			: "Address these facts or state what remains unverified.";
	return `<system-reminder>${body}\n\n${instruction}</system-reminder>`;
}

/** A chain carries its combined changes, but its checks belong to the individual steps. */
export function summarizeTurnCalls(calls: readonly CallFact[]): { effects: CallFactChanges; facts: CompletionFact[] } {
	const paths = new Set<string>();
	let unknown = false;
	let revision = 0;
	const checks = new Map<string, boolean>();
	let stale = false;
	const observe = (call: CallFact): void => {
		if (call.steps) for (const step of call.steps) observe(step);
		const after = call.revisionAfter ?? call.revision;
		if (after > revision) {
			stale ||= checks.size > 0;
			checks.clear();
			revision = after;
		}
		if (!call.check || call.check.observedOnly || call.delivery !== "ran") return;
		// A delayed shell can report after a newer check. It cannot clear that check's result.
		if (call.revision < revision && !(call.changes.kind !== "none" && after === revision && call.check.settled)) {
			stale ||= call.outcome === "passed" || call.outcome === "failed";
			return;
		}
		if (call.check.settled) checks.set(call.check.identity, call.outcome === "passed");
	};
	for (const call of calls) {
		unknown ||= call.changes.kind === "unknown";
		if (call.changes.kind !== "none") for (const path of call.changes.paths ?? []) paths.add(path);
		observe(call);
	}
	const changed = [...paths];
	const facts: CompletionFact[] = [];
	if ([...checks.values()].includes(false)) facts.push("failed_check");
	else if (checks.size === 0 && (stale || changed.some((path) => !isProsePath(path))))
		facts.push("unvalidated_mutation");
	const effects: CallFactChanges = unknown
		? { kind: "unknown", ...(changed.length ? { paths: changed } : {}) }
		: changed.length
			? { kind: "paths", paths: changed }
			: { kind: "none" };
	return { effects, facts };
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
	if (end.effects.kind !== "none" && end.effects.paths?.length) return "delivered";
	if (end.reply.kind === "ref") return "answered";
	return "stopped";
}
