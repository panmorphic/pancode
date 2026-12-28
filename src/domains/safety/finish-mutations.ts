// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { relative, resolve } from "node:path";
import { gitExecFileSync } from "../../core/internal-git-run.js";
import { ToolNames } from "../../core/tool-names.js";
import {
	extractCommandDeleteTargets,
	extractCommandWriteTargets,
	heredocDataWriteTargets,
} from "./command-path-walks.js";
import { isWithinWorkspace } from "./declared-checks.js";
import { type FileCall, runCheckFacts } from "./observed-checks.js";
import { toolMutationPaths } from "./protected-artifacts.js";

/**
 * Paths the turn actually mutated, drawn only from settled CallFact receipts
 * inside the window (and operator `!` bashExecution rows settled via the
 * CallFact producer):
 *   - write / edit / artifact, via `toolMutationPaths`.
 *   - bash whose command carries a workspace write or delete target, via
 *     `extractCommandWriteTargets` / `extractCommandDeleteTargets`.
 * A row without a Fact counts as unknown, never as a mutation.
 */
export function mutatingReceipts(
	recent: ReadonlyArray<unknown>,
	/** Where shell targets land: relative ones resolve against `cwd`, which defaults to the workspace root. */
	place?: { workspaceRoot: string; cwd?: string },
): { paths: string[]; written: Set<string> } {
	return fileMutations(runCheckFacts(recent, place?.workspaceRoot ?? process.cwd(), []).fileCalls, place);
}

export function fileMutations(calls: readonly FileCall[], place?: { workspaceRoot: string; cwd?: string }) {
	const paths = new Set<string>();
	const written = new Set<string>();
	const shellPaths = new Set<string>();
	const toolPaths = new Set<string>();
	for (const { tool, args, fact } of calls) {
		const shell = tool === ToolNames.Bash && typeof args?.command === "string" ? args.command : null;
		// A heredoc written before a failing suite run is already on disk (SF-5).
		const writes =
			fact.outcome === "passed"
				? shell === null
					? toolMutationPaths(tool, args)
					: extractCommandWriteTargets(shell)
				: shell && fact.outcome === "failed"
					? heredocDataWriteTargets(shell)
					: [];
		const deletes = shell && fact.outcome === "passed" ? extractCommandDeleteTargets(shell) : [];
		for (const path of [...writes, ...deletes]) {
			if (!path) continue;
			paths.add(path);
			(shell === null ? toolPaths : shellPaths).add(path);
		}
		for (const path of writes) written.add(path);
	}

	if (shellPaths.size === 0) return { paths: [...paths], written };
	const kept = workspaceShellTargets([...shellPaths], place);
	const changes = (path: string): boolean => toolPaths.has(path) || !shellPaths.has(path) || kept.has(path);
	return { paths: [...paths].filter(changes), written: new Set([...written].filter(changes)) };
}

/** A shell target with `~`, `$TMPDIR` and `$HOME` expanded, or null while it still names a variable or substitution. */
function expandShellTarget(target: string): string | null {
	const expanded = target
		.replace(/^~(?=\/|$)/u, "$HOME")
		.replace(
			/\$\{(TMPDIR|HOME)\}|\$(TMPDIR|HOME)(?![A-Za-z0-9_])/gu,
			(_match, braced?: string, bare?: string) => process.env[braced ?? bare ?? ""] || "\0",
		);
	return /[$`\0]/u.test(expanded) ? null : expanded;
}

/**
 * The shell write targets that change the workspace. One that still names a variable or substitution (`$OUT/x`,
 * `$(mktemp)`) names no workspace path, and once `~`, `$TMPDIR` and `$HOME` expand, one outside the workspace or one git
 * ignores there leaves the tree as it was: a check's log or a scratch patch is no changed file (FX-1). Without a place
 * only the unexpanded ones drop.
 */
function workspaceShellTargets(
	targets: ReadonlyArray<string>,
	place: { workspaceRoot: string; cwd?: string } | undefined,
): Set<string> {
	const inside = new Map<string, string>();
	for (const target of targets) {
		const expanded = expandShellTarget(target);
		if (expanded === null) continue;
		if (place === undefined) {
			inside.set(target, "");
			continue;
		}
		const absolute = resolve(place.cwd ?? place.workspaceRoot, expanded);
		if (isWithinWorkspace(absolute, place.workspaceRoot))
			inside.set(target, relative(resolve(place.workspaceRoot), absolute) || ".");
	}
	const ignored = place === undefined ? new Set<string>() : gitIgnoredPaths([...inside.values()], place.workspaceRoot);
	return new Set([...inside].filter(([, local]) => !ignored.has(local)).map(([target]) => target));
}

/** The workspace-relative paths git ignores; none when there is no repository or no git, which proves nothing. */
function gitIgnoredPaths(paths: ReadonlyArray<string>, workspaceRoot: string): Set<string> {
	const asked = paths.filter((path) => path !== "" && path !== ".");
	if (asked.length === 0) return new Set();
	try {
		const out = gitExecFileSync(["check-ignore", "-z", "--stdin"], {
			cwd: workspaceRoot,
			input: asked.join("\0"),
			encoding: "utf8",
			stdio: ["pipe", "pipe", "ignore"],
			timeout: 5000,
		});
		return new Set(out.split("\0").filter((path) => path.length > 0));
	} catch {
		// Exit 1 means none is ignored.
		return new Set();
	}
}

/** Mutation targets for a tool call, empty for read-only/execute-only tools. */
export function mutationPathsForTool(toolName: string, args: Record<string, unknown> | undefined): string[] {
	if (toolName === ToolNames.Bash) {
		const command = typeof args?.command === "string" ? args.command : null;
		if (command === null) return [];
		return [...extractCommandWriteTargets(command), ...extractCommandDeleteTargets(command)];
	}
	return toolMutationPaths(toolName, args);
}
