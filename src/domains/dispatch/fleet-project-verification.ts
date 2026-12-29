// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { INTERNAL_GIT_BASE_OPTIONS } from "../../core/internal-git.js";
import { gitVia } from "../../core/internal-git-run.js";
import { runCommandVector } from "../../core/safe-exec.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { shellQuote } from "../../core/shell-quote.js";
import { HostUnavailableError } from "./fleet-host-failure.js";
import type { SshHostEndpoint } from "./transport.js";
import { runOwnSsh, sshCommandText } from "./transport.js";

export interface FleetProjectVerification {
	kind: "shared" | "independent" | "unverified";
	head: string | null;
	reason: string | null;
	unavailableHost?: string;
}

/** The transient file that proves shared storage; one per verification, removed when it ends. */
const PROBE_MARKER_PREFIX = ".pancode-fleet-probe-";

export function remoteGit(args: ReadonlyArray<string>): string {
	return ["git", ...INTERNAL_GIT_BASE_OPTIONS, "-c", "status.submoduleSummary=false", ...args].map(shellQuote).join(" ");
}

// Unlike fsmonitor, configured clean/process filters cannot be neutralized by
// the shared fixed flags. Inspect the remote effective config, not our own.
// Stock LFS can itself run extensions and transfer agents. Only NUL may start a new record;
// fold embedded newlines to "=" so they cannot manufacture another record.
const filterConfig = remoteGit([
	"config",
	"--null",
	"--get-regexp",
	"^(filter\\..*\\.(clean|smudge|process)|lfs\\..*)$",
]);
const REMOTE_FILTER_CHECK = `{ LC_ALL=C ${filterConfig} 2>/dev/null; printf 'status=%s\\000' "$?"; } | LC_ALL=C tr '\\000\\n' '\\n=' | LC_ALL=C awk '
	$0 == "filter.lfs.clean=git-lfs clean -- %f" { next }
	$0 == "filter.lfs.smudge=git-lfs smudge -- %f" { next }
	$0 == "filter.lfs.process=git-lfs filter-process" { next }
	/^lfs[.]/ && tolower($0) !~ /^lfs[.]((customtransfer|extension)[.]|standalonetransferagent(=|$))/ { next }
	{ ok = (NR == 1 && $0 == "status=1") || (NR > 1 && $0 == "status=0"); exit }
	END { exit !ok }
'`;

export const REMOTE_CHECKOUT_GUARD = `if ! ( ${REMOTE_FILTER_CHECK} ) || ! ${remoteGit(["submodule", "foreach", "--quiet", "--recursive", REMOTE_FILTER_CHECK])}; then echo refused=executable-config; exit 3; fi`;
export const REMOTE_CHECKOUT_STATUS = `if ! status=$(${remoteGit(["status", "--porcelain", "--untracked-files=all"])} 2>/dev/null); then echo refused=status; exit 3; fi`;

function localGit(root: string, args: ReadonlyArray<string>) {
	return gitVia(runCommandVector, ["-C", root, ...args], { timeoutMs: 5000 });
}

async function localStatus(root: string) {
	try {
		// A parallel batch verifies its hosts at once, and each writer's shared-storage marker, and the temporary file its
		// atomic write goes through, is briefly untracked here; a sibling's must not read as the operator's change.
		return await localGit(root, [
			"status",
			"--porcelain",
			"--untracked-files=all",
			"--",
			":/",
			`:(top,exclude,glob)**/*${PROBE_MARKER_PREFIX}*`,
		]);
	} catch {
		// PanCode refused its own status after config drift (InternalGitRefusedError): the tree counts as unverified.
		return null;
	}
}

