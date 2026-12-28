// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * G1 coordinator helpers for contests (competitors / slot audience), councils (peers / round audience), and gated
 * reviews (serialized / gate verdict). Each opens an `AgentLedger` collective, records host facts, enforces D7 judge
 * blinding (judges and reviewers never receive a ledger binding or candidate entries), and records D15 isolation
 * honestly (`unenforced` whenever the OS sandbox is off or unproved, never "sealed").
 */
import { ownerState } from "../../core/process-identity.js";
import type { BodyOf } from "../../lib/worker-wire/agentives.js";
import { type CollectiveView, foldLedger } from "./fold.js";
import { ledgerDir, ledgerFilesVersion } from "./segment.js";
import { heldLedger, listHostLedgerIds, readLedgerSource } from "./writer-registry.js";

export type ContestIsolation = "enforced" | "unenforced";
type AttemptOutcome = BodyOf<"attempt.end">["outcome"];

interface SandboxIsolationReceipt {
	readonly mode: string;
	readonly backend: string | null;
	readonly available?: boolean | null;
	readonly unconfined?: boolean;
}

const INVALID_LEDGER_CHARS = /[^A-Za-z0-9._-]+/g;

/** Map a session or group identifier to a safe agent ledger id (`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`). */
export function normalizeLedgerId(raw: string): string {
	const cleaned = raw.replace(INVALID_LEDGER_CHARS, "-").replace(/^-+/, "");
	const prefixed = /^[A-Za-z0-9]/.test(cleaned) ? cleaned : `g-${cleaned}`;
	return prefixed.slice(0, 128) || "g-default";
}

const DIRECT_LEDGER_OUTCOMES: ReadonlySet<string> = new Set([
	"succeeded",
	"timed_out",
	"denied_by_policy",
	"spawn_failed",
	"stalled",
	"abandoned",
]);

/** Map a dispatch run outcome string to an agent ledger `attempt.end` outcome. */
export function ledgerOutcomeOf(status: string): AttemptOutcome {
	if (status === "aborted" || status === "cancelled" || status === "canceled") return "canceled";
	return DIRECT_LEDGER_OUTCOMES.has(status) ? (status as AttemptOutcome) : "failed";
}

/**
 * D15: isolation is `enforced` only when every candidate receipt proves an active, non-off, non-unconfined OS sandbox
 * backend. Otherwise it is `unenforced` and must never be described as "sealed".
 */
export function contestIsolationOf(
	receipts: ReadonlyArray<{ readonly sandbox?: SandboxIsolationReceipt | undefined }>,
): ContestIsolation {
	return receipts.length > 0 &&
		receipts.every(
			({ sandbox: sb }) =>
				sb !== undefined &&
				sb.mode !== "off" &&
				sb.backend !== null &&
				sb.backend !== "" &&
				sb.available === true &&
				sb.unconfined !== true,
		)
		? "enforced"
		: "unenforced";
}

/** Shared `winner=...` token for contest boards and `fleet view`. */
export function formatVerdictWinner(verdict: { winner?: string; winnerMember?: number }): string | null {
	return verdict.winner === undefined
		? null
		: `winner=${verdict.winner}${verdict.winnerMember !== undefined ? `.${verdict.winnerMember}` : ""}`;
}

/** Shared `scores=[...]` token for contest boards and `fleet view`. */
export function formatVerdictScores(
	scores: ReadonlyArray<{ member: string; teamMember?: number; value: number }> | undefined,
): string | null {
	if (scores === undefined || scores.length === 0) return null;
	return `scores=[${scores
		.map((entry) => `${entry.member}${entry.teamMember !== undefined ? `.${entry.teamMember}` : ""}:${entry.value}`)
		.join(",")}]`;
}

/**
 * Coordinator-only summary of a contest, council, or review collective. Never sent to candidates, judges, or reviewers.
 * Surfaces `isolation: unenforced` explicitly whenever isolation is unenforced and never calls a collective "sealed".
 */
