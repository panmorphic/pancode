// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared per-response mutation hold (items 241, 249, 303, 342): once one mutating tool call fails in an assistant
 * response, later mutating calls in the same response are held instead of compounding damage. Reads, extension tools
 * whose manifest declares `readOnly: true`, pure check commands (item 303), structured refusals that changed nothing
 * (`details.refusal.kind`, item 342), and hook blocks do not arm or trigger the hold.
 *
 * Shared by the native agent loop (`./loop.ts`) and the Claude SDK worker runtime/bridge (`./claude/sdk-runtime.ts`,
 * `./claude/pancode-tool-bridge.ts`). Copilot SDK parks every declared tool back into `loop.ts`.
 */

import { markPreExecutionSettlement } from "../core/call-fact.js";
import { isRecord } from "../core/type-guards.js";
import type { AgentToolResult } from "./types.js";

/** Exact error text returned for a mutating tool call held after an earlier failure in the same response. */
export const MUTATION_HOLD_MESSAGE = "held: an earlier change in this response failed";

/** Whether a tool result's details carry a structured refusal that changed nothing (item 342). */
function isStructuredRefusal(details: unknown): boolean {
	return isRecord(details) && isRecord(details.refusal) && typeof details.refusal.kind === "string";
}

interface MutationOutcome {
	mutating: boolean;
	isError: boolean;
	details?: unknown;
	blockedByHook?: boolean;
}

/**
 * Per-response mutation hold state shared across sequential native loops and concurrent SDK callbacks.
 * Call `reset()` at each new assistant response / turn boundary.
 */
export class MutationHoldTracker {
	private failed = false;
	private queue: Promise<void> = Promise.resolve();

	/** Whether a call with the given mutating classification must be held now. */
	shouldHold(mutating: boolean): boolean {
		return this.failed && mutating;
	}

	/** Record the settled outcome of one tool call; arms the hold only on a real mutating failure. */
	recordOutcome(outcome: MutationOutcome): void {
		if (outcome.isError && outcome.mutating && !isStructuredRefusal(outcome.details) && outcome.blockedByHook !== true) {
			this.failed = true;
		}
	}

	/** Build the canonical error result for a held call. */
	heldResult(): AgentToolResult<unknown> {
		return markPreExecutionSettlement(
			{
				content: [{ type: "text", text: MUTATION_HOLD_MESSAGE }],
				details: {},
				isError: true,
			},
			"held",
		);
	}

	/** Clear the hold at a new assistant response or turn boundary. */
	reset(): void {
		this.failed = false;
	}

	/**
	 * Run a mutating SDK callback strictly after any earlier mutating callback in flight so concurrent sibling
	 * mutations in the same response cannot race past an in-flight failure.
	 */
	serialize<T>(fn: () => Promise<T>): Promise<T> {
		const previous = this.queue;
		let release!: () => void;
		this.queue = new Promise<void>((resolve) => {
			release = resolve;
		});
		return previous.then(async () => {
			try {
				return await fn();
			} finally {
				release();
			}
		});
	}
}
