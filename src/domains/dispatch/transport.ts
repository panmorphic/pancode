// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Worker transport ladder.
 *
 * One interface, one wire protocol: a WorkerSpec JSON line into the worker's
 * stdin, NDJSON events out of its stdout, stderr tail for diagnostics. The
 * `local` tier is today's subprocess fork; the `ssh` tier launches the same
 * worker entry on a remote host over an SSH-tunneled channel.
 *
 * Single-Host SSH Recovery v1 (#41) invariants:
 *   - One admitted worker, one immutable delivery (`deliveryId`), and one
 *     durable home owner (`runs/<runId>/recovery.claim`).
 *   - `delivery.json` (`prepared -> admitting`) is durably fsynced strictly
 *     BEFORE sending `admit` (0 model calls on pre-sync or attestation refusal).
 *   - Every incoming encrypted record is authenticated and staged durably
 *     before advancing cursors or forwarding to event/control consumers.
 *   - A disconnected SSH link is a lost transport, never a failed execution
 *     or deletion authority: NEVER sends `attach_ack`, NEVER deletes remote
 *     spools from `transport.ts`, and NEVER kills/relaunches on link loss.
 *   - Deletion authority belongs exclusively to `delivery.sendSignedReceipt()`
 *     after local verification, settlement, and disk-verified sealing.
 */

import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { AI_AGENT_NAME } from "../../core/agent-environment.js";
import { type RunCommandVectorOptions, runCommandVector } from "../../core/safe-exec.js";
import { shellJoin, shellQuote } from "../../core/shell-quote.js";
import { isRecord } from "../../core/type-guards.js";
import { pancodeStateDir } from "../../core/xdg.js";
import {
	type AttachHandshakeRequest,
	canonicalDeliveryJson,
	type DeliveryKeys,
	type DeliveryStatusResponse,
	deriveDeliveryKeys,
	type FinalSpoolMeta,
	generateReceiptKeyPair,
	maskDeliveryDiagnostics,
	parseDeliveryStatusResponse,
	parseReceiptConfirmedResponse,
	parseStrictJsonObject,
	type ReceiptConfirmedResponse,
	SHA256_HEX_RE,
	verifyReceiptConfirmMac,
	verifyStatusMac,
} from "../../lib/worker-wire/delivery-codec.js";
import { type WorkerAttestation, workerSpecDigest } from "../../lib/worker-wire/protocol.js";
import { validWorkerProcessId, type WorkerSpec } from "../../lib/worker-wire/spec-contract.js";
import {
	type DeliveryControlKind,
	markDeliveryControlExecuting,
	readDeliveryControlAnswers,
	recordDeliveryControlAnswer,
	recordDeliveryControlRequest,
} from "./delivery-controls.js";
import { deliverSignedHomeReceipt } from "./delivery-receipt.js";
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
	type HomeDeliveryHostSnapshot,
	type HomeDeliveryOptions,
	type HomeDeliveryRecord,
	type HomeRecoverySeed,
	homeDeliveryPaths,
	initializeHomeDelivery,
	readHomeDeliveryRecord,
	releaseDeliveryClaim,
	resolveHomeDeliveryIo,
	updateHomeDeliveryRecord,
	verifyDeliveryClaim,
	wrapHomeToken,
} from "./delivery-state.js";
import type { RemoteOrphanTarget } from "./orphan-recovery.js";
import {
	nextRemoteWorkerState,
	type RemoteWorkerEvent,
	type RemoteWorkerState,
	remoteEndFacts,
	SSH_ANSWER_BOUND_MS,
} from "./remote-worker-state.js";
import type { RunLimits } from "./run-limits.js";
import type { RunHostIdentity } from "./types.js";
import {
	type SpawnedWorker,
	type SpawnedWorkerDeliveryHandle,
	type SpawnedWorkerResult,
	type SshDeliverySpawnContext,
	spawnWorkerProcess,
	type VerifiedDeliverySnapshot,
	type WorkerProcessOptions,
} from "./worker-spawn.js";
import { buildWorkReturnPolicy } from "./worker-spec.js";

export type WorkerTransportKind = "local" | "ssh";

/**
 * What a placement hands a transport: every process option except the env,
 * which each transport owns. This is derived from WorkerProcessOptions rather
 * than restated, because a restated subset is how a placed worker's
 * ledger callback went missing.
 */
export type WorkerTransportSpawnOptions = Omit<WorkerProcessOptions, "env" | "admitClock">;

export interface WorkerTransport {
	readonly kind: WorkerTransportKind;
	readonly host: RunHostIdentity;
	spawn(spec: WorkerSpec, opts?: WorkerTransportSpawnOptions): SpawnedWorker;
}

/** Connection facts for one SSH-reachable fleet host. */
export interface SshHostEndpoint {
	id: string;
	host: string;
	user?: string;
	port?: number;
	identityFile?: string;
	/**
	 * Remote worker-entry invocation. Defaults to `pancode worker`, which requires
	 * a version-matched pancode on the remote PATH (the doctor fleet preflight
	 * verifies both).
	 */
	pancodeEntry?: string;
	pancodeVersionCommand?: string;
	/**
	 * Residency posture projected into the remote worker's connection lifecycle.
	 * Defaults to "observe": remote workers must never evict models resident on
	 * their host. "manage" is an explicit per-host opt-in.
	 */
	residency?: "observe" | "manage";
	connectTimeoutSec?: number;
	/**
	 * Operator-declared capability labels for this host, exported to the remote
	 * worker so its announcement attests the configured labels alongside the
	 * resource values it observes.
	 */
	labels?: ReadonlyArray<string>;
}

export interface SshTransportOptions {
	/** ssh client binary; contract tests substitute a fake shim. */
	sshBinary?: string;
	shutdownGraceMs?: number;
	/** Total reconnect budget after a post-announce SSH drop before returning (default 5 min). */
	reconnectBudgetMs?: number;
	/** Initial reconnect backoff delay in ms (default 1000 ms). */
	reconnectInitialDelayMs?: number;
	/** Maximum reconnect backoff delay in ms (default 30000 ms). */
	reconnectMaxDelayMs?: number;
	/** Override home state directory for isolated testing. Defaults to `pancodeStateDir()`. */
	stateDir?: string;
	/** Injectable IO, fault, and clock hooks for home delivery persistence. */
	deliveryOptions?: HomeDeliveryOptions;
	/** Optional preflight-pinned remote machine fingerprint checked before admission. */
	pinnedMachineFingerprint?: string | null;
	/** Optional preflight-pinned SSH host key fingerprint recorded in `delivery.json`. */
	pinnedHostKeyFingerprint?: string | null;
}

export const LOCAL_HOST_ID = "local";

export function localHostIdentity(): RunHostIdentity {
	return { id: LOCAL_HOST_ID, kind: "local" };
}

const DEFAULT_SSH_CONNECT_TIMEOUT_SEC = 10;
const DEFAULT_SSH_SERVER_ALIVE_INTERVAL_SEC = 15;
const DEFAULT_SSH_SERVER_ALIVE_COUNT_MAX = 3;
/**
 * Goes before the other arguments, since ssh keeps the first value of an option. ssh ends a silent link after
 * interval * (count + 1), 9 s here: a detachable worker's link must end before the heartbeat watchdog
 * (`DEFAULT_HEARTBEAT_SPEC`, 15 s) takes the silence for a dead worker, because a lost link reconnects and a dead
 * worker is stopped.
 */
const DETACHABLE_LINK_ALIVE = ["-o", "ServerAliveInterval=3", "-o", "ServerAliveCountMax=2"];
/** Well above the time a silent link takes to end, so a frame sent before that had arrived. */
const RESEND_WINDOW_MS = 30_000;
const DEFAULT_REMOTE_PANCODE_ENTRY = "pancode worker";
const DEFAULT_RECONNECT_BUDGET_MS = 5 * 60_000;
const DEFAULT_RECONNECT_INITIAL_DELAY_MS = 1_000;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 30_000;
const ATTACH_EXIT_REFUSED = 2;
const ATTACH_EXIT_CONFLICT = 3;
const ATTACH_EXIT_STALE = 75;
const ATTACH_EXIT_SPOOL_GONE = 76;
const ATTACH_EXIT_UNEXPECTED = 77;
const ATTACH_EXIT_EXPIRED = 78;
const ZERO_SHA256_HEX = "0".repeat(64);
const DEFAULT_FALLBACK_RUN_LIMITS: RunLimits = {
	version: 1,
	context: { workShare: 0.75, noteShare: 0.65 },
	time: { wallMs: 0, deadlineAt: 0, handbackAt: 0, responseMs: 0 },
	tools: { ceiling: 0 },
	retries: { max: 0 },
	refusals: 0,
	depth: 1,
};

