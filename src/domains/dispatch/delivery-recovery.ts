// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Startup crash/restart recovery engine for Single-Host SSH Recovery v1 (#41).
 *
 * Walks `<stateDir>/runs/*` for durable `delivery.json` records BEFORE legacy
 * orphan cleanup so recoverable SSH deliveries are reserved and never closed
 * as stalled or handed to `reapRemoteOrphan`.
 *
 * Resumes each delivery strictly from its strongest verified durable evidence:
 *   1. Confirmed receipt on disk -> verify ledger sync, release claim.
 *   2. Locally verified seal on disk -> reissue/send signed Ed25519 receipt.
 *   3. `run.settled` in journal without complete seal -> verify binding, repair
 *      seal (`repairRunJournalSeal`), verify from disk, sync ledger, send receipt.
 *   4. Verified final metadata staged (`stage/meta.json` or freshly collected) ->
 *      reconstruct stage, idempotently replay unjournaled telemetry, import/reconcile
 *      work, settle ONCE binding `deliveryId` + `rootDigest`, seal, verify, send receipt.
 *   5. Live / admitting / reconnecting / unfinished -> honor cancel & deadline, dial
 *      pinned `--attach` with exponential backoff, stage records, rehydrate pending
 *      controls, handle exit 78 (`expired`) / conflict / unavailable honestly, and
 *      proceed into Tier 4 once `@pancode-detach-exited/3` verifies.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { setImmediate, setTimeout as sleep } from "node:timers/promises";
import { readPancodeVersion } from "../../core/package-root.js";
import { type RunOwnerTelemetryContext, workerAgent } from "../../core/telemetry/context.js";
import { readWorkerTelemetryRecord } from "../../core/telemetry/forwarder.js";
import { spendSumsOf, unobservedRunUsageFacts } from "../../core/telemetry/pricing.js";
import { isRecord } from "../../core/type-guards.js";
import { pancodeStateDir } from "../../core/xdg.js";
import {
	type AttachHandshakeRequest,
	canonicalDeliveryJson,
	type DeliveryKeys,
	type DeliveryRecordWireFrame,
	type DeliveryStatusResponse,
	deriveDeliveryKeys,
	type FinalSpoolMeta,
	maskDeliveryDiagnostics,
	parseDeliveryRecordWireFrame,
	parseFinalSpoolMeta,
	parseStrictJsonObject,
	type ReceiptConfirmedResponse,
} from "../../lib/worker-wire/delivery-codec.js";
import type { WorkManifest } from "../../lib/worker-wire/delivery-work.js";
import {
	parseBulkFrame,
	WORKER_CONTROL_WIRE_FRAME_MAX_BYTES,
	WORKER_DELIVERY_WIRE_FRAME_MAX_BYTES,
	WORKER_DETACH_EXITED_MARKER,
	WORKER_DETACH_RECORD_MARKER,
	withinFrameBudget,
} from "../../lib/worker-wire/protocol.js";
import { readRunJournalRecords, readSettledRun, telemetryRunDirectory } from "../telemetry/index.js";
import { readDeliveryControlAnswers } from "./delivery-controls.js";
import { deliverSignedHomeReceipt, verifyLocalSealedDelivery } from "./delivery-receipt.js";
import { type DeliveryGitRunner, returnStagedWork } from "./delivery-return.js";
import {
	createDeliveryStager,
	isStageIoFailure,
	type ReconstructedStage,
	reconstructContiguousCursors,
	recoverStageLog,
	stageAndVerifyFinalMeta,
} from "./delivery-stage.js";
import {
	acquireDeliveryClaim,
	type DeliveryClaimHandle,
	type DeliveryFaultHook,
	type HomeDeliveryClock,
	type HomeDeliveryHostSnapshot,
	type HomeDeliveryIo,
	type HomeDeliveryOptions,
	type HomeDeliveryRecord,
	type HomeRecoverySeed,
	type HomeWorkReturnSidecar,
	homeDeliveryPaths,
	listHomeDeliveries,
	readHomeDeliveryRecord,
	readHomeReceiptPrivateKeyPem,
	readHomeRecoverySeed,
	readHomeWorkReturnSidecar,
	readOwnedRegularFileSync,
	releaseDeliveryClaim,
	resolveHomeDeliveryIo,
	unwrapHomeToken,
	updateHomeDeliveryRecord,
	verifyDeliveryClaim,
} from "./delivery-state.js";
import { createWorkerOutputCapture } from "./event-pump.js";
import { type ExecutionRole, isExecutionRole } from "./execution-role.js";
import { sealRowFromSettledRun } from "./orphan-recovery.js";
import type { ResolvedTerminalReason } from "./outcome.js";
import { defaultRoutingIntent } from "./routing-intent.js";
import { runUsageFromJournal } from "./run-call-usage.js";
import { type RunSettlement, settleFinishedRun } from "./run-settlement.js";
import { openRunTelemetry, repairRunJournalSeal } from "./run-telemetry.js";
import type { RunRegistry } from "./state.js";
import {
	buildOwnSshArgs,
	querySshDeliveryStatus,
	type SshHostEndpoint,
	sendSshDeliveryReceipt,
	withSharedLogin,
} from "./transport.js";
import type { RunOutcome, RunResultDraft } from "./types.js";
import { createDeliveryDrain } from "./worker-channel/delivery-drain.js";
import { replayHelperEffects } from "./worker-event-fold.js";
import { helperCaptureOptions } from "./worker-helper-result.js";

const ATTACH_EXIT_REFUSED = 2;
const ATTACH_EXIT_CONFLICT = 3;
const ATTACH_EXIT_SPOOL_GONE = 76;
const ATTACH_EXIT_EXPIRED = 78;

const MAX_ATTACH_ATTEMPTS = 4;
const RETRY_INITIAL_DELAY_MS = 1_000;
const RETRY_MAX_DELAY_MS = 30_000;
const STARTUP_GRACE_ATTEMPTS = 2;
const DEFAULT_ATTACH_STALL_TIMEOUT_MS = 20_000;
const STDERR_TAIL_MAX_CHARS = 4_096;

export interface DialAttachSessionInput {
	host: SshHostEndpoint;
	sshBinary: string;
	runId: string;
	deliveryId: string;
	token: string;
	fromSeq: number;
	fromControlSeq: number;
	pendingControlAnswers: ReadonlyArray<Record<string, unknown>>;
	cancelRequested: boolean;
	onDeliveryRecord: (frame: DeliveryRecordWireFrame) => Promise<void>;
	onDetachFinalMeta: (meta: FinalSpoolMeta) => void;
}

export interface DialAttachSessionResult {
	exitCode: number | null;
	finalMeta: FinalSpoolMeta | null;
	stderrTail?: string;
}

export interface DeliveryRecoveryDeps {
	stateDir?: string;
	hosts?: ReadonlyArray<SshHostEndpoint>;
	sshBinary?: string;
	clock?: HomeDeliveryClock;
	io?: Partial<HomeDeliveryIo>;
	fault?: DeliveryFaultHook;
	runGit?: DeliveryGitRunner;
	sendReceipt?: (
		host: SshHostEndpoint,
		frame: Extract<AttachHandshakeRequest, { type: "receipt" }>,
	) => Promise<ReceiptConfirmedResponse | unknown>;
}

