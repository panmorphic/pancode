// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { outputClampMargin } from "../../../engine/ai.js";
import type { codeReadSkeletons, SerializeConversationOptions, SessionEntry } from "../../session/index.js";
import {
	estimateAgentContextTokens,
	observationSourceUnits,
	serializeConversation,
	TOOL_RESULT_MAX_CHARS,
} from "../../session/index.js";
import { buildTurnPrefixUserText, buildUserText } from "../compaction-prompts.js";
import type { ObservationSourceUnit } from "../contract.js";
import { exchangeEvidence } from "../observation-evidence.js";
import { buildUserMessage } from "./summary-stream.js";
import type { CompactInput } from "./types.js";

/** Floor for the per-message cap applied when a span only fits with user and assistant text clipped. */
export const MESSAGE_MIN_CHARS = 2000;

interface Serialized {
	text: string;
	previous: string;
	options: SerializeConversationOptions;
}

/** Output reserve bounded at half the summarizer window, matching `computeSummaryInputBudget`. */
function summaryOutputReserveRoom(summaryWindow: number, maxTokens: number | undefined, summaryRoom: number): number {
	return Math.min(maxTokens ?? summaryRoom, Math.floor(summaryWindow / 2));
}

/**
 * Target input token budget for a summary request, leaving output room,
 * clamp margin (when capped), and an 0.8 margin for chars/4 estimation drift.
 */
export function computeSummaryInputBudget(
	model: Pick<CompactInput["model"], "contextWindow" | "api">,
	maxTokens: number | undefined,
	summaryRoom: number,
	summaryOutputCap: number | undefined,
): number {
	const summaryWindow = model.contextWindow;
	if (!(summaryWindow > 0)) return 0;
	const clampMargin = summaryOutputCap !== undefined ? outputClampMargin(model.api) : 0;
	return Math.floor(
		(summaryWindow - summaryOutputReserveRoom(summaryWindow, maxTokens, summaryRoom) - clampMargin) * 0.8,
	);
}

/**
 * Hard input token ceiling enforced by `runSummaryRequest`:
 * `estimatedInput + Math.min(maxTokens ?? 1024, 1024) <= contextWindow`.
 */
export function summaryHardInputLimit(contextWindow: number, maxTokens: number | undefined): number {
	return contextWindow > 0 ? contextWindow - Math.min(maxTokens ?? 1024, 1024) : 0;
}

/** A slice cut before the assistant message that followed it still holds results a model call read. */
function assistantFollows(entries: ReadonlyArray<SessionEntry>, slice: ReadonlyArray<SessionEntry>): boolean {
	const last = slice.length > 0 ? entries.lastIndexOf(slice[slice.length - 1] as SessionEntry) : -1;
	if (last < 0) return false;
	for (let i = last + 1; i < entries.length; i++) {
		const entry = entries[i];
		if (entry?.kind === "message" && entry.role === "assistant") return true;
	}
	return false;
}

/** Serialize a history slice and its prior context under the supplied tool-result and message caps. */
export function serializeSummarySlice(
	entries: ReadonlyArray<SessionEntry>,
	slice: ReadonlyArray<SessionEntry>,
	previousEntries: ReadonlyArray<SessionEntry>,
	skeletons: Awaited<ReturnType<typeof codeReadSkeletons>>,
	toolResultMaxChars?: number,
	messageMaxChars?: number,
): Serialized {
	const caps = toolResultMaxChars === undefined ? {} : { toolResultMaxChars };
	const options: SerializeConversationOptions = {
		assistantFollows: assistantFollows(entries, slice),
		skeletons,
		...caps,
		...(messageMaxChars === undefined ? {} : { messageMaxChars }),
	};
	return {
		text: serializeConversation(slice, options),
		previous:
			previousEntries.length > 0
				? serializeConversation(previousEntries, {
						assistantFollows: assistantFollows(entries, previousEntries),
						skeletons,
						...caps,
					})
				: "",
		options,
	};
}

/**
 * `ordinary` with every repeat of an identical successful tool exchange cut to a one-line stub that names the first,
 * or null when nothing repeats or the stubs would not be shorter.
 */
function stubRepeatedExchanges(
	units: readonly ObservationSourceUnit[],
	ordinary: string,
	serialize: (refs: readonly string[]) => string,
): string | null {
	// Exchanges that ran the same and read the same here: one evicted from the working set renders as its own stub.
	const groups = new Map<string, { text: string; positions: number[] }>();
	for (const [position, unit] of units.entries()) {
		const evidence = exchangeEvidence(unit);
		if (!evidence?.succeeded) continue;
		const text = serialize(unit.refs);
		const key = `${evidence.key}\n${text}`;
		const group = groups.get(key);
		if (group) group.positions.push(position);
		else groups.set(key, { text, positions: [position] });
	}
	const swaps = new Map<number, { text: string; shown: string }>();
	for (const { text, positions } of groups.values()) {
		const [first = 0, ...repeats] = positions;
		const shown = [
			`[Exchange ${first + 1}]\n${text}`,
			...repeats.map((at) => `[Exchange ${at + 1}: repeated exchange ${first + 1}, identical call and result.]`),
		];
		if (shown.join("").length >= text.length * positions.length) continue;
		for (const [i, at] of positions.entries()) swaps.set(at, { text, shown: shown[i] ?? text });
	}
	if (swaps.size === 0) return null;
	const original: string[] = [];
	const stubbed: string[] = [];
	let run: string[] = [];
	const flush = () => {
		const text = run.length > 0 ? serialize(run) : "";
		if (text) {
			original.push(text);
			stubbed.push(text);
		}
		run = [];
	};
	for (const [position, unit] of units.entries()) {
		const swap = swaps.get(position);
		if (!swap) {
			run.push(...unit.refs);
			continue;
		}
		flush();
		original.push(swap.text);
		stubbed.push(swap.shown);
	}
	flush();
	// Splitting can change assistant-call deduplication or clipping annotations. Never substitute across that boundary.
	return original.join("\n\n") === ordinary ? stubbed.join("\n\n") : null;
}

