// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { callFactRowState, isCallFact, nextRevisionFromCallFacts } from "../../core/call-fact.js";
import { unclassifiedAfterLastCheck } from "../../domains/dispatch/run-findings.js";
import { standingDispatchRuns } from "../../domains/safety/observed-checks.js";
import type { RunEffects } from "../../domains/safety/run-effects.js";
import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";

interface HeadlessObserved {
	toolCalls: number;
	refused: number;
	failedWrites?: ReadonlyArray<string>;
	writes: number;
	checks: Array<{ name: string; passed: boolean }>;
	noChecksDeclared?: boolean;
	unvalidated?: boolean;
	unclassifiedAfterLastCheck?: number;
	unclassifiedFailed?: { count: number; commands: string[] };
	completion?: "done" | "partly_done" | "not_done";
}

const NAME_LIMIT = 80;
const NAMES_SHOWN = 3;

function standingChecksFromFacts(entries: ReadonlyArray<unknown>): Array<{ name: string; passed: boolean }> {
	const latest = nextRevisionFromCallFacts(entries);
	const byId = new Map<string, { name: string; passed: boolean }>();
	for (const entry of entries) {
		const row = entry as { kind?: unknown; role?: unknown; payload?: { fact?: unknown } } | null;
		if (row?.kind !== "message" || row.role !== "tool_result" || !isCallFact(row.payload?.fact)) continue;
		const fact = row.payload.fact;
		for (const item of fact.steps ?? [fact]) {
			if (!item.check?.settled || item.delivery !== "ran") continue;
			// A delayed result cannot replace a newer check. A check after its own write judges the new tree.
			if (item.revision !== latest && !(item.changes.kind !== "none" && item.revisionAfter === latest)) continue;
			byId.set(item.check.identity, { name: item.check.name, passed: callFactRowState(item) === "ran" });
		}
	}
	return [...byId.values()];
}

export function observeHeadlessRun(input: {
	entries: ReadonlyArray<unknown>;
	start: number;
	effects: Pick<RunEffects, "unclassifiedAfterLastCheck" | "unclassifiedFailed">;
	toolCalls: number;
	refused: number;
	/** The files a write or edit failed on that nothing wrote since. */
	failedWrites?: ReadonlyArray<string>;
	writes: number;
	/** The run's workspace and `safety.scratchRoots`, for the dispatch run records; absent, none is read. */
	workspaceRoot?: string;
	scratchRoots?: ReadonlyArray<string>;
	/** The run's git helper answer at `workspaceRoot`, from its run-effects recorder. */
	gitHelpers?: boolean;
}): HeadlessObserved {
	const own = input.entries.slice(Math.max(0, input.start));
	const checks = input.toolCalls > 0 ? standingChecksFromFacts(own) : [];
	if (input.toolCalls > 0 && input.workspaceRoot !== undefined)
		for (const run of standingDispatchRuns(
			input.entries,
			input.start,
			input.workspaceRoot,
			input.scratchRoots,
			input.gitHelpers,
		))
			checks.push({ name: run, passed: true });
	// The receipt's own rule: the recorder lists a call only while an outcome stands, so both surfaces count one list (x6-6).
	// A red one is listed regardless and named apart, redacted as the receipt redacts it (x8-2).
	const failedCount = input.effects.unclassifiedFailed?.length ?? 0;
	const failed = unclassifiedAfterLastCheck({
		unclassifiedAfterLastCheck: [...new Set(input.effects.unclassifiedFailed ?? [])],
	});
	const unclassified = (unclassifiedAfterLastCheck(input.effects)?.count ?? 0) - failedCount;
	return {
		toolCalls: input.toolCalls,
		refused: input.refused,
		...(input.failedWrites !== undefined ? { failedWrites: input.failedWrites } : {}),
		writes: input.writes,
		checks,
		...(unclassified > 0 ? { unclassifiedAfterLastCheck: unclassified } : {}),
		...(failed !== null ? { unclassifiedFailed: failed } : {}),
	};
}

function names(list: ReadonlyArray<string>, total = list.length): string {
	const shown = list.slice(0, NAMES_SHOWN).map((name) => {
		const clean = sanitizeCallTargetText(name);
		return clean.length > NAME_LIMIT ? `${clean.slice(0, NAME_LIMIT - 1)}…` : clean;
	});
	const rest = total - shown.length;
	return rest > 0 ? `${shown.join(", ")} and ${rest} more` : shown.join(", ");
}

/** The one stderr line, or null for a run that called no tool and declared no completion. */
export function formatHeadlessObservedLine(observed: HeadlessObserved): string | null {
	if (observed.toolCalls === 0 && observed.completion === undefined) return null;
	const parts = [`${observed.toolCalls} tool call${observed.toolCalls === 1 ? "" : "s"}, ${observed.refused} refused`];
	if (observed.writes > 0) parts.push(`${observed.writes} write${observed.writes === 1 ? "" : "s"}`);
	if (observed.failedWrites?.length) parts.push(`write failed: ${names(observed.failedWrites)}`);
	const passed = observed.checks.filter((check) => check.passed).map((check) => check.name);
	const failed = observed.checks.filter((check) => !check.passed).map((check) => check.name);
	if (passed.length > 0) parts.push(`check${passed.length === 1 ? "" : "s"} passed: ${names(passed)}`);
	if (failed.length > 0) parts.push(`check${failed.length === 1 ? "" : "s"} failed: ${names(failed)}`);
	const red = observed.unclassifiedFailed;
	if (red !== undefined && red.count > 0)
		parts.push(`unclassified command${red.count === 1 ? "" : "s"} failed: ${names(red.commands, red.count)}`);
	const unclassified = observed.unclassifiedAfterLastCheck ?? 0;
	if (unclassified > 0)
		parts.push(`${unclassified} unclassified command${unclassified === 1 ? "" : "s"} ran after a standing check`);
	if (observed.noChecksDeclared) parts.push("no checks declared in the workspace");
	else if (observed.unvalidated) parts.push("missing a passing check for the last change");
	else if (observed.writes > 0 && observed.checks.length === 0) parts.push("no check observed after the last write");
	if (observed.completion !== undefined) parts.push(`completion ${observed.completion}`);
	return `pancode run: observed: ${parts.join(" · ")}`;
}