export type RecoverOneDeliveryStatus =
	| "confirmed"
	| "receipt-pending"
	| "busy"
	| "reconnecting"
	| "expired"
	| "incomplete"
	| "conflict"
	| "missing";

export interface RecoverOneDeliveryResult {
	runId: string;
	deliveryId: string | null;
	status: RecoverOneDeliveryStatus;
	reason?: string;
}

export interface RecoverPendingDeliveriesSummary {
	total: number;
	confirmed: number;
	receiptPending: number;
	busy: number;
	reconnecting: number;
	expired: number;
	incomplete: number;
	conflict: number;
	results: RecoverOneDeliveryResult[];
}

interface RecoveryRuntime {
	readonly stateDir: string;
	readonly runId: string;
	readonly sshBinary: string;
	readonly deps: DeliveryRecoveryDeps;
	readonly deliveryOpts: HomeDeliveryOptions;
	readonly ledger: RunRegistry;
	readonly claim: DeliveryClaimHandle;
	readonly privateKeyPem: string;
	readonly token: string;
	readonly keys: DeliveryKeys;
	readonly seed: HomeRecoverySeed;
	readonly pinnedHost: SshHostEndpoint;
	readonly secretsToMask: ReadonlyArray<string>;
}

/**
 * Enumerate EVERY run ID under `<stateDir>/runs/*` that carries durable home
 * delivery markers (`delivery.json`, valid or corrupt/busy) so legacy
 * `recoverAbandonedRuns` reserves them and never closes or reaps them.
 */
export async function discoverRecoverableDeliveryRunIds(stateDir: string = pancodeStateDir()): Promise<Set<string>> {
	return new Set((await listHomeDeliveries(stateDir)).map(({ runId }) => runId));
}

function resolvePinnedSshEndpoint(
	snapshot: HomeDeliveryHostSnapshot,
	configuredHosts: ReadonlyArray<SshHostEndpoint> | undefined,
): SshHostEndpoint {
	const matched = configuredHosts?.find(
		(candidate) =>
			candidate.id === snapshot.id &&
			candidate.host === snapshot.address &&
			(snapshot.port === null || (candidate.port ?? null) === snapshot.port),
	);
	if (matched !== undefined) {
		return {
			...matched,
			pancodeEntry: snapshot.pancodeEntry,
		};
	}
	return {
		id: snapshot.id,
		host: snapshot.address,
		...(snapshot.port !== null ? { port: snapshot.port } : {}),
		...(snapshot.user !== null ? { user: snapshot.user } : {}),
		...(snapshot.identityFile !== null ? { identityFile: snapshot.identityFile } : {}),
		pancodeEntry: snapshot.pancodeEntry,
	};
}

function safeUpdateDelivery(
	rt: RecoveryRuntime,
	updater: (current: HomeDeliveryRecord) => HomeDeliveryRecord,
	faultPrefix = "delivery.sync",
): HomeDeliveryRecord | null {
	if (!verifyDeliveryClaim(rt.claim)) return null;
	try {
		return updateHomeDeliveryRecord(rt.stateDir, rt.runId, updater, rt.deliveryOpts, faultPrefix);
	} catch {
		return null;
	}
}

async function syncLedgerBestEffort(ledger: RunRegistry, runId: string, stateDir: string): Promise<void> {
	try {
		if (sealRowFromSettledRun(ledger, runId, stateDir)) {
			await ledger.persist();
		}
	} catch {
		// Ledger sync failure does not invalidate a verified sealed telemetry run.
	}
}

function inferExecutionRole(seedRole: string | null): ExecutionRole {
	if (isExecutionRole(seedRole)) return seedRole;
	if (seedRole === "verifier") return "checker";
	return "builder";
}

/**
 * Pure observation replay of unjournaled worker telemetry frames from verified
 * staged bulk records into the run journal, deduplicating strictly against
 * records already present on disk (0 duplicate calls, 0 duplicate usage, never
 * re-executing tools, commands, hooks, or grants).
 */
async function replayUnjournaledTelemetry(
	rt: RecoveryRuntime,
	reconstructed: ReconstructedStage,
): Promise<{
	runContext: RunOwnerTelemetryContext;
	runJournal: Awaited<ReturnType<typeof openRunTelemetry>>;
	output: RunResultDraft["output"];
	helperSubmitted: boolean;
}> {
	const telemetryDir = telemetryRunDirectory(rt.stateDir, rt.runId);
	const existingRecords = readRunJournalRecords(rt.stateDir, rt.runId);
	const seenRecordIds = new Set<string>();
	const seenCallStarted = new Set<string>();
	const seenCallSettled = new Set<string>();

	for (const rec of existingRecords) {
		seenRecordIds.add(rec.id);
		if (rec.k === "call.started") seenCallStarted.add(rec.data.callId);
		else if (rec.k === "call.settled") seenCallSettled.add(rec.data.callId);
	}

	const runContext: RunOwnerTelemetryContext =
		rt.seed.sessionId === null
			? {
					sessionId: null,
					runId: rt.runId,
					agent: workerAgent(rt.runId),
					...(rt.seed.parentRunId !== null ? { parentRunId: rt.seed.parentRunId } : {}),
				}
			: {
					sessionId: rt.seed.sessionId,
					runId: rt.runId,
					agent: workerAgent(rt.runId),
					...(rt.seed.parentRunId !== null ? { parentRunId: rt.seed.parentRunId } : {}),
				};

	const { cwd, helper } = rt.seed;
	const effects = helper && replayHelperEffects(cwd, helper);
	const output = createWorkerOutputCapture(helper && effects ? helperCaptureOptions(cwd, helper, effects.snapshot) : {});
	let helperSubmitted = false;
	const runJournal = await openRunTelemetry(runContext, telemetryDir);
	try {
		let yieldAt = performance.now() + 50;
		for (const rec of reconstructed.bulkRecords) {
			if (performance.now() >= yieldAt) {
				await setImmediate();
				yieldAt = performance.now() + 50;
			}
			const trimmed = rec.plaintext.toString("utf8").trim();
			if (trimmed.length === 0) continue;
			const parsed = parseBulkFrame(trimmed);
			if (!parsed.ok) continue;
			// Use the live worker's bounded answer fold. Tool-use preambles are not council answers.
			const frame = parsed.value;
			if (isRecord(frame)) {
				if (frame.type === "pancode_helper_result") helperSubmitted = true;
				effects?.observe(frame);
			}
			if (isRecord(frame) && (frame.type === "result" || frame.type === "text") && typeof frame.text === "string")
				output.observe({ type: "message_end", message: { role: "assistant", content: frame.text } });
			else if (isRecord(frame) && frame.type === "text_delta")
				output.observe({ type: "message_update", assistantMessageEvent: frame });
			else output.observe(frame);
			const telemetryRec = readWorkerTelemetryRecord(parsed.value, runContext);
			if (telemetryRec === null) continue;
			if (seenRecordIds.has(telemetryRec.id)) continue;
			if (telemetryRec.k === "call.started" && seenCallStarted.has(telemetryRec.data.callId)) continue;
			if (telemetryRec.k === "call.settled" && seenCallSettled.has(telemetryRec.data.callId)) continue;
			rt.deps.fault?.("journal.append", { runId: rt.runId, recordId: telemetryRec.id, kind: telemetryRec.k });
			if (runJournal.worker(parsed.value)) {
				seenRecordIds.add(telemetryRec.id);
				if (telemetryRec.k === "call.started") seenCallStarted.add(telemetryRec.data.callId);
				else if (telemetryRec.k === "call.settled") seenCallSettled.add(telemetryRec.data.callId);
			}
		}
		await runJournal.flush();
		rt.deps.fault?.("journal.checkpoint", { runId: rt.runId });
		return { runContext, runJournal, output: output.snapshot(), helperSubmitted };
	} catch (error) {
		await runJournal.close().catch(() => undefined);
		throw error;
	}
}

