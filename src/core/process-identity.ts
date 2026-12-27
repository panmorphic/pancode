// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { hostname } from "node:os";
import { performance } from "node:perf_hooks";

/**
 * Process identity for durable owner records. A pid alone cannot tell "the
 * holder is gone" from "the pid was reused", so records carry the owner's birth
 * token as well; every adjudicator in the tree reads it from here.
 */

function readProcStartTime(pid: number): string | null {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const close = stat.lastIndexOf(")");
		const fields = stat.slice(close + 2).split(" ");
		return fields[19] ?? null; // field 22; slice begins at field 3
	} catch {
		return null;
	}
}
/**
 * True when this platform can distinguish "pid is gone" from "pid cannot be
 * inspected". Where it can, a missing token proves the owner is dead. Where it
 * cannot, a missing token proves nothing, so reclamation falls back to a
 * liveness signal and the lease expiry rather than assuming the owner died.
 */
export const BIRTH_TOKEN_SOURCE_AVAILABLE = readProcStartTime(process.pid) !== null;

/** How long one look at the process table answers for: a waiter asks about the same owner on every poll. */
const PROBE_REUSE_MS = 1_000;
let psStarts = new Map<number, string>();
let psReadAtMs = Number.NEGATIVE_INFINITY;

/**
 * A start time where /proc is absent (macOS), from one `ps` over all processes. The fixed locale and time zone keep the
 * text the same for every reader, whatever its environment and wherever the laptop travels.
 */
function readPsStartTime(pid: number): string | null {
	if (BIRTH_TOKEN_SOURCE_AVAILABLE || process.platform === "win32") return null;
	// Our own start time never changes; anyone else's pid may have been reused since the last look.
	const known = psStarts.has(pid) && (pid === process.pid || performance.now() - psReadAtMs < PROBE_REUSE_MS);
	if (!known) {
		try {
			const table = execFileSync("ps", ["-ax", "-o", "pid=", "-o", "lstart="], {
				encoding: "utf8",
				env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
				stdio: ["ignore", "pipe", "ignore"],
				timeout: 2_000,
				maxBuffer: 16 * 1024 * 1024,
			});
			psStarts = new Map([...table.matchAll(/^\s*(\d+)\s+(.+?)\s*$/gm)].map((row) => [Number(row[1]), `ps:${row[2]}`]));
		} catch {
			// No usable `ps`, as inside a macOS sandbox: a start time not read before stays unknown.
		}
		psReadAtMs = performance.now();
	}
	return psStarts.get(pid) ?? null;
}

export function processBirthToken(pid = process.pid): string | null {
	const started = readProcStartTime(pid) ?? readPsStartTime(pid);
	if (started !== null) return started;
	return BIRTH_TOKEN_SOURCE_AVAILABLE ? null : `pid-${pid}`;
}

/**
 * Wall-clock start of `pid` in epoch milliseconds, or null where /proc is not
 * available. Lets a caller that recorded only a pid and a timestamp tell a
 * process that existed at that time from one that reused the pid later.
 * Resolution is one clock tick plus the whole-second boot time, so callers
 * compare with a tolerance of about a second.
 */
export function processStartedAtMs(pid: number): number | null {
	const ticks = readProcStartTime(pid);
	if (ticks === null) return null;
	try {
		const btime = /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1];
		if (btime === undefined) return null;
		// USER_HZ is 100 on every Linux ABI Node supports; /proc exposes no portable way to read it.
		return Number(btime) * 1000 + (Number(ticks) * 1000) / 100;
	} catch {
		// /proc/stat unreadable means the start time is unknown, which callers treat as unverifiable.
		return null;
	}
}

/** True when /proc shows `pid` leads its own process group (`pgrp === pid`). False where /proc is absent. */
export function isProcessGroupLeader(pid: number): boolean {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		// slice begins at field 3 (state); field 5 (pgrp) is index 2
		return Number(fields[2]) === pid;
	} catch {
		return false;
	}
}

/** True when /proc shows `pid` exited and awaits reaping; such a process holds nothing. False where /proc is absent. */
export function processIsZombie(pid: number): boolean {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
		return state === "Z" || state === "X";
	} catch {
		return false;
	}
}

