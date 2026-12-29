// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, doesNotMatch, match, ok, rejects, strictEqual } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pricedUsd, sumPricing } from "../../src/core/telemetry/pricing.js";
import { ToolNames } from "../../src/core/tool-names.js";
import type { TurnEnd } from "../../src/core/turn-end.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import {
	heldLedger,
	type MailHost,
	openMailHost,
	prepareSessionLaunch,
	readAgentLedgerFiles,
} from "../../src/domains/agentives/index.js";
import type { DispatchRequest } from "../../src/domains/dispatch/contract.js";
import { createDispatchRunEventRegistry } from "../../src/domains/dispatch/dispatch-run-events.js";
import { agentRoleFactsResolver } from "../../src/domains/dispatch/execution-role.js";
import { fleetEndDocument } from "../../src/domains/dispatch/fleet-end-document.js";
import { writeFleetResult, writeFleetRootRecord } from "../../src/domains/dispatch/fleet-root-record.js";
import { BATCH_RESULT_BYTES } from "../../src/domains/dispatch/handback.js";
import { fleetRootTelemetryContext } from "../../src/domains/dispatch/run-telemetry.js";
import { listFleetRuns } from "../../src/domains/dispatch/state.js";
import type { SpawnedWorker, SpawnedWorkerResult } from "../../src/domains/dispatch/worker-spawn.js";
import { ownedCallJournal } from "../../src/domains/telemetry/call-journal.js";
import { readSealedScopeRecords } from "../../src/domains/telemetry/run-record.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { createRelayPump } from "../../src/lib/mailbox/relay.js";
import {
	awaitReceipt,
	enqueueRoutedEnvelope,
	LAUNCH_TTL_MS,
	localEnvelopePending,
	type MailRoute,
	mailboxRoot,
	openMailbox,
	postLocalEnvelope,
	readMailboxOwner,
	readReceipt,
	refusedReceipt,
	settleRouted,
	stageLaunch,
	sweepMailboxes,
	writeMailRoute,
} from "../../src/lib/mailbox/store.js";
import { handleRun } from "../../src/session-control/slash-handlers/run.js";
import { createBackgroundWork } from "../../src/tools/background-work.js";
import { registerAllTools } from "../../src/tools/bootstrap.js";
import { createDispatchTool } from "../../src/tools/dispatch.js";
import { createMonitorTool } from "../../src/tools/monitor.js";
import { fleetEndAnswer } from "../../src/tools/monitor-fleet.js";
import { createRegistry } from "../../src/tools/registry.js";
import type { ToolResult } from "../../src/tools/tool-spec.js";
import { makeDispatchBundle, observedReadEvents } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { fixtureEnvelope } from "../harness/receipt.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