function buildRecoveredSettlement(input: {
	rt: RecoveryRuntime;
	delivery: HomeDeliveryRecord;
	meta: FinalSpoolMeta;
	rootDigest: string;
	workManifest: WorkManifest | null;
	workSidecar: HomeWorkReturnSidecar | null;
	output: RunResultDraft["output"];
	workApplyPhase: "none" | "applied" | "held";
	workApplyReason?: string;
}): RunSettlement {
	const { rt, delivery, meta, rootDigest, workManifest, workSidecar, output, workApplyPhase, workApplyReason } = input;
	const existingRow = rt.ledger.get(rt.runId);
	const nowMs = Math.max(0, Math.floor(rt.deps.clock?.wallNowMs() ?? Date.now()));
	const endedAt = new Date(nowMs).toISOString();

	const journalRecords = readRunJournalRecords(rt.stateDir, rt.runId);
	const usage = runUsageFromJournal(journalRecords);
	const spend = usage?.facts ?? unobservedRunUsageFacts();
	const spendSums = usage?.sums ?? spendSumsOf(spend);

	const deadlineExceeded = delivery.deadlineMs !== null && nowMs >= delivery.deadlineMs && meta.exitCode !== 0;
	let outcome: RunOutcome;
	let terminal: ResolvedTerminalReason;
	let exitCode: number;
	let outcomeDetail: string;

	if (delivery.cancelRequested) {
		outcome = "canceled";
		terminal = { terminalReason: "cancelled_by_operator" };
		exitCode = meta.exitCode !== 0 ? meta.exitCode : 1;
		outcomeDetail = "recovered SSH delivery canceled as requested; remote result preserved";
	} else if (deadlineExceeded) {
		outcome = "timed_out";
		terminal = { terminalReason: "bound_reached", boundKind: "time" };
		exitCode = meta.exitCode !== 0 ? meta.exitCode : 1;
		outcomeDetail = `recovered SSH delivery exceeded run deadline (exit ${meta.exitCode})`;
	} else if (meta.exitCode !== 0) {
		outcome = "failed";
		terminal = { terminalReason: "worker_failed" };
		exitCode = meta.exitCode;
		outcomeDetail = `recovered SSH worker exited with code ${meta.exitCode}`;
	} else {
		outcome = "succeeded";
		terminal = { terminalReason: "completed" };
		exitCode = 0;
		outcomeDetail =
			workApplyPhase === "held" && workApplyReason !== undefined
				? `recovered SSH delivery received; work held (${workApplyReason})`
				: "recovered SSH delivery verified and received";
	}

	const draft: RunResultDraft = {
		cwd: existingRow?.cwd ?? rt.seed.cwd,
		runId: rt.runId,
		agentId: existingRow?.agentId ?? rt.seed.agentId,
		...(existingRow?.agent !== undefined ? { agent: existingRow.agent } : {}),
		executionRole: existingRow?.executionRole ?? inferExecutionRole(rt.seed.role),
		task: existingRow?.task ?? "",
		connectionId: existingRow?.connectionId ?? rt.seed.connectionId,
		wireModelId: existingRow?.wireModelId ?? rt.seed.wireModelId,
		runtimeId: existingRow?.runtimeId ?? rt.seed.runtimeId,
		runtimeKind: existingRow?.runtimeKind ?? "http",
		startedAt: existingRow?.startedAt ?? rt.seed.startedAt,
		endedAt,
		outcome,
		outcomeDetail,
		outcomeCode: null,
		exitCode,
		...(outcome !== "succeeded" ? { failureMessage: outcomeDetail } : {}),
		spend,
		spendSums,
		...(output !== undefined ? { output } : {}),
		...(usage !== undefined ? { callIds: [...usage.callIds] } : {}),
		compiledPromptHash: null,
		staticCompositionHash: null,
		pancodeVersion: readPancodeVersion(),
		piMonoVersion: "unknown",
		platform: process.platform,
		nodeVersion: process.version,
		toolCalls: 0,
		toolStats: [],
		verification: {
			state: "unknown",
			basis: "result-unavailable",
			detail: "recovered after restart; host checks not re-executed",
		},
		routingIntent: defaultRoutingIntent(),
		quality: {
			version: 1,
			typedValidations: [],
			responseSchema: {
				sourceId: null,
				schemaDigest: null,
				runtimeEnforceable: false,
				enforcementPassed: null,
			},
			resultContract: null,
		},
		sessionId: delivery.sessionId,
		// Preserve the host-stamped subject bindings when an interrupted council seat finishes over --attach.
		...(existingRow?.council
			? { council: existingRow.council, ...(existingRow.gate ? { gate: existingRow.gate } : {}) }
			: {}),
		host: {
			id: delivery.host.id,
			kind: "ssh",
			host: delivery.host.address,
			...(delivery.attestation !== null ? { attestedHost: delivery.attestation.hostname } : {}),
		},
		lineage: existingRow?.lineage ?? {
			rootRunId: rt.seed.parentRunId ?? rt.runId,
			parentRunId: rt.seed.parentRunId,
			attempt: delivery.attempt,
			depth: 1,
		},
		...(workSidecar !== null && workManifest !== null
			? {
					worktree: {
						path: workSidecar.taskWorktree.path,
						branch: workSidecar.taskWorktree.branch,
						root: workSidecar.taskWorktree.root,
						base: workSidecar.taskWorktree.base,
						diffHash: null,
						...(workManifest.tip !== null ? { commit: workManifest.tip } : {}),
						apply: "preserve" as const,
						applied: false,
						...(workApplyPhase === "held" && workApplyReason !== undefined
							? { reason: "apply_held", detail: workApplyReason }
							: {}),
						...(workManifest.unreturned.length > 0
							? {
									leftUncommitted: {
										count: workManifest.unreturned.length,
										paths: workManifest.unreturned.slice(0, 20).map((item) => item.pathId),
									},
								}
							: {}),
					},
				}
			: {}),
	};

	return settleFinishedRun(draft, {
		terminal,
		processExitCode: meta.exitCode,
		frameType: null,
		usage: usage?.facts,
		delivery: { deliveryId: delivery.deliveryId, rootDigest },
	});
}

