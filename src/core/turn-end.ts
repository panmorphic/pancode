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
	readonly failedChecks?: readonly string[];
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

type AuthoredPick = Pick<TurnAuthoredCheckSummary, "allPassingSelfWritten" | "doubt"> | null | undefined;
export function standingDoubtFacts(
	claim: CompletionState | null | undefined,
	facts: ReadonlyArray<CompletionFact>,
	missing?: ReadonlyArray<string>,
	seal?: AuthoredPick,
): string[] {
	if (claim === "partly_done" || claim === "not_done") return [];
	const self = seal?.allPassingSelfWritten === true;
	const out = missing?.length ? [`missing output: ${missing.join(", ")}`] : [];
	if (!out.length && facts.includes("missing_output")) out.push(COMPLETION_FACT_NOTES.missing_output);
	for (const f of facts) {
		if (f !== "no_checks_declared" && f !== "missing_output" && !(f === "unvalidated_mutation" && self))
			out.push(COMPLETION_FACT_NOTES[f]);
	}
	if (self && seal?.doubt) out.push(seal.doubt);
	return [...new Set(out)];
}
export function turnEndDoubts(end: TurnEnd | null | undefined, seal?: AuthoredPick): readonly string[] {
	if (!end) return [];
	const claim = end.claim.kind === "declared" ? end.claim.state : null;
	const s = seal?.allPassingSelfWritten ? seal : null;
	return end.doubts?.length
		? end.doubts
		: standingDoubtFacts(claim, end.assessment.facts, end.assessment.missingOutputs, s);
}
export function formatDoubtReturnMessage(facts: ReadonlyArray<string>, host?: "finish" | "return"): string {
	const body = `Standing host facts from the last turn:\n${facts.map((f) => `- ${f}`).join("\n")}`;
	if (!host) return body;
	const end = host === "finish" ? "call finish (done, partly_done, or not_done)." : "state what remains unverified.";
	return `<system-reminder>${body}\n\nAddress the standing facts above or ${end}</system-reminder>`;
}
export function namedRedChecks(task: string, failedChecks: ReadonlyArray<string> | undefined): string[] {
	if (!failedChecks?.length || !task) return [];
	const norm = (s: string) => s.replace(/\b(npm|pnpm|yarn|bun)\s+run\s+test\b/gu, "$1 test");
	const hay = norm(task);
	return failedChecks.filter((name) => {
		const cmd = norm(name.replace(/^cwd=[^:]+:\s*/u, "").replace(/\s*(?:[0-9]*>&[0-9]+|[;|].*)$/u, "")).trim();
		const pat = cmd.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replace(/\s+/gu, "\\s+");
		return cmd.length > 0 && new RegExp(`(?:^|[\\s\`'"(:])${pat}(?:$|[\\s\`'",.;:!?\\)])`, "u").test(hay);
	});
}
export function formatTurnEndRecord(end: TurnEnd, branch: ReadonlyArray<unknown> = []): string {
	const rec = (v: unknown) => (isRecord(v) ? v : null);
	const refId = end.reply.kind === "ref" ? end.reply.turnId : null;
	const outIdx = branch.findIndex((r) => rec(rec(rec(r)?.data)?.turnEnd)?.id === end.id);
	const tid = outIdx >= 0 ? rec(rec(branch[outIdx])?.data)?.turnId : null;
	const start = typeof tid === "string" ? branch.findIndex((r) => rec(r)?.turnId === tid) : -1;
	const raw = refId ? rec(rec(branch.find((r) => rec(r)?.turnId === refId))?.payload)?.text : null;
	const prev = typeof raw === "string" ? ` — ${raw.replace(/\s+/gu, " ").trim().slice(0, 120)}` : "";
	const checks: string[] = [];
	for (const f of callFactsIn(start >= 0 ? branch.slice(start + 1, outIdx >= 0 ? outIdx : branch.length) : [])) {
		const ch = f.check;
		if (ch) checks.push(`${ch.name}: ${f.outcome}${ch.authored.length ? " (self)" : ch.independent ? " (indep)" : ""}`);
	}
	const { claim: c, assessment: a, outstanding: o, effects: ef } = end;
	const kv = (k: string, xs?: ReadonlyArray<string>, sep = ", ") => (xs?.length ? `${k}: ${xs.join(sep)}` : "");
	const lims = c.kind === "declared" ? c.limitations.map((l) => `${l.what} (${l.why})`) : [];
	const claim =
		c.kind === "declared"
			? [c.state, kv("limitations", lims, "; "), kv("unverified", c.unverified, "; "), kv("remaining", c.remaining, "; ")]
			: [`none (${c.reason})`];
	const hs = o.handles.map((x) => `${x.kind}:${x.id}${x.dependedOn ? " (waited)" : ""}`);
	const out = [kv("questions", o.questions, "; "), kv("approvals", o.approvals), kv("handles", hs)].filter(Boolean);
	const a0 = `${a.verdict} (${a.status}) · facts: ${a.facts.join(", ") || "none"}`;
	const a1 = [kv("missing", a.missingOutputs), kv("red", a.failedChecks), end.doubtReturned ? "returned" : ""].filter(
		Boolean,
	);
	const doubts = turnEndDoubts(end);
	const lines = [
		`Turn ${end.id} (${deriveTurnEndLabel(end)}) · ${end.terminal.kind}${end.terminal.cause ? `: ${end.terminal.cause}` : ""}`,
		`reply: ${refId ? `${refId}${prev}` : `none (${end.reply.kind === "none" ? end.reply.reason : ""})`}`,
		`claim: ${claim.filter(Boolean).join(" · ")}`,
		`assessed: ${a0}${a1.length ? ` · ${a1.join(" · ")}` : ""}`,
		`effects: ${ef.kind}${ef.kind !== "none" && ef.paths?.length ? ` (${ef.paths.join(", ")})` : ""}`,
	];
	if (checks.length) lines.push(`checks: ${checks.join(", ")}`);
	if (out.length) lines.push(`outstanding: ${out.join(" · ")}`);
	if (doubts.length) lines.push(`doubts: ${doubts.join("; ")}`);
	return lines.join("\n");
}

/** A chain carries its combined changes, but its checks belong to the individual steps. */
export function summarizeTurnCalls(calls: readonly CallFact[]) {
	const paths = new Set<string>();
	let unknown = false;
	let revision = 0;
	const checks = new Map<string, string | null>();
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
		if (call.check.settled) checks.set(call.check.identity, call.outcome === "passed" ? null : call.check.name);
	};
	for (const call of calls) {
		unknown ||= call.changes.kind === "unknown";
		if (call.changes.kind !== "none") for (const path of call.changes.paths ?? []) paths.add(path);
		observe(call);
	}
	const changed = [...paths];
	const failedChecks = [...new Set([...checks.values()].filter((n): n is string => n !== null))];
	const facts: CompletionFact[] = [];
	if (failedChecks.length) facts.push("failed_check");
	else if (checks.size === 0 && (stale || changed.some((path) => !isProsePath(path))))
		facts.push("unvalidated_mutation");
	const effects: CallFactChanges = unknown
		? { kind: "unknown", ...(changed.length ? { paths: changed } : {}) }
		: changed.length
			? { kind: "paths", paths: changed }
			: { kind: "none" };
	return { effects, facts, failedChecks };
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
