// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import {
	COMPLETION_LIMITATION_REASONS,
	COMPLETION_STATES,
	type CompletionDeclaration,
	type CompletionState,
	parseCompletionDeclaration,
} from "../core/completion.js";
import { ToolNames } from "../core/tool-names.js";
import { effectiveToolCall } from "../core/tool-surface.js";
import { type CompletionFact, factsRaiseDoubt } from "../core/turn-end.js";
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
}

export function sealCompletion(
	declaration: CompletionDeclaration | null,
	facts: ReadonlyArray<CompletionFact>,
	missingOutputs: ReadonlyArray<string> = [],
): SealedCompletion {
	const unique = [
		...new Set<CompletionFact>([...facts, ...(missingOutputs.length > 0 ? ["missing_output" as const] : [])]),
	];
	const missing = [...new Set(missingOutputs)].map((path) => `missing output: ${path}`);
	if (declaration === null)
		return { declared: false, claimed: null, assessed: "unknown", facts: unique, limitations: [], unverified: missing };
	return {
		declared: true,
		claimed: declaration.state,
		assessed: declaration.state === "done" && factsRaiseDoubt(unique) ? "partly_done" : declaration.state,
		facts: unique,
		limitations: declaration.limitations,
		unverified: [...declaration.unverified, ...missing.filter((line) => !declaration.unverified.includes(line))],
		...(declaration.remaining !== undefined ? { remaining: declaration.remaining } : {}),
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

/** A settled closing `finish` tool result, or null when the turn did not close on one. */
export function closingCompletion(last: unknown, _previous?: unknown): CompletionDeclaration | null {
	if (
		!isRecord(last) ||
		last.role !== "toolResult" ||
		last.toolName !== ToolNames.Finish ||
		last.isError === true ||
		!isRecord(last.details)
	)
		return null;
	return parseCompletion(last.details.completion);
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
	const calls = assistantMessage.content.filter((block) => block.type === "toolCall");
	if (calls.length <= 1) return undefined;
	let finishCount = 0;
	let hasDisallowedSibling = false;
	for (const block of calls) {
		const name = typeof block.name === "string" ? effectiveToolCall(block.name, block.arguments).toolName : "";
		if (name === ToolNames.Finish) finishCount += 1;
		else if (name !== ToolNames.Tasks) hasDisallowedSibling = true;
	}
	if (finishCount === 1 && !hasDisallowedSibling) return undefined;
	return {
		block: true,
		reason:
			finishCount > 1
				? "Call finish at most once in a response."
				: "finish may share its response only with tasks. The other calls ran; use their results, then call finish.",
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

/** The host's note on the one round an unattended turn spends to declare when facts raise a doubt. */
export const FINISH_DECLARATION_REMINDER =
	'<system-reminder>Nobody is watching this turn, host facts raised a doubt, and it ended without a completion declaration. Call finish now with state (done, partly_done or not_done), its limitations, anything left unverified, and reply ("" if your previous reply already stands).</system-reminder>';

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
		factsRaiseDoubt(turn.facts)
	);
}

/**
 * Incremental JSON string-field extractor for streaming `finish.reply` out of `toolcall_delta` chunks as ordinary text.
 * Never blocks when a runtime delivers the whole argument object at `toolcall_end` without deltas.
 */
export interface FinishReplyStreamer {
	push(delta: string): string;
	readonly decoded: string;
}

export function createFinishReplyStreamer(): FinishReplyStreamer {
	let depth = 0;
	let inString = false;
	let escaped = false;
	let unicodeLeft = 0;
	let unicodeBuf = "";
	let currentString = "";
	let expectColon = false;
	let expectReplyValue = false;
	let capturingReply = false;
	let replyDone = false;
	let matchedKey = false;
	let decoded = "";

	const append = (ch: string): string => {
		decoded += ch;
		return ch;
	};

	return {
		get decoded() {
			return decoded;
		},
		push(delta: string): string {
			let emitted = "";
			for (let i = 0; i < delta.length; i += 1) {
				const ch = delta[i] ?? "";
				if (capturingReply) {
					if (unicodeLeft > 0) {
						unicodeBuf += ch;
						unicodeLeft -= 1;
						if (unicodeLeft === 0) {
							const code = Number.parseInt(unicodeBuf, 16);
							if (Number.isFinite(code)) emitted += append(String.fromCharCode(code));
							unicodeBuf = "";
						}
						continue;
					}
					if (escaped) {
						escaped = false;
						if (ch === "u") {
							unicodeLeft = 4;
							unicodeBuf = "";
						} else {
							const escapeMap: Record<string, string> = {
								'"': '"',
								"\\": "\\",
								"/": "/",
								b: "\b",
								f: "\f",
								n: "\n",
								r: "\r",
								t: "\t",
							};
							emitted += append(escapeMap[ch] ?? ch);
						}
						continue;
					}
					if (ch === "\\") {
						escaped = true;
						continue;
					}
					if (ch === '"') {
						capturingReply = false;
						replyDone = true;
						inString = false;
						continue;
					}
					emitted += append(ch);
					continue;
				}
				if (inString) {
					if (escaped) {
						escaped = false;
						currentString += ch;
						continue;
					}
					if (ch === "\\") {
						escaped = true;
						continue;
					}
					if (ch === '"') {
						inString = false;
						if (depth === 1 && !expectColon && !expectReplyValue) {
							matchedKey = currentString === "reply";
							expectColon = true;
						}
						currentString = "";
						continue;
					}
					currentString += ch;
					continue;
				}
				if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") continue;
				if (ch === "{") {
					depth += 1;
					expectColon = false;
					expectReplyValue = false;
					continue;
				}
				if (ch === "}") {
					depth = Math.max(0, depth - 1);
					expectColon = false;
					expectReplyValue = false;
					continue;
				}
				if (ch === "[") {
					depth += 1;
					expectReplyValue = false;
					continue;
				}
				if (ch === "]") {
					depth = Math.max(0, depth - 1);
					continue;
				}
				if (ch === ":" && depth === 1 && expectColon) {
					expectColon = false;
					expectReplyValue = matchedKey && !replyDone;
					matchedKey = false;
					continue;
				}
				if (ch === ",") {
					expectColon = false;
					expectReplyValue = false;
					continue;
				}
				if (ch === '"') {
					if (depth === 1 && expectReplyValue) {
						expectReplyValue = false;
						capturingReply = true;
						inString = true;
						continue;
					}
					inString = true;
					currentString = "";
					continue;
				}
				if (depth === 1 && expectReplyValue) expectReplyValue = false;
			}
			return emitted;
		},
	};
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
	// Lead with the work precondition: otherwise models call finish even on greetings (CLI-P49).
	description:
		"After tool work, declare done, partly_done or not_done with your complete final answer in reply, in one call (may share its response only with tasks; write no text outside finish). No tool work: just reply.",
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
