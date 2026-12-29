// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * One host-authored observation of a settled tool call.
 *
 * Pure leaf module: no I/O, no JSON serialization, no imports above core, so the telemetry producer closure and every
 * tool/engine/session layer can share it. A Fact is an observation, never a verdict; readers decide whether it counts
 * for a task, a turn, or a run.
 */
import { relative } from "node:path";
import { isRecord } from "./type-guards.js";

export interface ToolCallFacts {
	target: string;
	targetTruncated?: true;
	offset?: number;
	limit?: number;
	tail?: number;
	startLine?: number | null;
	endLine?: number | null;
	rangeUnit?: "physical-lines" | "rendered-lines";
	partialLine?: boolean;
	returnedBytes?: number;
	observationBytes?: number;
	truncated?: boolean;
	poolLimitBytes?: number;
	poolUsedBeforeBytes?: number;
	poolExhausted?: boolean;
}

export const CALL_FACT_VERSION = 1 as const;

export const CALL_FACT_DELIVERIES = ["ran", "running", "refused", "held", "withheld", "not_started"] as const;
type CallFactDelivery = (typeof CALL_FACT_DELIVERIES)[number];

export const CALL_FACT_OUTCOMES = ["passed", "failed", "timed_out", "stopped", "capped", "none"] as const;
export type CallFactOutcome = (typeof CALL_FACT_OUTCOMES)[number];

/** A missing host observation is not a successful call. */
export function callFactRowState(fact: CallFact | undefined) {
	if (!fact) return undefined;
	if (fact.delivery === "running") return "still_running";
	if (fact.delivery === "not_started") return "stopped";
	if (fact.delivery !== "ran") return fact.delivery;
	if (fact.outcome === "passed" || fact.outcome === "none") return "ran";
	return fact.outcome === "capped" ? "failed" : fact.outcome;
}

export type CallFactRowState = NonNullable<ReturnType<typeof callFactRowState>>;

/** A call that ran, passed, and (if a classifier check) settled or was observed-only. */
export function callFactPassed(fact: CallFact | undefined): boolean {
	return (
		fact?.delivery === "ran" &&
		fact.outcome === "passed" &&
		(!fact.check || fact.check.settled || fact.check.observedOnly === true)
	);
}

export function callFactFailed(fact: CallFact | undefined): boolean {
	return (
		fact?.delivery === "ran" && (fact.outcome === "failed" || fact.outcome === "timed_out" || fact.outcome === "capped")
	);
}

export const CALL_FACT_CHANGE_KINDS = ["none", "paths", "unknown"] as const;

export type CallFactChanges =
	| { readonly kind: "none" }
	| { readonly kind: "paths"; readonly paths: readonly string[] }
	| { readonly kind: "unknown"; readonly paths?: readonly string[] };

export interface CallFactCheck {
	readonly identity: string;
	readonly name: string;
	/** The host proved these individual checks passed in one && list. The call still has one revision and author. */
	readonly members?: readonly { readonly name: string; readonly identity: string }[];
	readonly settled: boolean;
	readonly declared: readonly string[];
	readonly authored: readonly string[];
	/** The observation named a script file, even if its author is unknown. */
	readonly observedFiles?: true;
	readonly workers?: Readonly<Record<string, string>>;
	readonly independent?: true;
	/** A script observation, not a classifier verdict. Never settles a completion obligation. */
	readonly observedOnly?: true;
}

/** Duplicate collection and an unconfirmed worker result cannot carry a member pass. */
export function unsettledCheck({ members: _members, ...check }: CallFactCheck): CallFactCheck {
	return { ...check, settled: false };
}

export interface CallFact {
	readonly v: typeof CALL_FACT_VERSION;
	/** Did the call do what was asked of it as a call. */
	readonly delivery: CallFactDelivery;
	/** What the command itself did, also when another call collected or stopped it. */
	readonly outcome: CallFactOutcome;
	/** The call that launched the command when this call only polled, collected, or stopped it. */
	readonly of?: string;
	/** Count of workspace tree changes settled when this call started; a pass on an older revision is stale. */
	readonly revision: number;
	/** A delayed command can change the tree more than one revision after launch. */
	readonly revisionAfter?: number;
	readonly changes: CallFactChanges;
	readonly created?: readonly string[];
	readonly workerWrites?: Readonly<Record<string, string>>;
	readonly changedScripts?: readonly string[];
	readonly check?: CallFactCheck;
	/** Plan order identifies each step without copying the model's labels. */
	readonly steps?: readonly CallFact[];
}

