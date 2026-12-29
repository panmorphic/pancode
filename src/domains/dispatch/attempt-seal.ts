// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { relative, resolve as resolvePath } from "node:path";
import {
	type AcceptedWorkerSlates,
	recordAcceptedWorkerSlates,
	recordHostVerificationClaims,
	snapshotAcceptedWorkerSlates,
} from "../claims/index.js";
import { mergeFlowRestrictions } from "../safety/information-flow.js";
import { endAttemptSeat } from "./attempt-ledger.js";
import { buildBaseReceiptDraft } from "./attempt-receipt.js";
import type {
	DriverExited,
	DriverRunningAttempt,
	DriverSettlement,
	FinalizingAttempt,
	LandedSettlement,
} from "./attempt-state.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import { runSettlementReceiptFields, sealRouteResolution } from "./bundle-support.js";
import { changedCheckoutPaths, scopeCheckoutChangedPaths } from "./checkout-changes.js";
import { readHomeDeliveryRecord, updateHomeDeliveryRecord } from "./delivery-state.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import { classifyFailure, hostComponentRemedy, isContextOverflowFailure } from "./failure-classification.js";
import {
	cleanupFleetChangeReturn,
	pristineTaskWorktreeRemote,
	releaseRemoteTaskWorktree,
} from "./fleet-change-return.js";
import { resolveRunTerminalReason, runStatusForOutcome } from "./outcome.js";
import { flushRunFeed } from "./run-feed.js";
import { verificationWithHostVerdict } from "./run-findings.js";
import {
	emitTerminalDispatchEvent,
	type FinalizingRun,
	sealTaskWorktreeReceipt,
	settleUnappliedTaskWorktree,
} from "./run-finish.js";
import { idleBuilderOutcome } from "./run-outcome-detail.js";
import { receiptAssurance, settleRunResult } from "./run-settlement.js";
import type { RunEnvelope, RunResultDraft } from "./types.js";
import { cloneValidationGrounding } from "./validation-grounding.js";
import { discardIdleTaskWorktree, recordTaskWorktreeRemote } from "./worktree/task-worktree.js";
import { LEFT_UNCOMMITTED_LIST_LIMIT } from "./worktree/worktree-commit.js";
import type { WriteBoundaryAttributionDowngrade } from "./write-boundary.js";
import { recordedLimitationsFromEntries } from "./write-root-requests.js";

