// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { FleetHostSettings } from "../../core/defaults.js";
import { gitVia } from "../../core/internal-git-run.js";
import { runCommandVector } from "../../core/safe-exec.js";
import { shellQuote } from "../../core/shell-quote.js";
import { pancodeCacheDir } from "../../core/xdg.js";
import {
	HOST_AHEAD,
	hostBranchObstacle,
	REMOTE_CHECKOUT_GUARD,
	REMOTE_CHECKOUT_STATUS,
	remoteBranchFacts,
	remoteGit,
} from "./fleet-project-verification.js";
import { SSH_ANSWER_BOUND_MS } from "./remote-worker-state.js";
import { buildSshArgs } from "./transport.js";

interface FleetHostCheckoutPlan {
	host: FleetHostSettings;
	/** The local Git top level; the host's clone goes to this same absolute path. */
	root: string;
	branch: string;
	head: string;
	/** The local `origin` URL the clone keeps; null leaves the clone without a remote. */
	origin: string | null;
	bundle: string;
	bytes: number;
	cleanup(): void;
}

async function checkoutSource(projectRoot: string) {
	const git = (args: ReadonlyArray<string>, timeoutMs = 10_000) =>
		gitVia(runCommandVector, ["-C", projectRoot, ...args], { timeoutMs });
	const [top, branch, head] = await Promise.all([
		git(["rev-parse", "--show-toplevel"]),
		git(["symbolic-ref", "--quiet", "--short", "HEAD"]),
		git(["rev-parse", "HEAD"]),
	]);
	if (top.exitCode !== 0)
		return {
			refusal: `${projectRoot} is not a Git checkout, so setup cannot create it on the host; give the host shared storage at the same path`,
		};
	const root = top.stdout.trim();
	if (branch.exitCode !== 0)
		return { refusal: `${root} is on a detached HEAD; check out a branch so setup can create the host's checkout` };
	if (head.exitCode !== 0) return { refusal: `${root} has no commit yet; commit once so the host can clone it` };
	return { root, git, branch: branch.stdout.trim(), head: head.stdout.trim() };
}

/**
 * Bundle the checkout's current branch for a host that has no checkout at this path. The host clones it over the
 * SSH channel setup already proved, so it needs no access to the project's remote. A refusal says why no plan exists.
 */
export async function prepareFleetHostCheckout(
	host: FleetHostSettings,
	projectRoot: string,
): Promise<FleetHostCheckoutPlan | { refusal: string }> {
	const source = await checkoutSource(projectRoot);
	if (source.refusal !== undefined) return { refusal: source.refusal };
	const { root, git, branch, head } = source;
	const origin = await git(["config", "--get", "remote.origin.url"]);
	const originUrl =
		origin.exitCode === 0 && origin.stdout.trim() !== "" ? withoutCredentials(origin.stdout.trim()) : null;
	const directory = mkdtempSync(join(pancodeCacheDir(), "fleet-checkout-"));
	try {
		const bundle = join(directory, "project.bundle");
		const created = await git(["bundle", "create", bundle, `refs/heads/${branch}`], 300_000);
		if (created.exitCode !== 0) throw new Error(`could not bundle ${root}: ${created.stderr.trim()}`);
		return {
			host,
			root,
			branch,
			head,
			origin: originUrl,
			bundle,
			bytes: statSync(bundle).size,
			cleanup: () => rmSync(directory, { recursive: true, force: true }),
		};
	} catch (error) {
		rmSync(directory, { recursive: true, force: true });
		throw error;
	}
}

/**
 * The origin URL with no secret in it, so setup never copies a credential to a host or prints one. An HTTP(S) URL loses
 * its whole userinfo, since a token may sit in the user field; any other URL keeps its user (an SSH login such as
 * `git@`) and loses a password. The scp-like `git@host:path` form is not a URL and carries no password.
 */
function withoutCredentials(url: string): string {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return url;
	}
	const web = parsed.protocol === "http:" || parsed.protocol === "https:";
	if (parsed.password === "" && (!web || parsed.username === "")) return url;
	parsed.password = "";
	if (web) parsed.username = "";
	return parsed.toString();
}