export function renderCollectiveBoard(
	view: CollectiveView,
	isolationOverride?: ContestIsolation,
	teams: ReadonlyArray<CollectiveView> = [],
): string {
	const isolation = isolationOverride ?? view.policy.isolation;
	const lines: string[] = [
		`collective ${view.id} (${view.policy.form}, audience=${view.policy.audience}, status=${view.status}, isolation=${isolation})`,
	];
	for (const task of view.tasks) {
		lines.push(`  task ${task.id}: ${task.state} (${task.attempts.length} attempts)`);
	}
	const orderedTeams = teams
		.map((team) => ({ team, slot: team.attempts.find((attempt) => attempt.slot !== undefined)?.slot }))
		.sort((left, right) => (left.slot ?? Number.MAX_SAFE_INTEGER) - (right.slot ?? Number.MAX_SAFE_INTEGER));
	for (const { team, slot } of orderedTeams) {
		const label = slot !== undefined ? `slot ${slot} (${team.id}, ` : `${team.id} (`;
		lines.push(`  team ${label}status=${team.status}, members=${team.members.length}, attempts=${team.attempts.length})`);
	}
	for (const barrier of view.barriers) {
		const present = barrier.present.join(", ") || "none";
		const missing =
			barrier.missing.length > 0 ? ` missing=[${barrier.missing.map((m) => `${m.member}:${m.reason}`).join(", ")}]` : "";
		lines.push(`  round ${barrier.round} barrier: present=[${present}]${missing}`);
	}
	for (const verdict of view.verdicts) {
		const parts = [`verdict ${verdict.id}: ${verdict.outcome}`, `cycle=${verdict.cycle}`];
		const winner = formatVerdictWinner(verdict);
		if (winner !== null) parts.push(winner);
		parts.push(`packet=${verdict.packet.slice(0, 12)}`);
		const scores = formatVerdictScores(verdict.scores);
		if (scores !== null) parts.push(scores);
		if (verdict.decisions.length > 0) {
			parts.push(`decisions=[${verdict.decisions.map((d) => d.act).join(",")}]`);
		}
		lines.push(`  ${parts.join(" ")}`);
	}
	if (view.close) {
		lines.push(`  closed: ${view.close.outcome}`);
	}
	return lines.join("\n");
}

export type ContestSettings = Omit<Extract<BodyOf<"contest">, { act: "open" }>, "kind" | "act">;
export type ContestStop = Omit<Extract<BodyOf<"contest">, { act: "stop" }>, "kind" | "act">;
type ContestVote = Omit<Extract<BodyOf<"contest">, { act: "vote" }>, "kind" | "act" | "round">;

/** What a round's coder goes by: a letter, which says nothing of who built what, or whether it has the unit. */
export function seatName({ without }: ContestSettings, round: number, seat: number): string {
	if (without === undefined) return String.fromCharCode(64 + seat);
	// The seats take turns: a local server caches or queues first the requests of the coder that starts first.
	return (round + seat) % 2 === 1 ? "without" : "with";
}

export interface ContestRoundView extends Omit<Extract<BodyOf<"contest">, { act: "round" }>, "kind" | "act"> {
	/** The round's candidates: who they were, what they submitted and how the gates judged it. */
	collective: CollectiveView | undefined;
	vote?: ContestVote;
}

export interface ContestView {
	id: string;
	/** As opened, with the owner and limits of the last resume. */
	settings: ContestSettings;
	/** Finished rounds in order; an interrupted one is absent and is repeated by a resume. */
	rounds: ContestRoundView[];
	/** Every round that opened, in order, an interrupted one's included. */
	collectives: CollectiveView[];
	/** What it had cost at its last recorded round or stop. */
	spentUsd: number;
	/** Each seat's runs as they joined, which the collective of a blind round leaves out; absent before any was read. */
	runs?: { collective: string; member: string; run: string }[];
	/** The operator's last hint to a climb's coders. */
	hint?: string;
	/** Absent while the contest runs, and after its owner died. */
	stop?: ContestStop;
}