async function sendReceiptForSealedDelivery(
	rt: RecoveryRuntime,
	deliveryId: string,
): Promise<RecoverOneDeliveryResult> {
	const sendReceiptFn =
		rt.deps.sendReceipt ??
		((host: SshHostEndpoint, frame: Extract<AttachHandshakeRequest, { type: "receipt" }>) =>
			sendSshDeliveryReceipt(host, frame, rt.sshBinary));

	const receiptRes = await deliverSignedHomeReceipt({
		stateDir: rt.stateDir,
		runId: rt.runId,
		helperKind: rt.seed.helper?.contract.kind ?? null,
		claim: rt.claim,
		sendReceipt: (frame) => sendReceiptFn(rt.pinnedHost, frame),
		opts: rt.deliveryOpts,
	});
	if (receiptRes.ok) {
		return { runId: rt.runId, deliveryId, status: "confirmed" };
	}
	return {
		runId: rt.runId,
		deliveryId,
		status: receiptRes.phase === "conflict" ? "conflict" : "receipt-pending",
		reason: maskDeliveryDiagnostics(receiptRes.reason, rt.secretsToMask),
	};
}

/**
 * Tier 3: Existing `run.settled` in journal without a complete verified seal.
 * Verifies delivery binding (`deliveryId` + `rootDigest`), repairs seal once
 * via `repairRunJournalSeal`, verifies from disk, syncs ledger, then sends receipt.
 */
async function recoverFromExistingSettlement(
	rt: RecoveryRuntime,
	delivery: HomeDeliveryRecord,
): Promise<RecoverOneDeliveryResult | null> {
	const records = readRunJournalRecords(rt.stateDir, rt.runId);
	const settledRecords = records.filter((rec) => rec.k === "run.settled");
	if (settledRecords.length === 0) return null;
	if (settledRecords.length > 1) {
		safeUpdateDelivery(rt, (current) => ({ ...current, phase: "conflict", reasonCode: "duplicate_settlement" }));
		return {
			runId: rt.runId,
			deliveryId: delivery.deliveryId,
			status: "conflict",
			reason: `journal holds ${settledRecords.length} run.settled records`,
		};
	}

	const existingSettled = readSettledRun(rt.stateDir, rt.runId);
	if (existingSettled === null || existingSettled.result?.state !== "resolved") {
		safeUpdateDelivery(rt, (current) => ({ ...current, phase: "conflict", reasonCode: "settlement_object_missing" }));
		return {
			runId: rt.runId,
			deliveryId: delivery.deliveryId,
			status: "conflict",
			reason: "existing run.settled is missing its resolved run-result object",
		};
	}

	let expectedRoot = delivery.rootDigest;
	const paths = homeDeliveryPaths(rt.stateDir, rt.runId);
	if (expectedRoot === null && existsSync(paths.finalMetaPath)) {
		try {
			const rawMeta = parseStrictJsonObject(
				readOwnedRegularFileSync(paths.finalMetaPath, resolveHomeDeliveryIo(rt.deps.io)).toString("utf8").trim(),
				"stage/meta.json",
			);
			const parsedMeta = parseFinalSpoolMeta(rawMeta, "stage/meta.json");
			if (parsedMeta.deliveryId === delivery.deliveryId && parsedMeta.runId === rt.runId) {
				expectedRoot = parsedMeta.rootDigest;
			}
		} catch (error) {
			return {
				runId: rt.runId,
				deliveryId: delivery.deliveryId,
				status: "incomplete",
				reason: `cannot recover staged metadata: ${maskDeliveryDiagnostics(String(error), rt.secretsToMask)}`,
			};
		}
	}

	const deliveryHashes = existingSettled.settled.hashes.filter((entry) => entry.subject === "ssh-delivery");
	const settledRoot = deliveryHashes.length === 1 ? deliveryHashes[0]?.hash : undefined;
	if (
		existingSettled.settled.deliveryId !== delivery.deliveryId ||
		settledRoot === undefined ||
		(expectedRoot !== null && settledRoot !== expectedRoot)
	) {
		safeUpdateDelivery(rt, (current) => ({ ...current, phase: "conflict", reasonCode: "settlement_conflict" }));
		return {
			runId: rt.runId,
			deliveryId: delivery.deliveryId,
			status: "conflict",
			reason: "existing run.settled deliveryId or rootDigest disagrees with delivery record",
		};
	}

	const telemetryDir = telemetryRunDirectory(rt.stateDir, rt.runId);
	const repair = await repairRunJournalSeal(telemetryDir, false);
	if (repair.status === "conflict") {
		safeUpdateDelivery(rt, (current) => ({ ...current, phase: "conflict", reasonCode: "seal_conflict" }));
		return {
			runId: rt.runId,
			deliveryId: delivery.deliveryId,
			status: "conflict",
			reason: repair.reason,
		};
	}

	const verifiedSeal = verifyLocalSealedDelivery(rt.stateDir, rt.runId, delivery.deliveryId, settledRoot);
	if (!verifiedSeal.ok) {
		safeUpdateDelivery(rt, (current) => ({ ...current, phase: "incomplete", reasonCode: "seal_unverified" }));
		return {
			runId: rt.runId,
			deliveryId: delivery.deliveryId,
			status: "incomplete",
			reason: verifiedSeal.reason,
		};
	}

	safeUpdateDelivery(rt, (current) => ({
		...current,
		phase: "sealed",
		rootDigest: settledRoot,
		settlementDigest: verifiedSeal.settlementDigest,
		sealDigest: verifiedSeal.sealDigest,
	}));
	await syncLedgerBestEffort(rt.ledger, rt.runId, rt.stateDir);
	return sendReceiptForSealedDelivery(rt, delivery.deliveryId);
}

/**
 * Tier 4: Complete verification, idempotent journal replay, work import/apply,
 * single settlement, seal verification, ledger sync, and receipt delivery from
 * verified final metadata.
 */