function validDigestOrZero(digest: unknown): string {
	return typeof digest === "string" && SHA256_HEX_RE.test(digest) ? digest : ZERO_SHA256_HEX;
}

function remoteEnvAssignments(host: SshHostEndpoint): string {
	const labels = (host.labels ?? []).map((label) => label.trim()).filter((label) => label.length > 0);
	const labelAssignment = labels.length > 0 ? ` PANCODE_WORKER_LABELS=${shellQuote(labels.join(","))}` : "";
	return `AI_AGENT=${AI_AGENT_NAME} PANCODE_WORKER_PGID=$$${labelAssignment}`;
}

type ConnectionLifecycle = NonNullable<WorkerSpec["connection"]["lifecycle"]>;

function resolveSshConnectionLifecycle(
	residency: SshHostEndpoint["residency"],
	connectionLifecycle: WorkerSpec["connection"]["lifecycle"],
): ConnectionLifecycle {
	return connectionLifecycle === "user-managed" || residency !== "manage" ? "user-managed" : "pancode-managed";
}

function workerSpecForSshHost(
	host: SshHostEndpoint,
	spec: WorkerSpec,
	detach: NonNullable<WorkerSpec["detach"]>,
): WorkerSpec {
	// A dev-root owner token means nothing on another host's registry and must not leave this machine.
	const { devRootOwner: _local, ...portable } = spec;
	return {
		...portable,
		detach,
		connection: {
			...spec.connection,
			lifecycle: resolveSshConnectionLifecycle(host.residency, spec.connection.lifecycle),
		},
	};
}

function remoteWorkerEntry(host: SshHostEndpoint): string {
	return host.pancodeEntry?.trim() || DEFAULT_REMOTE_PANCODE_ENTRY;
}

function buildRemoteWorkerCommand(host: SshHostEndpoint, cwd: string): string {
	return `cd ${shellQuote(cwd)} && exec env ${remoteEnvAssignments(host)} ${remoteWorkerEntry(host)}`;
}

/** What a person types to run `argv` on this host, with the entry's own user, port and key. */
export function sshCommandText(host: SshHostEndpoint, argv: ReadonlyArray<string>, tty = false): string {
	const command = shellJoin(argv);
	const target = `${host.user !== undefined ? `${host.user}@` : ""}${host.host}`;
	return [
		shellJoin([
			"ssh",
			...(tty ? ["-t"] : []),
			...(host.port !== undefined ? ["-p", String(host.port)] : []),
			...(host.identityFile !== undefined ? ["-i", host.identityFile] : []),
			target,
		]),
		// This shell reads the line before the host's does, so a quoted word needs a second pair.
		command.includes("'") ? shellQuote(command) : command,
	].join(" ");
}

/** `tty` is for a tab a person looks at (`host-tab.ts`); every worker and control channel stays a byte pipe. */
export function buildSshArgs(host: SshHostEndpoint, remoteCommand: string, tty = false): string[] {
	if (host.host.length === 0 || /[\p{Cc}\s]/u.test(host.host)) {
		throw new Error("ssh endpoint host must be non-empty without control characters or whitespace");
	}
	const connectTimeout = host.connectTimeoutSec ?? DEFAULT_SSH_CONNECT_TIMEOUT_SEC;
	const args: string[] = [
		"-o",
		"BatchMode=yes",
		"-o",
		`ConnectTimeout=${connectTimeout}`,
		"-o",
		`ServerAliveInterval=${DEFAULT_SSH_SERVER_ALIVE_INTERVAL_SEC}`,
		"-o",
		`ServerAliveCountMax=${DEFAULT_SSH_SERVER_ALIVE_COUNT_MAX}`,
		tty ? "-t" : "-T",
	];
	if (host.port !== undefined) args.push("-p", String(host.port));
	if (host.identityFile) args.push("-i", host.identityFile);
	if (host.user) args.push("-l", host.user);
	args.push("--", host.host, remoteCommand);
	return args;
}

/**
 * For a link that must notice its own loss, and for a call that may follow one. With `ControlMaster` in the person's
 * ssh config, ssh is a client of a shared connection: it ignores its own ServerAlive settings, and a call made after
 * the loss waits on the lost connection. Every other short call has its own time limit and may share.
 */
export function buildOwnSshArgs(host: SshHostEndpoint, remoteCommand: string): string[] {
	const args = buildSshArgs(host, remoteCommand);
	// A silent loss of a shared connection is noticed late, as it was before PanCode had a connection of its own.
	return sharedLoginHosts.has(loginKey(host)) ? args : ["-o", "ControlPath=none", ...args];
}

/** Hosts that refused PanCode a login, as one behind a second factor does, but serve it over the person's connection. */
const sharedLoginHosts = new Set<string>();

function loginKey(host: SshHostEndpoint): string {
	return JSON.stringify([host.user, host.host, host.port, host.identityFile]);
}

/** ssh's own words before it runs anything on the host, so the refused call can be repeated. */
export function isRefusedLogin(exitCode: number | null, stderr = ""): boolean {
	return exitCode === 255 && stderr.includes(": Permission denied (");
}

/**
 * After a refused login: whether the person has a shared connection to this host open, which then serves it for the
 * life of this process. ssh answers that on this machine, so asking logs in nowhere.
 */
export async function sharedLoginOpen(host: SshHostEndpoint, sshBinary = "ssh"): Promise<boolean> {
	const open = await runCommandVector(sshBinary, ["-O", "check", ...buildSshArgs(host, "")], {
		timeoutMs: SSH_ANSWER_BOUND_MS,
		baseEnv: process.env,
	}).then(
		(check) => check.exitCode === 0,
		() => false,
	);
	if (open) sharedLoginHosts.add(loginKey(host));
	return open;
}

/** Make a call that builds its arguments with {@link buildOwnSshArgs}, once more if only the shared login serves it. */
export async function withSharedLogin<T extends { exitCode: number | null; stderr?: string; stderrTail?: string }>(
	host: SshHostEndpoint,
	sshBinary: string,
	call: () => Promise<T>,
): Promise<T> {
	const own = !sharedLoginHosts.has(loginKey(host));
	const result = await call();
	const refused = own && isRefusedLogin(result.exitCode, result.stderr ?? result.stderrTail);
	return refused && (await sharedLoginOpen(host, sshBinary)) ? call() : result;
}

/** One bounded call on a login of its own, with the person's environment, so that their ssh agent answers for it. */
export function runOwnSsh(
	host: SshHostEndpoint,
	sshBinary: string,
	remoteCommand: string,
	options: RunCommandVectorOptions,
) {
	return withSharedLogin(host, sshBinary, () =>
		runCommandVector(sshBinary, buildOwnSshArgs(host, remoteCommand), {
			timeoutMs: SSH_ANSWER_BOUND_MS,
			baseEnv: process.env,
			...options,
		}),
	);
}

function runSshControl(
	sshBinary: string,
	host: SshHostEndpoint,
	remoteCommand: string,
	label: string,
	input?: string,
): Promise<string | null> {
	return runOwnSsh(host, sshBinary, remoteCommand, {
		maxOutputBytes: 4096,
		killGraceMs: 200,
		...(input !== undefined ? { input } : {}),
	}).then(
		(result) =>
			result.exitCode === 0 && !result.timedOut && !result.cleanupIncomplete ? null : `${label} could not be completed`,
		() => `${label} channel could not be started`,
	);
}

const SAFE_CUSTOM_WORKER_ENTRY_RE = /^[A-Za-z0-9/._+@-]+(?: [A-Za-z0-9/._+@-]+)* worker$/u;
const SAFE_ABS_WORKER_ENTRY_RE = /^\/[A-Za-z0-9/._+@-]+ worker$/u;

function workerIdentityCheck(entry: string): string {
	const checks = [`case "$cmd" in *pancode-worker*|*pancode*worker*|*worker/entry.*) ok=1 ;; esac`];
	if (SAFE_CUSTOM_WORKER_ENTRY_RE.test(entry)) {
		checks.push(`[ "$cmd" = ${shellQuote(entry)} ] && ok=1`);
		const absEntry = SAFE_ABS_WORKER_ENTRY_RE.test(entry)
			? entry
			: entry.startsWith("node ") && SAFE_ABS_WORKER_ENTRY_RE.test(entry.slice(5))
				? entry.slice(5)
				: null;
		if (absEntry !== null) {
			checks.push(`case "\${cmd%% *}" in node|/*/node) [ "\${cmd#* }" = ${shellQuote(absEntry)} ] && ok=1 ;; esac`);
		}
	}
	return `ok=0; ${checks.join("; ")}; [ "$ok" -eq 1 ] || refuse`;
}

