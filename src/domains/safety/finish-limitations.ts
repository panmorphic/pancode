// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { asRecord } from "../../core/type-guards.js";
import type { FinishContractEvidence } from "./finish-contract.js";

/** Only normalized limits from the successful tasks batch count, never the requested ops alone. */
export function limitationEvidence(
	args: Record<string, unknown> | undefined,
	result: unknown,
	turnId?: string | null,
): FinishContractEvidence[] {
	const details = asRecord(asRecord(result)?.details);
	const admission = asRecord(details?.chainAdmission);
	if (
		!Array.isArray(args?.ops) ||
		!args.ops.some((op) => asRecord(op)?.op === "limit") ||
		!Array.isArray(details?.limitations) ||
		details.notExecuted !== undefined ||
		details.unresolved === true ||
		(admission && (admission.unresolved === true || admission.outcome !== "ok" || admission.decision !== "allowed"))
	)
		return [];
	return details.limitations.flatMap((raw): FinishContractEvidence[] => {
		const item = asRecord(raw);
		if (typeof item?.scope !== "string" || !item.scope.trim() || typeof item.reason !== "string" || !item.reason.trim())
			return [];
		const paths = Array.isArray(item.paths)
			? item.paths.filter((p): p is string => typeof p === "string").map((p) => p.trim())
			: [];
		return [
			{
				kind: "limitation",
				summary: `limitation recorded: ${item.scope.trim()} (reason=${item.reason.trim()})`,
				paths,
				...(turnId ? { turnId } : {}),
			},
		];
	});
}
