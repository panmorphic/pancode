// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { proseAnnouncesCall, readTrailingWrittenCalls, stripDeadToolCallMarkup } from "./tool-call-markup.js";
import { ToolNames } from "./tool-names.js";
import { effectiveToolCall } from "./tool-surface.js";

/**
 * A headless run's answer is every reply of its final user turn, in order (CLI-P43): a reply is the text of an
 * assistant message that carries no typed tool call, or the `reply` argument of a closing `finish` call (alone or
 * beside `tasks` only). One pure function, {@link turnAnswer}, reads the turn's settled assistant messages and gives
 * the answer to every output: text stdout, `-o`, and the v2 envelope's `result.text`, through the headless main
 * agent's printed answer. Read from the messages' typed blocks only; nothing here reads what the prose says.
 */
const ANSWER_SEGMENT_SEPARATOR = "\n\n";

/** Share of the checked answer's lines a reply must repeat to count as restating it. */
const RESTATED_LINE_SHARE = 0.6;
/** Share of one line's words a reply must carry for that line to count as repeated. */
const RESTATED_WORD_SHARE = 0.6;

function words(text: string): string[] {
	return text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
}

/**
 * The answer to print after a citation check. A reply that restates the
 * checked answer stands alone; a reply that holds only the corrections follows
 * the answer it corrects, as the transcript shows them, so the caller never
 * receives the corrections without the answer.
 */
export function answerAfterCitationCheck(checked: string | null, reply: string): string {
	if (checked === null || checked.length === 0 || reply.length === 0 || reply === checked) return reply;
	const lines = checked
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	// A rewrite that inserts citations into each line repeats no line verbatim, so a line also counts
	// when the reply carries most of its words.
	const replyWords = new Set(words(reply));
	const repeated = lines.filter((line) => {
		if (reply.includes(line)) return true;
		const lineWords = new Set(words(line));
		if (lineWords.size === 0) return false;
		let carried = 0;
		for (const word of lineWords) if (replyWords.has(word)) carried++;
		return carried / lineWords.size >= RESTATED_WORD_SHARE;
	}).length;
	if (lines.length > 0 && repeated / lines.length >= RESTATED_LINE_SHARE) return reply;
	return `${checked}\n\n${reply}`;
}

interface MessageReading {
	/** The provider failed the message (an error or abort stop). */
	failed: boolean;
	/** The reply the message adds to the answer, or null. */
	reply: string | null;
	/** Whether the message wrote any text at all. */
	wrote: boolean;
	/** Its text as the operator reads it: the calls it only wrote out are cut from the end (`pancodeWrittenCalls`). */
	text: string;
}

/** A response can close with exactly one finish, optionally alongside tasks. */
export function closingFinishCall<T extends { type: string; name?: string; arguments?: unknown }>(
	content: readonly T[],
): T | null {
	let finish: T | null = null;
	for (const block of content) {
		if (block?.type !== "toolCall") continue;
		if (typeof block.name !== "string") return null;
		const { toolName } = effectiveToolCall(block.name, block.arguments);
		if (toolName === ToolNames.Tasks) continue;
		if (toolName !== ToolNames.Finish || finish !== null) return null;
		finish = block;
	}
	return finish;
}

export function finishReplyFromContent(content: unknown): string | null {
	const finish = Array.isArray(content) ? closingFinishCall(content) : null;
	if (!finish?.name) return null;
	const reply = effectiveToolCall(finish.name, finish.arguments).args?.reply;
	return typeof reply === "string" && reply.trim() ? reply.trimEnd() : null;
}

function readAssistantMessage(message: unknown): MessageReading | null {
	const record = message as {
		role?: unknown;
		content?: unknown;
		stopReason?: unknown;
		pancodeWrittenCalls?: unknown;
		pancodeFinishRefused?: unknown;
	} | null;
	if (record?.role !== "assistant" || !Array.isArray(record.content)) return null;
	const failed = record.stopReason === "error" || record.stopReason === "aborted";
	const finishReply =
		!failed && record.stopReason !== "length" && record.pancodeFinishRefused !== true
			? finishReplyFromContent(record.content)
			: null;
	if (finishReply !== null) return { failed, reply: finishReply, wrote: true, text: finishReply };
	let raw = "";
	let called = false;
	for (const block of record.content as unknown[]) {
		const entry = block as { type?: unknown; text?: unknown } | null;
		if (entry?.type === "toolCall") called = true;
		if (entry?.type === "text" && typeof entry.text === "string") raw += entry.text;
	}
	raw = raw.trimEnd();
	const written = Array.isArray(record.pancodeWrittenCalls) ? (record.pancodeWrittenCalls as unknown[]) : [];
	const text =
		written.length === 0 ? raw : (readTrailingWrittenCalls(raw, (tool) => written.includes(tool))?.prose ?? raw);
	// Prose that only announces a written-out call is not a reply, matching classifyTurnEnding's tool_call_announced.
	const announcedCall = written.length > 0 && proseAnnouncesCall(text);
	const reply =
		!failed && !called && !announcedCall && text.length > 0 && stripDeadToolCallMarkup(text).trim().length > 0
			? text
			: null;
	return { failed, reply, wrote: raw.length > 0, text };
}

