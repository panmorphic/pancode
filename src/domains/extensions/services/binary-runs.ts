// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * One call to an extension's pinned program, through `ctx.binaries`: who may ask, read on every call,
 * and the record each run or refusal leaves. Only a command, an action or an admitted tool call may start a program,
 * never in a read-only turn.
 */
import type { ExtensionBinaryDeclaration } from "@pancode/sdk/pack";
import { recordHubActivity } from "../../../core/hub-activity.js";
import type { HubIdentity } from "../../../core/hub-identity.js";
import { runCommandVector } from "../../../core/safe-exec.js";
import { type HostLaunchLabel, notConfinedLabel } from "../../../core/sandbox/host-launch.js";
import { seamLaunchLabel, seamOrHostLaunch, settleHostLaunch } from "../../../core/sandbox/host-launch-record.js";
import type { SandboxLaunchRecord } from "../../../core/sandbox/launch-record.js";
import { confinedIntegrationPolicy, type MainSandboxPolicy, optInLaunch } from "../../../core/sandbox/main-session.js";
import { layeredMainHomeReads } from "../../../core/settings-layers.js";
import { ownerTelemetryContext } from "../../../core/telemetry/context.js";
import { telemetryHub } from "../../../core/telemetry/hub.js";
import { isSecretArgKey, redactSecretString } from "../../../lib/secrets/redaction.js";
import {
	BINARY_RUN_LIMITS,
	type ExtensionBinaryRunRequest,
	extensionBinaryPath,
	extensionBinaryRoot,
	extensionBinarySha256,
} from "./binaries.js";

export interface ExtensionBinaryRunResult {
	exitCode: number | null;
	timedOut: boolean;
	stdout: string;
	stderr: string;
}

function capText(text: string): string {
	return Buffer.byteLength(text) > BINARY_RUN_LIMITS.outputBytes
		? Buffer.from(text).subarray(0, BINARY_RUN_LIMITS.outputBytes).toString("utf8")
		: text;
}

/** The requests that may start a program: what the operator typed or pressed, and a tool call admission passed. */
const BINARY_PARENTS: ReadonlySet<string> = new Set(["command", "action", "tool"]);
const KNOWN_PARENTS = new Set(["command", "action", "tool", "observe", "hook", "interview"] as const);
type BinaryParentKind = "command" | "action" | "tool" | "observe" | "hook" | "interview" | "unknown";
const PARENT_LABELS: Readonly<Record<string, string>> = {
	observe: "an event or timer handler",
	hook: "a hook",
	interview: "an interview step",
	unknown: "an unknown request",
};
const SHOWN_ARGS = 16;
const SHOWN_ARG_CHARS = 200;

function normalizeParent(parent: string): BinaryParentKind {
	return KNOWN_PARENTS.has(parent as Exclude<BinaryParentKind, "unknown">)
		? (parent as Exclude<BinaryParentKind, "unknown">)
		: "unknown";
}

type ExtensionBinaryRefusalCode = "background-request" | "read-only" | "not-installed" | "no-sandbox";

/** Where one pinned program runs (P8): its label, and the policy when `safety.confine` names the extension. */
type ExtensionLaunch = { label: HostLaunchLabel; policy?: MainSandboxPolicy } | { refused: string };

/**
 * Where an extension's program runs now. A confined one sees the session's
 * workspace and its store directory writable, the rest of the host read-only,
 * and no network; any other runs on the host, as before, and says so.
 */
export function extensionLaunch(
	extensionId: string,
	confine: ReadonlyArray<string>,
	workspace: string,
	storeDir: string,
): ExtensionLaunch {
	const decided = optInLaunch("extension-binary", `extension:${extensionId}`, confine);
	if ("refused" in decided) return decided;
	if (!decided.confined) return { label: decided.label };
	return {
		label: decided.label,
		policy: confinedIntegrationPolicy({
			workspace,
			scratchRoots: [],
			stateDirs: [storeDir],
			extraReadableRoots: [extensionBinaryRoot(extensionId)],
			network: "off",
			homeReads: layeredMainHomeReads(workspace),
		}),
	};
}

