// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * A native worker run's terminal result: the helper tool the result is submitted through, the
 * checks that accept or refuse a submission, the batch and phase rules for the call that carries it,
 * and the bounded repair rounds a refused or malformed result gets, by reading first when evidence is
 * missing.
 */

import { Type } from "typebox";
import { turnAuthoredChecks } from "../../core/call-fact.js";
import { parseJsonObjectPayload } from "../../core/json-payload.js";
import { EXPLORATION_TOOL_NAMES } from "../../core/read-only-calls.js";
import { ToolNames } from "../../core/tool-names.js";
import { formatDoubtReturnMessage, summarizeTurnCalls } from "../../core/turn-end.js";
import { isRecord } from "../../core/type-guards.js";
import { validateStructuredHelperResult } from "../../domains/agents/result-contract.js";
import { projectWorkReport, unknownWorkReportFields } from "../../domains/agents/result-contract-allowance.js";
import { builderReportFinish, nonBooleanBaselineReason } from "../../domains/agents/result-contract-builder-report.js";
import { nodeResultContractFilesystem } from "../../domains/agents/result-contract-filesystem.js";
import { gateCitationViolation } from "../../domains/agents/result-contract-gate.js";
import {
	RESULT_CONTRACT_REPAIR_LIMIT,
	resultContractRepairMessages,
	resultContractRepairUserMessage,
	resultContractShape,
} from "../../domains/agents/result-contract-repair.js";
import { MUTATION_FAILURE_RULE } from "../../domains/agents/result-contract-schema.js";
import {
	resultContractEvidenceShortfall,
	unobservedExplorerReportReason,
} from "../../domains/agents/result-contract-scout.js";
import type { resolveAgentTools } from "../../tools/agent-tools.js";
import { sealCompletion } from "../../tools/finish.js";
import type { EngineAgentOptions } from "../agent.js";
import { callRepeatsAsRead } from "../loop-guard.js";
import {
	isLockedSynthesisFallbackOnly,
	lockedSynthesisRepromptMessages,
	sanitizeLockedSynthesisMessage,
} from "../loop-guard-synthesis.js";
import { supportsNamedToolChoice } from "../provider-payload.js";
import type { AgentEvent, AgentMessage } from "../types.js";
import { assistantMessageText, isAssistantMessage, isTerminalAssistantMessage } from "../worker-assistant-reply.js";
import { groundingRanges, observedReadAnchors } from "../worker-grounding.js";
import { WORKER_REFUSAL_REPORT_BLOCK } from "../worker-refusals.js";
import { finishedReplyWithoutJsonResult, terminalContractViolation } from "../worker-result-contract.js";
import { INTERNAL_HELPER_RESULT_TOOL } from "../worker-tools.js";
import { workerCheckRepair } from "./evidence.js";
import type { WorkerRunScope } from "./scope.js";

/**
 * Characters of a refused terminal result sent to the parent, well past the
 * feed's own bound so the parent redacts before anything it keeps is cut.
 */
const REJECTED_HELPER_RESULT_MAX_CHARS = 16 * 1024;

