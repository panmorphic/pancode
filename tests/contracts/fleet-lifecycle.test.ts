// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { deepStrictEqual, ok, rejects, strictEqual, throws } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { shellQuote } from "../../src/core/shell-quote.js";
import { withStateFileLock } from "../../src/core/state-file-lock.js";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import { telemetryJournalPath, telemetryRunDirectory } from "../../src/core/telemetry/paths.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import {
	assignSeat,
	closeCollective,
	endSeat,
	hostLedger,
	joinSeat,
	openPeerCollective,
	readCollective,
} from "../../src/domains/agentives/index.js";
import type { PlaybookCommand } from "../../src/domains/agents/playbook-commands.js";
import { recoverPendingDeliveries } from "../../src/domains/dispatch/delivery-recovery.js";
import { homeDeliveryPaths, updateHomeDeliveryRecord } from "../../src/domains/dispatch/delivery-state.js";
import { compileExecutionPlan, type ExecutionPlanAgentStep } from "../../src/domains/dispatch/execution-plan.js";
import { findResumablePlans, openDispatchPlan } from "../../src/domains/dispatch/fleet-resume.js";
import { readFleetResult, writeFleetRootRecord } from "../../src/domains/dispatch/fleet-root-record.js";
import { executeFleetRun } from "../../src/domains/dispatch/fleet-run.js";
import { launchDispatchPlan } from "../../src/domains/dispatch/launch-dispatch-plan.js";
import { recoverAgentLedgers } from "../../src/domains/dispatch/ledger-recovery.js";
import { createLiveCollectiveRegistry } from "../../src/domains/dispatch/live-collectives.js";
import { resolveRunLimits } from "../../src/domains/dispatch/run-limits.js";
import { settleUnfinishedRun } from "../../src/domains/dispatch/run-settlement.js";
import { openRunTelemetry } from "../../src/domains/dispatch/run-telemetry.js";
import { type DispatchPlanState, newRunId, openRunRegistry } from "../../src/domains/dispatch/state.js";
import { createSshWorkerTransport } from "../../src/domains/dispatch/transport.js";
import type { WorkerSpec } from "../../src/domains/dispatch/worker-spawn.js";
import { openCallJournal } from "../../src/domains/telemetry/call-journal.js";
import { readRunJournalRecords, readRunRecord, readVerifiedRun } from "../../src/domains/telemetry/index.js";
import { createTelemetryProjection } from "../../src/domains/telemetry/projection.js";
import { createDispatchBoardStore } from "../../src/interactive/dispatch-board-store.js";
import {
	isolateDispatchState,
	makeDispatchBundle,
	observedReadEvents,
	restoreDispatchState,
} from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { isolatePancodeEnvForTest } from "../harness/scratch-env.js";

function orphanRoot(rootId: string, pid = 2_147_483_647, session: string | null = null): void {
	const record = writeFleetRootRecord({ rootId, playbook: "test", cwd: process.cwd(), session });
	writeFileSync(
		join(pancodeStateDir(), "fleet-runs", "owners", `${rootId}.json`),
		JSON.stringify({ ...record, pid, owner: { ...record.owner, pid } }),
	);
}

async function orphanedWorkerSeat(rootId?: string) {
	const sessionId = "recovery-session";
	if (rootId) orphanRoot(rootId, 2_147_483_647, sessionId);
	const { collective, tasks } = await openPeerCollective({
		ledger: sessionId,
		origin: "dispatch parallel",
		...(rootId ? { root: rootId } : {}),
		tasks: [{ title: "work", brief: "work" }],
	});
	const ledger = await hostLedger(sessionId);
	const seat = assignSeat(ledger, { id: sessionId, collective, task: tasks[0] ?? "t1" });
	const runs = openRunRegistry();
	const run = runs.create({
		agentId: "scout",
		executionRole: "explorer",
		task: "work",
		connectionId: "test",
		wireModelId: "m1",
		runtimeId: "openai",
		runtimeKind: "http",
		sessionId,
		cwd: process.cwd(),
		ledgerLocator: { ledger: sessionId, collective, member: seat.member },
	});
	ok(run.owner);
	const parentRunId = "recovery-parent";
	const row = runs.update(run.id, {
		status: "running",
		owner: { ...run.owner, pid: 2_147_483_647 },
		lineage: { rootRunId: parentRunId, parentRunId, depth: 1, attempt: 0 },
	});
	ok(row);
	joinSeat(ledger, collective, {
		...seat,
		run: run.id,
		agent: run.agentId,
		role: "worker",
		host: "local",
		route: { connection: run.connectionId, model: run.wireModelId },
		capabilities: {
			hostFacts: true,
			readBoard: false,
			propose: false,
			peerData: false,
			directive: false,
			abort: true,
		},
	});
	await Promise.all([runs.persist(), ledger.flush()]);
	const context = { sessionId, runId: run.id, parentRunId, agent: { role: "worker" as const, id: run.id } };
	const directory = telemetryRunDirectory(pancodeStateDir(), run.id);
	const view = () => readCollective(sessionId, collective);
	return { runs, row, context, directory, ledger, seat, collective, view };
}