/** Who asks for a program, read when the call arrives: the request it serves and whether this turn is read-only. */
export interface ExtensionBinaryCaller {
	owner: HubIdentity;
	sessionId: string | null;
	/** The kind of runtime request the call belongs to. */
	parent: string;
	readOnly: boolean;
}

/** Why `ctx.binaries` may not act for this request, or null. */
function extensionBinaryRefusal(
	caller: Pick<ExtensionBinaryCaller, "parent" | "readOnly">,
): { code: ExtensionBinaryRefusalCode; reason: string } | null {
	const parent = normalizeParent(caller.parent);
	if (!BINARY_PARENTS.has(parent))
		return {
			code: "background-request",
			reason: `ctx.binaries runs only from a command, an action or a tool call, not from ${PARENT_LABELS[parent] ?? `a ${parent} request`}`,
		};
	if (caller.readOnly) return { code: "read-only", reason: `ctx.binaries is refused in a read-only turn` };
	return null;
}

/** Arguments as the activity ledger keeps them: at most 16, each clipped, credentials and a secret flag's value redacted. */
function shownArgs(args: ReadonlyArray<string>): string[] {
	const shown = args.slice(0, SHOWN_ARGS).map((arg, index) => {
		const flag = index > 0 ? args[index - 1] : undefined;
		if (flag !== undefined && /^--?[A-Za-z][\w-]*$/u.test(flag) && isSecretArgKey(flag)) return "[redacted]";
		const clean = redactSecretString(arg);
		return clean.length > SHOWN_ARG_CHARS ? `${clean.slice(0, SHOWN_ARG_CHARS)}…` : clean;
	});
	return args.length > SHOWN_ARGS ? [...shown, `(${args.length - SHOWN_ARGS} more)`] : shown;
}

interface ExtensionBinaryOutcome {
	outcome: "ok" | "failed" | "timeout" | "refused";
	/** Where the program ran and how its launch settled; absent when it was refused before a launch was decided. */
	launch?: SandboxLaunchRecord;
	reasonCode?: ExtensionBinaryRefusalCode | undefined;
	reason?: string;
	exitCode?: number | null;
	durationMs?: number;
}

/**
 * Journals one run of a pinned program or its refusal, content-free, and puts its arguments, clipped and redacted,
 * in the extension's activity. Observability never fails the run it describes.
 */
function recordExtensionBinaryRun(
	caller: ExtensionBinaryCaller,
	binary: ExtensionBinaryDeclaration,
	args: ReadonlyArray<string>,
	result: ExtensionBinaryOutcome,
): void {
	const sha256 = extensionBinarySha256(binary);
	const parent = normalizeParent(caller.parent);
	const { owner } = caller;
	try {
		telemetryHub().emit(
			"extension.binary_ran",
			{
				extension: {
					id: owner.id,
					version: owner.version,
					scope: owner.scope ?? "user",
					...(owner.digest ? { contentDigest: owner.digest } : {}),
				},
				binary: binary.name,
				version: binary.version,
				...(sha256 !== undefined ? { sha256 } : {}),
				via: "run",
				parent,
				outcome: result.outcome,
				...(result.reasonCode !== undefined ? { reasonCode: result.reasonCode } : {}),
				...(result.launch !== undefined ? { confinement: result.launch.confinement } : {}),
				...(typeof result.exitCode === "number" ? { exitCode: result.exitCode } : {}),
				argCount: args.length,
				...(result.durationMs !== undefined ? { durationMs: Math.max(0, Math.round(result.durationMs)) } : {}),
			},
			ownerTelemetryContext({ sessionId: caller.sessionId }),
		);
	} catch {
		// The journal has no authority over the run.
	}
	recordHubActivity({
		owner,
		kind: "binary:run",
		outcome: result.outcome,
		...(caller.sessionId !== null ? { sessionId: caller.sessionId } : {}),
		details: {
			binary: binary.name,
			version: binary.version,
			parent,
			args: shownArgs(args),
			...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
			...(result.durationMs !== undefined ? { durationMs: Math.round(result.durationMs) } : {}),
			...(result.reason !== undefined ? { reason: result.reason } : {}),
			...(result.launch !== undefined ? { sandbox: result.launch } : {}),
		},
	});
}