/** Terminate a remote worker process group over SSH (TERM with bounded grace, then KILL). Returns null on verified exit. */
export function killRemoteWorkerGroup(
	host: SshHostEndpoint,
	pid: number | null,
	processGroupId: number | null,
	sshBinary = "ssh",
	attestedHost?: string,
): Promise<string | null> {
	if (
		(processGroupId !== null && validWorkerProcessId(processGroupId) === null) ||
		(pid !== null && validWorkerProcessId(pid) === null)
	) {
		return Promise.resolve("remote worker cleanup refused: invalid remote pid or process group");
	}
	const target = processGroupId !== null ? -processGroupId : pid;
	if (target === null) return Promise.resolve(null);
	const checkPid = pid ?? processGroupId;
	const script = [
		// A worker that ends by itself while this runs is gone, not refused; the pause lets its parent reap it.
		`refuse() { sleep 1; kill -0 ${target} 2>/dev/null || exit 0; exit 1; }`,
		// An address may lead to another machine than the worker's, and there the process is always missing.
		...(attestedHost === undefined ? [] : [`[ "$(uname -n)" = ${shellQuote(attestedHost)} ] || exit 1`]),
		`kill -0 ${target} 2>/dev/null || exit 0`,
		`cmd=$(tr '\\0' ' ' 2>/dev/null </proc/${checkPid}/cmdline || ps -ww -p ${checkPid} -o args= 2>/dev/null) || refuse`,
		`cmd=\${cmd#"\${cmd%%[! ]*}"}; cmd=\${cmd%"\${cmd##*[! ]}"}`,
		workerIdentityCheck(remoteWorkerEntry(host)),
		// pgrep answers 1 for no commands; any other failure leaves them unknown.
		`kids=$(pgrep -P ${checkPid} 2>/dev/null); [ $? -le 1 ] || kids=unknown`,
		`kill -TERM ${target} 2>/dev/null || refuse`,
		`for attempt in 1 2 3; do kill -0 ${target} 2>/dev/null || exit 0; sleep 1; done`,
		// A worker that ignored TERM did not end its commands either, and each of them leads its own group.
		`kill -KILL ${target} 2>/dev/null; [ "$kids" != unknown ] || exit 1`,
		`for kid in $kids; do kill -KILL -$kid 2>/dev/null; done; sleep 1`,
		`for kid in $kids; do kill -0 -$kid 2>/dev/null && exit 1; done; kill -0 ${target} 2>/dev/null && exit 1; exit 0`,
	].join("; ");
	// sshd hands the command to the login shell, and zsh does not split `$kids`.
	return runSshControl(sshBinary, host, `exec sh -c ${shellQuote(script)}`, "remote worker cleanup");
}

/** Reap an abandoned legacy remote SSH worker through `pancode worker --reap` (refuses v1 deliveries). */
export function reapRemoteOrphan(
	host: SshHostEndpoint,
	orphan: RemoteOrphanTarget,
	sshBinary = "ssh",
): Promise<string | null> {
	const input = `${JSON.stringify({ type: "reap", runId: orphan.runId, pid: orphan.pid, processGroupId: orphan.processGroupId })}\n`;
	return runSshControl(sshBinary, host, `exec ${remoteWorkerEntry(host)} --reap`, "remote orphan reap", input);
}

async function invokeSshAttachSingleResponse(
	host: SshHostEndpoint,
	request: Extract<AttachHandshakeRequest, { type: "receipt" | "status" }>,
	sshBinary: string,
	label: string,
): Promise<Record<string, unknown>> {
	const result = await runOwnSsh(host, sshBinary, `exec ${remoteWorkerEntry(host)} --attach`, {
		input: `${canonicalDeliveryJson(request)}\n`,
		maxOutputBytes: 16 * 1024,
		killGraceMs: 200,
	});
	if (result.timedOut) {
		throw new Error(`${label} timed out contacting pinned host '${host.id}'`);
	}
	if (result.cleanupIncomplete || result.exitCode !== 0) {
		const detail = maskDeliveryDiagnostics(result.stderr || `exit ${String(result.exitCode)}`, [request.token]);
		throw new Error(`${label} failed on host '${host.id}': ${detail}`);
	}
	const lines = result.stdout
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	if (lines.length !== 1) {
		throw new Error(`${label} returned ${lines.length} NDJSON lines (expected 1)`);
	}
	return parseStrictJsonObject(lines[0] as string, label);
}

/**
 * Send one signed Ed25519 home receipt over pinned SSH via `exec <entry> --attach`
 * and verify the authenticated `receipt_confirmed` response MAC.
 */
export async function sendSshDeliveryReceipt(
	host: SshHostEndpoint,
	request: Extract<AttachHandshakeRequest, { type: "receipt" }>,
	sshBinary = "ssh",
): Promise<ReceiptConfirmedResponse> {
	const obj = await invokeSshAttachSingleResponse(host, request, sshBinary, "ssh delivery receipt");
	const confirmed = parseReceiptConfirmedResponse(obj, "receipt_confirmed");
	const keys = deriveDeliveryKeys(request.token, request.deliveryId);
	if (
		confirmed.deliveryId !== request.deliveryId ||
		confirmed.root !== request.receipt.root ||
		!verifyReceiptConfirmMac(keys.metaMac, confirmed)
	) {
		throw new Error("ssh delivery receipt confirmation failed MAC or identity verification");
	}
	return confirmed;
}

/**
 * Query authenticated delivery retention/completion status over pinned SSH via
 * `exec <entry> --attach` and verify the `delivery_status` response MAC.
 */
export async function querySshDeliveryStatus(
	host: SshHostEndpoint,
	request: Extract<AttachHandshakeRequest, { type: "status" }>,
	sshBinary = "ssh",
): Promise<DeliveryStatusResponse> {
	const obj = await invokeSshAttachSingleResponse(host, request, sshBinary, "ssh delivery status");
	const status = parseDeliveryStatusResponse(obj, "delivery_status");
	const keys = deriveDeliveryKeys(request.token, request.deliveryId);
	if (status.deliveryId !== request.deliveryId || !verifyStatusMac(keys.metaMac, status)) {
		throw new Error("ssh delivery status response failed MAC or identity verification");
	}
	return status;
}

interface ActiveDeliveryContext {
	readonly stateDir: string;
	readonly runId: string;
	readonly deliveryId: string;
	readonly attempt: number;
	readonly token: string;
	readonly privateKeyPem: string;
	readonly receiptPublicKey: string;
	readonly keys: DeliveryKeys;
	readonly sshSpec: WorkerSpec;
	readonly specDigest: string;
	readonly permitDigest: string;
	readonly envelopeDigest: string;
	readonly hostSnapshot: HomeDeliveryHostSnapshot;
	readonly claim: DeliveryClaimHandle;
	readonly deliveryOpts: HomeDeliveryOptions | undefined;
	readonly secretsToMask: ReadonlyArray<string>;
}

