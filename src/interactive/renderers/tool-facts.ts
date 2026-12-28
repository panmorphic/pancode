// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { type CallFactRowState, callFactRowState } from "../../core/call-fact.js";
import { type RunCountBuckets, type RunFacts, type RunOutcome, runCountBuckets } from "../../core/run-row.js";
import { isSkillLoadRefusal, type SkillLoadRefusal } from "../../core/skill-activation.js";
import { ToolNames } from "../../core/tool-names.js";
import { effectiveToolCall } from "../../core/tool-surface.js";
import { isRecord } from "../../core/type-guards.js";
import { isPartialWorkOutcomeCode, PARTIAL_WORK_SHORT_LABEL } from "../../core/views/run-lifecycle.js";
import { formatSize } from "../../core/views/tool-words.js";
import { isCheckerValidationExempt } from "../../domains/dispatch/failure-headline.js";
import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import { isGatewayChain } from "../../tools/gateway-display.js";
import type { ResolvedToolRow } from "../../tools/presentation.js";
/** The fact ledger a settled tool row carries: class facts, sizes, offload, skill loads, and the output meta and footer. */
import { cardRows } from "../card.js";
import { holdFact, joinFacts } from "../theme/index.js";
import {
	countSummary,
	detailsOf,
	didNotRun,
	green,
	informational,
	numberField,
	observationOf,
	optionalCompactMs,
	red,
	refusedTasksOf,
	SEP,
	stringField,
	type ToolExecutionFinished,
	theme,
	toolMeta,
	yellow,
} from "./tool-call-model.js";
import {
	changeStat,
	commandStatusLine,
	formatVerifyTimeoutSeconds,
	resultLineCount,
	stoppedIdle,
} from "./tool-result-text.js";

interface SkillLoadFacts {
	name: string;
	description: string | null;
	activation: string | null;
	allowedTools: string[];
	disallowedTools: string[];
	allowListAdvisory: boolean;
	drifted: boolean;
}

function factStateOf(finished: ToolExecutionFinished | null): CallFactRowState | undefined {
	return finished?.fact === undefined ? undefined : callFactRowState(finished.fact);
}

export function skillLoadFacts(finished: ToolExecutionFinished): SkillLoadFacts | null {
	const details = detailsOf(finished.result);
	const call = effectiveToolCall(finished.toolName, finished.args, details);
	// A chain that loaded a skill carries the activation on its aggregate
	// details: a skill-load row, though the chain itself is no context call.
	const activationChain =
		isGatewayChain(finished.toolName, finished.args, details) && details?.capability === ToolNames.Context;
	if ((call.toolName !== ToolNames.Context && !activationChain) || factStateOf(finished) !== "ran") return null;
	if (call.args?.scope !== "skills" && !activationChain) return null;
	const name = stringField(details, "name");
	if (name === null) return null;
	const declared = (key: string): string[] =>
		Array.isArray(details?.[key])
			? (details[key] as unknown[]).filter((tool): tool is string => typeof tool === "string")
			: [];
	return {
		name,
		description: stringField(details, "description"),
		activation: stringField(details, "activation"),
		allowedTools: declared("allowedTools"),
		disallowedTools: declared("disallowedTools"),
		allowListAdvisory: details?.allowListAdvisory === true,
		drifted: details?.drift === "mismatch",
	};
}

/** A skill the context tool refused to load, from the structured reason in its error details. */
export function skillRefusalOf(finished: ToolExecutionFinished | null): SkillLoadRefusal | null {
	const state = factStateOf(finished);
	if (finished === null || (state !== "refused" && state !== "failed")) return null;
	const refusal = detailsOf(finished.result)?.refusal;
	return isSkillLoadRefusal(refusal) ? refusal : null;
}

