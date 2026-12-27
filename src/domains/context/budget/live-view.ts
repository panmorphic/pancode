// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { sha256Hex } from "../../../core/hash.js";

/** Structural split of the prompt side, in the terms the estimator produces. */
export interface LiveBudgetBreakdown {
	systemPromptTokens: number;
	messageTokens: number;
	pendingUserTokens: number;
	toolSchemaTokens: number;
}

/**
 * Where `inputTokens` came from.
 *
 * `anchored-plus-estimated-tail` is deliberately not called exact: it is a provider count for the messages one attested
 * call covered plus an estimate of everything appended since. `historical` is a persisted measurement read before this
 * process built a runtime; it describes the conversation the previous process measured, not the next request.
 */
export type LiveBudgetInputSource = "estimated" | "anchored-plus-estimated-tail" | "historical" | "unknown";

export interface LiveBudgetHandoffProjection {
	id: string;
	preparedAt: string | null;
	/** The live revision the note was prepared against, when one was recorded. */
	sourceRevision: string | null;
}

export interface LiveBudgetOutcomeProjection {
	outcome: string;
	at: string | null;
	detail: string | null;
}

/**
 * What the next provider request will cost. `ContextSnapshot` can lag the live agent state by a whole tool batch, so
 * this view, refreshed at the seams that change the next request, is what every consumer budgets against.
 */
export interface LiveBudgetView {
	/** Opaque and monotonic; it moves when any other field does. Compare for equality; never parse. */
	revision: string;
	connectionId: string | null;
	runtimeId: string | null;
	modelId: string | null;
	effectiveWindow: number | null;
	/** Structural chars/4 projection of the next request's prompt side. */
	estimatedInputTokens: number | null;
	/** The figure to budget against. */
	inputTokens: number | null;
	inputSource: LiveBudgetInputSource;
	/** True when the figures describe a persisted capture rather than a live runtime. */
	historical: boolean;
	breakdown: LiveBudgetBreakdown | null;
	/** Output reservation for the next request; null when unresolvable, which is unknown rather than zero. */
	outputReserveTokens: number | null;
	/** The window less input and output reserve; negative means overflow. */
	headroomTokens: number | null;
	pendingHandoff: LiveBudgetHandoffProjection | null;
	lastOutcome: LiveBudgetOutcomeProjection | null;
}

/** Holds the last published view. Republishing unchanged facts keeps its revision. */
export function createLiveBudgetProducer() {
	let view: LiveBudgetView | null = null;
	let published = "";
	let sequence = 0;
	return {
		publish(facts: Omit<LiveBudgetView, "revision" | "headroomTokens">): LiveBudgetView {
			const { effectiveWindow, inputTokens, outputReserveTokens } = facts;
			const next = JSON.stringify(facts);
			if (view !== null && next === published) return view;
			published = next;
			sequence += 1;
			view = {
				revision: `lb-${sequence}-${sha256Hex(next).slice(0, 16)}`,
				...facts,
				headroomTokens:
					effectiveWindow === null || inputTokens === null || outputReserveTokens === null
						? null
						: effectiveWindow - inputTokens - outputReserveTokens,
			};
			return view;
		},
		/** Last published view, or null before the first publication. */
		current: (): LiveBudgetView | null => view,
		/** Drop the view on a session switch. */
		reset(): void {
			view = null;
		},
	};
}