/** The pinned copy's path for this caller, or the refusal it journaled and throws. */
function admitExtensionBinary(
	extensionId: string,
	binary: ExtensionBinaryDeclaration,
	args: ReadonlyArray<string>,
	caller: ExtensionBinaryCaller,
	launch: ExtensionLaunch,
): string {
	const callerRefusal = extensionBinaryRefusal(caller);
	if (callerRefusal !== null) {
		recordExtensionBinaryRun(caller, binary, args, {
			outcome: "refused",
			reasonCode: callerRefusal.code,
			reason: callerRefusal.reason,
		});
		throw new Error(callerRefusal.reason);
	}
	const resolved = extensionBinaryPath(extensionId, binary);
	if ("reason" in resolved) {
		recordExtensionBinaryRun(caller, binary, args, {
			outcome: "refused",
			reasonCode: "not-installed",
			reason: resolved.reason,
		});
		throw new Error(resolved.reason);
	}
	if ("refused" in launch) {
		recordExtensionBinaryRun(caller, binary, args, {
			outcome: "refused",
			reasonCode: "no-sandbox",
			reason: launch.refused,
		});
		throw new Error(launch.refused);
	}
	return resolved.path;
}

/**
 * Runs a declared binary once, in the extension's store directory, with the
 * host's safe tool environment plus the declared keys. No shell is involved.
 * The caller is checked first, on every call, and the run or its refusal is
 * journaled with where it ran (`launch`, read when the call arrives).
 */
export async function runExtensionBinary(
	extensionId: string,
	binaries: ReadonlyArray<ExtensionBinaryDeclaration>,
	request: ExtensionBinaryRunRequest,
	storeDir: string,
	caller: ExtensionBinaryCaller,
	signal?: AbortSignal,
	launchFor: () => ExtensionLaunch = () => ({ label: notConfinedLabel("extension-binary", `extension:${extensionId}`) }),
): Promise<ExtensionBinaryRunResult> {
	const binary = binaries.find((entry) => entry.name === request.name);
	if (!binary) throw new Error(`binary '${request.name}' is not declared`);
	const launch = launchFor();
	const binaryPath = admitExtensionBinary(extensionId, binary, request.args, caller, launch);
	const { label, policy } = launch as Exclude<ExtensionLaunch, { refused: string }>;
	const started = performance.now();
	let result: Awaited<ReturnType<typeof runCommandVector>>;
	try {
		result = await runCommandVector(binaryPath, request.args, {
			cwd: storeDir,
			workspaceRoot: storeDir,
			env: request.env,
			timeoutMs: request.timeoutMs,
			maxOutputBytes: BINARY_RUN_LIMITS.outputBytes * 2,
			launchLabel: seamLaunchLabel(label),
			...(policy !== undefined ? { shellSandbox: policy } : {}),
			...(signal ? { signal } : {}),
		});
	} catch (error) {
		recordExtensionBinaryRun(caller, binary, request.args, {
			outcome: "failed",
			launch: settleHostLaunch(label, { outcome: "launch-failed" }),
			durationMs: performance.now() - started,
			reason: error instanceof Error ? error.message : String(error),
		});
		throw error;
	}
	recordExtensionBinaryRun(caller, binary, request.args, {
		outcome: result.timedOut ? "timeout" : result.exitCode === 0 ? "ok" : "failed",
		launch: seamOrHostLaunch(result.sandbox, label, result),
		exitCode: result.exitCode,
		durationMs: performance.now() - started,
		...(result.launched === false && typeof result.failure === "string" ? { reason: result.failure } : {}),
	});
	return {
		exitCode: result.exitCode,
		timedOut: result.timedOut,
		stdout: capText(result.stdout),
		stderr: capText(result.stderr),
	};
}
