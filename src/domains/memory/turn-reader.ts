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

import { classifyCallFailure } from "../../core/call-failure.js";
import type { PancodeSettings } from "../../core/config.js";
import type { ThinkingLevel } from "../../core/defaults.js";
import { keepRouteLayers, mainRoute, targetWithDefaultModel } from "../../core/route-layers.js";
import { requestedThinking } from "../../core/telemetry/call-effort.js";
import type { TelemetryHub } from "../../core/telemetry/hub.js";
import type { CallRouteOrigin } from "../../core/telemetry/schemas.js";
import { isRecord } from "../../core/type-guards.js";
import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import { redactForMemoryRoute } from "../../lib/secrets/memory-route.js";
import { canonicalizeWireModelId, type ProvidersContract, resolveSideRoute } from "../providers/index.js";
import { openCallScope } from "../telemetry/index.js";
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

/**
 * Minimum reply length (characters) considered "long" when falling back to the
 * main model on a turn that made no changes. Empirically measured on local AI
 * (`qwen4-35b-a3b`): below 350 chars (1 paragraph), `ends` catches trailing
 * questions; starting at ~350 chars (2+ paragraphs), mid-reply questions and
 * silent decisions begin escaping the last-line `?` check.
 */
export const LONG_REPLY_CHARS = 350;

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_TOKENS = 768;
const MAX_REQUEST_CHARS = 1_200;
const MAX_REPLY_CHARS = 12_000;
const MAX_TITLE_CHARS = 48;
const MAX_STATE_CHARS = 20;
const MAX_SUGGESTION_CHARS = 120;
const MAX_SPOKEN_CHARS = 200;
const MAX_FINDINGS = 12;
const MIN_QUOTE_CHARS = 6;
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
	readonly options?: readonly string[];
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
	readonly route?: { readonly connectionId: string; readonly modelId: string };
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
	readonly timeoutMs?: number;
	readonly maxTokens?: number;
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
		.replace(/^-+|-+$/gu, "")
		.slice(0, 64);
}

/**
 * Verify that `rawQuote` appears verbatim in `reply`, returning the exact
 * substring from `reply` (handling whitespace collapsing) or `null` to drop it.
 */
function verifyQuoteInReply(reply: string, rawQuote: string): string | null {
	let candidate = rawQuote.trim();
	if (
		candidate.length >= 2 &&
		((candidate.startsWith('"') && candidate.endsWith('"')) ||
			(candidate.startsWith("'") && candidate.endsWith("'")) ||
			(candidate.startsWith("“") && candidate.endsWith("”")))
	) {
		candidate = candidate.slice(1, -1).trim();
	}
	if (candidate.length < MIN_QUOTE_CHARS || !/[\p{L}\p{N}]/u.test(candidate)) return null;
	if (reply.includes(candidate)) return candidate;

	// Build whitespace-collapsed view of `reply` mapped back to exact raw indices.
	const normChars: string[] = [];
	const normToRaw: number[] = [];
	let inWs = true;
	for (let i = 0; i < reply.length; i += 1) {
		const ch = reply[i] as string;
		if (/\s/u.test(ch)) {
			if (!inWs) {
				normChars.push(" ");
				normToRaw.push(i);
				inWs = true;
			}
		} else {
			normChars.push(ch);
			normToRaw.push(i);
			inWs = false;
		}
	}
	if (normChars.at(-1) === " ") {
		normChars.pop();
		normToRaw.pop();
	}
	const normReply = normChars.join("");
	const normCandidate = candidate.replace(/\s+/gu, " ").trim();
	if (normCandidate.length < MIN_QUOTE_CHARS) return null;
	const at = normReply.indexOf(normCandidate);
	if (at < 0) return null;
	const startRaw = normToRaw[at];
	const endRaw = normToRaw[at + normCandidate.length - 1];
	if (startRaw === undefined || endRaw === undefined) return null;
	return reply.slice(startRaw, endRaw + 1);
}

