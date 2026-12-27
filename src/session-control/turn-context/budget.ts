// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { PancodeSettings } from "../../core/config.js";
import { mainRoute } from "../../core/route-layers.js";
import type { LiveBudgetView } from "../../domains/context/budget/live-view.js";
import { type ContextSnapshot, snapshotInputTokens } from "../../domains/session/context-accounting.js";
import type { MessageListDigests } from "../message-list-digest.js";
import { resolveFitOutputReserve } from "../output-reserve.js";
import type { LiveContextEstimate } from "../turn-context.js";
import type { AgentRuntime } from "../turn-state.js";
import { capturedBreakdown, optionalProjection } from "./helpers.js";
import type { TurnContextAfterFit } from "./scope.js";

/** The token and route facts of one budget publication; the live and pre-runtime paths produce the same shape. */
type LiveBudgetAccounting = Omit<LiveBudgetView, "revision" | "headroomTokens" | "pendingHandoff" | "lastOutcome">;

export function createTurnContextBudget(shared: TurnContextAfterFit) {
	/**
	 * Token facts of the live next request, all from one `liveContextEstimate`
	 * call: the same one admission budgets against. Old snapshot categories are
	 * never summed to reconstruct the total, and streaming output is never added
	 * on top, because the live next-request message list already carries the
	 * completed assistant turn and the estimate already carries the pending
	 * text. Each is charged exactly once.
	 */
	const liveRuntimeAccounting = (
		agentRuntime: AgentRuntime,
		pendingUserText: string | undefined,
		history?: MessageListDigests,
		computed?: LiveContextEstimate,
	): LiveBudgetAccounting => {
		const estimate = computed ?? shared.liveContextEstimate(agentRuntime, pendingUserText, undefined, history);
		const details = agentRuntime.runtimeResolution.contextWindowDetails;
		// After an overflow fold that fit, the view publishes the A4 count it fitted, so the card, admission and Pi's
		// clamp read one figure until the request that carries it goes out.
		const inputTokens = shared.overflowPinArmed()
			? shared.overflowFitTokens(agentRuntime, pendingUserText, estimate.tokens)
			: estimate.tokens;
		return {
			connectionId: agentRuntime.connectionId,
			runtimeId: agentRuntime.runtimeId,
			modelId: agentRuntime.wireModelId,
			effectiveWindow: details.effectiveContextWindow > 0 ? details.effectiveContextWindow : null,
			estimatedInputTokens: estimate.estimatedTokens,
			inputTokens,
			inputSource: estimate.reconciledTokens === null ? "estimated" : "anchored-plus-estimated-tail",
			historical: false,
			breakdown: { ...estimate.breakdown },
			outputReserveTokens: resolveFitOutputReserve(agentRuntime, inputTokens),
		};
	};

	/** Token facts before this process built a runtime: a persisted measurement, labelled as one. */
	const historicalAccounting = (
		snapshot: ContextSnapshot | null,
		settings: Readonly<PancodeSettings>,
	): LiveBudgetAccounting => {
		// Inspection uses already-loaded capture facts, never a diagnostic-ledger scan.
		const main = mainRoute(settings);
		const sameRoute = !snapshot || (snapshot.providerId === main?.connection && snapshot.modelId === main?.model);
		// A saved request from model A cannot acquire model B's window while
		// retaining A's identity and input measurement. Keep that capture coherent.
		const window = snapshot && !sameRoute ? snapshot.effectiveContextWindow : shared.windowWithoutRuntime().contextWindow;
		const pendingTokens = shared.pendingUserInputTokens();
		return {
			connectionId: snapshot?.providerId ?? main?.connection ?? null,
			runtimeId: snapshot?.runtimeId ?? null,
			modelId: snapshot?.modelId ?? main?.model ?? null,
			effectiveWindow: window > 0 ? window : null,
			estimatedInputTokens: snapshot?.estimatedTokens ?? null,
			inputTokens: snapshot ? snapshotInputTokens(snapshot) + pendingTokens : null,
			inputSource: snapshot ? "historical" : "unknown",
			historical: true,
			breakdown: snapshot ? capturedBreakdown(snapshot, pendingTokens) : null,
			// No resolved route means no honest output reservation, and an unpriced
			// reserve is unknown rather than zero.
			outputReserveTokens: null,
		};
	};

	// From the live runtime, or from the persisted capture when this process has not built a runtime yet. A republish
	// while a reduction runs (the summary stage reading the view) prices the request the fold prices, so the card, the
	// record and every usage frame state one figure (bt-47 D1).
	const refreshLiveBudget = (
		pendingUserText?: string,
		history?: MessageListDigests,
		estimate?: LiveContextEstimate,
	): LiveBudgetView => {
		const agentRuntime = shared.state.runtime;
		const pending = pendingUserText ?? (estimate === undefined ? shared.reductionPendingText : undefined);
		return shared.budgetProducer.publish({
			...(agentRuntime
				? liveRuntimeAccounting(agentRuntime, pending, history, estimate)
				: historicalAccounting(shared.currentContextSnapshot, shared.deps.getSettings())),
			pendingHandoff: optionalProjection(shared.deps.getPendingHandoff),
			lastOutcome: optionalProjection(shared.deps.getLastOutcome),
		});
	};
	return { refreshLiveBudget };
}
