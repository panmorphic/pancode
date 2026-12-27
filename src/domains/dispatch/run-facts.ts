// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** What a run's durable records say about it, beside the story its feed tells: read once here for every run viewer. */

import { readSettings } from "../../core/config.js";
import { GLYPH } from "../../core/glyphs.js";
import type { RunTelemetryV1 } from "../../core/telemetry/dto.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { formatTrustSummaryLine, readRunGateIndex, readRunTrust } from "../evidence/index.js";
import {
	loadRunCallsTelemetrySource,
	readRunRecord,
	runAggregateModel,
	runCallsReport,
	runTelemetry,
	type SettledRunRecord,
} from "../telemetry/index.js";
import { runStateWord } from "./fleet-root-record.js";
import { compromisedSuccess } from "./gate-verdict.js";
import { passedReportKind } from "./report-words.js";
import type { RunStory } from "./run-feed-fold.js";
import { callReportedModelLabel, responseModelIdWords } from "./run-upstream.js";
import type { RunEnvelope } from "./types.js";

export interface RunFacts {
	run: RunEnvelope;
	/** `orphaned` once the PanCode that ran it is gone without ending it. */
	phase: string;
	/** Nothing more will happen: the run ended, or its owner is gone. */
	ended: boolean;
	telemetry: RunTelemetryV1;
	/** The run record's trust line, or the reason there is not one. */
	evidence: string;
	sealFailed: boolean;
	/** Present only when the run settled under a seal that verifies. */
	record?: SettledRunRecord;
	/** The reported models of the run's own calls, read when its seal carries no upstream observation. */
	callModels: string | null;
	/** The session model an ACP delegation's reported usage names, from its run journal. */
	sessionModel: string | null;
	/** The requested model next to what the provider reported, for a run whose seal verifies. */
	modelWords?: string;
	/** The report kind the run's sealed contract passed, which its feed can hold as JSON. */
	reportKind?: string;
	/** A succeeded run whose assurance is compromised: `run --agent` exits 1 on it with this cause and message. */
	gate?: { exitCode: 1; cause: "verdict_failed"; verdict: string | null; failedChecks: string[]; message: string };
}

/**
 * Read the run's record and reduce it to one status line in the shared trust vocabulary. Nothing from a record whose
 * seal does not verify reaches the line beyond the reason it could not be trusted (#434).
 */
function readEvidence(run: RunEnvelope, stateDir: string): Pick<RunFacts, "evidence" | "sealFailed" | "record"> {
	const plain = (evidence: string, sealFailed = false) => ({ evidence, sealFailed });
	let record: RunTelemetryV1 | null;
	try {
		record = readRunRecord(stateDir, run.id);
	} catch (error) {
		return plain(`run record unavailable: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (record?.settled == null) {
		if (run.endedAt !== null) return plain("run record unavailable; it never settled");
		return plain(
			runStateWord(run) === "orphaned"
				? "run not settled; the PanCode that ran it is gone"
				: "run pending; it has not settled",
		);
	}
	// The same reader `evidence inspect` uses, so the two surfaces cannot disagree on a run's trust (bt-20).
	const { integrity, trust } = readRunTrust(record, readRunGateIndex(stateDir)(run.id));
	if (integrity.state === "failed")
		return plain(`RUN SEAL FAILED: ${integrity.reason}; its settled facts are untrusted`, true);
	if (integrity.state === "unsealed")
		return plain(`run record unsealed: ${integrity.reason}; its settled facts are not yet vouched for`);
	return { ...plain(formatTrustSummaryLine(trust)), record: record as SettledRunRecord };
}

/** The facts only a verified seal vouches for. */
function settledFacts(
	record: SettledRunRecord,
	callModels: string | null,
	sessionModel: string | null,
): Pick<RunFacts, "modelWords" | "reportKind" | "gate"> {
	const { settled } = record;
	// An ACP delegation's route names the agent; the model its session ran is the one its reported usage names.
	const model = sessionModel ?? settled.route.wireModelId;
	const reported = responseModelIdWords(settled.upstream.responseModelIds ?? callModels, model);
	const reportKind = passedReportKind(settled.quality?.resultContract);
	// The helper `run --agent` reads its receipt with, so the exit and cause it gives and this agree (fleet finding 13).
	const gate = compromisedSuccess({
		exitCode: settled.exitCode,
		verdict: settled.verdict ?? null,
		quality: settled.quality,
		output: record.result?.state === "resolved" ? record.result.value.output : null,
	});
	return {
		modelWords: `requested ${model} ${GLYPH.sep} ${reported?.text ?? "no provider response recorded"}`,
		...(reportKind !== undefined ? { reportKind } : {}),
		...(gate !== null ? { gate: { exitCode: 1, cause: "verdict_failed", ...gate } } : {}),
	};
}

export function loadRunFacts(run: RunEnvelope, now: Date = new Date()): RunFacts {
	const stateDir = pancodeStateDir();
	const evidence = readEvidence(run, stateDir);
	const { record } = evidence;
	// A main run's calls settle in its session journal; the run reads them with its seal, as `telemetry calls --run` does.
	const source = loadRunCallsTelemetrySource(stateDir, run.id);
	const callModels =
		record !== undefined && record.settled.upstream.responseModelIds === null
			? callReportedModelLabel(
					runCallsReport(run.id, source)
						.calls.filter((call) => call.disposition !== "never_sent" && call.disposition !== "incomplete")
						.map(({ connection: { reportedModel } }) =>
							reportedModel.fact.kind === "measured" ? String(reportedModel.fact.value) : null,
						),
				)
			: null;
	const sessionModel = runAggregateModel(run.id, source);
	const phase = runStateWord(run);
	return {
		run,
		phase,
		ended: run.endedAt !== null || phase === "orphaned",
		telemetry: runTelemetry(run.id, source, { now }),
		...evidence,
		callModels,
		sessionModel,
		...(record !== undefined ? settledFacts(record, callModels, sessionModel) : {}),
	};
}

/** Why a run has no feed file, in the words every viewer prints. */
export function missingFeedReason(run: RunEnvelope): string {
	// A main run streams to its session, not to a run feed; its transcript is the session's (fleet finding 3).
	if (run.agentId === "main-agent" && run.sessionId != null)
		return `a main run records no display feed; its turns are in its session: pancode session show ${run.sessionId} --transcript`;
	try {
		if (!readSettings().fleet.history.journal)
			return "event journaling is currently disabled (fleet.history.journal=false); enable it to record future runs.";
	} catch {
		// A settings read failure cannot establish why a historical file is missing.
	}
	return "the feed file is missing; this run's recording settings and any later removal are not recorded.";
}

/** How the run ended: the feed's last row, which lands first, else the ledger's; `words` says it in one line. */
export function runOutcome(
	facts: Pick<RunFacts, "run" | "phase">,
	terminal: RunStory["terminal"],
): { outcome: string | null; detail: string | null; words: string } {
	const outcome = terminal?.outcome ?? facts.run.outcome ?? null;
	const detail = terminal?.detail ?? facts.run.outcomeDetail ?? null;
	const unknown =
		facts.run.endedAt !== null ? "terminal, outcome not recorded" : facts.phase === "orphaned" ? "orphaned" : "running";
	return { outcome, detail, words: outcome === null ? unknown : detail ? `${outcome} (${detail})` : outcome };
}
