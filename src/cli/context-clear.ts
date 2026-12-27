// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { formatContextOperationResult } from "../core/context-operation.js";
import { runContextClear } from "../domains/context/index.js";
import { clearOperationFacts } from "../domains/context/operation-result.js";
import {
	ACCUMULATED_CONTEXT_PATHS,
	contextResetPreview,
	PRESERVED_CONTEXT_PATHS,
} from "../domains/context/reset-paths.js";
import { createContextCliOperation } from "./context-progress.js";
import { confirmAction } from "./lib/confirm.js";
import { readCommand } from "./lib/flags.js";
import { leafSpec } from "./lib/help.js";
import { leaves as contextLeaves } from "./specs/context.js";

const REMOVED_LIST = ACCUMULATED_CONTEXT_PATHS.join(", ");
const PRESERVED_LIST = PRESERVED_CONTEXT_PATHS.join(", ");

const HELP = `Usage:
  pancode ${leafSpec(contextLeaves, "context reset").usage}

Clear accumulated project context owned by the context engine:
${REMOVED_LIST}.

Preserves by default: ${PRESERVED_LIST}.

Options:
  --all       also remove the local PANCODE.md after a second confirmation; overrides stay human-owned
  --yes, -y   answer every confirmation, required when stdin is not a terminal
`;

export async function runContextClearCommand(args: string[]): Promise<number> {
	const command = readCommand(leafSpec(contextLeaves, "context reset"), args, HELP);
	if (typeof command === "number") return command;
	const { all = false, yes: assumeYes = false } = command.flags;
	const cwd = process.cwd();
	const preview = contextResetPreview(cwd);
	const confirmQuestion =
		preview.removes.length > 0
			? `Clear ${preview.removes.join(", ")}?`
			: "No accumulated context found to clear; continue?";
	const operation = createContextCliOperation("context-clear");
	// Only the reset question decides the exit code; declining the optional PANCODE.md removal still resets.
	let deniedExitCode: number | null = null;
	const confirmReset = async (): Promise<boolean> => {
		const outcome = await confirmAction({ question: confirmQuestion, yes: assumeYes });
		if (outcome.proceed) return true;
		deniedExitCode = outcome.exitCode;
		if (outcome.slug === "confirmation_required") {
			process.stderr.write("pancode context reset: confirmation required; pass --yes without a terminal\n");
		}
		return false;
	};
	try {
		const result = await runContextClear({
			cwd,
			all,
			confirmedTargets: preview.removes,
			io: {
				stdout: (s) => process.stdout.write(s),
				stderr: (s) => process.stderr.write(s),
			},
			confirmContext: confirmReset,
			confirmAll: async () => (await confirmAction({ question: "Also remove PANCODE.md?", yes: assumeYes })).proceed,
		});
		process.stdout.write(
			`${formatContextOperationResult(operation.finish(result.action === "cancelled" ? "cancelled" : "completed", result.action === "cancelled" ? "Reset canceled" : "Context reset finished", { facts: clearOperationFacts(result) }))}\n`,
		);
		return deniedExitCode ?? 0;
	} catch (err) {
		operation.finish("failed", err instanceof Error ? err.message : String(err));
		process.stderr.write(`pancode context reset failed: ${err instanceof Error ? err.message : String(err)}\n`);
		return 1;
	}
}
