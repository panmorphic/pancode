// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { doesNotMatch, match, strictEqual } from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runFleetHostPreflight } from "../../src/domains/dispatch/fleet-preflight.js";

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
