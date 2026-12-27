// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Context occupancy and thinking as the footer and its opened form read them. */

import type { LiveBudgetView } from "../../domains/context/budget/live-view.js";
import type { ContextUsageBreakdown } from "../../domains/session/context-accounting.js";
import type { ContextLedger } from "../../domains/session/context-ledger.js";

/** The published numbers an occupancy reading needs. */
export interface ContextOccupancyFacts {
	/** Identifies the published accounting used by the meter; ledger stays diagnostic. */
	budget?: Pick<LiveBudgetView, "revision" | "historical" | "inputSource">;
	used: number | null;
	contextWindow: number | null;
	toolSchemaTokens: number | null;
	breakdown?: ContextUsageBreakdown | null;
	ledger?: ContextLedger | null;
}

export interface ThinkingRailFacts {
	label: string;
	/** Why the level differs from the one asked for. */
	note?: string;
	/** Nothing to say: the route has no reasoning control. */
	quiet?: boolean;
}
