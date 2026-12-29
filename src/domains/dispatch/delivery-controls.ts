// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Durable encrypted home-side control decision log (`runs/<runId>/stage/controls.enc`)
 * for Single-Host SSH Recovery v1 (#41).
 *
 * Tracks `grant_request` and `hook_request` entries keyed by `(deliveryId, kind, requestId)`
 * with canonical request fingerprint and durable state transitions
 * (`pending -> executing -> answered`) so each control request executes at most
 * once. No per-answer acknowledgement crosses SSH: keep the answer replayable
 * for the entire delivery, even if a previous link accepted a write to stdin.
 */

import { lstatSync } from "node:fs";
import { canonicalJsonStrict } from "../../core/canonical-json.js";
import { sha256Hex } from "../../core/hash.js";
import { isRecord } from "../../core/type-guards.js";
import { DELIVERY_ID_RE, parseStrictJsonObject, SHA256_HEX_RE } from "../../lib/worker-wire/delivery-codec.js";
import {
	decryptHomeSidecar,
	encryptHomeSidecar,
	ensureOwnedPrivateDirSync,
	HOME_CONTROLS_PURPOSE,
	type HomeDeliveryOptions,
	homeDeliveryPaths,
	readHomeReceiptPrivateKeyPem,
	readOwnedRegularFileSync,
	resolveHomeDeliveryIo,
	writeAtomicHomeFileSync,
} from "./delivery-state.js";

const DELIVERY_CONTROL_KINDS = ["grant_request", "hook_request"] as const;
export type DeliveryControlKind = (typeof DELIVERY_CONTROL_KINDS)[number];

const DELIVERY_CONTROL_STATES = ["pending", "executing", "answered"] as const;
export type DeliveryControlEntryState = (typeof DELIVERY_CONTROL_STATES)[number];

export interface DeliveryControlEntry {
	deliveryId: string;
	kind: DeliveryControlKind;
	requestId: string;
	fingerprint: string;
	controlSeq: number;
	deadlineAtMs: number;
	policyId: string | null;
	state: DeliveryControlEntryState;
	decision: Record<string, unknown> | null;
	recordedAtMs: number;
	answeredAtMs: number | null;
}

interface DeliveryControlsLog {
	version: 1;
	runId: string;
	deliveryId: string;
	entries: DeliveryControlEntry[];
}

export type RecordControlRequestResult =
	| { action: "execute"; entry: DeliveryControlEntry }
	| { action: "reuse"; decision: Record<string, unknown>; entry: DeliveryControlEntry }
	| { action: "uncertain"; entry: DeliveryControlEntry; reason: string }
	| { action: "conflict"; reason: string };

export interface ControlLogContext {
	stateDir: string;
	runId: string;
	deliveryId: string;
	privateKeyPem?: string;
	opts?: HomeDeliveryOptions;
}

function assertExactKeys(record: Record<string, unknown>, allowed: ReadonlyArray<string>, source: string): void {
	for (const key of Object.keys(record)) {
		if (!allowed.includes(key)) throw new Error(`${source}.${key} is unknown`);
	}
}

function assertNonNegInt(value: unknown, source: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
		throw new Error(`${source} must be a non-negative safe integer`);
	}
	return value;
}

function parseControlEntry(value: unknown, source: string): DeliveryControlEntry {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(
		value,
		[
			"deliveryId",
			"kind",
			"requestId",
			"fingerprint",
			"controlSeq",
			"deadlineAtMs",
			"policyId",
			"state",
			"decision",
			"recordedAtMs",
			"answeredAtMs",
		],
		source,
	);
	if (typeof value.deliveryId !== "string" || !DELIVERY_ID_RE.test(value.deliveryId)) {
		throw new Error(`${source}.deliveryId is invalid`);
	}
	if (typeof value.kind !== "string" || !(DELIVERY_CONTROL_KINDS as ReadonlyArray<string>).includes(value.kind)) {
		throw new Error(`${source}.kind is invalid`);
	}
	if (typeof value.requestId !== "string" || value.requestId.length === 0 || value.requestId.length > 256) {
		throw new Error(`${source}.requestId is invalid`);
	}
	if (typeof value.fingerprint !== "string" || !SHA256_HEX_RE.test(value.fingerprint)) {
		throw new Error(`${source}.fingerprint must be a sha256 hex digest`);
	}
	const controlSeq = assertNonNegInt(value.controlSeq, `${source}.controlSeq`);
	const deadlineAtMs = assertNonNegInt(value.deadlineAtMs, `${source}.deadlineAtMs`);
	const policyId =
		value.policyId === null
			? null
			: typeof value.policyId === "string" && value.policyId.length > 0 && value.policyId.length <= 256
				? value.policyId
				: (() => {
						throw new Error(`${source}.policyId is invalid`);
					})();
	if (typeof value.state !== "string" || !(DELIVERY_CONTROL_STATES as ReadonlyArray<string>).includes(value.state)) {
		throw new Error(`${source}.state is invalid`);
	}
	const decision =
		value.decision === null
			? null
			: isRecord(value.decision)
				? structuredClone(value.decision)
				: (() => {
						throw new Error(`${source}.decision must be an object or null`);
					})();
	const recordedAtMs = assertNonNegInt(value.recordedAtMs, `${source}.recordedAtMs`);
	const answeredAtMs =
		value.answeredAtMs === null ? null : assertNonNegInt(value.answeredAtMs, `${source}.answeredAtMs`);
	if ((value.state === "answered") !== (decision !== null) || (value.state === "answered") !== (answeredAtMs !== null))
		throw new Error(`${source} has inconsistent answer state`);
	return {
		deliveryId: value.deliveryId,
		kind: value.kind as DeliveryControlKind,
		requestId: value.requestId,
		fingerprint: value.fingerprint,
		controlSeq,
		deadlineAtMs,
		policyId,
		state: value.state as DeliveryControlEntryState,
		decision,
		recordedAtMs,
		answeredAtMs,
	};
}

