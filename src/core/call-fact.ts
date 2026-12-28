// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * One host-authored observation of a settled tool call.
 *
 * Pure leaf module: no I/O, no JSON serialization, no imports above core, so the telemetry producer closure and every
 * tool/engine/session layer can share it. A Fact is an observation, never a verdict; readers decide whether it counts
 * for a task, a turn, or a run.
 */

export const CALL_FACT_VERSION = 1 as const;

export const CALL_FACT_DELIVERIES = ["ran", "running", "refused", "held", "withheld", "not_started"] as const;
export type CallFactDelivery = (typeof CALL_FACT_DELIVERIES)[number];

export const CALL_FACT_OUTCOMES = ["passed", "failed", "timed_out", "stopped", "capped", "none"] as const;
export type CallFactOutcome = (typeof CALL_FACT_OUTCOMES)[number];

export type CallFactRowState =
	| "ran"
	| "failed"
	| "timed_out"
	| "stopped"
	| "refused"
	| "withheld"
	| "held"
	| "still_running";

const OUTCOME_ROW_STATE: Readonly<Record<CallFactOutcome, CallFactRowState>> = {
	passed: "ran",
	none: "ran",
	failed: "failed",
	capped: "failed",
	timed_out: "timed_out",
	stopped: "stopped",
};

/** Project a host CallFact to the settled row state shared by terminal, headless and ACP. */
export function callFactRowState(fact: CallFact): CallFactRowState {
	if (fact.delivery === "ran") return OUTCOME_ROW_STATE[fact.outcome];
	if (fact.delivery === "running") return "still_running";
	return fact.delivery === "not_started" ? "stopped" : fact.delivery;
}

export const CALL_FACT_CHANGE_KINDS = ["none", "paths", "unknown"] as const;
export type CallFactChangeKind = (typeof CALL_FACT_CHANGE_KINDS)[number];

export type CallFactChanges =
	| { readonly kind: "none" }
	| { readonly kind: "paths"; readonly paths: readonly string[] }
	| { readonly kind: "unknown"; readonly paths?: readonly string[] };

export interface CallFactCheck {
	readonly identity: string;
	readonly name: string;
	readonly settled: boolean;
	readonly declared: readonly string[];
	readonly authored: readonly string[];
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
	readonly check?: CallFactCheck;
	/** Plan order identifies each step without copying the model's labels. */
	readonly steps?: readonly CallFact[];
}

/** Content-free citation carried by `tool.settled`: paths and command strings never enter the journal. */
export interface CallFactCitation {
	readonly v: typeof CALL_FACT_VERSION;
	readonly delivery: CallFactDelivery;
	readonly outcome: CallFactOutcome;
	readonly of?: string;
	readonly revision: number;
	readonly changes: CallFactChangeKind;
	readonly changedCount?: number;
	readonly checkSettled?: boolean;
}

