// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { telemetryJournalPath, telemetryRunDirectory } from "../../src/core/telemetry/paths.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import { openPeerCollective, readCollective } from "../../src/domains/agentives/index.js";
import { readFleetResult, writeFleetRootRecord } from "../../src/domains/dispatch/fleet-root-record.js";
import { isolateDispatchState, makeDispatchBundle, restoreDispatchState } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";

describe("fleet lifecycle boundary", () => {
	it("keeps an orphan recoverable when its journal cannot seal without stranding other roots", async () => {
		await isolateDispatchState();
		const bundle = makeDispatchBundle(dispatchStubContext());
		try {
			const stateDir = pancodeStateDir();
			const broken = "fleet-broken";
			const ready = "fleet-ready";
			for (const rootId of [broken, ready]) {
				const record = writeFleetRootRecord({ rootId, playbook: "test", cwd: process.cwd() });
				const pid = 2_147_483_647;
				writeFileSync(
					join(stateDir, "fleet-runs", "owners", `${rootId}.json`),
					JSON.stringify({ ...record, pid, owner: { ...record.owner, pid } }),
				);
			}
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
