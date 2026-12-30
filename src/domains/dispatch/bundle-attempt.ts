// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { AsyncLocalStorage } from "node:async_hooks";
import { runInOwnTurn } from "../../core/timers.js";
import { asDispatchAdmissionError } from "./admission-error.js";
import { acquireAttemptLaunch, admitAttemptRoute, openAttemptAdmission } from "./attempt-admit.js";
import { createAttemptMeters, createAttemptSteering, createNativeAttemptStream } from "./attempt-fold.js";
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
	DriverRunningAttempt,
	DriverSpawned,
	DriverSpawnedAttempt,
	LaunchedAttempt,
	NativeAttemptState,
	OpenedAttempt,
	RunningAttempt,
	SpawnedAttempt,
} from "./attempt-state.js";
import { verifyAttemptOnHost } from "./attempt-verify.js";
import type { AdmissionOrderTicket } from "./bundle-capacity.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import type { ProbeClaim } from "./bundle-types.js";
import type { DispatchAdmissionObserver, DispatchPreparationOptions, DispatchRequest } from "./contract.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import type { BatchVerificationGate } from "./host-verification.js";
import { type CheckoutRootLookup, createAsyncCheckoutRootLookup } from "./worktree/task-worktree.js";

type NativeDriverState = Awaited<ReturnType<typeof admitAttemptRoute>>;

export function createNativeAttempt(rt: DispatchRuntime) {
	const nativeDriver: AttemptDriver<NativeDriverState> = {
		async admit(attempt) {
			const state = await admitAttemptRoute(rt, attempt);
			return { admission: state.admission, state };
		},
		async spawn(attempt, state) {
			const admitted: AdmittedAttempt = Object.assign(attempt, state);
			const prepared = Object.assign(admitted, await prepareAttemptWorker(rt, admitted));
			return Object.assign(prepared, await spawnAttemptWorker(rt, prepared)).spawned;
		},
		stream: (attempt) => createNativeAttemptStream(rt, attempt as SpawnedAttempt),
		steer(attempt, _state, text) {
			// A rejected write still consumed a directive number in the native ledger.
			const sequence = attempt.nextSteerSequence();
			attempt.directives?.record(sequence, text);
			if (!attempt.sendToWorker?.({ type: "steer", text, sequence })) {
				attempt.directives?.rejected(sequence, "the steer frame could not be written to the worker");
				return null;
			}
			return sequence;
		},
		async settle(attempt, _state, exited) {
			const running = attempt as RunningAttempt;
			const finalizing = Object.assign(running, createAttemptReceiptDraft(rt, running));
			try {
				const graded = await gradeAttemptResult(rt, finalizing, exited);
				const verified = Object.assign(graded, await verifyAttemptOnHost(rt, finalizing, graded));
				verified.refreshCancellation();
				const landed = Object.assign(verified, await landAttemptWorktree(rt, finalizing, verified));
				landed.sealGrade();
				return prepareNativeSettlement(rt, finalizing, landed);
			} catch (error) {
				finalizing.worker.delivery?.releaseClaim();
				throw error;
			}
		},
	};

	async function runWithDriver<TState>(attempt: OpenedAttempt, driver: AttemptDriver<TState>) {
		// Seated before capacity admission, so a request that times out in the queue ends its attempt there.
		attempt.ledgerSeat = await seatRequest(attempt.req);
		const signal = attempt.preparation?.signal;
		let driverState: TState;
		let launched: LaunchedAttempt | undefined;
		let spawned: DriverSpawned | undefined;
		let running: DriverRunningAttempt;
		try {
			try {
				// Admission and the spawn each hold the main thread for tens of ms, and a batch's workers come here together.
				const admitted = await runInOwnTurn(AsyncLocalStorage.bind(() => driver.admit(attempt)));
				driverState = admitted.state;
				launched = Object.assign(attempt, await acquireAttemptLaunch(rt, attempt, admitted.admission));
			} catch (error) {
				throw asDispatchAdmissionError(error, signal?.aborted === true);
			}
			const acquired = launched;
			spawned = await runInOwnTurn(AsyncLocalStorage.bind(() => driver.spawn(acquired, driverState)));
			if (!spawned.heldFollower) attempt.timing.workerSpawnedAt = new Date(rt.core.now()).toISOString();
			const spawnedAttempt: DriverSpawnedAttempt = Object.assign(
				launched,
				{
					spawned,
					toolTelemetryIngestionErrors: 0,
					finishContractAssistantText: "",
					finishContractAssistantTurnId: null,
					runIdForPermissionAudit: null,
				},
				createAttemptMeters(spawned.outputCaptureOptions),
				createAttemptSteering(spawned.canSteer ? (text) => driver.steer(spawnedAttempt, driverState, text) : undefined),
			);
			const folding = Object.assign(spawnedAttempt, { stream: driver.stream(spawnedAttempt, driverState) });
			running = Object.assign(folding, await openAttemptRun(rt, folding));
		} catch (error) {
			void spawned?.done.catch(() => {});
			try {
				spawned?.killOnSetupFailure();
			} catch (killError) {
				reportDispatchDiagnostic("stop orphaned worker after setup failure", killError);
			}
			try {
				attempt.unsubscribeAgentLedger?.();
				await launched?.closeRunJournal();
			} finally {
				launched?.launch.fail();
				attempt.prelaunched?.discard();
				failAttemptSeat(attempt.ledgerSeat, error, signal?.aborted);
			}
			throw error;
		}
		return startAttemptSettlement(rt, running, driver, driverState);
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
		let opened: OpenedAttempt;
		try {
			opened = Object.assign(
				attempt,
				openAttemptAdmission(rt, attempt, req, probeClaims, observer, preparation, settlement),
			);
		} catch (error) {
			throw asDispatchAdmissionError(error, preparation?.signal?.aborted === true);
		}
		return opened.req.delegationAgentId ? runWithDriver(opened, rt.acp) : runWithDriver(opened, nativeDriver);
	}

	return { admitDispatchAttempt };
}