/** Project a CallFact to its content-free `tool.settled` citation. */
export function citeCallFact(fact: CallFact): CallFactCitation {
	const changedCount =
		fact.changes.kind === "paths"
			? fact.changes.paths.length
			: fact.changes.kind === "unknown" && fact.changes.paths !== undefined && fact.changes.paths.length > 0
				? fact.changes.paths.length
				: undefined;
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

function isOneOf<T extends string>(value: unknown, values: readonly T[]): value is T {
	return typeof value === "string" && (values as readonly string[]).includes(value);
}

export function isCallFact(value: unknown): value is CallFact {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const rec = value as Record<string, unknown>;
	if (rec.v !== CALL_FACT_VERSION) return false;
	if (!isOneOf(rec.delivery, CALL_FACT_DELIVERIES)) return false;
	if (!isOneOf(rec.outcome, CALL_FACT_OUTCOMES)) return false;
	if (rec.of !== undefined && (typeof rec.of !== "string" || rec.of.length === 0)) return false;
	if (typeof rec.revision !== "number" || !Number.isInteger(rec.revision) || rec.revision < 0) return false;
	if (
		rec.revisionAfter !== undefined &&
		(typeof rec.revisionAfter !== "number" ||
			!Number.isSafeInteger(rec.revisionAfter) ||
			rec.revisionAfter < rec.revision)
	)
		return false;
	if (typeof rec.changes !== "object" || rec.changes === null || Array.isArray(rec.changes)) return false;
	const changes = rec.changes as Record<string, unknown>;
	if (!isOneOf(changes.kind, CALL_FACT_CHANGE_KINDS)) return false;
	if (changes.kind === "none" && changes.paths !== undefined) return false;
	if (changes.kind === "paths" && !isStringArray(changes.paths)) return false;
	if (changes.kind === "unknown" && changes.paths !== undefined && !isStringArray(changes.paths)) return false;
	if (rec.check !== undefined) {
		if (typeof rec.check !== "object" || rec.check === null || Array.isArray(rec.check)) return false;
		const check = rec.check as Record<string, unknown>;
		if (
			typeof check.identity !== "string" ||
			typeof check.name !== "string" ||
			typeof check.settled !== "boolean" ||
			!isStringArray(check.declared) ||
			!isStringArray(check.authored)
		)
			return false;
	}
	if (rec.steps !== undefined && (!Array.isArray(rec.steps) || !rec.steps.every(isCallFact))) return false;
	return true;
}

/**
 * Next tree revision after existing session rows that already carry a host `fact`.
 * Rows from before have no `fact` and are ignored as unknown.
 */
export function nextRevisionFromCallFacts(entries: ReadonlyArray<unknown>): number {
	let next = 0;
	for (const entry of entries) {
		if (typeof entry !== "object" || entry === null) continue;
		const row = entry as { kind?: unknown; role?: unknown; payload?: unknown };
		if (row.kind !== "message" || row.role !== "tool_result") continue;
		if (typeof row.payload !== "object" || row.payload === null) continue;
		const fact = (row.payload as { fact?: unknown }).fact;
		if (!isCallFact(fact)) continue;
		next = Math.max(next, fact.revisionAfter ?? fact.revision);
	}
	return next;
}

/**
 * Trusted in-process settlement signals bound to host result objects by WeakMap so neither tool arguments,
 * model output, nor extension/MCP details can forge or alter a CallFact.
 */
export type PreExecutionSettlement = "held" | "refused" | "not_started";

const preExecutionSettlements = new WeakMap<object, PreExecutionSettlement>();
const delegatedCallFacts = new WeakMap<object, CallFact>();
const omittedImageRecords = new WeakMap<object, { readonly omitted: number; readonly total: number }>();
const mixedMediaWithheldResults = new WeakSet<object>();

export function markPreExecutionSettlement<T extends object>(target: T, delivery: PreExecutionSettlement): T {
	preExecutionSettlements.set(target, delivery);
	return target;
}

export function preExecutionSettlementOf(target: unknown): PreExecutionSettlement | undefined {
	return typeof target === "object" && target !== null ? preExecutionSettlements.get(target) : undefined;
}

export function recordDelegatedCallFact<T extends object>(target: T, fact: CallFact): T {
	delegatedCallFacts.set(target, fact);
	return target;
}

export function delegatedCallFactOf(target: unknown): CallFact | undefined {
	return typeof target === "object" && target !== null ? delegatedCallFacts.get(target) : undefined;
}

export function recordOmittedImages<T extends object>(
	target: T,
	info: { readonly omitted: number; readonly total: number },
): T {
	if (info.omitted > 0) omittedImageRecords.set(target, info);
	return target;
}

export function omittedImagesOf(target: unknown): { readonly omitted: number; readonly total: number } | undefined {
	return typeof target === "object" && target !== null ? omittedImageRecords.get(target) : undefined;
}

export function recordMixedMediaWithheld<T extends object>(target: T): T {
	mixedMediaWithheldResults.add(target);
	return target;
}

export function isMixedMediaWithheld(target: unknown): boolean {
	return typeof target === "object" && target !== null && mixedMediaWithheldResults.has(target);
}

/** Erased shape of a settled host ToolResult read by the CallFact producer. */
export interface CallFactToolResultView {
	readonly kind: "ok" | "error";
	readonly details?: Readonly<Record<string, unknown>>;
	readonly images?: ReadonlyArray<unknown>;
}

/** Trusted running-shell handoff or poll record. */
export interface RunningShellFactInput {
	readonly id: string;
	readonly command: string;
	readonly cwd?: string;
}

/** Trusted completed-shell collection record. */
export interface CollectedShellFactInput {
	readonly id: string;
	readonly command: string;
	readonly cwd?: string;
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
	reset(initialRevision?: number): void;
}
