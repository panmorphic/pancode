// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Durable local staging, restart cursor reconstruction, and final-metadata
 * verification for Single-Host SSH Recovery v1 (#41).
 *
 * Every incoming encrypted record is authenticated and decrypted BEFORE staging,
 * appended to one ordered log per delivery, and synced with its batch BEFORE
 * advancing cursors or forwarding to any consumer.
 */

import { createHash, type Hash } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "../../core/hash.js";
import {
	canonicalDeliveryJson,
	computeRootDigest,
	DELIVERY_ID_RE,
	DELIVERY_LANES,
	type DeliveryFileName,
	type DeliveryKeys,
	type DeliveryLane,
	type DeliveryRecordWireFrame,
	decryptDeliveryRecord,
	emptyFileSpan,
	encodeDeliveryRecordWireFrame,
	type FileSpan,
	type FinalSpoolMeta,
	laneKeyFor,
	parseDeliveryRecordWireFrame,
	parseFinalSpoolMeta,
	parseStrictJsonObject,
	verifyMetaMac,
} from "../../lib/worker-wire/delivery-codec.js";
import {
	appendDeliveryBatch,
	groupDeliveryWrites,
	readDeliveryFile,
	repairDeliveryTail,
} from "../../lib/worker-wire/delivery-log.js";
import {
	EMPTY_SHA256_HEX,
	parseWorkChunkPayload,
	summarizeWorkManifest,
	type WorkChunkPayload,
	type WorkManifest,
} from "../../lib/worker-wire/delivery-work.js";
import { WORKER_DELIVERY_WIRE_FRAME_MAX_BYTES } from "../../lib/worker-wire/protocol.js";
import {
	type DeliveryClaimHandle,
	type DeliveryFaultHook,
	type HomeDeliveryIo,
	type HomeDeliveryRecord,
	homeDeliveryPaths,
	readOwnedRegularFileSync,
	resolveHomeDeliveryIo,
	verifyDeliveryBatchClaim,
	writeAtomicHomeFileSync,
} from "./delivery-state.js";
import { createLineReader } from "./worker-channel/line-reader.js";

interface DeliveryStageInput {
	keys: DeliveryKeys;
	claim: DeliveryClaimHandle;
	io?: Partial<HomeDeliveryIo>;
	fault?: DeliveryFaultHook;
}

type StageDeliveryRecordResult =
	| { status: "staged" | "duplicate"; seq: number; plaintext: Buffer }
	| { status: "conflict"; seq: number; reason: string };

export interface StagedRecord {
	seq: number;
	plaintext: Buffer;
	rawBytes: Buffer;
}

export interface ReconstructedStage {
	bulkSeq: number;
	controlSeq: number;
	inboxSeq: number;
	workSeq: number;
	bulkRecords: StagedRecord[];
	controlRecords: StagedRecord[];
	inboxRecords: StagedRecord[];
	workBundleRecords: StagedRecord[];
	workFileRecords: StagedRecord[];
	spans: {
		bulk: FileSpan;
		stderr: FileSpan;
		inbox: FileSpan;
		workBundle: FileSpan;
		workFiles: FileSpan;
	};
	totalStagedBytes: number;
	logBytes: number;
	corrupt: { lane: DeliveryLane; seq: number; reason: string } | null;
}

export interface StageAndVerifyFinalMetaInput {
	stateDir: string;
	runId: string;
	delivery: HomeDeliveryRecord;
	keys: DeliveryKeys;
	meta: unknown;
	io?: Partial<HomeDeliveryIo>;
	fault?: DeliveryFaultHook;
}

export type StageAndVerifyFinalMetaResult =
	| {
			ok: true;
			meta: FinalSpoolMeta;
			rootDigest: string;
			work: VerifiedStageWork | null;
			reconstructed: ReconstructedStage;
	  }
	| {
			ok: false;
			conflict: boolean;
			reason: string;
	  };

function writeStageConflictMarker(input: {
	stateDir: string;
	runId: string;
	deliveryId: string;
	reason: string;
	detail: Record<string, unknown>;
	io: HomeDeliveryIo;
	fault?: DeliveryFaultHook;
}): void {
	const paths = homeDeliveryPaths(input.stateDir, input.runId);
	const body = `${canonicalDeliveryJson({
		version: 1,
		runId: input.runId,
		deliveryId: input.deliveryId,
		reason: input.reason,
		...input.detail,
	})}\n`;
	writeAtomicHomeFileSync(paths.conflictMarkerPath(input.deliveryId), body, input.io, input.fault, "stage.conflict");
}

function validateWorkChunkMatchesFile(file: DeliveryFileName, plaintext: Buffer): WorkChunkPayload {
	const parsedObj = parseStrictJsonObject(plaintext.toString("utf8").trim(), file);
	const chunk = parseWorkChunkPayload(parsedObj, file);
	if (file === "work.bundle.enc" && chunk.kind !== "bundle") {
		throw new Error(`work.bundle.enc record must have kind 'bundle', got '${chunk.kind}'`);
	}
	if (file === "work-files.enc" && chunk.kind === "bundle") {
		throw new Error("work-files.enc record must have kind 'manifest' or 'file', got 'bundle'");
	}
	return chunk;
}

function authenticateRecord(deliveryId: string, keys: DeliveryKeys, frame: DeliveryRecordWireFrame): StagedRecord {
	if (frame.deliveryId !== deliveryId) throw new Error("deliveryId mismatch on incoming wire record");
	const { lane, record: envelope } = frame;
	const plaintext = decryptDeliveryRecord({
		key: laneKeyFor(keys, lane),
		deliveryId,
		lane,
		expectedSeq: envelope.seq,
		envelope,
	});
	if (lane === "work") validateWorkChunkMatchesFile(frame.file, plaintext);
	return { seq: envelope.seq, plaintext, rawBytes: Buffer.from(`${canonicalDeliveryJson(envelope)}\n`) };
}

/** Only the exclusive recovery owner may trim an interrupted append or advertise the surviving prefix. */
export async function recoverStageLog(claim: DeliveryClaimHandle): Promise<"ready" | "lost"> {
	if (!(await verifyDeliveryBatchClaim(claim))) throw new Error("home delivery claim lost during recovery");
	const dir = homeDeliveryPaths(claim.stateDir, claim.runId).deliveryStageDir(claim.deliveryId);
	if (DELIVERY_LANES.some((lane) => existsSync(join(dir, lane)))) return "lost";
	const path = join(dir, "records.ndjson");
	if (lstatSync(path, { throwIfNoEntry: false })) await repairDeliveryTail(path);
	return "ready";
}

/** A failed append may be replayed; an authentication or identity conflict must not be retried as I/O. */
class DeliveryStageWriteError extends Error {}

const RETRYABLE_STORAGE_CODES = new Set([
	"EIO",
	"EINTR",
	"EAGAIN",
	"EBUSY",
	"ESTALE",
	"EMFILE",
	"ENFILE",
	"ENOSPC",
	"EDQUOT",
	"ETIMEDOUT",
]);

export function isStageIoFailure(error: unknown): boolean {
	return (
		error instanceof DeliveryStageWriteError ||
		(error instanceof Error && RETRYABLE_STORAGE_CODES.has((error as NodeJS.ErrnoException).code ?? ""))
	);
}

/** One writer per claimed delivery. Replays of inbox and work start at 1 even on a suffix attach. */
export function createDeliveryStager(input: DeliveryStageInput, prior?: ReconstructedStage) {
	const { claim, keys, fault } = input;
	const { stateDir, runId, deliveryId } = claim;
	const path = join(homeDeliveryPaths(stateDir, runId).deliveryStageDir(deliveryId), "records.ndjson");
	let offset = prior?.logBytes ?? 0;
	const digest = (rec: StagedRecord) => sha256Hex(rec.rawBytes);
	const seen: Record<DeliveryLane, string[]> = {
		bulk: prior?.bulkRecords.map(digest) ?? [],
		stderr: prior?.controlRecords.map(digest) ?? [],
		inbox: prior?.inboxRecords.map(digest) ?? [],
		work: prior ? [...prior.workBundleRecords, ...prior.workFileRecords].map(digest) : [],
	};
	const append = groupDeliveryWrites<Buffer>(async (batch) => {
		fault?.("stage.claim.read", { runId });
		if (!(await verifyDeliveryBatchClaim(claim))) throw new Error("home delivery claim is no longer held");
		try {
			fault?.("stage.publish.write", { path, count: batch.length });
			offset = await appendDeliveryBatch(path, offset, batch, () => fault?.("stage.publish.fsync", { path }));
			fault?.("stage.publish.durable", { path, count: batch.length });
		} catch (error) {
			throw new DeliveryStageWriteError(error instanceof Error ? error.message : String(error), { cause: error });
		}
	});
	let durable = Promise.resolve();
	return async (frame: DeliveryRecordWireFrame): Promise<StageDeliveryRecordResult> => {
		const { lane } = frame;
		const { seq, plaintext, rawBytes } = authenticateRecord(deliveryId, keys, frame);
		const hashes = seen[lane];
		if (seq > hashes.length + 1) throw new Error(`gap before ${lane}#${seq}`);
		const hash = sha256Hex(rawBytes);
		if (seq === hashes.length + 1) {
			const line = Buffer.from(`${encodeDeliveryRecordWireFrame(frame)}\n`);
			hashes.push(hash);
			durable = append(line);
			await durable;
			return { status: "staged", seq, plaintext };
		}
		// A duplicate can arrive while the first copy is still waiting on disk.
		await durable;
		const existing = hashes[seq - 1];
		if (existing === hash) {
			return { status: "duplicate", seq, plaintext };
		}
		const reason = `conflicting bytes for staged record (${lane}#${seq})`;
		writeStageConflictMarker({
			stateDir,
			runId,
			deliveryId,
			reason,
			detail: { lane, seq, existingSha256: existing, observedSha256: hash },
			io: resolveHomeDeliveryIo(input.io),
			...(fault !== undefined ? { fault } : {}),
		});
		return { status: "conflict", seq, reason };
	};
}

function computeSpanFromRecords(records: ReadonlyArray<StagedRecord>): FileSpan {
	if (records.length === 0) return emptyFileSpan();
	const hash = createHash("sha256");
	let bytes = 0;
	for (const rec of records) {
		bytes += rec.rawBytes.byteLength;
		hash.update(rec.rawBytes);
	}
	const first = records[0] as StagedRecord;
	const last = records[records.length - 1] as StagedRecord;
	return {
		bytes,
		sha256: hash.digest("hex"),
		count: records.length,
		firstSeq: first.seq,
		lastSeq: last.seq,
	};
}

/** Rebuild each contiguous lane and its exact remote file span from the authenticated log. */
export async function reconstructContiguousCursors(
	stateDir: string,
	runId: string,
	deliveryId: string,
	keys: DeliveryKeys,
	fault?: DeliveryFaultHook,
): Promise<ReconstructedStage> {
	if (!DELIVERY_ID_RE.test(deliveryId)) {
		throw new Error("reconstructContiguousCursors: invalid deliveryId");
	}
	const path = join(homeDeliveryPaths(stateDir, runId).deliveryStageDir(deliveryId), "records.ndjson");
	const lanes: Record<DeliveryLane, StagedRecord[]> = { bulk: [], stderr: [], inbox: [], work: [] };
	const workBundleRecords: StagedRecord[] = [];
	const workFileRecords: StagedRecord[] = [];
	let corrupt: ReconstructedStage["corrupt"] = null;
	let lane: DeliveryLane = "bulk";
	let logBytes = 0;
	try {
		const reader = createLineReader(
			WORKER_DELIVERY_WIRE_FRAME_MAX_BYTES,
			(line, bytes) => {
				const frame = parseDeliveryRecordWireFrame(parseStrictJsonObject(line, "stage"));
				lane = frame.lane;
				if (frame.record.seq !== lanes[lane].length + 1) throw new Error(`unexpected ${lane}#${frame.record.seq}`);
				if (encodeDeliveryRecordWireFrame(frame) !== line) throw new Error("noncanonical staged record");
				const rec = authenticateRecord(deliveryId, keys, frame);
				if (frame.file === "work.bundle.enc") {
					if (workFileRecords.length) throw new Error("bundle chunk appeared after work-files records");
					workBundleRecords.push(rec);
				} else if (frame.file === "work-files.enc") {
					workFileRecords.push(rec);
				}
				lanes[lane].push(rec);
				logBytes += bytes;
			},
			() => {
				throw new Error("oversized staged delivery record");
			},
		);
		fault?.("stage.read", { path });
		if (lstatSync(path, { throwIfNoEntry: false })) await readDeliveryFile(path, reader.write);
		if (reader.truncated()) throw new Error("incomplete delivery log tail");
	} catch (error) {
		if (isStageIoFailure(error)) throw error;
		corrupt = { lane, seq: lanes[lane].length + 1, reason: error instanceof Error ? error.message : String(error) };
	}

	const spans = {
		bulk: computeSpanFromRecords(lanes.bulk),
		stderr: computeSpanFromRecords(lanes.stderr),
		inbox: computeSpanFromRecords(lanes.inbox),
		workBundle: computeSpanFromRecords(workBundleRecords),
		workFiles: computeSpanFromRecords(workFileRecords),
	};

	const totalStagedBytes =
		spans.bulk.bytes + spans.stderr.bytes + spans.inbox.bytes + spans.workBundle.bytes + spans.workFiles.bytes;

	return {
		bulkSeq: lanes.bulk.length,
		controlSeq: lanes.stderr.length,
		inboxSeq: lanes.inbox.length,
		workSeq: lanes.work.length,
		bulkRecords: lanes.bulk,
		controlRecords: lanes.stderr,
		inboxRecords: lanes.inbox,
		workBundleRecords,
		workFileRecords,
		spans,
		totalStagedBytes,
		logBytes,
		corrupt,
	};
}

function spansEqual(actual: FileSpan, expected: FileSpan): boolean {
	return (
		actual.bytes === expected.bytes &&
		actual.sha256 === expected.sha256 &&
		actual.count === expected.count &&
		actual.firstSeq === expected.firstSeq &&
		actual.lastSeq === expected.lastSeq
	);
}

export interface VerifiedStageWork {
	manifest: WorkManifest;
	bundleBytes: Buffer | null;
	filePayloads: Map<string, Buffer>;
}

/** Keep the bytes we verified for import; do not reopen the entire event log at landing. */
function verifyWorkPayloadCoverage(
	input: ReconstructedStage,
	deliveryId: string,
	expected: NonNullable<FinalSpoolMeta["work"]>,
): { ok: true; work: VerifiedStageWork } | { ok: false; reason: string } {
	if (input.workFileRecords.length < 1) {
		return { ok: false, reason: "work-files.enc missing encrypted WorkManifest record" };
	}
	let manifest: WorkManifest;
	try {
		const firstRec = input.workFileRecords[0] as StagedRecord;
		const firstChunk = parseWorkChunkPayload(
			parseStrictJsonObject(firstRec.plaintext.toString("utf8").trim(), "work-files#0"),
			"work-files#0",
		);
		if (firstChunk.kind !== "manifest") {
			return { ok: false, reason: "first work-files record is not a WorkManifest" };
		}
		manifest = firstChunk.manifest;
	} catch (error) {
		return {
			ok: false,
			reason: `invalid WorkManifest: ${error instanceof Error ? error.message : String(error)}`,
		};
	}

	if (manifest.deliveryId !== deliveryId) {
		return { ok: false, reason: "WorkManifest deliveryId mismatch" };
	}

	const summary = summarizeWorkManifest(manifest);
	if (
		summary.manifestDigest !== expected.manifestDigest ||
		summary.baseCommit !== expected.baseCommit ||
		summary.tip !== expected.tip ||
		summary.fileCount !== expected.fileCount ||
		summary.plainBytes !== expected.plainBytes ||
		summary.unaccountedWork !== expected.unaccountedWork ||
		summary.unreturnedCount !== expected.unreturnedCount ||
		summary.complete !== expected.complete
	) {
		return { ok: false, reason: "recomputed WorkSummary disagrees with final metadata" };
	}

	const work: VerifiedStageWork = { manifest, bundleBytes: null, filePayloads: new Map() };
	// Verify bundle chunks contiguously match manifest.bundle descriptor.
	if (manifest.bundle === null) {
		if (input.workBundleRecords.length !== 0) {
			return { ok: false, reason: "unexpected bundle chunks present when WorkManifest.bundle is null" };
		}
	} else {
		const bundleHash = createHash("sha256");
		const chunks: Buffer[] = [];
		let bundleOffset = 0;
		for (const rec of input.workBundleRecords) {
			let chunk: WorkChunkPayload;
			try {
				chunk = parseWorkChunkPayload(
					parseStrictJsonObject(rec.plaintext.toString("utf8").trim(), `work.bundle#${rec.seq}`),
					`work.bundle#${rec.seq}`,
				);
			} catch (error) {
				return {
					ok: false,
					reason: `invalid bundle chunk #${rec.seq}: ${error instanceof Error ? error.message : String(error)}`,
				};
			}
			if (chunk.kind !== "bundle") {
				return { ok: false, reason: `work.bundle record #${rec.seq} is not a bundle chunk` };
			}
			if (chunk.offset !== bundleOffset) {
				return {
					ok: false,
					reason: `work.bundle chunk #${rec.seq} offset ${chunk.offset} disagrees with expected ${bundleOffset}`,
				};
			}
			const decoded = Buffer.from(chunk.contentBase64, "base64");
			bundleHash.update(decoded);
			bundleOffset += decoded.byteLength;
			if (bundleOffset > manifest.bundle.bytes) return { ok: false, reason: "bundle exceeds declared bytes" };
			chunks.push(decoded);
		}
		if (bundleOffset !== manifest.bundle.bytes) {
			return {
				ok: false,
				reason: `work.bundle total plaintext bytes ${bundleOffset} disagrees with manifest ${manifest.bundle.bytes}`,
			};
		}
		const actualBundleSha = bundleHash.digest("hex");
		if (actualBundleSha !== manifest.bundle.sha256) {
			return { ok: false, reason: "work.bundle plaintext sha256 disagrees with WorkManifest" };
		}
		work.bundleBytes = Buffer.concat(chunks, bundleOffset);
	}

	// Verify separate `source === "files"` entries from remaining workFileRecords.
	const fileTrackers = new Map<number, { offset: number; hash: Hash; chunks: Buffer[]; bytes: number }>();
	for (let idx = 0; idx < manifest.entries.length; idx += 1) {
		const entry = manifest.entries[idx];
		if (entry !== undefined && entry.source === "files") {
			fileTrackers.set(idx, { offset: 0, hash: createHash("sha256"), chunks: [], bytes: entry.bytes });
		}
	}

	for (let i = 1; i < input.workFileRecords.length; i += 1) {
		const rec = input.workFileRecords[i] as StagedRecord;
		let chunk: WorkChunkPayload;
		try {
			chunk = parseWorkChunkPayload(
				parseStrictJsonObject(rec.plaintext.toString("utf8").trim(), `work-files#${rec.seq}`),
				`work-files#${rec.seq}`,
			);
		} catch (error) {
			return {
				ok: false,
				reason: `invalid work file chunk #${rec.seq}: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
		if (chunk.kind !== "file") {
			return { ok: false, reason: `work-files record #${rec.seq} must be a file chunk after manifest` };
		}
		const tracker = fileTrackers.get(chunk.entryIndex);
		if (tracker === undefined) {
			return {
				ok: false,
				reason: `work-files chunk #${rec.seq} references non-file or out-of-range entryIndex ${chunk.entryIndex}`,
			};
		}
		if (chunk.offset !== tracker.offset) {
			return {
				ok: false,
				reason: `work-files chunk #${rec.seq} offset ${chunk.offset} disagrees with expected ${tracker.offset}`,
			};
		}
		const decoded = Buffer.from(chunk.contentBase64, "base64");
		tracker.hash.update(decoded);
		tracker.offset += decoded.byteLength;
		if (tracker.offset > tracker.bytes) return { ok: false, reason: "file exceeds declared bytes" };
		tracker.chunks.push(decoded);
	}

	for (const [entryIndex, tracker] of fileTrackers.entries()) {
		const entry = manifest.entries[entryIndex];
		if (entry === undefined) continue;
		if (tracker.offset !== entry.bytes) {
			return {
				ok: false,
				reason: `work file entry[${entryIndex}] '${entry.path}' bytes ${tracker.offset} disagrees with manifest ${entry.bytes}`,
			};
		}
		const digest = tracker.offset === 0 ? EMPTY_SHA256_HEX : tracker.hash.digest("hex");
		if (digest !== entry.sha256) {
			return {
				ok: false,
				reason: `work file entry[${entryIndex}] '${entry.path}' sha256 disagrees with manifest`,
			};
		}
		work.filePayloads.set(entry.path, Buffer.concat(tracker.chunks, tracker.offset));
	}

	return { ok: true, work };
}

/**
 * Verify complete staged coverage against final metadata, authenticate MAC and
 * recomputed root digest, verify decrypted `WorkManifest` & chunk digests when
 * present, quarantine conflicting existing `stage/meta.json`, and atomically
 * persist `runs/<runId>/stage/meta.json`.
 */
export async function stageAndVerifyFinalMeta(
	input: StageAndVerifyFinalMetaInput,
): Promise<StageAndVerifyFinalMetaResult> {
	let parsed: FinalSpoolMeta;
	try {
		parsed = parseFinalSpoolMeta(input.meta, "finalMeta");
	} catch (error) {
		return {
			ok: false,
			conflict: false,
			reason: `malformed final metadata: ${error instanceof Error ? error.message : String(error)}`,
		};
	}

	const { delivery } = input;
	if (parsed.runId !== input.runId || parsed.runId !== delivery.runId) {
		return { ok: false, conflict: false, reason: "final metadata runId mismatch" };
	}
	if (parsed.deliveryId !== delivery.deliveryId) {
		return { ok: false, conflict: false, reason: "final metadata deliveryId mismatch" };
	}
	if (parsed.attempt !== delivery.attempt) {
		return { ok: false, conflict: false, reason: "final metadata attempt mismatch" };
	}
	if (parsed.specDigest !== delivery.specDigest) {
		return { ok: false, conflict: false, reason: "final metadata specDigest mismatch" };
	}
	if (parsed.receiptPublicKey !== delivery.receiptPublicKey) {
		return { ok: false, conflict: false, reason: "final metadata receiptPublicKey mismatch" };
	}
	if (!verifyMetaMac(input.keys.metaMac, parsed)) {
		return { ok: false, conflict: false, reason: "final metadata MAC verification failed" };
	}

	const recomputedRoot = computeRootDigest({
		deliveryId: parsed.deliveryId,
		runId: parsed.runId,
		attempt: parsed.attempt,
		specDigest: parsed.specDigest,
		exitCode: parsed.exitCode,
		finalBulkSeq: parsed.finalBulkSeq,
		finalControlSeq: parsed.finalControlSeq,
		lanes: parsed.lanes,
		work: parsed.work,
	});
	if (recomputedRoot !== parsed.rootDigest) {
		return { ok: false, conflict: false, reason: "recomputed rootDigest disagrees with final metadata" };
	}

	const reconstructed = await reconstructContiguousCursors(
		input.stateDir,
		input.runId,
		delivery.deliveryId,
		input.keys,
		input.fault,
	);
	if (reconstructed.corrupt !== null) {
		return {
			ok: false,
			conflict: false,
			reason: `corrupt staged record (${reconstructed.corrupt.lane}#${reconstructed.corrupt.seq}): ${reconstructed.corrupt.reason}`,
		};
	}

	if (!spansEqual(reconstructed.spans.bulk, parsed.lanes.bulk)) {
		return { ok: false, conflict: false, reason: "staged bulk span disagrees with final metadata" };
	}
	if (!spansEqual(reconstructed.spans.stderr, parsed.lanes.stderr)) {
		return { ok: false, conflict: false, reason: "staged stderr span disagrees with final metadata" };
	}
	if (!spansEqual(reconstructed.spans.inbox, parsed.lanes.inbox)) {
		return { ok: false, conflict: false, reason: "staged inbox span disagrees with final metadata" };
	}

	let work: VerifiedStageWork | null = null;
	if (parsed.lanes.work === null) {
		if (reconstructed.spans.workBundle.count !== 0 || reconstructed.spans.workFiles.count !== 0) {
			return { ok: false, conflict: false, reason: "staged work records exist when final metadata has no work lanes" };
		}
		if (delivery.work.policyRef !== null) {
			return { ok: false, conflict: false, reason: "expected work delivery under frozen work-return policy" };
		}
	} else {
		if (!spansEqual(reconstructed.spans.workBundle, parsed.lanes.work.bundle)) {
			return { ok: false, conflict: false, reason: "staged work.bundle span disagrees with final metadata" };
		}
		if (!spansEqual(reconstructed.spans.workFiles, parsed.lanes.work.files)) {
			return { ok: false, conflict: false, reason: "staged work-files span disagrees with final metadata" };
		}
		if (parsed.work === null)
			return { ok: false, conflict: false, reason: "final metadata missing work summary or work spans" };
		const workCheck = verifyWorkPayloadCoverage(reconstructed, delivery.deliveryId, parsed.work);
		if (!workCheck.ok) {
			return { ok: false, conflict: false, reason: workCheck.reason };
		}
		work = workCheck.work;
	}

	const paths = homeDeliveryPaths(input.stateDir, input.runId);
	const io = resolveHomeDeliveryIo(input.io);
	const canonicalMetaBytes = Buffer.from(`${canonicalDeliveryJson(parsed)}\n`, "utf8");

	if (existsSync(paths.finalMetaPath)) {
		const existingBytes = readOwnedRegularFileSync(paths.finalMetaPath, io);
		if (!existingBytes.equals(canonicalMetaBytes)) {
			const reason = "conflicting final metadata compared to previously staged stage/meta.json";
			writeStageConflictMarker({
				stateDir: input.stateDir,
				runId: input.runId,
				deliveryId: delivery.deliveryId,
				reason,
				detail: {
					existingSha256: sha256Hex(existingBytes),
					observedRoot: parsed.rootDigest,
				},
				io,
				...(input.fault !== undefined ? { fault: input.fault } : {}),
			});
			return { ok: false, conflict: true, reason };
		}
	} else {
		writeAtomicHomeFileSync(paths.finalMetaPath, canonicalMetaBytes, io, input.fault, "stage.verify");
	}

	return {
		ok: true,
		meta: parsed,
		rootDigest: recomputedRoot,
		work,
		reconstructed,
	};
}
