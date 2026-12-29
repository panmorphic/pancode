// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * What a native worker run observed and changed: the read spans and grep lines that ground its
 * result, the workspace effects a mutation report is judged against, the recalls of evicted
 * observations, and the thrash note that tells a stalled run to write or report.
 */

import {
	type CallFact,
	callFactsIn,
	citeCallFact,
	nextRevisionFromCallFacts,
	preExecutionSettlementOf,
} from "../../core/call-fact.js";
import { observedToolCallOrigin, telemetryContext, withToolTelemetryContext } from "../../core/telemetry/context.js";
import { telemetryHub } from "../../core/telemetry/hub.js";
import { ToolNames } from "../../core/tool-names.js";
import { effectiveToolCall, gatewayChainReceipts } from "../../core/tool-surface.js";
import { isRecord } from "../../core/type-guards.js";
import {
	groundClaimedValidations,
	missingFailedChecks,
	validationClaimCommand,
} from "../../domains/dispatch/validation-grounding.js";
import { contractDeclaresTaskGates, extractTaskGates } from "../../domains/safety/checks/task-gates.js";
import { readCommand } from "../../domains/safety/command-reading.js";
import { checkIdentity, observedValidationCommand } from "../../domains/safety/protected-artifacts.js";
import {
	createRunEffectsRecorder,
	type RunEffectsRecorder,
	recordToolExecutionEffects,
} from "../../domains/safety/run-effects.js";
import { createToolCallFacts } from "../../domains/safety/tool-call-facts.js";
import type { AgentEvent } from "../types.js";
import {
	chainStepVisibleText,
	type ReadCitationRequest,
	readCitationRequest,
	recordObservedGrep,
	recordObservedRead,
} from "../worker-grounding.js";
import type { WorkerRunInput } from "../worker-run-types.js";
import { THRASH_RECALL_LIMIT, thrashHostNote } from "../worker-thrash-note.js";
import { createThrashOutcome } from "../worker-thrash-outcome.js";
import { INTERNAL_HELPER_RESULT_TOOL } from "../worker-tools.js";
import type { WorkerRunScope } from "./scope.js";

/** An unsettled chain is diagnostic only. Never promote the status printed by a later step to a pass. */
function hiddenChecks(facts: readonly CallFact[]): Map<string, string> {
	const revision = nextRevisionFromCallFacts(facts);
	const commands = new Map<string, string>();
	for (const fact of callFactsIn(facts)) {
		if (
			fact.delivery !== "ran" ||
			fact.revision !== revision ||
			!fact.check ||
			(fact.check.settled && !fact.check.members) ||
			fact.check.observedOnly
		)
			continue;
		const { name } = fact.check;
		const steps = readCommand(name).checkSteps;
		for (const step of steps) {
			// A failing `check | head` is unsettled, but its observed name has already lost the pipe.
			if (!step.joinedBy && !(steps.length === 1 && fact.outcome === "failed")) continue;
			const command = observedValidationCommand(name.slice(step.tokens[0]?.start, step.tokens.at(-1)?.end));
			const identity = checkIdentity(command);
			if (!fact.check.members?.some((member) => member.identity === identity)) commands.set(identity, command);
		}
	}
	return commands;
}

/** Use the grader's claim matcher before the worker leaves. The host still grades the answer it actually gets. */
export function workerCheckRepair(
	input: WorkerRunInput,
	output: string | null,
	effects: RunEffectsRecorder,
	settledFacts: readonly CallFact[] = [],
): string | null {
	const kind = input.resultContract?.kind;
	if (!kind || output === null) return null;
	const fresh = effects.checkFreshness();
	const currentChecks = effects.currentCheckCalls();
	const grounding = groundClaimedValidations({
		cwd: input.cwd ?? process.cwd(),
		contractKind: kind,
		output,
		executedCommands: fresh.verificationCommands,
		verifyRuns: fresh.verifyRuns,
		currentChecks,
		executedCheckingCalls: currentChecks.length,
		readOnly: input.readOnly === true,
		...(contractDeclaresTaskGates(kind) ? { taskGates: extractTaskGates(input.task).gates } : {}),
	});
	const omitted = kind === "mutation-report" ? missingFailedChecks(output, currentChecks) : [];
	if (!grounding?.ungrounded.length && !omitted.length) return null;
	const quote = (name: string) => JSON.stringify(name.slice(0, 256));
	const hidden = hiddenChecks(settledFacts);
	const facts = (grounding?.ungrounded ?? []).map((name) => {
		const failure = grounding?.refuted?.find((entry) => entry.name === name);
		if (failure)
			return `Check ${quote(failure.check)} ran here and failed; your report lists ${quote(name)} as passed. Correct the entry.`;
		const command = hidden.get(checkIdentity(validationClaimCommand(name, input.cwd ?? process.cwd())));
		if (command)
			return `${JSON.stringify(command)} ran, but a command after it hid its exit code, so it does not count. Run it once more on its own, without "; echo" or a pipe, then submit the report.`;
		return `Your report lists ${quote(name)} as passed, but this run has no matching check on the final tree. Run it if allowed, otherwise remove the claim or report it as not run.`;
	});
	for (const name of omitted)
		facts.push(
			`Check ${quote(name)} ran and failed. Include it in validations with "passed":false and "baseline":false. It is fine to report failures outside your scope; do not edit those files.`,
		);
	return facts.join(" ");
}

