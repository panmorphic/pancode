// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { randomUUID } from "node:crypto";
import { type CallFact, type CallFactChanges, callFactsIn, type TurnAuthoredCheckSummary } from "./call-fact.js";
import type { CompletionDeclaration, CompletionState } from "./completion.js";
import { isProsePath } from "./test-paths.js";
import { isRecord } from "./type-guards.js";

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
	readonly status: "passed" | "failed" | "timed_out" | "cancelled" | "blocked";
	readonly model?: string;
	readonly sameModel?: boolean;
	readonly fellBackToMain?: boolean;
	readonly reason?: string;
	readonly findings?: readonly string[];
}

export type DoubtReviewer = (input: {
	cwd: string;
	request: string;
	claim: string;
	facts: readonly string[];
	changedPaths: readonly string[];
	authorConnection: string;
	authorModel: string;
	signal?: AbortSignal;
}) => Promise<TurnEndReview>;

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

/** Plain standing doubt lines from host facts, authored checks, and any failed review. */
export function standingDoubtFacts(input: {
	claim?: CompletionState | null | undefined;
	facts: ReadonlyArray<CompletionFact>;
	missingOutputs?: ReadonlyArray<string> | undefined;
	authoredChecks?: Pick<TurnAuthoredCheckSummary, "allPassingSelfWritten" | "doubt"> | null | undefined;
	review?: TurnEndReview | null | undefined;
}): string[] {
	if (input.claim === "partly_done" || input.claim === "not_done") return [];
	const out: string[] = [];
	const selfOnly = input.authoredChecks?.allPassingSelfWritten === true;
	const passed = input.review?.status === "passed";
	if (input.missingOutputs?.length) out.push(`missing output: ${input.missingOutputs.join(", ")}`);
	else if (input.facts.includes("missing_output")) out.push(COMPLETION_FACT_NOTES.missing_output);
	for (const f of input.facts) {
		if (f !== "no_checks_declared" && f !== "missing_output" && !(f === "unvalidated_mutation" && (selfOnly || passed)))
			out.push(COMPLETION_FACT_NOTES[f]);
	}
	if (selfOnly && !passed && input.authoredChecks?.doubt) out.push(input.authoredChecks.doubt);
	if (input.review?.status === "failed")
		out.push(`reviewer flagged: ${input.review.findings?.join("; ") || input.review.reason || "issues found"}`);
	return [...new Set(out)];
}

export function formatTurnReviewNote(review: TurnEndReview): string {
	if (review.status !== "passed" && review.status !== "failed")
		return review.reason ?? `nobody read it (${review.status})`;
	const who = `${review.sameModel ? "author's own model " : ""}${review.model ?? "reviewer"}`;
	const fb = review.fellBackToMain ? " (judge fell back to main)" : "";
	return `review (${review.status}) by ${who}${fb}${review.reason ? `: ${review.reason}` : ""}`;
}

export function formatDoubtReturnMessage(facts: ReadonlyArray<string>, host?: "finish" | "return"): string {
	const body = `Standing host facts from the last turn:\n${facts.map((f) => `- ${f}`).join("\n")}`;
	if (!host) return body;
	const end =
		host === "finish"
			? "call finish with your completion state (done, partly_done, or not_done)."
			: "state what remains unverified.";
	return `<system-reminder>${body}\n\nAddress the standing facts above or ${end}</system-reminder>`;
}

const MAIL_TASK_RE =
	/\[PanCode mail [0-9a-f-]{36}\] task from \S+[\s\S]{0,400}\btaskId:\s*"([^"]+)"|^\[PanCode mail host\] Task (\S+) is still open/u;

/** Whether the active branch already spent its one doubt return / review budget (survives resume, continuations, mail). */
export function branchDoubtSpent(branch: ReadonlyArray<unknown>, currentRev: number): boolean {
	let rev = 0;
	let spentRev = -1;
	let open = false;
	let task: string | null = null;
	const spentTasks = new Set<string>();
	for (const entry of branch) {
		if (!isRecord(entry)) continue;
		if (entry.kind === "message" && entry.role === "tool_result") {
			for (const fact of callFactsIn([entry])) rev = Math.max(rev, fact.revisionAfter ?? fact.revision);
		} else if (entry.kind === "message" && entry.role === "user" && isRecord(entry.payload)) {
			const m = typeof entry.payload.text === "string" ? MAIL_TASK_RE.exec(entry.payload.text) : null;
			if (m) task = m[1] ?? m[2] ?? null;
			else if (entry.payload.synthetic !== true && entry.payload.queued === undefined) task = null;
		} else if (
			entry.kind === "custom" &&
			entry.customType === "pancode.host-insert" &&
			isRecord(entry.data) &&
			entry.data.rule === "doubt-return"
		) {
			open = true;
			if (task) spentTasks.add(task);
		} else if (entry.kind === "custom" && entry.customType === "turnOutcome" && isRecord(entry.data)) {
			const end = isRecord(entry.data.turnEnd) ? (entry.data.turnEnd as unknown as TurnEnd) : null;
			open = end?.doubtReturned === true && (end.doubts?.length ?? 0) > 0;
			if (end?.doubtReturned || end?.review) {
				spentRev = rev;
				if (task) spentTasks.add(task);
			}
		}
	}
	return open || (task !== null && spentTasks.has(task)) || (spentRev >= 0 && currentRev <= spentRev);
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