function bundleSize(bytes: number): string {
	return bytes < 1024 * 1024 ? `${Math.max(1, Math.ceil(bytes / 1024))} KiB` : `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

export function describeFleetHostCheckout(plan: FleetHostCheckoutPlan): string {
	return [
		`Create the project checkout at ${plan.root} on ${plan.host.id}: branch ${plan.branch} at commit ${plan.head.slice(0, 8)}.`,
		`Transfer a Git bundle of ${plan.branch} (${bundleSize(plan.bytes)}) over SSH; the host needs no access to the project's remote.`,
		plan.origin !== null
			? `Set the clone's origin to ${plan.origin}.`
			: "Leave the clone without a remote, as this checkout has no origin.",
		"Uncommitted local changes are not sent. Setup stops if the path exists on the host; it never overwrites or deletes.",
	].join("\n");
}

/** Clone the bundle at the same path on the host, refusing any existing path, and confirm the clone's commit. */
export async function executeFleetHostCheckout(plan: FleetHostCheckoutPlan): Promise<void> {
	const dest = shellQuote(plan.root);
	const remote =
		plan.origin !== null
			? `git -C "$d" remote set-url origin ${shellQuote(plan.origin)}`
			: `git -C "$d" remote remove origin`;
	// The bundle waits beside the destination, never in the host's /tmp, and goes when the shell exits either way.
	const script = [
		"set -e",
		`d=${dest}`,
		`if [ -e "$d" ] || [ -L "$d" ]; then echo "exists=$d"; exit 3; fi`,
		`p=$(dirname "$d")`,
		`mkdir -p "$p"`,
		`b=$(mktemp "$p/.pancode-checkout-XXXXXX")`,
		`trap 'rm -f "$b"' EXIT`,
		`cat > "$b"`,
		`git -c core.hooksPath=/dev/null clone --quiet --branch ${shellQuote(plan.branch)} "$b" "$d"`,
		remote,
		`echo "head=$(git -C "$d" rev-parse HEAD)"`,
	].join("; ");
	const result = await runCommandVector("ssh", buildSshArgs(plan.host, script), {
		input: readFileSync(plan.bundle),
		timeoutMs: 300_000,
		maxOutputBytes: 64_000,
	});
	if (result.stdout.includes("exists="))
		throw new Error(`${plan.root} already exists on ${plan.host.id}; setup leaves it untouched`);
	if (result.exitCode !== 0)
		throw new Error(`could not create the checkout on ${plan.host.id}: ${result.stderr.trim().split("\n").at(-1) ?? ""}`);
	const head = result.stdout
		.split("\n")
		.find((line) => line.startsWith("head="))
		?.slice("head=".length)
		.trim();
	if (head !== plan.head)
		throw new Error(`the checkout on ${plan.host.id} is at ${head ?? "no commit"}, not ${plan.head.slice(0, 8)}`);
}

interface FleetHostSyncPlan {
	host: FleetHostSettings;
	root: string;
	branch: string;
	/** The branch the host checkout is on; another one than `branch` stays at `from` while the checkout moves to `branch`. */
	fromBranch: string;
	/** The host checkout's commit, which `to` contains. */
	from: string;
	/** Where `branch` stands on the host, also contained in `to`; empty when the host has no such branch yet. */
	target: string;
	to: string;
	commits: number;
	bundle: string;
	bytes: number;
	cleanup(): void;
}

/**
 * A landed change moves this checkout past every host's, and the new commits exist only here and on the host that
 * made them, so a host cannot pull them. Plan to bring a clean host checkout at a commit this HEAD contains to this
 * branch and commit: a fast-forward, after a switch when the host is still on another branch, as every new version
 * branch leaves it. Null when there is nothing to bring: no Git checkout on either side, or the host is current. A
 * refusal names why a host that differs cannot be moved.
 */
