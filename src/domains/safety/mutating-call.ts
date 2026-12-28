// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { builtinActionPolicy } from "../../core/builtin-tools.js";
import { checkGitFields, isGitInspectOp } from "../../core/git-inspect.js";
import { shellCommandOnlyReads } from "../../core/read-only-calls.js";
import { isMcpResourceCapability, isMcpToolName, ToolNames } from "../../core/tool-names.js";
import { effectiveToolCall } from "../../core/tool-surface.js";
import { isRecord } from "../../core/type-guards.js";
import { classify, STEER_CANCEL_REASON } from "./action-classifier.js";
import { isPureCheckCommand } from "./check-command-shape.js";
import { shellCommandVerdict } from "./shell-command-verdict.js";

/** Whether a shell command may mutate state; reads and pure checks (item 303) return false. */
function bashCommandMutates(command: unknown): boolean {
	if (typeof command !== "string" || command.trim().length === 0 || shellCommandOnlyReads(command)) return false;
	const verdict = shellCommandVerdict(command, false);
	return verdict !== "inspection" && (verdict !== "check" || !isPureCheckCommand(command));
}

/**
 * Whether one tool call may change state (write, edit, mutating bash/git, dispatch-class except steer cancel,
 * unclassified MCP tools, or a gateway chain with a mutating step). Expects canonical PanCode names (Claude SDK calls
 * map through `mapClaudeToolCall` first) or external `mcp__<server>__<tool>` names. Reads, pure checks, verify,
 * ledger/tasks/finish, and steer cancel return false. The mutation hold (`src/engine/mutation-hold.ts`) and a headless
 * run's no-op verdict both read it.
 */
export function isMutatingToolCall(
	toolName: string,
	rawArgs: unknown,
	declaredReadOnly?: (tool: string) => boolean,
): boolean {
	const { toolName: name, args } = effectiveToolCall(toolName, rawArgs);
	if (name === ToolNames.Gateway) {
		return (
			args?.op === "chain" &&
			Array.isArray(args.steps) &&
			args.steps.some(
				(step) =>
					isRecord(step) &&
					typeof step.capability === "string" &&
					isMutatingToolCall(step.capability, step.args, declaredReadOnly),
			)
		);
	}
	if (name === ToolNames.Bash) return bashCommandMutates(args?.command);
	if (name === ToolNames.Git) {
		const fields = checkGitFields(args ?? {});
		return fields.ok && !isGitInspectOp(fields.op);
	}
	if (name === ToolNames.Verify || declaredReadOnly?.(name) === true) return false;
	if (builtinActionPolicy(name, args)?.mutates === false) return false;
	const classified = classify({ tool: name, ...(args !== undefined ? { args } : {}) });
	if (classified.reasons.includes(STEER_CANCEL_REASON)) return false;
	// Every MCP tool except resource reads is held because the loop cannot see the operator's per-tool class.
	if (classified.actionClass === "unknown") {
		if (isMcpToolName(name)) return !isMcpResourceCapability(name.slice(name.lastIndexOf("__") + 2));
		// Claude SDK external MCP tool names use `mcp__<server>__<tool>` (double underscore after `mcp`).
		if (name.startsWith("mcp__") && name.lastIndexOf("__") > 4) {
			return !isMcpResourceCapability(name.slice(name.lastIndexOf("__") + 2));
		}
		return false;
	}
	return classified.actionClass !== "read";
}
