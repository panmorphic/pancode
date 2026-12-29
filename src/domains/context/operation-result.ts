// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ContextOperationFact } from "../../core/context-operation.js";
import { formatElapsed } from "../../core/format-time.js";
import { GLYPH } from "../../core/glyphs.js";
import { sumFacts } from "../../core/telemetry/pricing.js";
import type { BootstrapGenerationTelemetry, BootstrapRunTelemetry, RunBootstrapResult } from "./bootstrap-types.js";
import type { RunContextClearResult } from "./clear.js";
import type { RunContextRefreshResult } from "./refresh.js";

/** Started bootstrap dispatches in order, deduplicated by reference and excluding never-started attempts. */
export function startedBootstrapRuns(telemetry: BootstrapGenerationTelemetry): BootstrapRunTelemetry[] {
	const source = telemetry.runs ?? (telemetry.run ? [telemetry.run] : []);
	const seen = new Set<BootstrapRunTelemetry>();
	const started: BootstrapRunTelemetry[] = [];
	for (const entry of source) {
		if ((entry.runId === undefined && entry.spend === undefined && entry.wireModelId === undefined) || seen.has(entry)) {
			continue;
		}
		seen.add(entry);
		started.push(entry);
	}
	return started;
}

/** Total measured tokens across every started dispatch; undefined when none started or any run lacked measured usage. */
export function measuredBootstrapTokens(runs: ReadonlyArray<BootstrapRunTelemetry>): number | undefined {
	if (runs.length === 0) return undefined;
	const sum = sumFacts(runs.flatMap((entry) => (entry.spend ? [entry.spend.totalTokens] : [])));
	return sum.coverage.measured === runs.length ? sum.measured : undefined;
}

/**
 * Operator-facing receipt for model-driven bootstrap generation: selected wire model, monotonic generation duration,
 * and total measured tokens across all started dispatches. Undefined when no model dispatch started.
 */
export function bootstrapOperationNotice(result: RunBootstrapResult): string | undefined {
	const generation = result.telemetry.generation;
	const runs = startedBootstrapRuns(generation);
	if (runs.length === 0) return undefined;
	const rawModel = generation.run?.wireModelId ?? [...runs].reverse().find((entry) => entry.wireModelId)?.wireModelId;
	const model = rawModel?.replace(/\s+/gu, " ").trim() || undefined;
	const durationMs =
		generation.durationMs !== undefined && Number.isFinite(generation.durationMs) && generation.durationMs >= 0
			? generation.durationMs
			: undefined;
	const tokens = measuredBootstrapTokens(runs);
	if (!model && durationMs === undefined && tokens === undefined) return undefined;
	const head = model
		? generation.mode === "model"
			? `Model ${model}`
			: `Model ${model} (fallback to ${generation.mode})`
		: generation.mode === "model"
			? "Model"
			: `Model (fallback to ${generation.mode})`;
	const parts = [head];
	if (runs.length > 1) parts.push(`${runs.length} runs`);
	if (durationMs !== undefined) parts.push(formatElapsed(durationMs));
	const tokenLabel =
		tokens !== undefined
			? `${tokens.toLocaleString("en-US")} ${tokens === 1 ? "token" : "tokens"}`
			: "tokens unavailable";
	parts.push(tokenLabel);
	return parts.join(` ${GLYPH.sep} `);
}

export function bootstrapOperationFacts(result: RunBootstrapResult): ContextOperationFact[] {
	const { summary } = result;
	const read = [...new Set([...summary.contextFileNames, ...summary.evidenceFileNames])];
	const facts: ContextOperationFact[] =
		read.length > 0 ? [{ kind: "read", unit: "paths", count: read.length, paths: read }] : [];
	if (Number.isSafeInteger(summary.codewikiEntries) && summary.codewikiEntries >= 0)
		facts.push({ kind: "indexed", unit: "source-files", count: summary.codewikiEntries });
	if (summary.action === "previewed") return facts;
	facts.push({
		kind:
			summary.action === "wrote" || summary.action === "proposed"
				? "created"
				: summary.action === "refreshed"
					? "updated"
					: "preserved",
		unit: "paths",
		count: 1,
		paths: [summary.proposalPath ?? "PANCODE.md"],
	});
	if (summary.action === "proposed") facts.push({ kind: "preserved", unit: "paths", count: 1, paths: ["PANCODE.md"] });
	if (summary.adoption.mode === "adopt")
		facts.push({ kind: "ingested", unit: "rules", count: summary.adoption.importedRuleCount });
	if (summary.adoption.rejectedCount)
		facts.push({ kind: "omitted", unit: "paths", count: summary.adoption.rejectedCount });
	return facts;
}
export function refreshOperationFacts(result: RunContextRefreshResult): ContextOperationFact[] {
	return [
		{ kind: "indexed", unit: "source-files", count: result.codewikiEntries },
		...(result.pancodeMd === "unchanged"
			? [{ kind: "preserved" as const, unit: "paths" as const, count: 1, paths: ["PANCODE.md"] }]
			: []),
	];
}
export function clearOperationFacts(result: RunContextClearResult): ContextOperationFact[] {
	return [
		{ kind: "removed", unit: "paths", count: result.removed.length, paths: result.removed },
		...(result.preservedExisting
			? [
					{
						kind: "preserved" as const,
						unit: "paths" as const,
						count: result.preservedExisting.length,
						paths: result.preservedExisting,
					},
				]
			: []),
	];
}

/** Cancellation can stop a later phase after an earlier transaction committed. */
export class ContextOperationAbortError extends Error {
	override readonly name = "AbortError";
	constructor(
		message: string,
		readonly facts: readonly ContextOperationFact[],
	) {
		super(message);
	}
}
