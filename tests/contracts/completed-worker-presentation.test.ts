// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { test } from "node:test";
import { readRunResultFacts, runResultWireFacts } from "../../src/domains/dispatch/run-result-facts.js";
import { summarizeTrustStatus } from "../../src/domains/evidence/trust-projection.js";
import { createWorkerProgressFold } from "../../src/domains/telemetry/worker-progress.js";
import { stripTerminalSequences } from "../../src/engine/tui.js";
import { dispatchCardBody } from "../../src/interactive/dispatch-worker-card.js";
import { renderWorkerEntryLines } from "../../src/interactive/renderers/worker-entry.js";
import { transcriptDetail } from "../../src/interactive/transcript-detail.js";
import { type WorkerEntryState, workerRunResultSummary } from "../../src/session-control/worker-stream.js";
import { footerState } from "../harness/footer-fixture.js";
import { fixtureEnvelope, fixtureReceiptDraft } from "../harness/receipt.js";
import { makeScratchHome } from "../harness/scratch-env.js";
import { writeSettledRun } from "../harness/settled-run.js";

async function worker(
	text: string,
	kind: NonNullable<WorkerEntryState["result"]>["contractKind"] = "debugger-report",
): Promise<WorkerEntryState> {
	const envelope = fixtureEnvelope("aa-run");
	const draft = fixtureReceiptDraft(envelope);
	draft.output = { text, truncated: false, state: "final", bytes: Buffer.byteLength(text) };
	draft.quality.resultContract = {
		sourceId: `agent-result-contract:${kind}:1`,
		validatorDigest: "a".repeat(64),
		conformance: "pass",
		quality: "unmeasured",
	};
	const home = makeScratchHome();
	const facts = await writeSettledRun(home.dir, draft)
		.then(() => readRunResultFacts(envelope.id, home.dir))
		.finally(home.cleanup);
	assert.ok(facts?.text);
	return {
		assignmentId: "a",
		runId: "aa-run",
		origin: "agent",
		agentId: "debugger",
		runtime: { kind: "pancode", connectionId: "test", wireModelId: "test" },
		text: facts.text,
		droppedLines: 0,
		tools: [],
		attempts: [],
		pending: false,
		result: workerRunResultSummary(facts),
	};
}

const plain = (rows: readonly string[]) => rows.map(stripTerminalSequences).join("\n");

test("a sealed builder report needs neither optional list to read as words on both worker cards", async () => {
	const text = JSON.stringify({
		summary: "Repaired the panel",
		completion: { state: "partly_done", remaining: ["Check the feed"], limitations: [], unverified: [] },
	});
	const entry = await worker(text, "mutation-report");
	assert.ok(entry.result?.trust && entry.result.contract && entry.result.contractKind);
	assert.equal(runResultWireFacts(entry.runId, entry.result).contractKind, null);
	const [row] = footerState().dispatchRows;
	assert.ok(row);
	const fold = createWorkerProgressFold();
	fold.settle(entry.text, true);
	const progress = fold.snapshot();
	const card = {
		...row,
		progress,
		status: "completed" as const,
		resultContract: { kind: entry.result.contractKind, conformance: entry.result.contract },
	};
	const transcript = plain(renderWorkerEntryLines(entry, 120, { detail: transcriptDetail("detailed") }));
	const board = plain(
		dispatchCardBody({ ...card, trust: summarizeTrustStatus(entry.result.trust) }, 120, undefined, { expanded: true }),
	);
	for (const output of [transcript, board]) {
		assert.match(output, /Repaired the panel/u);
		assert.match(output, /remaining: Check the feed/u);
		assert.doesNotMatch(output, /"summary"|changed nothing/u);
	}
	const cut = plain(
		dispatchCardBody({ ...card, progress: { ...progress, droppedBytes: 1 } }, 120, undefined, { expanded: true }),
	);
	assert.doesNotMatch(cut, /"summary"|Repaired the panel/u);
	assert.match(cut, /\/views dispatch:scout-run/u);
});

test("export retains raw structured fields, source precision and secret redaction", async () => {
	const raw =
		'{"diagnosis":"Investigate","reproduction":"unknown","evidence":[],"number":9007199254740993,"token":"x","context":"API_KEY=fixture-secret"}';
	// The journal redacts at rest. Exercise the renderer with the original live text too.
	const entry = { ...(await worker(raw)), text: raw };
	const output = plain(renderWorkerEntryLines(entry, 120, { unbounded: true }));
	assert.match(output, /"diagnosis"/);
	assert.match(output, /9007199254740993/);
	assert.doesNotMatch(output, /fixture-secret/);
	assert.equal(entry.text, raw);
});
