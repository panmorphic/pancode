// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { modelBootstrapGenerate, resolveBootstrapRoute } from "../../src/cli/bootstrap-generate.js";
import { type ContextOperation, formatContextOperationResult } from "../../src/core/context-operation.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { runBootstrap } from "../../src/domains/context/bootstrap.js";
import { createContextBundle } from "../../src/domains/context/extension.js";
import type { DispatchContract } from "../../src/domains/dispatch/contract.js";
import type { RunResult } from "../../src/domains/dispatch/types.js";
import { renderContextOperationResult } from "../../src/interactive/renderers/context-operation.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { fixtureEnvelope, fixtureReceiptDraft, measuredSpend } from "../harness/receipt.js";
import { isolatePancodeEnvForTest } from "../harness/scratch-env.js";

async function project(t: TestContext) {
	const { dir } = await isolatePancodeEnvForTest(t, "pancode-context-bootstrap-");
	const cwd = join(dir, "repo");
	mkdirSync(cwd);
	return cwd;
}

function settings(): typeof DEFAULT_SETTINGS {
	return {
		...structuredClone(DEFAULT_SETTINGS),
		connections: [{ id: "local", runtime: "openai", defaultModel: "reader" }],
		routes: { agents: "local/reader:xhigh" },
	};
}

test("context init keeps the agents model but reserves xhigh for an explicit context-bootstrap route", () => {
	const config = settings();
	const inherited = resolveBootstrapRoute(config);
	assert.equal(inherited.model, "reader");
	assert.notEqual(inherited.thinkingLevel, "xhigh");
	const explicit = resolveBootstrapRoute({
		...config,
		routes: { ...config.routes, "context-bootstrap": "local/specialist:xhigh" },
	});
	assert.equal(explicit.model, "specialist");
	assert.equal(explicit.thinkingLevel, "xhigh");
});

test("stale --adopt hints name the model only when the handbook needs generation", async (t) => {
	const cwd = await project(t);
	const source = join(cwd, "AGENTS.md");
	writeFileSync(source, "# Rules\n\n- Keep tests deterministic.\n");
	const { pancodeMdPath } = await runBootstrap({ cwd, adopt: true });
	writeFileSync(source, "# Rules\n\n- Keep tests deterministic and offline.\n");
	const context = dispatchStubContext({ settings: settings() });
	const previous = process.cwd();
	process.chdir(cwd);
	try {
		const { extension, contract } = createContextBundle(context, {});
		await extension.start();
		try {
			const staleHint = () => {
				context.bus.emit("session.started", { at: 1 });
				const hint = contract.startupHints().find(({ text }) => text.includes("--adopt"));
				assert.ok(hint);
				return hint.text;
			};
			assert.doesNotMatch(staleHint(), /\breader\b/);
			unlinkSync(pancodeMdPath);
			const generating = staleHint();
			assert.match(generating, /\bmodel\b/i);
			assert.match(generating, /\breader\b/);
		} finally {
			await extension.stop?.();
		}
	} finally {
		process.chdir(previous);
	}
});

