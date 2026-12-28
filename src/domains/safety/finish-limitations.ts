// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { FinishContractEvidence } from "./finish-contract.js";

/**
 * Build one limitation evidence item from a `limitation` call's arguments once its CallFact settled as passed.
 */
export function limitationEvidenceFromArgs(
	args: Record<string, unknown> | undefined,
	turnId?: string | null,
): FinishContractEvidence {
	const scope = typeof args?.scope === "string" ? args.scope.trim() : "";
	const reason = typeof args?.reason === "string" ? args.reason.trim() : "";
	const paths = Array.isArray(args?.paths)
		? args.paths.filter((item): item is string => typeof item === "string").map((item) => item.trim())
		: [];
	return {
		kind: "limitation",
		summary: `limitation recorded: ${scope.length > 0 ? scope : "unspecified"} (reason=${reason.length > 0 ? reason : "unspecified"})`,
		paths,
		...(turnId !== null && turnId !== undefined ? { turnId } : {}),
	};
}