/** Build the DriverSettlement for a native worker attempt after grade, verify, and land. */
export function prepareNativeSettlement(
	rt: DispatchRuntime,
	attempt: FinalizingAttempt,
	settling: LandedSettlement,
): DriverSettlement {
	const { context } = rt;
	const sshDelivery = attempt.worker.delivery;
	const verifiedDelivery = sshDelivery?.getVerifiedMeta() ?? null;
	let worktreeReceipt = settling.worktreeReceipt;
	const { checkoutBaseline, envelope, lifecycle, placed, remoteReturn, req } = attempt;
	const { claimReleased, evidence, hostVerification, observedRunEffects, result } = settling;

	if (settling.graded.qualityGateFailure) evidence.qualityGateFailure = true;
	if (settling.graded.retryObligation !== null) evidence.obligationUnmet = settling.graded.retryObligation;
	const recordedLimitationCalls = recordedLimitationsFromEntries(attempt.finishContractEntries, settling.hostRemovals);
	const checkoutChanges: RunResultDraft["checkoutChanges"] =
		checkoutBaseline !== null && settling.checkoutAfter !== null && settling.checkoutAfter.root === checkoutBaseline.root
			? {
					cwd: checkoutBaseline.root,
					changedPaths: scopeCheckoutChangedPaths({
						root: checkoutBaseline.root,
						changedPaths: changedCheckoutPaths(checkoutBaseline, settling.checkoutAfter),
						cwd: lifecycle.cwd,
						runtimeKind: lifecycle.runtimeKind,
						writeRecordComplete: observedRunEffects.writeRecordComplete,
						mutatedPaths: observedRunEffects.mutatedPaths,
						...(req.intent?.writeRoots !== undefined ? { writeRoots: req.intent.writeRoots } : {}),
					}),
					attribution: "observed-delta",
				}
			: undefined;
	if (remoteReturn && worktreeReceipt) {
		// The remote commit's byproducts stay on the host, so the local commit never saw them.
		const remoteLeft = attempt.remoteImport?.leftUncommitted;
		const localLeft = worktreeReceipt.leftUncommitted;
		worktreeReceipt = {
			...worktreeReceipt,
			...(remoteLeft !== undefined
				? {
						leftUncommitted: {
							count: remoteLeft.count + (localLeft?.count ?? 0),
							paths: [...remoteLeft.paths, ...(localLeft?.paths ?? [])].slice(0, LEFT_UNCOMMITTED_LIST_LIMIT),
						},
					}
				: {}),
			detail: [
				worktreeReceipt.detail,
				`SSH return from ${placed.id}: branch ${remoteReturn.worktree.branch}, path ${remoteReturn.worktree.path}, commit ${attempt.remoteImport?.commit ?? "not imported"}; remote work preserved unless the guarded local application succeeds`,
			]
				.filter(Boolean)
				.join("; "),
		};
	}
	// The harness read its own files unreconciled; the operator owns them and hears once per process.
	const peerStale = lifecycle.peerStale;
	if (
		peerStale !== undefined &&
		lifecycle.projectContext.peerInstructions?.delivery === "coexist" &&
		rt.core.firstNotice(`peer-stale\0${peerStale.message}`)
	) {
		context.bus.emit("run.scope_notice_raised", {
			code: "peer_instructions_stale",
			level: "warning",
			agentId: req.agentId,
			runId: envelope.id,
			files: peerStale.files,
			stale: peerStale.stale,
			message: peerStale.message,
		});
	}
	let acceptedSlates: AcceptedWorkerSlates = [];
	const acceptedPaths =
		settling.finalOutcome !== "succeeded"
			? []
			: req.taskWorktree !== undefined
				? worktreeReceipt?.applied === true
					? (worktreeReceipt.changedPaths ?? []).map((path) => resolvePath(req.taskWorktree?.root ?? lifecycle.cwd, path))
					: []
				: checkoutChanges !== undefined && settling.checkoutBefore !== null
					? checkoutChanges.changedPaths.map((path) => resolvePath(checkoutChanges.cwd, path))
					: [...observedRunEffects.mutatedPaths];
	if (acceptedPaths.some((path) => path.endsWith(".json"))) {
		try {
			acceptedSlates = snapshotAcceptedWorkerSlates({
				projectCwd: req.taskWorktree?.root ?? lifecycle.cwd,
				paths: acceptedPaths,
			});
		} catch (error) {
			reportDispatchDiagnostic(`read hypothesis slates for ${envelope.id}`, error);
		}
	}

	return {
		evidence,
		classifiedResult: result,
		finalOutcome: settling.finalOutcome,
		finalDetail: settling.finalDetail,
		obligation: settling.gradeContract.obligation,
		gradedRules: settling.graded.rules,
		assurance: settling.assurance,
		worktreeReceipt,
		accounted: settling.accounted,
		claimReleased,
		discardIdleWorktree:
			idleBuilderOutcome(attempt.outcomeCode) &&
			evidence.obligationUnmet === undefined &&
			!rt.retry.writeRootPark.isStaged(envelope.id),
		receipt: (failureClass) => {
			let receiptResult = result;
			if (failureClass === "deterministic-task" && placed.kind !== "local") {
				if (attempt.failureMessage !== undefined)
					attempt.failureMessage = hostComponentRemedy(attempt.failureMessage, placed.id);
				if (settling.finalDetail !== null) settling.finalDetail = hostComponentRemedy(settling.finalDetail, placed.id);
				if (typeof receiptResult.stderrTail === "string")
					receiptResult = { ...receiptResult, stderrTail: hostComponentRemedy(receiptResult.stderrTail, placed.id) };
			}
			const payload = attempt.buildReceiptPayload(
				receiptResult,
				settling.finalOutcome,
				settling.finalDetail,
				settling.capturedOutput,
				settling.sealedResultContractFact,
				settling.validationGrounding === null ? null : cloneValidationGrounding(settling.validationGrounding),
				observedRunEffects,
			);
			return {
				...payload,
				...(hostVerification !== undefined
					? { verification: verificationWithHostVerdict(payload.verification, hostVerification) }
					: {}),
				extras: {
					...payload.extras,
					...(recordedLimitationCalls.length > 0 ? { recordedLimitations: recordedLimitationCalls } : {}),
					...(checkoutChanges !== undefined ? { checkoutChanges } : {}),
					...(hostVerification !== undefined ? { hostVerification } : {}),
					...(settling.refusedPackageChecks.length > 0 ? { refusedPackageChecks: settling.refusedPackageChecks } : {}),
				},
			};
		},
		journalMeta: (terminal) => ({
			terminal,
			processExitCode: result.exitCode,
			frameType: result.channelFailure ?? null,
			usage: settling.finalCallUsage?.facts,
			...(attempt.reportedRepairRounds !== undefined ? { repairRounds: attempt.reportedRepairRounds } : {}),
			...(settling.doubtReview !== undefined ? { review: settling.doubtReview } : {}),
			...(verifiedDelivery !== null
				? { delivery: { deliveryId: verifiedDelivery.meta.deliveryId, rootDigest: verifiedDelivery.rootDigest } }
				: {}),
		}),
		seatTainted: (receipt) =>
			(mergeFlowRestrictions(attempt.spec.flowRestrictions, receipt.safety?.flowRestrictions)?.restrictions.length ?? 0) >
			0,
		afterSeal: async (receipt, sealedWorktree) => {
			if (receipt.hostVerification !== undefined && receipt.hostVerification.checks.length > 0) {
				try {
					await recordHostVerificationClaims({
						runId: receipt.runId,
						receiptDigest: receipt.digest,
						checks: receipt.hostVerification.checks,
						projectCwd: req.taskWorktree?.root ?? lifecycle.cwd,
						...(settling.hypothesisBindings !== undefined ? { hypotheses: settling.hypothesisBindings } : {}),
					});
				} catch (error) {
					reportDispatchDiagnostic(`record claims for ${envelope.id}`, error);
				}
			}
			if (acceptedSlates.length > 0) {
				try {
					const ingested = await recordAcceptedWorkerSlates({
						runId: receipt.runId,
						receiptDigest: receipt.digest,
						projectCwd: req.taskWorktree?.root ?? lifecycle.cwd,
						slates: acceptedSlates,
					});
					if (ingested.drifted.length > 0)
						reportDispatchDiagnostic(
							`record hypotheses for ${envelope.id}`,
							new Error(
								`not recorded, changed after the host accepted the run: ${ingested.drifted.map((path) => relative(lifecycle.cwd, path) || path).join(", ")}`,
							),
						);
				} catch (error) {
					reportDispatchDiagnostic(`record hypotheses for ${envelope.id}`, error);
				}
			}
			const toolTelemetryComplete = receipt.safety?.toolTelemetry?.coverage === "complete";
			const downgrades: WriteBoundaryAttributionDowngrade[] = observedRunEffects.writeRecordDowngrades.map((entry) => ({
				reason: entry.reason,
				tool: entry.tool,
				toolCallId: entry.toolCallId,
				runId: envelope.id,
				stepId: null,
			}));
			if (!toolTelemetryComplete) {
				downgrades.push({
					reason: "incomplete_tool_telemetry",
					tool: null,
					toolCallId: null,
					runId: envelope.id,
					stepId: null,
				});
			}
			rt.runs.recordRunWriteAttribution(envelope.id, {
				recorded: [...observedRunEffects.mutatedPaths],
				complete: toolTelemetryComplete && observedRunEffects.writeRecordComplete,
				downgrades,
			});
			if (settling.finalOutcome === "succeeded" && !rt.retry.writeRootPark.isStaged(envelope.id))
				rt.runs.releaseMemberCapacityDurably(rt.control.controlRootOf(envelope.id));
			if (sealedWorktree?.applied === true && req.taskWorktree !== undefined) {
				try {
					if (remoteReturn && attempt.remoteImport && sshDelivery === undefined) {
						await cleanupFleetChangeReturn(remoteReturn, attempt.remoteImport);
					}
				} catch (cleanupError) {
					reportDispatchDiagnostic(`clean applied task worktree ${req.taskWorktree.runId}`, cleanupError);
				}
			}
			if (
				remoteReturn &&
				req.taskWorktree !== undefined &&
				sealedWorktree?.applied !== true &&
				sshDelivery === undefined
			) {
				const imported = attempt.remoteImport;
				const hostId = remoteReturn.host.id;
				const stamp =
					imported !== undefined
						? { hostId, commit: imported.commit, untracked: imported.untracked }
						: pristineTaskWorktreeRemote(hostId, req.taskWorktree.base);
				let recorded = false;
				if (imported !== undefined) {
					try {
						recordTaskWorktreeRemote(req.taskWorktree, stamp);
						recorded = true;
					} catch {
						// The local claim is gone (discarded here), so nothing waits on the host side.
					}
				}
				if (!recorded) {
					const note = await releaseRemoteTaskWorktree(req.taskWorktree, stamp, [remoteReturn.host]);
					if (note !== null) reportDispatchDiagnostic(`release task worktree ${req.taskWorktree.runId}`, new Error(note));
				}
			}
		},
		afterConnectionOutcome: (_receipt, failureClass) => {
			rt.heartbeat.recordHostChannelOutcome(attempt.activeRun, settling.finalOutcome, failureClass, settling.finalDetail);
			if (result.remoteCleanupIncomplete === true) attempt.activeRun.remoteCleanupIncomplete = true;
		},
		afterJournalClosed: async () => {
			if (sshDelivery === undefined || verifiedDelivery === null) return;
			try {
				if (readHomeDeliveryRecord(sshDelivery.stateDir, envelope.id) !== null) {
					updateHomeDeliveryRecord(sshDelivery.stateDir, envelope.id, (current) => ({ ...current, phase: "sealed" }));
				}
			} catch (deliveryErr) {
				reportDispatchDiagnostic(`update SSH delivery sealed status for ${envelope.id}`, deliveryErr);
			}
			try {
				const receiptOutcome = await sshDelivery.sendSignedReceipt();
				if (!receiptOutcome.ok) {
					reportDispatchDiagnostic(`deliver signed SSH receipt for ${envelope.id}`, new Error(receiptOutcome.reason));
				}
			} catch (receiptError) {
				reportDispatchDiagnostic(`deliver signed SSH receipt for ${envelope.id}`, receiptError);
			}
		},
		afterAssignmentCompleted: (continues, sealedWorktree) => {
			// The idle tree kept above goes once no retry will run in it.
			if (
				!continues &&
				idleBuilderOutcome(attempt.outcomeCode) &&
				evidence.obligationUnmet !== undefined &&
				req.taskWorktree !== undefined &&
				sealedWorktree?.applied !== true &&
				!claimReleased
			) {
				try {
					discardIdleTaskWorktree(req.taskWorktree);
				} catch (discardError) {
					reportDispatchDiagnostic(`discard idle task worktree ${req.taskWorktree.runId}`, discardError);
				}
			}
		},
		cleanup: () => sshDelivery?.releaseClaim(),
	};
}