async function localCheckout(root: string, batchBase?: string) {
	const local = await localGit(root, ["rev-parse", "HEAD"]);
	const current = local.exitCode === 0 ? local.stdout.trim() : null;
	if (!current) return { head: null, identity: null, status: null };
	// A sibling may already have landed. The host must still match the admitted base exactly,
	// and the live checkout must be clean, share the same history and still contain that base.
	const head = batchBase ?? current;
	if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(head)) throw new Error("invalid fleet project base commit");
	const [roots, status, contained] = await Promise.all([
		localGit(root, ["rev-list", "--max-parents=0", current]),
		localStatus(root),
		current === head ? null : localGit(root, ["merge-base", "--is-ancestor", head, current]),
	]);
	if (contained !== null && contained.exitCode !== 0) return { head, identity: null, status, moved: true };
	const identity = roots.exitCode === 0 ? `${roots.stdout.trim().split("\n").sort().join(",")},` : null;
	return { head, identity, status };
}

/** A host checkout with commits of its own is never moved; both ways out leave them where they are. */
export const HOST_AHEAD =
	"it has commits this checkout lacks, so merge them here or switch the host to a branch this checkout contains, then rerun setup";

/** The host checkout's branch, where the local branch stands there and whether another worktree holds it. */
export function remoteBranchFacts(localBranch: string | null): string[] {
	return [
		`echo "branch=$(${remoteGit(["symbolic-ref", "--quiet", "--short", "HEAD"])} 2>/dev/null)"`,
		...(localBranch !== null
			? [
					`echo "target=$(${remoteGit(["rev-parse", "--verify", "--quiet", `refs/heads/${localBranch}`])} 2>/dev/null)"`,
					`if ${remoteGit(["worktree", "list", "--porcelain"])} 2>/dev/null | grep -qxF ${shellQuote(`branch refs/heads/${localBranch}`)}; then echo held=yes; fi`,
				]
			: []),
	];
}

/**
 * Why setup cannot bring a clean host checkout that is behind `head` to the local branch, with the step that clears it;
 * null when setup can. Setup and the recorded check read the same answer, so neither advises what the other refuses.
 */
export async function hostBranchObstacle(input: {
	host: SshHostEndpoint;
	root: string;
	head: string;
	localBranch: string | null;
	/** What the host answered to `remoteBranchFacts`; empty means detached, absent or not held. */
	fact: (prefix: string) => string;
}): Promise<string | null> {
	const { host, root, head, localBranch, fact } = input;
	const remoteBranch = fact("branch=");
	const target = fact("target=");
	const setup = `'pancode fleet hosts setup ${host.id} --yes'`;
	if (localBranch === null) return `this checkout is on a detached HEAD, so check out a branch here, then run ${setup}`;
	const git = (...args: string[]) => `'${sshCommandText(host, ["git", "-C", root, ...args])}'`;
	if (target !== "" && (await localGit(root, ["merge-base", "--is-ancestor", target, head])).exitCode !== 0)
		return `branch ${localBranch} there is at ${target.slice(0, 8)}, which this checkout does not contain; keep it under another name with ${git("branch", "-m", localBranch, `${localBranch}-${target.slice(0, 8)}`)}, then run ${setup}`;
	if (remoteBranch !== localBranch && fact("held=") !== "")
		return `another worktree there holds branch ${localBranch}; ${git("worktree", "list")} shows which, so remove it or switch it to another branch, then run ${setup}`;
	if (remoteBranch === "")
		return `it is on a detached HEAD; put it on the branch with ${git("switch", ...(target === "" ? ["-c"] : []), localBranch)}, then run ${setup}`;
	return null;
}