function parseControlsLog(raw: string, expectedRunId: string, expectedDeliveryId: string): DeliveryControlsLog {
	const parsed = parseStrictJsonObject(raw, "controls.enc");
	assertExactKeys(parsed, ["version", "runId", "deliveryId", "entries"], "controls.enc");
	if (parsed.version !== 1) throw new Error("controls.enc.version must be 1");
	if (parsed.runId !== expectedRunId) throw new Error("controls.enc.runId mismatch");
	if (parsed.deliveryId !== expectedDeliveryId) throw new Error("controls.enc.deliveryId mismatch");
	if (!Array.isArray(parsed.entries)) throw new Error("controls.enc.entries must be an array");
	const entries = parsed.entries.map((item, idx) => parseControlEntry(item, `controls.enc.entries[${idx}]`));
	return {
		version: 1,
		runId: expectedRunId,
		deliveryId: expectedDeliveryId,
		entries,
	};
}

function readControlsLog(ctx: ControlLogContext, replay = false): { log: DeliveryControlsLog; privateKeyPem: string } {
	if (!DELIVERY_ID_RE.test(ctx.deliveryId)) {
		throw new Error("delivery-controls: invalid deliveryId");
	}
	const paths = homeDeliveryPaths(ctx.stateDir, ctx.runId);
	const privateKeyPem = ctx.privateKeyPem ?? readHomeReceiptPrivateKeyPem(ctx.stateDir, ctx.runId);
	if (!lstatSync(paths.controlsPath, { throwIfNoEntry: false })) {
		return {
			log: { version: 1, runId: ctx.runId, deliveryId: ctx.deliveryId, entries: [] },
			privateKeyPem,
		};
	}
	const wrappedText = readOwnedRegularFileSync(
		paths.controlsPath,
		replay ? resolveHomeDeliveryIo(ctx.opts?.io) : undefined,
	).toString("utf8");
	const plain = decryptHomeSidecar({
		privateKeyPem,
		runId: ctx.runId,
		deliveryId: ctx.deliveryId,
		purpose: HOME_CONTROLS_PURPOSE,
		aadKind: "controls",
		wrappedText,
	}).toString("utf8");
	return {
		log: parseControlsLog(plain, ctx.runId, ctx.deliveryId),
		privateKeyPem,
	};
}

function writeControlsLog(
	ctx: ControlLogContext,
	privateKeyPem: string,
	log: DeliveryControlsLog,
	faultPrefix: string,
): void {
	const paths = homeDeliveryPaths(ctx.stateDir, ctx.runId);
	const io = resolveHomeDeliveryIo(ctx.opts?.io);
	ensureOwnedPrivateDirSync(paths.stageDir, io);
	const encrypted = encryptHomeSidecar({
		privateKeyPem,
		runId: ctx.runId,
		deliveryId: ctx.deliveryId,
		purpose: HOME_CONTROLS_PURPOSE,
		aadKind: "controls",
		plaintext: JSON.stringify(log),
	});
	writeAtomicHomeFileSync(paths.controlsPath, encrypted, io, ctx.opts?.fault, faultPrefix);
}

/** Deterministic SHA-256 fingerprint over a control request body (`json-sorted-v1`). */
function fingerprintControlRequest(requestBody: unknown): string {
	return sha256Hex(canonicalJsonStrict(requestBody));
}

function findEntryIndex(
	entries: ReadonlyArray<DeliveryControlEntry>,
	kind: DeliveryControlKind,
	requestId: string,
): number {
	return entries.findIndex((entry) => entry.kind === kind && entry.requestId === requestId);
}

/**
 * Record an incoming staged `grant_request` or `hook_request` durably before
 * evaluating any handler.
 *
 * - Fresh request -> persisted as `pending`, returns `{ action: "execute" }`.
 * - Identical duplicate already `answered` -> returns `{ action: "reuse", decision }` (no re-execution).
 * - Identical duplicate left in `executing` -> fails closed (`{ action: "uncertain" }`, never runs twice).
 * - Conflicting body for same `(deliveryId, kind, requestId)` -> fails closed (`{ action: "conflict" }`).
 */