async function completeFromFinalMeta(
	rt: RecoveryRuntime,
	delivery: HomeDeliveryRecord,
	rawMeta: unknown,
): Promise<RecoverOneDeliveryResult | null> {
	const verified = await stageAndVerifyFinalMeta({
		stateDir: rt.stateDir,
		runId: rt.runId,
		delivery,
		keys: rt.keys,
		meta: rawMeta,
		...(rt.deps.io !== undefined ? { io: rt.deps.io } : {}),
		...(rt.deps.fault !== undefined ? { fault: rt.deps.fault } : {}),
	}).catch((error: unknown) => ({
		ok: false as const,
		conflict: false,
		reason: maskDeliveryDiagnostics(String(error), rt.secretsToMask),
		ioFailure: true,
	}));
	if (!verified.ok) {
		if ("ioFailure" in verified) {
			safeUpdateDelivery(rt, (current) => ({ ...current, phase: "incomplete", reasonCode: "stage_failed" }));
			return { runId: rt.runId, deliveryId: delivery.deliveryId, status: "incomplete", reason: verified.reason };
		}
		if (verified.conflict) {
			safeUpdateDelivery(rt, (current) => ({ ...current, phase: "conflict", reasonCode: "conflict" }));
			return {
				runId: rt.runId,
				deliveryId: delivery.deliveryId,
				status: "conflict",
				reason: verified.reason,
			};
		}
		return null;
	}

	const verifiedDelivery =
		safeUpdateDelivery(rt, (current) => ({
			...current,
			phase: "verified",
			bulkSeq: verified.reconstructed.bulkSeq,
			controlSeq: verified.reconstructed.controlSeq,
			inboxSeq: verified.reconstructed.inboxSeq,
			workSeq: verified.reconstructed.workSeq,
			finalMetaRef: "stage/meta.json",
			rootDigest: verified.rootDigest,
			work: {
				...current.work,
				state: verified.work !== null ? "staged" : "none",
				unaccountedWork: verified.work?.manifest.unaccountedWork ?? (current.work.policyRef === null ? false : null),
				unreturnedCount: verified.work?.manifest.unreturned.length ?? (current.work.policyRef === null ? 0 : null),
			},
		})) ?? delivery;

	// Check if a settlement already landed before replaying/settling.
	const existingCheck = await recoverFromExistingSettlement(rt, verifiedDelivery);
	if (existingCheck !== null) return existingCheck;

	// Replay any unjournaled worker telemetry frames idempotently before computing usage or settling.
	const { runJournal, output, helperSubmitted } = await replayUnjournaledTelemetry(rt, verified.reconstructed);
	// A terminal helper has no following answer. Never trade its only copy for a seal over a preamble or empty text.
	const helperRequired = rt.seed.helper && verified.meta.exitCode === 0 && !verifiedDelivery.cancelRequested;
	if ((helperSubmitted || helperRequired) && !output?.structured) {
		await runJournal.close();
		safeUpdateDelivery(rt, (current) => ({ ...current, phase: "incomplete", reasonCode: "helper_result_unverified" }));
		return {
			runId: rt.runId,
			deliveryId: delivery.deliveryId,
			status: "incomplete",
			reason: "SSH helper result missing or not validated against the admitted contract; remote copy retained",
		};
	}

	// Import & reconcile work artifacts locally when work delivery + return sidecar exist.
	let workApplyPhase: "none" | "applied" | "held" = "none";
	let workApplyReason: string | undefined;
	let workSidecar: HomeWorkReturnSidecar | null = null;

	if (verified.work !== null) {
		try {
			workSidecar = readHomeWorkReturnSidecar(rt.stateDir, rt.runId, delivery.deliveryId, rt.privateKeyPem);
			if (workSidecar === null) throw new Error("SSH work return: frozen stage/return.enc work-return policy is missing");
			const holdReason = verifiedDelivery.cancelRequested
				? "run was canceled; automatic worktree apply withheld"
				: verified.meta.exitCode !== 0
					? `worker exited with code ${verified.meta.exitCode}; automatic worktree apply withheld`
					: undefined;
			const { reconciled, work } = await returnStagedWork({
				stateDir: rt.stateDir,
				runId: rt.runId,
				deliveryId: delivery.deliveryId,
				rootDigest: verified.rootDigest,
				worktree: {
					...workSidecar.taskWorktree,
					parent: dirname(workSidecar.taskWorktree.path),
					...(workSidecar.policy.baseCommit !== workSidecar.taskWorktree.base
						? { startCommit: workSidecar.policy.baseCommit }
						: {}),
				},
				policy: workSidecar.policy,
				...verified.work,
				// The frozen policy enforces the original roots and protected paths on restart.
				writeRoots: [],
				protectedPaths: [],
				allowMutate: holdReason === undefined,
				...(holdReason !== undefined ? { holdReason } : {}),
				...(rt.deps.runGit !== undefined ? { runGit: rt.deps.runGit } : {}),
				...(rt.deps.io !== undefined ? { io: rt.deps.io } : {}),
				...(rt.deps.fault !== undefined ? { fault: rt.deps.fault } : {}),
			});
			workApplyPhase = reconciled.phase;
			workApplyReason = reconciled.reason;
			safeUpdateDelivery(rt, (current) => ({ ...current, work: { ...current.work, ...work } }));
		} catch (error) {
			await runJournal.close().catch(() => undefined);
			const masked = maskDeliveryDiagnostics(error instanceof Error ? error.message : String(error), rt.secretsToMask);
			safeUpdateDelivery(rt, (current) => ({
				...current,
				phase: "conflict",
				work: { ...current.work, state: "held" },
				reasonCode: "work_verification_failed",
			}));
			return {
				runId: rt.runId,
				deliveryId: delivery.deliveryId,
				status: "conflict",
				reason: masked,
			};
		}
	}

	const settlement = buildRecoveredSettlement({
		rt,
		delivery: verifiedDelivery,
		meta: verified.meta,
		rootDigest: verified.rootDigest,
		workManifest: verified.work?.manifest ?? null,
		workSidecar,
		output,
		workApplyPhase,
		...(workApplyReason !== undefined ? { workApplyReason } : {}),
	});

	const telemetryDir = telemetryRunDirectory(rt.stateDir, rt.runId);
	try {
		rt.deps.fault?.("settled.append", { runId: rt.runId, deliveryId: delivery.deliveryId });
		await runJournal.settle(settlement);
		rt.deps.fault?.("settled.sync", { runId: rt.runId, deliveryId: delivery.deliveryId });
		await runJournal.close();
	} catch (error) {
		await runJournal.close().catch(() => undefined);
		throw error;
	}

	let verifiedSeal = verifyLocalSealedDelivery(rt.stateDir, rt.runId, delivery.deliveryId, verified.rootDigest);
	if (!verifiedSeal.ok) {
		await repairRunJournalSeal(telemetryDir, false);
		verifiedSeal = verifyLocalSealedDelivery(rt.stateDir, rt.runId, delivery.deliveryId, verified.rootDigest);
	}
	if (!verifiedSeal.ok) {
		safeUpdateDelivery(rt, (current) => ({ ...current, phase: "incomplete", reasonCode: "seal_unverified" }));
		return {
			runId: rt.runId,
			deliveryId: delivery.deliveryId,
			status: "incomplete",
			reason: verifiedSeal.reason,
		};
	}

	safeUpdateDelivery(rt, (current) => ({
		...current,
		phase: "sealed",
		settlementDigest: verifiedSeal.settlementDigest,
		sealDigest: verifiedSeal.sealDigest,
	}));
	await syncLedgerBestEffort(rt.ledger, rt.runId, rt.stateDir);
	return sendReceiptForSealedDelivery(rt, delivery.deliveryId);
}

