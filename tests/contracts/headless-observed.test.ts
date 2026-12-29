// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { formatHeadlessObservedLine, observeHeadlessRun } from "../../src/cli/modes/headless-observed.js";
import { runHeadlessMainAgent } from "../../src/cli/modes/print.js";
import { callFactsIn, standingCallChecks } from "../../src/core/call-fact.js";
import type { WithheldChecks } from "../../src/core/telemetry/run-schemas.js";
import { mergeGateVerdict } from "../../src/domains/dispatch/merge-gate.js";
import { typedValidationFactsFromCallFacts, verifyCallStart } from "../../src/domains/dispatch/run-findings.js";
import type { RunEnvelope } from "../../src/domains/dispatch/types.js";
import { inspectRunEvidence } from "../../src/domains/evidence/run-evidence.js";
import { formatTrustSummary } from "../../src/domains/evidence/trust-projection.js";
import { composeTrustStatus } from "../../src/domains/evidence/trust-status.js";
import { createCallFactProducer } from "../../src/domains/safety/call-fact-producer.js";
import { createStandingChecks, standingChecks, standingChecksFrom } from "../../src/domains/safety/observed-checks.js";
import { createRunEffectsRecorder } from "../../src/domains/safety/run-effects.js";
import { fixtureEnvelope, fixtureReceiptDraft } from "../harness/receipt.js";
import { readRunJournal } from "../harness/run-journal.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";
import { writeSettledRun } from "../harness/settled-run.js";

const root = process.cwd();
const trustStatus = composeTrustStatus({
	artifactIntegrity: {
		state: "verified",
		source: { kind: "run_seal", id: "r1" },
		authority: { kind: "pancode", id: "receipt-integrity" },
		artifacts: [],
	},
	validationGrounding: {
		state: "validated",
		source: { kind: "run_record", id: "r1" },
		authority: { kind: "validator", id: "result-quality" },
		artifacts: [],
	},
});
const call = (id: string, name: string, args: object): object => ({
	kind: "message",
	role: "tool_call",
	timestamp: "t",
	payload: { toolCallId: id, name, args },
});
const result = (id: string, exitCode: number, fact?: object): object => ({
	kind: "message",
	role: "tool_result",
	timestamp: "t",
	payload: {
		toolCallId: id,
		fact,
		outcome: exitCode === 0 ? "ok" : "error",
		isError: exitCode !== 0,
		result: { details: { exitCode } },
	},
});
function stampFacts(entries: ReadonlyArray<object>, cwd = root): object[] {
	const producer = createCallFactProducer({ cwd });
	const pending = new Map<string, { name: string; args: Record<string, unknown> }>();
	return entries.map((entry) => {
		const rec = entry as { kind?: unknown; role?: unknown; payload?: Record<string, unknown> };
		if (rec.kind !== "message" || !rec.payload) return entry;
		const id = String(rec.payload.toolCallId ?? "");
		if (rec.role === "tool_call") {
			pending.set(id, {
				name: String(rec.payload.name ?? ""),
				args: (rec.payload.args as Record<string, unknown>) ?? {},
			});
			return entry;
		}
		if (rec.role !== "tool_result" || rec.payload.fact !== undefined) return entry;
		const started = pending.get(id);
		pending.delete(id);
		if (!started) return entry;
		const isErr = rec.payload.isError === true || rec.payload.outcome === "error";
		const verdictOutcome = rec.payload.outcome === "blocked" ? "blocked" : isErr ? "error" : "ok";
		const rawRes = (rec.payload.result as { kind?: "ok" | "error"; details?: Record<string, unknown> } | undefined) ?? {};
		const fact = producer.settle(producer.start(started.name, started.args), {
			toolCallId: id,
			tool: started.name,
			args: started.args,
			verdictOutcome,
			result: { kind: rawRes.kind ?? (isErr ? "error" : "ok"), ...(rawRes.details ? { details: rawRes.details } : {}) },
		});
		return { ...rec, payload: { ...rec.payload, fact } };
	});
}
const edit = [call("e1", "edit", { path: "src/a.py", edits: [] }), result("e1", 0)];
const failingCheck = [call("b1", "bash", { command: "python3 -B -m unittest discover -v" }), result("b1", 1)];

test("standingChecksFrom keeps a failing check after a write and lets a later pass replace it", () => {
	const failed = standingChecksFrom(stampFacts([{ kind: "earlier" }, ...edit, ...failingCheck]), 1, root);
	strictEqual(failed.length, 1);
	strictEqual(failed[0]?.passed, false);
	const passing = [call("b2", "bash", { command: "python3 -B -m unittest discover -v" }), result("b2", 0)];
	const fixed = standingChecksFrom(stampFacts([...edit, ...failingCheck, ...passing]), 0, root);
	deepStrictEqual(
		fixed.map((check) => [check.name, check.passed]),
		[[failed[0]?.name, true]],
	);
});

