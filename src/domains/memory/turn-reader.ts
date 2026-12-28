// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Single post-turn reader: after a turn settles, one side call reads the
 * assistant's reply and returns open questions for the operator, silent
 * decisions taken without them, follow-up next steps, a live session title
 * when one is due, and short spoken words when a phone is listening.
 *
 * Replaces the separate calls for titles and next-prompt suggestions.
 * Runs off the submit path; new input cancels it immediately. Without a
 * dedicated routed model, the main model reads its own reply only when the
 * reply is long (`LONG_REPLY_CHARS`) or the turn changed something. Replies
 * only cross to another provider through the information-flow check (#50).
 */

import type { PancodeSettings } from "../../core/config.js";
import type { ThinkingLevel } from "../../core/defaults.js";
import { keepRouteLayers, routeOf, targetWithDefaultModel } from "../../core/route-layers.js";
import type { TelemetryHub } from "../../core/telemetry/hub.js";
import type { CallRouteOrigin } from "../../core/telemetry/schemas.js";
import { isRecord } from "../../core/type-guards.js";
import { sanitizeCallTargetText, sanitizeMultilineDisplayText } from "../../lib/call-target/call-target.js";
import { redactForMemoryRoute } from "../../lib/secrets/memory-route.js";
import { canonicalizeWireModelId, type ProvidersContract, resolveSideRoute } from "../providers/index.js";
import {
	type AdmitBackgroundMeteredCall,
	type AdmitBackgroundModelFlow,
	type BackgroundBudgetInputs,
	type BackgroundCallJournal,
	createMemoryFlowAdmission,
	memoryDataRefusal,
	prepareBackgroundMemoryRoute,
} from "./background-route.js";
import {
	TaskMemoryBudgetSkipError,
	TaskMemoryEndpointBusyError,
	TaskMemoryEndpointPreemptedError,
	TaskMemoryInformationFlowBlockedError,
	type TaskMemoryModelClient,
} from "./task-memory-policy.js";

/** First measured multi-paragraph reply where the last-line guess missed a question. */
export const LONG_REPLY_CHARS = 349;

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_TOKENS = 768;
const MAX_REQUEST_CHARS = 1_200;
const MAX_TITLE_CHARS = 48;
const MAX_STATE_CHARS = 20;
const MAX_SUGGESTION_CHARS = 120;
const MAX_SPOKEN_CHARS = 200;
const ELLIPSIS = "...";
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI escape sequences from untrusted text.
const ANSI_ESCAPE_RE = /\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/gu;

export interface RecordedDecisionRef {
	readonly key: string;
	readonly value: string;
	readonly label?: string;
}

export interface TurnReaderInput {
	readonly request: string;
	readonly reply: string;
	readonly changed: boolean;
	readonly recordedDecisions?: readonly RecordedDecisionRef[];
	readonly needTitle?: boolean;
	readonly phoneListening?: boolean;
	readonly needNextSteps?: boolean;
	readonly activeTasks?: readonly string[];
	readonly recentTools?: readonly string[];
	readonly sessionId?: string | null;
}

export interface TurnReaderFinding {
	readonly kind: "question" | "decision";
	readonly quote: string;
	readonly summary: string;
	readonly key?: string;
	readonly value?: string;
}

export interface TurnReaderTitle {
	readonly title: string;
	readonly state?: string;
}

export interface TurnReaderResult {
	readonly findings: readonly TurnReaderFinding[];
	readonly nextSteps: readonly string[];
	readonly title?: TurnReaderTitle;
	readonly spoken?: string;
}

export type TurnReaderSkipReason =
	| "aborted"
	| "empty_input"
	| "short_unchanged"
	| "unrouted"
	| "privacy_refused"
	| "endpoint_busy"
	| "budget_skipped"
	| "client_error"
	| "malformed";

export type TurnReaderOutcome =
	| { readonly status: "ready"; readonly result: TurnReaderResult }
	| { readonly status: "skipped"; readonly reason: TurnReaderSkipReason };

export interface TurnReaderServiceOptions {
	readonly providers: ProvidersContract;
	readonly getSettings: () => Readonly<PancodeSettings> | undefined;
	readonly bus?: Pick<TelemetryHub, "emit"> | null;
	readonly admitModelFlow: (destination: {
		connectionId: string;
		runtimeId: string;
		wireModelId: string;
	}) => string | null;
	readonly sessionSpendUsd?: () => number;
	readonly admitMeteredCall?: AdmitBackgroundMeteredCall;
	readonly callJournal: BackgroundCallJournal;
}

export interface TurnReaderService {
	read(input: TurnReaderInput, signal?: AbortSignal): Promise<TurnReaderOutcome>;
	cancel(): void;
}

function toGraphemes(text: string): string[] {
	return Array.from(GRAPHEME_SEGMENTER.segment(text), ({ segment }) => segment);
}

function takeWithinCap(graphemes: readonly string[], maxChars: number): string {
	let out = "";
	let codePoints = 0;
	let count = 0;
	for (const grapheme of graphemes) {
		const cp = [...grapheme].length;
		if (count + 1 > maxChars || codePoints + cp > maxChars) break;
		out += grapheme;
		count += 1;
		codePoints += cp;
	}
	return out;
}

function cleanText(raw: string, maxChars: number): string {
	const cleaned = redactForMemoryRoute(sanitizeCallTargetText(raw.replace(ANSI_ESCAPE_RE, " ")))
		.replace(/\[modal:[^\]]*\]/giu, " ")
		.replace(/\p{Cc}+/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
	const graphemes = toGraphemes(cleaned);
	if (graphemes.length <= maxChars && [...cleaned].length <= maxChars) return cleaned;
	return takeWithinCap(graphemes, maxChars).trim();
}

function sanitizeTitleField(raw: string, maxChars: number, capitalizeFirst: boolean): string {
	const cleaned = redactForMemoryRoute(sanitizeCallTargetText(raw.replace(ANSI_ESCAPE_RE, " ")))
		.replace(/```[\s\S]*?```/gu, " ")
		.replace(/`([^`]+)`/gu, "$1")
		.replace(/\[modal:[^\]]*\]/giu, " ")
		.replace(/\p{Cc}+/gu, " ")
		.replace(/^["'`#\-\s]+|["'`.\s]+$/gu, "")
		.replace(/\s+/gu, " ")
		.trim();
	if (cleaned.length === 0) return "";
	let cased = cleaned;
	if (capitalizeFirst) {
		const parts = toGraphemes(cleaned);
		const first = parts[0];
		if (first !== undefined) cased = `${first.toUpperCase()}${parts.slice(1).join("")}`;
	}
	const graphemes = toGraphemes(cased);
	let result: string;
	if (graphemes.length <= maxChars && [...cased].length <= maxChars) {
		result = cased;
	} else {
		const prefix = takeWithinCap(graphemes, Math.max(1, maxChars - ELLIPSIS.length));
		const boundary = prefix.lastIndexOf(" ");
		const head = (boundary >= Math.floor(prefix.length * 0.55) ? prefix.slice(0, boundary) : prefix).trim();
		if (head.length === 0 || !/[\p{L}\p{N}]/u.test(head)) return "";
		result = `${head}${ELLIPSIS}`;
	}
	return /[\p{L}\p{N}]/u.test(result) ? result : "";
}

