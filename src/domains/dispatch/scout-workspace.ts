// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type Dirent, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
	normalizePathBoundaryEntry,
	PATH_BOUNDARY_MAX_ENTRIES,
	resolvePathBoundary,
} from "../../core/path-boundary.js";
import { canonicalizeExistingPath, canonicalizeRawPath } from "../../core/path-canonical.js";
import { isSameOrDescendant } from "../../core/path-containment.js";
import { repositoryIdentity, repositoryRoot } from "../../core/project-root.js";
import { isRecord } from "../../core/type-guards.js";
import { defaultPancodePrivateDirs, resolvePancodeDirs } from "../../core/xdg.js";
import { HOME_SECRET_RELATIVE_PATHS, workerSecretPaths } from "../../lib/secrets/secret-paths.js";
import { classifyWorkspaceAbsolutePath, OUTSIDE_READ_FORMS, sensitiveWorkspacePathReason } from "./path-scope.js";

export interface WorkspacePathRepair {
	readonly field: "intent.read_roots" | "intent.write_roots" | "intent.relevant_paths" | "intent.expected_outputs";
	readonly from: string;
	/** Workspace-relative form, or null when a read root inside the workspace was dropped. */
	readonly to: string | null;
}

const SYSTEM_TREES = ["/proc", "/sys", "/dev", "/run", "/etc"];
/** Names of credential stores a directory tree may hold anywhere (`.ssh`, `.gnupg`, `.aws`, ...). */
const CREDENTIAL_NAMES = new Set(HOME_SECRET_RELATIVE_PATHS.map((entry) => entry.split("/")[0] ?? entry));
const CREDENTIAL_SCAN_DEPTH = 4;
const CREDENTIAL_SCAN_ENTRIES = 20_000;

/**
 * Whether `root` holds a credential store within a few levels. A tree too large
 * to scan counts as holding one, so the grant fails closed.
 */
function holdsCredentialStore(root: string): boolean {
	let budget = CREDENTIAL_SCAN_ENTRIES;
	const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
	for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
		let entries: Dirent[];
		try {
			entries = readdirSync(next.dir, { withFileTypes: true });
		} catch {
			return true;
		}
		budget -= entries.length;
		if (budget < 0) return true;
		for (const entry of entries) {
			if (CREDENTIAL_NAMES.has(entry.name)) return true;
			if (
				entry.isDirectory() &&
				next.depth + 1 < CREDENTIAL_SCAN_DEPTH &&
				entry.name !== "node_modules" &&
				entry.name !== ".git"
			)
				queue.push({ dir: path.join(next.dir, entry.name), depth: next.depth + 1 });
		}
	}
	return false;
}

/** Why a granted read root would expose the host or the operator's secrets, or null when it is fine. */
function sensitiveReadRoot(physical: string, workspace: string): string | null {
	if (physical === path.parse(physical).root) return "names the filesystem root";
	if (
		SYSTEM_TREES.some(
			(tree) => isSameOrDescendant(physical, canonicalizeExistingPath(tree)) || isSameOrDescendant(physical, tree),
		)
	)
		return "names a system tree (/proc, /sys, /dev, /run, /etc)";
	const home = canonicalizeExistingPath(process.env.HOME ?? homedir());
	if (physical === home) return "names the home directory";
	if (isSameOrDescendant(workspace, physical)) return "contains the workspace";
	const overlaps = (dir: string) => {
		const target = canonicalizeExistingPath(dir);
		return isSameOrDescendant(physical, target) || isSameOrDescendant(target, physical);
	};
	const { config, state } = resolvePancodeDirs();
	if (
		[config, state, ...defaultPancodePrivateDirs("config", home), ...defaultPancodePrivateDirs("state", home)].some(
			overlaps,
		)
	)
		return "overlaps PanCode config or state";
	return workerSecretPaths(home).some(overlaps) || holdsCredentialStore(physical)
		? "is or contains a credential store"
		: null;
}

function refuse(reason: string, message: string) {
	return { ok: false as const, reason, message: `${reason}: ${message}` };
}

