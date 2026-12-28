// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { detectRunIdentity } from "../../core/run-identity.js";
import { factKnownValue } from "../../core/telemetry/known.js";
import { activeRunStoppable, WORKING } from "./active-run-state.js";
import { collectiveMemberTokenBudget } from "./attempt-admit.js";
import { joinAttemptSeat, recordEnvelopeStop } from "./attempt-ledger.js";
import type { DriverFoldingAttempt } from "./attempt-state.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import { assignmentScopeFor, rootOriginFields, routeMoveFields, runProvenanceFields } from "./bundle-support.js";
import type { ActiveRun } from "./bundle-types.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import { startDispatchEventPump } from "./event-pump.js";
import { withAttemptRole } from "./execution-role.js";
import { runLedgerProjection } from "./path-scope.js";
import { publishedLineage } from "./run-finish.js";
import type { RunEnvelope, RunResult } from "./types.js";

export async function openAttemptRun(rt: DispatchRuntime, attempt: DriverFoldingAttempt) {
	const { recordingJournal } = rt.core;
	const { context } = rt;
	const {
		admission,
		closeRunJournal,
		foldEvent,
		hostRun,
		launch,
		observer,
		req,
		runRegistryRef,
		settlement,
		spawned,
		steer,
		stream,
		timing,
		tokenMeter,
	} = attempt;

	// The worker or peer is already live; any failure to establish its tracking row
	// must not leave an orphaned subprocess holding a concurrency slot.
	let envelope!: RunEnvelope;
	let runningRowPersisted: Promise<void> = Promise.resolve();
	let identity!: ReturnType<typeof detectRunIdentity>;
	const eventIdentity = {
		agentId: req.agentId,
		task: req.task,
		...(admission.agentAudience !== undefined ? { agentAudience: admission.agentAudience } : {}),
		requestOrigin: admission.requestOrigin,
		connectionId: admission.connectionId,
		wireModelId: admission.wireModelId,
		runtimeId: admission.runtimeId,
		runtimeKind: admission.runtimeKind,
	};
	try {
		envelope = runRegistryRef.create({
			projection: runLedgerProjection(req, admission.pathScope, admission.withheldPaths),
			...(req.runIdHint !== undefined ? { id: req.runIdHint } : {}),
			agentId: req.agentId,
			executionRole: withAttemptRole(req.executionRole, req.lineage?.attempt ?? 0),
			...(admission.agentAudience !== undefined ? { agentAudience: admission.agentAudience } : {}),
			requestOrigin: admission.requestOrigin,
			...rootOriginFields(req),
			task: req.task,
			...(req.intent !== undefined ? { intent: structuredClone(req.intent) } : {}),
			budget: admission.budgetEnvelope,
			connectionId: admission.connectionId,
			wireModelId: admission.wireModelId,
			runtimeId: admission.runtimeId,
			runtimeKind: admission.runtimeKind,
			...(admission.routeWarning !== undefined ? { routeWarning: admission.routeWarning } : {}),
			timing,
			sessionId: req.ownerSessionId ?? null,
			cwd: admission.cwd,
			sessionShellHash: admission.hashes.sessionShellHash,
			dynamicHash: admission.hashes.dynamicHash,
			promptSignature: admission.hashes.promptSignature,
			toolSignature: admission.hashes.toolSignature,
		});
		if (req.record === true)
			runRegistryRef.update(envelope.id, {
				recording: recordingJournal.start(envelope.id, admission.host),
			});
		attempt.runIdForPermissionAudit = envelope.id;
		attempt.lineage = rt.control.lineageFor(req, envelope.id);
		const queuedAs = rt.capacity.adoptLaunchLease(req, launch, attempt.lineage);
		const seat = attempt.ledgerSeat;
		const joined =
			seat !== null &&
			joinAttemptSeat(seat, {
				agent: req.agentId,
				role: spawned.seatRole,
				run: envelope.id,
				...(queuedAs === envelope.id ? {} : { alias: queuedAs }),
				host: admission.host.id,
				route: { connection: admission.connectionId, model: admission.wireModelId },
				capabilities: spawned.seatCapabilities,
				...(spawned.seatWorktree ? { worktree: true } : {}),
			});
		spawned.onRunOpened?.(envelope.id, joined ? seat : null);
		identity = detectRunIdentity();
		const ledgerLineage = publishedLineage(attempt.lineage, hostRun);
		const ledgerAgent = spawned.ledgerAgent(envelope.id);
		runRegistryRef.update(envelope.id, {
			...(joined ? { ledgerLocator: { ledger: seat.ref.id, collective: seat.ref.collective, member: seat.member } } : {}),
			...(ledgerAgent !== undefined ? { agent: ledgerAgent } : {}),
			status: "running",
			pid: spawned.pid,
			lineage: ledgerLineage,
			assignmentScope: assignmentScopeFor(req, ledgerLineage.depth),
			identity,
			host: attempt.host,
			...spawned.extraLedgerFields,
			...runProvenanceFields(req, admission.provenance),
			...(spawned.heartbeatAt ? { heartbeatAt: rt.heartbeat.heartbeatIso(spawned.heartbeatAt) } : {}),
		});
		attempt.envelope = envelope;
		observer?.onAdmitted({
			runId: envelope.id,
			pid: spawned.pid,
			runtimeKind: admission.runtimeKind,
		});
		// One durable write at start so sibling processes (pancode fleet status)
		// can observe the running row; finalization persists the terminal state.
		// Awaited only after `active` holds the run: an fsync wait here kept a
		// spawned retry out of `active`, so snapshot and abort could not see it.
		// A failed write leaves the row dirty for the terminal persist (#428).
		runningRowPersisted = rt.runs.persistLedgerInBackground(runRegistryRef, envelope.id);

		const runId = envelope.id;
		const fleetIdentity = {
			sessionId: req.ownerSessionId ?? null,
			...rootOriginFields(req),
			budget: admission.budgetEnvelope,
			...admission.fleetBoardExtras,
		};
		const startedLineage = attempt.lineage;
		const journalContext = attempt.runJournal?.context ?? rt.route.sinklessRunContext(runId, req.ownerSessionId);
		const publishStarted = (pid: number | null, processCommand?: string): void => {
			context.bus.emit(
				"run.started",
				{
					runId,
					...eventIdentity,
					pid,
					...(processCommand !== undefined ? { processCommand } : {}),
					...fleetIdentity,
					...routeMoveFields(req, admission.connectionId, admission.wireModelId),
					assignmentId: startedLineage.rootRunId,
					assignmentScope: assignmentScopeFor(req, startedLineage.depth),
					attempt: startedLineage.attempt,
					...(req.parentToolCallId !== undefined ? { parentToolCallId: req.parentToolCallId } : {}),
				},
				journalContext,
			);
		};
		// A held follower is admitted with its row, but run.started waits for its child process to be live.
		if (req.lineage !== undefined || spawned.heldFollower) {
			context.bus.emit(
				"run.enqueued",
				{
					runId,
					...eventIdentity,
					...fleetIdentity,
				},
				attempt.runJournal?.context,
			);
		}
		if (spawned.heldFollower) {
			attempt.onFollowerStarted = (started) => {
				try {
					// Replace only this process's own vouch: a row written after the start already names the
					// worker, and one that settled meanwhile keeps what it recorded.
					if (runRegistryRef.get(runId)?.pid === process.pid) {
						// The pid goes with the follower's own heartbeat: `fleet cancel` tells a recycled pid from
						// this worker by a heartbeat later than its start, and no spend write refreshes it (FL-24).
						runRegistryRef.update(runId, { pid: started.pid, heartbeatAt: rt.heartbeat.heartbeatIso(started.heartbeatAt) });
						void rt.runs.persistLedgerInBackground(runRegistryRef, runId);
					}
					attempt.subscribeHeldBoard?.();
					publishStarted(started.pid, started.processCommand);
				} catch (error) {
					// The worker is already live; its run settles through the worker as any other does.
					reportDispatchDiagnostic("record a held follower's start", error);
				}
			};
			if (attempt.followerWorker !== null) attempt.onFollowerStarted(attempt.followerWorker);
		} else publishStarted(spawned.pid, spawned.processCommand);
	} catch (error) {
		// A capture started above would otherwise keep its manifest at "recording".
		if (envelope !== undefined) recordingJournal.terminal(envelope.id, "failed");
		try {
			spawned.killOnSetupFailure();
		} catch (killError) {
			reportDispatchDiagnostic("stop orphaned worker after ledger failure", killError);
		}
		await closeRunJournal();
		launch.fail();
		throw error;
	}

	const startedAt = envelope.startedAt;
	const finalPromise = new Promise<RunResult>((res, rej) => {
		attempt.resolveFinal = res;
		attempt.rejectFinal = rej;
	});

	const activeRun: ActiveRun = {
		runId: envelope.id,
		req,
		ledgerSeat: attempt.ledgerSeat,
		abort: spawned.abort,
		kill: spawned.kill,
		...(steer ? { steer } : {}),
		...(spawned.resolvePermission ? { resolvePermission: spawned.resolvePermission } : {}),
		...(spawned.holdPermission ? { holdPermission: spawned.holdPermission } : {}),
		promise: spawned.done.then(
			() => undefined,
			() => undefined,
		),
		recipe: admission.recipe,
		...(admission.permit ? { permit: admission.permit } : {}),
		...(spawned.detached ? { detached: true } : {}),
		startedAt,
		timing,
		connectionId: admission.connectionId,
		wireModelId: admission.wireModelId,
		runtimeId: admission.runtimeId,
		runtimeKind: admission.runtimeKind,
		...(admission.agentAudience !== undefined ? { agentAudience: admission.agentAudience } : {}),
		requestOrigin: admission.requestOrigin,
		agentId: req.agentId,
		task: req.task,
		budget: admission.budgetEnvelope,
		cwd: admission.cwd,
		host: spawned.activeHost,
		state: WORKING,
		stallTimeoutMs: admission.stallTimeoutMs,
		...(spawned.peerQuestionOpen ? { peerQuestionOpen: spawned.peerQuestionOpen } : {}),
		budgetExempt: admission.budgetExempt,
		lineage: attempt.lineage,
		...(hostRun === undefined ? {} : { hostRun }),
		heartbeatAt: spawned.heartbeatAt,
		heartbeatStatus: "alive",
		...(spawned.isDetached ? { isDetached: spawned.isDetached } : {}),
		...(spawned.shellConfined ? { shellConfined: true as const } : {}),
		meter: tokenMeter,
		finalPromise,
	};

	const envelopeSeat = attempt.ledgerSeat;
	const collectiveView = envelopeSeat === null ? undefined : envelopeSeat.ledger.collective(envelopeSeat.ref.collective);
	// Equal fixed share per collective member at admission, carrying prior retry spend forward.
	const tokenBudget =
		envelopeSeat === null ? null : collectiveMemberTokenBudget(rt, collectiveView, envelopeSeat.member, envelope.id);
	let envelopeTokenStopped = false;
	const enforceEnvelopeTokenShare = (): void => {
		if (envelopeTokenStopped || tokenBudget === null || envelopeSeat === null) return;
		if (!activeRunStoppable(activeRun.state)) return;
		const usage = tokenMeter.usage?.sums.usage;
		if (usage === undefined) return;
		const spent = tokenBudget.priorSpent + factKnownValue(usage.input) + factKnownValue(usage.output);
		if (spent < tokenBudget.tokenShare) return;
		// Wait until activateRun registers this run; startAttemptSettlement re-checks right after activation.
		if (rt.control.currentAssignmentRun(envelope.id) === null) return;
		envelopeTokenStopped = true;
		const reason = `collective envelope token share exceeded (${spent}/${tokenBudget.tokenShare} tokens; collective limit ${tokenBudget.tokenLimit})`;
		recordEnvelopeStop(envelopeSeat, "tokens", reason);
		rt.contract.contract.abort(envelope.id, { cause: "budget", detail: reason });
	};

	// Domain-owned ingestion starts here, whether or not any external consumer ever iterates the returned stream.
	const eventPump = startDispatchEventPump(
		stream.events,
		(raw) => {
			foldEvent(raw);
			enforceEnvelopeTokenShare();
		},
		{
			...(stream.prelude && stream.prelude.length > 0 ? { prelude: stream.prelude } : {}),
			onEvent: (rawEvent) => {
				const event = stream.progress ? stream.progress(rawEvent) : rawEvent;
				if (event === null) return;
				context.bus.emit("run.progressed", { runId: envelope.id, ...eventIdentity, event });
			},
			onError: (error) => {
				attempt.toolTelemetryIngestionErrors += 1;
				reportDispatchDiagnostic(`ingest events for run ${envelope.id}`, error);
			},
		},
	);

	// The worker or peer is live and its ledger row exists, so from here it can write and the batch barrier
	// has to wait for it. Registered after the try/catch above, so a failed setup never marks the barrier live.
	settlement?.live(envelope.id);
	attempt.envelope = envelope;
	attempt.runningRowPersisted = runningRowPersisted;
	attempt.identity = identity;
	return {
		eventPump,
		startedAt,
		finalPromise,
		activeRun,
		enforceEnvelopeTokenShare,
	};
}