test("context init names the model before dispatch and reports model, time and tokens", async (t) => {
	const cwd = await project(t);
	writeFileSync(join(cwd, "index.ts"), "export const calibration = true;\n");
	const config = settings();
	const context = dispatchStubContext({ settings: config });
	const { contract } = createContextBundle(context, {});
	const progress: string[] = [];
	const receipts: ContextOperation[] = [];
	context.bus.subscribe("context.activity_changed", (event) => {
		if (event.phase === "generate") progress.push(`${event.message} ${event.detail ?? ""}`);
		if (event.operation.outcome) receipts.push(event.operation);
	});
	const starts: string[] = [];
	const dispatch: Pick<DispatchContract, "dispatch" | "abort"> = {
		async dispatch() {
			starts.push(progress.join("\n"));
			const receipt = fixtureReceiptDraft({
				...fixtureEnvelope("handbook-run"),
				wireModelId: "reader",
				spend: measuredSpend({ input: 300, output: 40, cacheRead: 17 }),
			});
			async function* events() {
				const text = JSON.stringify({
					projectName: "Repo",
					identity: "A calibration fixture.",
					invariants: [],
					conventions: [],
					sections: [{ title: "Calibration", body: "Read `index.ts` before changing the calibration entry point." }],
				});
				yield { type: "text_delta", text };
			}
			return { runId: receipt.runId, events: events(), finalPromise: Promise.resolve(receipt as RunResult) };
		},
		abort: () => undefined,
	};
	const generate = modelBootstrapGenerate({
		dispatch: dispatch as DispatchContract,
		route: resolveBootstrapRoute(config),
	});
	const result = await contract.runBootstrap({
		cwd,
		generate: (input) =>
			generate({
				...input,
				// Give the complete generation the fixture dispatch's span, not the test process's runtime.
				reportGeneration: (generation) => input.reportGeneration?.({ ...generation, durationMs: 5000 }),
			}),
	});
	assert.equal(result.telemetry.generation.mode, "model");
	assert.equal(starts.length, 1);
	assert.match(starts[0] ?? "", /\bmodel\b/i);
	assert.match(starts[0] ?? "", /\breader\b/);
	const receipt = receipts[0];
	assert.ok(receipt);
	const card = stripVTControlCharacters(renderContextOperationResult(receipt, 160).join("\n"));
	for (const text of [formatContextOperationResult(receipt), card]) {
		assert.match(text, /\breader\b/);
		assert.match(text, /\b5(?:\.0)?\s*s\b/);
		assert.match(text, /\b(?:357\s+tokens|tokens:?\s+357)\b/i);
	}
});

test("context init assigns checker declarations 2 and 2b to their own invariants exactly once", async (t) => {
	const cwd = await project(t);
	const checks = join(cwd, "tests", "boundaries");
	mkdirSync(checks, { recursive: true });
	writeFileSync(
		join(checks, "check-boundaries.ts"),
		`/**
 *   2. src/worker/** never value-imports src/domains/**
 *      except the provider registry.
 *   2b. The static value-import closure of src/worker/entry.ts contains no
 *      domain bundle.
 */
throw new Error("rule2b: worker loaded a bundle");
throw new Error("rule2: worker imported a domain");
`,
	);
	await runBootstrap({ cwd });
	const handbook = readFileSync(join(cwd, "PANCODE.md"), "utf8");
	assert.equal(handbook.match(/except the provider registry/g)?.length, 1, handbook);
	assert.equal(handbook.match(/contains no domain bundle/g)?.length, 1, handbook);
	assert.match(handbook, /except the provider registry\. Checked as `rule2`/);
	assert.match(handbook, /contains no domain bundle\. Checked as `rule2b`/);
});

test("context init spells PanCode as the project name for @panmorphic/pancode", async (t) => {
	const cwd = await project(t);
	writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "@panmorphic/pancode" }));
	writeFileSync(join(cwd, "README.md"), "# PanCode\n\nA coding agent.\n");
	await runBootstrap({ cwd });
	assert.match(readFileSync(join(cwd, "PANCODE.md"), "utf8"), /^# PanCode$/m);
});

test("context init warns once per project about writing a Git-ignored handbook", async (t) => {
	const root = await project(t);
	for (const name of ["first", "second"]) {
		const cwd = join(root, name);
		mkdirSync(cwd);
		execFileSync("git", ["init", "--quiet"], { cwd });
		writeFileSync(join(cwd, ".gitignore"), "PANCODE.md\n");
		const warnings: string[] = [];
		const io = { stdout: () => {}, stderr: (text: string) => warnings.push(text) };
		const first = await runBootstrap({ cwd, io });
		assert.equal(first.summary.action, "wrote");
		assert.equal(warnings.filter((text) => text.includes("ignored by Git")).length, 1);
		warnings.length = 0;
		const next = await runBootstrap({ cwd, io, rewritePancodeMd: true });
		assert.equal(next.summary.action, "refreshed");
		assert.ok(!warnings.some((text) => text.includes("ignored by Git")));
	}
});