/** Default pinned SSH `--attach` dialer for crash/restart recovery without synthesizing a full WorkerSpec. */
async function dialPinnedSshAttach(input: DialAttachSessionInput): Promise<DialAttachSessionResult> {
	const entry = input.host.pancodeEntry?.trim() || "pancode worker";
	const args = buildOwnSshArgs(input.host, `exec ${entry} --attach`);
	const child = spawn(input.sshBinary, args, {
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
		env: process.env,
	});

	let finalMeta: FinalSpoolMeta | null = null;
	let stderrTail = "";
	let stdoutBuf = "";
	let stderrBuf = "";
	let timedOut = false;

	const appendStderr = (text: string): void => {
		stderrTail = `${stderrTail}${text}`;
		if (stderrTail.length > STDERR_TAIL_MAX_CHARS) {
			stderrTail = stderrTail.slice(stderrTail.length - STDERR_TAIL_MAX_CHARS);
		}
	};

	return new Promise<DialAttachSessionResult>((resolve) => {
		const rejected = (error: unknown) => appendStderr(`[recovery] ${String(error)}\n`);
		const bulk = createDeliveryDrain(child.stdout, rejected);
		const control = createDeliveryDrain(child.stderr, rejected);
		let settled = false;
		const finish = (exitCode: number | null): void => {
			if (settled) return;
			settled = true;
			clearTimeout(stallTimer);
			void Promise.all([bulk.drain(), control.drain()]).then(() =>
				resolve({
					exitCode: timedOut ? 255 : exitCode,
					finalMeta,
					...(stderrTail.length > 0 ? { stderrTail } : {}),
				}),
			);
		};

		let stallTimer = setTimeout(() => {
			timedOut = true;
			try {
				child.kill("SIGTERM");
			} catch {
				// Best-effort close of stalled local SSH client (never kills remote worker).
			}
		}, DEFAULT_ATTACH_STALL_TIMEOUT_MS);

		const resetStallTimer = (): void => {
			clearTimeout(stallTimer);
			stallTimer = setTimeout(() => {
				timedOut = true;
				try {
					child.kill("SIGTERM");
				} catch {
					// Best-effort close of stalled local SSH client.
				}
			}, DEFAULT_ATTACH_STALL_TIMEOUT_MS);
		};

		const processStdoutLine = (rawLine: string): void => {
			resetStallTimer();
			const trimmed = rawLine.trim();
			if (trimmed.length === 0) return;
			if (!withinFrameBudget(trimmed, WORKER_DELIVERY_WIRE_FRAME_MAX_BYTES)) return;
			try {
				const parsed = parseStrictJsonObject(trimmed, "attach.stdout");
				if (parsed.type !== "delivery_record") return;
				const frame = parseDeliveryRecordWireFrame(parsed, "attach.stdout");
				bulk.track(trimmed.length, input.onDeliveryRecord(frame));
			} catch {
				// Ignore malformed non-delivery stdout lines; final coverage verification fails closed.
			}
		};

		const processStderrLine = (rawLine: string): void => {
			resetStallTimer();
			if (rawLine.startsWith(WORKER_DETACH_RECORD_MARKER)) {
				if (!withinFrameBudget(rawLine, WORKER_CONTROL_WIRE_FRAME_MAX_BYTES)) return;
				const body = rawLine.slice(WORKER_DETACH_RECORD_MARKER.length);
				try {
					const parsed = parseStrictJsonObject(body, "attach.stderr");
					const frame = parseDeliveryRecordWireFrame(parsed, "attach.stderr");
					if (frame.lane === "stderr" && frame.file === "stderr.log") {
						control.track(rawLine.length, input.onDeliveryRecord(frame));
					}
				} catch {
					// Coverage check rejects missing/corrupt stderr records.
				}
				return;
			}
			if (rawLine.startsWith(WORKER_DETACH_EXITED_MARKER)) {
				const body = rawLine.slice(WORKER_DETACH_EXITED_MARKER.length);
				try {
					const parsed = parseStrictJsonObject(body, "attach.exited");
					const meta = parseFinalSpoolMeta(parsed, "attach.exited");
					finalMeta = meta;
					input.onDetachFinalMeta(meta);
				} catch {
					// Invalid marker is ignored; coverage stays unverified.
				}
				return;
			}
			appendStderr(`${rawLine}\n`);
		};

		child.stdout?.on("data", (chunk: Buffer) => {
			stdoutBuf += chunk.toString("utf8");
			const lines = stdoutBuf.split("\n");
			stdoutBuf = lines.pop() ?? "";
			for (const line of lines) processStdoutLine(line);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderrBuf += chunk.toString("utf8");
			const lines = stderrBuf.split("\n");
			stderrBuf = lines.pop() ?? "";
			for (const line of lines) processStderrLine(line);
		});
		child.on("error", (err) => {
			appendStderr(`[recovery] ssh attach error: ${err.message}\n`);
			finish(255);
		});
		child.on("close", (code) => {
			if (stdoutBuf.trim().length > 0) processStdoutLine(stdoutBuf);
			if (stderrBuf.trim().length > 0) processStderrLine(stderrBuf);
			finish(code);
		});

		if (child.stdin) {
			child.stdin.on("error", () => undefined);
			const handshake: AttachHandshakeRequest = {
				type: "attach",
				runId: input.runId,
				deliveryId: input.deliveryId,
				token: input.token,
				fromSeq: input.fromSeq,
				fromControlSeq: input.fromControlSeq,
			};
			child.stdin.write(`${canonicalDeliveryJson(handshake)}\n`);
			for (const answer of input.pendingControlAnswers) {
				child.stdin.write(`${JSON.stringify(answer)}\n`);
			}
		}
	});
}

function classifyExpiredReason(stderrTail: string | undefined): string {
	if (stderrTail !== undefined && /rebooted|age unavailable|boot/iu.test(stderrTail)) {
		return "boot_changed";
	}
	return "ttl_elapsed";
}

/**
 * Tier 5: Reconnect to the pinned host via `--attach`, stage incoming records,
 * rehydrate pending answered controls, honor cancel/deadline, retry transient
 * failures with exponential backoff, and hand verified final metadata to Tier 4.
 */
