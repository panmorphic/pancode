// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import path from "node:path";
import type { CallFact } from "../core/call-fact.js";
import { isCallFact } from "../core/call-fact.js";
import type { TurnEnd, TurnEndRunningHandle } from "../core/turn-end.js";
import { selfSentHeading } from "../core/turn-origin.js";
import { isRecord } from "../core/type-guards.js";
import { countNoun } from "../core/views/count-words.js";
import type { SessionEntry } from "../domains/session/index.js";
import { activePath } from "../domains/session/index.js";
import { wrapTextWithAnsi } from "../engine/tui.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { CARD_CALLOUT_MAX_WIDTH, CARD_GUTTER } from "./card.js";
import { GLYPH, type PancodeToken, pancodeTheme, rule } from "./theme/index.js";

const theme = pancodeTheme();
const MAX_ITEMS = 6;
const MAX_QUESTIONS = 3;

export interface AwaySummary {
	readonly turns: number;
	readonly stopped: number;
	readonly files: readonly string[];
	readonly filesUnknown: boolean;
	readonly passedChecks: readonly string[];
	readonly failedChecks: readonly string[];
	readonly failedCheckUnknown: boolean;
	readonly unvalidated: boolean;
	readonly unavailableCheck: boolean;
	readonly noChecksDeclared: boolean;
	readonly missingOutputs: readonly string[];
	readonly questions: readonly string[];
	readonly approvals: readonly string[];
	readonly running: readonly TurnEndRunningHandle[];
}

function isTurnEnd(v: unknown): v is TurnEnd {
	return (
		isRecord(v) &&
		typeof v.id === "string" &&
		isRecord(v.terminal) &&
		typeof v.terminal.kind === "string" &&
		isRecord(v.effects) &&
		typeof v.effects.kind === "string" &&
		isRecord(v.assessment) &&
		Array.isArray(v.assessment.facts) &&
		isRecord(v.outstanding) &&
		Array.isArray(v.outstanding.questions) &&
		Array.isArray(v.outstanding.approvals) &&
		Array.isArray(v.outstanding.handles)
	);
}

function userKind(entry: SessionEntry): "operator" | "away" | "queued" | "other" {
	if (entry.kind !== "message" || entry.role !== "user") return "other";
	const p = isRecord(entry.payload) ? entry.payload : null;
	if (p?.queued === "steer" || p?.queued === "follow-up") return "queued";
	if (p?.synthetic === true) return "other";
	return selfSentHeading(typeof p?.origin === "string" ? p.origin : undefined) === undefined ? "operator" : "away";
}

/**
 * Sum settled self-started turns between the previous operator turn and `operatorTurnId` on its active branch.
 * Reads host-written `TurnEnd` records (plus host `CallFact.check` facts on those turns for check names).
 */
