// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { ToolNames } from "../../core/tool-names.js";
import { effectiveToolCall } from "../../core/tool-surface.js";
import { isRecord } from "../../core/type-guards.js";
import { redactForMemoryRoute } from "../../lib/secrets/memory-route.js";
import { successfulShellReceipt, verifyRunPassed } from "./command-evidence.js";
import type { ObservationSource, ObservationSourceUnit } from "./contract.js";
import { observationDigest } from "./observations.js";
import { memoryTerms } from "./relevance.js";
import { shortText } from "./util.js";

interface Evidence {
	ref: string;
	key: string;
	text: string;
	succeeded: boolean;
}

const indexedTools = new Set<string>([
	ToolNames.Read,
	ToolNames.Grep,
	ToolNames.Find,
	ToolNames.Bash,
	ToolNames.Verify,
]);
const RECALL_UNIT_LIMIT = 512;

function isMemoryId(value: unknown): value is string {
	return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/u.test(value);
}

function excerpt(text: string, limit: number): string {
	// Redact before clipping. A very large result supplies its tool and subject, not a potentially partial secret.
	if (text.length > 16_384) return "";
	return shortText(redactForMemoryRoute(text), limit);
}

function resultText(result: unknown): string {
	if (typeof result === "string") return result;
	if (!isRecord(result)) return "";
	if (Array.isArray(result.content)) {
		const parts = result.content
			.filter(
				(block): block is { type: "text"; text: string } =>
					isRecord(block) && block.type === "text" && typeof block.text === "string",
			)
			.map((block) => block.text);
		if (parts.length > 0) return parts.join("\n");
	}
	return typeof result.text === "string" ? result.text : "";
}

/** Only a closed, single exchange. Prose, parallel calls, chain receipts and unsupported material stay raw. */
export function exchangeEvidence(unit: ObservationSourceUnit): Evidence | null {
	const callId = unit.toolCallIds[0];
	const rows = unit.messages;
	if (!unit.complete || !callId || unit.toolCallIds.length !== 1 || rows.length !== unit.refs.length) return null;
	if (!unit.refs.every(isMemoryId)) return null;
	let call: { name: string; args: unknown } | null = null;
	for (const [i, row] of rows.entries()) {
		const m = row.material;
		if (row.role === "tool_result") {
			const ref = unit.refs[i];
			if (
				!call ||
				i !== rows.length - 1 ||
				m.toolCallId !== callId ||
				ref === undefined ||
				(m.toolName !== undefined && m.toolName !== call.name)
			)
				return null;
			const result = m.result;
			const details = isRecord(result) ? result.details : undefined;
			const { toolName, args } = effectiveToolCall(call.name, call.args, details);
			if (!indexedTools.has(toolName)) return null;
			const subject = args?.command ?? args?.check ?? args?.path ?? args?.pattern;
			const shown = resultText(result);
			const settled = unit.successfulResultRefs.includes(ref);
			const succeeded =
				toolName === ToolNames.Bash
					? successfulShellReceipt(settled, details)
					: toolName === ToolNames.Verify
						? verifyRunPassed(settled, details)
						: settled;
			const judgement = isRecord(details) && isRecord(details.judgement) ? details.judgement : undefined;
			const failed =
				m.outcome === "error" ||
				m.isError === true ||
				(isRecord(result) && result.isError === true) ||
				(isRecord(details) &&
					(details.kind === "error" ||
						details.aborted === true ||
						details.timedOut === true ||
						(typeof details.exitCode === "number" && details.exitCode !== 0) ||
						judgement?.execution === "failed" ||
						judgement?.validation === "failed"));
			const outcome = succeeded ? "succeeded" : failed ? "failed" : "not confirmed successful";
			// Key on model-visible content, not volatile per-call details (elapsedMs, observation budget counters).
			const visibleResult =
				isRecord(result) && (Array.isArray(result.content) || typeof result.text === "string")
					? { content: result.content, text: result.text, isError: result.isError }
					: result;
			return {
				ref,
				succeeded,
				key: observationDigest([call, toolName, visibleResult, m.outcome, m.isError, m.toolName]),
				text: [
					`${toolName}${typeof subject === "string" ? ` ${excerpt(subject, 180)}` : ""}: ${outcome}`,
					excerpt(shown, 220),
				]
					.filter(Boolean)
					.join("; "),
			};
		}
		let next: { name: string; args: unknown };
		if (row.role === "tool_call" && m.toolCallId === callId && typeof m.name === "string") {
			next = { name: m.name, args: m.args };
		} else if (
			row.role === "assistant" &&
			(!m.text || (typeof m.text === "string" && m.text.trim().length === 0)) &&
			Array.isArray(m.content)
		) {
			const blocks = m.content.filter(
				(block: unknown) =>
					!(isRecord(block) && block.type === "text" && typeof block.text === "string" && !block.text.trim()),
			);
			const block: unknown = blocks.length === 1 ? blocks[0] : null;
			if (!isRecord(block) || block.type !== "toolCall" || block.id !== callId || typeof block.name !== "string")
				return null;
			next = { name: block.name, args: block.arguments ?? block.args ?? block.input };
		} else return null;
		if (call && (call.name !== next.name || JSON.stringify(call.args) !== JSON.stringify(next.args))) return null;
		call = next;
	}
	return null;
}

/** Bounded session evidence, never a lesson. A caller supplies only the capacity its primary results left unused. */
export function recallObservationEvidence(
	source: ObservationSource,
	query: string,
	remaining: { entries: number; tokens: number },
) {
	const terms = memoryTerms(query.slice(0, 4096)).slice(0, 64);
	if (
		!terms.length ||
		!Number.isSafeInteger(remaining.entries) ||
		!Number.isSafeInteger(remaining.tokens) ||
		remaining.entries <= 0 ||
		remaining.tokens <= 0
	)
		return [];
	const candidates = [];
	const seen = new Set<string>();
	for (const unit of source.units.slice(-RECALL_UNIT_LIMIT).reverse()) {
		const evidence = exchangeEvidence(unit);
		if (!evidence || seen.has(evidence.text)) continue;
		seen.add(evidence.text);
		const words = new Set(memoryTerms(evidence.text));
		const score = terms.filter((term) => words.has(term)).length;
		if (!score) continue;
		const text = `- [${evidence.ref}] session tool evidence: ${JSON.stringify(evidence.text)}`;
		candidates.push({ source: "observation" as const, sessionId: source.sessionId, ref: evidence.ref, text, score });
	}
	const hits = [];
	let tokens = remaining.tokens;
	for (const hit of candidates.sort((a, b) => b.score - a.score)) {
		const cost = Math.ceil((hit.text.length + 1) / 4);
		if (cost > tokens) continue;
		hits.push(hit);
		tokens -= cost;
		if (hits.length >= remaining.entries) break;
	}
	return hits;
}
