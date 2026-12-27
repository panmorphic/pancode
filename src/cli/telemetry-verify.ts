// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFile } from "node:fs/promises";
import { telemetryImportedStateDir } from "../core/telemetry/paths.js";
import { pancodeStateDir } from "../core/xdg.js";
import type { SealVerdict } from "../domains/telemetry/seal.js";
import { describeSealMismatch, readTelemetryScopeFiles, verifyTelemetryScope } from "../domains/telemetry/seal.js";
import { printError } from "./argv.js";
import { readCommand } from "./lib/flags.js";
import { leafSpec } from "./lib/help.js";
import { leaves as telemetryLeaves } from "./specs/telemetry.js";
import { resolveSessionSelector, resolveTelemetryTarget } from "./telemetry-target.js";

function describe(path: string, verdict: SealVerdict): string {
	if (verdict.status === "unsealed")
		return `unsealed ${path}: ${verdict.reason === "no-journal" ? "no journal" : "no bundle.json (live or never sealed)"}`;
	if (verdict.status === "failed") return `failed ${path}: ${describeSealMismatch(verdict.mismatch)}`;
	return `verified ${verdict.scope.kind} ${verdict.scope.id}: sealed ${verdict.sealedAt}, ${verdict.records} lines in ${verdict.segments} segment(s), ${verdict.objects} object(s), head ${verdict.seal.head}`;
}

/** A share archive verifies as a whole: its manifest, then every bundle it carries (#434). */
async function verifyArchive(path: string, json: boolean): Promise<number> {
	const { verifyShareArchive } = await import("../domains/telemetry/share.js");
	const check = verifyShareArchive(await readFile(path));
	if (json) {
		const scopes = check.scopes.map(({ kind, id, verdict }) => ({ kind, id, ...verdict }));
		process.stdout.write(
			`${JSON.stringify({ path, archive: true, status: check.failure === null ? "verified" : "failed", failure: check.failure, manifest: check.manifest, scopes }, null, 2)}\n`,
		);
	} else {
		for (const scope of check.scopes) process.stdout.write(`${describe(`${scope.kind} ${scope.id}`, scope.verdict)}\n`);
		const manifest = check.manifest;
		process.stdout.write(
			check.failure === null && manifest
				? `verified archive ${path}: ${manifest.scopes.length} scope(s), profile ${manifest.profile}, source ${manifest.installId}, PanCode ${manifest.pancodeVersion}\n`
				: `failed archive ${path}: ${check.failure}\n`,
		);
	}
	return check.failure === null ? 0 : 1;
}

/** Exit 0 verified, 1 failed, unsealed or missing/unreadable scope, 2 on usage errors (#434). */
export async function runTelemetryVerify(argv: ReadonlyArray<string>, help: string): Promise<number> {
	const read = readCommand(leafSpec(telemetryLeaves, "telemetry verify"), argv, help);
	if (typeof read === "number") return read;
	const { json = false, run: runId, imported } = read.flags;
	const target: string | undefined = read.positional[0];
	let path: string;
	try {
		const stateDir = imported === undefined ? pancodeStateDir() : telemetryImportedStateDir(pancodeStateDir(), imported);
		let selector = (runId ?? target) as string;
		if (runId === undefined && target !== undefined && !target.includes("/") && !target.includes("\\")) {
			const selected = resolveSessionSelector(stateDir, target);
			if ("id" in selected) {
				selector = selected.id;
			} else {
				const bare = resolveTelemetryTarget(stateDir, target, "session", { allowBareArchive: true });
				if (bare.kind === "archive") return await verifyArchive(bare.path, json);
				printError(selected.miss);
				return 1;
			}
		}
		const resolved = resolveTelemetryTarget(stateDir, selector, runId === undefined ? "session" : "run", {
			allowBareArchive: true,
		});
		path = resolved.path;
		if (resolved.kind === "archive") return await verifyArchive(path, json);
		if (!resolved.exists) {
			printError(`no telemetry scope for ${selector} at ${path}`);
			return 1;
		}
	} catch (error) {
		printError(`cannot read telemetry ${runId ?? target}: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
	let verdict: SealVerdict;
	try {
		verdict = verifyTelemetryScope(await readTelemetryScopeFiles(path));
	} catch (error) {
		printError(`cannot read telemetry scope ${path}: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
	process.stdout.write(json ? `${JSON.stringify({ path, ...verdict }, null, 2)}\n` : `${describe(path, verdict)}\n`);
	return verdict.status === "verified" ? 0 : 1;
}