test("overlapping task windows answer independently from the same CallFacts (x6-7)", () => {
	const ledger = (t1: string, t2: string): object => ({
		kind: "taskLedger",
		boardId: "b",
		subgoals: [
			{ id: "t1", status: t1 },
			{ id: "t2", status: t2 },
		],
	});
	// t1 ran a check before t2 opened. Both see the same later check.
	const entries = stampFacts([
		{ kind: "message", role: "user", turnId: "u1", payload: {} },
		ledger("active", "pending"),
		call("b0", "bash", { command: "npm test" }),
		result("b0", 0),
		ledger("active", "active"),
		call("c1", "bash", { command: "npx tsc --noEmit" }),
		result("c1", 0),
	]);
	const replay = createStandingChecks();
	for (const task of ["t1", "t2", "t1"])
		deepStrictEqual(replay(entries, "b", task, root), standingChecks(entries, "b", task, root), task);
	deepStrictEqual(
		standingChecks(entries, "b", "t1", root).map((check) => check.name),
		["npm test", "npx tsc --noEmit"],
	);
	deepStrictEqual(
		standingChecks(entries, "b", "t2", root).map((check) => check.name),
		["npx tsc --noEmit"],
	);
});

test("the observed line omits a run with no tool calls and names a write with no check after it", () => {
	strictEqual(formatHeadlessObservedLine({ toolCalls: 0, refused: 0, writes: 0, checks: [] }), null);
	strictEqual(
		formatHeadlessObservedLine({ toolCalls: 2, refused: 1, writes: 1, checks: [] }),
		"pancode run: observed: 2 tool calls, 1 refused · 1 write · no check observed after the last write",
	);
	// An unclassified call after the last check is named beside the standing check, which it leaves in place.
	const pytest = { command: "pytest" };
	const producer = createCallFactProducer({ cwd: root });
	const failed = producer.settle(producer.start("bash", pytest), {
		tool: "bash",
		args: pytest,
		verdictOutcome: "error",
	});
	const after = observeHeadlessRun({
		entries: [...edit, call("b1", "bash", pytest), result("b1", 1, failed)],
		start: 0,
		effects: {
			unclassifiedAfterLastCheck: ["node codemod.mjs"],
		},
		toolCalls: 3,
		refused: 0,
		writes: 1,
	});
	strictEqual(after.unclassifiedAfterLastCheck, 1);
	// A passing dispatch run record stands on the line as on the task board, until a later write retires it (bt-verify7a).
	const dispatched = [
		call("d1", "dispatch", { agent: "coder", task: "fix it" }),
		{
			kind: "message",
			role: "tool_result",
			timestamp: "t",
			payload: {
				toolCallId: "d1",
				outcome: "ok",
				isError: false,
				result: { details: { exitCode: 0, runId: "r1", agentId: "coder", trustStatus } },
			},
		},
	];
	const observe = (entries: object[]) =>
		observeHeadlessRun({
			entries: stampFacts(entries),
			start: 0,
			effects: {},
			toolCalls: 2,
			refused: 0,
			writes: 1,
			workspaceRoot: root,
		}).checks;
	deepStrictEqual(observe([...edit, ...dispatched]), [{ name: "run r1 agent coder", passed: true }]);
	deepStrictEqual(observe([...dispatched, ...edit]), []);
	match(
		formatHeadlessObservedLine(after) ?? "",
		/ · check failed: pytest · 1 unclassified command ran after a standing check$/,
	);
	// A red unclassified command is named on the line even with no check standing (x8-2).
	const red = observeHeadlessRun({
		entries: [],
		start: 0,
		effects: {
			unclassifiedAfterLastCheck: ["node e2e.mjs"],
			unclassifiedFailed: ["node e2e.mjs"],
		},
		toolCalls: 1,
		refused: 0,
		writes: 0,
	});
	strictEqual(
		formatHeadlessObservedLine(red),
		"pancode run: observed: 1 tool call, 0 refused · unclassified command failed: node e2e.mjs",
	);
});

type StubCall = readonly [string, string, string, "ok" | "error" | "blocked", Record<string, unknown>?];
const WROTE_THEN_FAILED_CHECK: ReadonlyArray<StubCall> = [
	["e1", "edit", "write", "ok", { path: "src/a.py", edits: [] }],
	["b1", "bash", "execute", "error", { command: "python3 -B -m unittest discover -v" }],
];