function prepareDetachableDelivery(input: {
	host: SshHostEndpoint;
	spec: WorkerSpec;
	runId: string;
	cwd: string;
	opts?: SshTransportOptions;
	deliveryContext?: SshDeliverySpawnContext;
	nowMs: number;
}): ActiveDeliveryContext {
	const { host, spec, runId, cwd, opts, deliveryContext, nowMs } = input;
	const helper = deliveryContext?.helper;
	if ((spec.helperResult === true) !== (helper !== undefined)) {
		throw new Error("SSH helper delivery requires the admitted host validation context");
	}
	const stateDir = opts?.stateDir ?? pancodeStateDir();
	const deliveryOpts = opts?.deliveryOptions;
	const deliveryId = randomBytes(16).toString("hex");
	const token = randomBytes(32).toString("hex");
	const { publicKeyBase64: receiptPublicKey, privateKeyPem } = generateReceiptKeyPair();
	const keys = deriveDeliveryKeys(token, deliveryId);
	const attempt = deliveryContext?.attempt ?? spec.escalation?.grant?.attempt ?? 0;

	const workReturn =
		deliveryContext?.workReturn ??
		(spec.taskWorktree !== undefined && spec.envelope?.write?.mode !== "none"
			? buildWorkReturnPolicy({
					taskWorktree: spec.taskWorktree,
					writeRoots: spec.envelope.write.roots,
					protectedPaths:
						deliveryContext?.protectedPaths ?? spec.protectedArtifactState?.artifacts.map((artifact) => artifact.path) ?? [],
				})
			: undefined);
	const taskWorktree = deliveryContext?.taskWorktree ?? spec.taskWorktree;

	const detach: NonNullable<WorkerSpec["detach"]> = {
		runId,
		deliveryId,
		token,
		receiptPublicKey,
		...(workReturn !== undefined ? { workReturn } : {}),
	};
	const sshSpec = workerSpecForSshHost(host, spec, detach);
	const specDigest = workerSpecDigest(sshSpec);

	const claimResult = acquireDeliveryClaim({
		stateDir,
		runId,
		deliveryId,
		...(deliveryOpts !== undefined ? { opts: deliveryOpts } : {}),
	});
	if (!claimResult.acquired) {
		throw new Error(`SSH delivery claim unavailable for run '${runId}' (${claimResult.reason})`);
	}
	const claim = claimResult.claim;

	const hostSnapshot: HomeDeliveryHostSnapshot = {
		id: host.id,
		address: host.host,
		port: host.port ?? null,
		user: host.user ?? null,
		identityFile: host.identityFile ?? null,
		pancodeEntry: remoteWorkerEntry(host),
		hostKeyFingerprint: opts?.pinnedHostKeyFingerprint ?? null,
		machineFingerprint: opts?.pinnedMachineFingerprint ?? deliveryContext?.pinnedMachineFingerprint ?? null,
		workerCommandId: remoteWorkerEntry(host),
	};

	const projectSnapshot = deliveryContext?.project ?? {
		id: taskWorktree?.runId ?? runId,
		root: taskWorktree?.root ?? cwd,
		kind: taskWorktree !== undefined ? "git-worktree" : "workspace",
		baseline: taskWorktree?.base ?? null,
	};
	const rawLimits = deliveryContext?.limits ?? spec.limits;
	const limits: RunLimits = rawLimits?.time !== undefined ? rawLimits : DEFAULT_FALLBACK_RUN_LIMITS;
	const deadlineMs =
		rawLimits?.time !== undefined && Number.isSafeInteger(rawLimits.time.deadlineAt) && rawLimits.time.deadlineAt >= 0
			? rawLimits.time.deadlineAt
			: null;
	const sessionId = deliveryContext?.sessionId ?? spec.telemetryContext?.sessionId ?? spec.sessionId ?? null;
	const agentId =
		deliveryContext?.agentId ?? (typeof spec.agentId === "string" && spec.agentId.length > 0 ? spec.agentId : "worker");
	const settingsFingerprint = validDigestOrZero(spec.settingsFingerprint);
	const permitDigest = validDigestOrZero(spec.permit?.digest);
	const envelopeDigest = validDigestOrZero(spec.envelope?.digest);

	const initialRecord: HomeDeliveryRecord = {
		version: 1,
		runId,
		deliveryId,
		attempt,
		sessionId,
		project: projectSnapshot,
		host: hostSnapshot,
		attestation: null,
		specDigest,
		limits,
		deadlineMs,
		cancelRequested: false,
		tokenRef: "token.enc",
		keyRef: "receipt-key.pem",
		receiptPublicKey,
		stageDir: "stage",
		bulkSeq: 0,
		controlSeq: 0,
		inboxSeq: 0,
		workSeq: 0,
		seedRef: "stage/seed.enc",
		finalMetaRef: null,
		rootDigest: null,
		work: {
			policyRef: workReturn !== undefined ? "stage/return.enc" : null,
			intentRef: null,
			state: workReturn !== undefined ? "awaiting" : "none",
			unaccountedWork: null,
			unreturnedCount: null,
		},
		phase: "prepared",
		settlementDigest: null,
		sealDigest: null,
		receipt: { state: "none", root: null, confirmedAtMs: null },
		reasonCode: null,
		revision: 1,
	};

	const seed: HomeRecoverySeed = {
		version: 1,
		runId,
		deliveryId,
		attempt,
		sessionId,
		agentId,
		role: deliveryContext?.executionRole ?? spec.role ?? null,
		requestOrigin: deliveryContext?.origin ?? null,
		connectionId: spec.connection.id,
		runtimeId: spec.runtimeId,
		wireModelId: spec.wireModelId,
		startedAt: new Date(nowMs).toISOString(),
		cwd,
		limits,
		deadlineMs,
		cancelRequested: false,
		resultContractKind: spec.resultContract?.kind ?? null,
		...(helper ? { helper } : {}),
		checkIds: [],
		baseline: projectSnapshot.baseline,
		parentRunId: spec.telemetryContext?.parentRunId ?? null,
		settingsFingerprint,
		permitDigest,
		envelopeDigest,
	};

	try {
		const priorRecord = readHomeDeliveryRecord(stateDir, runId);
		if (
			priorRecord !== null &&
			priorRecord.phase === "incomplete" &&
			priorRecord.rootDigest === null &&
			priorRecord.finalMetaRef === null &&
			priorRecord.receipt.state === "none"
		) {
			const paths = homeDeliveryPaths(stateDir, runId);
			const io = resolveHomeDeliveryIo(deliveryOpts?.io);
			try {
				io.unlinkSync(paths.receiptKeyPath);
				io.fsyncDirSync(paths.runDir);
			} catch (unlinkErr) {
				if ((unlinkErr as NodeJS.ErrnoException).code !== "ENOENT") throw unlinkErr;
			}
		}
		const wrappedToken = wrapHomeToken({
			privateKeyPem,
			runId,
			deliveryId,
			token,
		});
		initializeHomeDelivery({
			stateDir,
			privateKeyPem,
			wrappedToken,
			record: initialRecord,
			seed,
			...(workReturn !== undefined && taskWorktree !== undefined
				? {
						workReturn: {
							version: 1,
							runId,
							deliveryId,
							policy: workReturn,
							taskWorktree: {
								root: taskWorktree.root,
								runId: taskWorktree.runId,
								path: taskWorktree.path,
								branch: taskWorktree.branch,
								base: taskWorktree.base,
								ownerToken: taskWorktree.ownerToken,
							},
						},
					}
				: {}),
			...(deliveryOpts !== undefined ? { opts: deliveryOpts } : {}),
		});
	} catch (error) {
		releaseDeliveryClaim(claim, deliveryOpts);
		throw error;
	}

	return {
		stateDir,
		runId,
		deliveryId,
		attempt,
		token,
		privateKeyPem,
		receiptPublicKey,
		keys,
		sshSpec,
		specDigest,
		permitDigest,
		envelopeDigest,
		hostSnapshot,
		claim,
		deliveryOpts,
		secretsToMask: [token, privateKeyPem],
	};
}

function computeReconnectDelayWithJitter(baseDelayMs: number, maxDelayMs: number): number {
	const capped = Math.min(maxDelayMs, Math.max(50, baseDelayMs));
	const jitter = Math.floor(Math.random() * Math.min(500, Math.max(1, Math.floor(capped * 0.25))));
	return Math.min(maxDelayMs, capped + jitter);
}

function buildDeliveryHandle(input: {
	ctx: ActiveDeliveryContext;
	host: SshHostEndpoint;
	sshBinary: string;
	getVerified: () => VerifiedDeliverySnapshot | null;
	releaseClaimOnce: () => void;
}): SpawnedWorkerDeliveryHandle {
	const { ctx, host, sshBinary, getVerified, releaseClaimOnce } = input;
	return {
		runId: ctx.runId,
		deliveryId: ctx.deliveryId,
		stateDir: ctx.stateDir,
		host: ctx.hostSnapshot,
		claim: ctx.claim,
		sshBinary,
		getVerifiedMeta: () => getVerified(),
		sendSignedReceipt() {
			return deliverSignedHomeReceipt({
				stateDir: ctx.stateDir,
				runId: ctx.runId,
				helperKind: ctx.sshSpec.helperResult ? (ctx.sshSpec.resultContract?.kind ?? null) : null,
				claim: ctx.claim,
				sendReceipt: (frame) => sendSshDeliveryReceipt(host, frame, sshBinary),
				...(ctx.deliveryOpts !== undefined ? { opts: ctx.deliveryOpts } : {}),
			});
		},
		releaseClaim: releaseClaimOnce,
	};
}

