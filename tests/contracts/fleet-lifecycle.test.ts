// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { telemetryJournalPath, telemetryRunDirectory } from "../../src/core/telemetry/paths.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import {
	assignSeat,
	closeCollective,
	hostLedger,
	openPeerCollective,
	readCollective,
} from "../../src/domains/agentives/index.js";
import { compileExecutionPlan } from "../../src/domains/dispatch/execution-plan.js";
import { readFleetResult, writeFleetRootRecord } from "../../src/domains/dispatch/fleet-root-record.js";
import { executeFleetRun } from "../../src/domains/dispatch/fleet-run.js";
import { launchDispatchPlan } from "../../src/domains/dispatch/launch-dispatch-plan.js";
import { recoverAgentLedgers } from "../../src/domains/dispatch/ledger-recovery.js";
import { newRunId, openRunRegistry } from "../../src/domains/dispatch/state.js";
import {
	isolateDispatchState,
	makeDispatchBundle,
	observedReadEvents,
	restoreDispatchState,
} from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { isolatePancodeEnvForTest } from "../harness/scratch-env.js";

function orphanRoot(rootId: string, pid = 2_147_483_647): void {
	const record = writeFleetRootRecord({ rootId, playbook: "test", cwd: process.cwd() });
	writeFileSync(
		join(pancodeStateDir(), "fleet-runs", "owners", `${rootId}.json`),
		JSON.stringify({ ...record, pid, owner: { ...record.owner, pid } }),
	);
}

describe("fleet lifecycle boundary", () => {
	it("aborts and drains a dispatched worker before releasing its plan when registration or startup throws", async (t) => {
		await isolatePancodeEnvForTest(t);
		const plan = compileExecutionPlan({
			topology: "parallel",
			rootTask: "inspect",
			maxWorkers: 1,
			onFailure: "stop",
			steps: [
				{
					id: "one",
					task: "inspect",
					agentId: "coder",
					executionRole: "explorer",
					scope: "readonly",
					expectedResultContract: "mutation-report",
					requestedAuthority: "read-only",
					approvedAuthority: "read-only",
					dependencies: [],
				},
			],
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
