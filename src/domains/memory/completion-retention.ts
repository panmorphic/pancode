// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { StateFileLockTimeoutError, withStateFileLock } from "../../core/state-file-lock.js";
import { MEMORY_LESSON_SYSTEM_PROMPT } from "../prompts/memory-intervention.js";
import { BACKGROUND_SKIP_REASONS } from "./background-budget.js";
import { type CompletedLessonSource, claimDueTask, DUE_TASK_ATTEMPTS, settleDueTask } from "./history-review.js";
import { lessonEvidence } from "./lesson-evidence.js";
import type { MemoryObservationEvent } from "./observation-events.js";
import { observationEvent, observationTracing, traceObservation } from "./observation-events.js";
import { observationDigest } from "./observations.js";
import { provenRecipes, recipeAlreadyClaimed } from "./recipes.js";
import type { TaskMemoryBank, TaskMemoryEntry } from "./task-bank.js";
import { proposeInjectedTaskMemory } from "./task-bank-promotion.js";
import type { TaskMemoryEnvelope, TaskMemoryModelClient, TaskMemoryStepUsage } from "./task-memory-policy.js";
import { runTaskMemoryPolicy } from "./task-memory-policy.js";

export interface RetentionStatus {
	readonly phase: "idle" | "extracting" | "abstained" | "pending" | "retained" | "gated" | "skipped" | "exhausted";
	readonly reason: string | null;
	readonly extracted: number;
	readonly retained: readonly { readonly id: string; readonly text: string }[];
	readonly attempts: number;
	readonly revision: string | null;
	readonly candidateIds?: readonly string[];
}
export const EMPTY_RETENTION: RetentionStatus = {
	phase: "idle",
	reason: null,
	extracted: 0,
	retained: [],
	attempts: 0,
	revision: null,
};
/** Refusals of the routed client that came before any model call. */
const NOT_ADMITTED: ReadonlySet<string> = new Set([
	...BACKGROUND_SKIP_REASONS,
	"endpoint_preempted",
	"information_flow_blocked",
	"no_client",
]);
const ANSWERED: ReadonlySet<string> = new Set([
	"model_silent",
	"suppressed",
	"intervened",
	"duplicate_reminder",
	"invalid_reminder",
	"over_budget",
]);

interface RetentionInput {
	stateDir: string;
	dataDir: string;
	/** Checkout the task ran in. */
	cwd: string;
	sessionId: string;
	source: CompletedLessonSource;
	bank: TaskMemoryBank;
	client: TaskMemoryModelClient;
	maxTokens: number;
	timeoutMs: number;
	signal: AbortSignal;
	isCurrent(): boolean;
	onProgress?: (status: RetentionStatus) => void;
	/**
	 * Approved repository claims. The pass is shown them so it does not restate
	 * one in new words, and a host recipe never duplicates one.
	 */
	keptLessons?: () => ReadonlyArray<{ id: string; text: string; evidenceRefs?: readonly string[] }>;
	/**
	 * Kept lessons this task showed wrong. Wired only for the live session's own task: a closed session's task may
	 * predate a lesson kept since, and cannot contradict it.
	 */
	onRetired?: (memoryIds: ReadonlyArray<string>) => void;
}

/**
 * The lesson step over one due task (`lessons: side`): one pass through the routed client (which walks its own route
 * chain) and the evidence gate. Bounded by the policy's own deadline and the 100 ms store and lock waits; `signal`
 * withdraws it. The task's lock is held throughout, so a second process on this state root waits its turn and then finds
 * the task done. The task stops being due only once its lessons are in the store.
 */
export async function retainCompletedTask(input: RetentionInput): Promise<RetentionStatus> {
	const pending = { ...EMPTY_RETENTION, phase: "pending" as const, revision: input.source.revision };
	if (!existsSync(input.stateDir) || input.signal.aborted || !input.isCurrent())
		return { ...pending, reason: "scope-changed" };
	try {
		return await withStateFileLock(
			join(input.stateDir, "memory", `lesson-review-${observationDigest(input.sessionId)}`),
			() => reviewDueTask(input),
			{ timeoutMs: 100, signal: input.signal },
		);
	} catch (error) {
		if (error instanceof StateFileLockTimeoutError) return { ...pending, reason: "other-process-extracting" };
		throw error;
	}
}