/** The nested row a load states its tool surface on: `narrows tools to read, edit, bash`. */
export function skillSurfaceLine(skill: SkillLoadFacts): string | null {
	if (skill.allowListAdvisory && skill.allowedTools.length > 0)
		return `recommends ${skill.allowedTools.join(", ")}${skill.disallowedTools.length > 0 ? `; blocks ${skill.disallowedTools.join(", ")}` : ""}`;
	if (skill.allowedTools.length > 0) return `narrows tools to ${skill.allowedTools.join(", ")}`;
	if (skill.disallowedTools.length > 0) return `narrows tools to all but ${skill.disallowedTools.join(", ")}`;
	return null;
}

/** Who a skill load answered: the operator's request, a bound recipe, or the model's own choice. */
const SKILL_ACTIVATION_WORDS: Readonly<Record<string, string>> = {
	operator: "by operator",
	recipe: "by recipe",
	model: "by model",
};

export function boardCountFact(details: Record<string, unknown> | null): string | null {
	const counts = isRecord(details?.counts) ? details.counts : null;
	const completed = numberField(counts, "completed");
	const total = numberField(counts, "total");
	if (completed === null || total === null) return null;
	const blocked = numberField(counts, "blocked") ?? 0;
	return `${completed}/${total} done${blocked > 0 ? `${SEP}${blocked} blocked` : ""}`;
}

function classFacts(finished: ToolExecutionFinished, row: ResolvedToolRow, provenance = true): string[] {
	const skill = skillLoadFacts(finished);
	if (skill !== null) {
		return [
			...(skill.activation !== null && SKILL_ACTIVATION_WORDS[skill.activation] !== undefined
				? [SKILL_ACTIVATION_WORDS[skill.activation] as string]
				: []),
		];
	}
	const details = detailsOf(finished.result);
	const observation = observationOf(finished);
	const parts: string[] = [];
	switch (row.spec.class) {
		case "observe":
		case "search":
		case "knowledge": {
			const range = observation === null ? null : lineRange(finished, observation);
			const count = observation === null ? null : countSummary(observation);
			if (range !== null) parts.push(range);
			else if (count !== null) parts.push(count);
			if (row.spec.class === "observe" && row.spec.statesSize !== false) parts.push(...sizeFacts(finished));
			break;
		}
		case "mutate": {
			const file = details?.file;
			if (isRecord(file) && "before" in file && file.before === null) parts.push("new file");
			break;
		}
		case "execute": {
			const state = factStateOf(finished);
			// Only a structured exit status is stated: a tool with no exit code
			// (panes, an unknown tool classified by admission) never shows one.
			const exitCode = structuredExitCode(finished);
			if (exitCode !== null) parts.push(`exit ${exitCode}`);
			const lines =
				state === "ran" || state === "still_running" || (state === "stopped" && finished.fact?.of !== undefined)
					? resultLineCount(finished.result, finished.fact, finished.toolName)
					: 0;
			if (lines > 1) parts.push(`${lines} lines`);
			else if (printedNothing(finished)) parts.push("no output");
			else parts.push(...sizeFacts(finished));
			break;
		}
		case "network": {
			const status = numberField(details, "status");
			if (status !== null) parts.push(String(status));
			const format = stringField(details, "format");
			if (format !== null) parts.push(format);
			const bytesRead = numberField(details, "bytesRead");
			if (bytesRead !== null) parts.push(formatSize(bytesRead));
			else parts.push(...sizeFacts(finished));
			if (details?.truncated === true) parts.push("truncated");
			break;
		}
		case "delegate": {
			const refused = refusedTasksOf(finished.result).length;
			if (refused > 0) parts.push(`${refused} refused`);
			// A detached batch runs on after the call returns, until its cards settle; its id is provenance, which detailed
			// states.
			if (row.toolName === ToolNames.Dispatch && details?.mode === "detached") {
				if (finished.cardsSettled === undefined) parts.push("running in the background");
				const batch = stringField(details, "batchId");
				if (batch !== null && provenance) parts.push(`batch ${batch}`);
				break;
			}
			const runCount = numberField(details, "runCount");
			if (runCount !== null) {
				// A card under the call is the run's row: a single dispatch states no
				// tally, a fan-out counts its runs by state. A dispatch with no card
				// carries the counts too. A recovery after a failed attempt is always
				// stated, since the card shows only the last.
				const recovered = numberField(details, "recoveredCount") ?? 0;
				if (finished.cardAttached === true && runCount <= 1 && recovered === 0) break;
				const pending = details?.complete === false ? (numberField(details, "pendingCount") ?? 0) : 0;
				if (pending > 0) parts.push(`${pending} of ${runCount} still running`);
				else parts.push(...runCountFacts(details, runCount));
				if (recovered > 0) parts.push(`${recovered} recovered after a failed attempt`);
				break;
			}
			const board = boardCountFact(details);
			if (board !== null) parts.push(board);
			break;
		}
		case "interaction":
			if (details?.cancelled === true) parts.push("canceled");
			// The operator's own choice closed with nobody answering; the call ran, nothing was chosen.
			else if (details?.operatorChoiceUnanswered === true) parts.push("unanswered, nothing chosen");
			break;
		case "external": {
			const count = numberField(details, "count");
			const total = numberField(details, "total");
			if (count !== null) parts.push(total !== null && total !== count ? `${count} of ${total} found` : `${count} found`);
			else parts.push(...sizeFacts(finished));
			break;
		}
	}
	return parts;
}

