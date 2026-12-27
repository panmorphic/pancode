// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * What memory learns from its own deliveries, reviews and history, filed into
 * the durable lesson store.
 *
 * This used to live in the composition root, which tracked proposals, decided
 * held and contradicted transitions and filed scope-end lessons itself. Memory
 * owns those semantics; the composition root supplies the data root, the
 * current session, and where operator notices and store diagnostics go.
 *
 * A history lesson the store refused is reported as not filed, and the history
 * cursor stays where it was, so the excerpt is read again instead of lost.
 */

import { existsSync } from "node:fs";
import { errorText } from "../../core/type-guards.js";
import { commandSegment, parseSourceEvidenceRef, sourceEvidenceRef } from "./command-evidence.js";
import { forgetKey, forgetTextKey, readMemoryTombstones } from "./forget.js";
import { type MemoryGateOutcome, recordMemoryObservations } from "./guardian-gate.js";
import type { HistoryHeldObservation } from "./history-miner.js";
import type { MemoryDeliveryOutcome, MemoryInterventionDeps, MemoryKnowledgeReview } from "./intervention/types.js";
import { type LessonUseEvent, recordLessonUse } from "./lesson-use.js";
import type { MemoryObservationEvent } from "./observation-events.js";
import { canonicalMemoryRepositoryIdentity, checkoutPosition } from "./operations.js";
import { claimCommand } from "./promotion.js";
import { takeMemoryStoreNotices } from "./store.js";
import type { TaskMemoryEntry } from "./task-bank.js";
import { evidenceIdentity, proposeInjectedTaskMemory } from "./task-bank-promotion.js";
import type { MemoryClaim, MemoryObservationKind, MemoryRecord } from "./types.js";

interface LessonFeedbackPorts {
	dataDir(): string;
	/** The current session and its workspace; a read-only query. */
	session(): { id: string; cwd: string } | null;
	/** A session carrying an information-flow restriction files nothing: a record has no label and reaches every later route. */
	sessionFlowRestricted?(sessionId: string): boolean;
	/** A gate decision the operator should see. */
	notice(line: string): void;
	/** A store failure; never steers a session. */
	diagnostic(line: string): void;
	event?(name: MemoryObservationEvent, facts: Record<string, unknown>): void;
}

export interface HistoryLessons {
	sessionId: string;
	root: string;
	grounded: ReadonlyArray<TaskMemoryEntry>;
	/** Ids of grounded lessons whose own command the excerpt saw succeed. */
	commandVerified?: ReadonlyArray<string>;
}

interface ProposedEntry {
	content: string;
	record: Promise<{ memoryId: string; sessionId: string } | null>;
	/**
	 * Whether this session already reported the proposal held. Filing and
	 * evidence are separate: a lesson filed before its command had run is
	 * still owed its held observation when the command later succeeds.
	 */
	held: boolean;
	/** Filed when a reminder carrying it was delivered, so a later held is a prompted one. */
	delivered: boolean;
}

export class MemoryLessonFeedback {
	readonly #ports: LessonFeedbackPorts;
	/**
	 * Bank entry id to the durable proposal it became, held until delivery
	 * outcomes arrive. Entry ids restart with every bank reset, so a final
	 * outcome report clears the map.
	 */
	readonly #proposed = new Map<string, ProposedEntry>();
	/** What this process already counted, by session and record: a session shown a lesson twice was shown it once. */
	readonly #counted = new Map<string, LessonUseEvent>();
	#inFlight = new Set<Promise<unknown>>();
	constructor(ports: LessonFeedbackPorts) {
		this.#ports = ports;
	}

