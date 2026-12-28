// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { ToolNames } from "../../core/tool-names.js";
import type { FinishContractEvidence, ToolCallEvidenceCandidate } from "./finish-contract.js";
import {
	asRecord,
	capabilityEntries,
	pushEvidence,
	stringFromFirst,
	successfulToolResultId,
	turnIdOf,
} from "./finish-entries.js";

/**
 * Successful `tasks` `op="limit"` receipts over the recent window. A receipt is a
 * `tasks` tool_call containing one or more `limit` ops whose tool_result in the
 * same window is not an error, judged by the same `successfulToolResultId` rule
 * the mutation and validation scans use. A call the tool rejected (bad reason,
 * empty scope, or another invalid op in the batch) leaves no receipt, so it
 * cannot settle the contract.
 */
export function collectLimitationEvidence(recent: ReadonlyArray<unknown>): FinishContractEvidence[] {
	const evidence: FinishContractEvidence[] = [];
	const calls = new Map<string, ToolCallEvidenceCandidate[]>();
	const seen = new Set<string>();

	for (const entry of capabilityEntries(recent)) {
		const call = limitationToolCalls(entry);
		if (call !== null) {
			calls.set(call.toolCallId, call.candidates);
			continue;
		}
		const resultId = successfulToolResultId(entry);
		if (resultId === null) continue;
		const candidates = calls.get(resultId);
		if (candidates === undefined) continue;
		calls.delete(resultId);
		const normalized = normalizedResultLimitations(entry, resultId, candidates[0]?.turnId);
		for (const candidate of normalized ?? candidates) {
			const item: FinishContractEvidence = {
				kind: "limitation",
				summary: candidate.command,
				...(candidate.paths ? { paths: candidate.paths } : {}),
			};
			if (candidate.turnId !== undefined) item.turnId = candidate.turnId;
			pushEvidence(evidence, seen, item);
		}
	}

	return evidence;
}

function limitationCandidate(
	item: Record<string, unknown>,
	toolCallId: string,
	turnId: string | null | undefined,
): ToolCallEvidenceCandidate {
	const scope = typeof item.scope === "string" ? item.scope.trim() : "";
	const reason = typeof item.reason === "string" ? item.reason.trim() : "";
	const candidate: ToolCallEvidenceCandidate = {
		toolCallId,
		paths: Array.isArray(item.paths)
			? item.paths.filter((entry): entry is string => typeof entry === "string").map((entry) => entry.trim())
			: [],
		command: `limitation recorded: ${scope.length > 0 ? scope : "unspecified"} (reason=${reason.length > 0 ? reason : "unspecified"})`,
	};
	if (typeof turnId === "string" && turnId.length > 0) candidate.turnId = turnId;
	return candidate;
}

function normalizedResultLimitations(
	entry: unknown,
	toolCallId: string,
	turnId: string | undefined,
): ToolCallEvidenceCandidate[] | null {
	const record = asRecord(entry);
	const payload = asRecord(record?.payload);
	const result = asRecord(payload?.result);
	const details = asRecord(result?.details);
	const admission = asRecord(details?.chainAdmission);
	if (
		details?.notExecuted !== undefined ||
		admission?.unresolved === true ||
		(admission && (admission.outcome !== "ok" || admission.decision !== "allowed"))
	)
		return [];
	if (!Array.isArray(details?.limitations)) return null;
	const records = details.limitations
		.map((item) => asRecord(item))
		.filter((item): item is Record<string, unknown> => item !== null);
	return records.map((item) => limitationCandidate(item, toolCallId, turnId));
}

function limitationToolCalls(entry: unknown): { toolCallId: string; candidates: ToolCallEvidenceCandidate[] } | null {
	const record = asRecord(entry);
	if (record?.kind !== "message" || record.role !== "tool_call") return null;
	const payload = asRecord(record.payload);
	if (payload === null) return null;
	const toolName = stringFromFirst(payload, ["name", "toolName", "tool"]);
	if (toolName !== ToolNames.Tasks) return null;
	const toolCallId = stringFromFirst(payload, ["toolCallId", "tool_call_id", "id"]) ?? turnIdOf(entry);
	if (toolCallId === null) return null;
	const args = asRecord(payload.args ?? payload.arguments ?? payload.input);
	const ops = Array.isArray(args?.ops) ? args.ops : [];
	const turnId = turnIdOf(entry);
	const candidates: ToolCallEvidenceCandidate[] = [];
	for (const rawOp of ops) {
		const op = asRecord(rawOp);
		if (op?.op !== "limit") continue;
		candidates.push(limitationCandidate(op, toolCallId, turnId));
	}
	return candidates.length > 0 ? { toolCallId, candidates } : null;
}
