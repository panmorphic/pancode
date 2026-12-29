// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { deepStrictEqual, doesNotMatch, match, ok, rejects, strictEqual, throws } from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	statSync,
	truncateSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { type AddressInfo, Socket } from "node:net";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { projectDispatchJsonEvent } from "../../src/cli/modes/json-stream.js";
import { createCliWorkerHooks, workerHookStartupFailure } from "../../src/cli/worker-extension-hooks.js";
import { canonicalJson, canonicalJsonStrict } from "../../src/core/canonical-json.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { sha256Hex } from "../../src/core/hash.js";
import { processAlive } from "../../src/core/process-identity.js";
import { shellQuote } from "../../src/core/shell-quote.js";
import type { EventPayload } from "../../src/core/telemetry/events.js";
import { validPayload } from "../../src/core/telemetry/events.js";
import type { FactSum } from "../../src/core/telemetry/fact.js";
import { durableAssistantTextFromEvent } from "../../src/core/worker-output.js";
import { parseAgentRecipeSchema } from "../../src/domains/agents/recipe-schema.js";
import { validateCodeReport } from "../../src/domains/agents/result-contract-code-report.js";
import { normalizeAgentSpec, resolveAgentToolCompatibility } from "../../src/domains/agents/spec.js";
import { computeSettingsFingerprint } from "../../src/domains/config/settings-fingerprint.js";
import { readDeliveryControlAnswers } from "../../src/domains/dispatch/delivery-controls.js";
import {
	createDeliveryStager,
	reconstructContiguousCursors,
	recoverStageLog,
	stageAndVerifyFinalMeta,
} from "../../src/domains/dispatch/delivery-stage.js";
import {
	acquireDeliveryClaim,
	homeDeliveryPaths,
	readHomeDeliveryRecord,
	readHomeReceiptPrivateKeyPem,
	readOwnedRegularFileSync,
	releaseDeliveryClaim,
	resolveHomeDeliveryIo,
	unwrapHomeToken,
} from "../../src/domains/dispatch/delivery-state.js";
import { isDeterministicOutcomeCode } from "../../src/domains/dispatch/failure-classification.js";
import { recoverAbandonedRuns } from "../../src/domains/dispatch/orphan-recovery.js";
import { resolveRunOutcome, resolveRunTerminalReason } from "../../src/domains/dispatch/outcome.js";
import { openRunRegistry } from "../../src/domains/dispatch/state.js";
import {
	createSshWorkerTransport,
	killRemoteWorkerGroup,
	sendSshDeliveryReceipt,
} from "../../src/domains/dispatch/transport.js";
import {
	approvedIdentityForSpec,
	createBoundedEventQueue,
	verifyWorkerAttestation,
	WORKER_EVENT_QUEUE_HARD_FRAMES,
	WORKER_EVENT_QUEUE_SOFT_BYTES,
} from "../../src/domains/dispatch/worker-protocol.js";
import {
	type SpawnedWorker,
	type SpawnedWorkerResult,
	spawnNativeWorker,
	spawnWorkerProcess,
	WORKER_PROCESS_CLEANUP_BOUND_MS,
	type WorkerSpec,
} from "../../src/domains/dispatch/worker-spawn.js";
import { mergeCapabilities } from "../../src/domains/providers/capabilities.js";
import litellm from "../../src/domains/providers/runtimes/protocol/litellm.js";
import { EMPTY_CAPABILITIES } from "../../src/domains/providers/types/capability-flags.js";
import type { SafetyDecision } from "../../src/domains/safety/contract.js";
import { workerPermissionCacheKey } from "../../src/engine/worker-escalation.js";
import {
	DELIVERY_TTL_MS,
	deriveDeliveryKeys,
	encryptDeliveryRecord,
	generateReceiptKeyPair,
	SHA256_HEX_RE,
	signHomeReceipt,
} from "../../src/lib/worker-wire/delivery-codec.js";
import {
	CONTROL_FRAME_PREFIX,
	endpointIdentityHash,
	isControlLine,
	parseControlFrame,
	toolSignatureOf,
	WORKER_BULK_FRAME_MAX_BYTES,
	WORKER_DETACH_EXITED_MARKER,
	WORKER_EVENT_QUEUE_MAX_FRAMES,
	WORKER_PERMISSION_HOLD_VERSION,
	WORKER_PROTOCOL_VERSION,
	type WorkerAttestation,
	type WorkerHookRequest,
	workerSpecDigest,
} from "../../src/lib/worker-wire/protocol.js";
import { evaluateSpoolExpiry, type SpoolClock, sweepExpiredRemoteSpools } from "../../src/worker/detach-expiry.js";
import { openWorkerDetachSpool, runWorkerReap } from "../../src/worker/detach-spool.js";
import { createInboxAppender, remoteSpoolPaths, withSpoolLockAsync } from "../../src/worker/detach-store.js";
import { createRemoteEventSink, projectWorkerEventForStdout } from "../../src/worker/event-projection.js";
import { createOrderedSteerHandler, createWorkerStdinDemux } from "../../src/worker/stdin-demux.js";
import { makeDispatchBundle } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { closeServer, readRequestBody } from "../harness/openai-compat-fixture.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

function recipe() {
	return parseAgentRecipeSchema({
		id: "reviewer",
		source: "project",
		filepath: "/repo/.pancode/agents/reviewer.md",
		body: "# Reviewer\nVerify the change.",
		frontmatter: {
			version: 1,
			name: "Reviewer",
			description: "Checks a change.",
			tools: { required: ["read", { anyOf: ["grep", "find"] }], optional: ["verify"] },
			skills: [],
			audience: "custom",
			category: "quality",
			capabilityClass: "verification",
			latencyClass: "fast",
			projectContextTier: "bounded",
			budget: { toolCalls: 8, synthesis: true },
			resultContract: { kind: "verifier-report" },
			tags: ["review"],
		},
	});
}

describe("worker boundary", () => {
	it("reuses permission answers only for the exact call and unchanged permission conditions", () => {
		const call = { tool: "bash", args: { command: "custom-check", cwd: "/repo" } };
		const decision: SafetyDecision = {
			kind: "ask",
			classification: { actionClass: "execute", reasons: [] },
			rejection: { short: "approval required", detail: "", hints: [] },
		};
		const key = workerPermissionCacheKey(call, decision, "autonomy:default");
		for (const answer of ["approve", "deny"] as const) {
			const remembered = new Map([[key, answer]]);
			strictEqual(
				remembered.get(
					workerPermissionCacheKey(
						{ tool: "bash", args: { cwd: "/repo", command: "custom-check" } },
						decision,
						"autonomy:default",
					),
				),
				answer,
			);
			for (const changed of [
				workerPermissionCacheKey(call, decision, "net:project-verifier-confirm"),
				workerPermissionCacheKey(call, decision, "autonomy:yolo"),
				workerPermissionCacheKey(
					call,
					{ ...decision, classification: { actionClass: "system_modify", reasons: [] } },
					"autonomy:default",
				),
				workerPermissionCacheKey({ ...call, args: { ...call.args, command: "other-check" } }, decision, "autonomy:default"),
				workerPermissionCacheKey({ ...call, args: { ...call.args, cwd: "/other" } }, decision, "autonomy:default"),
			])
				strictEqual(remembered.has(changed), false);
		}
	});

	it("parses a strict recipe and admits only a compatible tool envelope", () => {
		const spec = normalizeAgentSpec(recipe());
		strictEqual(spec.capabilityClass, "verification");
		deepStrictEqual(spec.tools, ["read", "grep", "find", "verify"]);
		deepStrictEqual(resolveAgentToolCompatibility(spec, ["read", "find"], { mediatesDispatch: true }), {
			compatible: true,
			missingRequired: [],
			lostOptional: ["verify"],
		});
		deepStrictEqual(resolveAgentToolCompatibility(spec, ["read"], { mediatesDispatch: true }), {
			compatible: false,
			missingRequired: ["anyOf(grep|find)"],
			lostOptional: ["verify"],
		});
		throws(
			() =>
				parseAgentRecipeSchema({
					...recipe(),
					frontmatter: { version: 1, forbiddenRoutingHint: "model-x" },
				} as never),
			/unknown key|is required/,
		);
	});

	it("keeps live capability probes authoritative over metadata and operator values", () => {
		const defaults = { ...EMPTY_CAPABILITIES, chat: true, tools: true, contextWindow: 8_192 };
		const probed = mergeCapabilities(defaults, { tools: true }, { tools: false, contextWindow: 32_768 }, null);
		strictEqual(probed.tools, false, "a reported false is a report that written model metadata does not repair");
		strictEqual(probed.contextWindow, 32_768, "the served window remains live authority");
		strictEqual(
			mergeCapabilities(defaults, { tools: true }, { tools: true }, { tools: false }).tools,
			false,
			"an operator false may lower a reported true",
		);
		strictEqual(
			mergeCapabilities(defaults, null, { tools: false }, { tools: true }).tools,
			false,
			"an operator true never raises a reported false",
		);
		strictEqual(mergeCapabilities(defaults, { tools: true }, null, { tools: false }).tools, false);
	});

	it("round-trips a typed worker result and rejects contradictory reports", () => {
		const report = {
			passed: true,
			exitCode: 0,
			checks: [{ name: "typecheck", passed: true, evidence: "clean" }],
			artifactPaths: ["src/index.ts"],
			outputExcerpt: "ok",
		};
		const contract = { kind: "code-report" } as const;
		const fenced = validateCodeReport(contract, `\`\`\`json\n${JSON.stringify(report)}\n\`\`\``);
		strictEqual(fenced.conformance, "pass");
		strictEqual(fenced.validatorDigest, sha256Hex(canonicalJsonStrict({ contract, value: report })));
		strictEqual(validateCodeReport(contract, JSON.stringify({ ...report, exitCode: 1 })).conformance, "fail");
	});

	it("binds transport admission to the entire approved worker identity", () => {
		const workerSpec = {
			specVersion: 5,
			settingsFingerprint: "settings-digest",
			runtimeId: "openai",
			wireModelId: "gpt-5",
			connection: { id: "frontier", url: "https://api.example/v1/" },
			envelope: { tools: { direct: ["read", "verify"], gateway: [] } },
		};
		const approved = approvedIdentityForSpec(workerSpec);
		const attestation = { protocolVersion: WORKER_PROTOCOL_VERSION, ...approved };
		deepStrictEqual(verifyWorkerAttestation(attestation as never, approved), { ok: true });
		const drift = verifyWorkerAttestation({ ...attestation, toolSignature: "changed" } as never, approved);
		strictEqual(drift.ok, false);
		// FL-21: same tool names under different schemas (another build on a fleet host) is drift too.
		match(approved.toolSchemaSignature, /^[0-9a-f]{64}$/u);
		const schemaDrift = verifyWorkerAttestation(
			{ ...attestation, toolSchemaSignature: "0".repeat(64) } as never,
			approved,
		);
		strictEqual(schemaDrift.ok, false);
		// A peer omitting the schema digest is refused instead of admitted on tool names alone.
		const { toolSchemaSignature: _omitted, ...namesOnly } = attestation;
		strictEqual(verifyWorkerAttestation(namesOnly as never, approved).ok, false);
	});

	it("emits canonical hash domains", () => {
		const settings = { version: 2, chat: { target: "local" } };
		const spec = { specVersion: 5, agentId: "coder" };
		strictEqual(computeSettingsFingerprint(settings), sha256Hex(`pancode.settings:${canonicalJson(settings)}`));
		strictEqual(workerSpecDigest(spec), sha256Hex(`pancode.workerSpec:${canonicalJson(spec)}`));
		strictEqual(toolSignatureOf(["write", "read"]), sha256Hex(JSON.stringify(["read", "write"])));
		strictEqual(endpointIdentityHash(undefined), sha256Hex("pancode.endpoint:none"));
		strictEqual(endpointIdentityHash("https://example.test/v1/"), sha256Hex("pancode.endpoint:https://example.test:/v1"));
	});

	it("batches remote increments without delaying the first token or crossing content and evidence boundaries", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const sent: unknown[] = [];
		const sink = createRemoteEventSink((event) => sent.push(event));
		const delta = (delta: string, contentIndex = 0, type = "text_delta") => ({
			type: "message_update",
			assistantMessageEvent: { type, contentIndex, delta },
		});
		sink.emit(delta("first"));
		for (let i = 0; i < 100; i++) sink.emit(delta("x"));
		deepStrictEqual(sent, [delta("first")]);
		t.mock.timers.tick(100);
		deepStrictEqual(sent.splice(0), [delta("first"), delta("x".repeat(100))]);
		sink.emit(delta("a"));
		sink.emit(delta("b", 1));
		sink.emit(delta("c", 1));
		sink.emit(delta("d", 1, "toolcall_delta"));
		sink.emit(delta("e", 1, "toolcall_delta"));
		const end = { type: "message_end" };
		sink.emit(end);
		sink.flush();
		deepStrictEqual(sent, [
			delta("a"),
			delta("b", 1),
			delta("c", 1),
			delta("d", 1, "toolcall_delta"),
			delta("e", 1, "toolcall_delta"),
			end,
		]);
	});

	it("projects incremental events and preserves terminal evidence under backpressure", () => {
		const update = {
			type: "message_update",
			message: { role: "assistant", content: [{ type: "text", text: "cumulative" }] },
			assistantMessageEvent: { type: "text_delta", delta: "tail", partial: { role: "assistant" } },
		};
		deepStrictEqual(projectWorkerEventForStdout(update as never), {
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", delta: "tail" },
		});
		// Boundary frames send no content `message_end` already carried: a transcript left unsent at exit failed the run
		// on a busy host (#425). Each keeps what a host reader takes from it.
		const reply = {
			role: "assistant",
			stopReason: "toolUse",
			usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30 },
			content: [
				{ type: "thinking", thinking: "plan ".repeat(8), thinkingSignature: "s".repeat(1_000) },
				{ type: "text", text: "writing" },
				{ type: "toolCall", id: "call-1", name: "write", arguments: { content: "x".repeat(10_000) } },
			],
		};
		const result = { role: "toolResult", toolCallId: "call-1", content: [{ type: "text", text: "y".repeat(10_000) }] };
		const slimReply = { ...reply, content: [{ type: "thinking", thinking: "plan ".repeat(8) }] };
		// The `--agent --json` URL scrub reads the start's role and stop reason, and the answer path reads turn_end's reply.
		deepStrictEqual(projectWorkerEventForStdout({ type: "message_start", message: reply } as never), {
			type: "message_start",
			message: slimReply,
		});
		deepStrictEqual(projectWorkerEventForStdout({ type: "turn_end", message: reply, toolResults: [result] } as never), {
			type: "turn_end",
			message: reply,
		});
		const agentEnd = { type: "agent_end", messages: [reply, result] };
		const crossed = JSON.parse(JSON.stringify(projectWorkerEventForStdout(agentEnd as never)));
		deepStrictEqual(crossed, { type: "agent_end", messages: [slimReply, { ...result, content: [] }] });
		// The dispatch `--json` account reads the same segment off what crossed, reasoning estimated from the thinking.
		const account = projectDispatchJsonEvent(crossed) as { messageCount: number; usage: { reasoning: FactSum } };
		deepStrictEqual(account, projectDispatchJsonEvent(agentEnd));
		strictEqual(account.messageCount, 2);
		strictEqual(account.usage.reasoning.estimated, 10);
		const { message } = update;
		const end = { type: "message_end", message };
		strictEqual(projectWorkerEventForStdout(end as never), end);
		const queue = createBoundedEventQueue(2);
		queue.push({ type: "message_update", delta: "old" });
		queue.push({ type: "message_end", message: { content: "sealed result" } });
		queue.push({ type: "message_update", delta: "new" });
		deepStrictEqual(queue.shift(), { type: "message_end", message: { content: "sealed result" } });
		strictEqual(queue.stats().droppedDisplayFrames, 1);
	});

	it("drain seals once after process cleanup and retains terminal frames under display backpressure", async (context) => {
		const scratch = await isolatePancodeEnv("pancode-worker-boundary-");
		context.mock.timers.enable({ apis: ["setInterval"] });
		let finishCleanup!: (result: SpawnedWorkerResult) => void;
		const cleanup = new Promise<SpawnedWorkerResult>((resolve) => {
			finishCleanup = resolve;
		});
		let finishEvents!: () => void;
		const eventsDone = new Promise<void>((resolve) => {
			finishEvents = resolve;
		});
		const queue = createBoundedEventQueue(2);
		const output = JSON.stringify({ confirmedFacts: [], missingEvidence: [], nextInspections: [] });
		queue.push({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: output } });
		for (let i = 0; i < 32; i++) queue.push({ type: "message_update", delta: `display ${i}` });
		queue.push({ type: "agent_end" });
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.fleet.retry.maxRetries = 0;
		const ctx = dispatchStubContext({ settings });
		let aborts = 0;
		let seals = 0;
		let reentrantDrain: Promise<void> | undefined;
		const unsubscribe = ctx.bus.subscribe("run.failed", () => {
			seals += 1;
		});
		const bundle = makeDispatchBundle(ctx, {
			spawnWorker: (): SpawnedWorker => ({
				pid: null,
				promise: cleanup,
				heartbeatAt: { current: Date.now(), monotonic: performance.now() },
				abort() {
					aborts += 1;
					reentrantDrain = bundle.contract.drain();
				},
				events: (async function* () {
					while (queue.size > 0) yield queue.shift();
					finishEvents();
				})(),
			}),
		});
		try {
			await bundle.extension.start();
			const run = await bundle.contract.dispatch({
				agentId: "scout",
				executionRole: "explorer",
				task: "Inspect isolated evidence.",
				cwd: scratch.dir,
				requestOrigin: "internal",
				resultContractOverride: { kind: "provenance-report" },
			});
			await eventsDone;
			const drain = bundle.contract.drain();
			strictEqual(bundle.contract.drain(), drain);
			strictEqual(reentrantDrain, drain);
			let drained = false;
			void drain.then(() => {
				drained = true;
			});
			await Promise.resolve();
			deepStrictEqual({ aborts, seals, drained }, { aborts: 1, seals: 0, drained: false });
			ok(queue.stats().droppedDisplayFrames > 0);
			finishCleanup({
				exitCode: null,
				signal: "SIGTERM",
				processCleanup: { descendantsCleaned: true, incomplete: false, pipeDrainIncomplete: false },
			});
			await drain;
			const receipt = await run.finalPromise;
			strictEqual(receipt.output?.text, output);
			strictEqual(receipt.outcome, "canceled");
			const frames: unknown[] = [];
			for await (const frame of run.events) frames.push(frame);
			ok(frames.some((frame) => (frame as { type?: string }).type === "message_end"));
			ok(frames.some((frame) => (frame as { type?: string }).type === "agent_end"));
			await bundle.contract.drain();
			deepStrictEqual({ aborts, seals, drained }, { aborts: 1, seals: 1, drained: true });
		} finally {
			finishCleanup({ exitCode: null, signal: "SIGTERM" });
			await bundle.extension.stop?.();
			unsubscribe();
			scratch.restore();
		}
	});

	it("serializes live steering and acknowledges exact accepted sequences", async () => {
		const delivered: string[] = [];
		const accepted: number[] = [];
		const rejected: string[] = [];
		const handle = createOrderedSteerHandler(
			async (text) => {
				delivered.push(text);
				return text !== "refuse";
			},
			(steer) => accepted.push(steer.sequence),
			(reason) => rejected.push(reason),
		);
		await Promise.all([
			handle({ text: "first", sequence: 1 }),
			handle({ text: "refuse", sequence: 2 }),
			handle({ text: "third", sequence: 3 }),
		]);
		deepStrictEqual(delivered, ["first", "refuse", "third"]);
		deepStrictEqual(accepted, [1, 3]);
		strictEqual(rejected.length, 1);
		ok(rejected[0]?.includes("does not accept"));
	});
});

