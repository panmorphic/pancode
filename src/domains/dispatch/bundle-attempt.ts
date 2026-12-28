// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { asDispatchAdmissionError } from "./admission-error.js";
import { acquireAttemptLaunch, admitAttemptRoute, openAttemptAdmission } from "./attempt-admit.js";
import {
	createAttemptFold,
	createAttemptMeters,
	createAttemptSteering,
	createNativeAttemptStream,
} from "./attempt-fold.js";
import { failAttemptSeat, seatRequest } from "./attempt-ledger.js";
import { prepareAttemptWorker } from "./attempt-prepare.js";
import { createAttemptReceiptDraft } from "./attempt-receipt.js";
import { openAttemptRun } from "./attempt-run.js";
import { startAttemptSettlement } from "./attempt-settle.js";
import { spawnAttemptWorker } from "./attempt-spawn.js";
import type {
	AdmittedAttempt,
	DriverSpawned,
	DriverSpawnedAttempt,
	DriverStream,
	LaunchedAttempt,
	NativeAttemptState,
	RunningAttempt,
	SpawnedAttempt,
} from "./attempt-state.js";
import type { AcpDriverState } from "./bundle-acp.js";
import type { AdmissionOrderTicket } from "./bundle-capacity.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import type { ProbeClaim } from "./bundle-types.js";
import type { DispatchAdmissionObserver, DispatchPreparationOptions, DispatchRequest } from "./contract.js";
import type { BatchVerificationGate } from "./host-verification.js";
import type { RunResult } from "./types.js";
import { type CheckoutRootLookup, createAsyncCheckoutRootLookup } from "./worktree/task-worktree.js";

export function createNativeAttempt(rt: DispatchRuntime) {
	const nativeDriver = {
		async admit(attempt: Parameters<typeof admitAttemptRoute>[1]) {
			const route = await admitAttemptRoute(rt, attempt);
			return { admission: route.driverAdmission, state: route };
		},
		async spawn(attempt: LaunchedAttempt, state: Awaited<ReturnType<typeof admitAttemptRoute>>): Promise<DriverSpawned> {
			const admitted: AdmittedAttempt = Object.assign(attempt, state);
			const prepared = Object.assign(admitted, await prepareAttemptWorker(rt, admitted));
			const spawned = Object.assign(prepared, await spawnAttemptWorker(rt, prepared));
			return spawned.spawned;
		},
		stream(attempt: DriverSpawnedAttempt): DriverStream {
			return createNativeAttemptStream(rt, attempt as SpawnedAttempt);
		},
		steer(attempt: DriverSpawnedAttempt, _state: unknown, text: string, sequence: number): boolean {
			attempt.directives?.record(sequence, text);
			if (!attempt.sendToWorker?.({ type: "steer", text, sequence })) {
				attempt.directives?.rejected(sequence, "the steer frame could not be written to the worker");
				return false;
			}
			return true;
		},
	};

	async function admitDispatchAttempt(
		req: DispatchRequest,
		probeClaims: ProbeClaim[],
		observer?: DispatchAdmissionObserver,
		preparation?: DispatchPreparationOptions,
		settlement?: BatchVerificationGate,
		checkoutRoot?: CheckoutRootLookup,
		admissionTicket?: AdmissionOrderTicket,
	): Promise<{
		runId: string;
		events: AsyncIterableIterator<unknown>;
		finalPromise: Promise<RunResult>;
		effectiveRequest: DispatchRequest;
	}> {
		// Filled phase by phase; each phase reads only what an earlier one set.
		const attempt = {} as NativeAttemptState;
		attempt.admissionTicket = admissionTicket;
		attempt.checkoutRoot = checkoutRoot ?? (await createAsyncCheckoutRootLookup([req.cwd ?? process.cwd()]));
		let openedAttempt: ReturnType<typeof openAttemptAdmission> & NativeAttemptState;
		try {
			openedAttempt = Object.assign(
				attempt,
				openAttemptAdmission(rt, attempt, req, probeClaims, observer, preparation, settlement),
			);
		} catch (error) {
			throw asDispatchAdmissionError(error, preparation?.signal?.aborted === true);
		}
		const isAcp = openedAttempt.req.delegationAgentId !== undefined;
		const driver = isAcp ? rt.acp : nativeDriver;
		// Seated before capacity admission, so a request that times out in the queue ends its attempt there.
		attempt.ledgerSeat = await seatRequest(openedAttempt.req);
		let driverState: unknown;
		const runningAttempt = await (async () => {
			try {
				let admitted: { admission: Awaited<ReturnType<typeof driver.admit>>["admission"]; state: unknown };
				let launched: Awaited<ReturnType<typeof acquireAttemptLaunch>>;
				try {
					admitted = await driver.admit(openedAttempt);
					driverState = admitted.state;
					launched = await acquireAttemptLaunch(rt, openedAttempt, admitted.admission);
				} catch (error) {
					throw asDispatchAdmissionError(error, preparation?.signal?.aborted === true);
				}
				const launchedAttempt = Object.assign(openedAttempt, launched);
				const spawned = await driver.spawn(launchedAttempt, driverState as never);
				if (!spawned.heldFollower) launchedAttempt.timing.workerSpawnedAt = new Date(rt.core.now()).toISOString();
				attempt.toolTelemetryIngestionErrors = 0;
				attempt.finishContractAssistantText = "";
				attempt.finishContractAssistantTurnId = null;
				attempt.outcomeCode = null;
				attempt.runIdForPermissionAudit = null;
				const meters = createAttemptMeters(spawned.outputCaptureOptions);
				const spawnedAttempt: DriverSpawnedAttempt = Object.assign(
					launchedAttempt,
					{ spawned },
					meters,
					createAttemptSteering(
						spawned.canSteer
							? (text, sequence) => driver.steer(spawnedAttempt, driverState as never, text, sequence)
							: undefined,
					),
				);
				const stream = driver.stream(spawnedAttempt, driverState as never);
				const foldingAttempt = Object.assign(spawnedAttempt, { stream }, createAttemptFold(rt, spawnedAttempt, stream));
				return Object.assign(foldingAttempt, await openAttemptRun(rt, foldingAttempt));
			} catch (error) {
				attempt.prelaunched?.discard();
				// The seat has no run that will seal; its attempt ends here.
				failAttemptSeat(attempt.ledgerSeat, error, preparation?.signal?.aborted);
				throw error;
			}
		})();
		if (isAcp) {
			const settled = await rt.acp.settleRunning(runningAttempt, driverState as AcpDriverState);
			return { ...settled, effectiveRequest: runningAttempt.req };
		}
		const finalizingAttempt = Object.assign(
			runningAttempt as RunningAttempt,
			createAttemptReceiptDraft(rt, runningAttempt as RunningAttempt),
		);
		return await startAttemptSettlement(rt, finalizingAttempt);
	}

	return {
		admitDispatchAttempt,
	};
}