export function recordDeliveryControlRequest(
	ctx: ControlLogContext & {
		kind: DeliveryControlKind;
		requestId: string;
		requestBody: unknown;
		controlSeq: number;
		deadlineAtMs: number;
		policyId?: string | null;
	},
): RecordControlRequestResult {
	if (!ctx.requestId || ctx.requestId.length > 256 || !Number.isSafeInteger(ctx.deadlineAtMs)) {
		return { action: "conflict", reason: "invalid control request identity or deadline" };
	}
	let fingerprint: string;
	try {
		fingerprint = fingerprintControlRequest(ctx.requestBody);
	} catch {
		return { action: "conflict", reason: "invalid control request body" };
	}
	const nowMs = Math.max(0, Math.floor(ctx.opts?.clock?.wallNowMs() ?? Date.now()));
	const { log, privateKeyPem } = readControlsLog(ctx);
	const index = findEntryIndex(log.entries, ctx.kind, ctx.requestId);

	if (index >= 0) {
		const existing = log.entries[index] as DeliveryControlEntry;
		if (existing.fingerprint !== fingerprint) {
			return {
				action: "conflict",
				reason: `conflicting ${ctx.kind} body for requestId '${ctx.requestId}'`,
			};
		}
		if (existing.state === "answered" && existing.decision !== null) {
			return {
				action: "reuse",
				decision: structuredClone(existing.decision),
				entry: structuredClone(existing),
			};
		}
		if (existing.state === "executing") {
			return {
				action: "uncertain",
				entry: structuredClone(existing),
				reason: `control ${ctx.kind} '${ctx.requestId}' started execution before crash without a durable answer`,
			};
		}
		return { action: "execute", entry: structuredClone(existing) };
	}

	const entry: DeliveryControlEntry = {
		deliveryId: ctx.deliveryId,
		kind: ctx.kind,
		requestId: ctx.requestId,
		fingerprint,
		controlSeq: ctx.controlSeq,
		deadlineAtMs: ctx.deadlineAtMs,
		policyId: ctx.policyId ?? null,
		state: "pending",
		decision: null,
		recordedAtMs: nowMs,
		answeredAtMs: null,
	};
	log.entries.push(entry);
	writeControlsLog(ctx, privateKeyPem, log, "control.intent");
	return { action: "execute", entry: structuredClone(entry) };
}

/** Durably mark a `pending` control entry as `executing` BEFORE invoking an effectful handler. */
export function markDeliveryControlExecuting(
	ctx: ControlLogContext & { kind: DeliveryControlKind; requestId: string },
): DeliveryControlEntry {
	const { log, privateKeyPem } = readControlsLog(ctx);
	const index = findEntryIndex(log.entries, ctx.kind, ctx.requestId);
	if (index < 0) {
		throw new Error(`control entry not found for ${ctx.kind} '${ctx.requestId}'`);
	}
	const current = log.entries[index] as DeliveryControlEntry;
	if (current.state !== "pending") {
		throw new Error(`cannot mark ${ctx.kind} '${ctx.requestId}' executing from state '${current.state}'`);
	}
	const updated: DeliveryControlEntry = { ...current, state: "executing" };
	log.entries[index] = updated;
	writeControlsLog(ctx, privateKeyPem, log, "control.effect");
	return structuredClone(updated);
}

/**
 * Durably record the exact `permission_decision` or `hook_result` payload BEFORE
 * sending it across SSH so reconnects resend the identical answer without
 * re-running the handler. A stale card or a competing answer cannot replace
 * the first recorded decision.
 */
export function recordDeliveryControlAnswer(
	ctx: ControlLogContext & {
		kind: DeliveryControlKind;
		requestId: string;
		decision: Record<string, unknown>;
	},
): DeliveryControlEntry | null {
	const nowMs = Math.max(0, Math.floor(ctx.opts?.clock?.wallNowMs() ?? Date.now()));
	const { log, privateKeyPem } = readControlsLog(ctx);
	const index = findEntryIndex(log.entries, ctx.kind, ctx.requestId);
	if (index < 0) return null;
	const current = log.entries[index] as DeliveryControlEntry;
	if (current.state === "answered") {
		return canonicalJsonStrict(current.decision) === canonicalJsonStrict(ctx.decision) ? structuredClone(current) : null;
	}
	const updated: DeliveryControlEntry = {
		...current,
		state: "answered",
		decision: structuredClone(ctx.decision),
		answeredAtMs: nowMs,
	};
	log.entries[index] = updated;
	writeControlsLog(ctx, privateKeyPem, log, "control.answer");
	return structuredClone(updated);
}

/** Re-establish the log's durability after an interrupted rename before replay. */
export function readDeliveryControlAnswers(ctx: ControlLogContext): Record<string, unknown>[] {
	const { log } = readControlsLog(ctx, true);
	return log.entries.flatMap((entry) => (entry.state === "answered" && entry.decision !== null ? [entry.decision] : []));
}