const STOP_WORDS: ReadonlySet<string> = new Set([
	"the",
	"and",
	"for",
	"with",
	"that",
	"this",
	"from",
	"into",
	"using",
	"used",
	"instead",
	"kept",
	"chose",
	"default",
]);

function significantTokens(text: string): Set<string> {
	return new Set(
		text
			.toLowerCase()
			.split(/[^a-z0-9]+/u)
			.filter((token) => token.length >= 3 && !STOP_WORDS.has(token)),
	);
}

function matchesRecordedDecision(finding: TurnReaderFinding, recorded: readonly RecordedDecisionRef[]): boolean {
	if (finding.kind !== "decision" || recorded.length === 0) return false;
	const fKey = finding.key ? normalizeKebab(finding.key) : "";
	const fText = `${finding.summary} ${finding.value ?? ""} ${finding.quote}`.toLowerCase();
	const fTokens = significantTokens(fText);
	for (const rec of recorded) {
		const rKey = normalizeKebab(rec.key);
		if (fKey.length > 0 && fKey === rKey) return true;
		const rVal = rec.value.trim().toLowerCase();
		const rTokens = significantTokens(`${rec.key} ${rec.label ?? ""} ${rec.value}`);
		if (rTokens.size === 0) continue;
		let overlap = 0;
		for (const token of rTokens) if (fTokens.has(token)) overlap += 1;
		const ratio = overlap / rTokens.size;
		if (ratio >= 0.6 || (rVal.length >= 4 && fText.includes(rVal) && overlap >= 2)) return true;
	}
	return false;
}