describe("mailed task settlement", () => {
	let scratch: IsolatedPancodeEnv;
	let lead: MailHost;
	let child: MailHost;
	let delivered: string[];
	beforeEach(async () => {
		scratch = await isolatePancodeEnv("pancode-mail-");
		delivered = [];
		lead = await openMailHost({ sessionId: "lead", deliver: () => undefined });
		const launch = await prepareSessionLaunch(lead.sessionId);
		process.env.PANCODE_MAIL_LAUNCH = launch.token;
		child = await openMailHost({
			sessionId: "child",
			fresh: true,
			holdTaskDone: () => true,
			deliver: (mail) => {
				if (mail.task) delivered.push(mail.task);
			},
		});
	});
	afterEach(async () => {
		try {
			await child.close();
			await lead.close();
		} finally {
			scratch.restore();
		}
	});

	async function assign(taskId: string, dependsOn: string[] = []) {
		const result = await lead.assign({
			to: "session:child",
			taskId,
			title: taskId,
			note: "work",
			dependsOn,
			notifyOn: [],
		});
		strictEqual(result.status, "accepted");
		return `session:lead\n${taskId}`;
	}

	function evidence(task: string, status: NonNullable<TurnEnd["review"]>["status"]): TurnEnd {
		return {
			id: "te_mail",
			mailTasks: [task],
			terminal: { kind: "completed" },
			reply: { kind: "ref", turnId: "reply" },
			effects: { kind: "none" },
			assessment: { status: "settled", facts: [], verdict: "unknown" },
			claim: { kind: "none", reason: "watched" },
			outstanding: { handles: [], approvals: [], questions: [] },
			review: { id: "r1", status },
			doubtReturned: true,
		};
	}

	it("holds done until its own settled review, and releases only that task's dependents once", async () => {
		const first = await assign("first");
		const second = await assign("second");
		const next = await assign("next", ["first"]);
		await assign("later", ["second"]);
		strictEqual((await child.report({ taskId: "first", state: "done" })).held, true);
		deepStrictEqual(delivered, [first, second]);
		child.settled(first, evidence(first, "passed"), null);
		child.settled(first, evidence(first, "failed"), null);
		child.settled(second, evidence(first, "passed"), null);
		const retry = await child.report({ taskId: "first", state: "failed" });
		match(retry.reason ?? "", /already done/);
		deepStrictEqual(delivered, [first, second, next]);
		deepStrictEqual(
			child.tasks().held.map((task) => task.state),
			["done", "failed", "ready", "failed"],
		);
	});

	it("never treats a returned doubt, missing reader or provisional assessment as a pass", async () => {
		for (const status of ["failed", "unavailable", "timed_out", "passed"] as const) {
			const key = await assign(status);
			const end = evidence(key, status);
			child.settled(
				key,
				status === "passed" ? { ...end, assessment: { ...end.assessment, status: "provisional" } } : end,
				null,
			);
			const retry = await child.report({ taskId: status, state: "done" });
			match(retry.reason ?? "", /already failed/);
		}
	});

	it("serializes racing reports before either can overwrite the terminal fact", async () => {
		await assign("race");
		const [failure, late] = await Promise.all([
			child.report({ taskId: "race", state: "failed" }),
			child.report({ taskId: "race", state: "claimed" }),
		]);
		strictEqual(failure.reason, null);
		match(late.reason ?? "", /already failed/);
		const lines = heldLedger("child")?.mail.flatMap(({ rec }) => (rec.kind === "task" ? [rec.state] : []));
		deepStrictEqual(lines, ["ready", "failed"]);
	});

	it("a later blocked report supersedes held done until the task is explicitly resumed", async () => {
		const key = await assign("check");
		const next = await assign("next", ["check"]);
		child.claimed(key);
		strictEqual((await child.report({ taskId: "check", state: "done", note: "premature" })).held, true);
		await child.report({ taskId: "check", state: "blocked", note: "need input" });
		child.settled(key, evidence(key, "passed"), null);
		await lead.send({ to: "session:child", text: "input" });
		deepStrictEqual(
			child.tasks().held.map((task) => task.state),
			["blocked", "waiting"],
		);
		deepStrictEqual(delivered, [key]);
		strictEqual((await child.report({ taskId: "check", state: "done", note: "confirmed" })).held, true);
		child.settled(key, evidence(key, "passed"), null);
		await lead.send({ to: "session:child", text: "confirm" });
		deepStrictEqual(delivered, [key, next]);
		match(child.tasks().held[0]?.note ?? "", /confirmed/);
	});

	it("reserves a staged launch's task id before claim, including against auto-generated ids", async () => {
		const first = {
			kind: "task.assign" as const,
			body: { taskId: "t1", title: "launch", note: "first", dependsOn: [], reportTo: "session:lead", notifyOn: [] },
		};
		await prepareSessionLaunch(lead.sessionId, first);
		await rejects(prepareSessionLaunch(lead.sessionId, first), /task id t1 is already used/);
		const input = { to: "session:child", title: "next", note: "work", notifyOn: [] };
		strictEqual((await lead.assign({ ...input, taskId: "t1" })).status, "refused");
		strictEqual((await lead.assign(input)).status, "accepted");
		deepStrictEqual(delivered, ["session:lead\nt2"]);
	});

	it("cancels only a proven unpublished launch reservation across restarts", async () => {
		const first = {
			kind: "task.assign" as const,
			body: { taskId: "retry", title: "launch", note: "first", dependsOn: [], reportTo: "session:lead", notifyOn: [] },
		};
		await rejects(
			prepareSessionLaunch("lead", first, async () => {
				throw new Error("before publication");
			}),
			/before publication/,
		);
		await lead.close();
		lead = await openMailHost({ sessionId: "lead", deliver: () => undefined });
		await rejects(
			prepareSessionLaunch("lead", first, async (record, root) => {
				stageLaunch(record, root);
				throw new Error("after publication");
			}),
			/after publication/,
		);
		await rejects(prepareSessionLaunch("lead", first), /task id retry is already used/);
	});

	it("stops advertising a closed child as reachable", async () => {
		await assign("check");
		strictEqual(lead.list().find((agent) => agent.address === "session:child")?.reachable, true);
		await child.close();
		const ended = lead.list().find((agent) => agent.address === "session:child");
		strictEqual(ended?.state, "ended");
		strictEqual(ended?.reachable, false);
	});

	it("flushes a turn settling concurrently with close and fails only the unfinished task", async (t) => {
		for (const taskId of ["finished", "unfinished"]) {
			const assigned = await lead.assign({ to: "session:child", taskId, title: taskId, note: "work" });
			strictEqual(assigned.status, "accepted");
		}
		const key = "session:lead\nfinished";
		child.settled(key, evidence(key, "passed"), null);
		await child.close();
		await t.waitFor(() =>
			deepStrictEqual(
				lead.tasks().assigned.map((task) => task.state),
				["done", "failed"],
			),
		);
		const receipts = heldLedger("lead")?.mail.filter(({ rec }) => rec.kind === "in" && rec.env.kind === "task.status");
		strictEqual(receipts?.length, 2);
	});

	function abandonMailbox(recent?: "incoming" | "claimed") {
		const dir = join(mailboxRoot(), "lost");
		writeFileSync(join(dir, "owner.json"), JSON.stringify({ ...readMailboxOwner("lost"), pid: 2147483647 }));
		const old = new Date(Date.now() - 2 * LAUNCH_TTL_MS);
		for (const file of ["owner.json", "incoming", "claimed"]) {
			if (file !== recent) utimesSync(join(dir, file), old, old);
		}
	}

	it("refreshes the recovery clock when an idle long-running mailbox wakes", async (t) => {
		const old = Date.now() - 2 * LAUNCH_TTL_MS;
		const clock = t.mock.method(Date, "now", () => old);
		const box = openMailbox("lost", () => undefined, { nudge: false, watch: false });
		clock.mock.restore();
		try {
			const path = join(mailboxRoot(), "lost", "owner.json");
			utimesSync(path, new Date(old), new Date(old));
			await t.waitFor(() => ok(statSync(path).mtimeMs > Date.now() - LAUNCH_TTL_MS));
		} finally {
			box.close(true);
		}
	});

	it("keeps new mail pending when a two-day-old session dies until restart answers the original UUID", async () => {
		const box = openMailbox("lost", () => undefined, { nudge: false, watch: false });
		try {
			const id = randomUUID();
			const at = new Date().toISOString();
			strictEqual(
				postLocalEnvelope({
					v: 1,
					id,
					kind: "message",
					from: "session:lead",
					to: "session:lost",
					createdAt: at,
					body: { text: "hello" },
				}),
				null,
			);
			const answered = randomUUID();
			strictEqual(box.answer({ v: 1, id: answered, status: "accepted", at }), true);
			abandonMailbox("incoming");
			strictEqual(await awaitReceipt("lost", id, 0), null);
			strictEqual((await awaitReceipt("lost", answered, 0))?.status, "accepted");
			box.close(false);
			sweepMailboxes();
			const resumed = openMailbox("lost", () => undefined, { nudge: false, watch: false });
			try {
				deepStrictEqual(
					resumed.take().map((claim) => claim.id),
					[id],
				);
				strictEqual(resumed.answer({ v: 1, id, status: "accepted", at }), true);
				resumed.release(id);
				strictEqual((await awaitReceipt("lost", id, 0))?.status, "accepted");
			} finally {
				resumed.close(true);
			}
		} finally {
			box.close(false);
		}
	});

	it("recovers a recent claim even when the owner and incoming directory are old", () => {
		const box = openMailbox("lost", () => undefined, { nudge: false, watch: false });
		const id = randomUUID();
		strictEqual(
			postLocalEnvelope({
				v: 1,
				id,
				kind: "message",
				from: "session:lead",
				to: "session:lost",
				createdAt: new Date().toISOString(),
				body: { text: "work" },
			}),
			null,
		);
		strictEqual(box.take()[0]?.id, id);
		box.close(false);
		abandonMailbox("claimed");
		const resumed = openMailbox("lost", () => undefined, { nudge: false, watch: false });
		try {
			strictEqual(readReceipt("lost", id), null);
			const recovered = resumed.take();
			strictEqual(recovered[0]?.id, id);
			strictEqual(recovered[0]?.recovered, true);
		} finally {
			resumed.close(true);
		}
	});

	it("expires abandoned incoming and claimed mail only after a durable first-wins answer", async () => {
		const root = mailboxRoot();
		const box = openMailbox("lost", () => undefined, { nudge: false, watch: false });
		const post = () => {
			const id = randomUUID();
			strictEqual(
				postLocalEnvelope({
					v: 1,
					id,
					kind: "message",
					from: "session:lead",
					to: "session:lost",
					createdAt: new Date().toISOString(),
					body: { text: "work" },
				}),
				null,
			);
			return id;
		};
		const claimed = post();
		const accepted = post();
		strictEqual(box.take().length, 2);
		strictEqual(box.answer({ v: 1, id: accepted, status: "accepted", at: new Date().toISOString() }), true);
		const incoming = post();
		box.close(false);
		abandonMailbox();
		const receipts = join(root, "lost", "receipts");
		renameSync(receipts, `${receipts}.saved`);
		writeFileSync(receipts, "not a directory");
		try {
			sweepMailboxes(root);
			for (const id of [claimed, incoming]) strictEqual(localEnvelopePending("lost", id, root), true);
		} finally {
			unlinkSync(receipts);
			renameSync(`${receipts}.saved`, receipts);
		}
		sweepMailboxes(root);
		strictEqual(readMailboxOwner("lost"), null);
		strictEqual(readReceipt("lost", accepted)?.status, "accepted");
		for (const id of [claimed, incoming]) {
			strictEqual(localEnvelopePending("lost", id, root), false);
			strictEqual(readReceipt("lost", id)?.status, "refused");
			match((await awaitReceipt("lost", id, 0))?.reason ?? "", /expired/);
		}
		const resumed = openMailbox("lost", () => undefined, { nudge: false, watch: false });
		try {
			deepStrictEqual(resumed.take(), []);
		} finally {
			resumed.close(true);
		}
	});

	it("lets a waiting sender expire a dead receiver without another boot or global sweep", async () => {
		const root = mailboxRoot();
		const box = openMailbox("lost", () => undefined, { nudge: false, watch: false });
		const id = randomUUID();
		strictEqual(
			postLocalEnvelope({
				v: 1,
				id,
				kind: "message",
				from: "session:lead",
				to: "session:lost",
				createdAt: new Date().toISOString(),
				body: { text: "work" },
			}),
			null,
		);
		box.close(false);
		abandonMailbox();
		const receipt = await awaitReceipt("lost", id, 0, root, "lead", new AbortController().signal);
		strictEqual(receipt?.status, "refused");
		deepStrictEqual(readReceipt("lost", id), receipt);
		strictEqual(localEnvelopePending("lost", id, root), false);
	});

	it("retries the admitted decision on close after a receipt write failure", async (t) => {
		const receipts = join(mailboxRoot(), "child", "receipts");
		const id = randomUUID();
		renameSync(receipts, `${receipts}.saved`);
		writeFileSync(receipts, "not a directory");
		try {
			strictEqual(
				postLocalEnvelope({
					v: 1,
					id,
					from: "session:lead",
					to: "session:child",
					createdAt: new Date().toISOString(),
					kind: "task.assign",
					body: { taskId: "retry", title: "retry", note: "work", reportTo: "session:lead", dependsOn: [], notifyOn: [] },
				}),
				null,
			);
			await t.waitFor(() => deepStrictEqual(delivered, ["session:lead\nretry"]));
			strictEqual(readReceipt("child", id), null);
		} finally {
			unlinkSync(receipts);
			renameSync(`${receipts}.saved`, receipts);
		}
		await child.close();
		strictEqual(readReceipt("child", id)?.status, "accepted");
	});

	it("replays a flushed terminal receipt under its original UUID until the assigner accepts it", async (t) => {
		const result = await lead.assign({ to: "session:child", taskId: "cut", title: "cut", note: "work" });
		strictEqual(result.status, "accepted");
		const owner = join(mailboxRoot(), "lead", "owner.json");
		renameSync(owner, `${owner}.saved`);
		let id: string;
		try {
			await child.close();
			const out = readAgentLedgerFiles("child").mail.flatMap(({ rec }) =>
				rec.kind === "out" && rec.env.kind === "task.status" ? [rec.env.id] : [],
			);
			strictEqual(out.length, 1);
			id = out[0] as string;
			strictEqual(readReceipt("lead", id), null);
			child = await openMailHost({ sessionId: "child", deliver: () => undefined, wake: { pollMs: 50 } });
			strictEqual(lead.tasks().assigned[0]?.state, "waiting");
		} finally {
			renameSync(`${owner}.saved`, owner);
		}
		await t.waitFor(() => strictEqual(lead.tasks().assigned[0]?.state, "failed"));
		await t.waitFor(() =>
			strictEqual(
				heldLedger("child")?.mail.some(({ rec }) => rec.kind === "accepted" && rec.id === id),
				true,
			),
		);
		strictEqual(readReceipt("lead", id)?.status, "accepted");
		await child.close();
		child = await openMailHost({ sessionId: "child", deliver: () => undefined });
		const sent = readAgentLedgerFiles("child").mail.filter(({ rec }) => rec.kind === "out");
		strictEqual(sent.length, 1);
	});

	it("does not transmit mail that was settled before its durable attempt mark", () => {
		const root = mailboxRoot();
		const id = randomUUID();
		const createdAt = new Date().toISOString();
		const pin = { hostId: "remote", endpointHash: "a".repeat(64) };
		const route: MailRoute = {
			v: 2,
			local: "session:lead",
			peer: "session:away",
			...pin,
			side: "lead",
			kind: "launch",
			createdAt,
		};
		writeMailRoute(route, root);
		strictEqual(
			enqueueRoutedEnvelope(
				{ v: 1, id, kind: "message", from: route.local, to: route.peer, createdAt, body: { text: "work" } },
				route,
				root,
			),
			null,
		);
		let sends = 0;
		const pump = createRelayPump({
			root,
			side: "lead",
			pairs: () => [{ localId: "lead", peerId: "away", ...pin }],
			canSend: () => settleRouted("away", "lead", refusedReceipt(id, "route retired"), root, "lead"),
			send: () => {
				sends++;
				return true;
			},
		});
		pump.tick();
		strictEqual(sends, 0);
	});
});

