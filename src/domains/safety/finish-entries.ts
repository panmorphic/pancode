// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type CallFact, isCallFact } from "../../core/call-fact.js";
import { effectiveToolCall, expandChainMessages } from "../../core/tool-surface.js";
import { asRecord } from "../../core/type-guards.js";
import type { FinishContractEvidence } from "./finish-contract.js";
import { packageScriptRun } from "./validation-check-match.js";

export { asRecord };

/** Recent-window cap (entries since the last user message). */
export const DEFAULT_RECENT_ENTRY_LIMIT = 80;

/** Core pairs each child with its Fact by plan index, not settlement order. */
export function capabilityEntries(recent: ReadonlyArray<unknown>): unknown[] {
	return expandChainMessages(recent).map((entry) => {
		const rec = asRecord(entry);
		const p = rec?.kind === "message" && rec.role === "tool_call" ? asRecord(rec.payload) : null;
		if (!p) return entry;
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

/** A native quality snapshot can narrow evidence, never supply a missing or unsuccessful Fact. */
export function qualityEntries(window: readonly unknown[]): unknown[] {
	return capabilityEntries(window).map((entry) => {
		const row = asRecord(entry);
		if (row?.role !== "tool_result") return entry;
		const fact = callFactOf(entry);
		const payload = asRecord(row.payload);
		const details = asRecord(asRecord(payload?.result)?.details);
		if (details?.op === "chain") return null;
		return fact?.delivery === "ran" &&
			fact.outcome === "passed" &&
			(fact.check?.settled || Array.isArray(details?.limitations))
			? entry
			: { ...row, payload: { ...payload, isError: true } };
	});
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