function buildSystemPrompt(input: Pick<TurnReaderInput, "needTitle" | "phoneListening" | "needNextSteps">): string {
	const fields: string[] = [
		'"findings": [{"kind":"question"|"decision","quote":"exact verbatim sentence from Reply","summary":"short plain description","key":"kebab-case-key-for-decisions","value":"chosen-option-for-decisions","options":["optional alternatives"]}]',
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
	const replyForModel = redactForMemoryRoute(sanitizeCallTargetText(input.reply.replace(ANSI_ESCAPE_RE, " "))).slice(
		0,
		MAX_REPLY_CHARS,
	);
	sections.push(`Reply:\n${replyForModel}`);
	return sections.join("\n\n");
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
	const stripped = raw
		.replace(/^```(?:json)?\s*/iu, "")
		.replace(/\s*```\s*$/u, "")
		.trim();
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
	if (parsed === null) return null;

	const findings: TurnReaderFinding[] = [];
	const rawFindings = Array.isArray(parsed.findings) ? parsed.findings : [];
	for (const entry of rawFindings) {
		if (findings.length >= MAX_FINDINGS) break;
		if (!isRecord(entry)) continue;
		const kind = entry.kind === "question" || entry.kind === "decision" ? entry.kind : null;
		if (kind === null || typeof entry.quote !== "string") continue;
		const verifiedQuote = verifyQuoteInReply(input.reply, entry.quote);
		if (verifiedQuote === null) continue;
		const summary =
			typeof entry.summary === "string" && cleanText(entry.summary, 200).length > 0
				? cleanText(entry.summary, 200)
				: cleanText(verifiedQuote, 200);
		const key = typeof entry.key === "string" ? normalizeKebab(entry.key) : "";
		const value = typeof entry.value === "string" ? cleanText(entry.value, 240) : "";
		const options = Array.isArray(entry.options)
			? entry.options
					.filter((opt): opt is string => typeof opt === "string")
					.map((opt) => cleanText(opt, 120))
					.filter((opt) => opt.length > 0)
					.slice(0, 4)
			: [];
		const candidate: TurnReaderFinding = {
			kind,
			quote: verifiedQuote,
			summary,
			...(kind === "decision" && key.length > 0 ? { key } : {}),
			...(kind === "decision" && value.length > 0 ? { value } : {}),
			...(options.length > 0 ? { options } : {}),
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
	maxTokens = DEFAULT_MAX_TOKENS,
): Promise<TurnReaderResult | null> {
	if (input.reply.trim().length === 0) return null;
	const response = await client.complete({
		purpose: "title",
		systemPrompt: buildSystemPrompt(input),
		userPrompt: redactForMemoryRoute(buildUserPrompt(input)),
		maxTokens,
		signal,
	});
	const result = parseTurnReaderResponse(response.text, input);
	if (result === null) return null;
	return client.route ? { ...result, route: { ...client.route } } : result;
}

interface ResolvedReaderTarget {
	readonly connectionId: string;
	readonly wireModelId: string;
	readonly origin: CallRouteOrigin;
	readonly thinkingLevel: ThinkingLevel;
	readonly dedicated: boolean;
}

function sameModelTarget(
	providers: ProvidersContract,
	left: { connection: string; model: string },
	right: { connection: string; model: string },
): boolean {
	if (left.connection !== right.connection) return false;
	const status = providers.list().find((entry) => entry.connection.id === left.connection);
	const norm = (id: string) => (status ? canonicalizeWireModelId(status, id).trim() : id.trim());
	return norm(left.model) === norm(right.model);
}

function resolveReaderTargets(
	providers: ProvidersContract,
	settings: Readonly<PancodeSettings>,
): { primary: ResolvedReaderTarget | null; mainFallback: ResolvedReaderTarget | null } {
	const rawMain = mainRoute(settings);
	const resolvedMain = rawMain ? targetWithDefaultModel(settings, rawMain) : null;
	const mainTarget: ResolvedReaderTarget | null =
		resolvedMain?.connection && resolvedMain.model
			? {
					connectionId: resolvedMain.connection.trim(),
					wireModelId: resolvedMain.model.trim(),
					origin: { scope: "session", key: "main", index: 0 },
					thinkingLevel: "off",
					dedicated: false,
				}
			: null;

	for (const role of ["title", "suggest"] as const) {
		const res = resolveSideRoute(providers, settings, role, { announce: false });
		const first = res.status === "routed" ? res.targets[0] : undefined;
		if (!first?.target.connection.trim() || !first.model?.trim()) continue;
		const connectionId = first.target.connection.trim();
		const wireModelId = first.model.trim();
		const isExplicit = first.origin.key === "title" || first.origin.key === "suggest";
		const differsFromMain =
			mainTarget === null ||
			!sameModelTarget(
				providers,
				{ connection: connectionId, model: wireModelId },
				{ connection: mainTarget.connectionId, model: mainTarget.wireModelId },
			);
		if (isExplicit || differsFromMain) {
			return {
				primary: {
					connectionId,
					wireModelId,
					origin: first.origin,
					thinkingLevel: first.target.thinkingLevel ?? "off",
					dedicated: true,
				},
				mainFallback: mainTarget,
			};
		}
	}
	return { primary: mainTarget, mainFallback: null };
}

async function runTarget(
	options: TurnReaderServiceOptions,
	settings: Readonly<PancodeSettings>,
	target: ResolvedReaderTarget,
	input: TurnReaderInput,
	admitFlow: AdmitBackgroundModelFlow,
	signal: AbortSignal,
): Promise<TurnReaderResult | null> {
	const timeoutMs = Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, settings.context.memory.timeoutMs);
	const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
	const sessionId = input.sessionId ?? options.callJournal.currentSessionId?.() ?? null;
	const budget: BackgroundBudgetInputs = {
		settings,
		...(options.sessionSpendUsd ? { sessionSpendUsd: options.sessionSpendUsd } : {}),
		...(options.callJournal.sideShare ? { sideShare: options.callJournal.sideShare } : {}),
		...(options.admitMeteredCall ? { admitMeteredCall: options.admitMeteredCall } : {}),
		...(sessionId !== null ? { sessionId } : {}),
	};
	const prepared = prepareBackgroundMemoryRoute(
		options.providers,
		target.connectionId,
		target.wireModelId,
		timeoutMs,
		options.bus ?? null,
		settings.connections,
		target.origin,
		"memory",
		admitFlow,
		budget,
		target.thinkingLevel,
	);
	const journalOptions = options.callJournal(target.connectionId, prepared.wireModelId, "title", target.origin);
	const runtime = journalOptions ? options.providers.getRuntime(journalOptions.runtimeId) : null;
	const connection = options.providers.getConnection(target.connectionId);
	const scope = await openCallScope(
		journalOptions
			? {
					...journalOptions,
					tier: runtime?.tier ?? "unknown",
					baseUrl: connection?.url ?? "",
					cacheTrackerMode: "stateless-head",
				}
			: undefined,
		{
			api: runtime?.apiFamily ?? "unknown",
			id: prepared.wireModelId,
			baseUrl: connection?.url ?? "",
		},
	);
	const identity = scope.startAttempt(requestedThinking(prepared.client.thinkingLevel));
	const sideShareAttempt =
		identity && journalOptions ? { sessionId: journalOptions.origin?.id ?? null, callId: identity.callId } : undefined;
	try {
		return await scope.withContext(() =>
			readTurnWithClient(
				{
					...prepared.client,
					complete: (req) =>
						prepared.client.complete({
							...req,
							callTelemetry: scope,
							...(sideShareAttempt ? { sideShareAttempt } : {}),
						}),
				},
				input,
				signal,
				maxTokens,
			),
		);
	} catch (error) {
		scope.settle({
			stopReason: signal.aborted ? "aborted" : "error",
			failure: classifyCallFailure(error, { invoked: false, aborted: signal.aborted }),
		});
		throw error;
	} finally {
		await scope.close();
	}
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
			if (signal?.aborted) return { status: "skipped", reason: "aborted" };
			if (input.reply.trim().length === 0) return { status: "skipped", reason: "empty_input" };

			const liveSettings = options.getSettings();
			if (!liveSettings) return { status: "skipped", reason: "unrouted" };
			const settings = structuredClone(liveSettings);
			keepRouteLayers(liveSettings, settings);

			const { primary, mainFallback } = resolveReaderTargets(options.providers, settings);
			if (primary === null) return { status: "skipped", reason: "unrouted" };
			const qualifiesForMain = input.reply.length >= LONG_REPLY_CHARS || input.changed;
			if (!primary.dedicated && !qualifiesForMain) {
				return { status: "skipped", reason: "short_unchanged" };
			}

			inFlight?.abort();
			const local = new AbortController();
			inFlight = local;
			const onAbort = (): void => local.abort();
			if (signal) signal.addEventListener("abort", onAbort, { once: true });
			const timeoutMs = Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, settings.context.memory.timeoutMs);
			const timer = setTimeout(() => local.abort(), timeoutMs + 5_000);
			timer.unref?.();

			try {
				let result: TurnReaderResult | null;
				try {
					result = await runTarget(options, settings, primary, input, admitFlow, local.signal);
				} catch (error) {
					if (
						error instanceof TaskMemoryInformationFlowBlockedError &&
						primary.dedicated &&
						mainFallback !== null &&
						qualifiesForMain &&
						!local.signal.aborted
					) {
						// Another provider was refused by information flow; fall back to the main model that authored the reply.
						result = await runTarget(options, settings, mainFallback, input, admitFlow, local.signal);
					} else {
						throw error;
					}
				}
				if (local.signal.aborted || signal?.aborted) return { status: "skipped", reason: "aborted" };
				return result === null ? { status: "skipped", reason: "malformed" } : { status: "ready", result };
			} catch (error) {
				if (local.signal.aborted || signal?.aborted) return { status: "skipped", reason: "aborted" };
				if (error instanceof TaskMemoryInformationFlowBlockedError) return { status: "skipped", reason: "privacy_refused" };
				if (error instanceof TaskMemoryEndpointBusyError || error instanceof TaskMemoryEndpointPreemptedError)
					return { status: "skipped", reason: "endpoint_busy" };
				if (error instanceof TaskMemoryBudgetSkipError) return { status: "skipped", reason: "budget_skipped" };
				return { status: "skipped", reason: "client_error" };
			} finally {
				clearTimeout(timer);
				if (signal) signal.removeEventListener("abort", onAbort);
				if (inFlight === local) inFlight = null;
			}
		},
		cancel(): void {
			inFlight?.abort();
			inFlight = null;
		},
	};
}