/** Resolve and vet the same physical directory the host will ask the operator to approve. */
function outsideDirectory(target: string, label: string, workspace: string): string | ReturnType<typeof refuse> {
	let physical: string;
	try {
		physical = realpathSync(target);
		if (!statSync(physical).isDirectory()) throw new Error("not a directory");
	} catch {
		return refuse("external_read_root_invalid", `${label} ${target} must be an existing directory.`);
	}
	if (isSameOrDescendant(physical, workspace))
		return refuse("intent_path_absolute", `${label} ${target} lies inside the workspace; name it repository-relative.`);
	const sensitive = sensitiveReadRoot(physical, workspace);
	return sensitive === null ? physical : refuse("external_read_root_invalid", `${label} ${target} ${sensitive}.`);
}

const INTENT_RELATIVIZED_FIELDS = ["write_roots", "relevant_paths", "expected_outputs"] as const;

function isAbsoluteIntentPath(trimmed: string): boolean {
	return path.posix.isAbsolute(trimmed) || path.win32.isAbsolute(trimmed);
}

/**
 * Verify that a relativized intent boundary survives intent normalization unchanged in meaning
 * and resolves back to the exact canonical target the caller requested. Rejects whitespace-padded
 * names like `" ."` (which trimming turns into unbounded `"."`) or `" other"` (which shifts to `"other"`).
 */