export async function prepareFleetHostSync(
	host: FleetHostSettings,
	projectRoot: string,
): Promise<FleetHostSyncPlan | { refusal: string } | null> {
	const local = await checkoutSource(projectRoot);
	if (local.refusal !== undefined) return null;
	const { git, root } = local;
	const probe = await runCommandVector(
		"ssh",
		buildSshArgs(
			host,
			[
				`cd ${shellQuote(root)} 2>/dev/null || exit 0`,
				`head=$(${remoteGit(["rev-parse", "HEAD"])} 2>/dev/null) || exit 0`,
				`[ "$head" != ${shellQuote(local.head)} ] || exit 0`,
				`echo "head=$head"`,
				...remoteBranchFacts(local.branch),
				REMOTE_CHECKOUT_GUARD,
				REMOTE_CHECKOUT_STATUS,
				`echo "dirty=$(printf '%s' "$status" | grep -c .)"`,
			].join("; "),
		),
		{ timeoutMs: SSH_ANSWER_BOUND_MS, maxOutputBytes: 16_000 },
	);
	const value = (prefix: string): string | null =>
		probe.stdout
			.split("\n")
			.find((line) => line.startsWith(prefix))
			?.slice(prefix.length)
			.trim() ?? null;
	const remoteHead = value("head=");
	if (value("refused="))
		return { refusal: `could not verify a clean, safe checkout on ${host.id}; setup leaves it as it is` };
	if (probe.exitCode !== 0 || remoteHead === null || !/^[0-9a-f]{40,64}$/u.test(remoteHead)) return null;
	if (remoteHead === local.head) return null;
	const where = `the checkout at ${root} on host '${host.id}'`;
	const dirty = Number.parseInt(value("dirty=") ?? "", 10);
	if (!Number.isFinite(dirty)) return { refusal: `${where} did not report a clean status; setup leaves it as it is` };
	if (dirty > 0)
		return {
			refusal: `${where} has ${dirty} uncommitted or untracked ${dirty === 1 ? "file" : "files"}, so setup leaves it as it is; commit, stash or remove ${dirty === 1 ? "it" : "them"} there`,
		};
	const contained = await git(["merge-base", "--is-ancestor", remoteHead, local.head]);
	if (contained.exitCode !== 0)
		return {
			refusal: `${where} is at ${remoteHead.slice(0, 8)}, which ${local.branch} at ${local.head.slice(0, 8)} does not contain; ${HOST_AHEAD}`,
		};
	const obstacle = await hostBranchObstacle({
		host,
		root,
		head: local.head,
		localBranch: local.branch,
		fact: (prefix) => value(prefix) ?? "",
	});
	if (obstacle !== null) return { refusal: `setup leaves ${where} as it is: ${obstacle}` };
	const count = await git(["rev-list", "--count", `${remoteHead}..${local.head}`]);
	const directory = mkdtempSync(join(pancodeCacheDir(), "fleet-sync-"));
	try {
		const bundle = join(directory, "sync.bundle");
		const created = await git(["bundle", "create", bundle, `${remoteHead}..refs/heads/${local.branch}`], 300_000);
		if (created.exitCode !== 0) throw new Error(`could not bundle ${root}: ${created.stderr.trim()}`);
		return {
			host,
			root,
			branch: local.branch,
			fromBranch: value("branch=") ?? "",
			from: remoteHead,
			target: value("target=") ?? "",
			to: local.head,
			commits: Number.parseInt(count.stdout.trim(), 10) || 0,
			bundle,
			bytes: statSync(bundle).size,
			cleanup: () => rmSync(directory, { recursive: true, force: true }),
		};
	} catch (error) {
		rmSync(directory, { recursive: true, force: true });
		throw error;
	}
}

export function describeFleetHostSync(plan: FleetHostSyncPlan): string {
	const to = plan.to.slice(0, 8);
	const commits = `${plan.commits} ${plan.commits === 1 ? "commit" : "commits"}`;
	const at = `the checkout at ${plan.root} on ${plan.host.id}`;
	return [
		...(plan.fromBranch === plan.branch
			? [`Fast-forward ${at}: branch ${plan.branch} from ${plan.from.slice(0, 8)} to ${to} (${commits}).`]
			: [
					`Switch ${at} from branch ${plan.fromBranch} to ${plan.branch}, ${plan.target === "" ? `created there at ${to}` : `fast-forwarded there from ${plan.target.slice(0, 8)} to ${to}`} (${commits} ahead of ${plan.fromBranch}).`,
					`Branch ${plan.fromBranch} stays on the host at ${plan.from.slice(0, 8)}.`,
				]),
		`Transfer a Git bundle of those commits (${bundleSize(plan.bytes)}) over SSH; the host needs no access to the project's remote.`,
		"Setup stops if the host checkout moves or gains changes first; it never merges, rebases or discards.",
	].join("\n");
}

