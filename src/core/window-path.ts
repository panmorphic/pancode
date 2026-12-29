// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Recovers the operator's interactive-shell PATH when PanCode is started directly by a PanTerm window launcher
 * (desktop entry, macOS app, or WSL `--exec`), where the inherited PATH is minimal and `~/.bashrc` returns early for
 * non-interactive `bash -lc`. Started from a terminal or a normal shell inside PanTerm, nothing here runs.
 *
 * The probe runs once in the parent process, detached (no controlling terminal), with stdin/stderr closed, strict
 * wall-clock and stdout bounds, credential-filtered environment, and random NUL-delimited sentinels framing only
 * `$PATH`. Its validated absolute PATH is published into `process.env.PATH` once in shell order so every child
 * inherits it naturally.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import type { Socket } from "node:net";
import path from "node:path";
import { isSecretArgKey } from "../lib/secrets/redaction.js";
import { AI_AGENT_NAME } from "./agent-environment.js";
import { bashShellPath, resetBashShellPathCache } from "./bash-shell.js";
import { stripManagedShimPath } from "./git-commit-attribution.js";
import { recordPublishedWindowPath, setWindowPathHold } from "./launcher-window.js";
import { holdsNamedCredential } from "./sandbox/env-scrub.js";
import { applyToolEnvControls } from "./tool-env-controls.js";

/** Maximum wall-clock time for the interactive PATH probe before killing its process group and falling back. */
export const WINDOW_PATH_PROBE_TIMEOUT_MS = 2_000;

/** Hard cap on probe stdout so a noisy or runaway profile is terminated immediately. */
const WINDOW_PATH_MAX_STDOUT_BYTES = 256 * 1024;

/** Maximum accepted byte length of the extracted PATH value. */
const WINDOW_PATH_MAX_VALUE_BYTES = 64 * 1024;

/** Brief pipe-drain window after exit 0 when a backgrounded profile child keeps stdout open. */
const WINDOW_PATH_EXIT_DRAIN_MS = 50;

/**
 * Extracts and validates `$PATH` framed between the probe's random NUL-delimited start and end sentinels.
 * Rejects missing/duplicate markers, control characters, oversized values, and output with no absolute POSIX entry.
 * Keeps only validated absolute entries, deduplicated in exact shell order.
 */
function parseWindowPathOutput(raw: string, startMarker: string, endMarker: string): string | null {
	const open = `\0${startMarker}\0`;
	const close = `\0${endMarker}\0`;
	const start = raw.indexOf(open);
	if (start === -1) return null;
	const bodyStart = start + open.length;
	const end = raw.indexOf(close, bodyStart);
	if (end === -1) return null;
	if (raw.indexOf(open, bodyStart) !== -1) return null;
	const value = raw.slice(bodyStart, end);
	if (value.length === 0 || Buffer.byteLength(value, "utf8") > WINDOW_PATH_MAX_VALUE_BYTES) return null;
	// biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL, CR, LF and other ASCII control bytes in PATH
	if (/[\x00-\x1f\x7f]/u.test(value)) return null;
	const seen = new Set<string>();
	const entries: string[] = [];
	for (const entry of value.split(":")) {
		if (entry.length === 0 || !entry.startsWith("/") || seen.has(entry)) continue;
		seen.add(entry);
		entries.push(entry);
	}
	return entries.length > 0 ? entries.join(":") : null;
}

function isExecutableRegularFile(file: string): boolean {
	try {
		accessSync(file, constants.X_OK);
		return statSync(file).isFile();
	} catch {
		return false;
	}
}

function resolveInteractiveProbeShell(
	env: NodeJS.ProcessEnv,
	fallbackBash: string | null,
): { shell: string; flags: string } | null {
	const userShell = env.SHELL?.trim();
	if (
		userShell !== undefined &&
		userShell.length > 0 &&
		path.isAbsolute(userShell) &&
		isExecutableRegularFile(userShell)
	) {
		const name = path.basename(userShell);
		if (name === "zsh") return { shell: userShell, flags: "-lic" };
		if (name === "bash") return { shell: userShell, flags: "-ic" };
	}
	if (fallbackBash !== null) return { shell: fallbackBash, flags: "-ic" };
	return null;
}

function buildWindowProbeEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...source };
	stripManagedShimPath(env);
	for (const key of Object.keys(env)) {
		if (key.startsWith("BASH_FUNC_")) Reflect.deleteProperty(env, key);
	}
	Reflect.deleteProperty(env, "ENV");
	env.AI_AGENT = AI_AGENT_NAME;
	const controlled = applyToolEnvControls(env);
	for (const [key, value] of Object.entries(controlled)) {
		if (isSecretArgKey(key) || holdsNamedCredential(key, value)) Reflect.deleteProperty(controlled, key);
	}
	// Keep the interactive probe from writing to the operator's shell history.
	controlled.HISTFILE = "";
	return controlled;
}

function killProbeProcessGroup(pid: number | undefined, child: ChildProcess): void {
	if (pid !== undefined) {
		if (process.platform === "darwin") {
			try {
				process.kill(-pid, "SIGSTOP");
			} catch {
				// Process group may already be gone or unstoppable.
			}
		}
		try {
			process.kill(-pid, "SIGKILL");
			return;
		} catch {
			// Fall back to direct child kill when the group is already gone.
		}
	}
	try {
		child.kill("SIGKILL");
	} catch {
		// Child already exited.
	}
}