export function processAlive(pid: number): boolean {
	if (!Number.isFinite(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM means the pid exists but belongs to another user.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Whether the process a record names is still the one running: true while its pid lives with the same birth token,
 * false once it is gone or the pid was reused, and null for another host, which cannot be probed from here. A
 * missing token cannot disprove a live pid, the same call `liveSessionOwner` makes.
 */
export function processIdentityAlive(identity: {
	host: string;
	pid: number;
	birthToken: string | null;
}): boolean | null {
	if (identity.host !== hostname()) return null;
	if (!processAlive(identity.pid)) return false;
	if (identity.birthToken === null) return true;
	const current = processBirthToken(identity.pid);
	return current === null || current === identity.birthToken;
}

/** True when `birth` is a kernel-backed birth token, never null/empty or a synthetic `pid-*` fallback. */
export function isRealBirthToken(birth: string | null | undefined): birth is string {
	return typeof birth === "string" && birth.length > 0 && !birth.startsWith("pid-");
}

/**
 * Strict identity check required before sending a signal to a local PID: true only when the target is on this host,
 * carries a real kernel-backed birth token, and the live process at `pid` still holds that exact birth token.
 * Refuses whenever identity cannot be proven (a synthetic `pid-*` or null token, as on Windows).
 */
export function hasVerifiedLocalBirth(target: {
	readonly host: string;
	readonly pid: number;
	readonly birth: string | null | undefined;
}): boolean {
	if (target.host !== hostname()) return false;
	if (!Number.isSafeInteger(target.pid) || target.pid <= 0) return false;
	if (!isRealBirthToken(target.birth)) return false;
	return processAlive(target.pid) && processBirthToken(target.pid) === target.birth;
}

function readPidNamespace(pid: number | "self"): string | null {
	try {
		return readlinkSync(`/proc/${pid}/ns/pid`);
	} catch {
		return null;
	}
}

function readBootId(): string | null {
	try {
		return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
	} catch {
		return null;
	}
}

/**
 * This process's pid namespace (`pid:[<inode>]`) and the kernel's boot id, or null where /proc does not expose them.
 * A namespace inode is only meaningful within one boot, so the two travel together. Compare against our own
 * namespace, never a fixed "initial" one: WSL2 and PanCode's own bwrap run every process in a non-initial namespace.
 */
const PID_NAMESPACE = readPidNamespace("self");
const BOOT_ID = readBootId();

/**
 * The owner fields a durable record carries so another process can adjudicate it. `pidNs` and `bootId` are null where
 * /proc does not expose them; `env` records `process.platform` so native Windows (`win32`) and WSL2 (`linux`), which
 * share `hostname()` while occupying separate pid spaces, never adjudicate each other's pids locally.
 */
export interface OwnerIdentity {
	host: string;
	env?: string;
	pid: number;
	birthToken: string | null;
	/** Absent where the record does not say which pid space its pid belongs to. */
	pidNs?: string | null;
	bootId?: string | null;
}

/** The part of {@link OwnerIdentity} that says whose pid it is, for a record that names pid and birth token itself. */
export type OwnerOrigin = Pick<OwnerIdentity, "host" | "env" | "pidNs" | "bootId">;

/** The identity of this process, or of a local process it started. */
export function ownerIdentity(pid = process.pid): Required<OwnerIdentity> {
	return {
		host: hostname(),
		env: process.platform,
		pid,
		birthToken: processBirthToken(pid),
		pidNs: PID_NAMESPACE,
		bootId: BOOT_ID,
	};
}

/** A record's owner as parsed. */
export function isOwnerIdentity(value: unknown): value is OwnerIdentity {
	const owner = value as Partial<OwnerIdentity> | null;
	return (
		typeof owner === "object" &&
		owner !== null &&
		typeof owner.host === "string" &&
		owner.host.length > 0 &&
		Number.isSafeInteger(owner.pid) &&
		(owner.pid as number) > 0 &&
		(owner.birthToken === null || typeof owner.birthToken === "string")
	);
}

/**
 * {@link OwnerIdentity} as the session, live, mailbox and worktree records spell it. Every PanCode process on the home
 * reads those records, other installed versions included, and they know the birth token as `birth`. 0.9.17 spells it
 * `birthToken` in a worktree record, writes it another way there, and would remove a live worktree over the difference.
 */
export interface SessionOwner extends OwnerOrigin {
	pid: number;
	birth: string | null;
}

export function sessionOwner(): SessionOwner {
	const { birthToken, ...owner } = ownerIdentity();
	return { ...owner, birth: birthToken };
}

/** A session owner as parsed. One without a birth token passes, and its pid alone decides. */
export function isSessionOwner(value: unknown): value is SessionOwner {
	const owner = value as SessionOwner | null;
	return isOwnerIdentity({ ...owner, birthToken: owner?.birth ?? null });
}

/**
 * Whether `owner` belongs to this machine and OS pid space, so local pid probing is valid.
 * Returns false across different hosts and across native Windows (`win32`) vs WSL2 (`linux`), which share `hostname()`;
 * different WSL distros on the same kernel are already separated by `pidNs`.
 */
export function ownerInSameEnvironment(owner: OwnerOrigin): boolean {
	if (owner.host !== hostname()) return false;
	if (owner.env !== undefined && owner.env !== process.platform) return false;
	return true;
}

export type OwnerState = "alive" | "gone" | "unknown";

type ProcStatusReader = (pid: number) => string;

const readProcStatus: ProcStatusReader = (pid) => readFileSync(`/proc/${pid}/status`, "utf8");
let procStatusReader = readProcStatus;

/** Replace how `/proc/<pid>/status` is read, so a test can stand in for a kernel without NSpid; null restores it. */
export function setProcStatusReaderForTesting(reader: ProcStatusReader | null): void {
	procStatusReader = reader ?? readProcStatus;
	namespaceScans.clear();
}

interface NamespaceScan {
	visible: boolean;
	hostPid: number | null;
}

const namespaceScans = new Map<string, { scan: NamespaceScan; atMs: number }>();

/**
 * Find the process a record names in another pid namespace: a process here whose pid namespace is the recorded one
 * and whose innermost NSpid is the recorded pid. `visible` says whether a process of that namespace was seen with an
 * NSpid line, which is what lets a missing pid prove the owner gone. A parent or sibling namespace is never visible,
 * and neither is any namespace on a kernel without NSpid (before 4.1, as on EL7) or a member whose status cannot be
 * read: there a live owner and a dead one look the same.
 */
function scanNamespace(pidNs: string, pid: number): NamespaceScan {
	let entries: string[];
	try {
		entries = readdirSync("/proc");
	} catch {
		return { visible: false, hostPid: null };
	}
	let visible = false;
	for (const entry of entries) {
		if (!/^\d+$/.test(entry)) continue;
		if (readPidNamespace(Number(entry)) !== pidNs) continue;
		let nspid: string[] | undefined;
		try {
			nspid = /^NSpid:\s+(.+)$/m
				.exec(procStatusReader(Number(entry)))?.[1]
				?.trim()
				.split(/\s+/);
		} catch {
			// Exited between the readdir and the read, or not ours to read.
		}
		if (nspid === undefined) continue;
		visible = true;
		if (Number(nspid[nspid.length - 1]) === pid) return { visible, hostPid: Number(entry) };
	}
	return { visible, hostPid: null };
}

/**
 * A lock waiter asks about the same record on every poll and several times per attempt; a scan of /proc is reused
 * for a second, and only for a record carrying a birth token, so a reused pid writes a record that scans afresh. A
 * found host pid is still probed live by the caller.
 */
function findInNamespace(pidNs: string, pid: number, birthToken: string | null): NamespaceScan {
	if (birthToken === null) return scanNamespace(pidNs, pid);
	const key = `${pidNs} ${pid} ${birthToken}`;
	const now = performance.now();
	const cached = namespaceScans.get(key);
	if (cached !== undefined && now - cached.atMs < PROBE_REUSE_MS) return cached.scan;
	const scan = scanNamespace(pidNs, pid);
	if (namespaceScans.size >= 32) namespaceScans.clear();
	namespaceScans.set(key, { scan, atMs: now });
	return scan;
}

/**
 * Whether a recorded owner still runs: `alive`, `gone`, or `unknown` when it cannot be probed from here. Another host
 * is unknown. On this host a record from another boot is gone. A record from our own pid namespace, or one that names
 * none, takes the pid and birth-token probe, and one that exited but was never reaped is gone. A record that does not
 * say which pid space it means is unknown when its pid runs here with another token: that may be a stranger. A record
 * from another namespace (an Apptainer `--pid`/`--containall` container, or the host seen from inside one) is never
 * judged by a local pid: its pid is looked up inside that namespace when the namespace is visible here, and is unknown
 * otherwise.
 */
export function ownerState(owner: OwnerIdentity): OwnerState {
	if (!ownerInSameEnvironment(owner)) return "unknown";
	if (owner.bootId && BOOT_ID !== null && owner.bootId !== BOOT_ID) return "gone";
	let pid = owner.pid;
	if (owner.pidNs && PID_NAMESPACE !== null && owner.pidNs !== PID_NAMESPACE) {
		const found = findInNamespace(owner.pidNs, owner.pid, owner.birthToken);
		if (found.hostPid === null) return found.visible ? "gone" : "unknown";
		pid = found.hostPid;
	} else if (processIsZombie(pid)) {
		return "gone";
	}
	if (!processAlive(pid)) return "gone";
	// A token that proves nothing, on either side, cannot disprove a live pid.
	const current = processBirthToken(pid);
	if (!isRealBirthToken(owner.birthToken) || !isRealBirthToken(current)) return "alive";
	if (current === owner.birthToken) return "alive";
	return owner.pidNs === undefined ? "unknown" : "gone";
}

export function sessionOwnerState(owner: SessionOwner): OwnerState {
	return ownerState({ ...owner, birthToken: owner.birth });
}

/** Whether a recorded owner is this very process: same host, pid and (when both are known) pid namespace. */
export function ownerIsThisProcess(owner: OwnerOrigin & { pid: number }): boolean {
	if (owner.pid !== process.pid || !ownerInSameEnvironment(owner)) return false;
	return !owner.pidNs || PID_NAMESPACE === null || owner.pidNs === PID_NAMESPACE;
}