describe("monitor and steer tools", () => {
	/**
	 * monitor and steer through the session registry against the real dispatch
	 * bundle. The only stand-in is the worker process: a controlled worker that
	 * records what the steer channel delivered and finishes when the test says so.
	 */

	function controlledWorker(outputText?: string) {
		let resolve!: (value: SpawnedWorkerResult) => void;
		const done = new Promise<SpawnedWorkerResult>((yes) => {
			resolve = yes;
		});
		let aborts = 0;
		const messages: Array<{ type: string; text?: string }> = [];
		const worker: SpawnedWorker = {
			pid: null,
			promise: done,
			heartbeatAt: { current: Date.now(), monotonic: performance.now() },
			abort() {
				aborts += 1;
				resolve({ exitCode: null, signal: "SIGTERM" });
			},
			send(message) {
				messages.push(message as { type: string; text?: string });
				return true;
			},
			events: (async function* () {
				const outcome = await done;
				// A provenance report carries the observed-evidence obligation (fleet design 4.8): the stub reads before it answers.
				if (outcome.exitCode === 0) for (const event of observedReadEvents("package.json")) yield event;
				if (outcome.exitCode === 0)
					yield {
						type: "message_end",
						message: {
							role: "assistant",
							stopReason: "stop",
							content: outputText ?? JSON.stringify({ confirmedFacts: [], missingEvidence: [], nextInspections: [] }),
						},
					};
			})(),
		};
		return {
			worker,
			messages,
			aborts: () => aborts,
			finish: () => resolve({ exitCode: 0, signal: null }),
			failRetryably: () => resolve({ exitCode: 1, signal: null, stderrTail: "HTTP 503 Service Unavailable" }),
		};
	}

	/** Runs belong to the session that dispatched them, and monitor and steer act as that session. */
	const SESSION_ID = "session-monitor";

	async function fixture(scratch: IsolatedPancodeEnv, outputText?: string) {
		const workers: ReturnType<typeof controlledWorker>[] = [];
		const context = dispatchStubContext();
		const bundle = makeDispatchBundle(context, {
			getSessionId: () => SESSION_ID,
			spawnWorker: () => {
				const worker = controlledWorker(outputText);
				workers.push(worker);
				return worker.worker;
			},
		});
		await bundle.extension.start();
		const registry = createRegistry({ safety: createWorkerSafety({ cwd: scratch.dir }) });
		registerAllTools(registry, { mcpCapabilities: false, dispatch: bundle.contract });
		const request: DispatchRequest = {
			agentId: "scout",
			executionRole: "explorer",
			task: "Inspect isolated fixture evidence.",
			cwd: scratch.dir,
			requestOrigin: "internal",
			resultContractOverride: { kind: "provenance-report" },
		};
		return {
			contract: bundle.contract,
			agents: context.getContract("agents"),
			workers,
			request,
			async call(tool: string, args: Record<string, unknown>): Promise<ToolResult> {
				const verdict = await registry.invoke({ tool, args }, { sessionId: SESSION_ID });
				if (verdict.kind !== "ok") throw new Error(`${tool} was not admitted: ${JSON.stringify(verdict)}`);
				return verdict.result;
			},
			async stop() {
				for (const worker of workers) worker.finish();
				await bundle.extension.stop?.();
			},
		};
	}

	function okResult(result: ToolResult): Extract<ToolResult, { kind: "ok" }> {
		if (result.kind !== "ok") throw new Error(`expected ok, got ${JSON.stringify(result)}`);
		return result;
	}

	function errorMessage(result: ToolResult): string {
		if (result.kind !== "error") throw new Error(`expected error, got ${JSON.stringify(result)}`);
		return result.message;
	}

	describe("monitor tool", () => {
		let scratch: IsolatedPancodeEnv;
		beforeEach(async () => {
			scratch = await isolatePancodeEnv("pancode-monitor-tool-");
		});
		afterEach(() => scratch.restore());

		it("Esc can re-arm after its original dispatch wait and stop handle are gone", async (t) => {
			const f = await fixture(scratch);
			const backgroundWork = createBackgroundWork();
			const tool = createDispatchTool({
				dispatch: f.contract,
				backgroundWork,
				getAgentSpecs: () => f.agents?.listSpecs() ?? [],
				getAutonomy: () => "yolo",
			});
			try {
				const running = tool.run(
					{ agent: "scout", task: "Inspect fixture evidence." },
					{ sessionId: SESSION_ID, toolCallId: "esc-dispatch" },
				);
				await t.waitFor(() => strictEqual(f.workers.length, 1), { timeout: 5_000 });
				strictEqual(backgroundWork.backgroundDispatch("other"), null);
				// The first arm expires unused. The tool call returns, but the scheduler is still live.
				strictEqual(backgroundWork.backgroundDispatch(SESSION_ID)?.converted, true);
				okResult(await running);
				strictEqual(backgroundWork.dispatchCount(), 0);
				strictEqual(backgroundWork.backgroundDispatch("other"), null);
				const armed = backgroundWork.backgroundDispatch(SESSION_ID);
				strictEqual(armed?.converted, false);
				strictEqual(f.workers[0]?.aborts(), 0);
				armed.stop();
				await t.waitFor(() => strictEqual(f.workers[0]?.aborts(), 1));
				await t.waitFor(() => strictEqual(backgroundWork.backgroundDispatch(SESSION_ID), null));
			} finally {
				await f.stop();
			}
		});

		it("/run stays stoppable while its independently admitted worker runs, not after settlement", async (t) => {
			const f = await fixture(scratch);
			const work = createBackgroundWork();
			const notices: string[] = [];
			try {
				const run = handleRun(
					"coder",
					"Inspect fixture evidence.",
					{
						dispatch: f.contract,
						getAgentRoleFacts: agentRoleFactsResolver((agentId) => f.agents?.getSpec(agentId) ?? null),
						io: { stdout: () => {}, stderr: () => {} },
						notice: (_level, text) => notices.push(text),
						beginStoppable(kind) {
							strictEqual(kind, "worker");
							const controller = new AbortController();
							const end = work.trackWorkerStop(SESSION_ID, () => controller.abort());
							return { signal: controller.signal, end };
						},
					},
					{ readOnly: true },
				);
				await t.waitFor(() => ok(f.workers.length || notices.length), { timeout: 5_000 });
				strictEqual(f.workers.length, 1, notices.join("\n"));
				const armed = work.backgroundDispatch(SESSION_ID);
				strictEqual(armed?.converted, false);
				strictEqual(f.workers[0]?.aborts(), 0);
				armed.stop();
				await run;
				strictEqual(f.workers[0]?.aborts(), 1);
				strictEqual(work.backgroundDispatch(SESSION_ID), null);
			} finally {
				await f.stop();
			}
		});

		it("returns each detached worker answer once in one collect and drains the root seal on stop", async (t) => {
			const context = dispatchStubContext();
			let started = 0;
			let rootId: string | undefined;
			const bundle = makeDispatchBundle(context, {
				getSessionId: () => SESSION_ID,
				spawnWorker: () => {
					if (!rootId) {
						rootId = listFleetRuns()[0]?.id;
						const root = fleetRootTelemetryContext(rootId);
						ok(root);
						const writer = ownedCallJournal(root);
						ok(writer);
						const seal = writer.sealAndClose.bind(writer);
						// Hold the coordinator behind its already collectable workers, as on a busy disk.
						t.mock.method(writer, "sealAndClose", async () => {
							await sleep(200);
							return seal();
						});
					}
					const worker = controlledWorker(
						JSON.stringify({
							findings: [{ claim: `finding-${++started}`, path: "package.json", line: 1 }],
							needsSplit: false,
							proposedSubtasks: [],
						}),
					);
					worker.finish();
					return worker.worker;
				},
			});
			await bundle.extension.start();
			try {
				const dispatch = createDispatchTool({
					dispatch: bundle.contract,
					getAgentSpecs: () => context.getContract("agents")?.listSpecs() ?? [],
					getAutonomy: () => "yolo",
				});
				const monitor = createMonitorTool({ dispatch: bundle.contract });
				const options = { sessionId: SESSION_ID };
				const launched = okResult(
					await dispatch.run(
						{
							agent: "scout",
							tasks: [1, 2, 3].map((n) => ({ task: `Inspect fixture section ${n}.` })),
							detach: true,
						},
						options,
					),
				);
				const batchId = launched.details?.batchId;
				strictEqual(typeof batchId, "string");
				const admitted = bundle.contract.listRuns();
				strictEqual(admitted.length, 3);
				for (const run of admitted) {
					ok(
						launched.output.includes(`agent=scout on this machine, ${run.connectionId}/${run.wireModelId}`),
						launched.output,
					);
				}
				const result = okResult(await monitor.run({ action: "collect", target: batchId, timeout_ms: 30_000 }, options));
				strictEqual(result.details?.collected, true, result.output);
				strictEqual(result.details?.runCount, 3);
				strictEqual(result.details?.failedCount, 0, result.output);
				for (const run of admitted) {
					ok(
						result.output.includes(`${run.id} agent=scout on this machine, ${run.connectionId}/${run.wireModelId}`),
						result.output,
					);
				}
				deepStrictEqual(result.output.match(/finding-\d/g)?.sort(), ["finding-1", "finding-2", "finding-3"]);
				doesNotMatch(result.output, /^runs: /m);
			} finally {
				await bundle.extension.stop?.();
			}
			ok(rootId);
			ok(readSealedScopeRecords(pancodeStateDir(), { kind: "run", id: rootId }), "stop returned before the root seal");
		});

		it("distinguishes failed retries, cancellations, kept partial work and missing rows", async () => {
			const f = await fixture(scratch);
			try {
				const failed = { ...fixtureEnvelope("initial"), sessionId: SESSION_ID, exitCode: 1, outcome: "failed" as const };
				const rows = [
					failed,
					{ ...failed, id: "retry", lineage: { attempt: 1, parentRunId: "initial", rootRunId: "initial", depth: 0 } },
					{ ...failed, id: "cancel", outcome: "canceled" as const },
					{
						...failed,
						id: "kept",
						host: { kind: "ssh" as const, id: "mini" },
						connectionId: "dynamo",
						outcomeCode: "worker_partial_work" as const,
					},
				];
				const monitor = createMonitorTool({
					dispatch: { ...f.contract, getRun: (id) => rows.find((row) => row.id === id) ?? null },
				});
				const result = okResult(await monitor.run({ action: "collect", target: ["retry", "cancel", "kept", "missing"] }));
				match(result.output, /total=4 failed=1 partial=1 canceled=1 missing=1/);
				match(result.output, /kept agent=coder on mini, dynamo\/model-a state=partial/);
				match(result.output, /retried retry after attempt 0 initial failed/);
				doesNotMatch(result.output, /recovered/);
				strictEqual(result.details?.failedCount, 1);
				strictEqual(result.details?.recoveredCount, undefined);
			} finally {
				await f.stop();
			}
		});

		it("collects an assignment and its terminal retry once, without skipping ownership of later aliases", async () => {
			const f = await fixture(scratch);
			try {
				const { runId, finalPromise } = await f.contract.dispatch(f.request);
				f.workers[0]?.finish();
				strictEqual((await finalPromise).outcome, "succeeded");
				const terminal = f.contract.getRun(runId);
				if (!terminal) throw new Error("missing terminal run");
				const initial = { ...fixtureEnvelope("initial"), sessionId: SESSION_ID, outcome: "failed" as const, exitCode: 1 };
				const retry = { ...terminal, lineage: { attempt: 1, parentRunId: initial.id, rootRunId: initial.id, depth: 0 } };
				const monitor = createMonitorTool({
					dispatch: {
						...f.contract,
						getRun: (id) => (id === runId ? retry : id === "foreign" ? { ...initial, id, sessionId: "other" } : initial),
						assignments: {
							get: () => null,
							getStored: (id) =>
								id === runId
									? null
									: {
											assignmentId: id,
											attempts: [id, runId],
											terminalRunId: runId,
											status: "succeeded",
										},
						},
					},
				});
				for (const target of [
					[initial.id, runId],
					[runId, initial.id, runId],
				]) {
					const collected = okResult(await monitor.run({ action: "collect", target }));
					match(collected.output, /collect complete for 1 run\(s\): total=1 failed=0 recovered=1/);
					strictEqual(collected.output.match(/after attempt 0 initial failed/g)?.length, 1);
					strictEqual(collected.output.match(/confirmedFacts/g)?.length, 1);
					strictEqual(collected.details?.runCount, 1);
					strictEqual(collected.details?.recoveredCount, 1);
					const runs = collected.details?.runs;
					deepStrictEqual(Array.isArray(runs) && runs.map((r) => [r.runId, r.assignmentId]), [[runId, initial.id]]);
				}
				match(errorMessage(await monitor.run({ action: "collect", target: [runId, "foreign"] })), /another session/);
			} finally {
				await f.stop();
			}
		});

		it("shows only the terminal retry's tools while journaling the whole assignment once", async () => {
			const f = await fixture(scratch);
			try {
				const { runId, events, finalPromise } = await f.contract.dispatch(f.request);
				f.workers[0]?.finish();
				const frames: unknown[] = [
					{ type: "pancode_tool_finish", payload: { tool: "grep", outcome: "failed" } },
					{ type: "attempt_start", runId, attempt: 1 },
				];
				for await (const event of events) frames.push(event);
				const receipt = await finalPromise;
				strictEqual(receipt.outcome, "succeeded");
				for (const batch of [false, true]) {
					const journal: string[] = [];
					const runEvents = createDispatchRunEventRegistry({
						journal: {
							open() {},
							append(id, entry) {
								journal.push(`${id}:${entry.type}`);
							},
							result() {},
							terminal() {},
						},
					});
					const stream = (async function* () {
						for (const event of frames)
							yield batch ? { type: "batch_run_event", runId: "initial", agentId: "scout", event } : event;
					})();
					if (batch) {
						await runEvents.registerBatch(
							{ batchId: "batch-a", assignmentIds: ["initial"], events: stream, finalPromise: Promise.resolve([receipt]) },
							["scout"],
						).completion;
					} else {
						await runEvents.registerSingle({ runId: "initial", events: stream, finalPromise }, "scout").completion;
					}
					const monitor = createMonitorTool({
						runEvents,
						dispatch: {
							...f.contract,
							assignments: {
								get: () => null,
								getStored: () => ({
									assignmentId: "initial",
									attempts: ["initial", runId],
									terminalRunId: runId,
									status: "succeeded",
								}),
							},
						},
					});
					const result = okResult(await monitor.run({ action: "tools", target: "initial" }));
					strictEqual(result.details?.runId, runId);
					strictEqual(result.details?.bufferAvailable, true);
					strictEqual(result.details?.callCount, 1);
					match(result.output, /pancode_tool_finish: read ok/);
					doesNotMatch(result.output, /grep failed/);
					const logical = runEvents.eventTail("initial")?.entries ?? [];
					strictEqual(logical[0]?.detail, "grep failed");
					deepStrictEqual(
						journal,
						logical.map((entry) => `initial:${entry.type}`),
					);
				}
			} finally {
				await f.stop();
			}
		});

		it("does not present a prior attempt's sealed answer or calls as a pruned terminal retry", async () => {
			const f = await fixture(scratch);
			try {
				const { runId, finalPromise } = await f.contract.dispatch(f.request);
				f.workers[0]?.finish();
				strictEqual((await finalPromise).outcome, "succeeded");
				const monitor = createMonitorTool({
					dispatch: {
						...f.contract,
						assignments: {
							get: () => null,
							getStored: () => ({
								assignmentId: runId,
								attempts: [runId, "pruned"],
								terminalRunId: "pruned",
								status: "failed",
							}),
						},
					},
				});
				const collect = okResult(await monitor.run({ action: "collect", target: [runId] }, {}));
				match(collect.output, /pruned agent=unknown state=missing/);
				doesNotMatch(collect.output, /provenance-report|confirmedFacts/);
				match(errorMessage(await monitor.run({ action: "tools", target: runId }, {})), /unknown run 'pruned'/);
				match(errorMessage(await monitor.run({ target: runId }, {})), /no available attempt/);
			} finally {
				await f.stop();
			}
		});

		it("answers a fleet root from its durable record and collects its sealed fleet_end facts", async () => {
			const f = await fixture(scratch);
			try {
				const rootId = "fleet-t4root00001";
				const build = await f.contract.dispatch(f.request);
				f.workers[0]?.finish();
				strictEqual((await build.finalPromise).outcome, "succeeded");
				writeFleetRootRecord({ rootId, playbook: "build-review", cwd: process.cwd() });
				const running = okResult(await f.call(ToolNames.Monitor, { target: rootId }));
				match(running.output, /fleet build-review root=fleet-t4root00001: running/);
				const pending = okResult(await f.call(ToolNames.Monitor, { action: "collect", target: rootId, timeout_ms: 20 }));
				strictEqual(pending.details?.complete, false);
				strictEqual(pending.details?.timedOut, true);
				match(errorMessage(await f.call(ToolNames.Monitor, { action: "record", target: rootId })), /has not sealed/);

				const worktree = {
					path: "/work/fleet-t4root00001",
					branch: "pancode/fleet-t4root00001",
					commit: "abc1234",
					preview: "pancode fleet land fleet-t4root00001",
					land: "pancode fleet land fleet-t4root00001 --yes",
				};
				const document = fleetEndDocument(
					{
						rootId,
						playbook: "build-review",
						planHash: "plan-hash",
						started: true,
						refusedBeforeStep: false,
						steps: [
							{ stepId: "build", runId: build.runId, outcome: "succeeded" },
							{ stepId: "review", runId: "run-review", outcome: "failed" },
						],
						stopCause: null,
						cleanRun: false,
						notRunStepIds: [],
						totalCost: sumPricing([pricedUsd("catalog", 0.25)]),
						totalUsage: null,
						worktree,
						limits: {
							maxCostUsd: null,
							maxCostSource: null,
							enforced: false,
							overshootPossible: false,
							timeoutMs: null,
						},
					},
					1,
					[{ code: "run_failed", message: "step review failed: tests red" }],
				);
				writeFleetResult(rootId, document);

				const collected = okResult(await f.call(ToolNames.Monitor, { action: "collect", target: [rootId] }));
				strictEqual(collected.details?.complete, true);
				deepStrictEqual(collected.details?.fleetEnd, JSON.parse(JSON.stringify(document)));
				match(collected.output, /completed verdict=partial exit=1/);
				match(collected.output, /- review failed run=run-review/);
				match(collected.output, /cause run_failed: step review failed: tests red/);
				match(collected.output, /worktree kept: \/work\/fleet-t4root00001 on pancode\/fleet-t4root00001/);
				match(collected.output, /cost: ~\$0\.25/);
				const buildAnswer = new RegExp(
					`build answer \\(run=${build.runId} agent=scout on this machine, \\S+\\):\\n\\{"confirmedFacts":\\[\\]`,
				);
				match(collected.output, buildAnswer, "collect carries each sealed step answer");
				doesNotMatch(collected.output, /review answer/, "a step without a sealed run record shows no answer");
				match(fleetEndAnswer(document), buildAnswer, "a playbook call's answer carries its steps' answers");
				match(
					okResult(await f.call(ToolNames.Monitor, { action: "record", target: rootId })).output,
					/"type": "fleet_end"/,
				);
				match(errorMessage(await f.call(ToolNames.Monitor, { action: "peek", target: rootId })), /names its step run ids/);

				writeFleetRootRecord({ rootId: "fleet-t4other0001", playbook: "build-review", cwd: scratch.dir });
				match(errorMessage(await f.call(ToolNames.Monitor, { target: "fleet-t4other0001" })), /belongs to another project/);
				match(errorMessage(await f.call(ToolNames.Monitor, { target: "fleet-nosuchroot" })), /unknown fleet root/);
			} finally {
				await f.stop();
			}
		});

		it("bounds sealed fleet step answers to 2KB each and 8KB total including cut markers", async () => {
			const big = JSON.stringify({
				confirmedFacts: ["x".repeat(3000)],
				missingEvidence: [],
				nextInspections: [],
			});
			const f = await fixture(scratch, big);
			try {
				const steps: Array<{ stepId: string; runId: string; outcome: "succeeded" }> = [];
				for (let i = 0; i < 5; i++) {
					const handle = await f.contract.dispatch(f.request);
					f.workers[i]?.finish();
					strictEqual((await handle.finalPromise).outcome, "succeeded");
					steps.push({ stepId: `step${i}`, runId: handle.runId, outcome: "succeeded" });
				}
				const rootId = "fleet-t4budget001";
				writeFleetRootRecord({ rootId, playbook: "big-answers", cwd: process.cwd() });
				const document = fleetEndDocument(
					{
						rootId,
						playbook: "big-answers",
						planHash: "plan-hash",
						started: true,
						refusedBeforeStep: false,
						steps,
						stopCause: null,
						cleanRun: true,
						notRunStepIds: [],
						totalCost: null,
						totalUsage: null,
						worktree: null,
						limits: {
							maxCostUsd: null,
							maxCostSource: null,
							enforced: false,
							overshootPossible: false,
							timeoutMs: null,
						},
					},
					0,
					[],
				);
				writeFleetResult(rootId, document);
				const collected = okResult(await f.call(ToolNames.Monitor, { action: "collect", target: [rootId] }));
				const sections = collected.output.split(/\nstep\d+ answer(?=[ (:])/u).slice(1);
				strictEqual(sections.length, 5);
				let totalAnswerBytes = 0;
				for (const section of sections.slice(0, 4)) {
					const body = section.slice(section.indexOf("\n") + 1);
					const bytes = Buffer.byteLength(body, "utf8");
					strictEqual(bytes <= 2048, true, `step answer exceeded 2048 bytes: ${bytes}`);
					match(body, /\[answer cut; monitor\(action="answer"/u);
					totalAnswerBytes += bytes;
				}
				strictEqual(totalAnswerBytes <= 8192, true, `total step answers exceeded 8192 bytes: ${totalAnswerBytes}`);
				match(sections[4] ?? "", /^: monitor\(action="answer"/u, "fifth step past 8KB budget emits pointer only");

				writeFleetResult(rootId, { ...document, causes: [{ code: "fixture", message: "界".repeat(10_000) }] });
				const oversized = okResult(await f.call(ToolNames.Monitor, { action: "collect", target: rootId }));
				strictEqual(Buffer.byteLength(oversized.output) <= BATCH_RESULT_BYTES, true);
				strictEqual(oversized.output.includes(`monitor(action="record", target="${rootId}")`), true);
			} finally {
				await f.stop();
			}
		});
	});
});