interface DetachableRuntimeState {
	/** Persisted before the admit frame, so a worker that may work can always be stopped. */
	attestation: WorkerAttestation | null;
	remote: RemoteWorkerState;
	/** Moves `remote`; false when the event is refused. */
	move(event: RemoteWorkerEvent): boolean;
	/** Ends the worker on its host, not only the link to it; false when it is already ending. */
	stopRemote(by: "request" | "stale"): boolean;
	/** Settles once the host answered the stop. */
	hostAnswer: Promise<void> | null;
	/** What the current link may take along when it is lost. The next link sends it again; the worker drops repeats. */
	recentFrames: Array<{ readonly frame: unknown; readonly at: number }>;
	observedFinalMeta: FinalSpoolMeta | null;
	verifiedSnapshot: VerifiedDeliverySnapshot | null;
	stageConflictReason: string | null;
	stageIoFailure: string | null;
	failControl(error: unknown): false;
	bulkSeq: number;
	controlSeq: number;
	inboxSeq: number;
	workSeq: number;
	readonly sleepAbort: AbortController;
	readonly controlLogCtx: {
		stateDir: string;
		runId: string;
		deliveryId: string;
		privateKeyPem: string;
		opts?: HomeDeliveryOptions;
	};
	safeUpdateRecord(
		updater: (current: HomeDeliveryRecord) => HomeDeliveryRecord,
		faultPrefix?: string,
	): HomeDeliveryRecord | null;
	releaseClaimOnce(): void;
}

/** The home record's phase once this side stops receiving, with why. */
function closeDeliveryRecord(
	state: DetachableRuntimeState,
	phase: "conflict" | "expired" | "incomplete",
	reasonCode: string,
): void {
	state.safeUpdateRecord((current) => ({ ...current, phase, reasonCode }));
}

function createDeliveryRecordStager(
	ctx: ActiveDeliveryContext,
	state: DetachableRuntimeState,
	prior?: ReconstructedStage,
): NonNullable<WorkerProcessOptions["onDeliveryRecord"]> {
	const stage = createDeliveryStager({ claim: ctx.claim, keys: ctx.keys, ...ctx.deliveryOpts }, prior);
	return async (frame, consume) => {
		try {
			const staged = await stage(frame);
			if (staged.status === "conflict") {
				state.stageConflictReason = staged.reason;
				closeDeliveryRecord(state, "conflict", "conflict");
				throw new Error(staged.reason);
			}
			// After a failed sync the repaired log can be ahead of the live consumer.
			// Replay that suffix once, even when its bytes survived on disk.
			const cursor = frame.lane === "stderr" ? "controlSeq" : (`${frame.lane}Seq` as const);
			if (staged.seq === state[cursor] + 1) {
				state[cursor] = staged.seq;
				consume(staged.plaintext.toString("utf8"));
			}
		} catch (error) {
			const reason = maskDeliveryDiagnostics(error instanceof Error ? error.message : String(error), ctx.secretsToMask);
			if (isStageIoFailure(error)) {
				state.stageIoFailure ??= reason;
			} else if (state.stageConflictReason === null) {
				state.stageConflictReason = reason;
				closeDeliveryRecord(state, "incomplete", "stage_failed");
			}
			throw new Error(reason);
		}
	};
}

async function verifyAndPersistFinalMeta(
	ctx: ActiveDeliveryContext,
	state: DetachableRuntimeState,
	meta: FinalSpoolMeta,
): Promise<{ verified: boolean; conflict: boolean; reason?: string }> {
	let result: Awaited<ReturnType<typeof stageAndVerifyFinalMeta>>;
	try {
		const current = readHomeDeliveryRecord(ctx.stateDir, ctx.runId);
		if (current === null) return { verified: false, conflict: false, reason: "delivery.json missing" };
		result = await stageAndVerifyFinalMeta({
			stateDir: ctx.stateDir,
			runId: ctx.runId,
			delivery: current,
			keys: ctx.keys,
			meta,
			...ctx.deliveryOpts,
		});
	} catch (error) {
		state.stageIoFailure = maskDeliveryDiagnostics(
			error instanceof Error ? error.message : String(error),
			ctx.secretsToMask,
		);
		return { verified: false, conflict: false };
	}
	if (!result.ok) {
		if (result.conflict) {
			state.stageConflictReason = result.reason;
			closeDeliveryRecord(state, "conflict", "conflict");
		}
		return { verified: false, conflict: result.conflict, reason: result.reason };
	}
	state.verifiedSnapshot = {
		meta: result.meta,
		rootDigest: result.rootDigest,
		work: result.work,
	};
	state.bulkSeq = result.reconstructed.bulkSeq;
	state.controlSeq = result.reconstructed.controlSeq;
	state.inboxSeq = result.reconstructed.inboxSeq;
	state.workSeq = result.reconstructed.workSeq;

	state.safeUpdateRecord((record) => ({
		...record,
		phase: "verified",
		bulkSeq: result.reconstructed.bulkSeq,
		controlSeq: result.reconstructed.controlSeq,
		inboxSeq: result.reconstructed.inboxSeq,
		workSeq: result.reconstructed.workSeq,
		finalMetaRef: "stage/meta.json",
		rootDigest: result.rootDigest,
		work: {
			...record.work,
			state: result.work !== null ? "staged" : "none",
			unaccountedWork: result.work?.manifest.unaccountedWork ?? (record.work.policyRef === null ? false : null),
			unreturnedCount: result.work?.manifest.unreturned.length ?? (record.work.policyRef === null ? 0 : null),
		},
	}));
	return { verified: true, conflict: false };
}

function wrapDetachControlCallbacks(input: {
	state: DetachableRuntimeState;
	spawnOpts: WorkerTransportSpawnOptions | undefined;
	nowFn: () => number;
	sendFrame: () => (value: unknown) => boolean;
}): Pick<WorkerProcessOptions, "onGrantRequest" | "onHookRequest" | "onOperatorAsk"> {
	const { state, spawnOpts, nowFn, sendFrame } = input;
	const begin = (kind: DeliveryControlKind, requestId: string, requestBody: unknown, timeoutMs: number, seq: number) => {
		const control = { ...state.controlLogCtx, kind, requestId };
		let recorded: ReturnType<typeof recordDeliveryControlRequest>;
		try {
			recorded = recordDeliveryControlRequest({
				...control,
				requestBody,
				controlSeq: seq,
				deadlineAtMs: Math.max(0, Math.floor(nowFn() + timeoutMs)),
			});
			if (recorded.action === "execute") markDeliveryControlExecuting(control);
		} catch (error) {
			return state.failControl(error);
		}
		if (recorded.action === "reuse") sendFrame()(recorded.decision);
		return recorded.action === "execute";
	};
	return {
		...(spawnOpts?.onGrantRequest
			? {
					onGrantRequest(request) {
						if (begin("grant_request", request.requestId, request, request.timeoutMs, state.controlSeq))
							spawnOpts.onGrantRequest?.(request);
					},
				}
			: {
					onOperatorAsk(requestId, payload) {
						return begin(
							"grant_request",
							requestId,
							payload,
							typeof payload.timeoutMs === "number" ? payload.timeoutMs : 60_000,
							state.bulkSeq,
						);
					},
				}),
		...(spawnOpts?.onHookRequest
			? {
					onHookRequest(request) {
						if (begin("hook_request", request.requestId, request, 60_000, state.bulkSeq)) spawnOpts.onHookRequest?.(request);
					},
				}
			: {}),
	};
}

function createPreAdmitBarrier(
	ctx: ActiveDeliveryContext,
	state: DetachableRuntimeState,
	callerOnBeforeAdmit: WorkerProcessOptions["onBeforeAdmit"],
	getPrimaryWorker: () => SpawnedWorker,
): NonNullable<WorkerProcessOptions["onBeforeAdmit"]> {
	return async (attestation) => {
		if (!verifyDeliveryClaim(ctx.claim)) {
			return { ok: false as const, reason: "home delivery claim lost before admission" };
		}
		const pinnedMachine = ctx.hostSnapshot.machineFingerprint;
		if (pinnedMachine !== null && attestation.machine !== undefined && attestation.machine !== pinnedMachine) {
			return {
				ok: false as const,
				reason: `attested machine '${attestation.machine}' disagrees with pinned host '${pinnedMachine}'`,
			};
		}
		if (callerOnBeforeAdmit !== undefined) {
			const callerVerdict = await callerOnBeforeAdmit(attestation);
			if (callerVerdict === false) return { ok: false as const, reason: "caller pre-admission barrier refused" };
			if (typeof callerVerdict === "object" && callerVerdict !== null && callerVerdict.ok === false) {
				return callerVerdict;
			}
		}
		if (state.remote.phase !== "launching") return { ok: false as const, reason: "the run was stopped" };
		// Durably persist attested identity and `phase: "admitting"` STRICTLY BEFORE sending `admit`.
		try {
			updateHomeDeliveryRecord(
				ctx.stateDir,
				ctx.runId,
				(current) => ({
					...current,
					phase: "admitting",
					host: {
						...current.host,
						machineFingerprint: current.host.machineFingerprint ?? attestation.machine ?? null,
					},
					attestation: {
						protocolVersion: 5,
						specVersion: 13,
						pid: attestation.pid,
						processGroupId: attestation.processGroupId,
						hostname: attestation.host,
						machineFingerprint: attestation.machine ?? null,
						settingsFingerprint: validDigestOrZero(attestation.settingsFingerprint),
						permitDigest: ctx.permitDigest,
						envelopeDigest: ctx.envelopeDigest,
					},
				}),
				ctx.deliveryOpts,
				"delivery.sync",
			);
		} catch (error) {
			return {
				ok: false as const,
				reason: maskDeliveryDiagnostics(error instanceof Error ? error.message : String(error), ctx.secretsToMask),
			};
		}
		state.attestation = attestation;
		state.move({ type: "admitted", channel: getPrimaryWorker() });
		ctx.deliveryOpts?.fault?.("announce.validated", { runId: ctx.runId, deliveryId: ctx.deliveryId });
		return { ok: true as const, deliveryId: ctx.deliveryId, attempt: ctx.attempt };
	};
}

