// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { lstat, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { antigravityCertificateEnv, antigravityProfile } from "../core/antigravity-profile.js";
import type { DelegationAgentConfig } from "../core/defaults.js";
import { makeDirectorySync } from "../core/make-directory.js";
import { isOwnerIdentity, type OwnerIdentity, ownerIdentity, ownerState } from "../core/process-identity.js";
import { GENERATED_TOOL_ENV_KEYS } from "../core/tool-env-controls.js";
import { pancodeCacheDir } from "../core/xdg.js";

/** Per-user directory name under an entry-supplied `TMPDIR`, which may be shared across accounts. */
const RELOCATED_ROOT_NAME = "pancode-agy";
const RUN_PREFIX = "run-";
const MARKER = "owner.json";
/**
 * Always set for agy, over any entry value: no self-update mid-run (agy reads only "true"; with "1" it kept updating),
 * file-backed storage, unbuffered helpers.
 */
const FORCED: Readonly<Record<string, string>> = {
	AGY_CLI_DISABLE_AUTO_UPDATE: "true",
	AGY_ACP_FORCE_FILE_STORAGE: "1",
	PYTHONUNBUFFERED: "1",
};
interface OwnerMarker extends OwnerIdentity {
	version: 1;
	childPid?: number;
}

interface AntigravityLaunch {
	args: string[];
	env: Record<string, string>;
	/** agy's profile, `<gemini-dir>/<app-data-dir>` from the resolved args, which holds its `conversations/` store. */
	profileDir: string;
	/** Record the spawned agy pid in the owner marker, so a sweep waits for the child as well as for PanCode. */
	recordChild(pid: number | null): void;
	/** Synchronous removal for a launch that never reached its run (transport creation threw). */
	discard(): void;
	/** Waits for the orphan sweep, then removes this launch's dir. Call after the child exited. */
	cleanup(): Promise<void>;
}

/** Default launch root under PanCode's cache directory: disposable, per-user, and short for Unix sockets. */
function defaultRoot(): string {
	return path.join(pancodeCacheDir(), "run", "agy");
}

/** Per-user launch root inside an entry-configured `TMPDIR`, so another account in a shared dir never blocks a launch. */
function relocatedRoot(parent: string): string {
	const uid = process.getuid?.();
	return path.join(parent, uid === undefined ? RELOCATED_ROOT_NAME : `${RELOCATED_ROOT_NAME}-${uid}`);
}

/** Create the launch root 0700, or accept an existing one only when it is a real directory this user owns. */
function ownedRoot(root: string): string {
	const uid = process.getuid?.();
	makeDirectorySync(root, 0o700);
	const stat = lstatSync(root);
	if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid))
		throw new Error(`Antigravity temp root ${root} is not a directory owned by this user`);
	if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) chmodSync(root, 0o700);
	return root;
}

function parseMarker(text: string): OwnerMarker | null {
	try {
		const value = JSON.parse(text) as OwnerMarker;
		if (
			value.version !== 1 ||
			!isOwnerIdentity(value) ||
			!(value.childPid === undefined || Number.isInteger(value.childPid))
		)
			return null;
		return value;
	} catch {
		return null;
	}
}

/**
 * Remove launch dirs left by crashed runs (agy unpacks about 1 GB into each). A `run-*` dir goes only when its marker
 * parses, records the agy child, and both the PanCode owner and that child are gone. Anything else, including a marker written before the child pid was recorded (a crash between
 * spawn and recordChild could leave agy running), is left alone: a leak, never a deletion of a live dir.
 */
async function sweepOrphans(root: string): Promise<void> {
	let names: string[];
	try {
		names = await readdir(root);
	} catch {
		return;
	}
	await Promise.all(
		names.map(async (name) => {
			if (!name.startsWith(RUN_PREFIX)) return;
			const dir = path.join(root, name);
			try {
				if (!(await lstat(dir)).isDirectory()) return;
				const marker = parseMarker(await readFile(path.join(dir, MARKER), "utf8"));
				if (marker?.childPid === undefined || ownerState(marker) !== "gone") return;
				if (ownerState({ ...marker, pid: marker.childPid, birthToken: null }) !== "gone") return;
				await rm(dir, { recursive: true, force: true });
			} catch {
				// Unreadable or vanished: leave it.
			}
		}),
	);
}

/**
 * Launch facts for an `agy acp` peer: `~` in the profile flags resolved against the child's HOME, an environment
 * overlay that is the entry's own `env`, the forced keys, the CA bundle on Linux, and the autonomy ceiling and
 * confinement pin the shared tool controls read (they only tighten; credentials the adapter resolved for other peers
 * never reach agy), and a private temp dir with an owner marker. The transport adds only its allowlist, so an ambient
 * Google or Gemini key (`GEMINI_API_KEY`, `GOOGLE_CLOUD_PROJECT`, `GEMINI_HOME`, ...) that would move agy off its own
 * sign-in reaches it only when the entry's `env` names it.
 */
export function prepareAntigravityLaunch(
	agent: DelegationAgentConfig,
	overlay: Record<string, string> = {},
	/** The child's working directory, against which agy resolves a relative profile flag. */
	cwd: string = process.cwd(),
): AntigravityLaunch {
	const env: Record<string, string> = {};
	for (const name of [...Object.keys(agent.env ?? {}), ...GENERATED_TOOL_ENV_KEYS]) {
		const value = overlay[name];
		if (value !== undefined) env[name] = value;
	}
	Object.assign(env, FORCED, antigravityCertificateEnv(env, process.env));
	const { args, profileDir } = antigravityProfile(agent, env.HOME, cwd);
	// An entry TMPDIR relocates the PanCode-owned root; the entry's directory itself is never scanned.
	const root = ownedRoot(env.TMPDIR ? relocatedRoot(env.TMPDIR) : defaultRoot());
	const sweep = sweepOrphans(root);
	const dir = mkdtempSync(path.join(root, RUN_PREFIX));
	const marker: OwnerMarker = { ...ownerIdentity(), version: 1 };
	const writeMarker = (): void => writeFileSync(path.join(dir, MARKER), `${JSON.stringify(marker)}\n`, { mode: 0o600 });
	const childTemp = path.join(dir, "tmp");
	try {
		writeMarker();
		mkdirSync(childTemp, { mode: 0o700 });
	} catch (error) {
		rmSync(dir, { recursive: true, force: true });
		throw error;
	}
	env.TMPDIR = childTemp;
	if (process.platform === "win32") {
		env.TEMP = childTemp;
		env.TMP = childTemp;
	}
	return {
		args,
		env,
		profileDir,
		recordChild(pid) {
			if (pid === null) return;
			marker.childPid = pid;
			try {
				writeMarker();
			} catch {
				// The marker keeps the owner identity; a sweep still waits for this PanCode process.
			}
		},
		discard() {
			rmSync(dir, { recursive: true, force: true });
		},
		async cleanup() {
			await sweep;
			await rm(dir, { recursive: true, force: true }).catch(() => {});
		},
	};
}