/** The summary request text for one history slice, under the caps that fit it to the summarizer's window. */
export function representSummarySlice(
	{
		input,
		entries,
		systemPrompt,
		skeletons,
		maxTokens,
		summaryRoom,
		historyRoom,
		prefixRoom,
		activeRequest,
	}: {
		input: CompactInput;
		entries: readonly SessionEntry[];
		systemPrompt: string;
		skeletons: Awaited<ReturnType<typeof codeReadSkeletons>>;
		maxTokens: number | undefined;
		summaryRoom: number;
		historyRoom: number | undefined;
		prefixRoom: number | undefined;
		activeRequest: string | undefined;
	},
	slice: readonly SessionEntry[],
	rawSlice: readonly SessionEntry[],
	previousEntries: readonly SessionEntry[],
	split: boolean,
): string {
	const buildWith = (text: string, previous: string) =>
		split
			? buildTurnPrefixUserText(text, input.instructions, previous, prefixRoom)
			: buildUserText(text, input.instructions, previous, activeRequest, historyRoom);
	// A summary request sees whole tool results when they fit the summarizer's
	// window beside its output room, else the largest per-result cap that fits,
	// never below TOOL_RESULT_MAX_CHARS. The fixed 2000-char cap kept only a long
	// read's opening even with the window nearly empty, so a checkpoint written
	// between two reads and the answer lost every value past it and the answer
	// filled the gap from the other file. The margin covers the chars/4 estimate
	// running under real tokenization of code. A capped summary on a small window
	// also leaves the room Pi's clamp keeps past the input: sized to the window's
	// edge, the wire cut its output below the budget the request names.
	const priceUserText = (userText: string): number =>
		estimateAgentContextTokens({ systemPrompt, messages: [buildUserMessage(userText)] });
	const summaryInputBudget = computeSummaryInputBudget(input.model, maxTokens, summaryRoom, input.summaryOutputCap);
	const serializeWithinBudget = (): Serialized => {
		const render = (toolResultMaxChars?: number, messageMaxChars?: number): Serialized =>
			serializeSummarySlice(entries, slice, previousEntries, skeletons, toolResultMaxChars, messageMaxChars);
		const capped = render();
		if (summaryInputBudget <= 0) return capped;
		const price = (serialized: Serialized) => priceUserText(buildWith(serialized.text, serialized.previous));
		const whole = render(Number.POSITIVE_INFINITY);
		if (price(whole) <= summaryInputBudget) return whole;
		if ((whole.text === capped.text && whole.previous === capped.previous) || price(capped) >= summaryInputBudget) {
			// Smallest tool-result cap still does not fit: one oversized user or
			// assistant message would block every compaction, so clip message text
			// for the summarizer only, halving down to a floor.
			let messageMaxChars = capped.text.length;
			let clipped = capped;
			while (messageMaxChars > MESSAGE_MIN_CHARS) {
				messageMaxChars = Math.max(MESSAGE_MIN_CHARS, Math.floor(messageMaxChars / 2));
				clipped = render(undefined, messageMaxChars);
				if (price(clipped) <= summaryInputBudget) return clipped;
			}
			return clipped;
		}
		let fits = TOOL_RESULT_MAX_CHARS;
		let over = Math.max(whole.text.length, whole.previous.length);
		while (over - fits > 1) {
			const cap = Math.floor((fits + over) / 2);
			if (price(render(cap)) <= summaryInputBudget) fits = cap;
			else over = cap;
		}
		return render(fits);
	};
	const { text, previous, options } = serializeWithinBudget();
	if (input.stubRepeats !== true) return buildWith(text, previous);
	const positions = new Map(slice.map((entry, i) => [entry.turnId, i]));
	const lastAssistant = slice.map((entry) => entry.kind === "message" && entry.role).lastIndexOf("assistant");
	// Units come from the raw ledger; each is rendered from the projected slice under the ordinary text's caps.
	const stubbed = stubRepeatedExchanges(observationSourceUnits(rawSlice), text, (refs) => {
		const at = refs.flatMap((ref) => positions.get(ref) ?? []);
		return serializeConversation(
			at.flatMap((i) => slice[i] ?? []),
			{ ...options, assistantFollows: options.assistantFollows === true || (at.at(-1) ?? -1) < lastAssistant },
		);
	});
	return buildWith(stubbed ?? text, previous);
}