function sendRemembered(state: DetachableRuntimeState, link: SpawnedWorker, frame: unknown): boolean {
	if (link.send?.(frame) !== true) return false;
	const at = performance.now();
	state.recentFrames = [...state.recentFrames.filter((sent) => at - sent.at < RESEND_WINDOW_MS), { frame, at }];
	return true;
}

function createDetachableSendFn(
	state: DetachableRuntimeState,
	getPrimaryWorker: () => SpawnedWorker,
): (value: unknown) => boolean {
	return (value: unknown): boolean => {
		const { remote } = state;
		if (remote.phase === "stopping" || remote.phase === "settled") return false;
		if (isRecord(value) && (value.type === "permission_decision" || value.type === "hook_result")) {
			if (typeof value.requestId !== "string" || !value.requestId) return false;
			let answer: ReturnType<typeof recordDeliveryControlAnswer>;
			try {
				answer = recordDeliveryControlAnswer({
					...state.controlLogCtx,
					kind: value.type === "permission_decision" ? "grant_request" : "hook_request",
					requestId: value.requestId,
					decision: value,
				});
			} catch (error) {
				return state.failControl(error);
			}
			if (answer === null) return false;
			// Acceptance is durable. If stdin closed before link-lost, attach replays this same answer.
			if (remote.phase === "live") remote.channel.send?.(answer.decision);
			return true;
		}
		if (remote.phase === "reconnecting") return state.move({ type: "hold", frame: value });
		return sendRemembered(state, remote.phase === "live" ? remote.channel : getPrimaryWorker(), value);
	};
}

interface ReconnectLoopResult {
	confirmedResult: SpawnedWorkerResult | null;
	lastAttachErr: string;
	failedAttach: SpawnedWorkerResult | undefined;
	terminalPhaseReason: string | null;
}

async function runDetachableReconnectLoop(input: {
	host: SshHostEndpoint;
	sshBinary: string;
	ctx: ActiveDeliveryContext;
	state: DetachableRuntimeState;
	initialResult: SpawnedWorkerResult;
	baseSpawnOpts: WorkerProcessOptions;
	onChannelFailure: WorkerProcessOptions["onChannelFailure"];
	handoffEvents: (iter: AsyncIterable<unknown> | null) => void;
	nowFn: () => number;
	monotonicNow: () => number;
	reconnectBudgetMs: number;
	reconnectInitialDelayMs: number;
	reconnectMaxDelayMs: number;
	runDeadlineAt: number;
}): Promise<ReconnectLoopResult> {
	const {
		host,
		sshBinary,
		ctx,
		state,
		initialResult,
		baseSpawnOpts,
		onChannelFailure,
		handoffEvents,
		nowFn,
		monotonicNow,
		reconnectBudgetMs,
		reconnectInitialDelayMs,
		reconnectMaxDelayMs,
		runDeadlineAt,
	} = input;

	let confirmedResult: SpawnedWorkerResult | null = null;
	let lastAttachErr = "";
	let failedAttach: SpawnedWorkerResult | undefined;
	let terminalPhaseReason: string | null = state.stageConflictReason;
	const pinnedAttestation = state.attestation;
	const reconnecting = (): boolean => state.remote.phase === "reconnecting";

	if (state.stageConflictReason !== null || pinnedAttestation === null || !state.move({ type: "link-lost" })) {
		return { confirmedResult, lastAttachErr, failedAttach, terminalPhaseReason };
	}

	state.safeUpdateRecord((current) => ({
		...current,
		phase: "reconnecting",
		bulkSeq: state.bulkSeq,
		controlSeq: state.controlSeq,
		inboxSeq: state.inboxSeq,
		workSeq: state.workSeq,
	}));

	let budgetDeadline: number | null = null;
	let delayMs = reconnectInitialDelayMs;
	let unresolved = state.stageIoFailure;

	for (let attemptIdx = 0; reconnecting() && state.stageConflictReason === null; attemptIdx += 1) {
		if (attemptIdx > 0) {
			if (budgetDeadline !== null && monotonicNow() >= budgetDeadline) break;
			const waitMs =
				budgetDeadline === null
					? computeReconnectDelayWithJitter(delayMs, reconnectMaxDelayMs)
					: Math.min(
							computeReconnectDelayWithJitter(delayMs, reconnectMaxDelayMs),
							Math.max(0, budgetDeadline - monotonicNow()),
						);
			if (waitMs > 0) {
				await sleep(waitMs, undefined, { signal: state.sleepAbort.signal }).catch(() => undefined);
			}
			if (!reconnecting()) break;
		}

		let before: ReconstructedStage;
		try {
			if (state.stageIoFailure !== null) {
				unresolved = state.stageIoFailure;
				budgetDeadline ??= monotonicNow() + reconnectBudgetMs;
				if ((await recoverStageLog(ctx.claim)) === "lost") break;
				state.stageIoFailure = null;
				state.observedFinalMeta = null;
			}
			before = await reconstructContiguousCursors(
				ctx.stateDir,
				ctx.runId,
				ctx.deliveryId,
				ctx.keys,
				ctx.deliveryOpts?.fault,
			);
		} catch (error) {
			lastAttachErr = maskDeliveryDiagnostics(String(error), ctx.secretsToMask);
			if (!isStageIoFailure(error)) {
				state.stageConflictReason = lastAttachErr;
				break;
			}
			state.stageIoFailure = lastAttachErr;
			budgetDeadline ??= monotonicNow() + reconnectBudgetMs;
			delayMs = Math.min(reconnectMaxDelayMs, delayMs * 2);
			continue;
		}
		if (!reconnecting()) break;
		if (before.corrupt !== null) {
			state.stageConflictReason = `corrupt local stage (${before.corrupt.lane}#${before.corrupt.seq}): ${before.corrupt.reason}`;
			closeDeliveryRecord(state, "conflict", "conflict");
			break;
		}

		const attachWorker = spawnWorkerProcess(
			sshBinary,
			[...DETACHABLE_LINK_ALIVE, ...buildOwnSshArgs(host, `exec ${remoteWorkerEntry(host)} --attach`)],
			ctx.sshSpec,
			{
				...baseSpawnOpts,
				announceDeadlineMs: Math.min(SSH_ANSWER_BOUND_MS, reconnectBudgetMs),
				attachHandshake: {
					initialFrame: {
						type: "attach",
						runId: ctx.runId,
						deliveryId: ctx.deliveryId,
						token: ctx.token,
						fromSeq: state.bulkSeq,
						fromControlSeq: state.controlSeq,
					},
					attestation: pinnedAttestation,
				},
				onDeliveryRecord: createDeliveryRecordStager(ctx, state, before),
				onDetachFinalMeta: (meta) => {
					state.observedFinalMeta = meta;
				},
				...(onChannelFailure !== undefined ? { onChannelFailure } : {}),
				onFrame: () => {
					const held = state.remote.phase === "reconnecting" ? state.remote.held : [];
					if (!state.move({ type: "attached" })) return;
					try {
						for (const answer of readDeliveryControlAnswers(state.controlLogCtx)) attachWorker.send?.(answer);
					} catch (error) {
						state.failControl(error);
						return;
					}
					const lost = state.recentFrames.map((sent) => sent.frame);
					state.recentFrames = [];
					for (const frame of [...lost, ...held]) sendRemembered(state, attachWorker, frame);
				},
			},
		);
		state.move({ type: "dialing", channel: attachWorker });
		handoffEvents(attachWorker.events);
		const reattached = await attachWorker.promise;
		state.move({ type: "link-lost" });
		if (reattached.stderrTail) {
			lastAttachErr = maskDeliveryDiagnostics(reattached.stderrTail, ctx.secretsToMask);
		}

		// Read before the stop check: a result that arrived in full stands, whatever was asked since.
		if (state.observedFinalMeta !== null && state.stageConflictReason === null && state.stageIoFailure === null) {
			const check = await verifyAndPersistFinalMeta(ctx, state, state.observedFinalMeta);
			if (check.verified && state.verifiedSnapshot !== null) {
				const { evidenceIncomplete: _ei, channelFailure: _cf, ...kept } = reattached;
				const combinedStderr = [initialResult.stderrTail, lastAttachErr].filter(Boolean).join("\n");
				confirmedResult = {
					...kept,
					exitCode: state.verifiedSnapshot.meta.exitCode,
					signal: null,
					...(combinedStderr ? { stderrTail: combinedStderr } : {}),
				};
				break;
			}
			if (check.conflict) {
				state.move({ type: "ended", fate: "finished" });
				terminalPhaseReason = check.reason ?? "staged delivery conflict";
				break;
			}
		}
		if (!reconnecting()) break;
		if (state.stageIoFailure !== null) {
			delayMs = Math.min(reconnectMaxDelayMs, delayMs * 2);
			continue;
		}

		failedAttach = reattached;
		if (reattached.exitCode === ATTACH_EXIT_STALE) {
			state.stopRemote("stale");
			terminalPhaseReason = "detached remote worker heartbeat stale";
			closeDeliveryRecord(state, "incomplete", "stale_worker");
			break;
		}
		if (reattached.exitCode === ATTACH_EXIT_UNEXPECTED) {
			state.move({ type: "ended", fate: "dead" });
			terminalPhaseReason = `host '${host.id}' found its worker dead before it finished; remote spool retained`;
			closeDeliveryRecord(state, "incomplete", "worker_exited_unexpectedly");
			break;
		}
		if (reattached.exitCode === ATTACH_EXIT_EXPIRED) {
			state.move({ type: "ended", fate: "dead" });
			terminalPhaseReason = "remote delivery retention expired";
			closeDeliveryRecord(state, "expired", "ttl_elapsed");
			break;
		}
		if (reattached.exitCode === ATTACH_EXIT_CONFLICT) {
			terminalPhaseReason = "remote delivery quarantined due to conflict";
			closeDeliveryRecord(state, "conflict", "conflict");
			break;
		}
		if (reattached.exitCode === ATTACH_EXIT_REFUSED || reattached.exitCode === ATTACH_EXIT_SPOOL_GONE) {
			let remoteState: DeliveryStatusResponse | null = null;
			try {
				remoteState = await querySshDeliveryStatus(
					host,
					{ type: "status", runId: ctx.runId, deliveryId: ctx.deliveryId, token: ctx.token },
					sshBinary,
				);
			} catch {
				remoteState = null;
			}
			if (remoteState?.state === "expired") {
				state.move({ type: "ended", fate: "dead" });
				terminalPhaseReason = "remote delivery retention expired";
				closeDeliveryRecord(state, "expired", "ttl_elapsed");
				break;
			}
			if (remoteState === null && before.totalStagedBytes === 0 && attemptIdx < 2) {
				delayMs = Math.min(reconnectMaxDelayMs, delayMs * 2);
				continue;
			}
			terminalPhaseReason = "remote spool refused or unavailable";
			closeDeliveryRecord(state, "incomplete", "remote_spool_unavailable");
			break;
		}

		const madeProgress =
			state.bulkSeq > before.bulkSeq ||
			state.controlSeq > before.controlSeq ||
			state.inboxSeq > before.inboxSeq ||
			state.workSeq > before.workSeq;
		if (madeProgress) {
			budgetDeadline = null;
			delayMs = reconnectInitialDelayMs;
		} else {
			if (budgetDeadline === null) {
				const remainingRunMs =
					Number.isSafeInteger(runDeadlineAt) && runDeadlineAt > nowFn()
						? Math.max(reconnectBudgetMs, runDeadlineAt - nowFn())
						: reconnectBudgetMs;
				budgetDeadline = monotonicNow() + Math.min(reconnectBudgetMs, remainingRunMs);
			}
			delayMs = Math.min(reconnectMaxDelayMs, delayMs * 2);
		}
		state.safeUpdateRecord((current) => ({
			...current,
			phase: "reconnecting",
			bulkSeq: state.bulkSeq,
			controlSeq: state.controlSeq,
			inboxSeq: state.inboxSeq,
			workSeq: state.workSeq,
		}));
	}

	if (!confirmedResult) state.stageIoFailure ??= unresolved;
	return { confirmedResult, lastAttachErr, failedAttach, terminalPhaseReason };
}