export function createWorkerEvidence(scope: WorkerRunScope) {
	const { input, phase, contractCwd, workerSettings, workerCanWrite, workerCanPlan } = scope;
	// CLI-H3: recalls of this run's evictions, the window the last request was fitted to, whether a request reached
	// the thrash share of it, and whether the one host turn has gone out.
	let evictedRecalls = 0;
	const pendingRecallCalls = new Set<string>();
	let thrashNudged = false;
	// X3: the read-only streak a writer worker reached when the read-streak rule handed it the second step, whether
	// the streak note went out, and whether it still stands (no progress since), which holds back the other causes.
	let streakNudged = false;

	/** Read tool call id -> what was asked for, pending that call's result. */
	const pendingReadCitations = new Map<string, ReadCitationRequest>();
	/** Grep call ids, direct or through gateway op=call, pending their results. */
	const pendingGrepCalls = new Set<string>();
	// The write-side equivalent: what this run changed and what it validated,
	// so a mutation report is judged against the run instead of believed. Scratch roots read as the orchestrator's copy
	// reads them, so a check logged under one is output in both recorders (x6-8).
	// X4: the thrash note's settlement, from the request that carries it to the change or report that answers it.
	const thrashOutcome = createThrashOutcome({ context: input.telemetryContext });
	const runEffects = createRunEffectsRecorder(contractCwd, {
		scratchRoots: workerSettings.safety.scratchRoots,
	});
	const callFacts = createToolCallFacts(contractCwd, workerSettings.safety.scratchRoots);
	const startedCallArgs = new Map<string, unknown>();
	const settledCallFacts = new Map<string, CallFact>();
	const settledFacts: CallFact[] = [];
	const noteToolSettled = (toolCallId: string, fact: CallFact): void => {
		settledCallFacts.set(toolCallId, fact);
		if (fact.changes.kind !== "none") thrashOutcome.changed(toolCallId);
	};

	const observeChainChildren = (toolName: string, result: unknown, fact: CallFact | undefined): void => {
		for (const child of gatewayChainReceipts(toolName, result, fact)) {
			if (child.fact?.delivery === "refused" || child.fact?.delivery === "held") {
				if (child.admission.blockReason !== undefined) scope.observeBoundReason(child.admission.blockReason);
				continue;
			}
			if (child.fact?.delivery !== "ran" || child.fact.outcome !== "passed") continue;
			const visibleText = chainStepVisibleText(child);
			if (child.capability === ToolNames.Read) {
				const request = readCitationRequest(child.args);
				if (request !== null) recordObservedRead(contractCwd, scope.observedReadRanges, request, child.result, visibleText);
			} else if (
				child.capability === ToolNames.Grep ||
				child.capability === ToolNames.Bash ||
				child.capability === ToolNames.CodeNav
			)
				recordObservedGrep(scope.observedGrepLines, child.result.details, visibleText);
		}
	};

	const onToolEvent = (event: AgentEvent): void => {
		// Read spans this run actually observed. They ground the terminal result
		// (a cited line has to fall inside one) and they are handed back verbatim
		// in a repair round, so re-emitting findings never invites invention.
		// Effects and grounding come from the capability operations that
		// settled: a gateway op=call as the capability it ran, a chain as each
		// admitted child, once each. Provider replay keeps the wire records.
		// The result submission is this run's handoff, never a workspace call, so it opens no write record (C-14).
		if (
			event.type === "tool_execution_start" &&
			!(scope.helperToolAvailable && event.toolName === INTERNAL_HELPER_RESULT_TOOL)
		) {
			recordToolExecutionEffects(runEffects, event);
		}
		// After the effects, so a call that changed the workspace has settled the note under its own id first.
		thrashOutcome.observe(event);
		if (event.type === "tool_execution_start") {
			startedCallArgs.set(event.toolCallId, event.args);
			const call = effectiveToolCall(event.toolName, event.args);
			if (call.toolName === ToolNames.Read) {
				const request = readCitationRequest(call.args);
				if (request !== null) pendingReadCitations.set(event.toolCallId, request);
			} else if (
				call.toolName === ToolNames.Grep ||
				call.toolName === ToolNames.Bash ||
				call.toolName === ToolNames.CodeNav
			) {
				// A bash `grep -n` or `code_nav` reports the lines it printed as observedLines, as the grep tool does (FL-12).
				pendingGrepCalls.add(event.toolCallId);
			} else if (
				call.toolName === ToolNames.Context &&
				call.args?.scope === "recall" &&
				typeof call.args.ref === "string"
			) {
				pendingRecallCalls.add(event.toolCallId);
			}
		}
		if (event.type === "tool_execution_end") {
			const startedArgs = startedCallArgs.get(event.toolCallId);
			startedCallArgs.delete(event.toolCallId);
			let fact = settledCallFacts.get(event.toolCallId);
			settledCallFacts.delete(event.toolCallId);
			if (fact === undefined && !(scope.helperToolAvailable && event.toolName === INTERNAL_HELPER_RESULT_TOOL)) {
				const delivery = preExecutionSettlementOf(event.result) ?? "not_started";
				fact = callFacts.settlePreExecution(
					event.toolCallId,
					event.toolName,
					isRecord(startedArgs) ? startedArgs : undefined,
					delivery,
				);
				Object.assign(event, { fact });
				const ctx = withToolTelemetryContext(
					{
						...(input.telemetryContext !== undefined
							? {
									runId: input.telemetryContext.runId,
									...(input.telemetryContext.sessionId === null ? {} : { sessionId: input.telemetryContext.sessionId }),
									...(input.telemetryContext.turnId === undefined ? {} : { turnId: input.telemetryContext.turnId }),
								}
							: {}),
						toolCallId: event.toolCallId,
						...observedToolCallOrigin(scope.agent.state.messages, event.toolCallId),
					},
					telemetryContext,
				);
				if (ctx !== undefined) {
					telemetryHub().emit(
						"tool.settled",
						{
							tool: event.toolName,
							...(delivery === "refused"
								? { outcome: "blocked" as const, blocked: "refused" as const }
								: { outcome: "error" as const }),
							durationMs: 0,
							fact: citeCallFact(fact),
						},
						ctx,
					);
				}
			}
			if (fact) {
				if (fact.delivery === "running") {
					scope.runningCommands ??= new Set();
					scope.runningCommands.add(fact.of ?? event.toolCallId);
				} else if (fact.of && fact.delivery === "ran") scope.runningCommands?.delete(fact.of);
				settledFacts.push(fact);
				recordToolExecutionEffects(runEffects, { ...event, fact });
			}
			const passed = fact?.delivery === "ran" && fact.outcome === "passed";
			const request = pendingReadCitations.get(event.toolCallId);
			pendingReadCitations.delete(event.toolCallId);
			const grepped = pendingGrepCalls.delete(event.toolCallId);
			if (passed) {
				if (request !== undefined) recordObservedRead(contractCwd, scope.observedReadRanges, request, event.result);
				if (grepped) recordObservedGrep(scope.observedGrepLines, (event.result as { details?: unknown } | null)?.details);
			}
			observeChainChildren(event.toolName, event.result, fact);
			// Only a recall whose Fact says it ran and passed brings evicted content back.
			if (pendingRecallCalls.delete(event.toolCallId) && passed) evictedRecalls += 1;
			// One recall or context host turn per run and one streak turn per run, delivered after this tool batch, never
			// once the run is answering or bound. A standing streak note holds back the other causes until progress.
			const thrashCause =
				evictedRecalls > THRASH_RECALL_LIMIT
					? ("recall" as const)
					: scope.contextPressureCrossed && callFacts.revision() === 0
						? ("context" as const)
						: null;
			const cause =
				thrashCause !== null && !thrashNudged && !scope.streakNoteOpen
					? thrashCause
					: scope.readStreakEscalated > 0 && !streakNudged && !thrashNudged
						? ("streak" as const)
						: null;
			if (
				cause !== null &&
				!phase.toolsLocked &&
				!phase.resultForced &&
				phase.sealedBy === null &&
				phase.lastRound === null
			) {
				if (cause === "streak") {
					streakNudged = true;
					scope.streakNoteOpen = true;
				} else thrashNudged = true;
				scope.agent.steer({
					role: "user",
					content: thrashHostNote(
						cause,
						cause === "streak" ? scope.readStreakEscalated : evictedRecalls,
						workerCanWrite,
						input.role !== undefined,
						workerCanPlan,
					),
					timestamp: Date.now(),
				});
				process.stderr.write(
					`[worker] thrash guard: ${cause === "recall" ? `${evictedRecalls} recalls of evicted observations` : cause === "streak" ? `${scope.readStreakEscalated} read-only calls in a row` : "context past the thrash share with no change"}; told the worker to write now or report\n`,
				);
				if (input.telemetryContext)
					telemetryHub().emit(
						"middleware.fired",
						{
							firingId: thrashOutcome.fire(),
							hook: "after_tool",
							phase: "sync",
							ruleId: "worker.thrash",
							effects: ["inject_reminder"],
							severity: "warn",
							evidence:
								cause === "recall"
									? "count:evicted-recall@worker"
									: cause === "streak"
										? "count:read-class-calls@worker"
										: "share:context-window@worker",
							...(cause === "recall" ? { tool: ToolNames.Context } : {}),
						},
						input.telemetryContext,
					);
			}
			// The streak's second step is judged at the tool end that raised it, never carried to a later call.
			scope.readStreakEscalated = 0;
		}
	};

	return { thrashOutcome, runEffects, callFacts, settledFacts, noteToolSettled, onToolEvent };
}
