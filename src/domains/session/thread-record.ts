// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
/** Header validation shared by the writer and the window reader without loading the session manager in a worker. */
import { isAbsolute, normalize } from "node:path";
import { isSafeId } from "../../core/safe-id.js";
import { threadConfigIssue } from "../../core/thread-config.js";
import type { Disposition, EffectiveThreadId, Thread, ThreadLinks, ThreadResources } from "./thread-contract.js";

export const DISPOSITIONS: ReadonlySet<string> = new Set<Disposition>(["open", "parked", "settled", "archived"]);
const TITLE_SOURCES: ReadonlySet<string> = new Set<Thread["titleSource"]>(["provisional", "semantic", "user"]);

/** A named topic can predate its first session, so its founding id can be independent. */
export function isThreadId(id: unknown): id is string {
	return typeof id === "string" && id.startsWith("t_") && isSafeId(id.slice(2));
}

export const effectiveThreadId: EffectiveThreadId = (member) => member.threadId ?? `t_${member.id}`;

function isIso(value: unknown): value is string {
	return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function nonEmpty(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

export function linksIssue(links: unknown): string | null {
	if (links === undefined) return null;
	if (!links || typeof links !== "object" || Array.isArray(links)) return "links is not an object";
	const { local, forge, plan } = links as ThreadLinks;
	if (local !== undefined) {
		if (!nonEmpty(local.worktree) || !local.worktree.startsWith("/")) return "local worktree is not an absolute path";
		if (!nonEmpty(local.branch) || !local.branch.startsWith("refs/heads/")) return "local branch is not refs/heads/...";
		if (!nonEmpty(local.targetRef) || !local.targetRef.startsWith("refs/") || local.targetRef === local.branch)
			return "local targetRef is not a distinct full ref";
		if (typeof local.startOid !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(local.startOid))
			return "local startOid is not a full object id";
	}
	if (forge !== undefined) {
		const part = (value: unknown) => nonEmpty(value) && /^[A-Za-z0-9._-]+$/.test(value);
		if (!part(forge.host) || !part(forge.owner) || !part(forge.repo)) return "forge identity is invalid";
		if (forge.kind !== "pr" && forge.kind !== "issue") return "forge kind is not pr or issue";
		if (!Number.isSafeInteger(forge.number) || forge.number <= 0) return "forge number is not a positive integer";
	}
	if (plan !== undefined && (!isSafeId(plan.sessionId) || !nonEmpty(plan.rootId))) return "plan link is invalid";
	return null;
}

function resourcesIssue(resources: unknown): string | null {
	if (resources === undefined) return null;
	if (!resources || typeof resources !== "object" || Array.isArray(resources)) return "resources is not an object";
	const { folders } = resources as ThreadResources;
	if (!Array.isArray(folders)) return "resources folders is not a list";
	for (const folder of folders) {
		if (typeof folder !== "string" || !isAbsolute(folder) || normalize(folder) !== folder || /.[\\/]$/.test(folder))
			return "resources folder is not a canonical absolute path";
	}
	return new Set(folders).size === folders.length ? null : "resources folders repeat";
}

export function threadIssue(value: unknown, id: string): string | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return "not an object";
	const t = value as Partial<Thread>;
	if (t.version !== 1) return "unsupported version";
	if (t.id !== id) return "id does not match its file";
	if (t.goal !== null && typeof t.goal !== "string") return "goal is not text";
	if (t.title !== null && typeof t.title !== "string") return "title is not text";
	if (!TITLE_SOURCES.has(t.titleSource as string)) return "unknown title source";
	if (!DISPOSITIONS.has(t.disposition as string)) return "unknown disposition";
	if (!Number.isSafeInteger(t.revision) || (t.revision as number) <= 0) return "revision is not a positive integer";
	if (!isIso(t.createdAt) || !isIso(t.updatedAt)) return "timestamps are not ISO";
	return (
		linksIssue(t.links) ?? resourcesIssue(t.resources) ?? (t.config === undefined ? null : threadConfigIssue(t.config))
	);
}

export function parseThread(bytes: Buffer, id: string, file: string): Thread {
	if (!isThreadId(id)) throw new Error("Invalid thread id");
	let parsed: unknown;
	try {
		parsed = JSON.parse(bytes.toString("utf8"));
	} catch {
		parsed = undefined;
	}
	const issue = threadIssue(parsed, id);
	if (issue !== null) {
		throw new Error(`Goal record ${file} is unreadable (${issue}); repair or remove that file to restore the goal`);
	}
	return parsed as Thread;
}
