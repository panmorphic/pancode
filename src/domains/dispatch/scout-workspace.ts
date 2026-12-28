// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { normalizePathBoundaryEntry, PATH_BOUNDARY_MAX_ENTRIES } from "../../core/path-boundary.js";
import { canonicalizeExistingPath, canonicalizePath, canonicalizeRawPath } from "../../core/path-canonical.js";
import { isSameOrDescendant } from "../../core/path-containment.js";
import { repositoryIdentity, repositoryRoot } from "../../core/project-root.js";
import { isRecord } from "../../core/type-guards.js";
import { normalizeIntentExpectedOutputs } from "./intent.js";
import { classifyWorkspaceAbsolutePath, OUTSIDE_READ_FORMS, sensitivePathReason } from "./path-scope.js";

export interface WorkspacePathRepair {
	readonly field: "intent.read_roots" | "intent.write_roots" | "intent.relevant_paths" | "intent.expected_outputs";
	readonly from: string;
	/** Workspace-relative form, or null when a read root inside the workspace was dropped. */
	readonly to: string | null;
}

const SYSTEM_TREES = ["/proc", "/sys", "/dev", "/run", "/etc"];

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
	return sensitivePathReason(physical);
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

const DECLARED_PATH_FIELDS = ["read_roots", "write_roots", "relevant_paths", "expected_outputs"] as const;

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
	try {
		const entries = isExpectedOutput
			? normalizeIntentExpectedOutputs([candidate])
			: [normalizePathBoundaryEntry(candidate)];
		const normalized = Array.isArray(entries) ? entries[0] : undefined;
		return normalized !== undefined && canonicalizeRawPath(normalized, canonicalCwd) === canonicalTarget
			? normalized
			: null;
	} catch {
		return null;
	}
}

/**
 * Only an in-workspace run may repair an absolute boundary. Genuine outside reads
 * still leave the typed intent for the existing per-root approval path.
 */
function grantedReadRoots(
	raw: unknown,
	cwd: string,
	workspace: string,
	external = false,
):
	| { ok: true; cwd: string; intent: unknown; extraReadRoots?: string[]; repairs?: WorkspacePathRepair[] }
	| ReturnType<typeof refuse> {
	if (!isRecord(raw)) return { ok: true, cwd, intent: raw };
	const repairs: WorkspacePathRepair[] = [];
	const updated: Record<string, unknown> = { ...raw };
	const roots = new Set<string>();
	for (const field of DECLARED_PATH_FIELDS) {
		const list = raw[field];
		if (!Array.isArray(list)) continue;
		const label = `intent.${field}` as const;
		const read = field === "read_roots";
		if (list.length > PATH_BOUNDARY_MAX_ENTRIES)
			return refuse("intent_path_over_cap", `${label} exceeds the ${PATH_BOUNDARY_MAX_ENTRIES}-entry cap`);
		const next: unknown[] = [];
		for (const entry of list) {
			if (typeof entry !== "string" || !path.isAbsolute(entry.trim())) {
				next.push(entry);
				continue;
			}
			if (entry !== entry.trim() || Buffer.byteLength(entry, "utf8") > 512 || /[\\\p{Cc}\p{Cf}]/u.test(entry)) {
				return refuse("intent_path_malformed", `${label} requires a POSIX path within the 512-byte cap.`);
			}
			if (!external) {
				const classified = classifyWorkspaceAbsolutePath(entry, cwd, workspace);
				if (classified.kind === "root" && field !== "expected_outputs") {
					if (!read) next.push(".");
					repairs.push({ field: label, from: entry, to: read ? null : "." });
					continue;
				}
				if (classified.kind === "inside") {
					const verified = verifiedRepairedIntentPath(
						cwd,
						classified.canonical,
						classified.relative,
						field === "expected_outputs",
					);
					if (verified === null) {
						return refuse(
							"intent_path_malformed",
							`${label} entry ${entry} cannot be normalized without changing its target.`,
						);
					}
					next.push(verified);
					repairs.push({ field: label, from: entry, to: verified });
					continue;
				}
				if (classified.kind === "sensitive") {
					return refuse(
						read ? "external_read_root_invalid" : "intent_path_protected",
						`${label} entry ${entry} ${classified.reason}.`,
					);
				}
				if (
					read &&
					(classified.kind === "outside" || classified.kind === "symlink-out") &&
					classified.canonical !== null &&
					isSameOrDescendant(classified.canonical, workspace)
				) {
					// A nested cwd cannot spell a sibling as a relative boundary. Dropping it must still respect repository ownership.
					const target = classified.canonical;
					const sensitive = sensitivePathReason(target, workspace);
					if (sensitive) return refuse("external_read_root_invalid", `${label} entry ${entry} ${sensitive}.`);
					const span = repositorySpanRefusal({ cwd, intent: { read_roots: [path.relative(cwd, target)] } });
					if (span) return span;
					repairs.push({ field: label, from: entry, to: null });
					continue;
				}
				if (read && classified.kind === "symlink-out") {
					return refuse(
						"external_read_root_invalid",
						`${label} entry ${entry} resolves outside the workspace through a symbolic link.`,
					);
				}
				if (read && classified.kind === "parent-traversal") {
					return refuse("intent_path_escapes_root", `${label} entry ${entry} must not contain '..' segments.`);
				}
			}
			if (!read) {
				next.push(entry);
				continue;
			}
			const root = outsideDirectory(entry, `${label} entry`, external ? cwd : workspace);
			if (typeof root !== "string") return root;
			if (external && isSameOrDescendant(workspace, root))
				return refuse("external_read_root_invalid", `${label} entry ${entry} contains the workspace.`);
			roots.add(root);
		}
		updated[field] = next;
	}

	return {
		ok: true,
		cwd,
		intent: repairs.length || roots.size ? updated : raw,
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
	const workspace = canonicalizePath(input.workspaceRoot);
	if (workspace === null) return refuse("intent_path_malformed", "Cannot resolve the session workspace.");
	const canonicalRequested = canonicalizeRawPath(input.cwd ?? ".", workspace);
	if (canonicalRequested === null) return refuse("intent_path_malformed", "Cannot resolve the task cwd.");
	if (isSameOrDescendant(canonicalRequested, workspace)) {
		const cwdSensitive = sensitivePathReason(canonicalRequested, workspace, false);
		if (cwdSensitive !== null) {
			return refuse("intent_path_protected", `cwd ${input.cwd ?? requested} ${cwdSensitive}.`);
		}
		return grantedReadRoots(raw, canonicalRequested, workspace);
	}
	if (
		!input.readOnlyScout ||
		isSameOrDescendant(requested, path.resolve(input.workspaceRoot)) ||
		isSameOrDescendant(requested, workspace)
	)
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
	const root = outsideDirectory(canonicalRequested, "A Scout's outside cwd", workspace);
	if (typeof root !== "string") return root;
	// Outside Scout cwd is outside the session workspace: never treat outside paths as workspace paths to repair/drop.
	const granted = grantedReadRoots(raw, root, workspace, true);
	return granted.ok ? { ...granted, externalReadRoot: root } : granted;
}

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
