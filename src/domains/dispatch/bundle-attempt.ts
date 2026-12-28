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
import { gradeAttemptResult } from "./attempt-grade.js";
import { landAttemptWorktree } from "./attempt-land.js";
import { failAttemptSeat, seatRequest } from "./attempt-ledger.js";
import { prepareAttemptWorker } from "./attempt-prepare.js";
import { createAttemptReceiptDraft } from "./attempt-receipt.js";
import { openAttemptRun } from "./attempt-run.js";
import { prepareNativeSettlement } from "./attempt-seal.js";
import { startAttemptSettlement } from "./attempt-settle.js";
import { spawnAttemptWorker } from "./attempt-spawn.js";
import type {
	AdmittedAttempt,
	AttemptDriver,
	AttemptSettlementState,
	DriverSpawnedAttempt,
	NativeAttemptState,
	RunningAttempt,
	SpawnedAttempt,
} from "./attempt-state.js";
import { verifyAttemptOnHost } from "./attempt-verify.js";
import type { AdmissionOrderTicket } from "./bundle-capacity.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import type { ProbeClaim } from "./bundle-types.js";
import type { DispatchAdmissionObserver, DispatchPreparationOptions, DispatchRequest } from "./contract.js";
import type { BatchVerificationGate } from "./host-verification.js";
import { type CheckoutRootLookup, createAsyncCheckoutRootLookup } from "./worktree/task-worktree.js";

type NativeDriverState = Awaited<ReturnType<typeof admitAttemptRoute>>;

export function createNativeAttempt(rt: DispatchRuntime) {
	const nativeDriver: AttemptDriver<NativeDriverState> = {
		async admit(attempt) {
			const route = await admitAttemptRoute(rt, attempt);
			return { admission: route.driverAdmission, state: route };
		},
		async spawn(attempt, state) {
			const admitted: AdmittedAttempt = Object.assign(attempt, state);
			const prepared = Object.assign(admitted, await prepareAttemptWorker(rt, admitted));
			return Object.assign(prepared, await spawnAttemptWorker(rt, prepared)).spawned;
		},
		stream: (attempt) => createNativeAttemptStream(rt, attempt as SpawnedAttempt),
		steer(attempt, _state, text, sequence) {
			attempt.directives?.record(sequence, text);
			if (!attempt.sendToWorker?.({ type: "steer", text, sequence })) {
				attempt.directives?.rejected(sequence, "the steer frame could not be written to the worker");
				return false;
			}
			return true;
		},
		async settle(attempt, _state, exited) {
			const running = attempt as RunningAttempt;
			const finalizing = Object.assign(running, createAttemptReceiptDraft(rt, running));
			try {
				const settling = {} as AttemptSettlementState;
				const graded = Object.assign(settling, await gradeAttemptResult(rt, finalizing, settling, exited));
				const verified = Object.assign(graded, await verifyAttemptOnHost(rt, finalizing, graded));
				verified.refreshCancellation();
				const landed = Object.assign(verified, await landAttemptWorktree(rt, finalizing, verified));
				landed.refreshCancellation();
				return prepareNativeSettlement(rt, finalizing, landed);
			} catch (error) {
				finalizing.worker.delivery?.releaseClaim();
				throw error;
			}
		},
	};

	async function runWithDriver<TState>(
		attempt: NativeAttemptState,
		opened: ReturnType<typeof openAttemptAdmission> & NativeAttemptState,
		driver: AttemptDriver<TState>,
		preparation?: DispatchPreparationOptions,
	) {
		// Seated before capacity admission, so a request that times out in the queue ends its attempt there.
		attempt.ledgerSeat = await seatRequest(opened.req);
		let driverState!: TState;
		const running = await (async () => {
			try {
				let launched: Awaited<ReturnType<typeof acquireAttemptLaunch>>;
				try {
					const admitted = await driver.admit(opened);
					driverState = admitted.state;
					launched = await acquireAttemptLaunch(rt, opened, admitted.admission);
				} catch (error) {
					throw asDispatchAdmissionError(error, preparation?.signal?.aborted === true);
				}
				const launchedAttempt = Object.assign(opened, launched);
				let spawned: Awaited<ReturnType<AttemptDriver<TState>["spawn"]>>;
				try {
					spawned = await driver.spawn(launchedAttempt, driverState);
				} catch (error) {
					await launchedAttempt.closeRunJournal();
					launchedAttempt.launch.fail();
					throw error;
				}
				if (!spawned.heldFollower) launchedAttempt.timing.workerSpawnedAt = new Date(rt.core.now()).toISOString();
				Object.assign(attempt, {
					toolTelemetryIngestionErrors: 0,
					finishContractAssistantText: "",
					finishContractAssistantTurnId: null,
					outcomeCode: null,
					runIdForPermissionAudit: null,
				});
				const spawnedAttempt: DriverSpawnedAttempt = Object.assign(
					launchedAttempt,
					{ spawned },
					createAttemptMeters(spawned.outputCaptureOptions),
					createAttemptSteering(
						spawned.canSteer ? (text, seq) => driver.steer(spawnedAttempt, driverState, text, seq) : undefined,
					),
				);
				const stream = driver.stream(spawnedAttempt, driverState);
				const folding = Object.assign(spawnedAttempt, { stream }, createAttemptFold(rt, spawnedAttempt, stream));
				return Object.assign(folding, await openAttemptRun(rt, folding));
			} catch (error) {
				attempt.prelaunched?.discard();
				failAttemptSeat(attempt.ledgerSeat, error, preparation?.signal?.aborted);
				throw error;
			}
		})();
		return await startAttemptSettlement(rt, running, driver, driverState);
	}

	async function admitDispatchAttempt(
		req: DispatchRequest,
		probeClaims: ProbeClaim[],
		observer?: DispatchAdmissionObserver,
		preparation?: DispatchPreparationOptions,
		settlement?: BatchVerificationGate,
		checkoutRoot?: CheckoutRootLookup,
		admissionTicket?: AdmissionOrderTicket,
	) {
		const attempt = {} as NativeAttemptState;
		attempt.admissionTicket = admissionTicket;
		attempt.checkoutRoot = checkoutRoot ?? (await createAsyncCheckoutRootLookup([req.cwd ?? process.cwd()]));
		let opened: ReturnType<typeof openAttemptAdmission> & NativeAttemptState;
		try {
			opened = Object.assign(
				attempt,
				openAttemptAdmission(rt, attempt, req, probeClaims, observer, preparation, settlement),
			);
		} catch (error) {
			throw asDispatchAdmissionError(error, preparation?.signal?.aborted === true);
		}
		return opened.req.delegationAgentId !== undefined
			? await runWithDriver(attempt, opened, rt.acp, preparation)
			: await runWithDriver(attempt, opened, nativeDriver, preparation);
	}

	return { admitDispatchAttempt };
}
