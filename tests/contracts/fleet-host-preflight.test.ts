// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { doesNotMatch, match, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runFleetHosts } from "../../src/cli/fleet-hosts.js";
import { readPancodeVersion } from "../../src/core/package-root.js";
import { installedBuildId } from "../../src/core/running-build.js";
import { addFleetHost } from "../../src/domains/dispatch/fleet-hosts.js";
import { readFleetPreflightRecords, runFleetHostPreflight } from "../../src/domains/dispatch/fleet-preflight.js";
import { verifyFleetProject } from "../../src/domains/dispatch/fleet-project-verification.js";
import { applyTaskWorktree, createTaskWorktree } from "../../src/domains/dispatch/worktree/task-worktree.js";
import { runDoctorFleetChecks } from "../../src/domains/install/doctor/fleet.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

function git(root: string, ...args: string[]): string {
	return execFileSync("git", ["-C", root, "-c", "user.name=test", "-c", "user.email=t@example.invalid", ...args], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

function independentCheckouts() {
	const dir = mkdtempSync(join(tmpdir(), "fleet-waves-"));
	const root = join(dir, "project");
	git(dir, "init", "-q", "-b", "main", root);
	git(root, "commit", "--allow-empty", "-qm", "base");
	const base = git(root, "rev-parse", "HEAD");
	const ssh = join(dir, "ssh");
	// Execute the real remote command against a separate clone at the host's version of the same path.
	writeFileSync(
		ssh,
		`#!/usr/bin/env node
const fs = require("node:fs"), cp = require("node:child_process");
const [host, command] = process.argv.slice(-2);
const root = ${JSON.stringify(root)}, remote = ${JSON.stringify(dir)} + "/" + host;
const mapped = command.replaceAll(root, remote);
const result = cp.spawnSync("sh", ["-c", mapped], { stdio: "inherit" });
process.exit(result.status ?? 1);
`,
		{ mode: 0o700 },
	);
	const clone = (id: string) => {
		const host = { id, host: `${id}.invalid` };
		const path = join(dir, host.host);
		git(dir, "clone", "--no-local", "-q", root, path);
		return { host, path };
	};
	return { dir, root, base, ssh, clone };
}

test("a later independent worktree verifies at batch admission, not a sibling's new HEAD", {
	skip: process.platform === "win32",
}, async (t) => {
	const env = await isolatePancodeEnv();
	t.after(() => env.restore());
	const { root, base, ssh, clone } = independentCheckouts();
	const { host, path } = clone("late");
	const verify = () => verifyFleetProject(host, root, true, false, ssh, base);
	const first = await createTaskWorktree(root, "first", base);
	writeFileSync(join(first.path, "first.txt"), "one");
	strictEqual((await applyTaskWorktree({ worktree: first, apply: "merge", authoredPaths: null })).applied, true);
	strictEqual((await verifyFleetProject(host, root, true, false, ssh)).kind, "unverified");
	strictEqual((await verify()).kind, "independent");
	const later = await createTaskWorktree(root, "later", base);
	strictEqual(existsSync(join(later.path, "first.txt")), false);
	writeFileSync(join(later.path, "later.txt"), "two");
	strictEqual((await applyTaskWorktree({ worktree: later, apply: "merge", authoredPaths: null })).applied, true);
	strictEqual(readFileSync(join(root, "first.txt"), "utf8"), "one");
	strictEqual(readFileSync(join(root, "later.txt"), "utf8"), "two");
	writeFileSync(join(root, "dirty"), "local");
	strictEqual((await verify()).kind, "unverified");
	git(root, "add", "dirty");
	git(root, "commit", "-qm", "local");
	writeFileSync(join(path, "dirty"), "remote");
	strictEqual((await verify()).kind, "unverified");
	git(path, "add", "dirty");
	git(path, "commit", "-qm", "remote");
	strictEqual((await verify()).kind, "unverified");
});

test("one SSH preflight keeps connection credentials out of the version command, argv and record", {
	skip: process.platform === "win32",
}, async () => {
	const root = mkdtempSync(join(tmpdir(), "fleet-preflight-"));
	const sshBinary = join(root, "ssh");
	writeFileSync(
		sshBinary,
		`#!/bin/sh
export HOME=$(dirname "$0")
export XDG_STATE_HOME="$HOME"
printf 'call\\n' >> "$HOME/calls"
printf '%s\\n' "$@" >> "$HOME/argv"
for command do :; done
export NODE_OPTIONS="--require=\\"$HOME/listing.cjs\\""
exec sh -c "pancode() { :; }; $command"
`,
		{ mode: 0o700 },
	);
	writeFileSync(
		join(root, "listing.cjs"),
		`global.fetch = async (_, options) => new Response(JSON.stringify({ data: [{ id: 'm' }] }), {
			status: options.headers.authorization === 'Bearer fixture-token' ? 200 : 401,
		});`,
	);
	const record = await runFleetHostPreflight(
		{
			id: "gpu",
			host: "gpu.invalid",
			pancodeVersionCommand: `cat > "$HOME/version-stdin"; echo 0.0.1`,
		},
		root,
		{
			sshBinary,
			connections: [
				{
					id: "fixture",
					runtimeId: "openai",
					url: "https://fixture.invalid",
					wireModelId: "m",
					listing: "openai",
					headers: { authorization: "Bearer fixture-token" },
				},
			],
		},
	);
	strictEqual(record.connections[0]?.modelAvailable, "true");
	strictEqual(readFileSync(join(root, "version-stdin"), "utf8"), "");
	doesNotMatch(readFileSync(join(root, "argv"), "utf8"), /fixture-token/);
	doesNotMatch(JSON.stringify(record), /fixture-token/);
	strictEqual(readFileSync(join(root, "calls"), "utf8"), "call\n");
	strictEqual(record.ok, false);
	match(record.detail ?? "", /version mismatch .*pancode fleet hosts setup gpu --yes/);
});

test("setup --all records a ready host while a peer is away; doctor keeps the existing machine holder", {
	skip: process.platform === "win32",
}, async (t) => {
	const home = await isolatePancodeEnv();
	const cwd = process.cwd();
	t.after(() => {
		process.chdir(cwd);
		home.restore();
	});
	process.chdir(mkdtempSync(join(tmpdir(), "fleet-empty-")));
	process.env.PATH = `${home.dir}:${process.env.PATH}`;
	writeFileSync(
		join(home.dir, "ssh"),
		`#!/bin/sh
dir=$(dirname "$0")
while [ "$1" != -- ]; do shift; done
if [ "$2" = away.invalid ] && [ ! -e "$dir/online" ]; then
  tries=0
  while [ ! -f "$dir/state/fleet-preflight.json" ] && [ "$tries" -lt 200 ]; do
    sleep 0.025
    tries=$((tries+1))
  done
  [ ! -f "$dir/state/fleet-preflight.json" ] || touch "$dir/overlap"
  exit 255
fi
case "$3" in
  *pancode-preflight/*)
    printf '%s\\n' pancode-preflight/1 cwd=ok state=ok machine=1234567890abcdef pancode=${readPancodeVersion()} build=${installedBuildId() ?? ""}
    ;;
  *) exec sh -c "$3" ;;
esac
`,
		{ mode: 0o700 },
	);
	for (const id of ["away", "ready"]) addFleetHost({ id, host: `${id}.invalid`, maxWorkers: 1 });
	strictEqual(await runFleetHosts(["setup", "--all"]), 1);
	strictEqual(existsSync(join(home.dir, "overlap")), true);
	strictEqual(readFleetPreflightRecords()[0]?.hostId, "ready");
	writeFileSync(join(home.dir, "online"), "");
	await runDoctorFleetChecks(".", { fix: true });
	const records = readFleetPreflightRecords();
	strictEqual(records.find((r) => r.hostId === "ready")?.ok, true);
	match(records.find((r) => r.hostId === "away")?.detail ?? "", /same machine as host 'ready'/);
});

test("project verification ignores login banners, checks filters before shared storage and removes its marker", {
	skip: process.platform === "win32",
}, async () => {
	const root = mkdtempSync(join(tmpdir(), "fleet-project-"));
	const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
	git("init", "-q");
	git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "root");
	const bin = mkdtempSync(join(tmpdir(), "fleet-login-"));
	const ssh = join(bin, "ssh");
	const host = { id: "remote", host: "remote.invalid" };
	writeFileSync(
		ssh,
		`#!/bin/sh
echo shared=yes
echo clean=yes
for command do :; done
exec sh -c "$command"
`,
		{ mode: 0o700 },
	);
	strictEqual((await verifyFleetProject(host, root, true, true, ssh)).kind, "independent");
	writeFileSync(join(root, "untracked"), "dirty");
	strictEqual((await verifyFleetProject(host, root, true, true, ssh)).kind, "unverified");
	strictEqual((await verifyFleetProject(host, root, true, false, ssh)).kind, "shared");
	git("config", "filter.fixture.clean", "cat");
	const refused = await verifyFleetProject(host, root, true, false, ssh);
	strictEqual(refused.kind, "unverified");
	match(refused.reason ?? "", /executable filter/);
	strictEqual(
		readdirSync(root).some((file) => file.includes("pancode-fleet-probe")),
		false,
	);
});