async function recoverByPinnedAttach(
	rt: RecoveryRuntime,
	initialDelivery: HomeDeliveryRecord,
): Promise<RecoverOneDeliveryResult> {
	let delivery = initialDelivery;
	const nowMs = Math.max(0, Math.floor(rt.deps.clock?.wallNowMs() ?? Date.now()));
	if (delivery.deadlineMs !== null && nowMs >= delivery.deadlineMs && !delivery.cancelRequested) {
		delivery = safeUpdateDelivery(rt, (current) => ({ ...current, cancelRequested: true })) ?? {
			...delivery,
			cancelRequested: true,
		};
	}

	const controlCtx = {
		stateDir: rt.stateDir,
		runId: rt.runId,
		deliveryId: delivery.deliveryId,
		privateKeyPem: rt.privateKeyPem,
		opts: rt.deliveryOpts,
	};

	let delayMs = RETRY_INITIAL_DELAY_MS;

	for (let attempt = 0; attempt < MAX_ATTACH_ATTEMPTS; attempt += 1) {
		if (attempt > 0) {
			await sleep(delayMs);
		}
		if (!verifyDeliveryClaim(rt.claim)) {
			return {
				runId: rt.runId,
				deliveryId: delivery.deliveryId,
				status: "busy",
				reason: "home delivery claim lost during recovery",
			};
		}

		const before = await reconstructContiguousCursors(rt.stateDir, rt.runId, delivery.deliveryId, rt.keys, rt.deps.fault);
		if (before.corrupt !== null) {
			const reason = `corrupt local stage (${before.corrupt.lane}#${before.corrupt.seq}): ${before.corrupt.reason}`;
			safeUpdateDelivery(rt, (current) => ({ ...current, phase: "conflict", reasonCode: "conflict" }));
			return { runId: rt.runId, deliveryId: delivery.deliveryId, status: "conflict", reason };
		}

		let pendingAnswers: Record<string, unknown>[];
		try {
			pendingAnswers = readDeliveryControlAnswers(controlCtx);
		} catch (error) {
			const reason = `cannot replay SSH controls: ${maskDeliveryDiagnostics(String(error), rt.secretsToMask)}`;
			safeUpdateDelivery(rt, (current) => ({ ...current, phase: "incomplete", reasonCode: "control_replay_failed" }));
			return { runId: rt.runId, deliveryId: delivery.deliveryId, status: "incomplete", reason };
		}

		let observedFinalMeta: FinalSpoolMeta | null = null;
		let stageConflict: string | null = null;
		let stageFailure: string | null = null;
		const stage = createDeliveryStager({ claim: rt.claim, keys: rt.keys, ...rt.deliveryOpts }, before);

		const dial: DialAttachSessionInput = {
			host: rt.pinnedHost,
			sshBinary: rt.sshBinary,
			runId: rt.runId,
			deliveryId: delivery.deliveryId,
			token: rt.token,
			fromSeq: before.bulkSeq,
			fromControlSeq: before.controlSeq,
			pendingControlAnswers: pendingAnswers,
			cancelRequested: delivery.cancelRequested,
			onDeliveryRecord: async (frame) => {
				try {
					const staged = await stage(frame);
					if (staged.status === "conflict") stageConflict = staged.reason;
				} catch (error) {
					stageFailure ??= maskDeliveryDiagnostics(error instanceof Error ? error.message : String(error), rt.secretsToMask);
				}
			},
			onDetachFinalMeta: (meta) => {
				observedFinalMeta = meta;
			},
		};
		const attachRes = await withSharedLogin(rt.pinnedHost, rt.sshBinary, () => dialPinnedSshAttach(dial));

		if (stageConflict !== null) {
			safeUpdateDelivery(rt, (current) => ({ ...current, phase: "conflict", reasonCode: "conflict" }));
			return { runId: rt.runId, deliveryId: delivery.deliveryId, status: "conflict", reason: stageConflict };
		}
		if (stageFailure !== null) {
			safeUpdateDelivery(rt, (current) => ({ ...current, phase: "incomplete", reasonCode: "stage_failed" }));
			return { runId: rt.runId, deliveryId: delivery.deliveryId, status: "incomplete", reason: stageFailure };
		}

		const finalMeta = attachRes.finalMeta ?? observedFinalMeta;
		if (finalMeta !== null) {
			const completed = await completeFromFinalMeta(rt, delivery, finalMeta);
			if (completed !== null) return completed;
		}

		if (attachRes.exitCode === ATTACH_EXIT_EXPIRED) {
			const reasonCode = classifyExpiredReason(attachRes.stderrTail);
			safeUpdateDelivery(rt, (current) => ({ ...current, phase: "expired", reasonCode }));
			return {
				runId: rt.runId,
				deliveryId: delivery.deliveryId,
				status: "expired",
				reason:
					reasonCode === "boot_changed"
						? "Expired / incomplete — worker rebooted or age unavailable"
						: "Expired / incomplete — retention window elapsed",
			};
		}

		if (attachRes.exitCode === ATTACH_EXIT_CONFLICT) {
			safeUpdateDelivery(rt, (current) => ({ ...current, phase: "conflict", reasonCode: "conflict" }));
			return {
				runId: rt.runId,
				deliveryId: delivery.deliveryId,
				status: "conflict",
				reason: "remote delivery quarantined due to conflict",
			};
		}

		if (attachRes.exitCode === ATTACH_EXIT_REFUSED || attachRes.exitCode === ATTACH_EXIT_SPOOL_GONE) {
			let remoteStatus: DeliveryStatusResponse | null = null;
			try {
				remoteStatus = await querySshDeliveryStatus(
					rt.pinnedHost,
					{ type: "status", runId: rt.runId, deliveryId: delivery.deliveryId, token: rt.token },
					rt.sshBinary,
				);
			} catch {
				remoteStatus = null;
			}
			if (remoteStatus?.state === "expired") {
				safeUpdateDelivery(rt, (current) => ({ ...current, phase: "expired", reasonCode: "ttl_elapsed" }));
				return {
					runId: rt.runId,
					deliveryId: delivery.deliveryId,
					status: "expired",
					reason: "remote delivery retention expired",
				};
			}
			if (remoteStatus?.state === "conflict") {
				safeUpdateDelivery(rt, (current) => ({ ...current, phase: "conflict", reasonCode: "conflict" }));
				return {
					runId: rt.runId,
					deliveryId: delivery.deliveryId,
					status: "conflict",
					reason: "remote delivery is quarantined due to conflict",
				};
			}
			if (delivery.phase === "admitting" && before.totalStagedBytes === 0 && attempt < STARTUP_GRACE_ATTEMPTS) {
				delayMs = Math.min(RETRY_MAX_DELAY_MS, delayMs * 2);
				continue;
			}
			safeUpdateDelivery(rt, (current) => ({ ...current, phase: "incomplete", reasonCode: "remote_spool_unavailable" }));
			return {
				runId: rt.runId,
				deliveryId: delivery.deliveryId,
				status: "incomplete",
				reason: "remote delivery spool is unavailable or unrecoverable",
			};
		}

		const after = await reconstructContiguousCursors(rt.stateDir, rt.runId, delivery.deliveryId, rt.keys);
		const madeProgress = after.totalStagedBytes > before.totalStagedBytes;
		delayMs = madeProgress ? RETRY_INITIAL_DELAY_MS : Math.min(RETRY_MAX_DELAY_MS, delayMs * 2);
		delivery =
			safeUpdateDelivery(rt, (current) => ({
				...current,
				phase: "reconnecting",
				bulkSeq: after.bulkSeq,
				controlSeq: after.controlSeq,
				inboxSeq: after.inboxSeq,
				workSeq: after.workSeq,
			})) ?? delivery;
	}

	return {
		runId: rt.runId,
		deliveryId: delivery.deliveryId,
		status: "reconnecting",
		reason: "pinned host unreachable during startup recovery; retained for retry",
	};
}

/**
 * Recover one v1 SSH delivery strictly from its strongest verified durable evidence
 * under an exclusive `runs/<runId>/recovery.claim` lock.
 */