/** Content-free citation carried by `tool.settled`: paths and command strings never enter the journal. */
interface CallFactCitation extends Pick<CallFact, "v" | "delivery" | "outcome" | "of" | "revision"> {
	readonly changes: CallFactChanges["kind"];
	readonly changedCount?: number;
	readonly checkSettled?: boolean;
}

/** Project a CallFact to its content-free `tool.settled` citation. */
export function citeCallFact(fact: CallFact): CallFactCitation {
	const paths = fact.changes.kind === "none" ? undefined : fact.changes.paths;
	const changedCount =
		paths !== undefined && (fact.changes.kind === "paths" || paths.length > 0) ? paths.length : undefined;
	return {
		v: fact.v,
		delivery: fact.delivery,
		outcome: fact.outcome,
		...(fact.of !== undefined ? { of: fact.of } : {}),
		revision: fact.revision,
		changes: fact.changes.kind,
		...(changedCount !== undefined ? { changedCount } : {}),
		...(fact.check !== undefined ? { checkSettled: fact.check.settled } : {}),
	};
}

function isStringArray(value: unknown): value is readonly string[] {
	return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isWorkerMap(value: unknown): boolean {
	return isRecord(value) && Object.values(value).every((id) => typeof id === "string" && id.length > 0);
}

function isOneOf<T extends string>(value: unknown, values: readonly T[]): value is T {
	return typeof value === "string" && (values as readonly string[]).includes(value);
}

export function isCallFact(value: unknown): value is CallFact {
	if (!isRecord(value)) return false;
	if (value.v !== CALL_FACT_VERSION) return false;
	if (!isOneOf(value.delivery, CALL_FACT_DELIVERIES)) return false;
	if (!isOneOf(value.outcome, CALL_FACT_OUTCOMES)) return false;
	if (value.of !== undefined && (typeof value.of !== "string" || value.of.length === 0)) return false;
	if (typeof value.revision !== "number" || !Number.isInteger(value.revision) || value.revision < 0) return false;
	if (
		value.revisionAfter !== undefined &&
		(typeof value.revisionAfter !== "number" ||
			!Number.isSafeInteger(value.revisionAfter) ||
			value.revisionAfter < value.revision)
	)
		return false;
	if (!isRecord(value.changes)) return false;
	const { changes } = value;
	if (!isOneOf(changes.kind, CALL_FACT_CHANGE_KINDS)) return false;
	if (changes.kind === "none" && changes.paths !== undefined) return false;
	if (changes.kind === "paths" && !isStringArray(changes.paths)) return false;
	if (changes.kind === "unknown" && changes.paths !== undefined && !isStringArray(changes.paths)) return false;
	if (value.created !== undefined && !isStringArray(value.created)) return false;
	if (value.workerWrites !== undefined && !isWorkerMap(value.workerWrites)) return false;
	if (value.changedScripts !== undefined && !isStringArray(value.changedScripts)) return false;
	if (value.check !== undefined) {
		if (!isRecord(value.check)) return false;
		const { check } = value;
		if (
			typeof check.identity !== "string" ||
			typeof check.name !== "string" ||
			typeof check.settled !== "boolean" ||
			(check.members !== undefined &&
				(value.delivery !== "ran" ||
					value.outcome !== "passed" ||
					!check.settled ||
					check.observedOnly ||
					!Array.isArray(check.members) ||
					!check.members.length ||
					!check.members.every(
						(item) => isRecord(item) && typeof item.name === "string" && typeof item.identity === "string",
					))) ||
			!isStringArray(check.declared) ||
			!isStringArray(check.authored) ||
			(check.observedFiles !== undefined && check.observedFiles !== true) ||
			(check.workers !== undefined && !isWorkerMap(check.workers)) ||
			(check.independent !== undefined && check.independent !== true) ||
			(check.observedOnly !== undefined && check.observedOnly !== true)
		)
			return false;
	}
	if (value.steps !== undefined && (!Array.isArray(value.steps) || !value.steps.every(isCallFact))) return false;
	return true;
}

/** Steps are already validated by isCallFact on the enclosing chain. */
function* chainFacts(steps: readonly CallFact[]): Generator<CallFact> {
	for (const step of steps) {
		if (step.steps?.length) yield* chainFacts(step.steps);
		yield step;
	}
}

export function* callFactsIn(entries: readonly unknown[]): Generator<CallFact> {
	for (const entry of entries) {
		const fact =
			isRecord(entry) && entry.kind === "message" && entry.role === "tool_result" && isRecord(entry.payload)
				? entry.payload.fact
				: entry;
		if (!isCallFact(fact)) continue;
		if (fact.steps?.length) yield* chainFacts(fact.steps);
		yield fact;
	}
}

/** A delayed shell still speaks for the tree it started on, unless the check made a change itself. */
export function checkRevision(fact: CallFact): number {
	return fact.changes.kind === "none" ? fact.revision : (fact.revisionAfter ?? fact.revision);
}

/** The identity of a command that cannot be reduced to one literal argv, including a failed && list. */
export function textCheckIdentity(name: string): string {
	return `text:${name}`;
}

/** A successful list answers the identical list's earlier failure as well as its individual checks. */
export function recordSettledCheck(
	checks: Map<string, { name: string; passed: boolean }>,
	check: CallFactCheck,
	passed: boolean,
	onSettled?: (check: CallFactCheck, passed: boolean) => void,
): void {
	if (passed && check.members) {
		const identity = textCheckIdentity(check.name);
		checks.delete(identity);
		onSettled?.({ ...check, identity }, true);
		for (const member of check.members) {
			checks.set(member.identity, { name: member.name, passed });
			onSettled?.({ ...check, name: member.name, identity: member.identity }, true);
		}
		return;
	}
	checks.set(check.identity, { name: check.name, passed });
	onSettled?.(check, passed);
}

/** The last settled verdict per identity on the current tree. A write retires earlier verdicts, not named obligations. */
export function standingCallChecks(
	entries: readonly unknown[],
	onSettled?: (check: CallFactCheck, passed: boolean) => void,
) {
	const checks = new Map<string, { name: string; passed: boolean }>();
	let revision = 0;
	let stale = false;
	for (const fact of callFactsIn(entries)) {
		const after = fact.revisionAfter ?? fact.revision;
		if (after > revision) {
			stale ||= checks.size > 0;
			checks.clear();
			revision = after;
		}
		const check = fact.check;
		if (!check || check.observedOnly || fact.delivery !== "ran") continue;
		if (checkRevision(fact) < revision || (fact.revision < revision && !check.settled)) {
			stale ||= fact.outcome === "passed" || fact.outcome === "failed";
			continue;
		}
		if (!check.settled) continue;
		const passed = fact.outcome === "passed";
		recordSettledCheck(checks, check, passed, passed || fact.outcome === "failed" ? onSettled : undefined);
	}
	return { checks, stale };
}

export function nextRevisionFromCallFacts(entries: ReadonlyArray<unknown>): number {
	let next = 0;
	for (const fact of callFactsIn(entries)) next = Math.max(next, fact.revisionAfter ?? fact.revision);
	return next;
}

/** Who checked the final revision of this turn? Missing provenance never establishes independence. */
export function turnAuthoredChecks(entries: readonly unknown[], cwd: string, turnId?: string) {
	let start = entries.length;
	while (start > 0) {
		const row = entries[--start];
		if (!isRecord(row) || row.kind !== "message" || row.role !== "user") continue;
		if (turnId ? row.turnId === turnId : !isRecord(row.payload) || (!row.payload.synthetic && !row.payload.queued)) break;
	}
	const standing = new Map<string, CallFactCheck>();
	let revision = 0;
	for (const fact of callFactsIn(entries.slice(start))) {
		const after = fact.revisionAfter ?? fact.revision;
		if (after > revision) standing.clear();
		revision = Math.max(revision, after);
		const check = fact.check;
		if (after < revision || fact.delivery !== "ran" || !(check?.settled || check?.observedOnly)) continue;
		for (const member of check.members ?? [check]) {
			if (fact.outcome === "passed") standing.set(member.identity, check);
			else if (fact.outcome === "failed") standing.delete(member.identity);
		}
	}
	const passing = [...standing.values()];
	const files = [...new Set(passing.flatMap((check) => check.authored))].map((file) => relative(cwd, file));
	const parts = files.length ? [`its own script ${files.join(", ")}`] : [];
	for (const check of passing) {
		for (const [file, worker] of Object.entries(check.workers ?? {}))
			parts.push(`worker ${worker} script ${relative(cwd, file)}`);
	}
	const line = `checked by ${[...new Set(parts)].join("; ")}`.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
	return {
		// A fileless observation neither establishes authorship nor counters a standing self-written pass.
		allPassingSelfWritten:
			files.length > 0 &&
			passing.every(
				(check) => !check.workers && (check.authored.length > 0 || (check.observedOnly && !check.observedFiles)),
			),
		files,
		doubt: parts.length ? line.slice(0, 480) : null,
		independent: passing.some((check) => check.independent === true),
		passingChecks: passing.length,
	};
}

export type TurnAuthoredCheckSummary = ReturnType<typeof turnAuthoredChecks>;

/**
 * Trusted in-process settlement signals bound to host result objects by WeakMap so neither tool arguments,
 * model output, nor extension/MCP details can forge or alter a CallFact.
 */
export type PreExecutionSettlement = "held" | "refused" | "not_started";

const preExecutionSettlements = new WeakMap<object, PreExecutionSettlement>();
const delegatedCallFacts = new WeakMap<object, CallFact>();
const omittedImageRecords = new WeakMap<object, { readonly omitted: number; readonly total: number }>();
const mixedMediaWithheldResults = new WeakSet<object>();

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;

export function markPreExecutionSettlement<T extends object>(target: T, delivery: PreExecutionSettlement): T {
	preExecutionSettlements.set(target, delivery);
	return target;
}

export function preExecutionSettlementOf(target: unknown): PreExecutionSettlement | undefined {
	return isObject(target) ? preExecutionSettlements.get(target) : undefined;
}

export function recordDelegatedCallFact<T extends object>(target: T, fact: CallFact | undefined): T {
	if (fact !== undefined) delegatedCallFacts.set(target, fact);
	return target;
}

export function delegatedCallFactOf(target: unknown): CallFact | undefined {
	return isObject(target) ? delegatedCallFacts.get(target) : undefined;
}

export function recordOmittedImages<T extends object>(
	target: T,
	info: { readonly omitted: number; readonly total: number },
): T {
	if (info.omitted > 0) omittedImageRecords.set(target, info);
	return target;
}

export function omittedImagesOf(target: unknown): { readonly omitted: number; readonly total: number } | undefined {
	return isObject(target) ? omittedImageRecords.get(target) : undefined;
}

export function recordMixedMediaWithheld<T extends object>(target: T): T {
	mixedMediaWithheldResults.add(target);
	return target;
}

export function isMixedMediaWithheld(target: unknown): boolean {
	return isObject(target) && mixedMediaWithheldResults.has(target);
}

/** Erased shape of a settled host ToolResult read by the CallFact producer. */
export interface CallFactToolResultView {
	readonly kind: "ok" | "error";
	readonly details?: Readonly<Record<string, unknown>>;
	readonly images?: ReadonlyArray<unknown>;
}

/** Trusted running-shell handoff or poll record. */
interface RunningShellFactInput {
	readonly id: string;
	readonly command: string;
	readonly cwd?: string;
}

/** Trusted completed-shell collection record. */
interface CollectedShellFactInput extends RunningShellFactInput {
	readonly storedResult: CallFactToolResultView;
}

/** Trusted shell kill record (one per shell id passed to `kill`). */
export interface KilledShellFactInput {
	readonly id: string;
	readonly command?: string;
	readonly cwd?: string;
	readonly storedResult: CallFactToolResultView | null;
}

export interface CallFactStartToken {
	readonly args: Record<string, unknown>;
	readonly startRevision: number;
	readonly beforeStats?: ReadonlyMap<string, string | null>;
}

export interface CallFactSettlementInput {
	readonly toolCallId?: string;
	readonly tool: string;
	readonly args: Record<string, unknown> | undefined;
	readonly verdictOutcome: "ok" | "error" | "blocked";
	readonly result?: CallFactToolResultView;
	readonly blocked?: "refused" | "denied-park" | "redundant-repeat";
	readonly notExecuted?: "observation_budget";
	readonly supportsImages?: boolean;
	readonly runningShell?: RunningShellFactInput;
	readonly collectedShell?: CollectedShellFactInput;
	readonly killedShells?: ReadonlyArray<KilledShellFactInput>;
	readonly omittedImages?: { readonly omitted: number; readonly total: number };
	readonly mixedMediaWithheld?: boolean;
	readonly preExecution?: PreExecutionSettlement;
}

export interface CallFactProducer {
	/** Current count of settled workspace tree changes. */
	revision(): number;
	/** Capture start revision (and pre-call stats for non-opaque writers) before executing a tool. */
	start(tool: string, args: Record<string, unknown>): CallFactStartToken;
	/** Settle one call that reached admission or execution, calling classifyCall and settleCheckCall once. */
	settle(token: CallFactStartToken | undefined, input: CallFactSettlementInput): CallFact;
	/** Settle one call finalized by the engine before execution (held sibling, refused, or not_started). */
	settlePreExecution(
		toolCallId: string | undefined,
		tool: string,
		args: Record<string, unknown> | undefined,
		delivery: PreExecutionSettlement,
	): CallFact;
	/** Combine step facts of a gateway chain into the outer chain CallFact without re-classifying. */
	settleChain(startRevision: number, steps: ReadonlyArray<CallFact>, failed: boolean): CallFact;
	/** Reset tracked state for a new or resumed session. */
	reset(initialRevision?: number, entries?: readonly unknown[]): void;
}