async function reviewDueTask(input: RetentionInput): Promise<RetentionStatus> {
	const { source, sessionId, bank } = input;
	const isCurrent = () => !input.signal.aborted && input.isCurrent();
	const event = (name: MemoryObservationEvent, facts: Record<string, unknown>) =>
		observationEvent(name, { revision: source.revision, ...facts }, sessionId);
	const task = { sessionId, revision: source.revision };
	const base: RetentionStatus = { ...EMPTY_RETENTION, revision: source.revision };
	// A held lesson needs a successful command receipt or a read excerpt from this task, and with neither no answer could
	// be held (Astra r9-4). The task settles without inference; its calls stay unreviewed, so history review can still
	// file a provisional proposal from them off the exit path.
	if (source.succeededCommands.size === 0 && source.observedReads.size === 0) {
		const reason = "no-grounding-evidence";
		settleDueTask(input.stateDir, input.cwd, task, null);
		event("lesson-extraction-skipped", { reason });
		return { ...base, phase: "abstained", reason };
	}
	const claim = claimDueTask(input.stateDir, input.cwd, sessionId, source);
	if (claim === null) return { ...base, phase: "skipped", reason: "already-reviewed" };
	const { attempts } = claim;
	const status: RetentionStatus = { ...base, phase: "extracting", attempts };
	input.onProgress?.(status);
	event("lesson-extraction-started", { attempts, route: input.client.route ?? null, timeoutMs: input.timeoutMs });
	const started = performance.now();
	let usage: TaskMemoryStepUsage | null = null;
	let decision: TaskMemoryEnvelope["decision"] | undefined;
	// The extraction settles once, as its last record, with the outcome the task
	// was left in: the model pass's own verdict is only an input to it (M-29).
	const settle = (outcome: RetentionStatus): RetentionStatus => {
		settleDueTask(
			input.stateDir,
			input.cwd,
			task,
			outcome.phase === "pending" ? { ...task, attempts: outcome.attempts } : null,
			// Lessons the store never took leave the calls to history review.
			outcome.phase === "pending" || outcome.reason === "store-error" ? [] : source.callIds,
		);
		event("lesson-extraction-settled", {
			attempts,
			usage,
			durationMs: performance.now() - started,
			...(decision !== undefined ? { decision } : {}),
			phase: outcome.phase,
			reason: outcome.reason,
		});
		return outcome;
	};
	const retry = (outcome: RetentionStatus): RetentionStatus =>
		outcome.attempts >= DUE_TASK_ATTEMPTS ? { ...outcome, phase: "exhausted" } : { ...outcome, phase: "pending" };
	if (observationTracing())
		traceObservation("lesson-input", {
			sourceRefs: source.refs,
			trajectory: source.text,
			route: input.client.route ?? null,
		});
	const before = new Map(bank.snapshot().knowledge.map((entry) => [entry.id, entry.content]));
	const learned = () =>
		bank.snapshot().knowledge.filter((entry) => entry.durable === true && before.get(entry.id) !== entry.content);
	const evidenceOf = (entry: TaskMemoryEntry) =>
		lessonEvidence(entry, {
			succeededCommands: source.succeededCommands,
			observedReads: source.observedReads,
			workspaceRoot: input.cwd,
		});
	try {
		const kept = input.keptLessons?.() ?? [];
		const result = await runTaskMemoryPolicy(bank, input.client, {
			purpose: "memory.retain",
			task: "Retain only reusable, evidence-backed lessons from this completed repository task.",
			trajectory: [],
			deterministicTrigger: false,
			maxTokens: input.maxTokens,
			modelMaxTokens: input.maxTokens,
			timeoutMs: input.timeoutMs,
			signal: input.signal,
			isCurrent,
			suppressIntervention: true,
			workspaceRoot: input.cwd,
			pass: {
				systemPrompt: MEMORY_LESSON_SYSTEM_PROMPT,
				trajectoryText: source.text,
				trajectoryMaxChars: 4000,
				// Separate claims stay separate records, so a rewording of a kept
				// lesson would file a second one; the pass sees what is kept.
				keptLessons: kept.slice(0, 10).map(({ id, text }) => ({ id, text })),
			},
			onStepUsage: (step) => {
				usage = step;
			},
			...(observationTracing()
				? {
						onEnvelope: (envelope: TaskMemoryEnvelope) =>
							traceObservation("lesson-output", {
								decision: envelope.decision,
								reason: envelope.reason,
								response: envelope.response,
							}),
					}
				: {}),
		});
		decision = result.decision;
		// Recipes the task's own receipts prove; computed after the model pass so a
		// lesson the model wrote for the same command keeps the model's wording.
		const proven = provenRecipes(source, input.cwd);
		const answered = result.decision !== "timeout" && result.decision !== "malformed" && ANSWERED.has(result.reason);
		if (answered && isCurrent() && result.retiredLessonIds !== undefined) input.onRetired?.(result.retiredLessonIds);
		if ((!answered && proven.length === 0) || !isCurrent()) {
			// A foreground request that claimed the endpoint mid-call is occupancy, not an answer, and a job its caller
			// withdrew before any model usage arrived spent no attempt: closing a session 25 ms after its last turn must
			// not cost the task a review.
			const unspent = NOT_ADMITTED.has(result.reason) || (usage === null && !isCurrent());
			const reason = input.signal.aborted ? "cancelled" : isCurrent() ? result.reason : "scope-changed";
			event("lesson-extraction-deferred", { reason, attempts });
			return settle(retry({ ...status, attempts: unspent ? attempts - 1 : attempts, reason }));
		}
		const quoted = (command: string) =>
			bank.snapshot().knowledge.some((entry) => entry.durable === true && entry.content.includes(`\`${command}\``));
		for (const recipe of proven)
			if (!quoted(recipe.command) && !recipeAlreadyClaimed(recipe, kept))
				bank.saveKnowledge(recipe.content, { durable: true, evidenceCommand: recipe.command });
		const candidates = learned();
		const transient = candidates.filter((entry) => !reusableContent(entry.content));
		const lessons = candidates
			.filter((entry) => reusableContent(entry.content) && evidenceOf(entry) !== null)
			.slice(0, 2);
		const extracted = candidates.length;
		event("lesson-extraction-completed", {
			proven: proven.map((recipe) => recipe.rule),
			answered,
			operations: result.bankOperations,
			dropped: result.droppedOperations,
			grounded: lessons.length,
			extracted,
		});
		if (transient.length > 0) {
			for (const entry of transient) bank.saveKnowledge(entry.content, { id: entry.id, durable: false });
			event("lesson-candidates-rejected", { reason: "transient-task-content", count: transient.length });
		}
		const prepared = { ...status, extracted, candidateIds: lessons.map((entry) => entry.id) };
		input.onProgress?.(prepared);
		const proposed = await proposeInjectedTaskMemory(input.dataDir, {
			sessionId,
			cwd: input.cwd,
			entries: lessons,
			observation: "held",
			commandVerified: new Set(lessons.filter((entry) => evidenceOf(entry) === "command").map((entry) => entry.id)),
			writeOptions: { signal: input.signal, timeoutMs: 100, isCurrent },
		});
		const retained = [
			...new Map(proposed.records.filter((record) => record.approved).map((record) => [record.id, record])).values(),
		].map((record) => ({ id: record.id, text: record.lesson }));
		const verdict = { ...prepared, retained };
		// Lessons the host could bind to no receipt or source are a deterministic
		// verdict over this source: the same ledger yields the same evidence, so a
		// second extraction could only reword them. In the live session they stay
		// in its bank for scope-end filing as pending; a closed session's job runs
		// on a bank nothing files, so there they are dropped. The task itself is
		// settled (SPEC R07).
		const outcome: RetentionStatus =
			retained.length > 0
				? { ...verdict, phase: "retained" }
				: lessons.length > 0
					? {
							...verdict,
							phase: "gated",
							reason: lessons.every((entry) => proposed.forgotten.includes(entry.id))
								? "forgotten-by-operator"
								: proposed.errors.length > 0
									? "record-refused"
									: "evidence-gate-held",
						}
					: result.droppedOperations > 0
						? retry({ ...verdict, reason: "invalid-operations" })
						: { ...verdict, phase: "abstained", reason: extracted > 0 ? "missing-source-evidence" : "no-eligible-lesson" };
		event(
			outcome.phase === "retained"
				? "lessons-retained"
				: outcome.phase === "gated"
					? "lesson-judgment-gated"
					: outcome.phase === "abstained"
						? "lesson-extraction-abstained"
						: "lesson-retention-deferred",
			{
				phase: outcome.phase,
				reason: outcome.reason,
				extracted,
				retainedIds: retained.map((record) => record.id),
				attempts,
			},
		);
		return settle(outcome);
	} catch {
		// Nothing was filed. The bank gives back what this pass added, so the next pass finds the same lessons new.
		for (const entry of learned()) if (!before.has(entry.id)) bank.deleteEntry(entry.id);
		const outcome = retry({ ...status, reason: input.signal.aborted ? "cancelled" : "store-error" });
		event("lesson-retention-deferred", { phase: outcome.phase, reason: outcome.reason, attempts });
		return settle(outcome);
	}
}

function reusableContent(content: string): boolean {
	const prose = content.replace(/`[^`]*`/gu, "");
	return !/\b(?:this (?:task|session)|(?:we|I) (?:just )?(?:fixed|changed|implemented)|verification (?:passed|complete)|(?:current(?:ly)?|now) (?:config|configuration|mode|label|status|state)|(?:label|codeword|passphrase) (?:is|was)|(?:remains?|is|still) (?:pending|in progress))\b/iu.test(
		prose,
	);
}