async function recoverOneDelivery(input: {
	runId: string;
	ledger: RunRegistry;
	deps?: DeliveryRecoveryDeps;
}): Promise<RecoverOneDeliveryResult> {
	const deps = input.deps ?? {};
	const stateDir = deps.stateDir ?? pancodeStateDir();
	const sshBinary = deps.sshBinary ?? "ssh";
	const deliveryOpts: HomeDeliveryOptions = {
		...(deps.io !== undefined ? { io: deps.io } : {}),
		...(deps.fault !== undefined ? { fault: deps.fault } : {}),
		...(deps.clock !== undefined ? { clock: deps.clock } : {}),
	};

	let delivery: HomeDeliveryRecord | null;
	try {
		delivery = readHomeDeliveryRecord(stateDir, input.runId);
	} catch (error) {
		return {
			runId: input.runId,
			deliveryId: null,
			status: "conflict",
			reason: maskDeliveryDiagnostics(error instanceof Error ? error.message : String(error)),
		};
	}
	if (delivery === null) {
		return { runId: input.runId, deliveryId: null, status: "missing" };
	}

	const claimResult = acquireDeliveryClaim({
		stateDir,
		runId: input.runId,
		deliveryId: delivery.deliveryId,
		opts: deliveryOpts,
	});
	if (!claimResult.acquired) {
		return {
			runId: input.runId,
			deliveryId: delivery.deliveryId,
			status: "busy",
			reason: `delivery claim held (${claimResult.reason})`,
		};
	}
	const claim = claimResult.claim;

	try {
		// Re-read after acquiring exclusive claim to observe the freshest durable snapshot.
		delivery = readHomeDeliveryRecord(stateDir, input.runId);
		if (delivery === null) {
			return { runId: input.runId, deliveryId: null, status: "missing" };
		}

		// Terminal states that never resend receipts or relaunch.
		if (delivery.phase === "conflict") {
			return {
				runId: input.runId,
				deliveryId: delivery.deliveryId,
				status: "conflict",
				reason: delivery.reasonCode ?? "delivery conflict",
			};
		}
		if (delivery.phase === "expired") {
			return {
				runId: input.runId,
				deliveryId: delivery.deliveryId,
				status: "expired",
				reason: delivery.reasonCode ?? "retention expired",
			};
		}

		// Tier 1: Already confirmed on disk.
		if (delivery.phase === "confirmed" && delivery.receipt.state === "confirmed" && delivery.rootDigest !== null) {
			const sealCheck = verifyLocalSealedDelivery(stateDir, input.runId, delivery.deliveryId, delivery.rootDigest);
			if (sealCheck.ok) {
				await syncLedgerBestEffort(input.ledger, input.runId, stateDir);
				return { runId: input.runId, deliveryId: delivery.deliveryId, status: "confirmed" };
			}
		}

		// Load home key material, delivery token, and whitelisted recovery seed.
		let privateKeyPem: string;
		let token: string;
		let keys: DeliveryKeys;
		let seed: HomeRecoverySeed;
		try {
			const paths = homeDeliveryPaths(stateDir, input.runId);
			privateKeyPem = readHomeReceiptPrivateKeyPem(stateDir, input.runId);
			const wrappedToken = readOwnedRegularFileSync(paths.tokenPath).toString("utf8");
			token = unwrapHomeToken({
				privateKeyPem,
				runId: input.runId,
				deliveryId: delivery.deliveryId,
				wrappedText: wrappedToken,
			});
			keys = deriveDeliveryKeys(token, delivery.deliveryId);
			seed = readHomeRecoverySeed(stateDir, input.runId, delivery.deliveryId, privateKeyPem);
		} catch (error) {
			const masked = maskDeliveryDiagnostics(error instanceof Error ? error.message : String(error));
			updateHomeDeliveryRecord(
				stateDir,
				input.runId,
				(current) => ({ ...current, phase: "incomplete", reasonCode: "credentials_unavailable" }),
				deliveryOpts,
			);
			return {
				runId: input.runId,
				deliveryId: delivery.deliveryId,
				status: "incomplete",
				reason: `cannot load home delivery credentials: ${masked}`,
			};
		}

		const rt: RecoveryRuntime = {
			stateDir,
			runId: input.runId,
			sshBinary,
			deps,
			deliveryOpts,
			ledger: input.ledger,
			claim,
			privateKeyPem,
			token,
			keys,
			seed,
			pinnedHost: resolvePinnedSshEndpoint(delivery.host, deps.hosts),
			secretsToMask: [token, privateKeyPem],
		};

		// Tier 2: Locally sealed & verified on disk -> sync ledger & reissue signed home receipt.
		if (delivery.rootDigest !== null) {
			const sealCheck = verifyLocalSealedDelivery(stateDir, input.runId, delivery.deliveryId, delivery.rootDigest);
			if (sealCheck.ok) {
				await syncLedgerBestEffort(input.ledger, input.runId, stateDir);
				return await sendReceiptForSealedDelivery(rt, delivery.deliveryId);
			}
		}

		// Repair any interrupted append under the claim before judging a settlement against the stage.
		try {
			if ((await recoverStageLog(claim)) === "lost") {
				safeUpdateDelivery(rt, (current) => ({ ...current, phase: "incomplete", reasonCode: "legacy_stage_lost" }));
				return {
					runId: rt.runId,
					deliveryId: delivery.deliveryId,
					status: "incomplete",
					reason: "SSH delivery lost: staged by an older build; check the remote checkout",
				};
			}
		} catch (error) {
			const reason = maskDeliveryDiagnostics(error instanceof Error ? error.message : String(error), rt.secretsToMask);
			safeUpdateDelivery(rt, (current) => ({ ...current, phase: "incomplete", reasonCode: "stage_unavailable" }));
			return { runId: rt.runId, deliveryId: delivery.deliveryId, status: "incomplete", reason };
		}
		// Tier 3: `run.settled` already landed in journal without complete verified seal.
		const fromSettlement = await recoverFromExistingSettlement(rt, delivery);
		if (fromSettlement !== null) return fromSettlement;

		// Tier 4: `stage/meta.json` already exists on disk -> verify coverage & finish locally.
		const paths = homeDeliveryPaths(stateDir, input.runId);
		if (existsSync(paths.finalMetaPath)) {
			let rawMeta: Record<string, unknown> | null = null;
			try {
				rawMeta = parseStrictJsonObject(
					readOwnedRegularFileSync(paths.finalMetaPath).toString("utf8").trim(),
					"stage/meta.json",
				);
			} catch {
				rawMeta = null;
			}
			if (rawMeta !== null) {
				const fromMeta = await completeFromFinalMeta(rt, delivery, rawMeta);
				if (fromMeta !== null) return fromMeta;
			}
		}

		// Tier 5: Live / admitting / reconnecting / unfinished -> dial pinned `--attach`.
		try {
			return await recoverByPinnedAttach(rt, delivery);
		} catch (error) {
			if (!isStageIoFailure(error)) throw error;
			safeUpdateDelivery(rt, (current) => ({ ...current, phase: "incomplete", reasonCode: "stage_unavailable" }));
			return {
				runId: rt.runId,
				deliveryId: delivery.deliveryId,
				status: "incomplete",
				reason: maskDeliveryDiagnostics(String(error), rt.secretsToMask),
			};
		}
	} finally {
		releaseDeliveryClaim(claim, deliveryOpts);
	}
}

/**
 * Recover the same deliveries startup reserved from abandonment, or discover
 * them here for a standalone recovery. Each claim still reads fresh evidence.
 */
export async function recoverPendingDeliveries(
	ledger: RunRegistry,
	deps?: DeliveryRecoveryDeps,
	runIds?: ReadonlySet<string>,
): Promise<RecoverPendingDeliveriesSummary> {
	const discovered = runIds ?? (await discoverRecoverableDeliveryRunIds(deps?.stateDir));
	const results: RecoverOneDeliveryResult[] = [];
	for (const runId of discovered) {
		const res = await recoverOneDelivery({
			runId,
			ledger,
			...(deps !== undefined ? { deps } : {}),
		});
		results.push(res);
	}
	const summary: RecoverPendingDeliveriesSummary = {
		total: results.length,
		confirmed: 0,
		receiptPending: 0,
		busy: 0,
		reconnecting: 0,
		expired: 0,
		incomplete: 0,
		conflict: 0,
		results,
	};
	for (const item of results) {
		if (item.status === "confirmed") summary.confirmed += 1;
		else if (item.status === "receipt-pending") summary.receiptPending += 1;
		else if (item.status === "busy") summary.busy += 1;
		else if (item.status === "reconnecting") summary.reconnecting += 1;
		else if (item.status === "expired") summary.expired += 1;
		else if (item.status === "incomplete") summary.incomplete += 1;
		else if (item.status === "conflict") summary.conflict += 1;
	}
	return summary;
}