export interface WindowPathProbeOptions {
	shell?: string;
	flags?: string;
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
	maxStdoutBytes?: number;
}

export interface WindowPathProbeHandle {
	promise: Promise<string | null>;
	hold: () => void;
}

/**
 * Starts one detached, bounded interactive-shell probe that captures only `$PATH` framed by random NUL-delimited
 * sentinels. Holds no event-loop reference until `hold()` is called, and kills its process group on exit or timeout.
 */
function startInteractiveShellPathProbe(options: WindowPathProbeOptions = {}): WindowPathProbeHandle {
	if (process.platform === "win32") return { promise: Promise.resolve(null), hold: () => {} };
	const sourceEnv = options.env ?? process.env;
	const target =
		options.shell !== undefined
			? { shell: options.shell, flags: options.flags ?? "-ic" }
			: resolveInteractiveProbeShell(sourceEnv, bashShellPath());
	if (target === null) return { promise: Promise.resolve(null), hold: () => {} };

	const timeoutMs = Math.max(1, options.timeoutMs ?? WINDOW_PATH_PROBE_TIMEOUT_MS);
	const maxStdoutBytes = Math.max(1024, options.maxStdoutBytes ?? WINDOW_PATH_MAX_STDOUT_BYTES);
	const nonce = randomBytes(16).toString("hex");
	const startMarker = `__PANCODE_WINPATH_START_${nonce}__`;
	const endMarker = `__PANCODE_WINPATH_END_${nonce}__`;
	const closeToken = `\0${endMarker}\0`;
	const script = `builtin printf '\\000%s\\000%s\\000%s\\000' '${startMarker}' "\${PATH-}" '${endMarker}'`;

	let holdHandle: (() => void) | null = null;
	const promise = new Promise<string | null>((resolve) => {
		let settled = false;
		let held = false;
		let stdoutBytes = 0;
		const chunks: Buffer[] = [];
		let drainTimer: ReturnType<typeof setTimeout> | null = null;
		let child: ChildProcess;
		try {
			child = spawn(target.shell, [target.flags, script], {
				env: buildWindowProbeEnv(sourceEnv),
				stdio: ["ignore", "pipe", "ignore"],
				detached: true,
			});
		} catch {
			resolve(null);
			return;
		}
		const pipe = child.stdout as Socket | null;
		const killOnExit = (): void => {
			killProbeProcessGroup(child.pid, child);
		};
		const finish = (value: string | null): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (drainTimer !== null) {
				clearTimeout(drainTimer);
				drainTimer = null;
			}
			process.off("exit", killOnExit);
			holdHandle = null;
			killProbeProcessGroup(child.pid, child);
			pipe?.destroy();
			resolve(value);
		};
		const timer = setTimeout(() => finish(null), timeoutMs);
		timer.unref();
		child.unref();
		pipe?.unref();
		process.once("exit", killOnExit);
		holdHandle = () => {
			if (settled || held) return;
			held = true;
			timer.ref();
			child.ref();
			pipe?.ref();
			drainTimer?.ref();
		};
		const decodedStdout = (): string => Buffer.concat(chunks, stdoutBytes).toString("utf8");
		pipe?.on("data", (chunk: Buffer) => {
			if (settled) return;
			stdoutBytes += chunk.byteLength;
			if (stdoutBytes > maxStdoutBytes) {
				finish(null);
				return;
			}
			chunks.push(chunk);
		});
		child.on("error", () => finish(null));
		child.on("exit", (code) => {
			if (settled) return;
			if (code !== 0) {
				finish(null);
				return;
			}
			// A backgrounded child from the profile (`sleep 60 &`) can keep stdout open after the shell exits.
			drainTimer = setTimeout(() => {
				drainTimer = null;
				const raw = decodedStdout();
				const parsed = raw.includes(closeToken) ? parseWindowPathOutput(raw, startMarker, endMarker) : null;
				finish(parsed);
			}, WINDOW_PATH_EXIT_DRAIN_MS);
			if (!held) drainTimer.unref();
		});
		child.on("close", (code) => {
			const parsed = code === 0 ? parseWindowPathOutput(decodedStdout(), startMarker, endMarker) : null;
			finish(parsed);
		});
	});

	return {
		promise,
		hold: () => {
			holdHandle?.();
		},
	};
}

/**
 * Runs the probe once and publishes its validated absolute PATH into `process.env.PATH` in shell order.
 * Called only through `armWindowPathRecovery` when the parent process confirmed a direct PanTerm window launch.
 */
export function runWindowPathRecovery(): Promise<string | null> {
	if (process.platform === "win32") return Promise.resolve(null);
	const handle = startInteractiveShellPathProbe();
	setWindowPathHold(handle.hold);
	return handle.promise.then((value) => {
		if (value !== null) {
			if (process.env.PATH !== value) {
				process.env.PATH = value;
				resetBashShellPathCache();
			}
			recordPublishedWindowPath(value);
		}
		return value;
	});
}