/** Sanitize one follow-up prompt line; rejects empty strings and leading `/` slash commands. */
export function sanitizeSuggestionText(raw: string, maxChars = MAX_SUGGESTION_CHARS): string | null {
	if (typeof raw !== "string") return null;
	const cleaned = redactForMemoryRoute(sanitizeCallTargetText(raw.replace(ANSI_ESCAPE_RE, " ")))
		.replace(/```[\s\S]*?```/gu, " ")
		.replace(/`([^`]+)`/gu, "$1")
		.replace(/[\p{Cc}\p{Cf}]+/gu, " ")
		.replace(/^[\s"'`*\-•]+|[\s"'`]+$/gu, "")
		.replace(/\s+/gu, " ")
		.trim();
	if (cleaned.length === 0 || cleaned.startsWith("/")) return null;
	const graphemes = toGraphemes(cleaned);
	const bounded =
		graphemes.length <= maxChars && [...cleaned].length <= maxChars ? cleaned : takeWithinCap(graphemes, maxChars).trim();
	if (
		bounded.length === 0 ||
		bounded.startsWith("/") ||
		toGraphemes(bounded).length < 3 ||
		!/[\p{L}\p{N}]/u.test(bounded)
	)
		return null;
	return bounded;
}

function sanitizeSpokenText(raw: string): string | undefined {
	const cleaned = redactForMemoryRoute(sanitizeCallTargetText(raw.replace(ANSI_ESCAPE_RE, " ")))
		.replace(/```[\s\S]*?```/gu, " ")
		.replace(/[`*#|<>[\]]/gu, "")
		.replace(/\p{Cc}+/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
	if (cleaned.length === 0 || !/[\p{L}\p{N}]/u.test(cleaned)) return undefined;
	const graphemes = toGraphemes(cleaned);
	if (graphemes.length <= MAX_SPOKEN_CHARS && [...cleaned].length <= MAX_SPOKEN_CHARS) return cleaned;
	return `${takeWithinCap(graphemes, MAX_SPOKEN_CHARS - 1).trimEnd()}…`;
}

function normalizeKebab(raw: string): string {
	return raw
		.toLowerCase()
		.replace(/[^a-z0-9]+/gu, "-")
		.replace(/^-+|-+$/gu, "");
}

function matchesRecordedDecision(finding: TurnReaderFinding, recorded: readonly RecordedDecisionRef[]): boolean {
	if (finding.kind !== "decision" || recorded.length === 0) return false;
	const text = `-${normalizeKebab(`${finding.summary} ${finding.quote} ${finding.value ?? ""}`)}-`;
	return recorded.some((record) => {
		const key = normalizeKebab(record.key);
		if (key && finding.key === key) return true;
		const value = normalizeKebab(record.value);
		return !!key && !!value && text.includes(`-${value}-`) && key.split("-").every((word) => text.includes(`-${word}-`));
	});
}

function buildSystemPrompt(input: Pick<TurnReaderInput, "needTitle" | "phoneListening" | "needNextSteps">): string {
	const fields: string[] = [
		'"findings": [{"kind":"question"|"decision","quote":"exact verbatim sentence from Reply","summary":"short plain description","key":"kebab-case-key-for-decisions","value":"chosen-option-for-decisions"}]',
	];
	if (input.needNextSteps)
		fields.push('"nextSteps": ["up to 4 concise single-line operator next prompts, never starting with /"]');
	if (input.needTitle)
		fields.push(
			'"title": {"title":"2 to 4 word capitalized gerund/action title (<48 chars)","state":"optional 1 to 3 word phase (<20 chars)"}',
		);
	if (input.phoneListening)
		fields.push('"spoken": "1-2 short plain-speech sentences for a phone call, no code/paths/markdown (<200 chars)"');

	return `You read an engineering assistant's finished reply alongside the operator's request and extract what the operator still needs to answer or confirm.
Return ONLY one valid JSON object with these keys:
{${fields.join(", ")}}

Rules for "findings" (scan the ENTIRE reply — beginning, middle, lists, caveats, and end — not just the last sentence):
1. kind "question": ANY sentence or clause directed at the operator that asks a question, asks for confirmation/preference/clarification, or offers a concrete choice ("Should we...", "Would you like...", "Do you prefer...", "Which approach...", "Let me know whether...").
   - Ignore generic pleasantries with no concrete question (e.g. "Let me know if you need anything else" or "Feel free to ask if you have questions").
   - Ignore rhetorical questions and questions inside code, logs, or error text.
2. kind "decision": ANY concrete design, implementation, configuration, default, scope, fallback, or behavioral choice the assistant made WITHOUT the operator asking for it in Request (e.g. "I defaulted to...", "I went with...", "I chose X over Y", "Assuming X, I...", "For now I left/skipped/kept...", "Rather than X, I...", "I opted for...").
   - Do NOT flag choices the operator explicitly requested in Request (even if formatted differently, such as 30_000 for 30000).
   - Do NOT flag routine facts, test results, file lists, or mechanical coding details.
   - Do NOT repeat anything listed under "Already recorded decisions".
3. "quote" MUST be copied verbatim character-for-character from Reply (the exact sentence or clause). Never paraphrase, never add "..." inside a quote. Every finding without a verbatim quote in Reply is discarded.
4. When the reply has no unasked decisions and no concrete open questions, return "findings": []. Prefer precision over guessing.`;
}

function buildUserPrompt(input: TurnReaderInput): string {
	const sections: string[] = [];
	if (input.activeTasks && input.activeTasks.length > 0) {
		const tasks = input.activeTasks
			.map((t) => cleanText(t, 120))
			.filter(Boolean)
			.slice(0, 3);
		if (tasks.length > 0) sections.push(`Active tasks: ${tasks.join(" | ")}`);
	}
	if (input.recentTools && input.recentTools.length > 0) {
		const tools = input.recentTools
			.map((t) => cleanText(t, 40))
			.filter(Boolean)
			.slice(0, 4);
		if (tools.length > 0) sections.push(`Recent tools: ${tools.join(", ")}`);
	}
	if (input.recordedDecisions && input.recordedDecisions.length > 0) {
		const lines = input.recordedDecisions
			.slice(0, 12)
			.map((d) => `- ${cleanText(d.key, 64)}: ${cleanText(d.value, 160)}${d.label ? ` (${cleanText(d.label, 80)})` : ""}`);
		sections.push(`Already recorded decisions (do NOT list these again):\n${lines.join("\n")}`);
	}
	sections.push(`Request:\n${cleanText(input.request, MAX_REQUEST_CHARS)}`);
	// Keep line breaks and exact characters in Reply so verbatim quotes match input.reply.
	const replyForModel = sanitizeMultilineDisplayText(input.reply).text;
	sections.push(`Reply:\n${replyForModel}`);
	return sections.join("\n\n");
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
	const stripped = raw.replace(/<(think|thinking|reasoning|scratchpad)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/giu, "");
	const start = stripped.indexOf("{");
	const end = stripped.lastIndexOf("}");
	if (start < 0 || end <= start) return null;
	try {
		const parsed = JSON.parse(stripped.slice(start, end + 1));
		return isRecord(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

function parseTurnReaderResponse(raw: string, input: TurnReaderInput): TurnReaderResult | null {
	const parsed = extractJsonObject(raw);
	if (!Array.isArray(parsed?.findings)) return null;

	const findings: TurnReaderFinding[] = [];
	for (const entry of parsed.findings) {
		if (!isRecord(entry)) continue;
		const kind = entry.kind === "question" || entry.kind === "decision" ? entry.kind : null;
		if (kind === null || typeof entry.quote !== "string") continue;
		const quote = entry.quote.trim();
		if (!/[\p{L}\p{N}]/u.test(quote) || !input.reply.includes(quote)) continue;
		const summary = typeof entry.summary === "string" ? cleanText(entry.summary, 200) : "";
		const key = typeof entry.key === "string" ? normalizeKebab(entry.key).slice(0, 64) : "";
		const value = typeof entry.value === "string" ? cleanText(entry.value, 240) : "";
		const candidate: TurnReaderFinding = {
			kind,
			quote,
			summary: summary || cleanText(quote, 200),
			...(kind === "decision" && key.length > 0 ? { key } : {}),
			...(kind === "decision" && value.length > 0 ? { value } : {}),
		};
		if (matchesRecordedDecision(candidate, input.recordedDecisions ?? [])) continue;
		const duplicate = findings.some(
			(existing) =>
				existing.kind === candidate.kind &&
				(existing.quote.includes(candidate.quote) || candidate.quote.includes(existing.quote)),
		);
		if (duplicate) continue;
		findings.push(candidate);
	}

	const nextSteps: string[] = [];
	if (input.needNextSteps && Array.isArray(parsed.nextSteps)) {
		for (const item of parsed.nextSteps) {
			if (nextSteps.length >= 4) break;
			if (typeof item !== "string") continue;
			const clean = sanitizeSuggestionText(item);
			if (clean !== null && !nextSteps.includes(clean)) nextSteps.push(clean);
		}
	}

	let title: TurnReaderTitle | undefined;
	if (input.needTitle && isRecord(parsed.title) && typeof parsed.title.title === "string") {
		const cleanTitle = sanitizeTitleField(parsed.title.title, MAX_TITLE_CHARS, true);
		if (toGraphemes(cleanTitle).length >= 3) {
			const cleanState =
				typeof parsed.title.state === "string" ? sanitizeTitleField(parsed.title.state, MAX_STATE_CHARS, false) : "";
			title = { title: cleanTitle, ...(cleanState.length > 0 ? { state: cleanState } : {}) };
		}
	}

	const spoken =
		input.phoneListening && typeof parsed.spoken === "string" ? sanitizeSpokenText(parsed.spoken) : undefined;

	return {
		findings,
		nextSteps,
		...(title !== undefined ? { title } : {}),
		...(spoken !== undefined ? { spoken } : {}),
	};
}

/** Run the reader prompt against any `TaskMemoryModelClient` (also used by offline proof probes). */
export async function readTurnWithClient(
	client: TaskMemoryModelClient,
	input: TurnReaderInput,
	signal: AbortSignal,
): Promise<TurnReaderResult | null> {
	if (input.reply.trim().length === 0) return null;
	const response = await client.complete({
		purpose: "title",
		systemPrompt: buildSystemPrompt(input),
		userPrompt: redactForMemoryRoute(buildUserPrompt(input)),
		maxTokens: DEFAULT_MAX_TOKENS,
		signal,
	});
	return parseTurnReaderResponse(response.text, input);
}

interface ResolvedReaderTarget {
	readonly connectionId: string;
	readonly wireModelId: string;
	readonly origin: CallRouteOrigin;
	readonly thinkingLevel: ThinkingLevel;
	readonly dedicated: boolean;
}

function resolveReaderTarget(
	providers: ProvidersContract,
	settings: Readonly<PancodeSettings>,
): ResolvedReaderTarget | null {
	const route = routeOf(settings, "main");
	const main = route.targets[0] && targetWithDefaultModel(settings, route.targets[0]);
	for (const role of ["title", "suggest"] as const) {
		const res = resolveSideRoute(providers, settings, role, { announce: false });
		const first = res.status === "routed" ? res.targets[0] : undefined;
		if (!first?.target.connection.trim() || !first.model?.trim()) continue;
		if (res.resolution.steps.find((step) => step.skipped === null)?.target === "main") continue;
		const connectionId = first.target.connection.trim();
		const wireModelId = first.model.trim();
		if (first.origin.key !== role && main?.connection === connectionId && main.model) {
			const status = providers.list().find((entry) => entry.connection.id === connectionId);
			const canonical = (id: string) => (status ? canonicalizeWireModelId(status, id) : id);
			if (canonical(main.model) === canonical(wireModelId)) continue;
		}
		return {
			connectionId,
			wireModelId,
			origin: first.origin,
			thinkingLevel: first.target.thinkingLevel ?? "off",
			dedicated: true,
		};
	}
	const step = route.steps.find((candidate) => candidate.skipped === null);
	if (!main?.model || !step) return null;
	return {
		connectionId: main.connection,
		wireModelId: main.model,
		origin: { scope: step.scope, key: step.key, index: 0, ...(step.set ? { set: step.set } : {}) },
		thinkingLevel: "off",
		dedicated: false,
	};
}

async function runTarget(
	options: TurnReaderServiceOptions,
	settings: Readonly<PancodeSettings>,
	target: ResolvedReaderTarget,
	input: TurnReaderInput,
	admitFlow: AdmitBackgroundModelFlow,
	signal: AbortSignal,
): Promise<TurnReaderResult | null> {
	const timeoutMs = Math.min(DEFAULT_TIMEOUT_MS, settings.context.memory.timeoutMs);
	const sessionId = input.sessionId ?? options.callJournal.currentSessionId?.() ?? null;
	const budget: BackgroundBudgetInputs = {
		settings,
		...(options.sessionSpendUsd ? { sessionSpendUsd: options.sessionSpendUsd } : {}),
		...(options.callJournal.sideShare ? { sideShare: options.callJournal.sideShare } : {}),
		...(options.admitMeteredCall ? { admitMeteredCall: options.admitMeteredCall } : {}),
		...(sessionId !== null ? { sessionId } : {}),
	};
	let sentTo: Parameters<AdmitBackgroundModelFlow>[0] | undefined;
	const check: AdmitBackgroundModelFlow = (destination) => {
		const live = options.getSettings();
		const current = live && resolveReaderTarget(options.providers, live);
		if (
			!current ||
			current.connectionId !== target.connectionId ||
			current.wireModelId !== target.wireModelId ||
			current.origin.scope !== target.origin.scope ||
			current.origin.key !== target.origin.key ||
			(sessionId && options.callJournal.currentSessionId && options.callJournal.currentSessionId() !== sessionId)
		)
			return "turn reader route or session changed";
		sentTo = destination;
		return admitFlow(destination);
	};
	const prepared = prepareBackgroundMemoryRoute(
		options.providers,
		target.connectionId,
		target.wireModelId,
		timeoutMs,
		options.bus ?? null,
		settings.connections,
		target.origin,
		options.callJournal,
		check,
		budget,
		target.thinkingLevel,
	);
	const result = await readTurnWithClient(prepared.client, input, signal);
	signal.throwIfAborted();
	const refusal = sentTo && check(sentTo);
	if (refusal) throw new TaskMemoryInformationFlowBlockedError(refusal);
	return result;
}

/** Create the single post-turn reader service; keeps at most one call in flight and cancels on new input. */
export function createTurnReaderService(options: TurnReaderServiceOptions): TurnReaderService {
	let inFlight: AbortController | null = null;
	const admitFlow = createMemoryFlowAdmission(
		(dest) => options.admitModelFlow(dest),
		() => options.callJournal.currentSessionId?.() ?? null,
		options.bus ?? { emit: () => false },
		memoryDataRefusal(options.getSettings),
	);

	return {
		async read(input, signal): Promise<TurnReaderOutcome> {
			inFlight?.abort();
			if (signal?.aborted) return { status: "skipped", reason: "aborted" };
			if (input.reply.trim().length === 0) return { status: "skipped", reason: "empty_input" };

			const liveSettings = options.getSettings();
			if (!liveSettings) return { status: "skipped", reason: "unrouted" };
			const settings = structuredClone(liveSettings);
			keepRouteLayers(liveSettings, settings);

			const primary = resolveReaderTarget(options.providers, settings);
			if (primary === null) return { status: "skipped", reason: "unrouted" };
			const qualifiesForMain = input.reply.length >= LONG_REPLY_CHARS || input.changed;
			if (!primary.dedicated && !qualifiesForMain) {
				return { status: "skipped", reason: "short_unchanged" };
			}

			const local = new AbortController();
			inFlight = local;
			const combined = signal ? AbortSignal.any([local.signal, signal]) : local.signal;

			try {
				const result = await runTarget(options, settings, primary, input, admitFlow, combined);
				if (combined.aborted) return { status: "skipped", reason: "aborted" };
				return result === null ? { status: "skipped", reason: "malformed" } : { status: "ready", result };
			} catch (error) {
				if (combined.aborted) return { status: "skipped", reason: "aborted" };
				if (error instanceof TaskMemoryInformationFlowBlockedError) return { status: "skipped", reason: "privacy_refused" };
				if (error instanceof TaskMemoryEndpointBusyError || error instanceof TaskMemoryEndpointPreemptedError)
					return { status: "skipped", reason: "endpoint_busy" };
				if (error instanceof TaskMemoryBudgetSkipError) return { status: "skipped", reason: "budget_skipped" };
				return { status: "skipped", reason: "client_error" };
			} finally {
				if (inFlight === local) inFlight = null;
			}
		},
		cancel(): void {
			inFlight?.abort();
			inFlight = null;
		},
	};
}
