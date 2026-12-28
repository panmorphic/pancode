// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import { closingFinishCall } from "../core/answer-segments.js";
import type { TurnAuthoredCheckSummary } from "../core/call-fact.js";
import {
	COMPLETION_LIMITATION_REASONS,
	COMPLETION_STATES,
	type CompletionDeclaration,
	type CompletionState,
	parseCompletionDeclaration,
} from "../core/completion.js";
import { ToolNames } from "../core/tool-names.js";
import { effectiveToolCall } from "../core/tool-surface.js";
import { COMPLETION_FACT_NOTES, type CompletionFact, factsRaiseDoubt, type TurnEndReview } from "../core/turn-end.js";
import { isRecord } from "../core/type-guards.js";
import { StringEnum } from "../engine/ai.js";
import type { BuiltinToolSurface } from "./builtin-tool-catalog.js";
import { claimsToolsGone, TOOLS_OPEN_REFUSAL } from "./limitation.js";
import type { ToolResult } from "./tool-spec.js";

/**
 * How a turn ended as the host seals it (fleet design 4.3): the claim as given beside the host's assessment.
 * `assessed` is min(claimed, facts): a `done` claim over any open coordinator obligation is `partly_done`; an
 * undeclared turn is `unknown`. `missingOutputs` are the files the operator named as outputs that do not exist at the
 * seal (M-4): each is the `missing_output` fact and an unverified `missing output: <path>` line.
 */
export interface SealedCompletion {
	declared: boolean;
	claimed: CompletionState | null;
	assessed: CompletionState | "unknown";
	facts: CompletionFact[];
	limitations: CompletionDeclaration["limitations"];
	unverified: string[];
	remaining?: string[];
	doubts?: string[];
}

export function sealCompletion(
	declaration: CompletionDeclaration | null,
	facts: ReadonlyArray<CompletionFact>,
	missingOutputs: ReadonlyArray<string> = [],
	checks?: TurnAuthoredCheckSummary,
	review?: TurnEndReview | null,
	includeReviewText = false,
): SealedCompletion {
	const unique = [
		...new Set<CompletionFact>([...facts, ...(missingOutputs.length > 0 ? ["missing_output" as const] : [])]),
	];
	const missing = [...new Set(missingOutputs)].map((path) => `missing output: ${path}`);
	const doubts: string[] = [];
	if (checks && (!declaration || declaration.state === "done")) {
		for (const fact of unique) {
			if (fact === "no_checks_declared" || (fact === "unvalidated_mutation" && checks.allPassingSelfWritten)) continue;
			if (fact === "missing_output" && missing.length) doubts.push(...missing);
			else doubts.push(COMPLETION_FACT_NOTES[fact]);
		}
		if (checks.allPassingSelfWritten && review?.status !== "passed" && checks.doubt) doubts.push(checks.doubt);
		if (review?.status === "failed") {
			const why = includeReviewText ? review.findings?.join("; ") || review.reason : "";
			doubts.push(why ? `reviewer flagged: ${why}` : "reviewer flagged defects");
		}
	}
	const base = { facts: unique, ...(doubts.length ? { doubts } : {}) };
	if (declaration === null)
		return { declared: false, claimed: null, assessed: "unknown", limitations: [], unverified: missing, ...base };
	return {
		declared: true,
		claimed: declaration.state,
		assessed: declaration.state === "done" && factsRaiseDoubt(unique) ? "partly_done" : declaration.state,
		limitations: declaration.limitations,
		unverified: [...declaration.unverified, ...missing.filter((line) => !declaration.unverified.includes(line))],
		...(declaration.remaining !== undefined ? { remaining: declaration.remaining } : {}),
		...base,
	};
}

/** The declaration in a `finish` call's arguments or result details, or null when it is not one. */
function parseCompletion(value: unknown): CompletionDeclaration | null {
	const parsed = parseCompletionDeclaration(value, { closed: false });
	return parsed.ok ? parsed.completion : null;
}

/** The declaration a settled tool result carries, read from its details; null for any other result. */
export function completionOfToolResult(toolName: string, result: unknown): CompletionDeclaration | null {
	if (toolName !== ToolNames.Finish) return null;
	const details = (result as { details?: { completion?: unknown } } | null | undefined)?.details;
	return parseCompletion(details?.completion);
}

/** Other refusals, including the repeat guard, do not count as requests for a missing reply. */
export function missingFinishReply(result: unknown): boolean {
	const refusal = isRecord(result) && isRecord(result.details) ? result.details.refusal : undefined;
	return isRecord(refusal) && refusal.kind === "missing_reply";
}

/** A settled closing `finish` tool result, or null when the turn did not close on one. */
export function closingCompletion(last: unknown, previous: unknown): CompletionDeclaration | null {
	if (!isRecord(last) || last.role !== "toolResult" || last.isError === true || last.toolName !== ToolNames.Finish)
		return null;
	if (
		isRecord(previous) &&
		previous.role === "toolResult" &&
		previous.toolName === ToolNames.Tasks &&
		previous.isError === true
	)
		return null;
	return completionOfToolResult(last.toolName, last);
}

/**
 * `finish` may share its response only with `tasks` (which settles first in the tool loop; if `tasks` fails, `finish`
 * does not close the turn). Any other sibling call runs while `finish` is refused so the model declares with its results.
 */