/** One contest as its ledger records it, or null when the ledger holds no contest. */
export function readContest(id: string): ContestView | null {
	const { entries } = readLedgerSource(id);
	const collectives = foldLedger(entries).collectives;
	const runs = entries.flatMap(({ collective, body }) =>
		body.kind === "member.join" ? { collective, member: body.member, run: body.run } : [],
	);
	let view: ContestView | null = null;
	for (const { body, collective } of entries) {
		if (body.kind !== "contest") continue;
		if (body.act === "open") {
			const { kind: _kind, act: _act, ...settings } = body;
			view ??= { id, settings, rounds: [], collectives, runs, spentUsd: 0 };
		} else if (view === null) return null;
		else if (body.act === "resume") {
			const { kind: _kind, act: _act, hint, ...changed } = body;
			view.settings = { ...view.settings, ...changed };
			if (hint !== undefined) view.hint = hint;
			delete view.stop;
		} else if (body.act === "round") {
			const { kind: _kind, act: _act, ...round } = body;
			view.spentUsd = round.spentUsd;
			view.rounds.push({ ...round, collective: collectives.find((each) => each.id === collective) });
		} else if (body.act === "vote") {
			const { kind: _kind, act: _act, round, ...vote } = body;
			const voted = view.rounds.find((each) => each.round === round);
			if (voted !== undefined) voted.vote = vote;
		} else {
			const { kind: _kind, act: _act, ...stop } = body;
			view.spentUsd = stop.spentUsd;
			view.stop = stop;
		}
	}
	return view;
}

/** Contests as last read, by the version of their files: a screen asks again and again, and nearly every one is over. */
const contestReads = new Map<string, { version: string; view: ContestView | null }>();

/** Every contest of these forms this process can see; one it writes itself is read from the writer. */
export function readContests(...forms: ContestSettings["form"][]): ContestView[] {
	return listHostLedgerIds().flatMap((id) => {
		if (!forms.some((form) => id.startsWith(`${form}-`))) return [];
		if (heldLedger(id) !== undefined) return readContest(id) ?? [];
		const version = ledgerFilesVersion(ledgerDir(id));
		const last = contestReads.get(id);
		const read = last?.version === version ? last : { version, view: readContest(id) };
		contestReads.set(id, read);
		return read.view ?? [];
	});
}

/** Whether the operator still votes on a round; one that left no change to win has no vote to wait for. */
export function awaitsVote({ settings }: ContestView, { collective, vote }: ContestRoundView): boolean {
	const submissions = collective?.board.submissions ?? [];
	return settings.pick === "vote" && vote === undefined && submissions.some((each) => each.check?.status !== "failed");
}

/** What a view says for the runs {@link blindRuns} makes it leave out. */
export const BLIND_RUNS_NOTE = "an arena's coders are left out until your vote; pancode arena list shows the round";

/**
 * The rounds whose coders nobody may tell apart yet: those that wait for the operator's vote and the one being played.
 * Its owner died with an interrupted round, which never gets a vote, so that one is blind only as long as another waits.
 */
export function blindRounds(view: ContestView): CollectiveView[] {
	const { owner } = view.settings;
	const blind = view.collectives.filter((each) => each.blind);
	const held =
		blind.length > 0 && (view.rounds.some((round) => awaitsVote(view, round)) || ownerState(owner) !== "gone");
	return held ? blind : [];
}

/**
 * The runs of every blind round, and the dispatch groups they ran in: the operator votes without knowing who built
 * what, so no read may name one with its model, time or cost. `history` is the dispatch ledger's rows, read only when a
 * round is blind: a run is among them before its round's ledger names it, and may leave them while it waits.
 */
export function blindRuns(
	history: () => Iterable<{ readonly id: string; readonly gate?: { readonly group: string } | null | undefined }>,
): ReadonlySet<string> {
	const names = new Set<string>();
	for (const view of readContests("arena"))
		for (const { id, policy } of blindRounds(view)) {
			names.add(policy.origin.slice(policy.origin.indexOf(":") + 1));
			for (const { collective, run } of view.runs ?? []) if (collective === id) names.add(run);
		}
	if (names.size > 0) for (const { id, gate } of history()) if (gate && names.has(gate.group)) names.add(id);
	return names;
}