async function headlessRun(
	mode: "text" | "json",
	calls: ReadonlyArray<StubCall> = WROTE_THEN_FAILED_CHECK,
	snapshot: object | null = null,
	sessionEntries?: ReadonlyArray<object>,
	workers?: { runs: RunEnvelope[]; afterCall?: (id: string) => void; verify?: string[] },
	prompt = "fix it",
): Promise<{ code: number; stdout: string; stderr: string }> {
	const entries: object[] = [{ kind: "message", role: "user", payload: {} }];
	const producer = createCallFactProducer({ cwd: process.cwd() });
	let rootRunId = "";
	let handler: (event: unknown) => void = () => {};
	const answer = {
		role: "assistant",
		stopReason: "stop",
		content: [{ type: "text", text: "Done with the fix." }],
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
	};
	const stub: Record<string, unknown> = {
		onEvent: (next: (event: unknown) => void) => {
			handler = next;
			return () => {};
		},
		getSessionId: () => null,
		submit: async (_prompt: string, options: { hostRun: { runId: string } }) => {
			rootRunId = options.hostRun.runId;
			handler({ type: "agent_start" });
			for (const [id, tool, actionClass, outcome, args = {}] of calls) {
				handler({ type: "tool_execution_start", toolCallId: id, toolName: tool, args });
				const token = outcome === "blocked" ? undefined : producer.start(tool, args);
				const shellResult =
					tool === "bash" && outcome !== "blocked"
						? { kind: outcome, details: { exitCode: outcome === "ok" ? 0 : 1 } }
						: undefined;
				const payload = {
					toolCallId: id,
					toolName: tool,
					actionClass,
					outcome,
					isError: outcome !== "ok",
					fact: producer.settle(token, {
						toolCallId: id,
						tool,
						args,
						verdictOutcome: outcome,
						...(shellResult ? { result: shellResult } : {}),
					}),
					result: shellResult ?? {},
				};
				handler({ type: "tool_execution_end", ...payload });
				workers?.afterCall?.(id);
				if (!sessionEntries)
					entries.push(call(id, tool, args), { kind: "message", role: "tool_result", timestamp: "t", payload });
			}
			if (sessionEntries) entries.push(...stampFacts(sessionEntries, process.cwd()));
			handler({ type: "message_end", message: answer });
			handler({ type: "agent_end", messages: [answer] });
		},
		whenIdle: async () => {},
		lastRunSnapshot: () => snapshot,
		isStreaming: () => false,
	};
	const chat = new Proxy(stub, { get: (target, key) => (key in target ? target[key as string] : undefined) });
	const out: string[] = [];
	const err: string[] = [];
	const write = process.stdout.write;
	const writeError = process.stderr.write;
	process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
		// The test runner reports to its parent over stdout in binary frames; a run that seals a receipt is slow enough
		// to interleave them.
		if (typeof chunk !== "string") return write.call(process.stdout, chunk, ...(rest as []));
		out.push(String(chunk));
		for (const argument of rest) if (typeof argument === "function") argument();
		return true;
	}) as typeof process.stdout.write;
	process.stderr.write = ((chunk: string | Uint8Array): boolean => {
		err.push(String(chunk));
		return true;
	}) as typeof process.stderr.write;
	let code: number;
	try {
		code = await runHeadlessMainAgent(
			chat as never,
			{
				prompt,
				mode,
				readEntries: () => entries,
				...(workers?.verify
					? {
							verify: {
								checks: workers.verify.map((command, index) => ({ id: `accept-${index}`, command })),
								timeoutMs: 5000,
								credited: () => new Set(),
							},
						}
					: {}),
				...(workers
					? {
							dispatch: {
								listRuns: () =>
									workers.runs.map((run) => ({
										...run,
										lineage: { rootRunId, parentRunId: rootRunId, depth: 1, attempt: 0 },
									})),
							},
						}
					: {}),
				shutdown: { onDrain() {}, getExitCode: () => 0, isShuttingDown: () => false },
			} as never,
		);
	} finally {
		process.stdout.write = write;
		process.stderr.write = writeError;
	}
	return { code, stdout: out.join(""), stderr: err.join("") };
}