const WORKER_ENTRY = fileURLToPath(new URL("../../dist/worker/entry.js", import.meta.url));

async function waitFor(check: () => boolean, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (check()) return true;
		await sleep(25);
	}
	return check();
}

/** One OpenAI-compatible endpoint that counts every request a worker sends it. */
async function withModelFixture(
	run: (url: string, requests: () => number) => Promise<void>,
	content = "done",
): Promise<void> {
	let requests = 0;
	const server = createServer(async (req, res) => {
		await readRequestBody(req);
		requests += 1;
		res.setHeader("content-type", "text/event-stream");
		const chunk = {
			model: "fixture",
			choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }],
		};
		res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, () => requests);
	} finally {
		await closeServer(server);
	}
}

/** The spec production dispatch writes for a worker routed to the fixture endpoint. */
async function dispatchedWorkerSpec(
	url: string,
	cwd: string,
	contractKind: "provenance-report" | "external-delegation" = "provenance-report",
	agentId: "scout" | "coder" = "scout",
): Promise<WorkerSpec> {
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.fleet.retry.maxRetries = 0;
	settings.connections = [{ id: "fixture", runtime: "litellm", url, defaultModel: "fixture" }];
	settings.routes.agents = "fixture/fixture";
	let captured: WorkerSpec | undefined;
	const bundle = makeDispatchBundle(dispatchStubContext({ settings, runtime: litellm }), {
		spawnWorker(spec) {
			captured = spec;
			throw new Error("worker spec captured");
		},
	});
	await bundle.extension.start();
	try {
		await rejects(
			bundle.contract.dispatch({
				agentId,
				executionRole: agentId === "coder" ? "builder" : "explorer",
				task: agentId === "coder" ? "Update result.txt." : "Inspect the fixture.",
				cwd,
				requestOrigin: "internal",
				resultContractOverride: { kind: contractKind },
			}),
			/worker spec captured/u,
		);
	} finally {
		await bundle.extension.stop?.();
	}
	ok(captured);
	return captured;
}

/** The real worker entry, driven by the test instead of the orchestrator's channel. */
function startWorkerEntry(spec: WorkerSpec, cwd: string, env: NodeJS.ProcessEnv = process.env) {
	const child = spawn(process.execPath, [WORKER_ENTRY], {
		cwd,
		env,
		stdio: ["pipe", "pipe", "pipe"],
	});
	const seen: { stdout: string; stderr: string; announce: WorkerAttestation | null } = {
		stdout: "",
		stderr: "",
		announce: null,
	};
	let pending = "";
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		seen.stdout += chunk;
	});
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		seen.stderr += chunk;
		pending += chunk;
		for (let index = pending.indexOf("\n"); index >= 0; index = pending.indexOf("\n")) {
			const line = pending.slice(0, index);
			pending = pending.slice(index + 1);
			if (!isControlLine(line)) continue;
			const frame = parseControlFrame(line);
			if (frame.ok && frame.value.kind === "announce") seen.announce = frame.value.attestation;
		}
	});
	const exit = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
	child.stdin.write(`${JSON.stringify(spec)}\n`);
	const stop = async (): Promise<void> => {
		child.stdin.end();
		const exited = await Promise.race([
			exit.then(() => true),
			sleep(10_000, undefined, { ref: false }).then(() => false),
		]);
		if (!exited) child.kill("SIGKILL");
		await exit;
	};
	return { child, seen, exit, stop };
}

const bulkFixtureSpec = {
	specVersion: 1,
	settingsFingerprint: "b".repeat(64),
	runtimeId: "fixture",
	connection: { id: "fixture", url: "http://127.0.0.1:1" },
	wireModelId: "fixture",
	envelope: { tools: { direct: [], gateway: [] }, write: { mode: "none", roots: [], commandsBounded: false } },
} as unknown as WorkerSpec;

/**
 * An attested peer that heartbeats every 20 ms and, once admitted, writes tool
 * results: `burst` writes `count` frames (every 1000th a 1 MiB multibyte
 * result) and exits through a drainStdout-like bound; `flood` never stops.
 */
function spawnBulkFixture(mode: "burst" | "flood", count: number, onHeartbeat: () => void = () => {}): SpawnedWorker {
	const child = `
const [prefix, identity, mode, count] = process.argv.slice(1);
setInterval(() => process.stderr.write(prefix + JSON.stringify({ kind: "heartbeat" }) + "\\n"), 20);
const big = "é𝄞x".repeat(1024 * 1024 / 8);
const frame = (i) => JSON.stringify({ type: "tool_execution_end", toolCallId: "call-" + i, toolName: "read",
  result: { text: i % 1000 === 0 ? big : "result " + i } }) + "\\n";
let lines = 0;
require("node:readline").createInterface({ input: process.stdin }).on("line", () => {
  lines += 1;
  if (lines === 1) {
    const unknown = { known: false };
    const attestation = { ...JSON.parse(identity), protocolVersion: ${WORKER_PROTOCOL_VERSION}, pid: process.pid,
      processGroupId: process.pid, host: "fixture", permissionHold: ${WORKER_PERMISSION_HOLD_VERSION}, resources: { labels: [], cpuCount: unknown,
      totalMemoryBytes: unknown, freeMemoryBytes: unknown, gpuCount: unknown, vramBytes: unknown, residentModels: unknown } };
    process.stderr.write(prefix + JSON.stringify({ kind: "announce", attestation }) + "\\n");
  } else if (lines === 2 && mode === "flood") {
    let i = 1;
    const pump = () => { for (let k = 0; k < 500; k++) process.stdout.write(frame(i++)); setImmediate(pump); };
    pump();
  } else if (lines === 2) {
    for (let i = 0; i < Number(count); i++) process.stdout.write(frame(i));
    const bound = setTimeout(() => process.exit(0), 2000);
    process.stdout.write("", () => { clearTimeout(bound); process.exit(0); });
  }
});
`;
	return spawnWorkerProcess(
		process.execPath,
		["-e", child, CONTROL_FRAME_PREFIX, JSON.stringify(approvedIdentityForSpec(bulkFixtureSpec)), mode, String(count)],
		bulkFixtureSpec,
		{ onControl: (frame) => (frame.kind === "heartbeat" ? onHeartbeat() : undefined) },
	);
}