/** Shared terminal seal for every attempt driver: classify, build receipt, seal, persist, emit terminal event, complete assignment. */
export async function sealAttemptReceipt(
	rt: DispatchRuntime,
	attempt: DriverRunningAttempt,
	finalizing: FinalizingRun,
	exited: DriverExited,
	settlement: DriverSettlement,
) {
	try {
		const { context } = rt;
		const { recordConnectionOutcome } = rt.core;
		const { activeRun, admission, callUsage, closeRunJournal, envelope, req, runRegistryRef } = attempt;
		const status = runStatusForOutcome(settlement.finalOutcome);
		const failureClass = classifyFailure(
			settlement.evidence,
			settlement.classifiedResult,
			settlement.finalOutcome,
			attempt.outcomeCode,
			attempt.providerErrorMessage,
		);
		const contextOverflow = isContextOverflowFailure(
			failureClass,
			settlement.classifiedResult,
			attempt.outcomeCode,
			attempt.providerErrorMessage,
		);
		const receiptDraft = buildBaseReceiptDraft(
			rt,
			attempt,
			exited,
			status,
			settlement.finalOutcome,
			settlement.receipt(failureClass),
		);
		receiptDraft.verdict = {
			version: 1,
			obligation: settlement.obligation,
			rules: settlement.gradedRules,
			assurance: settlement.assurance ?? receiptAssurance(receiptDraft),
		};
		const terminal = resolveRunTerminalReason(settlement.evidence, attempt.outcomeCode);
		attempt.resolvedTerminal = terminal;
		Object.assign(receiptDraft, runSettlementReceiptFields(terminal, callUsage?.snapshot()));
		const worktreeReceipt = sealTaskWorktreeReceipt(
			{ context },
			req,
			envelope.id,
			settlement.worktreeReceipt,
			settlement.accounted,
			receiptDraft,
		);
		const ledgerPatch: Partial<RunEnvelope> = {
			status,
			outcome: settlement.finalOutcome,
			outcomeCode: attempt.outcomeCode,
			outcomeDetail: receiptDraft.outcomeDetail ?? settlement.finalDetail,
			...(exited.steering.length > 0 ? { steering: exited.steering.map((entry) => ({ ...entry })) } : {}),
			endedAt: exited.endedAt,
			exitCode: receiptDraft.exitCode,
			sessionId: receiptDraft.sessionId,
			spend: receiptDraft.spend,
			spendSums: receiptDraft.spendSums,
			sessionShellHash: receiptDraft.sessionShellHash ?? null,
			dynamicHash: receiptDraft.dynamicHash ?? null,
			...(activeRun.heartbeatAt ? { heartbeatAt: rt.heartbeat.heartbeatIso(activeRun.heartbeatAt) } : {}),
		};
		if (attempt.runJournal === undefined) throw new Error(`run ${envelope.id} has no run journal to settle in`);
		const receipt = await settleRunResult(
			runRegistryRef,
			envelope.id,
			sealRouteResolution(receiptDraft, attempt.routeResolution),
			ledgerPatch,
			attempt.runJournal,
			settlement.journalMeta(terminal),
		);
		if (attempt.ledgerSeat !== null) endAttemptSeat(attempt.ledgerSeat, receipt, settlement.seatTainted(receipt));
		if (settlement.persistLedgerSync) await runRegistryRef.persist();
		else void rt.runs.persistLedgerInBackground(runRegistryRef, envelope.id);
		if (worktreeReceipt?.applied !== true && req.taskWorktree !== undefined && !settlement.claimReleased) {
			settleUnappliedTaskWorktree(
				{ context },
				req,
				settlement.finalOutcome,
				settlement.accounted,
				settlement.discardIdleWorktree,
			);
		}
		// Record a remote checkout only if the local worktree claim survived settlement.
		await settlement.afterSeal?.(receipt, worktreeReceipt);
		recordConnectionOutcome(
			envelope.id,
			admission.connectionId,
			admission.runtimeId,
			admission.wireModelId,
			status,
			receipt.exitCode,
			failureClass,
		);
		attempt.connectionOutcomeRecorded = true;
		settlement.afterConnectionOutcome?.(receipt, failureClass);
		// A terminal event's readers show the sealed record, so the seal lands first with the feed's last rows in it.
		rt.runs.journalBridge?.closeFeed(settlement.finalOutcome, receipt.outcomeDetail, {
			runId: envelope.id,
			agentId: req.agentId,
			exitCode: receipt.exitCode,
		});
		await Promise.all([closeRunJournal(), flushRunFeed(envelope.id)]);
		await settlement.afterJournalClosed?.(receipt);
		rt.runs.active.delete(envelope.id);
		rt.runs.accumulateFinalizedTotals(receipt);
		attempt.terminalEventEmitted = true;
		emitTerminalDispatchEvent({ context }, finalizing, receipt, settlement.finalOutcome);
		const continues = rt.retry.completeAssignmentAttempt(
			activeRun,
			receipt,
			settlement.finalOutcome,
			receipt.outcomeDetail ?? settlement.finalDetail,
			failureClass,
			contextOverflow,
			settlement.evidence.obligationUnmet,
			attempt.providerWait,
			attempt.reportedRepairRounds,
		);
		attempt.assignmentCompleted = true;
		settlement.afterAssignmentCompleted?.(continues, worktreeReceipt);
		return receipt;
	} finally {
		settlement.cleanup?.();
	}
}