export function finishSiblingRefusal(
	toolCall: { name: string; arguments: unknown },
	assistantMessage: { content: ReadonlyArray<{ type: string; name?: string; arguments?: unknown }> },
): { block: true; reason: string } | undefined {
	if (effectiveToolCall(toolCall.name, toolCall.arguments).toolName !== ToolNames.Finish) return undefined;
	if (closingFinishCall(assistantMessage.content)) return undefined;
	return {
		block: true,
		reason: "Call finish once, sharing its response only with tasks. Use the other calls' results, then call finish.",
	};
}

/**
 * Nobody watches the turn: a headless run, a job, or a yolo continuation (fleet design 4.3, ruling 11) of a prompt
 * nobody watches. A continuation is judged by the prompt that owns its chain, so a roll of an operator's or a peer's
 * prompt in an attended session stays attended (CLI-P46); an unknown owner keeps it unattended.
 */
export function unattendedTurn(turn: {
	headless: boolean;
	origin: string | undefined;
	promptOrigin?: string | null | undefined;
}): boolean {
	if (turn.headless) return true;
	if (turn.origin !== "continuation") return turn.origin === "job";
	return turn.promptOrigin !== "operator" && turn.promptOrigin !== "peer";
}

/** What a declaration's result says: its state and how many limitations it records. */
function declarationText(completion: CompletionDeclaration): string {
	const count = completion.limitations.length;
	const suffix = count > 0 ? ` (${count} limitation${count === 1 ? "" : "s"})` : "";
	return `completion declared: ${completion.state}${suffix}\n`;
}

/**
 * Whether a turn that just ended gets the one round pinned to `finish`: only an unattended turn that did work, already
 * wrote a reply, ended without declaring, and whose host Facts raised a doubt, once per operator prompt, while tools
 * are not locked and `finish` is attached.
 */
export function finishRoundDue(turn: {
	headless: boolean;
	origin: string | undefined;
	promptOrigin?: string | null;
	replied: boolean;
	declared: boolean;
	calledWork: boolean;
	spent: boolean;
	toolsLocked: boolean;
	endedOnTerminalTool: boolean;
	finishAttached: boolean;
	facts: ReadonlyArray<CompletionFact>;
	allPassingSelfWritten?: boolean;
}): boolean {
	return (
		unattendedTurn(turn) &&
		turn.calledWork &&
		turn.replied &&
		!turn.declared &&
		!turn.spent &&
		!turn.toolsLocked &&
		!turn.endedOnTerminalTool &&
		turn.finishAttached &&
		(turn.allPassingSelfWritten === true || factsRaiseDoubt(turn.facts))
	);
}

/** A model that writes the reason as prose still declares; the prose stays in `what`. */
function normalizeLimitations(value: unknown): unknown {
	if (!Array.isArray(value)) return value;
	return value.map((item) => {
		const entry = item as { what?: unknown; why?: unknown } | null;
		if (
			entry === null ||
			typeof entry !== "object" ||
			(COMPLETION_LIMITATION_REASONS as ReadonlyArray<unknown>).includes(entry.why)
		)
			return item;
		const why = typeof entry.why === "string" ? entry.why.trim() : "";
		const what = typeof entry.what === "string" ? entry.what.trim() : "";
		return { ...entry, what: why.length > 0 && what.length > 0 ? `${what} (${why})` : what || why, why: "other" };
	});
}

export const finishTool: BuiltinToolSurface = {
	name: ToolNames.Finish,
	description:
		"Declare done, partly_done (list unmet work in remaining), or not_done (including declines). Only tasks may share the response.",
	parameters: Type.Object({
		state: StringEnum(COMPLETION_STATES),
		reply: Type.String({ description: "Complete final answer for the reader." }),
		limitations: Type.Optional(
			Type.Array(Type.Object({ what: Type.String(), why: StringEnum(COMPLETION_LIMITATION_REASONS) })),
		),
		unverified: Type.Optional(Type.Array(Type.String())),
		remaining: Type.Optional(Type.Array(Type.String())),
	}),
	prepareArguments(args) {
		return args.limitations === undefined ? args : { ...args, limitations: normalizeLimitations(args.limitations) };
	},
	async run(args, options): Promise<ToolResult> {
		const completion = parseCompletion(args);
		if (completion === null || typeof args.reply !== "string")
			return {
				kind: "error",
				message: `finish: state must be one of ${COMPLETION_STATES.join(", ")}, reply must be a string, each limitation needs what and why (${COMPLETION_LIMITATION_REASONS.join(", ")}), and unverified and remaining are string arrays`,
			};
		// M-37: a finish call that runs proves the tools are open, so a limitation saying they are gone is false.
		if (completion.limitations.some((entry) => claimsToolsGone(entry.what)))
			return { kind: "error", message: `finish: ${TOOLS_OPEN_REFUSAL}`, details: { refusal: "tools_open" } };
		const reply = args.reply.trimEnd();
		if (reply.trim().length === 0 && options?.finishReplied !== true)
			return {
				kind: "error",
				message: "finish: reply must contain your final answer for the reader.",
				details: { refusal: { kind: "missing_reply" } },
			};
		const output = declarationText(completion);
		return {
			kind: "ok",
			output,
			details: { completion, ...(reply.trim().length > 0 ? { reply } : {}) },
			terminate: true,
		};
	},
};
