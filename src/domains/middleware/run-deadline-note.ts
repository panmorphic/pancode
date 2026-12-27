// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { clockReserveSeconds, reserveWords } from "../../core/run-stop-line.js";
import { runDeadlineAt } from "../../core/termination-phase.js";
import type { MiddlewareHookRegistration } from "./runtime.js";
import type { MiddlewareEffect } from "./types.js";

const NONE: ReadonlyArray<MiddlewareEffect> = [];

/**
 * Tells a `pancode run --timeout` once, on the first tool result inside the reserve its limits line names, that the
 * time to report has begun. One note and no countdown: a visible countdown makes a model quit early.
 */
export function createRunDeadlineNote(limitSeconds: number): MiddlewareHookRegistration {
	const reserve = clockReserveSeconds(limitSeconds * 1000);
	let told = false;
	return {
		id: "observer.run-deadline",
		description: "says once that the last part of a run's --timeout has begun",
		hooks: ["after_tool"],
		evidence: "clock:run-deadline",
		evaluate(input): ReadonlyArray<MiddlewareEffect> {
			const at = runDeadlineAt();
			if (told || at === null || input.metadata?.nested === true || at - performance.now() > reserve * 1000) return NONE;
			told = true;
			return [
				{
					kind: "annotate_tool_result",
					severity: "warn",
					message: `[PanCode] Less than ${reserveWords(reserve)} of this run's time is left. Report now what is done and what is not.`,
				},
			];
		},
	};
}