export function readAwaySummary(entries: ReadonlyArray<SessionEntry>, operatorTurnId: string): AwaySummary | null {
	const branch = activePath(entries, operatorTurnId);
	const target = branch.findIndex((e) => e.kind === "message" && e.turnId === operatorTurnId);
	if (target < 0 || userKind(branch[target] as SessionEntry) !== "operator") return null;

	const turnEnds = new Map<string, TurnEnd>();
	for (const e of branch) {
		if (e.kind === "custom" && e.customType === "turnOutcome" && isRecord(e.data)) {
			if (typeof e.data.turnId === "string" && isTurnEnd(e.data.turnEnd)) turnEnds.set(e.data.turnId, e.data.turnEnd);
		}
	}

	let start = 0;
	for (let i = target - 1; i >= 0; i -= 1) {
		if (userKind(branch[i] as SessionEntry) === "operator") {
			start = i + 1;
			break;
		}
	}
	const firstAway = branch.slice(start, target).findIndex((e) => userKind(e) === "away");
	if (firstAway < 0) return null;

	const awayTurns: Array<{ end: TurnEnd; calls: CallFact[] }> = [];
	const seen = new Set<string>();
	let current: { end: TurnEnd; calls: CallFact[] } | null = null;
	for (let i = start + firstAway; i < target; i += 1) {
		const row = branch[i] as SessionEntry;
		if (row.kind !== "message") continue;
		if (row.role === "user") {
			if (userKind(row) === "queued") continue;
			const end = turnEnds.get(row.turnId);
			current = end !== undefined && !seen.has(end.id) ? { end, calls: [] } : null;
			if (current !== null) {
				seen.add(current.end.id);
				awayTurns.push(current);
			}
		} else if (row.role === "tool_result" && current !== null && isRecord(row.payload) && isCallFact(row.payload.fact)) {
			current.calls.push(row.payload.fact);
		}
	}
	if (awayTurns.length === 0) return null;

	const files = new Set<string>();
	const missingOutputs = new Set<string>();
	const questions = new Set<string>();
	const checks = new Map<string, { name: string; passed: boolean }>();
	let filesUnknown = false;
	let stopped = 0;
	let failedCheckUnknown = false;
	let unvalidated = false;
	let unavailableCheck = false;
	let noChecksDeclared = false;

	for (const { end, calls } of awayTurns) {
		if (end.terminal.kind !== "completed") stopped += 1;
		if (end.effects.kind === "unknown") filesUnknown = true;
		if (end.effects.kind !== "none") for (const file of end.effects.paths ?? []) files.add(file);
		let revision = 0;
		const turnChecks = new Map<string, { name: string; passed: boolean }>();
		const observe = (call: CallFact): void => {
			if (call.steps) for (const step of call.steps) observe(step);
			const after = call.revisionAfter ?? call.revision;
			if (after > revision) {
				turnChecks.clear();
				revision = after;
			}
			if (!call.check || call.delivery !== "ran") return;
			if (call.revision < revision && !(call.changes.kind !== "none" && after === revision && call.check.settled)) return;
			if (call.check.settled)
				turnChecks.set(call.check.identity, { name: call.check.name, passed: call.outcome === "passed" });
		};
		for (const call of calls) observe(call);
		let turnFailed = 0;
		for (const [id, entry] of turnChecks) {
			checks.set(id, entry);
			if (!entry.passed) turnFailed += 1;
		}
		const { facts } = end.assessment;
		if (facts.includes("failed_check") && turnFailed === 0) failedCheckUnknown = true;
		if (facts.includes("unvalidated_mutation")) unvalidated = true;
		if (facts.includes("unavailable_check")) unavailableCheck = true;
		if (facts.includes("no_checks_declared")) noChecksDeclared = true;
		for (const missing of end.assessment.missingOutputs ?? []) missingOutputs.add(missing);
		for (const q of end.outstanding.questions) if (q.trim().length > 0) questions.add(q.trim());
	}

	const passedChecks = [...checks.values()].filter((c) => c.passed).map((c) => c.name);
	const failedChecks = [...checks.values()].filter((c) => !c.passed).map((c) => c.name);
	const lastEnd = awayTurns[awayTurns.length - 1]?.end as TurnEnd;
	if (
		passedChecks.length > 0 &&
		failedChecks.length === 0 &&
		!failedCheckUnknown &&
		!lastEnd.assessment.facts.includes("unvalidated_mutation") &&
		awayTurns.at(-1)?.calls.some((call) => call.check?.settled)
	)
		unvalidated = false;

	return {
		turns: awayTurns.length,
		stopped,
		files: [...files],
		filesUnknown,
		passedChecks,
		failedChecks,
		failedCheckUnknown,
		unvalidated,
		unavailableCheck,
		noChecksDeclared,
		missingOutputs: [...missingOutputs],
		questions: [...questions],
		approvals: [...new Set(lastEnd.outstanding.approvals)],
		running: [...lastEnd.outstanding.handles],
	};
}

function displayPath(file: string, cwd: string): string {
	const clean = sanitizeCallTargetText(file);
	if (!path.isAbsolute(clean)) return clean;
	const rel = path.relative(cwd, clean);
	return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : clean;
}

function limitList(items: readonly string[], limit: number): string {
	return items.length <= limit ? items.join(", ") : `${items.slice(0, limit).join(", ")}, +${items.length - limit} more`;
}