test("headless delivery needs a checked merge of the sealed commit or a later merge covering the same outputs", async () => {
	const env = await isolatePancodeEnv("headless-delivery-");
	const previous = process.cwd();
	try {
		const workspace = join(env.dir, "checkout");
		mkdirSync(workspace);
		process.chdir(workspace);
		const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
		git("init", "-q", "-b", "main");
		git("config", "user.name", "Fixture");
		git("config", "user.email", "fixture@example.invalid");
		writeFileSync("package.json", JSON.stringify({ scripts: { test: "node --test", lint: "eslint ." } }));
		git("add", "package.json");
		git("commit", "-qm", "base");
		const base = git("rev-parse", "HEAD");
		git("switch", "-qc", "worker");
		writeFileSync("result.js", "export const value = 1;\n");
		git("add", "result.js");
		git("commit", "-qm", "worker change");
		const commit = git("rev-parse", "HEAD");
		git("switch", "-q", "main");
		const worker = async (
			id: string,
			outcomeCode: "merge_withheld" | "host_verification_rejected" | null,
			path = "result.js",
			gate?: WithheldChecks,
		) => {
			const run = fixtureEnvelope(id);
			run.task = id;
			run.cwd = workspace;
			if (outcomeCode) {
				run.outcomeCode = outcomeCode;
				run.outcome = "failed";
				run.status = "failed";
				run.exitCode = 1;
			} else {
				run.startedAt = "2026-06-25T12:00:07.000Z";
				run.endedAt = "2026-06-25T12:00:08.000Z";
			}
			const withheldChecks =
				gate &&
				mergeGateVerdict({
					assurance: gate.kind === "requested" ? "unverified" : "compromised",
					contract: { kind: "mutation-report" },
					branch: "worker",
					output: JSON.stringify({ declaredChecks: gate.kind === "requested" ? gate.names : [], validations: [] }),
					failedChecks: gate.kind === "failed" ? gate.names : [],
				})?.withheldChecks;
			await writeSettledRun(
				join(env.dir, "state"),
				{
					...fixtureReceiptDraft(run),
					outcome: outcomeCode ? "failed" : "succeeded",
					...(outcomeCode ? { outcomeCode } : {}),
					exitCode: outcomeCode ? 1 : 0,
					worktree: {
						path: join(workspace, id),
						branch: "worker",
						root: process.cwd(),
						base,
						commit: outcomeCode ? commit : git("rev-parse", "HEAD"),
						changedPaths: [path],
						diffHash: null,
						apply: outcomeCode ? "preserve" : "merge",
						applied: !outcomeCode,
					},
				},
				undefined,
				withheldChecks ? { withheldChecks } : {},
			);
			return run;
		};
		const failed = await worker("withheld", "merge_withheld", "result.js", { kind: "failed", names: ["pnpm test"] });
		const dispatch: StubCall = ["d", "dispatch", "dispatch", "error", { agent: "coder", task: "fix" }];
		const check: StubCall = ["test", "bash", "execute", "ok", { command: "npm test" }];
		const run = (runs: RunEnvelope[], calls: StubCall[], afterCall?: (id: string) => void) =>
			headlessRun("text", [dispatch, ...calls], null, undefined, { runs, ...(afterCall ? { afterCall } : {}) });
		strictEqual((await run([failed], [check])).code, 1, "a pass on main without the worker commit");
		const early = await run([failed], [check], (id) => {
			if (id === "test") git("merge", "--ff-only", "worker");
		});
		strictEqual(early.code, 1, "the check ran before merge");
		strictEqual((await run([failed], [])).code, 1, "a merge alone");
		const landed = await run([failed], [check]);
		strictEqual(landed.code, 0, landed.stderr);
		const lint: StubCall = ["lint", "bash", "execute", "ok", { command: "npm run lint" }];
		strictEqual((await run([failed], [lint])).code, 1, "lint cannot answer a failed suite");
		const red: StubCall = ["red", "bash", "execute", "error", { command: "pnpm test" }];
		strictEqual((await run([failed], [check, red])).code, 1, "a failed rerun overrides an alias pass");
		const unrecorded = await worker("unrecorded", "merge_withheld");
		strictEqual((await run([unrecorded], [check])).code, 1, "missing gate evidence is not a match");
		const lintWorker = await worker("needs-lint", "merge_withheld", "result.js", {
			kind: "failed",
			names: ["npm run lint"],
		});
		const mixed = await run([failed, lintWorker], [check]);
		strictEqual(mixed.code, 1);
		match(mixed.stderr, /1 dispatched worker\(s\) did not deliver: needs-lint/u);
		strictEqual((await run([failed, lintWorker], [check, lint])).code, 0);
		const asked = await worker("asked", "merge_withheld", "result.js", {
			kind: "requested",
			names: ["test", "node --test", "npm test (full suite) — intentionally not run"],
		});
		strictEqual((await run([asked], [check])).code, 0, "the declared package script runs node --test");
		strictEqual((await run([asked], [lint])).code, 1);
		const narrowed: StubCall = ["v", "verify", "execute", "ok", { check: "test", args: ["only.test.js"] }];
		strictEqual((await run([failed], [narrowed])).code, 1, "a narrower verify call is not a suite pass");
		const acceptance = (verify: string[]) => headlessRun("text", [dispatch], null, undefined, { runs: [failed], verify });
		strictEqual((await acceptance(["true", "false"])).code, 1, "one acceptance pass cannot settle the gate");
		strictEqual((await acceptance(["true", "true"])).code, 0);
		const verified = await run([failed], [["verify", "verify", "execute", "ok", { check: "test" }]]);
		strictEqual(verified.code, 0, verified.stderr);
		strictEqual((await run([failed], [["red", "bash", "execute", "error", { command: "npm test" }]])).code, 1);
		strictEqual((await run([failed], [check, ["e", "edit", "write", "ok", { path: "result.js" }]])).code, 1);
		const rejected = await worker("rejected", "host_verification_rejected");
		strictEqual((await run([rejected], [check])).code, 1, "not a withheld merge");
		git("switch", "-qc", "replacement", base);
		writeFileSync("other.js", "export const other = true;\n");
		git("add", "other.js");
		git("commit", "-qm", "another output");
		const other = await worker("other", null, "other.js");
		strictEqual((await run([rejected, other], [check])).code, 1, "different output");
		writeFileSync("result.js", "export const value = 2;\n");
		git("add", "result.js");
		git("commit", "-qm", "replacement output");
		const retry = await worker("retry", null);
		const replaced = await run(
			[rejected, retry],
			[["retry", "dispatch", "dispatch", "ok", { agent: "coder", task: "retry" }]],
		);
		strictEqual(replaced.code, 0, replaced.stderr);
	} finally {
		process.chdir(previous);
		env.restore();
	}
});

