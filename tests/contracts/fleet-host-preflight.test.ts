// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { doesNotMatch, match, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runFleetHostPreflight } from "../../src/domains/dispatch/fleet-preflight.js";
import { verifyFleetProject } from "../../src/domains/dispatch/fleet-project-verification.js";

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