/** The run-row count buckets in the order every count row states them, worst first. */
const RUN_BUCKET_ORDER: ReadonlyArray<keyof RunCountBuckets> = [
	"failed",
	"waiting",
	"partial",
	"unverified",
	"running",
	"queued",
	"cancelled",
	"ok",
];

const RUN_SUCCESS_STATES: ReadonlySet<string> = new Set(["succeeded", "completed", "done"]);

const RUN_VALIDATION: Readonly<Record<string, NonNullable<RunFacts["validation"]>>> = {
	validated: "passed",
	failed: "failed",
	ungrounded: "self-reported",
	absent: "none",
	not_applicable: "none",
};

/**
 * A run entry of a dispatch or collect result as run-row facts: its outcome from the exit and the stated outcome, its
 * validation and record integrity from the trust axes, so a successful exit with an adverse verdict counts adverse.
 */
function runFactsOf(run: unknown): RunFacts {
	const entry = isRecord(run) ? run : {};
	const said = stringField(entry, "outcome") ?? stringField(entry, "state");
	const exitCode = entry.exitCode;
	const outcome: RunOutcome =
		said === "cancelled" || said === "canceled"
			? "cancelled"
			: said === "blocked" || said === "guarded" || said === "running" || said === "queued"
				? said
				: said === "partial" || isPartialWorkOutcomeCode(stringField(entry, "outcomeCode") ?? undefined)
					? "partial"
					: (said !== null && !RUN_SUCCESS_STATES.has(said)) || (typeof exitCode === "number" && exitCode !== 0)
						? "failed"
						: "succeeded";
	const axes = isRecord(entry.trust) && isRecord(entry.trust.axes) ? entry.trust.axes : null;
	const status = isRecord(entry.trustStatus) ? entry.trustStatus : null;
	const axis = (name: string): string | null => {
		const nested = status?.[name];
		return stringField(axes, name) ?? (isRecord(nested) ? stringField(nested, "state") : null);
	};
	const seal = axis("artifactIntegrity");
	const grounding = axis("validationGrounding") ?? "";
	return {
		agent: stringField(entry, "agentId") ?? "run",
		origin: "model",
		outcome,
		integrity: seal === "verified" ? "verified" : seal === "failed" ? "compromised" : "unverified",
		// A succeeded checker's failing check is a finding/caveat, not a failed validation of the checker run.
		validation: isCheckerValidationExempt(entry, grounding) ? "none" : (RUN_VALIDATION[grounding] ?? "unknown"),
	};
}

/**
 * A dispatch's runs counted by state, worst first (`1 failed · 1 unverified · 1 ok`). A result that lists no runs
 * counts its exits alone.
 */