async function restartDispatch(): Promise<void> {
	const bundle = makeDispatchBundle(dispatchStubContext());
	try {
		await bundle.extension.start();
	} finally {
		await bundle.extension.stop?.();
	}
}

describe("fleet lifecycle boundary", () => {
	const linux = { skip: process.platform !== "linux" };
	it(
		"a live SSH council seat blocks relaunch and its verified attach result survives a missing step verdict",
		linux,
		(t) => interruptedSshSeat(t, "text"),
	);
	it("restores a helper-only answer after SIGKILL between durable staging and settlement", linux, (t) =>
		interruptedSshSeat(t, "helper"),
	);
	it("keeps the remote helper copy without sealing when the admitted network posture rejects it", linux, (t) =>
		interruptedSshSeat(t, "denied"),
	);
	it("does not substitute ordinary final text for a missing required helper submission", linux, (t) =>
		interruptedSshSeat(t, "missing"),
	);

	async function interruptedSshSeat(t: TestContext, handoff: "text" | "helper" | "denied" | "missing") {
		const home = await isolatePancodeEnvForTest(t);
		const stateDir = pancodeStateDir();
		const sessionId = "remote-council";
		const group = "council-test";
		const runId = newRunId();
		const host = { id: "mini", host: "mini.invalid", kind: "ssh" as const };
		const contract = { kind: "research-report" as const };
		const data = { source: "external", findings: [{ claim: "the original answer", evidence: "source A" }] };
		const helper =
			handoff === "text"
				? undefined
				: {
						contract,
						networkAllowed: handoff === "helper",
						gitHelpers: false,
						scratchRoots: [],
					};
		const answer =
			helper && handoff !== "missing"
				? { type: "pancode_helper_result", payload: { version: 1, kind: contract.kind, data } }
				: {
						type: "message_end",
						message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "the original answer" }] },
					};
		const step = {
			id: "member-1",
			task: "inspect",
			agentId: "scout",
			executionRole: "seat",
			dependencies: [],
			scope: "readonly",
			expectedResultContract: helper ? contract.kind : "text-report",
			requestedAuthority: "read-only",
			approvedAuthority: "read-only",
		} as const;
		const plan = compileExecutionPlan({
			topology: "council",
			rootTask: group,
			maxWorkers: 2,
			onFailure: "continue",
			steps: [step, { ...step, id: "member-2" }],
		});
		const gate = { group, role: "member" as const, cycle: 1 };
		const council = { group, label: "first", round: 1 };
		const saved: DispatchPlanState = {
			sessionId,
			maxWorkers: 2,
			mode: "council",
			started: {},
			council: { group, labels: ["first", "second"], rounds: 1, synthesis: "none" },
			requests: {
				[step.id]: {
					agentId: step.agentId,
					executionRole: step.executionRole,
					task: step.task,
					host: host.id,
					plannedHost: host,
					readOnly: true,
					council,
					gate,
				},
			},
		};
		const prior = openDispatchPlan(plan, process.cwd(), saved);
		ok(prior);
		await prior.ready;
		const { collective, tasks } = await openPeerCollective({
			ledger: sessionId,
			root: prior.root.id,
			origin: group,
			tasks: plan.steps.map((s) => ({ title: `${s.id}: scout`, brief: step.task })),
		});
		t.after(() => closeCollective(sessionId, collective));
		const ledger = await hostLedger(sessionId);
		const seat = assignSeat(ledger, { id: sessionId, collective, task: tasks[0] ?? "t1" });
		joinSeat(ledger, collective, {
			...seat,
			run: runId,
			agent: step.agentId,
			role: "worker",
			host: host.id,
			route: { connection: "test", model: "fixture" },
			capabilities: { hostFacts: true, readBoard: false, propose: false, peerData: false, directive: false, abort: true },
		});
		prior.save({ ledger: sessionId, collective });
		const runs = openRunRegistry();
		const row = runs.create({
			id: runId,
			agentId: step.agentId,
			task: step.task,
			executionRole: "seat",
			connectionId: "test",
			wireModelId: "fixture",
			runtimeId: "openai",
			runtimeKind: "http",
			sessionId,
			cwd: process.cwd(),
			ledgerLocator: { ledger: sessionId, collective, member: seat.member },
		});
		ok(row.owner);
		runs.update(runId, { host, council, gate, status: "running", owner: { ...row.owner, pid: 2_147_483_647 } });
		await Promise.all([runs.persist(), ledger.flush(), prior.close(true)]);
		orphanRoot(prior.root.id, 2_147_483_647, sessionId);

		const shim = join(home.dir, "ssh.mjs");
		const sshBinary = join(home.dir, "ssh");
		const launches = join(home.dir, "starts");
		writeFileSync(
			sshBinary,
			`#!/bin/sh\nexec ${shellQuote(process.execPath)} --import ${shellQuote(fileURLToPath(import.meta.resolve("tsx")))} ${shellQuote(shim)} "$@"\n`,
			{ mode: 0o700 },
		);
		writeFileSync(
			shim,
			`
			import {appendFileSync} from "node:fs";
			import {createInterface} from "node:readline";
			import {openWorkerDetachSpool,runWorkerAttach} from "${new URL("../../src/worker/detach-spool.ts", import.meta.url).href}";
			import {workerSpecDigest} from "${new URL("../../src/lib/worker-wire/protocol.ts", import.meta.url).href}";
			const stateDir=${JSON.stringify(join(home.dir, "remote"))};
			if(process.argv.at(-1).endsWith("--attach")) process.exit(await runWorkerAttach(stateDir));
			appendFileSync(${JSON.stringify(launches)},"start\\n");
			createInterface({input:process.stdin}).once("line",async line=>{
				const spec=JSON.parse(line);
				const spool=openWorkerDetachSpool({...spec.detach,attempt:0,pid:process.pid,specDigest:workerSpecDigest(spec),stateDir,scheduleSweeper:false});
				const first=spool.appendBulk(JSON.stringify({type:"message_end",message:{role:"assistant",stopReason:"toolUse",content:"checking"}}));
				spool.appendBulk(JSON.stringify(${JSON.stringify(answer)}));
				await spool.finish(0);
				await new Promise(resolve=>process.stdout.write(first,resolve));
				process.exit(255);
			});
		`,
		);
		const worker = createSshWorkerTransport(host, { sshBinary }).spawn(
			{
				...(helper ? { helperResult: true, resultContract: contract } : {}),
				specVersion: 1,
				settingsFingerprint: "b".repeat(64),
				runtimeId: "openai",
				connection: { id: "test" },
				wireModelId: "fixture",
				envelope: { tools: { direct: [], gateway: [] }, write: { mode: "none", roots: [], commandsBounded: false } },
				telemetryContext: { sessionId, runId, agent: { role: "worker", id: runId } },
			} as unknown as WorkerSpec,
			helper
				? {
						deliveryContext: {
							helper,
							sessionId,
							project: { id: runId, root: process.cwd(), kind: "workspace", baseline: null },
							attempt: 0,
							agentId: step.agentId,
							executionRole: step.executionRole,
							origin: null,
							protectedPaths: [],
							limits: resolveRunLimits({
								role: "seat",
								wallMs: 60000,
								deadlineAt: Date.now() + 60000,
								responseSeconds: 10,
								toolCeiling: 5,
								maxRetries: 0,
								refusals: 1,
							}),
						},
					}
				: {},
		);
		await worker.promise;
		// Simulate the dead coordinator's last durable snapshot: joined, but no started-id save or verdict yet.
		const delivery = updateHomeDeliveryRecord(stateDir, runId, (d) => ({ ...d, phase: "live", reasonCode: null }));
		const log = join(homeDeliveryPaths(stateDir, runId).deliveryStageDir(delivery.deliveryId), "records.ndjson");
		strictEqual(readFileSync(log, "utf8").trim().split("\n").length, 1);
		// Interrupt ordinary text mid-write, but leave the helper fully synced and kill just before settlement.
		const interrupted = spawnSync(
			process.execPath,
			[
				"--import",
				"tsx",
				"--input-type=module",
				"-e",
				`
				import {statSync,truncateSync} from "node:fs";
				import {recoverPendingDeliveries} from "${new URL("../../src/domains/dispatch/delivery-recovery.ts", import.meta.url).href}";
				import {openRunRegistry} from "${new URL("../../src/domains/dispatch/state.ts", import.meta.url).href}";
				const deps=${JSON.stringify({ stateDir, sshBinary, hosts: [host] })};
				deps.fault=(point,ctx)=>{
					if(point!==${JSON.stringify(helper ? "journal.checkpoint" : "stage.publish.fsync")})return;
					if(point==="stage.publish.fsync")truncateSync(ctx.path,statSync(ctx.path).size-5);
					process.kill(process.pid,"SIGKILL");
				};
				await recoverPendingDeliveries(openRunRegistry(),deps,new Set([${JSON.stringify(runId)}]));
				`,
			],
			{ encoding: "utf8", timeout: 30_000 },
		);
		strictEqual(interrupted.signal, "SIGKILL", interrupted.stderr);
		strictEqual(readFileSync(log, "utf8").endsWith("\n"), !!helper);
		const spool = join(home.dir, "remote", "runs", `remote-${runId}`, "bulk.ndjson");
		ok(existsSync(spool));
		const find = () => findResumablePlans(sessionId, process.cwd());
		deepStrictEqual(await find(), []);
		throws(
			() => openDispatchPlan(plan, process.cwd(), saved, { resumedFrom: prior.root.id, replayed: new Map() }),
			/unresolved/,
		);
		const recovery = await recoverPendingDeliveries(runs, { stateDir, sshBinary, hosts: [host] }, new Set([runId]));
		strictEqual(readFileSync(launches, "utf8"), "start\n");
		if (handoff === "denied" || handoff === "missing") {
			strictEqual(recovery.incomplete, 1, JSON.stringify(recovery));
			ok(recovery.results[0]?.reason?.includes("helper result"));
			strictEqual(
				readRunJournalRecords(stateDir, runId).some((rec) => rec.k === "run.settled"),
				false,
			);
			ok(existsSync(spool));
			deepStrictEqual(await find(), []);
			return;
		}
		strictEqual(recovery.confirmed, 1, JSON.stringify(recovery));
		strictEqual(existsSync(spool), false);
		deepStrictEqual(
			readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line).record.seq),
			[1, 2],
		);
		const [resumed] = await find();
		ok(resumed);
		const replay = resumed.replayed.get(step.id);
		strictEqual(replay?.terminalRunId, runId);
		const verified = readVerifiedRun(stateDir, runId);
		ok(verified?.result?.state === "resolved");
		if (helper) {
			deepStrictEqual(verified.result.value.output?.structured, { version: 1, kind: contract.kind, data });
			deepStrictEqual(JSON.parse(replay?.output ?? ""), data);
		} else strictEqual(replay?.output, "the original answer");
		strictEqual(replay?.runDigest, verified.settled.digest);
		strictEqual(resumed.replayed.size, 1);
	}

	it("checks one ledger once for a session of pruned rows without reopening its closed collective", async (t) => {
		await isolatePancodeEnvForTest(t);
		const { runs, row, ledger, collective, context } = await orphanedWorkerSeat();
		const sessionId = context.sessionId;
		// Keep the real writer observable after closing the historical collective.
		const other = await openPeerCollective({
			ledger: sessionId,
			origin: "unrelated",
			tasks: [{ title: "other", brief: "other" }],
		});
		try {
			await closeCollective(sessionId, collective);
			const ids = [row.id];
			for (let index = 0; index < 31; index++) ids.push(runs.create({ ...row, id: newRunId() }).id);
			ok(row.owner);
			for (const id of ids)
				runs.update(id, { owner: row.owner, status: "completed", outcome: "succeeded", endedAt: row.startedAt });
			await runs.persist();
			const reads = t.mock.getter(ledger, "source");
			await restartDispatch();
			strictEqual(reads.mock.callCount(), 1);
			strictEqual(ledger.collective(other.collective)?.close, undefined);
			for (const id of ids) strictEqual(existsSync(telemetryRunDirectory(pancodeStateDir(), id)), false);
		} finally {
			await closeCollective(sessionId, other.collective);
		}
	});

	it("seals a header-only orphan as its coordinator without inventing a worker settlement", async (t) => {
		await isolatePancodeEnvForTest(t);
		const stateDir = pancodeStateDir();
		const rootId = "fleet-header";
		const sessionId = "recovery-session";
		orphanRoot(rootId, 2_147_483_647, sessionId);
		const context = { sessionId, runId: rootId, agent: { role: "coordinator" as const, id: rootId } };
		const writer = await openCallJournal({
			directory: telemetryRunDirectory(stateDir, rootId),
			context,
			writer: { pancodeVersion: "test", piVersion: "test" },
		});
		await writer.close();
		await restartDispatch();
		const result = readFleetResult(rootId);
		deepStrictEqual(result?.completion, { state: "stopped", stopReason: "owner_gone" });
		strictEqual(readRunRecord(stateDir, rootId)?.seal?.status, "verified");
		await restartDispatch();
		deepStrictEqual(readFleetResult(rootId), result);
		deepStrictEqual(
			readRunJournalRecords(stateDir, rootId).map(({ k, ctx }) => ({ k, ctx })),
			[{ k: "run.sealed", ctx: context }],
		);
	});

	it("retries a missing worker scope after a failed first write persisted a stalled row", async (t) => {
		await isolatePancodeEnvForTest(t);
		const rootId = "fleet-first-write";
		const { row, directory, view } = await orphanedWorkerSeat(rootId);
		mkdirSync(dirname(directory), { recursive: true });
		writeFileSync(directory, "blocks journal creation");
		await restartDispatch();
		strictEqual(openRunRegistry().get(row.id)?.outcome, "stalled");
		strictEqual(view()?.attempts[0]?.end, undefined);
		strictEqual(readFleetResult(rootId), null);
		unlinkSync(directory);
		await restartDispatch();
		const verified = readVerifiedRun(pancodeStateDir(), row.id);
		ok(verified);
		strictEqual(verified.settled.outcome, "stalled");
		strictEqual(view()?.attempts[0]?.end?.settlement, verified.settled.digest);
		ok(view()?.close);
		ok(readFleetResult(rootId));
	});

	it("abandons a torn worker header only after the writer leaves, preserving its bytes and ending its root", async (t) => {
		await isolatePancodeEnvForTest(t);
		const rootId = "fleet-torn-worker";
		const { row, directory, view } = await orphanedWorkerSeat(rootId);
		const journal = telemetryJournalPath(directory);
		mkdirSync(directory, { recursive: true });
		const torn = '{"v":1,"k":"segment.op';
		writeFileSync(journal, torn);
		await withStateFileLock(journal, async () => {
			await restartDispatch();
			strictEqual(view()?.attempts[0]?.end, undefined);
			strictEqual(readFleetResult(rootId), null);
		});
		await restartDispatch();
		const end = view()?.attempts[0]?.end;
		strictEqual(end?.outcome, "abandoned");
		strictEqual(end?.settlement, undefined);
		ok(view()?.close);
		deepStrictEqual(readFleetResult(rootId)?.completion, { state: "stopped", stopReason: "owner_gone" });
		await restartDispatch();
		deepStrictEqual(view()?.attempts[0]?.end, end);
		strictEqual(readVerifiedRun(pancodeStateDir(), row.id), null);
		strictEqual(readFileSync(journal, "utf8"), torn);
	});

	for (const stage of ["before opening the journal", "after only the header", "during its first event"]) {
		it(`recovers a joined worker killed ${stage} with one verified stalled settlement`, async (t) => {
			await isolatePancodeEnvForTest(t);
			const { row, context, directory, view } = await orphanedWorkerSeat();
			if (stage !== "before opening the journal") await (await openRunTelemetry(context, directory)).close();
			if (stage === "during its first event") appendFileSync(telemetryJournalPath(directory), '{"v":1');
			await restartDispatch();
			const settled = readVerifiedRun(pancodeStateDir(), row.id)?.settled;
			ok(settled);
			strictEqual(settled.outcome, "stalled");
			strictEqual(view()?.attempts[0]?.end?.settlement, settled.digest);
			ok(view()?.close);
			await restartDispatch();
			const records = readRunJournalRecords(pancodeStateDir(), row.id).filter((record) => record.k === "run.settled");
			deepStrictEqual(
				records.map((record) => record.ctx),
				[context],
			);
		});
	}

	it("defers a joined seat until seal and closes a collective left open after the final attempt.end", async (t) => {
		await isolatePancodeEnvForTest(t);
		const { runs, row, context, directory, ledger, seat, collective, view } = await orphanedWorkerSeat();
		const journal = await openRunTelemetry(context, directory);
		const endedAt = new Date().toISOString();
		try {
			await journal.settle(
				settleUnfinishedRun(row, {
					terminal: { terminalReason: "completed" },
					outcome: "succeeded",
					detail: "finished",
					endedAt,
					processExitCode: 0,
				}),
			);
			runs.update(row.id, { status: "completed", outcome: "succeeded", endedAt, exitCode: 0 });
			await runs.persist();
			await recoverAgentLedgers(runs, pancodeStateDir(), { reservedRunIds: new Set(), repaired: new Set([row.id]) });
			strictEqual(view()?.attempts[0]?.end, undefined);
			strictEqual(view()?.close, undefined);
		} finally {
			await journal.close();
		}
		const settlement = readVerifiedRun(pancodeStateDir(), row.id)?.settled.digest;
		ok(settlement);
		endSeat(ledger, collective, { ...seat, run: row.id, outcome: "succeeded", settlement });
		await ledger.flush();
		const end = view()?.attempts[0]?.end;
		await restartDispatch();
		const closed = view()?.close;
		ok(closed);
		await restartDispatch();
		deepStrictEqual(view()?.close, closed);
		deepStrictEqual(view()?.attempts[0]?.end, end);
	});

	it("requires a real red gate baseline and cancels the command before launch or while it runs", async (t) => {
		const home = await isolatePancodeEnvForTest(t);
		const workspaceRoot = join(home.dir, "project");
		mkdirSync(workspaceRoot, { recursive: true });
		writeFileSync(join(workspaceRoot, "gate.txt"), "gate");
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.safety.sandbox = "off";
		const ctx = dispatchStubContext({ settings });
		const agents = ctx.getContract("agents");
		ok(agents);
		const bundle = makeDispatchBundle(ctx, {
			spawnWorker: () => ({
				pid: null,
				promise: Promise.resolve({ exitCode: 0, signal: null }),
				heartbeatAt: { current: Date.now(), monotonic: 0 },
				events: (async function* () {
					yield* observedReadEvents("gate.txt");
					yield { type: "message_end", message: { role: "assistant", stopReason: "stop", content: "gate.txt" } };
				})(),
				abort() {},
			}),
		});
		const commands = new Map<string, PlaybookCommand>();
		const gate = (id: string, argv: string[], timeoutMs = 5000): ExecutionPlanAgentStep => {
			commands.set(id, { id, argv, timeoutMs, cwd: "", env: [], description: id });
			return {
				kind: "agent",
				id,
				task: id,
				agentId: "coder",
				executionRole: "explorer",
				scope: "readonly",
				expectedResultContract: "text-report",
				requestedAuthority: "read-only",
				approvedAuthority: "read-only",
				dependencies: [],
				gate: { commandId: id, path: "gate.txt" },
			};
		};
		const run = (steps: ExecutionPlanAgentStep[], stop?: AbortController, stopAfterReceipt = false) =>
			executeFleetRun({
				plan: compileExecutionPlan({ topology: "fleet", rootTask: "gate", maxWorkers: 2, onFailure: "continue", steps }),
				workspaceRoot,
				fleetRootId: newRunId(),
				playbookName: "gate",
				commands: { commands, version: 1, path: join(workspaceRoot, "commands.yaml") },
				attributionEnabled: false,
				settings,
				agents,
				...(stop ? { signal: stop.signal } : {}),
				dispatch: {
					...bundle.contract,
					async waitForMember(id) {
						const member = await bundle.contract.waitForMember?.(id);
						ok(member);
						if (stopAfterReceipt) stop?.abort();
						return member;
					},
				},
			});
		await bundle.extension.start();
		try {
			const { result } = await run([
				gate("missing", [join(workspaceRoot, "no-such-executable")]),
				gate("timeout", [process.execPath, "-e", "setInterval(() => {}, 1000)"], 50),
				gate("green", [process.execPath, "-e", "process.exit(0)"]),
				gate("red", [process.execPath, "-e", "process.exit(1)"]),
				{ ...gate("blocked", [process.execPath, "-e", "process.exit(1)"]), dependencies: ["missing"] },
			]);
			strictEqual(result.results.get("missing")?.failureReason, "gate_baseline_unavailable");
			strictEqual(result.results.get("timeout")?.failureReason, "gate_baseline_timed_out");
			strictEqual(result.results.get("green")?.failureReason, "gate_not_discriminating");
			strictEqual(result.results.get("red")?.succeeded, true);
			deepStrictEqual(result.skipped, ["blocked"]);

			const marker = join(workspaceRoot, "started");
			const mark = `require('node:fs').writeFileSync('started', 'yes')`;
			const before = await run([gate("before", [process.execPath, "-e", mark])], new AbortController(), true);
			strictEqual(before.result.results.get("before")?.failureReason, "gate_baseline_canceled");
			strictEqual(existsSync(marker), false);

			const stop = new AbortController();
			const timer = setInterval(() => {
				if (existsSync(marker)) stop.abort();
			}, 10);
			try {
				const after = await run(
					[
						gate("after", [
							process.execPath,
							"-e",
							`${mark}; setTimeout(() => require('node:fs').writeFileSync('finished', 'yes'), 2000)`,
						]),
					],
					stop,
				);
				strictEqual(after.result.results.get("after")?.failureReason, "gate_baseline_canceled");
				strictEqual(existsSync(marker), true);
				strictEqual(existsSync(join(workspaceRoot, "finished")), false);
			} finally {
				clearInterval(timer);
			}
		} finally {
			await bundle.extension.stop?.();
		}
	});

	it("shows a waiting task until startup fails, then aborts and drains before releasing the plan", async (t) => {
		await isolatePancodeEnvForTest(t);
		const collectives = createLiveCollectiveRegistry(() => new AbortController().signal);
		const projection = createTelemetryProjection(createTelemetryHub(), {});
		const board = createDispatchBoardStore(projection, undefined, undefined, undefined, undefined, collectives.waiting);
		t.after(() => {
			board.unsubscribe();
			projection.stop();
		});
		const plan = compileExecutionPlan({
			topology: "parallel",
			rootTask: "inspect",
			maxWorkers: 1,
			onFailure: "stop",
			steps: ["one", "two"].map(
				(id): ExecutionPlanAgentStep => ({
					kind: "agent",
					id,
					task: `inspect ${id}`,
					agentId: "coder",
					executionRole: "explorer",
					scope: "readonly",
					expectedResultContract: "mutation-report",
					requestedAuthority: "read-only",
					approvedAuthority: "read-only",
					dependencies: [],
				}),
			),
		});
		for (const failure of ["register", "start"]) {
			const order: string[] = [];
			const runId = newRunId();
			let finish!: () => void;
			const finalPromise = new Promise<never>((_, reject) => {
				finish = () => {
					order.push("exit");
					reject(new Error("aborted"));
				};
			});
			const launch = launchDispatchPlan({
				plan,
				reservationOwnerId: "owner",
				dispatch: {
					async dispatch() {
						deepStrictEqual(
							board.rows().map((row) => [row.status, row.taskSummary]),
							[["enqueued", "inspect two"]],
						);
						deepStrictEqual(board.liveRows(), board.rows());
						return { runId, events: (async function* () {})(), finalPromise };
					},
					abort(id) {
						strictEqual(id, runId);
						order.push("abort");
						setImmediate(finish);
						return undefined;
					},
					async drainMember(id) {
						strictEqual(id, runId);
						order.push("drain");
					},
					reservations: {
						get: () => null,
						prepare() {
							throw new Error("already reserved");
						},
						rollbackUnconsumed() {
							order.push("rollback");
							return null;
						},
						release() {
							order.push("release");
							return null;
						},
					},
				},
				hooks: {
					collectives,
					requestForStep: () => ({ agentId: "coder", executionRole: "explorer", task: "inspect", requestOrigin: "user" }),
					register(handle) {
						if (failure === "register") throw new Error("register EIO");
						return handle.finalPromise
							.then((receipt) => ({ receipt }))
							.finally(() => {
								order.push("completion");
							});
					},
					onStarted() {
						throw new Error("start EIO");
					},
					onDispatchError: () => "admission refused",
					complete: () => ({}),
				},
			});
			await rejects(launch, new RegExp(`${failure} EIO`));
			deepStrictEqual(board.rows(), []);
			deepStrictEqual(order, [
				"abort",
				"exit",
				...(failure === "start" ? ["completion"] : []),
				"drain",
				"rollback",
				"release",
			]);
		}
	});

	it("reserves each preflighted route once and starts dependents before unrelated playbook peers settle", async (t) => {
		const home = await isolatePancodeEnvForTest(t);
		const workspaceRoot = join(home.dir, "project");
		mkdirSync(workspaceRoot, { recursive: true });
		const root = newRunId();
		const ctx = dispatchStubContext();
		const agents = ctx.getContract("agents");
		ok(agents);
		const bundle = makeDispatchBundle(ctx, {
			spawnWorker: () => ({
				pid: null,
				promise: Promise.resolve({ exitCode: 0, signal: null }),
				heartbeatAt: { current: Date.now(), monotonic: 0 },
				events: (async function* () {
					yield* observedReadEvents();
					yield {
						type: "message_end",
						message: {
							role: "assistant",
							stopReason: "stop",
							content: JSON.stringify({
								summary: "Read fixture.txt. No changes required.",
								completion: { state: "done", limitations: [], unverified: [] },
							}),
						},
					};
				})(),
				abort() {},
			}),
		});
		const plan = compileExecutionPlan({
			topology: "fleet",
			rootTask: "inspect",
			maxWorkers: 2,
			onFailure: "continue",
			steps: ["slow", "fast", "next"].map((id) => ({
				id,
				task: id,
				agentId: "coder",
				executionRole: "explorer",
				scope: "readonly",
				expectedResultContract: "mutation-report",
				requestedAuthority: "read-only",
				approvedAuthority: "read-only",
				dependencies: id === "next" ? ["fast"] : [],
			})),
		});
		const previews: string[] = [];
		const events: string[] = [];
		let release!: () => void;
		const slow = new Promise<void>((resolve) => {
			release = resolve;
		});
		await bundle.extension.start();
		let fallback: ReturnType<typeof setTimeout> | undefined;
		try {
			const outcome = await executeFleetRun({
				plan,
				workspaceRoot,
				fleetRootId: root,
				playbookName: "inspect",
				commands: null,
				attributionEnabled: false,
				agents,
				dispatch: {
					...bundle.contract,
					preview(request) {
						strictEqual(request.cwd, workspaceRoot);
						strictEqual(request.readOnly, true);
						strictEqual(request.lineage?.rootRunId, root);
						previews.push(request.task);
						const resolution = bundle.contract.preview?.(request);
						ok(resolution);
						return resolution;
					},
					async dispatch(request, observer, preparation) {
						strictEqual(request.reservation?.memberId, request.task);
						if (request.task === "next")
							deepStrictEqual(
								request.predecessorHandoffs?.map((entry) => entry.stepId),
								["fast"],
							);
						const handle = await bundle.contract.dispatch(request, observer, preparation);
						if (request.task !== "slow") return handle;
						return { ...handle, finalPromise: Promise.all([handle.finalPromise, slow]).then(([receipt]) => receipt) };
					},
				},
				onStepDispatched({ stepId }) {
					events.push(`start ${stepId}`);
					if (stepId === "next") release();
				},
				onStepSettled({ stepId, succeeded }) {
					events.push(`end ${stepId}`);
					if (stepId === "fast" && !succeeded) release();
				},
				onStarted() {
					// A wave barrier would deadlock the test. Release the peer so the ordering assertion can fail.
					fallback = setTimeout(release, 15_000);
				},
			});
			ok(outcome.cleanRun, JSON.stringify([...outcome.result.results]));
			deepStrictEqual(previews.sort(), ["fast", "next", "slow"]);
			ok(events.indexOf("end fast") < events.indexOf("start next"));
			ok(events.indexOf("start next") < events.indexOf("end slow"));
		} finally {
			clearTimeout(fallback);
			release();
			await bundle.extension.stop?.();
		}
	});

	it("leaves a reclaimed sessionless collective and its pending seat untouched after orphan discovery", async (t) => {
		await isolatePancodeEnvForTest(t);
		const rootId = "fleet-reclaimed";
		const board = await openPeerCollective({
			ledger: rootId,
			root: rootId,
			origin: "fleet",
			tasks: [{ title: "work", brief: "work" }],
		});
		try {
			const ledger = await hostLedger(rootId);
			assignSeat(ledger, { id: rootId, collective: board.collective, task: board.tasks[0] ?? "t1" });
			const before = ledger.source.entries.length;
			const views = ledger.collectiveViews.bind(ledger);
			for (const when of ["yield", "writer"]) {
				orphanRoot(rootId);
				if (when === "writer") {
					// The replacement can itself die while the writer opens. Its identity must still differ.
					t.mock.method(
						ledger,
						"collectiveViews",
						() => {
							orphanRoot(rootId, 2_147_483_646);
							return views();
						},
						{ times: 1 },
					);
				}
				const recovery = recoverAgentLedgers(openRunRegistry(), pancodeStateDir(), {
					reservedRunIds: new Set(),
					repaired: new Set(),
				});
				// The scan is synchronous up to the yield before opening the ledger.
				if (when === "yield") writeFleetRootRecord({ rootId, playbook: "test", cwd: process.cwd() });
				strictEqual(await recovery, 0);
				strictEqual(ledger.source.entries.length, before);
				strictEqual(readFleetResult(rootId), null);
			}
		} finally {
			await closeCollective(board.ledger, board.collective);
		}
	});

	it("keeps an orphan recoverable when its journal cannot seal without stranding other roots", async () => {
		await isolateDispatchState();
		const bundle = makeDispatchBundle(dispatchStubContext());
		try {
			const stateDir = pancodeStateDir();
			const broken = "fleet-broken";
			const ready = "fleet-ready";
			for (const rootId of [broken, ready]) orphanRoot(rootId);
			const directory = telemetryRunDirectory(stateDir, broken);
			mkdirSync(directory, { recursive: true });
			writeFileSync(telemetryJournalPath(directory), "torn journal");
			const board = await openPeerCollective({
				ledger: ready,
				origin: "fleet",
				root: ready,
				tasks: [{ title: "work", brief: "work" }],
			});
			await bundle.extension.start();
			strictEqual(readFleetResult(broken), null);
			ok(readCollective(board.ledger, board.collective)?.close);
			deepStrictEqual(readFleetResult(ready)?.completion, { state: "stopped", stopReason: "owner_gone" });
		} finally {
			await bundle.extension.stop?.();
			restoreDispatchState();
		}
	});

	it("walks a 2-target route chain on connection failure and records routeMove, while a 1-target route does not fail over", async () => {
		const runChainCase = async (route: string | string[]) => {
			await isolateDispatchState();
			const settings = structuredClone(DEFAULT_SETTINGS);
			settings.safety.autonomy = "yolo";
			settings.fleet.retry.maxRetries = 1;
			settings.connections = [
				{ id: "primary", runtime: "openai", defaultModel: "m1" },
				{ id: "backup", runtime: "openai", defaultModel: "m2" },
			];
			settings.routes = { coder: route };
			const spawned: Array<{ connectionId: string; modelId: string }> = [];
			const bundle = makeDispatchBundle(dispatchStubContext({ settings }), {
				spawnWorker: (spec) => {
					const attempt = spawned.length;
					spawned.push({ connectionId: spec.connection.id, modelId: spec.wireModelId });
					const failFirst = attempt === 0;
					const resultPromise = Promise.resolve(
						failFirst
							? { exitCode: 1, signal: null, stderrTail: "[worker] provider error: HTTP 503 service unavailable" }
							: { exitCode: 0, signal: null },
					);
					return {
						pid: null,
						promise: resultPromise,
						heartbeatAt: { current: Date.now(), monotonic: 0 },
						events: (async function* () {
							if (!failFirst) {
								yield {
									type: "message_end" as const,
									message: { role: "assistant" as const, stopReason: "stop" as const, content: "ok" },
								};
							}
						})(),
						abort() {},
					};
				},
			});
			await bundle.extension.start();
			try {
				const handle = await bundle.contract.dispatch({
					agentId: "coder",
					task: "Complete the task",
					executionRole: "builder",
					requestOrigin: "user",
				});
				const assignment = bundle.contract.assignments?.get(handle.runId);
				ok(assignment);
				const receipt = await assignment.terminal;
				return { spawned, receipt };
			} finally {
				await bundle.extension.stop?.();
				restoreDispatchState();
			}
		};

		const twoTarget = await runChainCase(["primary/m1", "backup/m2"]);
		deepStrictEqual(twoTarget.spawned, [
			{ connectionId: "primary", modelId: "m1" },
			{ connectionId: "backup", modelId: "m2" },
		]);
		strictEqual(twoTarget.receipt?.connectionId, "backup");
		strictEqual(twoTarget.receipt?.wireModelId, "m2");
		strictEqual(twoTarget.receipt?.routeFrom, "user:coder");
		strictEqual(twoTarget.receipt?.routeMove?.fromConnectionId, "primary");
		strictEqual(twoTarget.receipt?.routeMove?.fromModelId, "m1");

		const oneTarget = await runChainCase("primary/m1");
		deepStrictEqual(oneTarget.spawned, [
			{ connectionId: "primary", modelId: "m1" },
			{ connectionId: "primary", modelId: "m1" },
		]);
		strictEqual(oneTarget.receipt?.connectionId, "primary");
		strictEqual(oneTarget.receipt?.wireModelId, "m1");
		strictEqual(oneTarget.receipt?.routeMove, undefined);
	});
});