const initialRed = "npm test 2>&1 | tail -60";
const teamRerun =
	"git log --oneline -6 && echo --- && git diff 4b79326..HEAD --stat && echo --- && git diff 4b79326..HEAD && echo ---TEST--- && npm test 2>&1 | tail -12";

test("a green && list answers the named check on the headless exit and the worker receipt", async () => {
	const env = await isolatePancodeEnv("headless-and-check-");
	try {
		const run = (command: string) =>
			headlessRun(
				"text",
				[
					["before", "bash", "execute", "error", { command: initialRed }],
					["edit", "edit", "write", "ok", { path: "src/a.js", edits: [] }],
					["after", "bash", "execute", "ok", { command }],
				],
				null,
				undefined,
				undefined,
				"Fix the project and run npm test yourself.",
			);
		const fixed = await run(teamRerun);
		strictEqual(fixed.code, 0, fixed.stderr);
		match(fixed.stderr, /check passed: npm test/u);
		const masked = await run("git log -1 && npm test || true");
		strictEqual(masked.code, 1);
		match(masked.stderr, /named check failed: npm test/u);
	} finally {
		env.restore();
	}
});

test("only an attributable zero-exit && list settles individual checks, after any preceding change", () => {
	const bash = (id: string, command: string, code = 0) => [call(id, "bash", { command }), result(id, code)];
	const observe = (command: string, code = 0) => {
		const entries = stampFacts([...bash("red", initialRed, 1), ...bash("after", command, code)]);
		const calls = [...callFactsIn(entries)];
		const last = calls.at(-1);
		ok(last);
		const observed = observeHeadlessRun({
			entries,
			prompt: "run npm test",
			start: 0,
			effects: {},
			toolCalls: 2,
			refused: 0,
			writes: 0,
		});
		return { entries, calls, last, observed };
	};
	for (const command of [
		teamRerun,
		"echo before; npm test",
		"echo before\nnpm test",
		"git diff HEAD~4 --stat 2>/dev/null || git diff 96769ce --stat; echo ---; npm test 2>&1 | tail -15",
		"echo before && npm test && git status",
		"git merge x && npm test",
		"npm run lint && npm test | tail -12",
	]) {
		const { entries, calls, last, observed } = observe(command);
		strictEqual(observed.namedFailures, undefined, command);
		if (command.includes("merge")) {
			strictEqual(last.revisionAfter, 1);
			strictEqual(last.changes.kind, "unknown");
		}
		if (!command.includes("lint")) strictEqual(last.check?.identity, calls[0]?.check?.identity, command);
		const expected = command.includes("lint") ? ["npm run lint", "npm test"] : ["npm test"];
		const typed = typedValidationFactsFromCallFacts(
			calls.map((fact) => ({ tool: "bash", fact })),
			last.revisionAfter ?? last.revision,
		);
		deepStrictEqual(
			typed.map((t) => [t.sourceId, t.passed]).sort(),
			expected.map((name) => [`command:${name}`, true]),
			command,
		);
		ok(
			standingChecksFrom(entries, 0, root).every((check) => check.passed),
			command,
		);
		ok(
			[...standingCallChecks(entries).checks.values()].every((check) => check.passed),
			command,
		);
	}
	for (const command of ["export A=1; npm test", "export PATH=/opt/bin:$PATH\nnpm test"]) {
		const { last, observed } = observe(command);
		strictEqual(last.check?.settled, true, command);
		strictEqual(last.check?.members, undefined, command);
		strictEqual(observed.namedFailures, "npm test", command);
	}
	for (const command of [
		'command ex""ec true; npm test',
		"suspend; npm test",
		"printf -v PATH /x; npm test",
		"echo before || npm test",
		"echo before & npm test",
		"! false && npm test",
		"echo before && (npm test || true)",
		"echo before && { npm test; true; }",
		"set +o pipefail && npm test | tail -12",
		"set +o 'pipefail' && npm test | tail -12",
		"(exit 0) && npm test",
		"echo x && npm test; true",
		"echo x && npm test &",
		"exit 0 && npm test",
		"exec true && npm test",
		"cd other && npm test",
		"echo before && npm test | head -1",
		"echo before && npm test | grep ok",
		"npm test && git apply x.patch",
		"npm test && echo x > src/a.js",
		"echo before && npm test -- only.test.js",
		"echo before && npm test && exit 0",
	]) {
		const { observed } = observe(command);
		strictEqual(observed.namedFailures, "npm test", command);
	}
	for (const command of [
		"npm test; node --test b.js",
		"npm test; npm run lint",
		"node scripts/test.mjs; npm run lint",
	]) {
		const { last, observed } = observe(command);
		strictEqual(last.check?.settled, false, command);
		strictEqual(last.check?.members, undefined, command);
		strictEqual(observed.namedFailures, "npm test", command);
	}
	for (const command of ["cd x && npm test", "git merge x && npm test", "npm test && npm run lint"]) {
		const { last, observed } = observe(command, 1);
		strictEqual(last.check?.members, undefined);
		strictEqual(last.check?.identity, `text:${command}`);
		strictEqual(last.check?.settled, true);
		strictEqual(observed.namedFailures, "npm test");
	}
	const chain = "git status && npm test";
	const sameList = stampFacts([...bash("earlier", chain, 1), ...bash("later", chain)]);
	deepStrictEqual([...standingCallChecks(sameList).checks.values()], [{ name: "npm test", passed: true }]);
	deepStrictEqual(
		standingChecksFrom(sameList, 0, root).map((check) => [check.name, check.passed]),
		[["npm test", true]],
	);
});

