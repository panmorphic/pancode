// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * An agent build's tool gates: the run cap on a tool batch and the refusals a single call can meet before it runs (a
 * sibling of self-compaction or finish, or a finish with a named output missing).
 */

import { ToolNames } from "../../core/tool-names.js";
import { effectiveToolCall } from "../../core/tool-surface.js";
import { runCapStopCode } from "../../core/turn-constraints.js";
import { missingOutputRefusal } from "../../domains/session/output-obligations.js";
import { finishSiblingRefusal, unattendedTurn } from "../../tools/finish.js";
import type { AgentBuildScope } from "./scope.js";
import type { TurnRuntimeDeps } from "./types.js";

type AgentHooks = Required<NonNullable<Parameters<TurnRuntimeDeps["createAgent"]>[0]>>;

/**
 * self_compact writes its note before the results of the calls beside it arrive, so it runs alone. Its siblings are
 * not held back for it: only the self_compact call is refused, and the model calls it again by itself once it has
 * used their results. A whole-batch refusal cost the siblings a round (bt-47 drv-f1).
 */
function selfCompactSiblingRefusal(
	toolCall: { name: string; arguments: unknown },
	assistantMessage: { content: ReadonlyArray<{ type: string }> },
): { block: true; reason: string } | undefined {
	if (effectiveToolCall(toolCall.name, toolCall.arguments).toolName !== ToolNames.SelfCompact) return undefined;
	if (assistantMessage.content.filter((block) => block.type === "toolCall").length === 1) return undefined;
	return {
		block: true,
		reason:
			"self_compact must be called alone: it did not run, and the other calls in this batch did. Call self_compact by itself once you have used their results.",
	};
}

export function createToolGates(scope: AgentBuildScope) {
	const { deps, state } = scope.rt;

	// M-4: the first finish(done) of an operator prompt while an output its session named is absent does not run.
	const missingOutputGate = (toolCall: { name: string; arguments: unknown }) => {
		const origin = state.currentTurnOrigin?.origin;
		const unwatched = unattendedTurn({ headless: deps.headless === true, origin, promptOrigin: state.promptOrigin });
		if (state.finishOutputRefused || (unwatched && state.finishRoundSpent)) return undefined;
		const effective = effectiveToolCall(toolCall.name, toolCall.arguments);
		if (effective.toolName !== ToolNames.Finish || effective.args?.state !== "done") return undefined;
		const missing = deps.missingOutputs?.() ?? [];
		if (missing.length === 0) return undefined;
		state.finishOutputRefused = true;
		if (unwatched) state.finishRoundSpent = true;
		return { block: true as const, reason: missingOutputRefusal(missing) };
	};
	// Refused calls count toward the run's tool-call cap as executed ones do.
	const beforeToolBatch: AgentHooks["beforeToolBatch"] = ({ assistantMessage }) => {
		const calls = assistantMessage.content.filter((block) => block.type === "toolCall");
		const capRefusal = deps.runCaps?.admitToolCalls(calls.length);
		if (capRefusal === undefined) return undefined;
		// The engine refuses these calls before the registry, so no finish event says they were refused.
		const reasonCode = runCapStopCode(capRefusal);
		for (const call of calls)
			scope.rt.toolOutcomes.set(call.id, {
				outcome: "blocked",
				reason: capRefusal,
				durationMs: 0,
				...(reasonCode === undefined ? {} : { reasonCode }),
			});
		return { reason: capRefusal };
	};
	const beforeToolCall: AgentHooks["beforeToolCall"] = async ({ assistantMessage, toolCall }) => {
		scope.rt.protocolRetryCalls.delete(toolCall.id);
		const compactSibling = selfCompactSiblingRefusal(toolCall, assistantMessage);
		if (compactSibling !== undefined) return compactSibling;
		const finishSibling = finishSiblingRefusal(toolCall, assistantMessage);
		if (finishSibling !== undefined) {
			scope.rt.protocolRetryCalls.add(toolCall.id);
			return finishSibling;
		}
		return missingOutputGate(toolCall);
	};

	return { beforeToolBatch, beforeToolCall };
}