function verifiedRepairedIntentPath(
	canonicalCwd: string,
	canonicalTarget: string,
	candidate: string,
	isExpectedOutput: boolean,
): string | null {
	if (candidate.length === 0 || candidate !== candidate.trim()) return null;
	let normalized: string;
	if (isExpectedOutput) {
		if (candidate.includes("\\") || path.posix.isAbsolute(candidate) || path.win32.isAbsolute(candidate)) return null;
		normalized = path.posix.normalize(candidate.replace(/^\.\//u, "").replace(/\/{2,}/gu, "/"));
		if (
			normalized === "." ||
			normalized.length === 0 ||
			normalized === ".." ||
			normalized.startsWith("../") ||
			normalized.split("/").includes("..")
		) {
			return null;
		}
	} else {
		if (/^\.\/?$/u.test(candidate)) return null;
		try {
			normalized = normalizePathBoundaryEntry(candidate);
		} catch {
			return null;
		}
		if (/^\.\/?$/u.test(normalized)) return null;
	}
	const boundary = resolvePathBoundary(canonicalCwd, normalized);
	const bare = boundary.endsWith("/") ? boundary.slice(0, -1) : boundary;
	const roundTripped = canonicalizeRawPath(bare, canonicalCwd);
	return roundTripped === canonicalTarget ? normalized : null;
}

/**
 * Repair workspace-internal absolute paths across intent path lists (when `allowWorkspaceRepair` is
 * true, i.e., for an in-workspace run) and move genuine outside read roots into the per-root approval
 * path. Never widens: symlinks out, `..`, outside paths, credential stores, PanCode config/state,
 * and paths whose normalized boundary does not resolve to the requested canonical target stay refused.
 */
function grantedReadRoots(
	raw: unknown,
	cwd: string,
	workspace: string,
	allowWorkspaceRepair: boolean,
	sessionWorkspace: string = workspace,
):
	| { ok: true; cwd: string; intent: unknown; extraReadRoots?: string[]; repairs?: WorkspacePathRepair[] }
	| ReturnType<typeof refuse> {
	if (!isRecord(raw)) return { ok: true, cwd, intent: raw };
	const repairs: WorkspacePathRepair[] = [];
	const updated: Record<string, unknown> = { ...raw };
	let intentChanged = false;
	const roots = new Set<string>();

	if (Array.isArray(raw.read_roots)) {
		if (raw.read_roots.length > PATH_BOUNDARY_MAX_ENTRIES)
			return refuse("intent_path_over_cap", `intent.read_roots exceeds the ${PATH_BOUNDARY_MAX_ENTRIES}-entry cap`);
		const relative: unknown[] = [];
		for (const entry of raw.read_roots) {
			if (typeof entry !== "string" || !isAbsoluteIntentPath(entry.trim())) {
				relative.push(entry);
				continue;
			}
			const trimmed = entry.trim();
			if (entry !== trimmed) {
				return refuse(
					"intent_path_malformed",
					`intent.read_roots entry ${JSON.stringify(entry)} cannot be normalized without changing its target.`,
				);
			}
			if (Buffer.byteLength(trimmed, "utf8") > 512 || trimmed.includes("\\")) {
				return refuse("intent_path_malformed", "Read roots must be POSIX directory paths within the 512-byte cap.");
			}
			if (allowWorkspaceRepair) {
				const classified = classifyWorkspaceAbsolutePath(trimmed, cwd, workspace);
				if (classified.kind === "root") {
					intentChanged = true;
					repairs.push({ field: "intent.read_roots", from: trimmed, to: null });
					continue;
				}
				if (classified.kind === "inside") {
					const verified = verifiedRepairedIntentPath(cwd, classified.canonical, classified.relative, false);
					if (verified === null) {
						return refuse(
							"intent_path_malformed",
							`intent.read_roots entry ${trimmed} cannot be normalized without changing its target.`,
						);
					}
					intentChanged = true;
					relative.push(verified);
					repairs.push({ field: "intent.read_roots", from: trimmed, to: verified });
					continue;
				}
				if (classified.kind === "sensitive") {
					return refuse("external_read_root_invalid", `intent.read_roots entry ${trimmed} ${classified.reason}.`);
				}
				if (classified.kind === "symlink-out") {
					return refuse(
						"external_read_root_invalid",
						`intent.read_roots entry ${trimmed} resolves outside the workspace through a symbolic link.`,
					);
				}
				if (classified.kind === "parent-traversal") {
					return refuse("intent_path_escapes_root", `intent.read_roots entry ${trimmed} must not contain '..' segments.`);
				}
			}
			const root = outsideDirectory(trimmed, "intent.read_roots entry", workspace);
			if (typeof root !== "string") return root;
			if (sessionWorkspace !== workspace) {
				const sensitive = sensitiveReadRoot(root, sessionWorkspace);
				if (sensitive !== null)
					return refuse("external_read_root_invalid", `intent.read_roots entry ${trimmed} ${sensitive}.`);
			}
			roots.add(root);
			intentChanged = true;
		}
		if (intentChanged) updated.read_roots = relative;
	}

	if (allowWorkspaceRepair) {
		for (const field of INTENT_RELATIVIZED_FIELDS) {
			const list = raw[field];
			if (!Array.isArray(list)) continue;
			let fieldChanged = false;
			const nextList: unknown[] = [];
			const label = `intent.${field}` as WorkspacePathRepair["field"];
			const isOutput = field === "expected_outputs";
			for (const entry of list) {
				if (typeof entry !== "string" || !isAbsoluteIntentPath(entry.trim())) {
					nextList.push(entry);
					continue;
				}
				const trimmed = entry.trim();
				if (entry !== trimmed) {
					return refuse(
						"intent_path_malformed",
						`${label} entry ${JSON.stringify(entry)} cannot be normalized without changing its target.`,
					);
				}
				if (Buffer.byteLength(trimmed, "utf8") > 512 || trimmed.includes("\\")) {
					nextList.push(entry);
					continue;
				}
				const classified = classifyWorkspaceAbsolutePath(trimmed, cwd, workspace);
				if (classified.kind === "inside") {
					const verified = verifiedRepairedIntentPath(cwd, classified.canonical, classified.relative, isOutput);
					if (verified === null) {
						return refuse(
							"intent_path_malformed",
							`${label} entry ${trimmed} cannot be normalized without changing its target.`,
						);
					}
					fieldChanged = true;
					nextList.push(verified);
					repairs.push({ field: label, from: trimmed, to: verified });
					continue;
				}
				if (classified.kind === "root" && !isOutput) {
					fieldChanged = true;
					nextList.push(".");
					repairs.push({ field: label, from: trimmed, to: "." });
					continue;
				}
				if (classified.kind === "sensitive") {
					return refuse("intent_path_protected", `${label} entry ${trimmed} ${classified.reason}.`);
				}
				// Outside paths, symlink escapes, and '..' traversals stay untouched so intent normalization refuses them.
				nextList.push(entry);
			}
			if (fieldChanged) {
				updated[field] = nextList;
				intentChanged = true;
			}
		}
	}

	return {
		ok: true,
		cwd,
		intent: intentChanged ? updated : raw,
		...(roots.size > 0 ? { extraReadRoots: [...roots] } : {}),
		...(repairs.length > 0 ? { repairs } : {}),
	};
}

/** Only an explicit outside cwd moves a read-only Scout. A read root adds context without moving any worker. */
export function scoutReadWorkspace(input: {
	agentId: string;
	readOnlyScout: boolean;
	workspaceRoot: string;
	cwd?: string;
	intent: unknown;
	worktree: boolean;
}):
	| {
			ok: true;
			cwd: string;
			intent: unknown;
			externalReadRoot?: string;
			extraReadRoots?: string[];
			repairs?: WorkspacePathRepair[];
	  }
	| { ok: false; reason: string; message: string } {
	const raw = input.intent;
	const requested = path.resolve(input.workspaceRoot, input.cwd ?? ".");
	const workspace = canonicalizeExistingPath(input.workspaceRoot);
	const canonicalRequested = canonicalizeRawPath(input.cwd ?? ".", workspace);
	if (canonicalRequested !== null && isSameOrDescendant(canonicalRequested, workspace)) {
		const cwdSensitive = sensitiveWorkspacePathReason(canonicalRequested, workspace);
		if (cwdSensitive !== null) {
			return refuse("intent_path_protected", `cwd ${input.cwd ?? requested} ${cwdSensitive}.`);
		}
		return grantedReadRoots(raw, canonicalRequested, workspace, true);
	}
	if (!input.readOnlyScout)
		return refuse(
			"intent_path_absolute",
			`${OUTSIDE_READ_FORMS} Write roots and outputs must remain repository-relative.`,
		);
	if (!isRecord(raw))
		return refuse("intent_path_malformed", "An outside Scout workspace requires typed read-only intent.");
	if (
		input.worktree ||
		[raw.write_roots, raw.expected_outputs, raw.verification].some(
			(value) => value !== undefined && (!Array.isArray(value) || value.length > 0),
		)
	) {
		return refuse(
			"external_read_write_scope",
			"An external Scout cannot declare writes, outputs, verification, or a task worktree.",
		);
	}
	const root = outsideDirectory(requested, "A Scout's outside cwd", workspace);
	if (typeof root !== "string") return root;
	// Outside Scout cwd is outside the session workspace: never treat outside paths as workspace paths to repair/drop.
	const granted = grantedReadRoots(raw, root, root, false, workspace);
	return granted.ok ? { ...granted, externalReadRoot: root } : granted;
}

const DECLARED_PATH_FIELDS = ["read_roots", "write_roots", "relevant_paths", "expected_outputs"] as const;

/**
 * A task works in one repository: the one owning its cwd and every
 * repository-relative path it declares, which decides the rules its worker
 * receives. Absolute read roots granted to a worker in its own workspace are
 * read-only context and do not count. Returns the refusal, or null.
 */
export function repositorySpanRefusal(input: {
	cwd: string;
	intent: unknown;
}): { ok: false; reason: string; message: string } | null {
	const paths = [input.cwd];
	const add = (value: unknown): void => {
		if (!Array.isArray(value)) return;
		for (const entry of value) {
			const raw =
				typeof entry === "string" ? entry : isRecord(entry) && typeof entry.path === "string" ? entry.path : null;
			if (raw !== null && raw.trim().length > 0 && !path.isAbsolute(raw.trim()))
				paths.push(path.resolve(input.cwd, raw.trim()));
		}
	};
	if (isRecord(input.intent)) for (const field of DECLARED_PATH_FIELDS) add(input.intent[field]);
	const owners = new Map<string, string>();
	for (const target of paths) {
		const root = repositoryRoot(target);
		if (root === null) continue;
		const identity = repositoryIdentity(root);
		if (!owners.has(identity)) owners.set(identity, root);
	}
	if (owners.size < 2) return null;
	const roots = [...owners.values()];
	return {
		ok: false,
		reason: "task_spans_repositories",
		message: `task_spans_repositories: Use one repository per task; all declared paths must stay inside it. ${roots.join(" and ")} are separate repositories: dispatch one task per repository, with that repository as cwd, so each worker receives its own repository's rules.`,
	};
}
