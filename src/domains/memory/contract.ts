// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { MemoryGuardianState } from "../../core/telemetry/session-vocabulary.js";
import type { MemoryCommitScope } from "./commit-state.js";
import type { RetentionStatus } from "./completion-retention.js";
import type { TaskMemorySnapshot } from "./task-bank.js";
import type { TaskMemoryPolicyDecision } from "./task-memory-policy.js";
import type { TaskMemoryActivityEvent } from "./task-memory-status.js";

/** A closed tool exchange can be observed. Other units retain their ledger position for verbatim serialization. */
export interface ObservationSourceUnit {
	readonly refs: readonly string[];
	readonly toolCallIds: readonly string[];
	readonly successfulResultRefs: readonly string[];
	readonly messages: readonly { role: string; material: Record<string, unknown> }[];
	readonly complete: boolean;
}

export interface ObservationSource extends MemoryCommitScope {
	readonly units: readonly ObservationSourceUnit[];
}

/** Last prepared memory selection. Submission is recorded only when the actual request carries its exact section. */
export interface MemoryPromptSelection {
	readonly turnId: string | null;
	readonly repository: string | null;
	readonly runtime: string;
	readonly model: string;
	readonly preparedAt: string;
	readonly submittedAt: string | null;
	readonly section: string;
	readonly tokenBudget: number;
	readonly items: readonly {
		readonly id: string;
		readonly text: string;
		readonly scope: string;
		readonly rank: number;
		readonly reason: "selected" | "token-budget" | "item-limit";
		/** CLI-P53: carried as a repository check lesson rather than by sharing the turn's words. */
		readonly eligibleBy?: "check-command";
	}[];
	/** Eligible records the selection left out before the caps: the relevance gate, or the delivery gate at load. */
	readonly withheld?: readonly { readonly id: string; readonly reason: "not-relevant" | "delivery-refused" }[];
}

/** Foreign domains receive this query surface only. */
export interface MemoryContract {
	promptSelection(): MemoryPromptSelection | null;
	retentionStatus(): RetentionStatus;
	taskSnapshot(): TaskMemorySnapshot;
	interventionStatus(): {
		stepInFlight: boolean;
		lastDecision: TaskMemoryPolicyDecision | null;
		activity: readonly TaskMemoryActivityEvent[];
	};
	guardianState(): MemoryGuardianState;
}