test("help, version and list-only modes give no check evidence, alone or in a list", () => {
	for (const extra of [["--help"], '["--listTests"]']) {
		const args = { check: "test", args: extra };
		const [fact] = [...callFactsIn(stampFacts([call("query", "verify", args), result("query", 0)]))];
		ok(fact);
		strictEqual(fact.check?.settled === true, false);
		strictEqual(verifyCallStart(args).listing, true);
		const recorder = createRunEffectsRecorder(root);
		recorder.start("query", "verify", args);
		recorder.finish("query", false, {}, fact);
		strictEqual(recorder.snapshot().verificationCommands.size, 0);
	}
	for (const query of [
		"npm test --help",
		"npm test -- --version",
		"npm test -- --listTests",
		"pytest -V",
		"uv run pytest -V",
		"python3 -V -m pytest",
		"npx mocha -V",
		"tsc --noEmit -v",
		"pytest -h",
		"npx playwright test --list",
		"pytest --collect-only",
		"python3 -m pytest --co",
		"npx jest --listTests",
		"vitest list",
		"go test -list .",
		"cargo test -- --list",
		"ctest -N",
	]) {
		for (const command of [query, `echo before && ${query}`]) {
			const entries = stampFacts([call("query", "bash", { command }), result("query", 0)]);
			const [fact] = [...callFactsIn(entries)];
			ok(fact);
			strictEqual(fact.check?.settled === true, false, command);
			strictEqual(fact.check?.independent, undefined, command);
			deepStrictEqual(standingChecksFrom(entries, 0, root), [], command);
			deepStrictEqual(typedValidationFactsFromCallFacts([{ tool: "bash", fact }], fact.revision), [], command);
		}
	}
});

test("verbose and script-owned flags retain evidence of a real check", () => {
	for (const command of [
		"ctest -V",
		"mvn -V test",
		"npm test -- -V",
		"npm test -- -h",
		"npm test -- --list",
		"pytest -v",
	]) {
		const entries = stampFacts([call("run", "bash", { command }), result("run", 0)]);
		strictEqual(standingChecksFrom(entries, 0, root).length, 1, command);
	}
});

test("a check on another stdin cannot settle a named or worker failure", () => {
	const failed = "node --check < package.json";
	for (const command of ["node --check < /dev/null", "echo before && node --check < /dev/null"]) {
		const entries = stampFacts([
			call("bad", "bash", { command: failed }),
			result("bad", 1),
			call("after", "bash", { command }),
			result("after", 0),
		]);
		const observed = observeHeadlessRun({
			entries,
			prompt: `run ${failed}`,
			start: 0,
			effects: {},
			toolCalls: 2,
			refused: 0,
			writes: 0,
		});
		strictEqual(observed.namedFailures, failed, command);
		const calls = [...callFactsIn(entries)].map((fact) => ({ tool: "bash", fact }));
		ok(
			typedValidationFactsFromCallFacts(calls, 0).some((row) => !row.passed && row.sourceId === `command:${failed}`),
			command,
		);
	}
});

test("a headless run that wrote and then ran a failing check says so on stderr", async () => {
	const env = await isolatePancodeEnv("headless-observed-");
	try {
		const text = await headlessRun("text");
		strictEqual(text.code, 0);
		strictEqual(text.stdout, "Done with the fix.\n");
		match(text.stderr, /pancode run: observed: 2 tool calls, 0 refused · 1 write · check failed: python/u);
	} finally {
		env.restore();
	}
});