function formatChecks(s: AwaySummary, cwd: string): string {
	const parts: string[] = [];
	if (s.passedChecks.length > 0)
		parts.push(`passed: ${limitList(s.passedChecks.map(sanitizeCallTargetText), MAX_ITEMS)}`);
	const failed = [...s.failedChecks.map(sanitizeCallTargetText), ...(s.failedCheckUnknown ? ["unknown"] : [])];
	if (failed.length > 0) parts.push(`failed: ${limitList(failed, MAX_ITEMS)}`);
	if (s.unvalidated) parts.push("unvalidated");
	if (s.unavailableCheck) parts.push("unavailable");
	if (s.missingOutputs.length > 0)
		parts.push(
			`missing outputs: ${limitList(
				s.missingOutputs.map((f) => displayPath(f, cwd)),
				4,
			)}`,
		);
	return parts.length > 0 ? parts.join(` ${GLYPH.sep} `) : s.noChecksDeclared ? "none declared" : "none";
}

function formatWaiting(s: AwaySummary): string {
	const parts: string[] = [];
	if (s.questions.length > 0) parts.push(countNoun(s.questions.length, "question"));
	if (s.approvals.length > 0) parts.push(countNoun(s.approvals.length, "approval"));
	if (s.running.length > 0) {
		const counts = new Map<TurnEndRunningHandle["kind"], number>();
		for (const h of s.running) counts.set(h.kind, (counts.get(h.kind) ?? 0) + 1);
		const detail =
			s.running.length <= 3
				? s.running.map((h) => `${h.kind} ${sanitizeCallTargetText(h.id)}`).join(", ")
				: [...counts].map(([k, n]) => countNoun(n, k, k === "dispatch" ? "dispatches" : `${k}s`)).join(", ");
		parts.push(`${s.running.length} running (${detail})`);
	}
	return parts.length > 0 ? parts.join(` ${GLYPH.sep} `) : "none";
}

/** Render the away summary block as an open transcript island above the operator's answer. */
export function renderAwayBlock(summary: AwaySummary, width: number, cwd = process.cwd()): string[] {
	const shownFiles = summary.files.map((file) => displayPath(file, cwd));
	const filesText =
		shownFiles.length === 0
			? summary.filesUnknown
				? "unknown"
				: "none"
			: `${limitList(shownFiles, MAX_ITEMS)}${summary.filesUnknown ? ", unknown" : ""}`;
	const checksText = formatChecks(summary, cwd);
	const waitingText = formatWaiting(summary);
	const alert = summary.failedChecks.length > 0 || summary.failedCheckUnknown || summary.stopped > 0;
	const token: PancodeToken = alert ? "warning" : "info";
	const turnCount = countNoun(summary.turns, "turn");
	const countText = summary.stopped > 0 ? `${turnCount}, ${summary.stopped} stopped` : turnCount;

	const lines =
		summary.turns === 1
			? [`Files: ${filesText} ${GLYPH.sep} Checks: ${checksText} ${GLYPH.sep} Waiting: ${waitingText}`]
			: [`Files: ${filesText}`, `Checks: ${checksText}`, `Waiting: ${waitingText}`];
	for (const q of summary.questions.slice(0, MAX_QUESTIONS)) lines.push(`  ? ${sanitizeCallTargetText(q)}`);
	if (summary.questions.length > MAX_QUESTIONS) lines.push(`  +${summary.questions.length - MAX_QUESTIONS} more`);

	if (width < 8)
		return wrapTextWithAnsi(
			theme.fg("body", `While you were away (${countText}): ${lines.join(" ")}`),
			Math.max(1, width),
		);
	const islandWidth = Math.min(CARD_CALLOUT_MAX_WIDTH, width);
	const heading = `${theme.fg(token, alert ? GLYPH.warn : GLYPH.info)} ${theme.style("sectionHeading", "While you were away", { bold: true })} ${theme.fg("annotation", `${GLYPH.sep} ${countText}`)}`;
	return [
		rule(theme, islandWidth, { left: heading, leftRaw: true }),
		...lines.flatMap((line) =>
			wrapTextWithAnsi(theme.fg("body", line), islandWidth - CARD_GUTTER.length).map((row) => `${CARD_GUTTER}${row}`),
		),
	];
}
