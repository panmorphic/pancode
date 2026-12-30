// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { dirname, posix } from "node:path";
import { gitVia } from "../../core/internal-git-run.js";
import { runCommandVector } from "../../core/safe-exec.js";
import { shellQuote } from "../../core/shell-quote.js";
import { standaloneGitRead } from "../safety/index.js";
import { planHostTab } from "./host-tab.js";
import { buildSshArgs } from "./transport.js";

export interface FilePlace {
	pane: string;
	focused: boolean;
	session: string;
	host: string;
	cwd: string;
	path: string;
	filter: string;
	hidden: boolean;
	expanded: string[];
}

export async function onHost(host: string, command: string, signal: AbortSignal): Promise<string> {
	const plan = planHostTab(host, { name: "files" });
	if (!plan.ok) throw new Error(plan.error);
	const result = await runCommandVector("ssh", buildSshArgs(plan.tab.endpoint, command), {
		timeoutMs: 10000,
		maxOutputBytes: 16 * 1024 * 1024,
		baseEnv: process.env,
		killGraceMs: 200,
		signal,
	});
	if (result.exitCode !== 0 || result.timedOut) throw new Error("Could not read from this computer");
	return result.stdout;
}

/**
 * A host has no local drift guard. Skip worktree probes if a clean filter could run. Git gets the 5 s it has here: the
 * folder's names travel in the same ssh call, and a slow work tree must cost them only their marks.
 */
export function hostGit(args: string[]): string {
	const words = gitVia((_git, argv) => argv.map(shellQuote).join(" "), args, undefined);
	const bounded = "$(command -v timeout >/dev/null 2>&1 && echo timeout 5) git";
	return `if git config --get-regexp '^filter\\.' >/dev/null 2>&1; then :; elif [ "$?" = 1 ]; then ${bounded} ${words} 2>/dev/null || :; fi`;
}

export async function localGit(cwd: string, args: string[], signal: AbortSignal): Promise<string> {
	const result = await gitVia(
		runCommandVector,
		args,
		{
			cwd,
			workspaceRoot: cwd,
			timeoutMs: 5000,
			maxOutputBytes: 8 * 1024 * 1024,
			signal,
		},
		standaloneGitRead,
	);
	return result.exitCode === 0 ? result.stdout : "";
}

export async function fileDiff(host: string, path: string, signal: AbortSignal): Promise<string> {
	const args = ["--literal-pathspecs", "diff", "--no-color", "HEAD", "--", path];
	return host
		? onHost(host, `cd ${shellQuote(posix.dirname(path))} && ${hostGit(args)}`, signal)
		: localGit(dirname(path), args, signal);
}