describe("worker channel facts", () => {
	it("a read-only native child keeps the compile cache, a cache PanCode owns", async () => {
		const env = await isolatePancodeEnv("pancode-worker-cache-review-");
		try {
			const entry = join(env.dir, "cache-worker.cjs");
			const cache = join(env.dir, "node-cache");
			mkdirSync(cache);
			writeFileSync(
				entry,
				"process.stderr.write('[cache] '+(require('node:module').getCompileCacheDir() ?? 'disabled')+'\\n'); process.exit(0);\n",
			);
			const worker = spawnNativeWorker(bulkFixtureSpec, {
				workerEntryPath: entry,
				env: { ...process.env, NODE_COMPILE_CACHE: cache },
			});
			const result = await worker.promise;
			// Read-only leaves user files alone; the bytecode cache is PanCode's own.
			ok((result.stderrTail ?? "").includes(`[cache] ${cache}`), result.stderrTail);
		} finally {
			env.restore();
		}
	});

	it("SSH abort owns remote cleanup even when local SIGTERM succeeds", {
		skip: process.platform === "win32",
	}, async () => {
		const env = await isolatePancodeEnv("pancode-worker-ssh-abort-review-");
		let worker: SpawnedWorker | undefined;
		try {
			const marker = join(env.dir, "remote-kill");
			const commandFile = join(env.dir, "remote-command");
			const script = join(env.dir, "ssh.mjs");
			const ssh = join(env.dir, "ssh");
			writeFileSync(
				script,
				`
				import { writeFileSync } from 'node:fs';
				import { createInterface } from 'node:readline';
				import { approvedIdentityForSpec } from ${JSON.stringify(fileURLToPath(new URL("../../src/domains/dispatch/worker-protocol.ts", import.meta.url)))};
				const command = process.argv.at(-1);
				if (command.includes('kill -TERM')) {
					writeFileSync(${JSON.stringify(marker)}, command);
				} else {
					writeFileSync(${JSON.stringify(commandFile)}, command);
					createInterface({input:process.stdin}).once('line', line => {
						const unknown = {known:false};
						const attestation = {...approvedIdentityForSpec(JSON.parse(line)), protocolVersion:${WORKER_PROTOCOL_VERSION},
							pid:424242, processGroupId:424242, host:'fixture', permissionHold:${WORKER_PERMISSION_HOLD_VERSION},
							resources:{labels:[],cpuCount:unknown,totalMemoryBytes:unknown,freeMemoryBytes:unknown,gpuCount:unknown,vramBytes:unknown,residentModels:unknown}};
						process.stderr.write(${JSON.stringify(CONTROL_FRAME_PREFIX)}+JSON.stringify({kind:'announce',attestation})+'\\n');
					});
					setInterval(() => {}, 1000);
				}
			`,
			);
			writeFileSync(
				ssh,
				`#!/bin/sh\nexec ${shellQuote(process.execPath)} --import ${shellQuote(fileURLToPath(import.meta.resolve("tsx")))} ${shellQuote(script)} "$@"\n`,
			);
			chmodSync(ssh, 0o755);
			let announced!: () => void;
			const ready = new Promise<void>((done) => {
				announced = done;
			});
			worker = createSshWorkerTransport(
				{ id: "fake", host: "fake.invalid" },
				{ sshBinary: ssh, shutdownGraceMs: 200 },
			).spawn(
				{
					...bulkFixtureSpec,
					telemetryContext: { sessionId: null, runId: "ssh-abort", agent: { role: "worker", id: "ssh-abort" } },
				},
				{ onAnnounce: () => announced() },
			);
			await ready;
			worker.abort();
			await worker.promise;
			ok(await waitFor(() => existsSync(marker), 2500), "remote cleanup must not depend on local SIGKILL");
			match(readFileSync(marker, "utf8"), /kill -TERM -424242/);
			doesNotMatch(readFileSync(commandFile, "utf8"), /NODE_DISABLE_COMPILE_CACHE/);
		} finally {
			worker?.abort();
			await worker?.promise;
			env.restore();
		}
	});

	const DETACH_SPOOL_MOD = fileURLToPath(new URL("../../src/worker/detach-spool.ts", import.meta.url));
	const TSX_LOADER_PATH = fileURLToPath(import.meta.resolve("tsx"));

	it("publishes one durable batch before acknowledging originals or repeats and fences a failed sync", async (t) => {
		const env = await isolatePancodeEnv();
		t.after(() => env.restore());
		const stateDir = join(env.dir, "state");
		const runId = "group-commit";
		const deliveryId = "b".repeat(32);
		const keys = deriveDeliveryKeys("a".repeat(64), deliveryId);
		const lock = acquireDeliveryClaim({ stateDir, runId, deliveryId });
		ok(lock.acquired);
		t.after(() => releaseDeliveryClaim(lock.claim));
		const dir = homeDeliveryPaths(stateDir, runId).deliveryStageDir(deliveryId);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const frame = (seq: number) => ({
			type: "delivery_record" as const,
			deliveryId,
			lane: "bulk" as const,
			file: "bulk.ndjson" as const,
			record: encryptDeliveryRecord({ key: keys.bulk, deliveryId, lane: "bulk", seq, plaintext: `line ${seq}` }).envelope,
		});
		const input = { stateDir, runId, deliveryId, keys, claim: lock.claim };
		const trace: string[] = [];
		const stage = createDeliveryStager({
			...input,
			fault(point) {
				if (point === "stage.publish.durable") trace.push("durable");
				if (point === "stage.publish.fsync" && trace.length) throw new Error("disk failed");
			},
		});
		const first = frame(1);
		await Promise.all(
			[first, first, frame(2)].map(async (record) => {
				const result = await stage(record);
				trace.push(`${result.status}:${result.seq}`);
			}),
		);
		deepStrictEqual(trace, ["durable", "staged:1", "duplicate:1", "staged:2"]);
		await rejects(stage(frame(3)), /disk failed/);
		await rejects(stage(frame(4)), /disk failed/);
		await recoverStageLog(lock.claim);
		const prior = await reconstructContiguousCursors(stateDir, runId, deliveryId, keys);
		strictEqual(prior.bulkSeq, 3);
		const resume = createDeliveryStager(input, prior);
		strictEqual((await resume(first)).status, "duplicate");
		strictEqual((await resume(frame(1))).status, "conflict");
		mkdirSync(join(dir, "bulk"));
		strictEqual(await recoverStageLog(lock.claim), "lost");
	});

	const makeNodeShim = (dir: string, name: string, body: string): string => {
		const script = join(dir, `${name}.mjs`);
		const bin = join(dir, name);
		writeFileSync(script, body);
		writeFileSync(bin, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"\n`);
		chmodSync(bin, 0o755);
		return bin;
	};

	const writeDetachRunner = (
		dir: string,
		name: string,
		fn: "runWorkerAttach" | "runWorkerReap",
		stateDir: string,
	): string => {
		const script = join(dir, `${name}.mts`);
		writeFileSync(
			script,
			`import { ${fn} } from ${JSON.stringify(DETACH_SPOOL_MOD)}; process.exit(await ${fn}(${JSON.stringify(stateDir)}));\n`,
		);
		return script;
	};

	const baseSshAttestation = (spec: WorkerSpec, pid: number): WorkerAttestation => {
		const unknown = { known: false } as const;
		return {
			...approvedIdentityForSpec(spec),
			protocolVersion: WORKER_PROTOCOL_VERSION,
			pid,
			processGroupId: pid,
			host: "ws",
			permissionHold: WORKER_PERMISSION_HOLD_VERSION,
			resources: {
				labels: [],
				cpuCount: unknown,
				totalMemoryBytes: unknown,
				freeMemoryBytes: unknown,
				gpuCount: unknown,
				vramBytes: unknown,
				residentModels: unknown,
			},
		};
	};

	for (const failure of ["stage.publish.fsync", "stage.claim.read", "stage.read"]) {
		it(`replays a finished worker once under the original claim after EIO at ${failure}`, {
			skip: process.platform === "win32",
		}, async (t) => {
			const env = await isolatePancodeEnv();
			t.after(() => env.restore());
			const runId = "stage-write-error";
			const spec = {
				...bulkFixtureSpec,
				telemetryContext: { sessionId: null, runId, agent: { role: "worker" as const, id: runId } },
			};
			const shim = join(env.dir, "worker.mts");
			const sshBinary = join(env.dir, "ssh");
			const starts = join(env.dir, "starts");
			writeFileSync(
				sshBinary,
				`#!/bin/sh\nexec ${shellQuote(process.execPath)} --import ${shellQuote(TSX_LOADER_PATH)} ${shellQuote(shim)} "$@"\n`,
				{ mode: 0o700 },
			);
			writeFileSync(
				shim,
				`
			import {appendFileSync} from "node:fs";
			import {createInterface} from "node:readline";
			import {openWorkerDetachSpool,runWorkerAttach} from ${JSON.stringify(DETACH_SPOOL_MOD)};
			import {workerSpecDigest,WORKER_DETACH_EXITED_MARKER} from "${new URL("../../src/lib/worker-wire/protocol.ts", import.meta.url).href}";
			const stateDir=${JSON.stringify(join(env.dir, "remote"))};
			const attach=process.argv.at(-1).endsWith("--attach");
			appendFileSync(${JSON.stringify(starts)},attach?"attach\\n":"launch\\n");
			if(attach) process.exit(await runWorkerAttach(stateDir));
			const rl=createInterface({input:process.stdin});
			const lines=rl[Symbol.asyncIterator]();
			const spec=JSON.parse((await lines.next()).value);
			const specDigest=workerSpecDigest(spec);
			const attestation={...${JSON.stringify(baseSshAttestation(spec, 515151))},specDigest};
			process.stderr.write(${JSON.stringify(CONTROL_FRAME_PREFIX)}+JSON.stringify({kind:"announce",attestation})+"\\n");
			await lines.next();
			const spool=openWorkerDetachSpool({...spec.detach,attempt:0,pid:process.pid,specDigest,stateDir,scheduleSweeper:false});
			const records=["one","two"].map(text=>spool.appendBulk(JSON.stringify({type:"message_end",message:{role:"assistant",content:text}})));
			const meta=await spool.finish(0);
			process.stdout.write(records.join(""));
			process.stderr.write(WORKER_DETACH_EXITED_MARKER+JSON.stringify(meta)+"\\n");
			rl.close();
			process.stdin.destroy();
		`,
			);
			let failed = false;
			const worker = createSshWorkerTransport(
				{ id: "ws", host: "ws.invalid" },
				{
					sshBinary,
					reconnectBudgetMs: 5_000,
					deliveryOptions: {
						fault(point) {
							if (point !== failure || failed) return;
							failed = true;
							throw Object.assign(new Error(`local I/O failed at ${point}`), { code: "EIO" });
						},
					},
				},
			).spawn(spec);
			t.after(() => worker.delivery?.releaseClaim());
			const result = await worker.promise;
			strictEqual(result.exitCode, 0, result.stderrTail);
			ok(failed);
			ok(worker.delivery?.getVerifiedMeta());
			const seen: unknown[] = [];
			for await (const event of worker.events) seen.push(event);
			deepStrictEqual(
				seen,
				["one", "two"].map((content) => ({ type: "message_end", message: { role: "assistant", content } })),
			);
			strictEqual(readFileSync(starts, "utf8"), "launch\nattach\n");
		});
	}

	it("replays the saved hook answer, stops on answer ENOSPC and ignores competing permission replies", {
		timeout: 30_000,
		skip: process.platform === "win32",
	}, async (t) => {
		const env = await isolatePancodeEnv();
		t.after(() => env.restore());
		const answer = { type: "hook_result", requestId: "q", effects: [] };
		const received = join(env.dir, "received");
		const shim = join(env.dir, "control.mts");
		const sshBinary = join(env.dir, "ssh");
		writeFileSync(
			sshBinary,
			`#!/bin/sh\nexec ${shellQuote(process.execPath)} --import ${shellQuote(TSX_LOADER_PATH)} ${shellQuote(shim)} "$@"\n`,
			{ mode: 0o700 },
		);
		writeFileSync(
			shim,
			`
			import {appendFileSync,readFileSync} from "node:fs";
			import {createInterface} from "node:readline";
			import {openWorkerDetachSpool} from ${JSON.stringify(DETACH_SPOOL_MOD)};
			import {workerSpecDigest,WORKER_DETACH_EXITED_MARKER,CONTROL_FRAME_PREFIX} from "${new URL("../../src/lib/worker-wire/protocol.ts", import.meta.url).href}";
			const cmd=process.argv.at(-1);
			if(cmd.includes("kill -0"))process.exit(0);
			const stateDir=${JSON.stringify(join(env.dir, "remote"))};
			const received=${JSON.stringify(received)};
			const lines=createInterface({input:process.stdin})[Symbol.asyncIterator]();
			const spec=JSON.parse((await lines.next()).value);
			const control=(frame)=>process.stderr.write(CONTROL_FRAME_PREFIX+JSON.stringify(frame)+"\\n");
			if(cmd.endsWith("--attach")){
				control({kind:"heartbeat"});
				const line=(await lines.next()).value;
				if(spec.runId==="control-lost") appendFileSync(received+".lost",line+"\\n");
				else {
					appendFileSync(received,line+"\\n");
					if(readFileSync(received,"utf8").trim().split("\\n").length===2)process.kill(process.pid,"SIGKILL");
				}
				process.stderr.write(WORKER_DETACH_EXITED_MARKER+readFileSync(stateDir+"/runs/remote-"+spec.runId+"/meta.json","utf8"));
			}else{
				const specDigest=workerSpecDigest(spec);
				control({kind:"announce",attestation:{...${JSON.stringify(baseSshAttestation(bulkFixtureSpec, 515151))},specDigest}});
				await lines.next();
				const spool=openWorkerDetachSpool({...spec.detach,attempt:0,pid:process.pid,specDigest,stateDir,scheduleSweeper:false});
				if(spec.detach.runId==="control-race"){
					process.stdout.write(spool.appendBulk(JSON.stringify({type:"pancode_permission_escalated",payload:{requestId:"card"}})));
					for await(const line of lines){
						if(JSON.parse(line).type==="steer")break;
						appendFileSync(received+".race",line+"\\n");
					}
					process.stderr.write(WORKER_DETACH_EXITED_MARKER+JSON.stringify(await spool.finish(0))+"\\n");
				}else{
					process.stdout.write(spool.appendBulk(JSON.stringify({type:"pancode_hook_request",payload:{requestId:"q",hookId:"fixture",point:"before_tool",tool:"read"}})));
					const line=(await lines.next()).value;
					if(line)appendFileSync(received,line+"\\n");
					await spool.finish(0);
					process.exit(255);
				}
			}
			process.stdin.destroy();
		`,
		);
		for (const runId of ["control-replay", "control-full", "control-lost"]) {
			const full = runId === "control-full";
			let calls = 0;
			let sent: boolean | undefined;
			let lostWrite = false;
			const worker = createSshWorkerTransport(
				{ id: "ws", host: "ws.invalid" },
				{
					sshBinary,
					reconnectBudgetMs: 5000,
					reconnectInitialDelayMs: 50,
					deliveryOptions: {
						fault(point) {
							if (full && point === "control.answer.fsync")
								throw Object.assign(new Error("control disk full"), { code: "ENOSPC" });
						},
					},
				},
			).spawn(
				{ ...bulkFixtureSpec, telemetryContext: { sessionId: null, runId, agent: { role: "worker", id: runId } } },
				{
					onHookRequest() {
						calls++;
						// Close the live stdin during send, before link-lost can reach the transport.
						const write =
							runId === "control-lost"
								? t.mock.method(Socket.prototype, "write", function (this: Socket) {
										lostWrite = true;
										this.destroy();
										throw Object.assign(new Error("closed stdin"), { code: "EPIPE" });
									})
								: null;
						try {
							sent = worker.send?.(answer);
						} finally {
							write?.mock.restore();
						}
					},
				},
			);
			t.after(() => worker.delivery?.releaseClaim());
			const result = await worker.promise;
			strictEqual(calls, 1, result.stderrTail);
			strictEqual(lostWrite, runId === "control-lost");
			strictEqual(sent, !full);
			if (full) match(result.pendingDelivery ?? "", /control disk full/);
			else {
				strictEqual(result.exitCode, 0, result.stderrTail);
				ok(worker.delivery?.getVerifiedMeta());
			}
			if (lostWrite) strictEqual(readFileSync(`${received}.lost`, "utf8"), `${JSON.stringify(answer)}\n`);
			deepStrictEqual(
				readFileSync(received, "utf8")
					.trim()
					.split("\n")
					.map((s) => JSON.parse(s)),
				[answer, answer, answer],
			);
		}

		const runId = "control-race";
		const worker = createSshWorkerTransport({ id: "ws", host: "ws.invalid" }, { sshBinary }).spawn({
			...bulkFixtureSpec,
			telemetryContext: { sessionId: null, runId, agent: { role: "worker", id: runId } },
		});
		t.after(() => worker.delivery?.releaseClaim());
		const approval = { type: "permission_decision", requestId: "card", decision: "approve" };
		deepStrictEqual((await worker.events.next()).value, {
			type: "pancode_permission_escalated",
			payload: { requestId: "card" },
		});
		strictEqual(worker.send?.(approval), true);
		strictEqual(worker.send?.({ ...approval, decision: "deny" }), false);
		strictEqual(worker.send?.({ ...approval, requestId: "unknown" }), false);
		strictEqual(worker.send?.({ type: "steer", sequence: 1, text: "continue" }), true);
		const result = await worker.promise;
		strictEqual(result.exitCode, 0, result.stderrTail);
		ok(worker.delivery);
		ok(worker.delivery.getVerifiedMeta());
		deepStrictEqual(readDeliveryControlAnswers(worker.delivery), [approval]);
		strictEqual(readFileSync(`${received}.race`, "utf8"), `${JSON.stringify(approval)}\n`);
	});

	// A reattached SSH process can exit before Node delivers the last bytes from its pipes.
	function exitedChannel() {
		const stdout = new PassThrough();
		const child = Object.assign(new EventEmitter(), { stdout, unref() {} });
		const worker = spawnWorkerProcess(
			"ssh",
			[],
			bulkFixtureSpec,
			{
				attachHandshake: { initialFrame: {}, attestation: baseSshAttestation(bulkFixtureSpec, 515151) },
				monotonicNow: Date.now,
			},
			{ take: () => child as unknown as ChildProcess, discard() {} },
		);
		child.emit("exit", 0, null);
		return { worker, stdout, close: () => child.emit("close", 0, null) };
	}

	it("keeps a final SSH evidence frame split across slow reads after exit", async (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
		const { worker, stdout, close } = exitedChannel();
		t.mock.timers.tick(1_500);
		stdout.write('{"type":"tool_execution_end",');
		t.mock.timers.tick(1_500);
		stdout.end('"toolCallId":"last"}\n');
		close();
		const received = [];
		for await (const frame of worker.events) received.push(frame);
		deepStrictEqual(received, [{ type: "tool_execution_end", toolCallId: "last" }]);
		const result = await worker.promise;
		strictEqual(result.exitCode, 0, result.stderrTail);
		strictEqual(result.evidenceIncomplete, undefined);
	});

	it("counts consumer progress while a full evidence queue holds stdout paused after exit", async (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
		const { worker, stdout, close } = exitedChannel();
		stdout.write('{"type":"tool_execution_end"}\n'.repeat(WORKER_EVENT_QUEUE_MAX_FRAMES + 1));
		ok(worker.bulkLaneStats?.().paused);
		let count = 0;
		for await (const _frame of worker.events) {
			count++;
			if (count < 4) t.mock.timers.tick(1_200);
			if (count === WORKER_EVENT_QUEUE_MAX_FRAMES + 1) close();
		}
		strictEqual(count, WORKER_EVENT_QUEUE_MAX_FRAMES + 1);
		strictEqual((await worker.promise).exitCode, 0);
	});

	it("fails closed on an idle SSH pipe and caps a continuously trickling one", async (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
		const idle = exitedChannel();
		const busy = exitedChannel();
		for (let second = 1; second <= 10; second++) {
			t.mock.timers.tick(1_000);
			if (second === 2) ok(idle.stdout.destroyed);
			if (second < 10) {
				ok(!busy.stdout.destroyed);
				busy.stdout.write('{"type":"tool_execution_end"}\n');
			}
		}
		for (const { worker, stdout } of [idle, busy]) {
			ok(stdout.destroyed);
			const result = await worker.promise;
			strictEqual(result.exitCode, 1);
			strictEqual(result.processCleanup?.pipeDrainIncomplete, true);
			match(result.evidenceIncomplete ?? "", /orchestrator did not read worker stdout within/u);
		}
	});

	const relayWorkerBody = (remoteState: string, dropFlag: string, disconnectLine: string): string =>
		[
			`const rw = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(WORKER_ENTRY)}], {`,
			`  detached: true, stdio: ["pipe", "pipe", "pipe"],`,
			`  env: { ...process.env, PANCODE_STATE_DIR: ${JSON.stringify(remoteState)} },`,
			`});`,
			`rw.unref(); process.stdin.pipe(rw.stdin); rw.stdout.pipe(process.stdout); rw.stderr.pipe(process.stderr);`,
			`const iv = setInterval(() => {`,
			`  if (!existsSync(${JSON.stringify(dropFlag)})) return;`,
			`  clearInterval(iv);`,
			`  process.stderr.write(${JSON.stringify(disconnectLine)}, () => process.exit(255));`,
			`}, 20);`,
			`rw.once("exit", (code) => { clearInterval(iv); process.exit(code ?? 1); });`,
		].join("\n");

	it("separates SSH pre-start failures, link drops and bare exit 255", {
		timeout: 15_000,
		skip: process.platform === "win32",
	}, async () => {
		const ev = (exitCode: number | null, channelFailure: string | null = null) => ({
			exitCode,
			abortedByOperator: false,
			stallKilled: false,
			timedOut: false,
			permissionFailure: false,
			policyDenied: null,
			stopReason: null,
			channelFailure,
		});
		strictEqual(resolveRunOutcome(ev(255)).detail, "exit code 255");

		const env = await isolatePancodeEnv("pancode-ssh-link-loss-");
		try {
			const sshSpec = {
				...bulkFixtureSpec,
				telemetryContext: { sessionId: null, runId: "ssh-link", agent: { role: "worker" as const, id: "ssh-link" } },
				connection: { ...bulkFixtureSpec.connection, lifecycle: "user-managed" as const },
			};
			const baseAtt = baseSshAttestation(sshSpec, 515151);
			const makeShim = (name: string, body: string) => makeNodeShim(env.dir, name, body);
			// The link ends once the worker is admitted; `attachExit` is what the host then says about the worker.
			const announceThen = (after: string, attachExit: number, killMarker?: string) => `
				import { createHash } from "node:crypto";
				import { createInterface } from "node:readline";
				import { writeFileSync } from "node:fs";
				const cmd = process.argv.at(-1) ?? "";
				${killMarker ? `if (cmd.includes("kill -0")) { writeFileSync(${JSON.stringify(killMarker)}, cmd); process.exit(0); }` : ""}
				if (cmd.includes("--attach")) process.exit(${attachExit});
				if (cmd.includes("--reap")) process.exit(0);
				const canonical = (v) => Array.isArray(v) ? "[" + v.map(canonical).join(",") + "]" : v && typeof v === "object" ? "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}" : JSON.stringify(v);
				createInterface({ input: process.stdin }).once("line", (line) => {
					const specDigest = createHash("sha256").update("pancode.workerSpec:" + canonical(JSON.parse(line))).digest("hex");
					const attestation = { ...${JSON.stringify(baseAtt)}, specDigest };
					process.stderr.write(${JSON.stringify(CONTROL_FRAME_PREFIX)} + JSON.stringify({ kind: "announce", attestation }) + "\\n");
					process.stdin.once("data", () => { ${after} });
				});`;
			const runSsh = (bin: string) =>
				createSshWorkerTransport({ id: "ws", host: "ws.invalid" }, { sshBinary: bin }).spawn(sshSpec).promise;

			// 1. Pre-start failure seals ssh_connect, not link loss.
			const pre = await runSsh(makeShim("ssh-pre", 'process.stderr.write("Permission denied.\\n"); process.exit(255);'));
			strictEqual(pre.channelFailure, "ssh_connect");
			strictEqual(
				resolveRunOutcome(ev(pre.exitCode, pre.channelFailure)).detail,
				"SSH connection to remote host failed before worker started",
			);
			strictEqual(resolveRunTerminalReason(ev(pre.exitCode, pre.channelFailure), null).terminalReason, "channel_failure");

			// 2. A dropped link whose host then reports a silent worker sets ssh_link and stops that worker.
			const killMarker = join(env.dir, "kill-marker");
			const drop = await runSsh(
				makeShim("ssh-drop", announceThen('process.stderr.write("Broken pipe\\n"); process.exit(255);', 75, killMarker)),
			);
			strictEqual(drop.channelFailure, "ssh_link");
			strictEqual(drop.remoteCleanupIncomplete, undefined);
			strictEqual(resolveRunOutcome(ev(drop.exitCode, drop.channelFailure)).detail, "SSH link to remote host lost");
			match(readFileSync(killMarker, "utf8"), /kill -TERM -515151/);

			// 2b. A stop the host refuses flags remoteCleanupIncomplete so retry cannot duplicate work.
			const unverifiedDrop = await runSsh(
				makeShim(
					"ssh-drop-uncleaned",
					`if ((process.argv.at(-1) ?? "").includes("kill -0")) process.exit(1);\n${announceThen('process.stderr.write("Broken pipe\\n"); process.exit(255);', 75)}`,
				),
			);
			strictEqual(unverifiedDrop.channelFailure, "ssh_link");
			strictEqual(unverifiedDrop.remoteCleanupIncomplete, true);

			// 3. A worker its host found dead (remote signal/OOM) is not described as a lost link.
			const oom = await runSsh(makeShim("ssh-oom", announceThen("process.exit(255);", 77)));
			strictEqual(oom.channelFailure, undefined);
			doesNotMatch(oom.stderrTail ?? "", /SSH link to host/);
		} finally {
			env.restore();
		}
	});

	it("recovers the answer and work over --attach after SIGKILL during a blocked final drain", {
		timeout: 45_000,
		skip: process.platform !== "linux",
	}, async (t) => {
		const env = await isolatePancodeEnv("pancode-frozen-drain-");
		t.after(() => env.restore());
		const cwd = join(env.dir, "checkout");
		mkdirSync(cwd);
		const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
		git("init", "-q", "-b", "work");
		writeFileSync(join(cwd, ".gitignore"), "output.bin\n");
		git("add", ".gitignore");
		git("-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "-qm", "base");
		const base = git("rev-parse", "HEAD");
		const runId = "run-frozen-drain";
		const remote = join(env.dir, "remote");
		const meta = join(remote, "runs", `remote-${runId}`, "meta.json");
		const trace = join(env.dir, "trace");
		const attach = writeDetachRunner(env.dir, "attach", "runWorkerAttach", remote);
		// Hold stdout completely still. A heartbeat after publication proves the worker
		// is alive in the drain, not between the rename and the directory sync.
		const sshBinary = makeNodeShim(
			env.dir,
			"ssh-frozen",
			`
			import { spawn } from "node:child_process";
			import { appendFileSync, existsSync } from "node:fs";
			const log = line => appendFileSync(${JSON.stringify(trace)}, line + "\\n");
			const cmd = process.argv.at(-1);
			if (cmd.includes("--attach")) {
				log("attach");
				const child = spawn(process.execPath, ["--import", ${JSON.stringify(TSX_LOADER_PATH)}, ${JSON.stringify(attach)}], {stdio: "inherit"});
				child.on("exit", code => process.exit(code ?? 1));
			} else if (cmd.includes("kill -0")) process.exit(0);
			else {
				log("start");
				const child = spawn(process.execPath, [${JSON.stringify(WORKER_ENTRY)}], {
					cwd: ${JSON.stringify(cwd)}, detached: true, env: {...process.env, PANCODE_STATE_DIR: ${JSON.stringify(remote)}}
				});
				process.stdin.pipe(child.stdin);
				child.stderr.pipe(process.stderr);
				let stderr = "";
				child.stderr.on("data", chunk => {
					stderr += chunk;
					if (chunk.includes('"heartbeat"') && existsSync(${JSON.stringify(meta)})) {
						log(stderr.includes(${JSON.stringify(WORKER_DETACH_EXITED_MARKER)}) ? "early marker" : "frozen");
						child.kill("SIGKILL");
					}
				});
				setTimeout(() => child.kill("SIGKILL"), 15000);
				child.on("exit", (code, signal) => { log(signal ?? code); process.exit(255); });
			}
		`,
		);
		const answer = "whole answer ".repeat(32_000).trim();
		await withModelFixture(async (url, requests) => {
			const spec = await dispatchedWorkerSpec(url, cwd, "external-delegation", "coder");
			const output = Buffer.alloc(150_000, 37);
			writeFileSync(join(cwd, "result.txt"), "changed\n");
			writeFileSync(join(cwd, "output.bin"), output);
			const worker = createSshWorkerTransport(
				{ id: "ws", host: "ws.invalid" },
				{ sshBinary, reconnectInitialDelayMs: 50, reconnectBudgetMs: 8_000 },
			).spawn(
				{
					...spec,
					telemetryContext: { sessionId: null, runId, agent: { role: "worker", id: runId } },
				},
				{
					cwd,
					deliveryContext: {
						sessionId: null,
						attempt: 0,
						agentId: spec.agentId,
						executionRole: "builder",
						origin: "internal",
						project: { id: runId, root: cwd, kind: "git-worktree", baseline: base },
						limits: spec.limits,
						protectedPaths: [],
						workReturn: {
							baseCommit: base,
							branch: "work",
							worktreePath: cwd,
							writeRoots: ["result.txt", "output.bin"],
							protectedPaths: [],
							declaredOutputs: ["output.bin"],
						},
					},
				},
			);
			const answers: string[] = [];
			try {
				for await (const event of worker.events) {
					const text = durableAssistantTextFromEvent(event);
					if (text) answers.push(text);
				}
				const result = await worker.promise;
				strictEqual(result.exitCode, 0, result.stderrTail);
				strictEqual(readFileSync(trace, "utf8"), "start\nfrozen\nSIGKILL\nattach\n");
				strictEqual(requests(), 1);
				deepStrictEqual(answers, [answer]);
				const verified = worker.delivery?.getVerifiedMeta();
				deepStrictEqual(verified?.meta, JSON.parse(readFileSync(meta, "utf8")));
				const work = verified?.work;
				ok(work?.manifest.complete && work.bundleBytes);
				strictEqual(work.manifest.tip, git("rev-parse", "HEAD"));
				strictEqual(work.manifest.entries.find((e) => e.path === "result.txt")?.sha256, sha256Hex("changed\n"));
				deepStrictEqual(work.filePayloads.get("output.bin"), output);
			} finally {
				worker.delivery?.releaseClaim();
			}
		}, answer);
	});

	it("real worker entry survives an SSH link drop (stderr EPIPE), replays frames on reattach, and handles abort + orphan reap (219b)", {
		timeout: 30_000,
		skip: process.platform === "win32",
	}, async () => {
		const env = await isolatePancodeEnv("pancode-ssh-detach-reattach-");
		// Slow HTTP model server: holds worker 1's first request until releaseModel, and holds abortWorker's request once holdAbortReq is set.
		let reqCount = 0;
		let holdAbortReq = false;
		let releaseModel!: () => void;
		let releaseModel2!: () => void;
		let modelRequested!: () => void;
		let modelRequested2!: () => void;
		const modelReady = new Promise<void>((resolve) => {
			modelRequested = resolve;
		});
		const modelReady2 = new Promise<void>((resolve) => {
			modelRequested2 = resolve;
		});
		const modelHold = new Promise<void>((resolve) => {
			releaseModel = resolve;
		});
		const modelHold2 = new Promise<void>((resolve) => {
			releaseModel2 = resolve;
		});
		const server = createServer(async (req, res) => {
			await readRequestBody(req);
			if (req.method !== "POST") {
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify({ data: [{ id: "fixture" }] }));
				return;
			}
			reqCount += 1;
			if (reqCount === 1) {
				modelRequested();
				await modelHold;
			} else if (holdAbortReq) {
				holdAbortReq = false;
				modelRequested2();
				await modelHold2;
			}
			res.setHeader("content-type", "text/event-stream");
			const chunk = {
				model: "fixture",
				choices: [{ index: 0, delta: { role: "assistant", content: "done — café ✓" }, finish_reason: "stop" }],
			};
			res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const modelUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		try {
			const detachRunId = "run-detach-219b";
			const remoteState = join(env.dir, "remote-state");
			mkdirSync(remoteState, { recursive: true });
			const attachScript = writeDetachRunner(env.dir, "remote-attach", "runWorkerAttach", remoteState);
			const dropFlag = join(env.dir, "drop-now");
			const attachAttemptsFile = join(env.dir, "attach-attempts");
			const sshShim = makeNodeShim(
				env.dir,
				"ssh-detach",
				[
					`import { spawn } from "node:child_process";`,
					`import { existsSync, readFileSync, writeFileSync } from "node:fs";`,
					`const cmd = process.argv.at(-1) ?? "";`,
					`if (cmd.includes("kill -0")) process.exit(0);`,
					`else if (cmd.includes("--attach")) {`,
					`  const count = existsSync(${JSON.stringify(attachAttemptsFile)}) ? Number(readFileSync(${JSON.stringify(attachAttemptsFile)}, "utf8")) : 0;`,
					`  writeFileSync(${JSON.stringify(attachAttemptsFile)}, String(count + 1));`,
					// First attach fails transiently (Wi-Fi down on wake); subsequent attaches run real runWorkerAttach.
					`  if (count === 0) { process.stderr.write("ssh: connect to host ws.invalid: Network is unreachable\\n"); process.exit(255); }`,
					`  const c = spawn(${JSON.stringify(process.execPath)}, ["--import", ${JSON.stringify(TSX_LOADER_PATH)}, ${JSON.stringify(attachScript)}], { stdio: "inherit" });`,
					`  c.once("exit", (code) => process.exit(code ?? 1));`,
					`} else {`,
					relayWorkerBody(remoteState, dropFlag, "client_loop: send disconnect: Broken pipe\n"),
					`}`,
				].join("\n"),
			);

			const baseRealSpec = await dispatchedWorkerSpec(modelUrl, env.dir, "external-delegation");
			const realSpec = {
				...baseRealSpec,
				telemetryContext: {
					sessionId: null,
					runId: detachRunId,
					agent: { role: "worker" as const, id: detachRunId },
				},
			};

			const spawned = createSshWorkerTransport(
				{ id: "ws", host: "ws.invalid" },
				{ sshBinary: sshShim, reconnectInitialDelayMs: 60, reconnectBudgetMs: 10_000 },
			).spawn(realSpec);

			const texts: string[] = [];
			let steerReceived = false;
			const drainEvents = (async () => {
				for await (const frame of spawned.events) {
					const msg = frame as { type?: string; message?: { role?: string; content?: unknown } };
					if (msg.type === "pancode_steer_received") steerReceived = true;
					if (msg.type === "message_end" && msg.message?.role === "assistant") {
						texts.push(JSON.stringify(msg.message.content));
					}
				}
			})();

			// Wait until real worker is admitted and mid-request, drop all 3 SSH pipes, wait for reattach (past 1 s
			// heartbeat tick so unguarded stderr EPIPE would kill the worker), send a post-drop steer, then release model.
			await modelReady;
			writeFileSync(dropFlag, "1");
			ok(await waitFor(() => spawned.isDetached?.() === true, 5_000), "entered detached state");
			ok(
				await waitFor(
					() =>
						existsSync(attachAttemptsFile) &&
						Number(readFileSync(attachAttemptsFile, "utf8")) >= 2 &&
						spawned.isDetached?.() === false,
					8_000,
				),
				"reattached live",
			);
			strictEqual(spawned.send?.({ type: "steer", text: "steer after reattach", sequence: 1 }), true);
			await sleep(1_200);
			releaseModel();

			const result = await spawned.promise;
			await drainEvents;
			strictEqual(result.exitCode, 0, result.stderrTail);
			strictEqual(result.channelFailure, undefined);
			strictEqual(spawned.isDetached?.(), false);
			strictEqual(steerReceived, true, "reattached worker must receive inbox steer after stdin EOF");
			strictEqual(Number(readFileSync(attachAttemptsFile, "utf8")), 2);
			ok(
				texts.some((t) => t.includes("done — café ✓")),
				`expected multibyte final message, got: ${texts.join(" | ")}`,
			);
			match(result.stderrTail ?? "", /continuing detached in spool mode/);

			// #41 v13/v5: reattach replays encrypted spool without deleting it; only a verified signed home receipt removes it.
			const remoteSpoolDir = join(remoteState, "runs", `remote-${detachRunId}`);
			try {
				strictEqual(
					existsSync(remoteSpoolDir),
					true,
					"remote spool must stay retained after reattach until signed receipt",
				);
				const encryptedBulk = readFileSync(join(remoteSpoolDir, "bulk.ndjson"), "utf8");
				ok(encryptedBulk.length > 0, "remote bulk.ndjson must be non-empty");
				strictEqual(encryptedBulk.includes("done — café ✓"), false, "on-disk bulk.ndjson must be encrypted");

				const delivery = spawned.delivery;
				ok(delivery !== undefined, "detachable SSH worker must expose delivery handle");
				const verified = delivery.getVerifiedMeta();
				ok(verified !== null, "reattach must verify FinalSpoolMeta before completing");
				strictEqual(verified.meta.exitCode, 0);
				match(verified.rootDigest, SHA256_HEX_RE);
				strictEqual(verified.meta.rootDigest, verified.rootDigest);

				const runAttachOnce = (lines: ReadonlyArray<unknown>): Promise<number | null> =>
					new Promise((resolve) => {
						const child = spawn(process.execPath, ["--import", TSX_LOADER_PATH, attachScript], {
							stdio: ["pipe", "pipe", "pipe"],
						});
						child.stdin.end(`${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
						child.once("close", resolve);
					});

				// Forged attach (wrong token & deliveryId) exits 2 and keeps the spool intact.
				strictEqual(
					await runAttachOnce([
						{
							type: "attach",
							runId: detachRunId,
							deliveryId: "f".repeat(32),
							token: "0".repeat(64),
							fromSeq: 0,
							fromControlSeq: 0,
						},
					]),
					2,
				);
				strictEqual(existsSync(remoteSpoolDir), true, "forged attach must leave spool intact");

				// Load home delivery credentials from runs/<runId>/{receipt-key.pem,token.enc}.
				const homePaths = homeDeliveryPaths(delivery.stateDir, detachRunId);
				const privateKeyPem = readHomeReceiptPrivateKeyPem(delivery.stateDir, detachRunId);
				const deliveryToken = unwrapHomeToken({
					privateKeyPem,
					runId: detachRunId,
					deliveryId: delivery.deliveryId,
					wrappedText: readOwnedRegularFileSync(homePaths.tokenPath).toString("utf8"),
				});
				// A previous process could have died after meta.json appeared but before syncing stage/.
				const record = readHomeDeliveryRecord(delivery.stateDir, detachRunId);
				ok(record);
				const syncs: string[] = [];
				const io = resolveHomeDeliveryIo();
				await rejects(
					stageAndVerifyFinalMeta({
						stateDir: delivery.stateDir,
						runId: detachRunId,
						delivery: record,
						keys: deriveDeliveryKeys(deliveryToken, delivery.deliveryId),
						meta: verified.meta,
						io: {
							fsyncFileSync(fd) {
								io.fsyncFileSync(fd);
								syncs.push("file");
							},
							fsyncDirSync(dir) {
								syncs.push(dir);
								throw Object.assign(new Error("stage parent sync failed"), { code: "EIO" });
							},
						},
					}),
					/stage parent sync failed/,
				);
				deepStrictEqual(syncs, ["file", homePaths.stageDir]);
				ok(existsSync(remoteSpoolDir));
				const receiptPayload = {
					kind: "home" as const,
					deliveryId: delivery.deliveryId,
					root: verified.rootDigest,
				};

				// Forged Ed25519 receipt (wrong keypair) exits 2 and must NOT remove the spool.
				const forgedKey = generateReceiptKeyPair();
				strictEqual(
					await runAttachOnce([
						{
							type: "receipt",
							runId: detachRunId,
							deliveryId: delivery.deliveryId,
							token: deliveryToken,
							receipt: receiptPayload,
							signature: signHomeReceipt(forgedKey.privateKeyPem, receiptPayload),
						},
					]),
					2,
				);
				strictEqual(existsSync(remoteSpoolDir), true, "forged Ed25519 receipt must not remove spool");

				// Legacy attach_ack frame is refused (exit 2 as handshake) and must NOT remove the spool.
				strictEqual(await runAttachOnce([{ type: "attach_ack" }]), 2);
				await runAttachOnce([
					{
						type: "attach",
						runId: detachRunId,
						deliveryId: delivery.deliveryId,
						token: deliveryToken,
						fromSeq: verified.meta.finalBulkSeq,
						fromControlSeq: verified.meta.finalControlSeq,
					},
					{ type: "attach_ack" },
				]);
				strictEqual(existsSync(remoteSpoolDir), true, "legacy attach_ack must not remove spool");

				// Verified Ed25519 signed home receipt removes the remote spool and leaves a receipt tombstone.
				const confirmed = await sendSshDeliveryReceipt(
					{ id: "ws", host: "ws.invalid" },
					{
						type: "receipt",
						runId: detachRunId,
						deliveryId: delivery.deliveryId,
						token: deliveryToken,
						receipt: receiptPayload,
						signature: signHomeReceipt(privateKeyPem, receiptPayload),
					},
					sshShim,
				);
				strictEqual(confirmed.deliveryId, delivery.deliveryId);
				strictEqual(confirmed.root, verified.rootDigest);
				strictEqual(existsSync(remoteSpoolDir), false, "verified signed home receipt must remove remote spool");
				strictEqual(
					existsSync(join(remoteState, "runs", detachRunId, `receipt-${delivery.deliveryId}.json`)),
					true,
					"verified signed home receipt must leave receipt tombstone",
				);
			} finally {
				spawned.delivery?.releaseClaim();
			}

			// Host abort during reconnect must settle without channelFailure: "ssh_link".
			holdAbortReq = true;
			const abortDropFlag = join(env.dir, "abort-drop");
			const abortShim = makeNodeShim(
				env.dir,
				"ssh-abort-reconnect",
				[
					`import { spawn } from "node:child_process";`,
					`import { existsSync } from "node:fs";`,
					`const cmd = process.argv.at(-1) ?? "";`,
					`if (cmd.includes("kill -0")) { const k = spawn("/bin/sh", ["-c", cmd], { stdio: "ignore" }); k.once("exit", (code) => process.exit(code ?? 0)); }`,
					`else if (cmd.includes("--attach")) { setTimeout(() => process.exit(255), 50); } else {`,
					relayWorkerBody(remoteState, abortDropFlag, "Broken pipe\n"),
					`}`,
				].join("\n"),
			);
			const abortWorker = createSshWorkerTransport(
				{ id: "ws", host: "ws.invalid" },
				{ sshBinary: abortShim, reconnectInitialDelayMs: 2_000, reconnectBudgetMs: 10_000 },
			).spawn({
				...realSpec,
				telemetryContext: {
					sessionId: null,
					runId: "run-abort-219b",
					agent: { role: "worker" as const, id: "run-abort-219b" },
				},
			});
			await modelReady2;
			writeFileSync(abortDropFlag, "1");
			ok(await waitFor(() => abortWorker.isDetached?.() === true, 8_000), "entered detached reconnect");
			abortWorker.abort();
			releaseModel2();
			const abortedResult = await abortWorker.promise;
			strictEqual(abortedResult.channelFailure, undefined);

			// Orphan recovery collects remoteOrphans for abandoned SSH rows (`--reap` enforces freshness on the remote host).
			const ledger = openRunRegistry({ maxRuns: 10 });
			const orphanRow = ledger.create({
				agentId: "coder",
				executionRole: "builder",
				task: "orphan-ssh",
				connectionId: "c",
				wireModelId: "m",
				runtimeId: "r",
				runtimeKind: "http",
				sessionId: null,
				cwd: env.dir,
			});
			ledger.update(orphanRow.id, {
				status: "running",
				pid: 999_999,
				host: { id: "ws", kind: "ssh", host: "ws.invalid" },
				remotePid: 818181,
				remoteProcessGroupId: 818181,
			});
			const recovered = recoverAbandonedRuns(ledger);
			strictEqual(recovered.remoteOrphans.length, 1);
			strictEqual(recovered.remoteOrphans[0]?.hostId, "ws");
			strictEqual(recovered.remoteOrphans[0]?.processGroupId, 818181);
		} finally {
			releaseModel();
			releaseModel2();
			server.closeAllConnections?.();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			env.restore();
		}
	});

	it("repairs only the torn inbox suffix before the next append and before final freeze", async (t) => {
		const env = await isolatePancodeEnv();
		t.after(() => env.restore());
		const stateDir = join(env.dir, "remote");
		const runId = "inbox-repair";
		const deliveryId = "d".repeat(32);
		const token = "a".repeat(64);
		const keys = deriveDeliveryKeys(token, deliveryId);
		const paths = remoteSpoolPaths(runId, stateDir);
		const spool = openWorkerDetachSpool({
			runId,
			deliveryId,
			token,
			stateDir,
			attempt: 0,
			pid: process.pid,
			specDigest: "e".repeat(64),
			receiptPublicKey: generateReceiptKeyPair().publicKeyBase64,
			scheduleSweeper: false,
		});
		const append = createInboxAppender({ paths, deliveryId, keys });
		const torn = createInboxAppender({
			paths,
			deliveryId,
			keys,
			storeOptions: {
				fault(point) {
					if (point !== "record.fsync") return;
					truncateSync(paths.inbox, statSync(paths.inbox).size - 9);
					throw Object.assign(new Error("inbox full"), { code: "ENOSPC" });
				},
			},
		});
		const control = (sequence: number) => `${JSON.stringify({ type: "steer", sequence, text: "continue" })}\n`;
		await append(control(1));
		const first = readFileSync(paths.inbox, "utf8");
		await rejects(torn(control(2)), /inbox full/);
		await append(control(2));
		const both = readFileSync(paths.inbox, "utf8");
		ok(both.startsWith(first));
		await rejects(torn(control(3)), /inbox full/);
		const meta = await spool.finish(0);
		strictEqual(readFileSync(paths.inbox, "utf8"), both);
		strictEqual(meta.lanes.inbox.count, 2);
		strictEqual(meta.lanes.inbox.sha256, sha256Hex(both));
	});

	it("delivers permission_decision over attach inbox after stdin EOF and marks attach live (219b)", {
		timeout: 15_000,
		skip: process.platform === "win32",
	}, async () => {
		const env = await isolatePancodeEnv("pancode-detach-perm-");
		try {
			const remoteState = join(env.dir, "remote-state");
			const runId = "perm-reattach-1";
			const deliveryId = "11223344556677889900aabbccddeeff";
			const token = "11223344556677889900aabbccddeeff00112233445566778899aabbccddeeff";
			const { publicKeyBase64: receiptPublicKey } = generateReceiptKeyPair();
			const demux = createWorkerStdinDemux();
			const decisions: Array<{ requestId: string; decision: string }> = [];
			demux.onPermissionDecision((d) => decisions.push({ requestId: d.requestId, decision: d.decision }));
			const spec = await dispatchedWorkerSpec("http://127.0.0.1:1", env.dir, "external-delegation");
			demux.feed(`${JSON.stringify(spec)}\n`);
			await demux.readSpec();
			// Simulate SSH drop (stdin EOF closes demux), then detach reopen + inbox tail.
			demux.eof();
			let failInboxSync = true;
			let syncAttempts = 0;
			const spool = openWorkerDetachSpool({
				runId,
				deliveryId,
				attempt: 0,
				specDigest: workerSpecDigest(spec),
				token,
				receiptPublicKey,
				pid: process.pid,
				stateDir: remoteState,
				scheduleSweeper: false,
				fault(point) {
					if (point === "inbox.poll.fsync" && failInboxSync) {
						syncAttempts++;
						throw Object.assign(new Error("inbox sync failed"), { code: "EIO" });
					}
				},
			});
			strictEqual(spool.isAttachLive(), false);
			demux.reopen();
			spool.startInboxTail((line) => demux.feed(`${line}\n`));

			const attachScript = writeDetachRunner(env.dir, "attach-perm", "runWorkerAttach", remoteState);
			const attach = spawn(process.execPath, ["--import", TSX_LOADER_PATH, attachScript], {
				stdio: ["pipe", "pipe", "pipe"],
			});
			let finalMeta: Awaited<ReturnType<typeof spool.finish>> | null = null;
			try {
				attach.stdin.write(
					`${JSON.stringify({ type: "attach", runId, deliveryId, token, fromSeq: 0, fromControlSeq: 0 })}\n`,
				);
				ok(await waitFor(() => spool.isAttachLive(), 5_000), "attach must mark spool live to pause orphan cap");
				attach.stdin.write(
					`${JSON.stringify({ type: "permission_decision", requestId: "req-post-drop", decision: "approve" })}\n`,
				);
				ok(await waitFor(() => syncAttempts >= 2, 5_000));
				deepStrictEqual(decisions, [], "visible but unsynced decisions must not reach the demux");
				failInboxSync = false;
				ok(await waitFor(() => decisions.length === 1, 5_000), "worker demux must receive permission_decision post-EOF");
				demux.feed(`${JSON.stringify({ type: "permission_decision", requestId: "req-post-drop", decision: "approve" })}\n`);
				deepStrictEqual(decisions, [{ requestId: "req-post-drop", decision: "approve" }]);
				const encryptedInbox = readFileSync(join(spool.dir, "inbox.ndjson"), "utf8");
				ok(encryptedInbox.length > 0, "inbox.ndjson must contain the encrypted permission_decision");
				strictEqual(encryptedInbox.includes("req-post-drop"), false, "on-disk inbox.ndjson must be encrypted");
			} finally {
				finalMeta = await spool.finish(0);
				attach.stdin.end();
				await new Promise((resolve) => attach.once("close", resolve));
			}
			strictEqual(existsSync(join(spool.dir, "meta.json")), true, "meta.json must be published atomically");
			strictEqual(existsSync(spool.dir), true, "spool must remain retained after finish");
			strictEqual(finalMeta?.exitCode, 0);
			strictEqual(finalMeta?.deliveryId, deliveryId);
		} finally {
			env.restore();
		}
	});

	it("reaps live remote worker on unconfirmed attach exit (stale/spool-gone) and keeps spool if kill fails (219b)", {
		timeout: 15_000,
		skip: process.platform === "win32",
	}, async () => {
		const env = await isolatePancodeEnv("pancode-attach-stale-reap-");
		try {
			const sshSpec = {
				...bulkFixtureSpec,
				telemetryContext: {
					sessionId: null,
					runId: "stale-reap-1",
					agent: { role: "worker" as const, id: "stale-reap-1" },
				},
				connection: { ...bulkFixtureSpec.connection, lifecycle: "user-managed" as const },
			};
			const baseAtt = baseSshAttestation(sshSpec, 525252);
			const killLog = join(env.dir, "kill-log");
			const reapLog = join(env.dir, "reap-log");
			const envLog = join(env.dir, "env-log");
			const prevSock = process.env.SSH_AUTH_SOCK;
			const prevKrb = process.env.KRB5CCNAME;
			process.env.SSH_AUTH_SOCK = "/tmp/test-agent.sock";
			process.env.KRB5CCNAME = "FILE:/tmp/krb5cc_test";
			const makeStaleShim = (name: string, killExit: number) =>
				makeNodeShim(
					env.dir,
					name,
					[
						`import { createHash } from "node:crypto";`,
						`import { writeFileSync } from "node:fs";`,
						`import { createInterface } from "node:readline";`,
						`const canonical = (v) => Array.isArray(v) ? "[" + v.map(canonical).join(",") + "]" : v && typeof v === "object" ? "{" + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}" : JSON.stringify(v);`,
						`const cmd = process.argv.at(-1) ?? "";`,
						`if (cmd.includes("kill -0")) { writeFileSync(${JSON.stringify(killLog)}, cmd); writeFileSync(${JSON.stringify(envLog)}, (process.env.SSH_AUTH_SOCK ?? "") + "|" + (process.env.KRB5CCNAME ?? "")); process.exit(${killExit}); }`,
						`else if (cmd.includes("--reap")) { createInterface({ input: process.stdin }).once("line", (line) => { writeFileSync(${JSON.stringify(reapLog)}, line + "|" + (process.env.KRB5CCNAME ?? "")); process.exit(0); }); }`,
						`else if (cmd.includes("--attach")) {`,
						`  createInterface({ input: process.stdin }).once("line", () => {`,
						`    process.stderr.write("[worker] detached worker heartbeat stale\\n", () => process.exit(75));`,
						`  });`,
						`} else {`,
						`  createInterface({ input: process.stdin }).once("line", (line) => {`,
						`    const specDigest = createHash("sha256").update("pancode.workerSpec:" + canonical(JSON.parse(line))).digest("hex");`,
						`    const att = { ...${JSON.stringify(baseAtt)}, specDigest };`,
						`    process.stderr.write(${JSON.stringify(CONTROL_FRAME_PREFIX)} + JSON.stringify({ kind: "announce", attestation: att }) + "\\n");`,
						`    setTimeout(() => process.stderr.write("Broken pipe\\n", () => process.exit(255)), 600);`,
						`  });`,
						`}`,
					].join("\n"),
				);

			try {
				// When killRemote fails, remoteCleanupIncomplete is true, full SSH env (SOCK + KRB5CCNAME) is forwarded, and --reap is NOT called.
				const failRes = await createSshWorkerTransport(
					{ id: "ws", host: "ws.invalid" },
					{ sshBinary: makeStaleShim("stale-kill-fail", 1), reconnectInitialDelayMs: 30, reconnectBudgetMs: 5_000 },
				).spawn(sshSpec).promise;
				strictEqual(failRes.channelFailure, "ssh_link");
				strictEqual(failRes.remoteCleanupIncomplete, true);
				match(readFileSync(killLog, "utf8"), /kill -TERM -525252/);
				strictEqual(
					readFileSync(envLog, "utf8"),
					"/tmp/test-agent.sock|FILE:/tmp/krb5cc_test",
					"full process.env (SSH_AUTH_SOCK + KRB5CCNAME) must reach remote kill",
				);
				strictEqual(existsSync(reapLog), false, "must never remove spool when worker may still be alive");

				// When killRemote succeeds, worker is reaped and --reap cleans the dead worker's spool with full env.
				const okRes = await createSshWorkerTransport(
					{ id: "ws", host: "ws.invalid" },
					{ sshBinary: makeStaleShim("stale-kill-ok", 0), reconnectInitialDelayMs: 30, reconnectBudgetMs: 5_000 },
				).spawn(sshSpec).promise;
				strictEqual(okRes.channelFailure, "ssh_link");
				strictEqual(okRes.remoteCleanupIncomplete, undefined);
				match(readFileSync(reapLog, "utf8"), /FILE:\/tmp\/krb5cc_test$/);
			} finally {
				if (prevSock === undefined) Reflect.deleteProperty(process.env, "SSH_AUTH_SOCK");
				else process.env.SSH_AUTH_SOCK = prevSock;
				if (prevKrb === undefined) Reflect.deleteProperty(process.env, "KRB5CCNAME");
				else process.env.KRB5CCNAME = prevKrb;
			}
		} finally {
			env.restore();
		}
	});

	it("admits one spool reclaimer at a time after SIGKILL and recovers a torn lock", {
		timeout: 20_000,
		skip: process.platform === "win32",
	}, async (t) => {
		const env = await isolatePancodeEnv("pancode-spool-owner-");
		t.after(() => env.restore());
		const paths = remoteSpoolPaths("race-reclaim", env.dir);
		const trace = join(env.dir, "owners");
		const script = `
			import { once } from "node:events";
			import { appendFileSync } from "node:fs";
			import { setTimeout as sleep } from "node:timers/promises";
			import { remoteSpoolPaths, withSpoolLockAsync } from "${new URL("../../src/worker/detach-store.ts", import.meta.url).href}";
			const paths = remoteSpoolPaths("race-reclaim", ${JSON.stringify(env.dir)});
			process.stdout.write("ready");
			await once(process.stdin, "data");
			await withSpoolLockAsync(paths, async () => {
				if (process.argv[1] === "owner") process.kill(process.pid, "SIGKILL");
				const log = event => appendFileSync(${JSON.stringify(trace)}, event + ":" + process.pid + "\\n");
				log("enter");
				await sleep(125);
				log("leave");
			});
		`;
		const peer = (mode: string) => {
			const child = spawn(process.execPath, ["--import", TSX_LOADER_PATH, "--input-type=module", "-e", script, mode], {
				stdio: ["pipe", "pipe", "inherit"],
			});
			t.after(() => child.kill("SIGKILL"));
			return { child, ready: once(child.stdout, "data"), exit: once(child, "exit") };
		};
		const owner = peer("owner");
		const contenders = [peer("waiter"), peer("waiter")];
		await Promise.all([owner.ready, ...contenders.map((p) => p.ready)]);
		owner.child.stdin.end("go");
		deepStrictEqual(await owner.exit, [null, "SIGKILL"]);
		const lock = `${paths.dir}.lock`;
		ok(existsSync(lock));
		for (const { child } of contenders) child.stdin.end("go");
		for (const { exit } of contenders) deepStrictEqual(await exit, [0, null]);
		match(readFileSync(trace, "utf8"), /^enter:(\d+)\nleave:\1\nenter:(\d+)\nleave:\2\n$/u);
		strictEqual(existsSync(lock), false);

		writeFileSync(lock, '{"pid":', { mode: 0o600 });
		const stale = new Date(Date.now() - 60_000);
		utimesSync(lock, stale, stale);
		await withSpoolLockAsync(paths, () => strictEqual(JSON.parse(readFileSync(lock, "utf8")).pid, process.pid));
		strictEqual(existsSync(lock), false);
	});

	it("rejects pgid <= 1, guards reap by meta.json freshness (no PID-reuse kill), and expires unattached spools (219b)", {
		timeout: 15_000,
		skip: process.platform === "win32",
	}, async () => {
		const env = await isolatePancodeEnv("pancode-reap-guard-");
		const otherWorker = spawn(
			process.execPath,
			["-e", 'process.title="pancode-worker:other"; setInterval(() => {}, 1000);'],
			{ detached: true, stdio: "ignore" },
		);
		try {
			// pgid <= 1 or non-integer must be refused before invoking ssh (never kill -TERM -1).
			for (const badPgid of [1, 0, -5, 1.5]) {
				const err = await killRemoteWorkerGroup({ id: "ws", host: "ws.invalid" }, 5000, badPgid, "/nonexistent/ssh");
				match(err ?? "", /invalid remote pid or process group/i);
			}

			const remoteState = join(env.dir, "remote-state");
			ok(otherWorker.pid !== undefined && otherWorker.pid > 1);
			const workerPid = otherWorker.pid;
			await sleep(100);

			// v1 fencing + monotonic 8h boottime expiry via injectable SpoolClock.
			let fakeBootId = "boot-test-1";
			let fakeBootMs = 1_000_000;
			let fakeWallMs = 1_700_000_000_000;
			const fakeClock: SpoolClock = {
				bootId: () => fakeBootId,
				bootElapsedMs: () => fakeBootMs,
				wallNowMs: () => fakeWallMs,
			};
			const v1RunId = "reap-v1-fenced";
			const v1DeliveryId = "abcdef0123456789abcdef0123456789";
			const v1Token = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
			const { publicKeyBase64: v1ReceiptKey } = generateReceiptKeyPair();
			const v1Spool = openWorkerDetachSpool({
				runId: v1RunId,
				deliveryId: v1DeliveryId,
				attempt: 0,
				specDigest: sha256Hex("reap-v1-spec"),
				token: v1Token,
				receiptPublicKey: v1ReceiptKey,
				pid: workerPid,
				processGroupId: workerPid,
				stateDir: remoteState,
				clock: fakeClock,
				scheduleSweeper: false,
			});
			const runReapInProcess = (targetRunId: string): Promise<number> => {
				const stdin = Readable.from([
					`${JSON.stringify({ type: "reap", runId: targetRunId, pid: workerPid, processGroupId: workerPid })}\n`,
				]);
				const stderr = new PassThrough();
				return runWorkerReap(remoteState, { clock: fakeClock, stdin, stderr });
			};

			// Active v1 spool is fenced from legacy reap: exit 1, worker still alive, spool intact.
			strictEqual(await runReapInProcess(v1RunId), 1);
			strictEqual(processAlive(workerPid), true, "v1 fencing must not kill active v1 worker");
			strictEqual(existsSync(v1Spool.dir), true, "v1 fencing must not remove active v1 spool");

			// Finalized non-expired v1 spool is also fenced from legacy reap.
			const v1Meta = await v1Spool.finish(0);
			strictEqual(await runReapInProcess(v1RunId), 1);
			strictEqual(processAlive(workerPid), true, "v1 fencing must not kill finalized v1 worker");
			strictEqual(existsSync(v1Spool.dir), true, "v1 fencing must not remove finalized non-expired v1 spool");

			// Monotonic 8h expiry: wall-clock skew (+/-24h) does not expire at 7h 59m; exact 8h 00m expires & sweeps.
			const lease = {
				finishedBootId: v1Meta.finishedBootId,
				finishedMonotonicMs: v1Meta.finishedMonotonicMs,
				expiresAfterMs: v1Meta.expiresAfterMs,
			};
			strictEqual(lease.expiresAfterMs, DELIVERY_TTL_MS);
			fakeBootMs = v1Meta.finishedMonotonicMs + DELIVERY_TTL_MS - 60_000;
			for (const wallSkew of [24 * 60 * 60 * 1000, -24 * 60 * 60 * 1000]) {
				fakeWallMs = 1_700_000_000_000 + wallSkew;
				const evalActive = evaluateSpoolExpiry(lease, fakeClock);
				strictEqual(evalActive.state, "active");
				strictEqual(evalActive.expired, false);
				strictEqual(evalActive.remainingMs, 60_000);
				const sweepBefore = sweepExpiredRemoteSpools(remoteState, fakeClock);
				deepStrictEqual(sweepBefore.purgedSpools, []);
				strictEqual(existsSync(v1Spool.dir), true, "spool must stay intact at 7h 59m regardless of wall-clock skew");
			}

			// Boot ID change (reboot / unknown age) fails closed.
			fakeBootId = "boot-test-2";
			const evalReboot = evaluateSpoolExpiry(lease, fakeClock);
			strictEqual(evalReboot.state, "unknown_age");
			strictEqual(evalReboot.expired, true);
			strictEqual(evalReboot.reason, "boot_changed");

			// At exact 8h 00m on the same boot, spool expires and sweepExpiredRemoteSpools removes the spool dir.
			fakeBootId = "boot-test-1";
			fakeBootMs = v1Meta.finishedMonotonicMs + DELIVERY_TTL_MS;
			const evalExpired = evaluateSpoolExpiry(lease, fakeClock);
			strictEqual(evalExpired.state, "expired");
			strictEqual(evalExpired.expired, true);
			strictEqual(evalExpired.remainingMs, 0);
			strictEqual(evalExpired.reason, "ttl_elapsed");
			await withSpoolLockAsync(remoteSpoolPaths(v1RunId, remoteState), () => {
				deepStrictEqual(sweepExpiredRemoteSpools(remoteState, fakeClock).purgedSpools, []);
				ok(existsSync(v1Spool.dir), "the expiry sweep must respect the writer's lock");
			});
			const sweepAfter = sweepExpiredRemoteSpools(remoteState, fakeClock);
			deepStrictEqual(sweepAfter.purgedSpools, [v1RunId]);
			strictEqual(existsSync(v1Spool.dir), false, "sweepExpiredRemoteSpools must remove expired spool dir at 8h 00m");

			// Legacy non-v1 orphan reap guard: stale meta.json PID-reuse protection, live-attach refusal, and fresh-meta reap.
			const runId = "reap-stale-pid-reuse";
			const legacySpoolDir = join(remoteState, "runs", `remote-${runId}`);
			mkdirSync(legacySpoolDir, { recursive: true, mode: 0o700 });
			const legacyMetaPath = join(legacySpoolDir, "meta.json");
			const legacyInboxPath = join(legacySpoolDir, "inbox.ndjson");
			writeFileSync(
				legacyMetaPath,
				JSON.stringify({
					runId,
					tokenSha256: sha256Hex("abcdef0123456789abcdef0123456789"),
					pid: workerPid,
					state: "running",
					exitCode: null,
				}),
				{ mode: 0o600 },
			);
			writeFileSync(legacyInboxPath, "", { mode: 0o600 });
			// Backdate meta.json > 5 s to simulate an OOM/SIGKILLed worker whose PID was reused by another pancode-worker.
			const staleAt = new Date(Date.now() - 10_000);
			utimesSync(legacyMetaPath, staleAt, staleAt);

			const reapScript = writeDetachRunner(env.dir, "reap-runner", "runWorkerReap", remoteState);
			const reapPayload = { type: "reap", runId, pid: workerPid, processGroupId: workerPid };
			const runReap = (): Promise<number | null> =>
				new Promise((resolve) => {
					const child = spawn(process.execPath, ["--import", TSX_LOADER_PATH, reapScript], {
						stdio: ["pipe", "pipe", "pipe"],
					});
					child.stdin.end(`${JSON.stringify(reapPayload)}\n`);
					child.once("close", resolve);
				});

			// 1. Stale meta.json + live pancode-worker PID -> incomplete (exit 1), other worker NOT signalled!
			strictEqual(await runReap(), 1);
			strictEqual(processAlive(workerPid), true, "reap must never kill another run's worker when meta.json is stale");

			// 2. Fresh meta.json + live attach (fresh inbox.ndjson mtime) -> refused (exit 1), worker NOT signalled.
			const nowAt = new Date();
			utimesSync(legacyMetaPath, nowAt, nowAt);
			utimesSync(legacyInboxPath, nowAt, nowAt);
			strictEqual(await runReap(), 1);
			strictEqual(existsSync(legacySpoolDir), true);

			// 3. Fresh meta.json + no live attach (stale inbox.ndjson mtime) -> reaped (exit 0) and spool removed.
			utimesSync(legacyInboxPath, 0, 0);
			utimesSync(legacyMetaPath, new Date(), new Date());
			strictEqual(await runReap(), 0);
			strictEqual(processAlive(workerPid), false, "live worker with fresh meta.json must be reaped");
			strictEqual(existsSync(legacySpoolDir), false);
		} finally {
			try {
				if (otherWorker.pid) process.kill(-otherWorker.pid, "SIGKILL");
			} catch {}
			env.restore();
		}
	});

	it("retains final ordinary stderr without accepting partial control frames", async () => {
		for (const text of ["fatal: final diagnostic", `${CONTROL_FRAME_PREFIX}{"kind":"heartbeat"}`]) {
			let controls = 0;
			const worker = spawnWorkerProcess(
				process.execPath,
				["-e", `process.stderr.write(${JSON.stringify(text)}, () => process.exit(1));`],
				bulkFixtureSpec,
				{
					onControl: () => {
						controls++;
					},
				},
			);
			const result = await worker.promise;
			strictEqual(controls, 0);
			if (!text.startsWith(CONTROL_FRAME_PREFIX)) ok(result.stderrTail?.includes(text));
		}
	});

	it("reports the frame actually written, its errno and the worker's typed stdout failure (#425)", {
		timeout: 15_000,
	}, async () => {
		const child = `
const [prefix, identity] = process.argv.slice(1);
require("node:readline").createInterface({ input: process.stdin }).once("line", () => {
  const unknown = { known: false };
  const attestation = { ...JSON.parse(identity), protocolVersion: ${WORKER_PROTOCOL_VERSION}, pid: process.pid,
    processGroupId: process.pid, host: "fixture", permissionHold: ${WORKER_PERMISSION_HOLD_VERSION}, resources: { labels: [], cpuCount: unknown,
    totalMemoryBytes: unknown, freeMemoryBytes: unknown, gpuCount: unknown, vramBytes: unknown, residentModels: unknown } };
  process.stderr.write(prefix + JSON.stringify({ kind: "announce", attestation }) + "\\n");
  process.stderr.write('[worker] bulk lane failure {"failure":"backlog-full","errno":null,"frameType":"tool_execution_end"}\\n');
  process.stdin.destroy();
  setTimeout(() => process.exit(1), 400);
});
`;
		const facts: EventPayload<"worker.channel_failed">[] = [];
		const worker = spawnWorkerProcess(
			process.execPath,
			["-e", child, CONTROL_FRAME_PREFIX, JSON.stringify(approvedIdentityForSpec(bulkFixtureSpec))],
			bulkFixtureSpec,
			{ onChannelFailure: (fact) => facts.push(fact) },
		);
		const deadline = Date.now() + 5_000;
		while (!facts.some((fact) => fact.lane === "stdout") && Date.now() < deadline) await sleep(20);
		await sleep(50);
		for (let index = 0; index < 20 && !facts.some((fact) => fact.lane === "stdin"); index++) {
			worker.send?.({ type: "steer", text: "x".repeat(65_536) });
			await sleep(20);
		}
		await worker.promise;
		for (const fact of facts) ok(validPayload("worker.channel_failed", fact), JSON.stringify(fact));
		deepStrictEqual(
			facts.find((fact) => fact.lane === "stdout"),
			{
				lane: "stdout",
				frameType: "tool_execution_end",
				errno: null,
				afterExit: false,
				failure: "backlog-full",
			},
		);
		const stdin = facts.find((fact) => fact.lane === "stdin");
		ok(stdin, JSON.stringify(facts));
		strictEqual(stdin.frameType, "steer");
		strictEqual(stdin.failure, "write-failed");
		strictEqual(stdin.errno, "EPIPE");
	});
});

describe("bulk-lane backpressure", { concurrency: 3 }, () => {
	it("delivers every tool result intact and in order through a paused lane", { timeout: 30_000 }, async () => {
		const count = 6000;
		const worker = spawnBulkFixture("burst", count);
		// A consumer that has not started yet backs the evidence up past the soft bound.
		ok(await waitFor(() => worker.bulkLaneStats?.().paused === true, 10_000), "the evidence backlog pauses the lane");
		const ids: string[] = [];
		let bigResults = 0;
		for await (const frame of worker.events) {
			const event = frame as { toolCallId: string; result: { text: string } };
			ids.push(event.toolCallId);
			if (event.result.text.length > 1000) {
				strictEqual(event.result.text, "é𝄞x".repeat((1024 * 1024) / 8));
				bigResults += 1;
			}
		}
		const result = await worker.promise;
		deepStrictEqual(
			ids,
			Array.from({ length: count }, (_, i) => `call-${i}`),
		);
		strictEqual(bigResults, count / 1000);
		strictEqual(result.exitCode, 0, result.stderrTail);
		strictEqual(result.evidenceIncomplete, undefined);
		strictEqual(result.droppedDisplayFrames, undefined);
		const stats = worker.bulkLaneStats?.();
		ok(stats && stats.pauses >= 1);
		ok(stats.peakFrames <= WORKER_EVENT_QUEUE_MAX_FRAMES, `peak ${stats.peakFrames} frames`);
		ok(stats.peakBytes <= WORKER_EVENT_QUEUE_SOFT_BYTES + WORKER_BULK_FRAME_MAX_BYTES, `peak ${stats.peakBytes} bytes`);
	});

	it("keeps output within its bound and Stop effective while nothing reads it", { timeout: 30_000 }, async () => {
		let heartbeats = 0;
		const worker = spawnBulkFixture("flood", 0, () => {
			heartbeats += 1;
		});
		ok(await waitFor(() => worker.bulkLaneStats?.().paused === true, 10_000), "the evidence backlog pauses the lane");
		const before = heartbeats;
		await sleep(300);
		const stalled = worker.bulkLaneStats?.();
		ok(stalled?.paused, "the lane stays paused while the consumer is stalled");
		ok(stalled.retainedFrames <= WORKER_EVENT_QUEUE_MAX_FRAMES, `${stalled.retainedFrames} frames retained`);
		ok(stalled.retainedBytes <= WORKER_EVENT_QUEUE_SOFT_BYTES + WORKER_BULK_FRAME_MAX_BYTES);
		ok(heartbeats - before >= 3, `${heartbeats - before} heartbeats while the bulk lane was paused`);
		const stopAt = performance.now();
		worker.abort();
		const result = await worker.promise;
		ok(performance.now() - stopAt < WORKER_PROCESS_CLEANUP_BOUND_MS, "Stop settles within the cleanup bound");
		strictEqual(result.processCleanup?.incomplete, false);
		// M-37: the host names the signal it sent, whatever the child's own exit says.
		strictEqual(result.hostSignals?.[0], "SIGTERM");
		throws(() => process.kill(-(worker.pid as number), 0), /ESRCH/u);
		ok((worker.bulkLaneStats?.().retainedFrames ?? 0) <= WORKER_EVENT_QUEUE_HARD_FRAMES);
	});

	it("stops the worker when its consumer leaves a live stream", { timeout: 30_000 }, async () => {
		const worker = spawnBulkFixture("flood", 0);
		let read = 0;
		for await (const _frame of worker.events) {
			read += 1;
			if (read === 10) break;
		}
		const stopAt = performance.now();
		const result = await worker.promise;
		ok(performance.now() - stopAt < WORKER_PROCESS_CLEANUP_BOUND_MS, "early exit settles within the cleanup bound");
		throws(() => process.kill(-(worker.pid as number), 0), /ESRCH/u);
		strictEqual(result.exitCode, 1);
		match(result.evidenceIncomplete ?? "", /consumer detached/u);
	});
});

// Keep #425 out of the concurrent block above: the simulated reader stall
// blocks this process's event loop for 5 s, which would starve the
// sibling Stop cleanup-bound assertions.
describe("bulk-lane backpressure (stalled drain)", () => {
	// #425: a starved orchestrator used to lose the tail after 2 s even when the worker
	// had finished successfully. Block the reader, not the worker or its clock.
	it("delivers the completed answer after the orchestrator stops reading for five seconds", {
		timeout: 90_000,
		skip: process.platform !== "linux",
	}, async () => {
		const env = await isolatePancodeEnv("pancode-worker-starved-drain-");
		try {
			process.env.PANCODE_WORKER_FAUX = "1";
			// message_end and turn_end each carry the whole answer, more than a
			// stdio socket buffers, so the tail waits in the worker for a reader.
			const answer = "final answer ".repeat(9000).trim();
			process.env.PANCODE_WORKER_FAUX_TEXT = answer;
			await withModelFixture(async (url, requests) => {
				const settings = structuredClone(DEFAULT_SETTINGS);
				settings.fleet.retry.maxRetries = 0;
				settings.connections = [{ id: "fixture", runtime: "litellm", url, defaultModel: "fixture" }];
				settings.routes.agents = "fixture/fixture";
				let stalled = false;
				const bundle = makeDispatchBundle(dispatchStubContext({ settings, runtime: litellm }), {
					spawnWorker: (spec, options) => {
						const worker = spawnWorkerProcess(process.execPath, [WORKER_ENTRY], spec, {
							...options,
							onAnnounce: (attestation) => {
								options?.onAnnounce?.(attestation);
								// The admit is written in this tick; the stall starts in the next.
								setImmediate(() => {
									Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5_000);
									stalled = true;
								});
							},
						});
						return worker;
					},
				});
				try {
					await bundle.extension.start();
					const run = await bundle.contract.dispatch({
						agentId: "scout",
						executionRole: "explorer",
						task: "Reply with a short response.",
						cwd: env.dir,
						requestOrigin: "internal",
						resultContractOverride: { kind: "external-delegation" },
					});
					const receipt = await run.finalPromise;
					ok(stalled);
					strictEqual(requests(), 0);
					strictEqual(receipt.outcome, "succeeded", receipt.outcomeDetail ?? "");
					strictEqual(receipt.exitCode, 0);
					strictEqual(receipt.output?.state, "final");
					strictEqual(receipt.output?.bytes, Buffer.byteLength(answer));
					strictEqual(isDeterministicOutcomeCode(receipt.outcomeCode), false);
				} finally {
					await bundle.extension.stop?.();
				}
			});
		} finally {
			env.restore();
		}
	});
});

describe("worker admission", () => {
	it("uses faux responses through dispatch only when the env flag is enabled", { timeout: 90_000 }, async () => {
		const env = await isolatePancodeEnv("pancode-worker-faux-dispatch-");
		try {
			process.env.PANCODE_WORKER_FAUX_TEXT = "faux dispatch response";
			await withModelFixture(async (url, requests) => {
				const settings = structuredClone(DEFAULT_SETTINGS);
				settings.fleet.retry.maxRetries = 0;
				settings.connections = [{ id: "fixture", runtime: "litellm", url, defaultModel: "fixture" }];
				settings.routes.agents = "fixture/fixture";
				const bundle = makeDispatchBundle(dispatchStubContext({ settings, runtime: litellm }), {
					spawnWorker: (spec, options) => spawnWorkerProcess(process.execPath, [WORKER_ENTRY], spec, options),
				});
				try {
					await bundle.extension.start();
					for (const flag of [undefined, "1"]) {
						if (flag === undefined) delete process.env.PANCODE_WORKER_FAUX;
						else process.env.PANCODE_WORKER_FAUX = flag;
						const run = await bundle.contract.dispatch({
							agentId: "scout",
							executionRole: "explorer",
							task: "Reply with a short response.",
							cwd: env.dir,
							requestOrigin: "internal",
							resultContractOverride: { kind: "external-delegation" },
						});
						const receipt = await run.finalPromise;
						strictEqual(receipt.outcome, "succeeded", receipt.outcomeDetail ?? receipt.outcome);
						strictEqual(receipt.output?.text, flag === "1" ? "faux dispatch response" : "done");
						strictEqual(requests(), 1, "only the worker without the faux flag calls the provider fixture");
					}
				} finally {
					await bundle.extension.stop?.();
				}
			});
		} finally {
			env.restore();
		}
	});

	it("starts no model run until the orchestrator admits the attested digest", { timeout: 90_000 }, async () => {
		const env = await isolatePancodeEnv("pancode-worker-admission-");
		try {
			await withModelFixture(async (url, requests) => {
				const spec = await dispatchedWorkerSpec(url, env.dir);
				const worker = startWorkerEntry(spec, env.dir);
				try {
					ok(await waitFor(() => worker.seen.announce !== null, 45_000), worker.seen.stderr);
					strictEqual(worker.seen.announce?.specDigest, approvedIdentityForSpec(spec).specDigest);
					// Without the gate the run starts in the announce's own tick.
					await sleep(500);
					deepStrictEqual({ stdout: worker.seen.stdout, requests: requests() }, { stdout: "", requests: 0 });
					worker.child.stdin.write(`${JSON.stringify({ type: "admit", specDigest: worker.seen.announce?.specDigest })}\n`);
					ok(await waitFor(() => worker.seen.stdout.length > 0 && requests() > 0, 30_000), worker.seen.stderr);
				} finally {
					await worker.stop();
				}
			});
		} finally {
			env.restore();
		}
	});

	it("exits unadmitted with code 2 on a wrong digest or a closed channel", { timeout: 90_000 }, async () => {
		const env = await isolatePancodeEnv("pancode-worker-unadmitted-");
		try {
			await withModelFixture(async (url, requests) => {
				const spec = await dispatchedWorkerSpec(url, env.dir);
				await Promise.all(
					(["wrong digest", "closed channel"] as const).map(async (answer) => {
						const worker = startWorkerEntry(spec, env.dir);
						try {
							ok(await waitFor(() => worker.seen.announce !== null, 45_000), worker.seen.stderr);
							if (answer === "closed channel") worker.child.stdin.end();
							else worker.child.stdin.write(`${JSON.stringify({ type: "admit", specDigest: "0".repeat(64) })}\n`);
							strictEqual(await worker.exit, 2, `${answer}: ${worker.seen.stderr}`);
							match(worker.seen.stderr, /\[worker\] not admitted: /u, answer);
							strictEqual(worker.seen.stdout, "", answer);
						} finally {
							await worker.stop();
						}
					}),
				);
				strictEqual(requests(), 0);
			});
		} finally {
			env.restore();
		}
	});

	it("admits an accepted announce on stdin and refuses a peer that never announces", { timeout: 15_000 }, async () => {
		const spec = {
			specVersion: 1,
			settingsFingerprint: "a".repeat(64),
			runtimeId: "fixture",
			connection: { id: "fixture", url: "http://127.0.0.1:1" },
			wireModelId: "fixture",
			envelope: { tools: { direct: [], gateway: [] } },
		} as unknown as WorkerSpec;
		const approved = approvedIdentityForSpec(spec);
		// Heartbeats on a fixed interval, announces only when told to, and echoes
		// the first stdin line after the spec before it exits.
		const child = `
const [prefix, identity, mode] = process.argv.slice(1);
setInterval(() => process.stderr.write(prefix + JSON.stringify({ kind: "heartbeat" }) + "\\n"), 25);
let lines = 0;
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  lines += 1;
  if (lines === 1 && mode === "announce") {
    const unknown = { known: false };
    const attestation = { ...JSON.parse(identity), protocolVersion: ${WORKER_PROTOCOL_VERSION}, pid: process.pid,
      processGroupId: process.pid, host: "fixture", permissionHold: ${WORKER_PERMISSION_HOLD_VERSION}, resources: { labels: [], cpuCount: unknown,
      totalMemoryBytes: unknown, freeMemoryBytes: unknown, gpuCount: unknown, vramBytes: unknown, residentModels: unknown } };
    process.stderr.write(prefix + JSON.stringify({ kind: "announce", attestation }) + "\\n");
  } else if (lines === 2) {
    process.stderr.write("received " + line + "\\n", () => process.exit(0));
  }
});
`;
		const run = (mode: "announce" | "silent") =>
			spawnWorkerProcess(process.execPath, ["-e", child, CONTROL_FRAME_PREFIX, JSON.stringify(approved), mode], spec, {
				announceDeadlineMs: mode === "silent" ? 300 : 10_000,
			}).promise;
		const [admitted, silent] = await Promise.all([run("announce"), run("silent")]);
		strictEqual(admitted.exitCode, 0, admitted.stderrTail);
		ok(
			admitted.stderrTail?.includes(`received ${JSON.stringify({ type: "admit", specDigest: approved.specDigest })}`),
			admitted.stderrTail,
		);
		strictEqual(silent.exitCode, 1, silent.stderrTail);
		match(silent.stderrTail ?? "", /did not announce its route identity within 300 ms/u);
	});
});

describe("worker extension hooks", () => {
	it("counts a startup reload committed with errors as a failed host", () => {
		// operator-runtime-v2 answers this after retiring every process; it carries no degraded count.
		const withErrors = { status: "committed", generation: 1, message: "Extensions reloaded with errors: boom" } as const;
		strictEqual(workerHookStartupFailure(withErrors), withErrors.message);
		strictEqual(workerHookStartupFailure({ status: "committed", generation: 1, message: "ok", degraded: 0 }), null);
	});
	it("refuses a worker's hook query once the CLI hook host is disposed", async () => {
		const hooks = createCliWorkerHooks("fleet");
		await hooks.dispose();
		const effects = await hooks.workerHooks.evaluate(
			{ requestId: "r1", hookId: "extension:desk_guard:before_tool:0", point: "before_tool", tool: "bash" },
			{ runId: null, sessionId: null },
		);
		deepStrictEqual(effects, [
			{
				kind: "block_tool",
				reason: "the fleet extension host stopped; extension:desk_guard:before_tool:0 cannot run, so the call fails closed",
			},
		]);
	});
	it("holds a worker's matching call for the dispatching session's hook and applies its verdict", {
		timeout: 120_000,
	}, async () => {
		const env = await isolatePancodeEnv("pancode-worker-extension-hook-");
		const bodies: string[] = [];
		const server = createServer(async (req, res) => {
			bodies.push(await readRequestBody(req));
			res.setHeader("content-type", "text/event-stream");
			const chunks =
				bodies.length === 1
					? [
							{
								model: "fixture",
								choices: [
									{
										index: 0,
										delta: {
											role: "assistant",
											tool_calls: [
												{
													index: 0,
													id: "call_1",
													type: "function",
													function: { name: "read", arguments: JSON.stringify({ path: "input.txt" }) },
												},
											],
										},
										finish_reason: null,
									},
								],
							},
							{ model: "fixture", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
						]
					: [
							{
								model: "fixture",
								choices: [
									{
										index: 0,
										delta: {
											role: "assistant",
											content: JSON.stringify({ confirmedFacts: [], missingEvidence: [], nextInspections: [] }),
										},
										finish_reason: "stop",
									},
								],
							},
						];
			res.end(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.fleet.retry.maxRetries = 0;
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		settings.connections = [{ id: "fixture", runtime: "litellm", url, defaultModel: "fixture" }];
		settings.routes.agents = "fixture/fixture";
		const requests: WorkerHookRequest[] = [];
		const bundle = makeDispatchBundle(dispatchStubContext({ settings, runtime: litellm }), {
			spawnWorker: (spec, opts) =>
				spawnWorkerProcess(process.execPath, [WORKER_ENTRY], spec, {
					...opts,
					cwd: env.dir,
				}),
			workerHooks: {
				declarations: () => [
					{
						id: "extension:gate:before_tool:0",
						point: "before_tool",
						tools: ["read"],
						timeoutMs: 1000,
						onTimeout: "block",
						onError: "block",
					},
				],
				evaluate: async (request) => {
					requests.push(request);
					return [{ kind: "block_tool", reason: "gate closed by the dispatching session" }];
				},
			},
		});
		try {
			await bundle.extension.start();
			writeFileSync(join(env.dir, "input.txt"), "fixture\n");
			const run = await bundle.contract.dispatch({
				agentId: "scout",
				executionRole: "explorer",
				task: "Inspect the fixture.",
				cwd: env.dir,
				requestOrigin: "internal",
				resultContractOverride: { kind: "provenance-report" },
			});
			await run.finalPromise;
			strictEqual(requests.length, 1, bodies.join("\n"));
			const [request] = requests;
			deepStrictEqual(
				{ hookId: request?.hookId, tool: request?.tool, args: request?.args, landing: request?.landing },
				{
					hookId: "extension:gate:before_tool:0",
					tool: "read",
					args: { path: "input.txt" },
					landing: { path: { arg: "path", path: join(realpathSync(env.dir), "input.txt"), resolved: true } },
				},
			);
			// The model saw the session's verdict, not the file.
			match(bodies[1] ?? "", /gate closed by the dispatching session/u);
			ok(!(bodies[1] ?? "").includes("fixture\\n"));
		} finally {
			await bundle.extension.stop?.();
			await closeServer(server);
			env.restore();
		}
	});
	it("refuses a claude-sdk dispatch that a matching blocking hook could not reach", async () => {
		const env = await isolatePancodeEnv("pancode-worker-unhooked-runtime-");
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.fleet.retry.maxRetries = 0;
		settings.connections = [{ id: "sdk", runtime: "claude-sdk", defaultModel: "claude-fixture" }];
		settings.routes.agents = "sdk/claude-fixture";
		const spawned: string[] = [];
		const bundle = makeDispatchBundle(
			dispatchStubContext({
				settings,
				runtime: {
					id: "claude-sdk",
					displayName: "Claude SDK",
					kind: "sdk",
					apiFamily: "anthropic-messages",
					auth: "api-key",
					defaultCapabilities: { ...EMPTY_CAPABILITIES, chat: true, tools: true },
					// The real descriptor's: canUseTool mediates each call, so a read-only scout is admitted up to the hook check.
					enforcement: {
						perCallMediation: true,
						toolNarrowing: "exact",
						scopeEnforcement: true,
						grantPauseResume: false,
						cancellation: true,
					},
					synthesizeModel: () => ({ id: "claude-fixture", provider: "claude-sdk" }) as never,
				},
			}),
			{
				spawnWorker: (spec) => {
					spawned.push(spec.agentId);
					throw new Error("an unhooked worker must not start");
				},
				workerHooks: {
					declarations: () => [
						{
							id: "extension:desk_guard:before_tool:0",
							point: "before_tool",
							tools: ["read"],
							timeoutMs: 1000,
							onTimeout: "pass",
							onError: "block",
						},
					],
					evaluate: async () => [],
				},
			},
		);
		try {
			await bundle.extension.start();
			await rejects(async () => {
				const run = await bundle.contract.dispatch({
					agentId: "scout",
					executionRole: "explorer",
					task: "Inspect the fixture.",
					cwd: env.dir,
					requestOrigin: "internal",
				});
				await run.finalPromise;
			}, /claude-sdk runtime cannot carry extension tool hooks.*desk_guard/u);
			// Preview and failover candidates refuse the route dispatch refuses.
			throws(
				() =>
					bundle.contract.preview?.({
						agentId: "scout",
						executionRole: "explorer",
						task: "Inspect the fixture.",
						cwd: env.dir,
						requestOrigin: "internal",
					}),
				/claude-sdk runtime cannot carry extension tool hooks.*desk_guard/u,
			);
			deepStrictEqual(spawned, []);
		} finally {
			await bundle.extension.stop?.();
			env.restore();
		}
	});
	it("refuses a CLI or ACP dispatch under a blocking hook that names none of its tools", async () => {
		const env = await isolatePancodeEnv("pancode-worker-unhooked-cli-");
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.fleet.retry.maxRetries = 0;
		settings.connections = [{ id: "codex", runtime: "codex-cli", defaultModel: "codex-fixture" }];
		settings.routes.agents = "codex/codex-fixture";
		settings.integrations.externalAgents.entries = [{ id: "acp-fixture", command: "acp-fixture", args: [] }];
		const spawned: string[] = [];
		const bundle = makeDispatchBundle(
			dispatchStubContext({
				settings,
				runtime: {
					id: "codex-cli",
					displayName: "Codex CLI",
					kind: "subprocess",
					apiFamily: "openai-responses",
					auth: "none",
					defaultCapabilities: { ...EMPTY_CAPABILITIES, chat: true, tools: true },
					// As the real descriptor: `--sandbox read-only` admits a read-only scout up to the hook check.
					readOnlySandbox: "os",
					synthesizeModel: () => ({ id: "codex-fixture", provider: "codex-cli" }) as never,
				},
			}),
			{
				spawnWorker: (spec) => {
					spawned.push(spec.agentId);
					throw new Error("an unhooked worker must not start");
				},
				workerHooks: {
					declarations: () => [
						{
							id: "extension:desk_guard:before_tool:0",
							point: "before_tool",
							tools: ["music"],
							timeoutMs: 1000,
							onTimeout: "pass",
							onError: "block",
						},
					],
					evaluate: async () => [],
				},
			},
		);
		try {
			await bundle.extension.start();
			for (const [agentId, refusal] of [
				["scout", /codex-cli runtime runs its own tools.*desk_guard/u],
				["acp-fixture", /ACP agent acp-fixture runs its own tools.*desk_guard/u],
			] as const) {
				await rejects(async () => {
					const run = await bundle.contract.dispatch({
						agentId,
						executionRole: "explorer",
						task: "Inspect the fixture.",
						cwd: env.dir,
						requestOrigin: "internal",
					});
					await run.finalPromise;
				}, refusal);
			}
			// A plan must not preview the CLI route or the delegation dispatch refuses.
			throws(
				() =>
					bundle.contract.preview?.({
						agentId: "scout",
						executionRole: "explorer",
						task: "Inspect the fixture.",
						cwd: env.dir,
						requestOrigin: "internal",
					}),
				/codex-cli runtime runs its own tools.*desk_guard/u,
			);
			throws(
				() =>
					bundle.contract.preview?.({
						agentId: "acp-fixture",
						executionRole: "explorer",
						task: "Inspect the fixture.",
						cwd: env.dir,
						requestOrigin: "internal",
					}),
				/ACP agent acp-fixture runs its own tools.*desk_guard/u,
			);
			deepStrictEqual(spawned, []);
		} finally {
			await bundle.extension.stop?.();
			env.restore();
		}
	});
	it("refuses a dispatch whose tools match a blocking hook past the worker hook cap", async () => {
		const env = await isolatePancodeEnv("pancode-worker-dropped-gate-");
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.fleet.retry.maxRetries = 0;
		settings.connections = [{ id: "fixture", runtime: "litellm", url: "http://127.0.0.1:9", defaultModel: "fixture" }];
		settings.routes.agents = "fixture/fixture";
		const spawned: string[] = [];
		const bundle = makeDispatchBundle(dispatchStubContext({ settings, runtime: litellm }), {
			spawnWorker: (spec) => {
				spawned.push(spec.agentId);
				throw new Error("a worker past its gate must not start");
			},
			workerHooks: {
				declarations: () => [],
				dropped: () => [
					{
						id: "extension:desk_guard:before_tool:64",
						point: "before_tool",
						tools: ["read"],
						timeoutMs: 1000,
						onTimeout: "pass",
						onError: "block",
					},
				],
				evaluate: async () => [],
			},
		});
		try {
			await bundle.extension.start();
			await rejects(async () => {
				const run = await bundle.contract.dispatch({
					agentId: "scout",
					executionRole: "explorer",
					task: "Inspect the fixture.",
					cwd: env.dir,
					requestOrigin: "internal",
				});
				await run.finalPromise;
			}, /blocking tool hooks of desk_guard fall past the 64 hooks a worker carries/u);
			throws(
				() =>
					bundle.contract.preview?.({
						agentId: "scout",
						executionRole: "explorer",
						task: "Inspect the fixture.",
						cwd: env.dir,
						requestOrigin: "internal",
					}),
				/blocking tool hooks of desk_guard fall past the 64 hooks a worker carries/u,
			);
			deepStrictEqual(spawned, []);
		} finally {
			await bundle.extension.stop?.();
			env.restore();
		}
	});
});