function runCountFacts(details: Record<string, unknown> | null, runCount: number): string[] {
	const runs = Array.isArray(details?.runs) ? details.runs.slice(0, runCount) : [];
	if (runs.length === 0) {
		const failed = numberField(details, "failedCount") ?? 0;
		const partial = numberField(details, "partialCount") ?? 0;
		const ok = Math.max(0, runCount - failed - partial);
		return [
			...(failed > 0 ? [`${failed} failed`] : []),
			...(partial > 0 ? [`${partial} ${PARTIAL_WORK_SHORT_LABEL}`] : []),
			...(ok > 0 ? [`${ok} ok`] : []),
		];
	}
	const buckets = runCountBuckets(runs.map(runFactsOf));
	return RUN_BUCKET_ORDER.filter((key) => buckets[key] > 0).map(
		(key) => `${buckets[key]} ${key === "partial" ? PARTIAL_WORK_SHORT_LABEL : key}`,
	);
}

/** A read states the range it returned, which is truer than the window it asked for. */
export function lineRange(finished: ToolExecutionFinished, observation: Record<string, unknown>): string | null {
	if (stringField(observation, "unit") !== "lines") return null;
	const shown = numberField(observation, "shownCount");
	const total = numberField(observation, "totalCount");
	if (shown === null || total === null) return null;
	const offsetRaw = isRecord(finished.args) ? finished.args.offset : undefined;
	const start = typeof offsetRaw === "number" && offsetRaw > 0 ? Math.floor(offsetRaw) : 1;
	return shown > 0 ? `lines ${start}-${start + shown - 1} of ${total}` : `0 of ${total} lines`;
}

/** `1.4KB`, or `1.4KB of 4.3KB` when the result kept only part of what it read. */
/**
 * How a command the run ended under stopped, in the operator's words. The tool's own line is written for the model
 * (`aborted after 8s of its 5m time limit. The host ended the run: Cancelled at your request.`); the row already shows
 * the stop mark and the time, so it says who stopped it, and that it had to be killed when it ignored the stop.
 */
function abortedFact(cause: string | null, details: Record<string, unknown> | null): string {
	const killed = details?.signal === "SIGKILL";
	const byOperator = cause !== null && /^cancel+ed at your request\.?$/iu.test(cause.trim());
	if (byOperator) return killed ? "killed, it ignored your stop" : "stopped by you";
	const why = cause === null ? null : cause.trim().replace(/\.$/u, "");
	const reason = why === null || why.length === 0 ? "stopped when the run ended" : `stopped: ${why}`;
	return killed ? `${reason}, killed after it ignored the stop` : reason;
}

/** A command that succeeded and printed nothing: the row says so, and the model's `(no output)` body is not shown. */
export function printedNothing(finished: ToolExecutionFinished): boolean {
	return factStateOf(finished) === "ran" && detailsOf(finished.result)?.outputBytes === 0;
}

function sizeFacts(finished: ToolExecutionFinished): string[] {
	// An aborted or silent command's result text is the status the model reads; its size is the command's own output.
	const details = detailsOf(finished.result);
	if ((factStateOf(finished) === "stopped" || details?.outputBytes === 0) && typeof details?.outputBytes === "number") {
		return details.outputBytes > 0 ? [formatSize(details.outputBytes)] : [];
	}
	const bytes = shownBytesOf(finished);
	if (bytes === null || bytes <= 0) return [];
	const total = totalBytesOf(finished);
	return [total !== null && total > bytes ? `${formatSize(bytes)} of ${formatSize(total)}` : formatSize(bytes)];
}

export function offloadPathOf(finished: ToolExecutionFinished): string | null {
	const observation = observationOf(finished);
	const fromObservation = stringField(observation, "offloadPath");
	if (fromObservation !== null) return fromObservation;
	const summary = finished.resultSummary ?? null;
	const fromSummary = stringField(summary, "offloadPath");
	if (fromSummary !== null) return fromSummary;
	const resultSize = detailsOf(finished.result)?.resultSize;
	return isRecord(resultSize) ? stringField(resultSize, "offloadPath") : null;
}

function offloadFileMissing(finished: ToolExecutionFinished): boolean {
	return finished.resultSummary?.offloadFileMissing === true;
}

