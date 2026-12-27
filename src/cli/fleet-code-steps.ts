// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `pancode fleet code-steps <rootId> [--json]`: every code step one fleet
 * root settled, oldest first, read from the `code_step.settled` records in the
 * root's run journal (#434). JSON is the records as the read model returns
 * them, each command joined with the argv and cwd it ran under from the step's
 * commands file (code-step-commands.ts), which the content-free journal leaves
 * out; the table keeps the fields an operator scans for. Captured output stays
 * in the step's artifact log under the code-steps directory.
 */

import { pancodeStateDir } from "../core/xdg.js";
import { codeStepDir } from "../domains/dispatch/code-step.js";
import { readCodeStepCommands } from "../domains/dispatch/code-step-commands.js";
import { type CodeStepRowV1, codeStepsReport } from "../domains/telemetry/read-model-runs.js";
import { loadRunTelemetrySource } from "../domains/telemetry/telemetry-source.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { sanitizeBounded } from "./fleet-view-model.js";
import { readCommand } from "./lib/flags.js";
import { leafSpec } from "./lib/help.js";
import { leaves as fleetLeaves } from "./specs/fleet.js";

export function runFleetCodeSteps(args: readonly string[]): number {
	const command = readCommand(leafSpec(fleetLeaves, "fleet code-steps"), args);
	if (typeof command === "number") return command;
	const [rootId] = command.positional;
	let records: CodeStepRowV1[];
	try {
		records = codeStepsReport(loadRunTelemetrySource(pancodeStateDir(), rootId));
	} catch (error) {
		process.stderr.write(
			`code-step records: ${sanitizeCallTargetText(error instanceof Error ? error.message : String(error))}\n`,
		);
		return 1;
	}
	if (command.flags.json) {
		const artifactDir = codeStepDir(rootId);
		const rows = records.map((record) => {
			const ran = readCodeStepCommands(artifactDir, record.stepId, record.runId);
			if (ran === null || ran.length !== record.commands.length) return record;
			return { ...record, commands: record.commands.map((command, index) => ({ ...command, ...ran[index] })) };
		});
		process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
		return 0;
	}
	if (records.length === 0) {
		process.stdout.write(
			`no code steps settled in the journal of fleet root ${sanitizeCallTargetText(rootId)}. one is recorded when a fleet plan runs a deterministic code step.\n`,
		);
		return 0;
	}
	process.stdout.write("EXIT    DURATION STARTED                  STEP                 COMMAND              RUN\n");
	for (const record of records) {
		const exit = record.timedOut
			? "timeout"
			: record.signal !== null
				? `sig:${sanitizeBounded(record.signal, 16)}`
				: String(record.exitCode);
		process.stdout.write(
			`${exit.padEnd(7)} ${`${record.durationMs}ms`.padStart(8)} ${sanitizeCallTargetText(record.startedAt).padEnd(24)} ${sanitizeBounded(record.stepId, 20).padEnd(20)} ${sanitizeBounded(record.commandId, 20).padEnd(20)} ${sanitizeCallTargetText(record.runId)}\n`,
		);
	}
	return 0;
}