test("observed checks follow the receipt's rules on the task board and the headless line (x4-1)", async () => {
	let id = 0;
	const bash = (command: string, exitCode = 0): object[] => {
		id += 1;
		return [call(`p${id}`, "bash", { command }), result(`p${id}`, exitCode)];
	};
	const standing = (...steps: object[][]) =>
		standingChecksFrom(stampFacts([...edit, ...steps.flat()]), 0, root).map((check) => [
			check.name,
			check.passed,
			check.check,
		]);
	deepStrictEqual(standing(bash("make test; echo EXIT=$?")), []);
	deepStrictEqual(standing(bash("npm test && git apply fix.patch")), []);
	deepStrictEqual(standing(bash("npm test"), bash("npm run format")), []);
	deepStrictEqual(standing(bash("cd ../other && npm test")), []);
	deepStrictEqual(standing(bash("pytest", 1), bash("pytest tests/one.py")), [
		["pytest", false, undefined],
		["pytest tests/one.py", true, undefined],
	]);
	deepStrictEqual(standing(failingCheck, bash("python3 -m unittest test_stats -v 2>&1")), [
		["python3 -B -m unittest discover -v", false, undefined],
		["python3 -m unittest test_stats -v", true, undefined],
	]);
	// A narrower green under the same check id never answers that id's acceptance row.
	deepStrictEqual(standing(bash("npm test -- tests/one.test.js"), bash("npm test", 1)), [
		["npm test -- tests/one.test.js", true, undefined],
		["npm test", false, "test"],
	]);
	deepStrictEqual(standing(bash("npm ci && npm test")), [["npm ci && npm test", true, "test"]]);
	// The replay reads 7b's rules through the same readers: an inverted status settles nothing, a log is output.
	deepStrictEqual(standing(bash("! npm test")), []);
	deepStrictEqual(standing(bash("npm test", 1), bash("! npm test")), [["npm test", false, "test"]]);
	deepStrictEqual(standing(bash("npm test 2>&1 | tee /tmp/t.log")), [["npm test", true, "test"]]);
	deepStrictEqual(standing(bash("npm test"), bash("npm test | tee src/a.py")), []);
	deepStrictEqual(standing(bash("make test -C ../other")), []);
	// The recorder's check vocabulary: a read-only check retires nothing, a writer retires every pass and lands none (x5-1).
	deepStrictEqual(standing(bash("npm test"), bash("npx tsc --noEmit")), [
		["npm test", true, "test"],
		["npx tsc --noEmit", true, undefined],
	]);
	for (const change of [`node -e "fs.writeFileSync('src/a.ts', '')"`, "tsc", "npx jest -u"])
		deepStrictEqual(standing(bash("npm test"), bash(change)), [], change);
	// A check no vocabulary names files under its command on the board as in the recorder, red included (x6-1).
	deepStrictEqual(standing(bash("npm test"), bash("npx eslint .", 1)), [
		["npm test", true, "test"],
		["npx eslint .", false, undefined],
	]);
	// A runner flag after `--` files a check; a runtime loader refuses one, which settles and retires nothing (x5-2).
	deepStrictEqual(standing(bash("npm test", 1), bash("npm test -- -t parses")), [
		["npm test", false, "test"],
		["npm test -- -t parses", true, undefined],
	]);
	deepStrictEqual(standing(bash("npm test"), bash("npm test -- --import ./x.mjs")), [["npm test", true, "test"]]);
	const env = await isolatePancodeEnv("headless-observed-");
	try {
		// Writes count distinct paths, an edit or a redirect alike, not calls (A1).
		const text = await headlessRun("text", [
			["e1", "edit", "write", "ok", { path: "src/a.py", edits: [] }],
			["b0", "bash", "execute", "ok", { command: "echo x >> src/a.py && echo y > src/b.py" }],
			["e2", "edit", "write", "ok", { path: "src/b.py", edits: [] }],
			["b1", "bash", "execute", "ok", { command: "make test; echo EXIT=$?" }],
		]);
		match(text.stderr, /4 tool calls, 0 refused · 2 writes · no check observed after the last write/u);
		// A typecheck red after a test pass fails the sealed receipt and the headless line alike (x6-1).
		const red = await headlessRun(
			"text",
			[
				["e1", "edit", "write", "ok", { path: "src/a.py", edits: [] }],
				["b1", "bash", "execute", "ok", { command: "npm test" }],
				["b2", "bash", "execute", "error", { command: "npx tsc --noEmit" }],
			],
			{
				connectionId: "fixture",
				runtimeId: "openai-compat",
				runtimeKind: "http",
				wireModelId: "fixture-model",
				promptSignature: null,
				toolSignature: null,
				cwd: env.dir,
			},
		);
		match(red.stderr, /check passed: npm test · check failed: npx tsc --noEmit/u);
		const settled = readRunJournal(join(env.dir, "state"))?.runs.at(-1)?.settled;
		deepStrictEqual(settled?.verification, { state: "unverified", basis: "host-observed-command" });
		deepStrictEqual(
			settled?.quality?.typedValidations.map((fact) => [fact.sourceId, fact.passed]),
			[
				["command:npm test", true],
				["command:npx tsc --noEmit", false],
			],
		);
	} finally {
		env.restore();
	}
});