	/** Resolves when every store write started so far has settled. */
	async whenSettled(): Promise<void> {
		while (this.#inFlight.size > 0) await Promise.allSettled([...this.#inFlight]);
	}

	/** A submitted model-tier reminder's cited entries are proposed and counted as shown. */
	delivered(entries: ReadonlyArray<TaskMemoryEntry>): void {
		this.#propose(entries, "delivered");
	}

	/**
	 * A knowledge entry the guardian kept across a later step becomes a
	 * repository lesson; one it deleted or rewrote takes its lesson back.
	 */
	reviewKnowledge(review: MemoryKnowledgeReview): void {
		const fresh = review.kept.filter((entry) => this.#proposed.get(entry.id)?.content !== entry.content);
		// Already filed, now grounded: the observation goes to the existing
		// proposal. The gate still holds a record the operator rejected.
		const nowHeld = review.kept.flatMap((entry) => {
			const filed = this.#proposed.get(entry.id);
			if (filed === undefined || filed.content !== entry.content || filed.held) return [];
			filed.held = true;
			return [filed];
		});
		if (fresh.length > 0) this.#propose(fresh, "held", undefined, review.commandVerified);
		// A lesson the reminder carried before it held was prompted to.
		for (const prompted of [true, false]) {
			const records = nowHeld.filter((filed) => filed.delivered === prompted).map((filed) => filed.record);
			if (records.length > 0) this.#observeResolved(records, "held", "held lessons not recorded", prompted);
		}
		const unfounded = review.ungrounded.filter((entry) => this.#proposed.get(entry.id)?.content !== entry.content);
		if (unfounded.length > 0) this.#propose(unfounded, null);
		const withdrawn = review.withdrawn.flatMap((entry) => {
			const proposed = this.#proposed.get(entry.id);
			if (proposed?.content !== entry.content) return [];
			this.#proposed.delete(entry.id);
			return [proposed.record];
		});
		if (withdrawn.length > 0) this.#observeResolved(withdrawn, "contradicted", "withdrawn knowledge not recorded");
	}

	/**
	 * Feed what the session saw after a submitted delivery into the store's
	 * gate. Bound to the fact that was delivered: an entry rewritten since then
	 * holds a different proposal under the same id.
	 */
	settleDeliveries(outcomes: ReadonlyArray<MemoryDeliveryOutcome>, final: boolean): void {
		const pending = outcomes.flatMap((outcome) =>
			outcome.entries.map(async (entry) => {
				const current = this.#proposed.get(entry.id);
				if (current?.content !== entry.content) return null;
				if (outcome.kind === "held") {
					if (current.held) return null;
					current.held = true;
				}
				const proposed = await current.record;
				// A held delivery followed the reminder that carried the lesson.
				return proposed
					? { ...proposed, kind: outcome.kind, ...(outcome.kind === "held" ? { prompted: true } : {}) }
					: null;
			}),
		);
		if (final) this.#proposed.clear();
		if (pending.length === 0) return;
		this.#track(
			Promise.all(pending)
				.then((resolved) =>
					recordMemoryObservations(
						this.#ports.dataDir(),
						resolved
							.filter((item) => item !== null)
							.map((item) => {
								if (item.kind === "held") this.#count(item.sessionId, "used", [item.memoryId]);
								return { ...this.#position(), ...item };
							}),
					),
				)
				.then((outcome) => this.#reportGate(outcome))
				.catch(this.#storeFailure("delivery outcomes not recorded")),
		);
	}

	/** Kept lessons the turn-end pass deleted because the turn showed them wrong. */
	retiredKept(memoryIds: ReadonlyArray<string>): void {
		const sessionId = this.#ports.session()?.id;
		if (sessionId === undefined || memoryIds.length === 0) return;
		this.#observe(
			memoryIds.map((memoryId) => ({ memoryId, sessionId, kind: "contradicted" as const })),
			"retired lessons not recorded",
		);
	}

	/** What happened to lessons a session was shown; a reminded lesson's command succeeding is a prompted success too. */
	lessonUse(input: Parameters<NonNullable<MemoryInterventionDeps["onLessonUse"]>>[0]): void {
		const { sessionId, event, ids, reminded } = input;
		if (sessionId === undefined) return;
		this.#count(sessionId, event, ids);
		if (event === "used")
			this.#observe(
				reminded.map((memoryId) => ({ memoryId, sessionId, kind: "held" as const, prompted: true })),
				"durable lesson outcomes not recorded",
			);
	}

	/** Each event once per session: a use outlasts a later end, and only a shown lesson can end unused. */
	#count(sessionId: string, event: LessonUseEvent, ids: ReadonlyArray<string>): void {
		const fresh = ids.filter((id) => {
			const key = `${sessionId}:${id}`;
			const last = this.#counted.get(key);
			if (event === "shown" ? last !== undefined : event === "used" ? last === "used" : last !== "shown") return false;
			this.#counted.set(key, event);
			return true;
		});
		if (fresh.length > 0)
			this.#track(
				Promise.resolve()
					.then(() => recordLessonUse(this.#ports.dataDir(), event, fresh))
					.catch(this.#storeFailure("lesson use not recorded")),
			);
	}

	/**
	 * Lessons still in the bank when its scope ends. One a later step already
	 * kept is in the store; the rest are filed when they carry an evidence ref
	 * and wait for a later session to learn the same thing. One with no evidence
	 * ref could never be approved and would only fill the store.
	 */
	scopeEnd(input: { sessionId: string | undefined; lessons: ReadonlyArray<TaskMemoryEntry> }): void {
		const unfiled = input.lessons.filter(
			(entry) => this.#proposed.get(entry.id)?.content !== entry.content && evidenceIdentity(entry).length > 0,
		);
		if (unfiled.length > 0) this.#propose(unfiled, null, input.sessionId);
	}

	/**
	 * Record cross-session `held` verdicts that deterministic history receipt
	 * replay observed against existing pending claims. Reports gate promotions
	 * through the same path as live sessions.
	 */
	async observeHistoryHeld(inputs: ReadonlyArray<HistoryHeldObservation>): Promise<boolean> {
		if (inputs.length === 0) return true;
		try {
			const outcome = await recordMemoryObservations(this.#ports.dataDir(), inputs);
			this.#reportGate(outcome);
			return true;
		} catch (error) {
			this.#storeFailure("history receipt observations not recorded")(error);
			return false;
		}
	}

	/**
	 * File grounded lessons history mining found in an earlier session, with that session as provenance. False means the
	 * store refused the write: the caller must not advance its history cursor.
	 */
	async fileHistory(input: HistoryLessons): Promise<boolean> {
		const dataDir = this.#ports.dataDir();
		const cwd = existsSync(input.root) ? input.root : (this.#ports.session()?.cwd ?? input.root);
		const repository = canonicalMemoryRepositoryIdentity(cwd);
		const tombstones = readMemoryTombstones(dataDir);
		const entries = input.grounded.filter((entry) => {
			if (tombstones.size === 0) return true;
			if (tombstones.has(forgetTextKey(entry.content))) return false;
			if (repository === null) return true;
			const claim = entryClaimForTombstone(entry, cwd);
			if (claim === null) return true;
			return !tombstones.has(forgetKey({ scope: "repo", repository, claim, appliesWhen: [], lesson: entry.content }));
		});
		if (entries.length === 0) return true;
		try {
			const result = await proposeInjectedTaskMemory(dataDir, {
				sessionId: input.sessionId,
				cwd,
				entries,
				...(input.commandVerified !== undefined ? { commandVerified: new Set(input.commandVerified) } : {}),
			});
			for (const error of result.errors) this.#ports.diagnostic(`proposed record not written for ${error}`);
			const held = [
				...new Set(
					entries.flatMap((entry) => {
						const record = result.recordByEntry.get(entry.id);
						return record === undefined ? [] : [record.id];
					}),
				),
			];
			if (held.length > 0)
				this.#reportGate(
					await recordMemoryObservations(
						dataDir,
						held.map((memoryId) => ({ memoryId, sessionId: input.sessionId, kind: "held" as const })),
					),
				);
			return true;
		} catch (error) {
			this.#storeFailure("history lessons not recorded")(error);
			return false;
		}
	}

	/** Propose entries at repository scope and record what the session observed about each. */
	#propose(
		entries: ReadonlyArray<TaskMemoryEntry>,
		kind: "delivered" | "held" | null,
		scopeSessionId?: string,
		commandVerified?: ReadonlySet<string>,
	): void {
		const session = this.#ports.session();
		const sessionId = scopeSessionId ?? session?.id ?? null;
		if (sessionId !== null && this.#ports.sessionFlowRestricted?.(sessionId) === true) return;
		// Ports resolve inside the chain: an unavailable data root is a store failure, never a relative write.
		const proposal = Promise.resolve()
			.then(() =>
				proposeInjectedTaskMemory(this.#ports.dataDir(), {
					sessionId,
					cwd: session?.cwd || process.cwd(),
					entries,
					...(commandVerified !== undefined ? { commandVerified } : {}),
				}),
			)
			.then(async (result) => {
				for (const error of result.errors) this.#ports.diagnostic(`proposed record not written for ${error}`);
				if (sessionId !== null && kind !== null && result.records.length > 0) {
					// Only lessons collect evidence. A cited plain entry is still filed
					// for the operator, and stays pending without them.
					const ids = [
						...new Set(
							entries.flatMap((entry) => {
								const record = entry.durable === true ? result.recordByEntry.get(entry.id) : undefined;
								return record === undefined ? [] : [record.id];
							}),
						),
					];
					if (kind === "delivered") this.#count(sessionId, "shown", ids);
					else
						this.#reportGate(
							await recordMemoryObservations(
								this.#ports.dataDir(),
								ids.map((memoryId) => ({ ...this.#position(), memoryId, sessionId, kind })),
							),
						);
				}
				return result.recordByEntry;
			})
			.catch((error: unknown) => {
				this.#storeFailure("proposed records not written")(error);
				return new Map<string, MemoryRecord>();
			});
		this.#track(proposal);
		for (const entry of entries) {
			this.#proposed.set(entry.id, {
				content: entry.content,
				held: kind === "held" && entry.durable === true,
				delivered: kind === "delivered",
				record: proposal.then((records) => {
					const record = entry.durable === true ? records.get(entry.id) : undefined;
					return record === undefined || sessionId === null ? null : { memoryId: record.id, sessionId };
				}),
			});
		}
	}

	#observeResolved(
		records: ReadonlyArray<Promise<{ memoryId: string; sessionId: string } | null>>,
		kind: MemoryObservationKind,
		failure: string,
		prompted?: boolean,
	): void {
		this.#track(
			Promise.all(records)
				.then((resolved) =>
					recordMemoryObservations(
						this.#ports.dataDir(),
						resolved
							.filter((item) => item !== null)
							.map((item) => ({ ...this.#position(), ...item, kind, ...(prompted ? { prompted } : {}) })),
					),
				)
				.then((outcome) => this.#reportGate(outcome))
				.catch(this.#storeFailure(failure)),
		);
	}

	#observe(inputs: Parameters<typeof recordMemoryObservations>[1], failure: string): void {
		if (inputs.length === 0) return;
		this.#track(
			Promise.resolve()
				.then(() =>
					recordMemoryObservations(
						this.#ports.dataDir(),
						inputs.map((item) => ({ ...this.#position(), ...item })),
					),
				)
				.then((outcome) => this.#reportGate(outcome))
				.catch(this.#storeFailure(failure)),
		);
	}

	/** The current checkout's branch and head, which scope a verdict; nothing when no session or repository is known. */
	#position(): { branch?: string; head?: string } {
		const cwd = this.#ports.session()?.cwd;
		return cwd ? checkoutPosition(cwd) : {};
	}

	/** Nobody reviews these by hand any more, so a gate change is told to the operator. */
	#reportGate(result: MemoryGateOutcome): void {
		for (const record of result.approved) {
			this.#ports.notice(`Memory: kept a repository lesson (${record.id}): ${record.lesson}`);
			this.#ports.event?.("lesson-approved", { id: record.id, by: record.approval?.by ?? null });
		}
		for (const record of result.demoted) {
			this.#ports.notice(`Memory: withdrew a repository lesson that stopped holding (${record.id}).`);
			this.#ports.event?.("lesson-demoted", { id: record.id });
		}
	}

	#storeFailure(what: string): (error: unknown) => void {
		return (error) => this.#ports.diagnostic(`${what}: ${errorText(error)}`);
	}

	#track(promise: Promise<unknown>): void {
		const settled = promise.then(
			() => undefined,
			() => undefined,
		);
		this.#inFlight.add(settled);
		void settled.then(() => {
			this.#inFlight.delete(settled);
			for (const line of takeMemoryStoreNotices()) this.#ports.notice(line);
		});
	}
}

function entryClaimForTombstone(entry: TaskMemoryEntry, root: string): MemoryClaim | null {
	const command = entry.evidenceCommand?.trim();
	if (command) {
		const seg = commandSegment(command, root);
		const cmd = seg === null ? null : claimCommand(seg);
		if (cmd !== null) return { kind: "command", command: cmd };
	}
	if (entry.evidenceSource !== undefined) {
		const parsed = parseSourceEvidenceRef(sourceEvidenceRef(entry.evidenceSource.path, entry.evidenceSource.quote));
		if (parsed !== null) return { kind: "source", path: parsed.path, spanHash: parsed.spanHash };
	}
	return null;
}