function shownBytesOf(finished: ToolExecutionFinished): number | null {
	const observation = observationOf(finished);
	const fromObservation = numberField(observation, "shownBytes");
	if (fromObservation !== null) return fromObservation;
	const resultSize = detailsOf(finished.result)?.resultSize;
	const fromResultSize = isRecord(resultSize) ? numberField(resultSize, "shownBytes") : null;
	if (fromResultSize !== null) return fromResultSize;
	return numberField(finished.resultSummary ?? null, "bytes");
}

function totalBytesOf(finished: ToolExecutionFinished): number | null {
	const observation = observationOf(finished);
	const fromObservation = numberField(observation, "totalBytes");
	if (fromObservation !== null) return fromObservation;
	const resultSize = detailsOf(finished.result)?.resultSize;
	if (isRecord(resultSize)) {
		const total = numberField(resultSize, "bytes");
		if (total !== null) return total;
	}
	return shownBytesOf(finished);
}

function resultSizeOf(finished: ToolExecutionFinished): Record<string, unknown> | null {
	const value = detailsOf(finished.result)?.resultSize;
	return isRecord(value) ? value : null;
}

export function isTruncatedResult(finished: ToolExecutionFinished): boolean {
	const observation = observationOf(finished);
	const details = detailsOf(finished.result);
	const resultSize = resultSizeOf(finished);
	const truncation = details?.truncation;
	const rawTruncated =
		observation?.truncated === true ||
		resultSize?.truncated === true ||
		(isRecord(truncation) && truncation.truncated === true) ||
		finished.resultSummary?.truncated === true;
	if (!rawTruncated) return false;

	// An explicit requested line range (offset/limit or tail) is not truncation unless the tool
	// cut the requested window short (e.g. hit a byte cap or truncated a single overlong line).
	if (isRecord(finished.args) && (finished.toolName === ToolNames.Read || observation?.unit === "lines")) {
		const readRange = isRecord(details?.readRange) ? details.readRange : null;
		if (readRange?.partialLine === true) return true;
		const limit =
			typeof finished.args.limit === "number" && finished.args.limit > 0 ? Math.floor(finished.args.limit) : null;
		const tail = typeof finished.args.tail === "number" && finished.args.tail > 0 ? Math.floor(finished.args.tail) : null;
		const offset =
			typeof finished.args.offset === "number" && finished.args.offset > 0 ? Math.floor(finished.args.offset) : null;
		const shown = numberField(observation, "shownCount");
		const total = numberField(observation, "totalCount");
		if (tail !== null) {
			if (shown === null) return false;
			const expected = total !== null ? Math.min(tail, total) : tail;
			return shown < expected;
		}
		if (limit !== null) {
			if (shown === null) return false;
			const start = offset ?? 1;
			const expected = total !== null ? Math.min(limit, Math.max(0, total - start + 1)) : limit;
			return shown < expected;
		}
		if (offset !== null && shown !== null && total !== null && offset + shown - 1 >= total) {
			return false;
		}
	}
	return true;
}

function timeoutLimitText(
	row: ResolvedToolRow,
	details: Record<string, unknown> | null,
	status: ReturnType<typeof commandStatusLine>,
): string | null {
	if (row.toolName !== "verify")
		return typeof row.args.timeout_ms === "number" ? optionalCompactMs(row.args.timeout_ms) : null;
	if (status?.timeoutSeconds != null) return status.timeoutSeconds;
	const ms = [details?.timeoutMs, details?.declaredTimeoutMs, row.args.timeout_ms].find(
		(v): v is number => typeof v === "number" && v > 0,
	);
	return ms === undefined ? null : formatVerifyTimeoutSeconds(ms);
}

export function hasStatedTimeoutDuration(finished: ToolExecutionFinished, row: ResolvedToolRow): boolean {
	if (didNotRun(finished) || factStateOf(finished) !== "timed_out") return false;
	const details = detailsOf(finished.result);
	const status = row.spec.class === "execute" ? commandStatusLine(finished.result) : null;
	return !stoppedIdle(details, status) && timeoutLimitText(row, details, status) !== null;
}

