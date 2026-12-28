// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type CallFact, isCallFact } from "../../core/call-fact.js";
import { ToolNames } from "../../core/tool-names.js";
import { effectiveToolCall, expandChainMessages } from "../../core/tool-surface.js";
import { asRecord } from "../../core/type-guards.js";
import type { FinishContractEvidence } from "./finish-contract.js";
import { packageScriptRun } from "./validation-check-match.js";

export { asRecord };

/** Recent-window cap (entries since the last user message). */
export const DEFAULT_RECENT_ENTRY_LIMIT = 80;

/** Match each settled step id of a gateway chain to its plan-order CallFact in `outerFact.steps`. */
export function pairChainStepFacts(
	outerFact: CallFact | undefined,
	details: Record<string, unknown> | null,
	outerArgs?: Record<string, unknown> | null,
): Map<string, CallFact> {
	const mapped = new Map<string, CallFact>();
	const stepFacts = outerFact?.steps;
	if (!Array.isArray(stepFacts) || !stepFacts.length || !details) return mapped;
	const settled = Array.isArray(details.steps)
		? details.steps.map((r) => asRecord(r)?.id).filter((id): id is string => typeof id === "string")
		: [];
	const pending = Array.isArray(details.pending)
		? details.pending.filter((id): id is string => typeof id === "string")
		: [];
	const planned = Array.isArray(outerArgs?.steps) ? outerArgs.steps : null;
	if (pending.length > 0 && planned?.length === stepFacts.length) {
		for (let i = 0, s = 0, p = 0; i < planned.length; i += 1) {
			const rawId = asRecord(planned[i])?.id;
			const id = typeof rawId === "string" ? rawId.trim() : typeof rawId === "number" ? String(rawId) : null;
			const pend = pending[p];
			if (id !== null ? pend === id : pend === `s${i + 1}` || pend?.startsWith(`s${i + 1}_`)) p += 1;
			else if (settled[s] !== undefined && stepFacts[i] !== undefined)
				mapped.set(settled[s++] as string, stepFacts[i] as CallFact);
		}
		return mapped;
	}
	for (let i = 0; i < settled.length && i < stepFacts.length; i += 1)
		mapped.set(settled[i] as string, stepFacts[i] as CallFact);
	return mapped;
}

/** Unwrap gateway `op=call` to its capability and attach plan-order step Facts to expanded `op=chain` children. */
export function capabilityEntries(recent: ReadonlyArray<unknown>): unknown[] {
	const chainArgs = new Map<string, Record<string, unknown>>();
	const stepFacts = new Map<string, CallFact>();
	for (const entry of recent) {
		const rec = asRecord(entry);
		const p = rec?.kind === "message" ? asRecord(rec.payload) : null;
		if (!p) continue;
		const id = stringFromFirst(p, ["toolCallId", "tool_call_id", "id"]);
		if (rec?.role === "tool_call" && id) {
			const args = asRecord(p.args ?? p.arguments ?? p.input);
			if (stringFromFirst(p, ["name", "toolName", "tool"]) === ToolNames.Gateway && args?.op === "chain")
				chainArgs.set(id, args);
		} else if (rec?.role === "tool_result" && p.toolName === ToolNames.Gateway && isCallFact(p.fact) && p.fact.steps) {
			const details = asRecord(asRecord(p.result)?.details);
			if (details?.op !== "chain") continue;
			const parentId = String(p.toolCallId ?? rec.turnId);
			for (const [stepId, fact] of pairChainStepFacts(p.fact, details, chainArgs.get(parentId)))
				stepFacts.set(`${parentId}:${stepId}`, fact);
		}
	}
	return expandChainMessages(recent).map((entry) => {
		const rec = asRecord(entry);
		const p = rec?.kind === "message" ? asRecord(rec.payload) : null;
		if (!p) return entry;
		if (rec?.role === "tool_result" && p.fact === undefined) {
			const id = stringFromFirst(p, ["toolCallId", "tool_call_id", "id"]);
			const fact = id ? stepFacts.get(id) : undefined;
			return fact ? { ...rec, payload: { ...p, fact } } : entry;
		}
		if (rec?.role !== "tool_call") return entry;
		const recorded = stringFromFirst(p, ["name", "toolName", "tool"]);
		if (!recorded) return entry;
		const call = effectiveToolCall(recorded, p.args ?? p.arguments ?? p.input);
		return call.viaGateway ? { ...rec, payload: { ...p, name: call.toolName, args: call.args ?? {} } } : entry;
	});
}