test("a headless receipt counts a bash check that ran after the last write as a typed validation (x4-6)", async () => {
	const env = await isolatePancodeEnv("headless-observed-");
	try {
		const run = await headlessRun(
			"text",
			[
				["e1", "edit", "write", "ok", { path: "src/a.py", edits: [] }],
				["b1", "bash", "execute", "ok", { command: "npm test" }],
			],
			{
				connectionId: "fixture",
				runtimeId: "openai-compat",
				runtimeKind: "http",
				wireModelId: "fixture-model",
				promptSignature: null,
				toolSignature: null,
				cwd: env.dir,
			},
		);
		strictEqual(run.code, 0, run.stderr);
		const settled = readRunJournal(join(env.dir, "state"))?.runs[0]?.settled;
		ok(settled, run.stderr);
		deepStrictEqual(settled.verification, { state: "verified", basis: "host-observed-command" });
		deepStrictEqual(
			settled.quality?.typedValidations.map((fact) => [fact.sourceId, fact.passed]),
			[["command:npm test", true]],
		);
	} finally {
		env.restore();
	}
});

test("a bash write that succeeded is a workspace change, so a later refused command does not make the run a no-op", async () => {
	const env = await isolatePancodeEnv("headless-observed-");
	try {
		const text = await headlessRun("text", [
			["b1", "bash", "execute", "ok", { command: "echo outside > ../outside/out.txt", unsandboxed: true }],
			["b2", "bash", "execute", "blocked", { command: "cat ../outside/out.txt", unsandboxed: true }],
			["r1", "read", "read", "ok", { path: "../outside/out.txt" }],
		]);
		strictEqual(text.code, 0, text.stderr);
	} finally {
		env.restore();
	}
});

test("a headless run whose check is a green verify after the dispatch that wrote seals quality pass (bt-27 c27d)", async () => {
	const env = await isolatePancodeEnv("headless-observed-");
	try {
		const run = await headlessRun(
			"text",
			[
				["d1", "dispatch", "dispatch", "ok", { agent: "coder", task: "implement slugify" }],
				["v1", "verify", "execute", "ok", { check: "python-unittest" }],
				["b1", "bash", "execute", "ok", { command: "python3 -B - <<'PY'\nprint(1)\nPY" }],
			],
			{
				connectionId: "fixture",
				runtimeId: "openai-compat",
				runtimeKind: "http",
				wireModelId: "fixture-model",
				promptSignature: null,
				toolSignature: null,
				cwd: env.dir,
			},
		);
		strictEqual(run.code, 0, run.stderr);
		const stateDir = join(env.dir, "state");
		const runId = readRunJournal(stateDir)?.runs[0]?.row.runId;
		ok(runId, run.stderr);
		const evidence = await inspectRunEvidence(stateDir, runId);
		strictEqual(evidence.quality?.verdict, "pass");
		// No validation gap, and no review tag on a run no review judged: its trust line says it was not reviewed.
		deepStrictEqual(evidence.tags, []);
		match(formatTrustSummary(evidence.trust), /validation observed passing: verify python-unittest/u);
	} finally {
		env.restore();
	}
});

test("a main run with no check of its own credits a standing passing dispatch run record, until its own write (bt-c17a b)", async () => {
	const dispatched = [
		call("d1", "dispatch", { agent: "coder", task: "implement slugify" }),
		{
			kind: "message",
			role: "tool_result",
			timestamp: "t",
			payload: {
				toolCallId: "d1",
				outcome: "ok",
				isError: false,
				result: { details: { exitCode: 0, runId: "r1", agentId: "coder", trustStatus } },
			},
		},
	];
	const failedRun = structuredClone(dispatched);
	(failedRun[1] as { payload: { result: { details: { exitCode: number } } } }).payload.result.details.exitCode = 1;
	const snapshot = (dir: string) => ({
		connectionId: "fixture",
		runtimeId: "openai-compat",
		runtimeKind: "http",
		wireModelId: "fixture-model",
		promptSignature: null,
		toolSignature: null,
		cwd: dir,
	});
	const settle = async (calls: ReadonlyArray<StubCall>, entries: ReadonlyArray<object>) => {
		const env = await isolatePancodeEnv("headless-observed-");
		try {
			const run = await headlessRun("text", calls, snapshot(env.dir), entries);
			strictEqual(run.code, 0, run.stderr);
			return readRunJournal(join(env.dir, "state"))?.runs[0]?.settled?.verification;
		} finally {
			env.restore();
		}
	};
	const dispatch: StubCall = ["d1", "dispatch", "dispatch", "ok", { agent: "coder", task: "implement slugify" }];
	const write: StubCall = ["e1", "edit", "write", "ok", { path: "src/a.py", edits: [] }];
	deepStrictEqual(await settle([dispatch], dispatched), {
		state: "verified",
		basis: "dispatch-run-record",
		detail: "run r1 agent coder",
	});
	deepStrictEqual(await settle([dispatch, write], [...dispatched, ...edit]), {
		state: "unverified",
		basis: "no-validation-tool",
	});
	deepStrictEqual(await settle([dispatch], failedRun), { state: "unverified", basis: "no-validation-tool" });
});