export function structuredExitCode(finished: ToolExecutionFinished): string | null {
	if (finished.fact === undefined || didNotRun(finished)) return null;
	if (finished.exitCode !== undefined && finished.exitCode !== null) return String(finished.exitCode);
	const exitCode = detailsOf(finished.result)?.exitCode;
	return typeof exitCode === "number" || typeof exitCode === "string" ? String(exitCode) : null;
}

const SIMPLE_STATE_WORD: Partial<Record<CallFactRowState, string>> = {
	still_running: "still running",
	withheld: "withheld",
};

function stateFactWords(
	state: CallFactRowState,
	finished: ToolExecutionFinished,
	details: Record<string, unknown> | null,
	row?: ResolvedToolRow,
): string[] {
	const out: string[] = [];
	const simple = SIMPLE_STATE_WORD[state];
	if (simple !== undefined) out.push(simple);
	else if (state === "timed_out") {
		const status = row?.spec.class === "execute" ? commandStatusLine(finished.result) : null;
		if (stoppedIdle(details, status)) {
			const idle =
				row && typeof details?.idleMs === "number" && details.idleMs > 0 ? optionalCompactMs(details.idleMs) : null;
			out.push(idle === null ? "stopped idle" : `stopped idle after ${idle}`);
		} else {
			const limit = row === undefined ? null : timeoutLimitText(row, details, status);
			out.push(limit === null ? "timed out" : `timed out after ${limit}`);
		}
	} else if (state === "stopped") {
		if (row === undefined || finished.fact?.of !== undefined) out.push("stopped");
		else if (row.spec.class === "execute")
			out.push(abortedFact(commandStatusLine(finished.result)?.cause ?? null, details));
	}
	if (finished.fact?.outcome === "capped") out.push("output capped");
	return out;
}

export function ledgerTail(
	finished: ToolExecutionFinished,
	row: ResolvedToolRow,
	provenance = true,
): { facts: string; offload: string } {
	const state = factStateOf(finished);
	const executed = state !== undefined && !didNotRun(finished);
	const parts = executed ? classFacts(finished, row, provenance) : [];
	if (state === "held") parts.push("held");
	if (executed) {
		if (isTruncatedResult(finished) && !parts.includes("truncated")) parts.push("truncated");
		parts.push(...stateFactWords(state, finished, detailsOf(finished.result), row));
	}
	if (finished.excludeFromContext === true) parts.push("not sent to model");
	if (finished.evictedReason !== undefined) parts.push("evicted", finished.evictedReason);
	const stat = executed && state === "ran" ? changeStat(finished.result) : null;
	// Every fact is held together, so a narrow row wraps between facts
	// (`… · exit 0 ·` then `18 lines`), never inside one.
	const statText =
		stat === null ? "" : `${toolMeta(SEP)}${green(`+${stat.added}`)}${holdFact(" ")}${red(`-${stat.removed}`)}`;
	// A skill whose content no longer matches its recorded hash is the one
	// skill fact that is a warning rather than provenance.
	const driftText = skillLoadFacts(finished)?.drifted === true ? `${toolMeta(SEP)}${yellow("drifted")}` : "";
	// A request the browser session's host grant refused is a warning the folded row states with the grant that admits it.
	const blockedDetails = executed && row.toolName === ToolNames.Browser ? (detailsOf(finished.result) ?? null) : null;
	const blockedGrant = stringField(blockedDetails, "blockedGrant");
	const blockedHosts = Array.isArray(blockedDetails?.blockedHosts) ? blockedDetails.blockedHosts.join(", ") : "";
	const blockedText =
		blockedGrant === null
			? ""
			: `${toolMeta(SEP)}${yellow(sanitizeCallTargetText(`blocked ${blockedHosts}; to admit: ${blockedGrant}`))}`;
	// An offloaded result says where the rest is, not what its path is: the
	// path is a 64-hex name that wrapped a row across three, and /views and the
	// full body's footer state it.
	// A command that printed nothing has no fuller output to point at, even when its empty result was filed.
	const offloadPath = executed && !printedNothing(finished) ? offloadPathOf(finished) : null;
	return {
		facts: `${statText}${parts.length > 0 ? toolMeta(joinFacts(["", ...parts.map((part) => sanitizeCallTargetText(part))])) : ""}${driftText}${blockedText}`,
		offload:
			offloadPath === null
				? ""
				: offloadFileMissing(finished)
					? toolMeta(`${SEP}full output gone after the 14-day retention sweep`)
					: toolMeta(`${SEP}full output${SEP}/views`),
	};
}