export function recentEntries(
	entries: ReadonlyArray<unknown>,
	assistantTurnId: string | null,
	recentEntryLimit: number,
	startTurnId?: string,
): ReadonlyArray<unknown> {
	const limit =
		Number.isFinite(recentEntryLimit) && recentEntryLimit > 0 ? Math.floor(recentEntryLimit) : DEFAULT_RECENT_ENTRY_LIMIT;
	const endIdx = assistantTurnId === null ? -1 : entries.findIndex((e) => turnIdOf(e) === assistantTurnId);
	const end = endIdx >= 0 ? endIdx : entries.length;
	const startIdx = startTurnId === undefined ? -1 : entries.findIndex((e, i) => i < end && turnIdOf(e) === startTurnId);
	if (startIdx >= 0 && isUserMessageEntry(entries[startIdx])) return entries.slice(startIdx + 1, end);
	const start = Math.max(0, end - limit);
	for (let i = end - 1; i >= start; i -= 1) if (isUserMessageEntry(entries[i])) return entries.slice(i + 1, end);
	return entries.slice(start, end);
}

/** Host-authored CallFact on a tool_result row, or null when absent/invalid (unknown, never passed). */
export function callFactOf(entry: unknown): CallFact | null {
	const rec = asRecord(entry);
	const p = rec?.kind === "message" && rec.role === "tool_result" ? asRecord(rec.payload) : null;
	return p && isCallFact(p.fact) ? p.fact : null;
}

function factResultId(entry: unknown, ok: (fact: CallFact) => boolean): string | null {
	const fact = callFactOf(entry);
	if (!fact || !ok(fact)) return null;
	const p = asRecord(asRecord(entry)?.payload);
	return p ? stringFromFirst(p, ["toolCallId", "tool_call_id", "id"]) : null;
}

export function passedFactResultId(entry: unknown): string | null {
	return factResultId(entry, (f) => f.delivery === "ran" && f.outcome === "passed");
}

export function failedFactResultId(entry: unknown): string | null {
	return factResultId(entry, (f) => f.delivery === "ran" && f.outcome !== "passed" && f.outcome !== "none");
}

export function pushEvidence(
	evidence: FinishContractEvidence[],
	seen: Set<string>,
	item: FinishContractEvidence,
): void {
	const key = JSON.stringify(item);
	if (seen.has(key)) return;
	seen.add(key);
	evidence.push(item);
}

const DELETION_CLAUSE_SPLIT = /[.;\n]|\b(?:then|but)\b/iu;
const DELETION_VERB = /\b(?:delete|remove|rm|drop|get\s+rid\s+of)\b/iu;
const DELETION_NEGATION = /\b(?:do\s+not|don['’]t|never|without)\s+(?:delete|remove|drop)\b/iu;

export function operatorRequestedDeletion(path: string, request: string | null): boolean {
	if (request === null) return false;
	const trimmed = path.replace(/^\.\//u, "").replace(/\/+$/u, "");
	const leaf = trimmed.split("/").pop() ?? "";
	if (!leaf) return false;
	const esc = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
	const names = new RegExp(`(?:^|[\\s\`'"(/])(?:${esc(trimmed)}|${esc(leaf)})(?:$|[\\s\`'",;:)/])`, "u");
	return request
		.split(DELETION_CLAUSE_SPLIT)
		.some((c) => DELETION_VERB.test(c) && !DELETION_NEGATION.test(c) && names.test(c));
}

export function latestUserText(entries: ReadonlyArray<unknown>, assistantTurnId: string | null): string | null {
	const endIdx = assistantTurnId === null ? -1 : entries.findIndex((e) => turnIdOf(e) === assistantTurnId);
	for (let i = (endIdx >= 0 ? endIdx : entries.length) - 1; i >= 0; i -= 1) {
		if (!isUserMessageEntry(entries[i])) continue;
		const p = asRecord(asRecord(entries[i])?.payload);
		const raw = p?.text ?? p?.content;
		if (typeof raw === "string") return raw;
		if (Array.isArray(raw))
			return raw
				.map((part) => (typeof asRecord(part)?.text === "string" ? (asRecord(part)?.text as string) : ""))
				.join("\n");
		return null;
	}
	return null;
}

function isUserMessageEntry(entry: unknown): boolean {
	const rec = asRecord(entry);
	return rec?.kind === "message" && rec.role === "user" && asRecord(rec.payload)?.synthetic !== true;
}

export function turnIdOf(entry: unknown): string | null {
	const id = asRecord(entry)?.turnId;
	return typeof id === "string" ? id : null;
}

export function stringFromFirst(record: Record<string, unknown>, keys: ReadonlyArray<string>): string | null {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string" && value.length > 0) return value;
	}
	return null;
}

export function packageScriptId(command: string): string | undefined {
	const [executable = "", ...args] = /^[\w .:=-]+$/u.test(command) ? command.split(" ") : [];
	const run = packageScriptRun(executable, args);
	return run?.selectors.length === 0 && run.forwarded.length === 0
		? /^[a-z0-9][a-z0-9._:-]*$/u.exec(run.script)?.[0]
		: undefined;
}

export function validationCheckId(command: string): string | undefined {
	return packageScriptId(command) ?? /^verify ([a-z0-9][a-z0-9._:-]*)$/.exec(command)?.[1];
}