function spawnDetachableSshWorker(
	host: SshHostEndpoint,
	sshBinary: string,
	spec: WorkerSpec,
	runId: string,
	spawnOpts: WorkerTransportSpawnOptions | undefined,
	opts: SshTransportOptions | undefined,
): SpawnedWorker {
	const cwd = spawnOpts?.cwd ?? process.cwd();
	const nowFn = spawnOpts?.now ?? (() => opts?.deliveryOptions?.clock?.wallNowMs() ?? Date.now());
	const monotonicNow = spawnOpts?.monotonicNow ?? (() => performance.now());
	const reconnectBudgetMs = opts?.reconnectBudgetMs ?? DEFAULT_RECONNECT_BUDGET_MS;
	const reconnectInitialDelayMs = opts?.reconnectInitialDelayMs ?? DEFAULT_RECONNECT_INITIAL_DELAY_MS;
	const reconnectMaxDelayMs = opts?.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS;

	const ctx = prepareDetachableDelivery({
		host,
		spec,
		runId,
		cwd,
		...(opts !== undefined ? { opts } : {}),
		...(spawnOpts?.deliveryContext !== undefined ? { deliveryContext: spawnOpts.deliveryContext } : {}),
		nowMs: nowFn(),
	});

	let claimReleased = false;
	const releaseClaimOnce = (): void => {
		if (claimReleased) return;
		claimReleased = true;
		releaseDeliveryClaim(ctx.claim, ctx.deliveryOpts);
	};

	const state: DetachableRuntimeState = {
		attestation: null,
		remote: { phase: "launching" },
		move(event) {
			const previous = state.remote;
			state.remote = nextRemoteWorkerState(previous, event);
			return state.remote !== previous;
		},
		stopRemote(by) {
			if (!state.move({ type: "stop", by })) return false;
			if (state.attestation !== null) {
				const { pid, processGroupId, host: attestedHost } = state.attestation;
				state.hostAnswer = killRemoteWorkerGroup(host, pid, processGroupId, sshBinary, attestedHost).then((failure) => {
					state.move({ type: "host-answered", gone: failure === null });
				});
			}
			return true;
		},
		hostAnswer: null,
		recentFrames: [],
		observedFinalMeta: null,
		verifiedSnapshot: null,
		stageConflictReason: null,
		stageIoFailure: null,
		failControl(error) {
			const link =
				state.remote.phase === "live"
					? state.remote.channel
					: state.remote.phase === "reconnecting"
						? state.remote.dialing
						: null;
			state.stageIoFailure ??= `cannot persist or replay SSH control: ${maskDeliveryDiagnostics(String(error), ctx.secretsToMask)}`;
			if (state.stopRemote("request")) {
				state.sleepAbort.abort();
				link?.abort();
			}
			return false;
		},
		bulkSeq: 0,
		controlSeq: 0,
		inboxSeq: 0,
		workSeq: 0,
		sleepAbort: new AbortController(),
		controlLogCtx: {
			stateDir: ctx.stateDir,
			runId: ctx.runId,
			deliveryId: ctx.deliveryId,
			privateKeyPem: ctx.privateKeyPem,
			...(ctx.deliveryOpts !== undefined ? { opts: ctx.deliveryOpts } : {}),
		},
		safeUpdateRecord(updater, faultPrefix = "delivery.sync") {
			if (!verifyDeliveryClaim(ctx.claim)) return null;
			try {
				return updateHomeDeliveryRecord(ctx.stateDir, ctx.runId, updater, ctx.deliveryOpts, faultPrefix);
			} catch {
				return null;
			}
		},
		releaseClaimOnce,
	};

	let sendFrame: (value: unknown) => boolean = () => false;
	const wrappedControls = wrapDetachControlCallbacks({
		state,
		spawnOpts,
		nowFn,
		sendFrame: () => sendFrame,
	});

	const {
		cwd: _consumedCwd,
		deliveryContext: _consumedDeliveryContext,
		onAnnounce,
		onForcedKill: _ignoredForcedKill,
		onChannelFailure,
		onBeforeAdmit: callerOnBeforeAdmit,
		onGrantRequest: _wrappedGrant,
		onHookRequest: _wrappedHook,
		...forwarded
	} = spawnOpts ?? {};

	const baseSpawnOpts: WorkerProcessOptions = {
		...(opts?.shutdownGraceMs !== undefined ? { shutdownGraceMs: opts.shutdownGraceMs } : {}),
		...forwarded,
		...wrappedControls,
		env: process.env,
	};

	const launchArgs = [...DETACHABLE_LINK_ALIVE, ...buildOwnSshArgs(host, buildRemoteWorkerCommand(host, cwd))];
	const worker = spawnWorkerProcess(sshBinary, launchArgs, ctx.sshSpec, {
		...baseSpawnOpts,
		admitClock: nowFn,
		onDeliveryRecord: createDeliveryRecordStager(ctx, state),
		onDetachFinalMeta: (meta) => {
			state.observedFinalMeta = meta;
		},
		onBeforeAdmit: createPreAdmitBarrier(ctx, state, callerOnBeforeAdmit, () => worker),
		onAnnounce: (attestation) => {
			state.safeUpdateRecord((current) => {
				if (current.phase !== "admitting" && current.phase !== "prepared") return current;
				return { ...current, phase: "live" };
			});
			onAnnounce?.(attestation);
		},
		onForcedKill: () => {
			state.stopRemote("request");
		},
		onChannelFailure: (fact) => {
			onChannelFailure?.(fact);
		},
	});

	sendFrame = createDetachableSendFn(state, () => worker);

	const iterQueue: Array<AsyncIterable<unknown> | null> = [worker.events];
	let wakeIter: (() => void) | null = null;
	const handoffEvents = (iter: AsyncIterable<unknown> | null): void => {
		iterQueue.push(iter);
		wakeIter?.();
		wakeIter = null;
	};
	const splicedEvents: AsyncIterableIterator<unknown> = (async function* () {
		while (true) {
			if (iterQueue.length === 0) await new Promise<void>((r) => (wakeIter = r));
			const iter = iterQueue.shift() ?? null;
			if (iter === null) return;
			for await (const frame of iter) yield frame;
		}
	})();

	const settle = (event: RemoteWorkerEvent) => {
		state.move(event);
		handoffEvents(null);
		return remoteEndFacts(state.remote, host.id);
	};

	const promise = worker.promise.then(async (result): Promise<SpawnedWorkerResult> => {
		if (state.attestation === null) {
			const stopped = state.remote.phase === "stopping";
			const remoteEnd = settle({ type: "settle" });
			state.safeUpdateRecord((current) => ({ ...current, phase: "incomplete", reasonCode: "pre_admit_failed" }));
			state.releaseClaimOnce();
			const preStartFailure = !stopped && (result.exitCode === 255 || result.signal !== null);
			if (!preStartFailure) return { ...result, ...remoteEnd };
			const cause = result.signal !== null ? `ssh signal ${result.signal}` : "ssh exit 255";
			const note = `[worker] SSH connection to host '${host.id}' (${host.host}) failed before worker started (${cause})`;
			return {
				...result,
				exitCode: result.exitCode === 0 ? 1 : result.exitCode,
				channelFailure: result.channelFailure ?? "ssh_connect",
				stderrTail: [result.stderrTail, note].filter(Boolean).join("\n"),
			};
		}

		if (state.observedFinalMeta !== null && state.stageConflictReason === null && state.stageIoFailure === null) {
			const liveCheck = await verifyAndPersistFinalMeta(ctx, state, state.observedFinalMeta);
			if (liveCheck.verified && state.verifiedSnapshot !== null) {
				const { evidenceIncomplete: _ei, ...kept } = result;
				const remoteEnd = settle({ type: "ended", fate: "finished" });
				return { ...kept, ...remoteEnd, exitCode: state.verifiedSnapshot.meta.exitCode, signal: null };
			}
			if (liveCheck.conflict) {
				state.releaseClaimOnce();
				return {
					...result,
					...settle({ type: "ended", fate: "finished" }),
					exitCode: result.exitCode === 0 ? 1 : result.exitCode,
					evidenceIncomplete: state.stageConflictReason ?? liveCheck.reason ?? "staged delivery conflict",
				};
			}
		}

		const reconnect = await runDetachableReconnectLoop({
			host,
			sshBinary,
			ctx,
			state,
			initialResult: result,
			baseSpawnOpts,
			onChannelFailure,
			handoffEvents,
			nowFn,
			monotonicNow,
			reconnectBudgetMs,
			reconnectInitialDelayMs,
			reconnectMaxDelayMs,
			runDeadlineAt: spec.limits?.time?.deadlineAt ?? Number.POSITIVE_INFINITY,
		});

		// A stop is reported with the host's answer, never before it.
		await state.hostAnswer;
		const by = state.remote.phase === "stopping" ? state.remote.by : null;
		const remoteEnd = settle(
			reconnect.confirmedResult === null ? { type: "settle" } : { type: "ended", fate: "finished" },
		);
		if (reconnect.confirmedResult !== null) return { ...reconnect.confirmedResult, ...remoteEnd };
		if (by === "stale" && remoteEnd.remoteCleanupIncomplete !== true && state.attestation !== null) {
			const { pid, processGroupId } = state.attestation;
			await reapRemoteOrphan(host, { runId: ctx.runId, hostId: host.id, pid, processGroupId }, sshBinary);
		}

		if (state.stageIoFailure !== null && state.stageConflictReason === null) {
			closeDeliveryRecord(state, "incomplete", "stage_failed");
			const pendingDelivery = `SSH delivery ${ctx.runId} pending recovery after local I/O failed: ${state.stageIoFailure}`;
			return { ...result, ...remoteEnd, exitCode: 1, pendingDelivery, evidenceIncomplete: pendingDelivery };
		}
		state.releaseClaimOnce();

		const detail =
			reconnect.terminalPhaseReason ??
			(by === "request"
				? "host aborted SSH channel; remote spool retained for recovery"
				: `SSH link to host '${host.id}' (${host.host}) lost before full delivery verification; remote spool retained`);
		const note = `[worker] ${maskDeliveryDiagnostics(detail, ctx.secretsToMask)}`;
		// A host that answers for its dead worker was reached: the link is not what failed.
		const foundDead = reconnect.failedAttach?.exitCode === ATTACH_EXIT_UNEXPECTED;
		const channelFailure =
			by === "request"
				? result.channelFailure
				: (reconnect.failedAttach?.channelFailure ?? result.channelFailure ?? (foundDead ? undefined : "ssh_link"));
		return {
			...result,
			exitCode: result.exitCode === 0 ? 1 : result.exitCode,
			...(reconnect.failedAttach?.evidenceIncomplete !== undefined
				? { evidenceIncomplete: reconnect.failedAttach.evidenceIncomplete }
				: state.stageConflictReason !== null
					? { evidenceIncomplete: state.stageConflictReason }
					: {}),
			...(channelFailure !== undefined ? { channelFailure } : {}),
			...(foundDead ? { foundDead } : {}),
			...remoteEnd,
			stderrTail: [result.stderrTail, reconnect.lastAttachErr, note].filter(Boolean).join("\n"),
		};
	});

	const channel = (): SpawnedWorker => {
		const { remote } = state;
		return (remote.phase === "live" ? remote.channel : remote.phase === "reconnecting" ? remote.dialing : null) ?? worker;
	};
	const heartbeatAt = {
		get current() {
			return channel().heartbeatAt.current;
		},
		get monotonic() {
			const stamp = channel().heartbeatAt;
			return stamp.monotonic ?? stamp.current;
		},
	};

	const deliveryHandle = buildDeliveryHandle({
		ctx,
		host,
		sshBinary,
		getVerified: () => state.verifiedSnapshot,
		releaseClaimOnce,
	});

	return {
		...worker,
		heartbeatAt,
		events: splicedEvents,
		isDetached: () => state.remote.phase === "reconnecting",
		send: sendFrame,
		delivery: deliveryHandle,
		abort() {
			const link = channel();
			if (!state.stopRemote("request")) return;
			state.sleepAbort.abort();
			state.safeUpdateRecord((current) => ({ ...current, cancelRequested: true }));
			link.abort();
			worker.abort();
		},
		promise,
	};
}

export function createSshWorkerTransport(host: SshHostEndpoint, opts?: SshTransportOptions): WorkerTransport {
	const sshBinary = opts?.sshBinary ?? "ssh";
	const identity: RunHostIdentity = { id: host.id, kind: "ssh", host: host.host };
	return {
		kind: "ssh",
		host: identity,
		spawn(spec, spawnOpts) {
			const runId = spec.telemetryContext?.runId;
			if (runId === undefined) throw new Error("an SSH worker needs a run id: its delivery is kept under it");
			return spawnDetachableSshWorker(host, sshBinary, spec, runId, spawnOpts, opts);
		},
	};
}