/** Fetch the bundle into the host checkout and move it, after confirming the host still stands where the plan saw it. */
export async function executeFleetHostSync(plan: FleetHostSyncPlan): Promise<void> {
	const g = remoteGit([]);
	const branch = shellQuote(plan.branch);
	const switches = plan.fromBranch !== plan.branch;
	const assertUnmoved = [
		`[ "$(${g} symbolic-ref --quiet HEAD)" = ${shellQuote(`refs/heads/${plan.fromBranch}`)} ]`,
		`[ "$(${g} rev-parse HEAD)" = ${shellQuote(plan.from)} ]`,
		...(switches
			? [
					`[ "$(${g} rev-parse --verify --quiet ${shellQuote(`refs/heads/${plan.branch}`)})" = ${shellQuote(plan.target)} ]`,
				]
			: []),
	];
	const assertBranch = `${assertUnmoved.join(" && ")} || { echo moved=yes; exit 3; }`;
	// The bundle waits inside the checkout's own Git directory, never in the host's /tmp.
	const script = [
		"set -e",
		`cd ${shellQuote(plan.root)}`,
		assertBranch,
		`gitdir=$(${g} rev-parse --absolute-git-dir)`,
		`b=$(mktemp "$gitdir/pancode-sync-XXXXXX")`,
		`trap 'rm -f "$b"' EXIT`,
		`cat > "$b"`,
		// A branch switch at the same commit must not retarget a reviewed fast-forward during the transfer.
		assertBranch,
		REMOTE_CHECKOUT_GUARD,
		REMOTE_CHECKOUT_STATUS,
		`[ -z "$status" ] || { echo dirty=yes; exit 3; }`,
		// Fetching into the other branch creates it or moves it forward only, and Git refuses that for a branch another
		// worktree holds, which `checkout -B` does not before Git 2.44.
		`${g} -c core.hooksPath=/dev/null fetch --quiet "$b" ${switches ? shellQuote(`refs/heads/${plan.branch}:refs/heads/${plan.branch}`) : branch}`,
		// The status above leaves out ignored files, and Git overwrites those by default where the new commit tracks one.
		switches
			? `${g} -c core.hooksPath=/dev/null checkout --quiet --no-overwrite-ignore ${branch} --`
			: `${g} -c core.hooksPath=/dev/null merge --ff-only --quiet --no-overwrite-ignore ${shellQuote(plan.to)}`,
		`echo "head=$(${g} rev-parse HEAD)"`,
	].join("; ");
	const result = await runCommandVector("ssh", buildSshArgs(plan.host, script), {
		input: readFileSync(plan.bundle),
		timeoutMs: 300_000,
		maxOutputBytes: 64_000,
	});
	if (result.stdout.includes("moved=yes"))
		throw new Error(`the checkout on ${plan.host.id} moved since the preview; setup left it as it is`);
	if (result.stdout.includes("dirty=yes"))
		throw new Error(`the checkout on ${plan.host.id} gained uncommitted changes; setup left it as it is`);
	if (result.stdout.includes("refused="))
		throw new Error(`could not verify a clean, safe checkout on ${plan.host.id}; setup left it as it is`);
	if (result.exitCode !== 0)
		throw new Error(
			`could not move the checkout on ${plan.host.id} to ${plan.branch}: ${result.stderr.trim().replace(/\s*\n\s*/gu, " ")}`,
		);
	const head = result.stdout
		.split("\n")
		.find((line) => line.startsWith("head="))
		?.slice("head=".length)
		.trim();
	if (head !== plan.to)
		throw new Error(`the checkout on ${plan.host.id} is at ${head ?? "no commit"}, not ${plan.to.slice(0, 8)}`);
}