/**
 * The reply one assistant message adds to the answer, or null when it adds none: a failed message, one that made a
 * work call without a closing `finish`, one with no text, text that is only a written-out
 * call, or prose that only announces its written-out calls.
 */
export function replySegment(message: unknown): string | null {
	return readAssistantMessage(message)?.reply ?? null;
}

// Standalone host inserts such as FINISH_DECLARATION_REMINDER and no-answer reprompts also use single-line
// <system-reminder>...</system-reminder>, so this stays separate from the strict composed-prompt parser in reminder-framing.ts.
const HOST_REMINDER_ONLY_BLOCK = /^<system-reminder>\n?[\s\S]*?\n?<\/system-reminder>(?:\n\n|$)/u;

function userMessageText(message: unknown): string | null {
	const record = message as { role?: unknown; content?: unknown } | null | undefined;
	if (record?.role !== "user") return null;
	if (typeof record.content === "string") return record.content;
	if (!Array.isArray(record.content)) return "";
	let text = "";
	for (const block of record.content as unknown[]) {
		const entry = block as { type?: unknown; text?: unknown } | null | undefined;
		if (entry?.type === "text" && typeof entry.text === "string") text += entry.text;
	}
	return text;
}

function isHostReminderOnlyText(text: string): boolean {
	let rest = text.trim();
	if (rest.length === 0) return false;
	let matched = false;
	for (let match = HOST_REMINDER_ONLY_BLOCK.exec(rest); match; match = HOST_REMINDER_ONLY_BLOCK.exec(rest)) {
		matched = true;
		rest = rest.slice(match[0].length);
	}
	return matched && rest.length === 0;
}

/** Index of the first message in the user turn containing `beforeIndex`, crossing host-only `<system-reminder>` inserts. */
export function userTurnStartIndex(messages: ReadonlyArray<unknown>, beforeIndex: number): number {
	for (let index = beforeIndex - 1; index >= 0; index -= 1) {
		const text = userMessageText(messages[index]);
		// Cross host-inserted `<system-reminder>` tails (such as FINISH_DECLARATION_REMINDER); stop at the operator's message.
		if (text !== null && !isHostReminderOnlyText(text)) return index;
	}
	return 0;
}

/** A declaration-only round leaves the preceding reply standing, but never crosses the operator's prompt. */
export function lastTurnReply(messages: readonly unknown[], before = messages.length) {
	const start = userTurnStartIndex(messages, before);
	for (let cursor = before - 1; cursor >= start; cursor--) {
		const message = messages[cursor];
		const text = replySegment(message);
		if (text !== null) return { message, text };
	}
	return null;
}

/** Two replies that differ only in case or in the marks around them: a model asked about a short answer may correct it. */
function sameReply(left: string | undefined, right: string): boolean {
	const bare = (text: string | undefined) => text?.replace(/^[\s*_`"'.!]+|[\s*_`"'.!]+$/gu, "").toLowerCase();
	return bare(left) === bare(right);
}

/** One settled event of the final user turn that bears on its answer, in order. */
export type TurnAnswerEntry =
	/** An assistant message as it settled (`message_end`, or a stream's `turn_end`). */
	| { kind: "message"; message: unknown }
	/** The host's citation check sent the answer so far back for corrected line ranges. */
	| { kind: "citation_check" };

interface TurnAnswer {
	/** The replies, and only the replies: empty for a turn that wrote none. */
	text: string;
	/** The turn has a reply (or a checked answer), so a quiet closing round leaves it standing. */
	replied: boolean;
	/**
	 * The last text the turn wrote beside a tool call (or as a written-out call), never part of the answer; a failed
	 * message or a citation check clears it. A caller may show it as a diagnostic for a turn that has no reply.
	 */
	narration: string;
}

/**
 * The final user turn's answer: its replies joined in order, where one that says the reply before it again takes its
 * place. Narration (text beside a tool call) and a written-out call are never the answer, even in a turn with no reply;
 * they ride in `narration` only. A citation check takes the answer so far as the checked answer, and the replies after
 * it are merged with it once by {@link answerAfterCitationCheck}.
 */
export function turnAnswer(entries: ReadonlyArray<TurnAnswerEntry>): TurnAnswer {
	let replies: string[] = [];
	let narration = "";
	let checked: string | null = null;
	const settle = (): string => {
		const own = replies.join(ANSWER_SEGMENT_SEPARATOR);
		if (checked === null) return own;
		return own.length === 0 ? checked : answerAfterCitationCheck(checked, own);
	};
	for (const entry of entries) {
		if (entry.kind === "citation_check") {
			const answer = settle();
			if (answer.length > 0) checked = answer;
			replies = [];
			narration = "";
			continue;
		}
		const reading = readAssistantMessage(entry.message);
		if (reading === null) continue;
		if (reading.failed) narration = "";
		else if (reading.reply === null) narration = reading.wrote ? reading.text : narration;
		else {
			if (sameReply(replies.at(-1), reading.reply)) replies.pop();
			replies.push(reading.reply);
		}
	}
	return { text: settle(), replied: replies.length > 0 || checked !== null, narration };
}
