// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** A worker's contract report in the words it holds, for every surface that prints a run's answer. */

import { jsonObject } from "../../core/json-payload.js";

export function strings(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((item): item is string => typeof item === "string" && item.trim() !== "")
		: [];
}

export function records(value: unknown): Record<string, unknown>[] {
	return Array.isArray(value)
		? value.filter(
				(item): item is Record<string, unknown> => typeof item === "object" && item !== null && !Array.isArray(item),
			)
		: [];
}

/** The kind of report a run's result contract asked for, when what the worker sent conformed to it. */
export function passedReportKind(
	contract: { sourceId: string; conformance: string } | null | undefined,
): string | undefined {
	return contract?.conformance === "pass" ? contract.sourceId.split(":")[1] : undefined;
}

/**
 * The report a run's final text is the JSON of when the host sealed none: a run that failed after its worker replied
 * keeps no structured report, though its reply conformed to its contract, so its words are read the same way a
 * succeeded run's are (fleet finding 7). Undefined when the text is not that report.
 */
export function contractReportOf(
	text: string,
	kind: string | undefined,
): { kind: string; data: Record<string, unknown> } | undefined {
	if (kind === undefined) return undefined;
	const data = jsonObject(text);
	return data === null ? undefined : { kind, data };
}

/**
 * A sealed report in the words it holds, or `text` as it is when nothing sealed it. `changed: false` leaves out the
 * report's changed paths for a surface that already lists the run's own.
 */
export function sealedReportAnswer(
	text: string,
	structured: { kind: string; data: Record<string, unknown> } | undefined,
	options: { changed?: boolean } = {},
): string {
	if (structured === undefined) return text.trim();
	const data = structured.data;
	const claims = (value: unknown): string[] =>
		records(value).flatMap((finding) => {
			if (typeof finding.claim !== "string") return [];
			const at =
				typeof finding.path === "string" && typeof finding.line === "number"
					? ` (${finding.path}:${finding.line})`
					: typeof finding.evidence === "string"
						? ` (${finding.evidence})`
						: "";
			return [`- ${finding.claim}${at}`];
		});
	const bullets = (value: unknown): string[] => strings(value).map((item) => `- ${item}`);
	let lines: string[];
	switch (structured.kind) {
		case "mutation-report": {
			// A coder's report names what it changed; a person reads that as a line, not as the JSON it sealed.
			const changed = strings(data.mutatedPaths);
			lines = [
				...strings([data.summary]),
				...bullets(data.observations),
				...(changed.length > 0 && options.changed !== false ? [`changed: ${changed.join(", ")}`] : []),
			];
			break;
		}
		case "scout-report":
		case "research-report":
			lines = claims(data.findings);
			break;
		case "world-knowledge-report":
			lines = [...strings(data.synthesis), ...claims(data.facts)];
			break;
		case "provenance-report":
			lines = bullets(data.confirmedFacts);
			break;
		case "oracle-report":
			lines = strings([data.verdict, data.challenge]);
			break;
		default:
			lines = [];
	}
	return lines.length > 0 ? lines.join("\n") : text.trim();
}

/** One prose block of a run's feed: the words of the report it is the JSON of, or the block as it is. */
export function feedProseWords(text: string, kind: string | undefined): string {
	return sealedReportAnswer(text, contractReportOf(text, kind));
}