export function createWorkerResult(scope: WorkerRunScope) {
	const {
		input,
		emit,
		phase,
		helperSchema,
		mutationResult,
		activeWorkerTools,
		cachePreservingFork,
		model,
		contractCwd,
		runEffects,
	} = scope;
	const admittedToolNames = new Set<string>(activeWorkerTools);
	const permittedToolsLabel = activeWorkerTools.length > 0 ? activeWorkerTools.join(", ") : "none";
	let lockedSynthesisReprompts = 0;
	let handoffFromOpenWork = false;
	const canReturn = (): boolean =>
		!input.budget.returnSpent && scope.resultContractRepairsQueued < RESULT_CONTRACT_REPAIR_LIMIT;
	const unfinishedWork = (): string | null => {
		if (scope.runningCommands?.size)
			return "A background command is still running. Collect or stop it before submitting the result.";
		if (scope.activeEscalation !== null)
			return "A tool approval is still pending. Wait for its outcome before submitting the result.";
		if (
			mutationResult &&
			scope.toolExecutionsStarted === 0 &&
			input.readOnly !== true &&
			activeWorkerTools.some((tool) => tool === ToolNames.Edit || tool === ToolNames.Write)
		)
			return `no tool was called, so none of the assignment was done. Admitted tools: ${permittedToolsLabel}. Inspect the workspace and do the assignment, or report any refusal as a limitation.`;
		return null;
	};
	const builderDoubtFor = (completion: unknown): string | null => {
		if (!canReturn() || scope.toolExecutionsStarted === 0) return null;
		if (!isRecord(completion) || completion.state !== "done") return null;
		const { facts } = summarizeTurnCalls(scope.settledFacts);
		const checks = turnAuthoredChecks(scope.settledFacts, contractCwd);
		// workerCheckRepair asks for missing reds by name. A reported red belongs to the host's base comparison.
		const { doubts } = sealCompletion(
			null,
			facts.filter((fact) => fact !== "failed_check"),
			[],
			checks,
		);
		return doubts ? formatDoubtReturnMessage(doubts) : null;
	};
	const readToolsAdmitted = activeWorkerTools.filter((tool) => EXPLORATION_TOOL_NAMES.has(tool));
	/**
	 * A rejected result the run can still ground by reading: work tools were open when it arrived, the envelope admits
	 * a read-class tool, and either nothing has executed yet or the refusal names missing evidence (M-31).
	 */
	const evidenceRepairFor = (reason: string, workOpen: boolean): boolean =>
		workOpen &&
		!mutationResult &&
		readToolsAdmitted.length > 0 &&
		phase.lastRound === null &&
		(scope.toolExecutionsStarted === 0 || resultContractEvidenceShortfall(reason));
	const evidenceRepairInstruction = (reason: string, resubmit: string): string =>
		`${reason} No evidence backs this result yet. First read the inputs the assignment names with the admitted read tools (${readToolsAdmitted.join(", ")}); only read-class calls run during this repair. Then ${resubmit}, citing only lines you read.`;
	const unobservedReportReason = (): string | null =>
		input.resultContract !== undefined &&
		readToolsAdmitted.length > 0 &&
		phase.lastRound === null &&
		(handoffFromOpenWork || (!phase.toolsLocked && !phase.resultForced))
			? unobservedExplorerReportReason(input.resultContract.kind, scope.toolExecutionsStarted)
			: null;

	// A tool route hands execute a schema-coerced copy; the arguments the model sent, by call id, keep a baseline honest.
	const submittedHelperArguments = new Map<string, unknown>();
	const acceptHelperResult = (data: unknown, submitted?: unknown): string | null => {
		if (!input.resultContract) return "missing helper result contract";
		const coerced = mutationResult ? nonBooleanBaselineReason(submitted ?? data) : null;
		if (coerced !== null) return coerced;
		// The tool adapter sees projected arguments, but the wire bound and dropped names cover the original.
		const original =
			data !== submitted &&
			isRecord(submitted) &&
			unknownWorkReportFields(input.resultContract.kind, Object.keys(submitted)).length > 0;
		const checked = validateStructuredHelperResult({
			contract: input.resultContract,
			data: original ? submitted : data,
			cwd: contractCwd,
			observedReadRanges: groundingRanges(scope.observedReadRanges, scope.observedGrepLines),
			networkAllowed: true,
			filesystem: nodeResultContractFilesystem(),
			observedRunEffects: runEffects.snapshot(),
		});
		if (checked.structured === null) return checked.validation.reason ?? "invalid helper result";
		const unfinished = unfinishedWork();
		if (unfinished !== null) return unfinished;
		const unobserved = unobservedReportReason();
		if (unobserved !== null) return unobserved;
		// The tool result itself carries the repair. Count it against the same return
		// as a plain report, without adding a second prompt or closing work tools.
		if (mutationResult && submitted !== undefined && canReturn() && phase.lastRound === null) {
			const reason =
				workerCheckRepair(input, JSON.stringify(checked.structured.data), runEffects, scope.settledFacts) ??
				builderDoubtFor(checked.structured.data.completion);
			if (reason !== null) {
				scope.resultContractRepairsQueued += 1;
				return reason;
			}
		}
		scope.acceptedHelperResult = checked.structured;
		emit({ type: "pancode_helper_result", payload: checked.structured });
		return null;
	};
	// The refusal reason alone cannot show what the model actually submitted.
	const reportRejectedHelperResult = (submitted: unknown, reason: string): void => {
		let text: string;
		try {
			text = JSON.stringify(submitted) ?? String(submitted);
		} catch {
			text = String(submitted);
		}
		emit({
			type: "pancode_helper_result_rejected",
			payload: { reason, submitted: text.slice(0, REJECTED_HELPER_RESULT_MAX_CHARS) },
		});
	};

	// The terminal handoff names its tool in the request, so it keeps the tool
	// surface that a synthesis lock would otherwise remove.
	const terminalHandoffActive = (api: string): boolean =>
		scope.helperToolAvailable && (phase.toolsLocked || phase.resultForced) && supportsNamedToolChoice(api);
	const pushHelperTool = (tools: ReturnType<typeof resolveAgentTools>): void => {
		if (scope.helperToolAvailable && helperSchema !== null) {
			tools.push({
				name: INTERNAL_HELPER_RESULT_TOOL,
				label: "Submit helper result",
				description:
					"Submit the final internal result as this tool's arguments. Call alone, after gathering evidence. A validated submission finishes the run; no prose response follows." +
					(mutationResult ? ` ${MUTATION_FAILURE_RULE}` : ""),
				parameters: Type.Unsafe<Record<string, unknown>>(helperSchema),
				prepareArguments: (args) =>
					input.resultContract && isRecord(args) ? projectWorkReport(input.resultContract.kind, args).data : args,
				async execute(id, args) {
					if (scope.acceptedHelperResult !== null || phase.sealedBy !== null) {
						return {
							content: [{ type: "text", text: "The terminal result is already sealed." }],
							details: { kind: "error" },
							isError: true,
							terminate: true,
						};
					}
					const submitted = submittedHelperArguments.has(id) ? submittedHelperArguments.get(id) : args;
					submittedHelperArguments.delete(id);
					scope.helperTurnFailure = acceptHelperResult(args, submitted);
					if (scope.helperTurnFailure !== null) {
						return { content: [{ type: "text", text: scope.helperTurnFailure }], details: { kind: "error" }, isError: true };
					}
					return {
						content: [{ type: "text", text: "Internal result accepted." }],
						details: { kind: "ok" },
						terminate: true,
					};
				},
			});
		}
	};

	const beforeToolCall: NonNullable<EngineAgentOptions["beforeToolCall"]> = async ({ assistantMessage, toolCall }) => {
		if (
			cachePreservingFork !== null &&
			toolCall.name !== INTERNAL_HELPER_RESULT_TOOL &&
			!admittedToolNames.has(toolCall.name)
		) {
			return {
				block: true,
				reason: `Tool '${toolCall.name}' is not admitted for this worker run; use only your permitted tools: ${permittedToolsLabel}.`,
			};
		}
		if (phase.lastRound !== null && toolCall.name !== INTERNAL_HELPER_RESULT_TOOL)
			return { block: true, reason: WORKER_REFUSAL_REPORT_BLOCK };
		// The evidence repair reopened reading, not the whole work surface (M-31).
		if (
			scope.evidenceRepairActive &&
			toolCall.name !== INTERNAL_HELPER_RESULT_TOOL &&
			!callRepeatsAsRead(toolCall.name, toolCall.arguments, () => undefined)
		)
			return {
				block: true,
				reason: "Only read-class tools run during this evidence repair. Read the inputs, then submit the result.",
			};
		if (helperSchema === null) return undefined;
		if (scope.acceptedHelperResult !== null || phase.sealedBy !== null)
			return { block: true, reason: "The helper result is sealed.", terminate: true };
		const calls = assistantMessage.content.filter((block) => block.type === "toolCall");
		if (calls.some((call) => call.name === INTERNAL_HELPER_RESULT_TOOL) && calls.length !== 1) {
			scope.helperTurnFailure =
				"Submit exactly one terminal handoff, alone; mixed or duplicate handoff batches are rejected without executing work.";
			return { block: true, reason: scope.helperTurnFailure };
		}
		if ((phase.resultForced || phase.toolsLocked) && toolCall.name !== INTERNAL_HELPER_RESULT_TOOL) {
			scope.helperTurnFailure = "Work tools are disabled. Submit only the internal terminal result.";
			return { block: true, reason: scope.helperTurnFailure };
		}
		if (toolCall.name === INTERNAL_HELPER_RESULT_TOOL) submittedHelperArguments.set(toolCall.id, toolCall.arguments);
		return undefined;
	};

	// Pi decides the turn boundary here, before `turn_end` is emitted, so a
	// terminal-handoff repair that exhausts its budget must run here too.
	// Run from a `turn_end` subscriber, the exhausted bound arrived after the
	// decision and cost one extra provider request.
	const finishTurn: NonNullable<EngineAgentOptions["finishTurn"]> = ({ message, toolResults }) => {
		if (phase.lastRound !== null && scope.workerModelRound >= phase.lastRound) return { action: "end" };
		if (
			helperSchema !== null &&
			scope.acceptedHelperResult === null &&
			toolResults.length > 0 &&
			(toolResults.some((result) => result.toolName === INTERNAL_HELPER_RESULT_TOOL) ||
				(scope.helperTerminalRequest && scope.helperTurnFailure !== null))
		) {
			const error = toolResults.find((result) => result.isError);
			const reason =
				scope.helperTurnFailure ??
				error?.content
					.filter((block) => block.type === "text")
					.map((block) => block.text)
					.join("\n") ??
				"The terminal handoff was not accepted.";
			// Every refused handoff, whether the contract, the tool schema or the batch rule refused it.
			for (const block of message.content) {
				if (block.type === "toolCall" && block.name === INTERNAL_HELPER_RESULT_TOOL)
					reportRejectedHelperResult(block.arguments, reason);
			}
			// A lone work-phase submission is an ordinary tool call until accepted. Its error
			// already answers the model; it neither locks work nor spends the terminal repair.
			if (phase.resultForced || phase.toolsLocked) repairHelperResult(reason);
		}
		return helperSchema !== null && (scope.acceptedHelperResult !== null || phase.sealedBy !== null)
			? { action: "end" }
			: undefined;
	};

	const repairHelperResult = (
		reason: string,
		opts?: { reopenWork?: boolean; keepOpen?: boolean; steer?: boolean },
	): void => {
		if (scope.repetitionReason) reason = `${scope.repetitionReason}: ${reason}`;
		const workOpen = handoffFromOpenWork || (!phase.toolsLocked && !phase.resultForced);
		handoffFromOpenWork = false;
		if (
			!input.resultContract ||
			scope.acceptedHelperResult !== null ||
			phase.sealedBy !== null ||
			phase.lastRound !== null
		)
			return;
		const reopenWork = opts?.reopenWork === true;
		const readFirst = !reopenWork && !opts?.keepOpen && evidenceRepairFor(reason, workOpen);
		if (!reopenWork && !opts?.keepOpen) {
			phase.forceResult("result");
			phase.lockTools("result");
		}
		if (input.budget.returnSpent || scope.resultContractRepairsStarted >= RESULT_CONTRACT_REPAIR_LIMIT) {
			phase.sealOver(
				`result contract failed after ${input.budget.returnSpent ? "dispatch retry" : "one bounded repair round"}: ${reason}`,
			);
			emit({
				type: "pancode_run_outcome",
				payload: { outcomeCode: "result_contract_exhausted", detail: phase.sealedBy ?? "" },
			});
			return;
		}
		// #425: rejected sibling handoffs share one repair request; queuing it is not running it.
		if (scope.resultContractRepairsQueued > scope.resultContractRepairsStarted) return;
		scope.resultContractRepairsQueued += 1;
		// M-31: read-only evidence repair reopens read-class calls only; builder doubt / zero-tool reopens work tools.
		if (readFirst || reopenWork) {
			if (readFirst) scope.evidenceRepairActive = true;
			phase.releaseResult();
			phase.unlockTools();
		}
		const toolsAvailable = !phase.toolsLocked;
		const instruction = readFirst
			? evidenceRepairInstruction(
					reason,
					scope.helperToolAvailable
						? `submit the result again with ${INTERNAL_HELPER_RESULT_TOOL}`
						: "emit the required JSON result again",
				)
			: scope.helperForcedChoiceAvailable && !toolsAvailable
				? `${reason} Work tools remain disabled. Repair the result by calling ${INTERNAL_HELPER_RESULT_TOOL} exactly once, alone, with the complete result object. Do not emit prose.`
				: reason;
		const anchors = observedReadAnchors(contractCwd, scope.observedReadRanges);
		const repairInput = {
			contract: input.resultContract,
			reason: instruction,
			attempt: scope.resultContractRepairsQueued,
			anchors,
			toolsAvailable,
		};
		const repairMessages =
			(!toolsAvailable && !scope.helperForcedChoiceAvailable) || model.api === "copilot-sdk"
				? [resultContractRepairUserMessage(repairInput)]
				: resultContractRepairMessages(repairInput, { provider: model.provider, api: model.api, model: model.id });
		for (const message of repairMessages) {
			const repairMessage =
				scope.helperForcedChoiceAvailable && !mutationResult && !toolsAvailable && message.role === "toolResult"
					? {
							...message,
							content: [
								{
									type: "text" as const,
									text: `${instruction}\nRequired arguments schema: ${JSON.stringify(helperSchema)}\nObserved read ranges: ${anchors.join(", ") || "none"}`,
								},
							],
						}
					: message;
			// A reopened round after a rejected tool handoff rides steer; a prose-turn follow-up rides followUp.
			if ((readFirst || reopenWork) && opts?.steer !== false) scope.agent.steer(repairMessage as unknown as AgentMessage);
			else scope.agent.followUp(repairMessage as unknown as AgentMessage);
		}
	};

	const onAssistantBatch = (event: AgentEvent): void => {
		// Detect the whole terminal batch before any call is prepared/executed.
		// beforeToolCall rejects every sibling, regardless of ordering or parallelism.
		if (helperSchema !== null && event.type === "message_end" && isAssistantMessage(event.message)) {
			// A partial handoff from a cut batch must not lock the retry into the result phase.
			if (event.message.stopReason === "aborted" || event.message.stopReason === "error") return;
			const calls = event.message.content.filter((block) => block.type === "toolCall");
			if (calls.some((call) => call.name === INTERNAL_HELPER_RESULT_TOOL)) {
				if (mutationResult && calls.length === 1 && phase.name === "work") return;
				handoffFromOpenWork = !phase.toolsLocked && !phase.resultForced;
				phase.forceResult("result");
				phase.lockTools("result");
				if (calls.length !== 1)
					scope.helperTurnFailure =
						"Submit exactly one terminal handoff, alone; mixed or duplicate batches cannot execute work.";
			}
		}
	};

	const onMessageEnd = (event: AgentEvent): void => {
		// Synthesis-locked run: the round ships no tool surface, so a model that
		// calls a tool anyway lands its chat template's tool-call syntax in the
		// reply as plain text. Sanitize the finished message in place before it
		// hits stdout; pi stores this same object in agent state, so the NDJSON
		// event, the dispatch consumer's answer reconstruction, and any later
		// provider round all see the same text.
		// A markup-only locked reply re-prompted this round; the result-contract
		// check below stands aside so the round costs the one re-prompt, not one
		// of the contract's bounded repair slots (on a local model both were queued for
		// the same message and the run then ran out of repairs on a later
		// grounding violation).
		let repromptedThisMessage = false;
		if (
			phase.sealedBy === null &&
			phase.lastRound === null &&
			phase.toolsLocked &&
			!scope.helperToolAvailable &&
			event.type === "message_end"
		) {
			const stripped = sanitizeLockedSynthesisMessage(event.message);
			// A model that calls a tool anyway hands its markup back as text and
			// the sanitizer leaves only the fallback notice: the training habit
			// survives the strip (Qwen3.8 did it in 1 of 5 stripped runs). One
			// re-prompt, delivered as a tool exchange like the result-contract
			// repair, asks for the required result format; a second markup-only reply
			// keeps the notice.
			if (stripped && lockedSynthesisReprompts < 1 && isLockedSynthesisFallbackOnly(event.message)) {
				lockedSynthesisReprompts += 1;
				repromptedThisMessage = true;
				process.stderr.write(
					"[worker] synthesis lock: reply was tool-call markup only; re-prompting once for the required final format\n",
				);
				const directive = lockedSynthesisRepromptMessages(
					lockedSynthesisReprompts,
					{ provider: model.provider, api: model.api, model: model.id },
					input.resultContract ? resultContractShape(input.resultContract) : undefined,
				).find((message) => message.role === "toolResult");
				if (directive?.role === "toolResult") {
					scope.agent.followUp({ role: "user", content: directive.content, timestamp: Date.now() } as AgentMessage);
				}
			}
		}
		// Bounded terminal-contract repair, on whichever message ends the run.
		// A worker that finishes inside its budget never trips the synthesis
		// lock, so gating this on the lock would skip repair on exactly the
		// well-behaved runs it exists to save. The orchestrator validates the
		// same contract against the sealed receipt; this is the only point at
		// which the model can still act on the validator's reason.
		// The report after the refusal limit gets no repair round; dispatch judges it as it stands.
		const contract = phase.lastRound === null ? input.resultContract : undefined;
		if (
			helperSchema !== null &&
			!mutationResult &&
			contract &&
			!repromptedThisMessage &&
			event.type === "message_end" &&
			isTerminalAssistantMessage(event.message)
		) {
			const text = assistantMessageText(event.message) ?? "";
			let parsed: { ok: true; value: unknown } | { ok: false };
			try {
				parsed = { ok: true, value: JSON.parse(text) };
			} catch {
				const fallback = !scope.helperToolAvailable ? parseJsonObjectPayload(text) : null;
				parsed = fallback?.ok ? { ok: true, value: fallback.value } : { ok: false };
			}
			const reason = parsed.ok
				? acceptHelperResult(parsed.value)
				: "The internal result must be a JSON object conforming to the declared contract.";
			if (parsed.ok && reason !== null) reportRejectedHelperResult(parsed.value, reason);
			if (reason !== null) repairHelperResult(reason, { steer: false });
		}
		if (
			(helperSchema === null || mutationResult) &&
			scope.acceptedHelperResult === null &&
			contract &&
			!repromptedThisMessage &&
			event.type === "message_end" &&
			isTerminalAssistantMessage(event.message)
		) {
			const repeatNoWork = !canReturn() && scope.toolExecutionsStarted === 0 && contract.kind === "mutation-report";
			const unfinished = canReturn() && !phase.toolsLocked ? unfinishedWork() : null;
			const contractViolation = repeatNoWork
				? null
				: (unfinished ??
					terminalContractViolation(
						contract,
						event.message,
						contractCwd,
						groundingRanges(scope.observedReadRanges, scope.observedGrepLines),
						runEffects.snapshot(),
					) ??
					(mutationResult ? null : unobservedReportReason()));
			// Once the one return is spent, let the host judge the unchanged report. A second
			// unsupported pass is an unmet obligation, not a malformed result.
			const checkRepair =
				contractViolation === null && canReturn()
					? workerCheckRepair(input, assistantMessageText(event.message), runEffects, scope.settledFacts)
					: null;
			const builderDoubt =
				contractViolation === null && checkRepair === null && canReturn()
					? builderDoubtFor(builderReportFinish(contract, assistantMessageText(event.message))?.completion)
					: null;
			const citationViolation =
				contractViolation === null && checkRepair === null && builderDoubt === null && canReturn()
					? gateCitationViolation(contract, assistantMessageText(event.message))
					: null;
			const violation = contractViolation ?? checkRepair ?? builderDoubt ?? citationViolation;
			if (helperSchema !== null && repeatNoWork) {
				phase.sealOver("obligation change-or-declared unmet: worker executed no tools, so it did none of its assignment");
				emit({
					type: "pancode_run_outcome",
					payload: { outcomeCode: "obligation_unmet", detail: phase.sealedBy ?? "" },
				});
			} else if (violation === null && helperSchema !== null) {
				const parsed = parseJsonObjectPayload(assistantMessageText(event.message) ?? "");
				if (parsed.ok) {
					const reason = acceptHelperResult(parsed.value);
					if (reason !== null) reportRejectedHelperResult(parsed.value, reason);
					if (reason !== null) repairHelperResult(reason, { steer: false });
				}
			} else if (violation !== null) {
				const reopenWork = !phase.toolsLocked && (unfinished !== null || checkRepair !== null || builderDoubt !== null);
				const readFirst = !reopenWork && evidenceRepairFor(violation, !phase.toolsLocked);
				const constrained =
					!reopenWork &&
					!readFirst &&
					scope.contractResponseFormat !== undefined &&
					finishedReplyWithoutJsonResult(event.message);
				const shapeFail = mutationResult && contractViolation !== null && unfinished === null;
				const keepOpen = !reopenWork && !readFirst && !phase.toolsLocked && !shapeFail && !constrained;
				repairHelperResult(violation, { reopenWork, keepOpen, steer: false });
			}
		}
	};

	return { terminalHandoffActive, pushHelperTool, beforeToolCall, finishTurn, onAssistantBatch, onMessageEnd };
}