function toolUsageFact(result: unknown): string | null {
	if (!isRecord(result) || !isRecord(result.usage)) return null;
	const total = numberField(result.usage, "totalTokens");
	if (total === null || total <= 0) return null;
	return `${total} tool token${total === 1 ? "" : "s"}`;
}

function outputFacts(finished: ToolExecutionFinished): string[] {
	const parts: string[] = [];
	const state = factStateOf(finished);
	if (state === undefined || didNotRun(finished)) {
		if (state === "held") parts.push("held");
		if (finished.excludeFromContext === true) parts.push("not sent to model");
		return parts;
	}
	const exitCode = structuredExitCode(finished) ?? (finished.toolName === "bash" && state === "ran" ? "0" : null);
	if (exitCode !== null) parts.push(`exit ${exitCode}`);
	const observation = observationOf(finished);
	const count = observation === null ? null : countSummary(observation);
	if (count !== null) parts.push(count);
	const lines = resultLineCount(finished.result, finished.fact, finished.toolName);
	if (count === null && lines > 0) parts.push(`${lines} line${lines === 1 ? "" : "s"}`);
	const shownBytes = shownBytesOf(finished);
	const totalBytes = totalBytesOf(finished);
	if (shownBytes !== null && shownBytes > 0) {
		parts.push(
			totalBytes !== null && totalBytes > shownBytes
				? `${formatSize(shownBytes)} shown / ${formatSize(totalBytes)} total`
				: formatSize(shownBytes),
		);
	}
	if (isTruncatedResult(finished)) parts.push("truncated");
	parts.push(...stateFactWords(state, finished, detailsOf(finished.result)));
	const usage = toolUsageFact(finished.result);
	if (usage !== null) parts.push(usage);
	if (isRecord(finished.result) && Array.isArray(finished.result.addedToolNames)) {
		const added = finished.result.addedToolNames.filter((name): name is string => typeof name === "string");
		if (added.length > 0) parts.push(`added ${added.join(", ")}`);
	}
	if (isRecord(finished.result) && finished.result.terminate === true) parts.push("terminal result");
	if (finished.excludeFromContext === true) parts.push("not sent to model");
	if (finished.evictedReason !== undefined) parts.push("evicted", finished.evictedReason);
	return parts;
}

export function renderOutputMeta(
	finished: ToolExecutionFinished,
	width: number,
	isError: boolean,
	label = "output",
): string[] {
	const facts = outputFacts(finished);
	const suffix = facts.length > 0 ? toolMeta(`${SEP}${facts.join(SEP)}`) : "";
	return cardRows(`${theme.fg("toolSummary", label)}${suffix}`, width, isError);
}

export function renderOutputFooter(finished: ToolExecutionFinished, width: number, isError: boolean): string[] {
	const out: string[] = [];
	const offloadPath = didNotRun(finished) ? null : offloadPathOf(finished);
	if (offloadPath !== null) {
		const pointer = offloadFileMissing(finished) ? "gone after the 14-day retention sweep" : offloadPath;
		out.push(...cardRows(`${informational("full output")}  ${pointer}`, width, isError));
	}
	const hint =
		stringField(resultSizeOf(finished), "followUpHint") ?? stringField(finished.resultSummary ?? null, "followUpHint");
	if (hint !== null) out.push(...cardRows(`${toolMeta("next")}  ${hint}`, width, isError));
	return out;
}