/** A transient client-side challenge proves shared files; independent trees require matching clean Git history. */
export async function verifyFleetProject(
	host: SshHostEndpoint,
	root: string,
	sharedProbe = false,
	readOnly = false,
	sshBinary = "ssh",
	batchBase?: string,
): Promise<FleetProjectVerification> {
	const token = randomUUID();
	const branch = await localGit(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
	const localBranch = branch.exitCode === 0 ? branch.stdout.trim() : null;
	const marker = join(root, `${PROBE_MARKER_PREFIX}${token}`);
	const start = `pancode-project=${token}`;
	let markerWritten = false;
	try {
		if (sharedProbe && !readOnly) {
			try {
				safeResourceWrite(marker, token, { mode: 0o600, durable: false });
				markerWritten = true;
			} catch {
				// A read-only client directory cannot prove shared writes; Git verification is still available.
			}
		}
		const command = [
			`echo ${shellQuote(start)}`,
			`cd ${shellQuote(root)} 2>/dev/null || { echo cwd=missing; exit 0; }`,
			`if ${remoteGit(["rev-parse", "--git-dir"])} >/dev/null 2>&1; then gitdir=yes; ${REMOTE_CHECKOUT_GUARD}; else gitdir=no; fi`,
			// The filter check applies to shared workspaces too. Only independent checkouts need a second history and status.
			...(markerWritten
				? [`if [ "$(cat ${shellQuote(marker)} 2>/dev/null)" = ${shellQuote(token)} ]; then echo shared=yes; exit 0; fi`]
				: []),
			`echo "gitdir=$gitdir"; [ "$gitdir" = yes ] || { echo head=; exit 0; }`,
			`echo "head=$(${remoteGit(["rev-parse", "HEAD"])} 2>/dev/null)"`,
			`echo "roots=$(${remoteGit(["rev-list", "--max-parents=0", "HEAD"])} 2>/dev/null | sort | tr '\\n' ',')"`,
			...remoteBranchFacts(localBranch),
			REMOTE_CHECKOUT_STATUS,
			`if [ -z "$status" ]; then echo clean=yes; else echo clean=no; fi`,
			`echo "dirty=$(printf '%s' "$status" | grep -c .)"`,
		].join("; ");
		// This call comes before the launch, so it also finds out how the host lets PanCode log in.
		const [remote, { head, identity, status, moved }] = await Promise.all([
			runOwnSsh(host, sshBinary, command, { maxOutputBytes: 64_000 }),
			localCheckout(root, batchBase),
		]);
		// A login banner is not evidence, even if it contains a line like "shared=yes".
		const output = remote.stdout.split("\n").map((line) => line.trim());
		const offset = output.indexOf(start);
		const lines = offset < 0 ? [] : output.slice(offset + 1);
		if (lines.includes("refused=executable-config")) {
			return {
				kind: "unverified",
				head,
				reason: "remote Git verification refused executable filter configuration or could not verify it",
			};
		}
		if (lines.includes("refused=status"))
			return { kind: "unverified", head, reason: `could not read Git status on host '${host.id}' at ${root}` };
		if (moved)
			return { kind: "unverified", head, reason: `local HEAD no longer contains the admitted batch base ${head}` };
		// SSH also uses 255 for authentication and host-key errors. Only a transport loss is transient.
		if (
			remote.timedOut ||
			(remote.exitCode === 255 &&
				!/permission denied|host key verification failed|host identification has changed/iu.test(remote.stderr) &&
				/connection (?:timed out|refused|reset|closed)|no route to host|network is unreachable|broken pipe/iu.test(
					remote.stderr,
				))
		) {
			return {
				kind: "unverified",
				head,
				unavailableHost: host.id,
				reason: `host '${host.id}' ${remote.timedOut ? "timed out" : "was unreachable"} during SSH project verification`,
			};
		}
		if (remote.exitCode === 0 && markerWritten && lines.includes("shared=yes"))
			return { kind: "shared", head, reason: null };
		if (head && identity !== null && remote.exitCode === 0 && lines.includes("clean=yes")) {
			if (lines.includes(`roots=${identity}`)) {
				if (status?.exitCode === 0 && status.stdout.trim() === "" && lines.includes(`head=${head}`)) {
					return {
						kind: "independent",
						head,
						reason: "matching clean checkout; mutations require an isolated task worktree and SSH return",
					};
				}
				const value = (prefix: string): string =>
					lines
						.filter((line) => line.startsWith(prefix))
						.at(-1)
						?.slice(prefix.length) ?? "";
				const remoteHead = value("head=");
				if (/^[0-9a-f]{7,64}$/iu.test(remoteHead) && remoteHead !== head) {
					const localShort = head.slice(0, 8);
					const localNote =
						status?.exitCode === 0 && status.stdout.trim() !== "" ? "; local tree also has uncommitted changes" : "";
					// Only a host behind this checkout can be brought along; one with commits of its own is the operator's to reconcile.
					const behind = (await localGit(root, ["merge-base", "--is-ancestor", remoteHead, head])).exitCode === 0;
					const obstacle = behind
						? await hostBranchObstacle({
								host,
								root,
								head,
								localBranch,
								fact: value,
							})
						: HOST_AHEAD;
					const fix = `; ${obstacle ?? "'pancode fleet hosts setup --all --yes' brings it here"}`;
					return {
						kind: "unverified",
						head,
						reason: `project files are not verified: the checkout on host '${host.id}' is clean at ${remoteHead.slice(0, 8)}, local is at ${localShort}; the host checkout must be at ${localShort} with a clean tree${localNote}${fix}`,
					};
				}
			}
		}
		return {
			kind: "unverified",
			head,
			reason: `project files are not verified: ${unverifiedCause({
				hostId: host.id,
				root,
				lines,
				remoteExit: remote.exitCode,
				head,
				identity,
				localDirty:
					status?.exitCode === 0
						? status.stdout
								.split("\n")
								.filter((line) => line.trim() !== "")
								.map((line) => line.slice(3))
						: [],
			})}`,
		};
	} finally {
		if (markerWritten) rmSync(marker, { force: true });
	}
}

/**
 * The one cause that kept a host's checkout from verifying, read from the probe's facts, so the operator fixes that
 * cause instead of rereading the whole rule. The general rule stands when no single fact decides.
 */
function unverifiedCause(input: {
	hostId: string;
	root: string;
	lines: ReadonlyArray<string>;
	remoteExit: number | null;
	head: string | null;
	identity: string | null;
	localDirty: ReadonlyArray<string>;
}): string {
	const { hostId, root, lines, head } = input;
	const value = (prefix: string): string | null =>
		lines
			.filter((line) => line.startsWith(prefix))
			.at(-1)
			?.slice(prefix.length) ?? null;
	const atHead = head !== null ? ` at commit ${head.slice(0, 8)}` : "";
	if (lines.includes("cwd=missing"))
		return `host '${hostId}' has no directory ${root}; clone this project there${atHead}`;
	if (input.remoteExit !== 0 || value("head=") === null)
		return `could not read the checkout at ${root} on host '${hostId}' (ssh exit ${input.remoteExit ?? "none"})`;
	if (head === null)
		return `${root} is not a Git checkout on this machine, so host '${hostId}' needs shared storage at the same path; record a check to verify it`;
	if (lines.includes("gitdir=no"))
		return `${root} on host '${hostId}' is not a Git checkout; clone this project there${atHead}`;
	if (input.identity !== null && value("roots=") !== input.identity)
		return `the checkout at ${root} on host '${hostId}' is a different repository (it shares no root commit with this one)`;
	const remoteDirty = Number.parseInt(value("dirty=") ?? "0", 10);
	if (remoteDirty > 0)
		return `the checkout at ${root} on host '${hostId}' has ${remoteDirty} uncommitted or untracked ${remoteDirty === 1 ? "file" : "files"}; the host checkout must be clean${atHead}, so commit, stash or remove ${remoteDirty === 1 ? "it" : "them"} there`;
	if (input.localDirty.length > 0) {
		const count = input.localDirty.length;
		return `this checkout has ${count} uncommitted or untracked ${count === 1 ? "file" : "files"} (${input.localDirty[0]}${count > 1 ? ", ..." : ""}); host '${hostId}' runs from a clean commit, so commit or stash ${count === 1 ? "it" : "them"} first`;
	}
	return "use shared storage, or the same repository and commit with clean trees at this absolute path; record a check to verify shared storage";
}

export function assertFleetProjectAuthority(
	project: FleetProjectVerification,
	readOnly: boolean,
	isolatedWorktree = false,
): void {
	if (project.unavailableHost !== undefined)
		throw new HostUnavailableError(project.unavailableHost, "did not answer SSH project verification");
	if (project.kind === "unverified") throw new Error(`dispatch: admission denied: ${project.reason}`);
	if (project.kind === "independent" && !readOnly && !isolatedWorktree)
		throw new Error(
			"dispatch: admission denied: this host has an independent checkout; add worktree: true to the writing task for verified SSH change return.",
		);
}
