// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { formatCount } from "../../core/format-time.js";
import { mainRoute } from "../../core/route-layers.js";
import { runOverrides } from "../../core/run-overrides.js";
import { SMALL_WINDOW_TOKENS } from "../../domains/context/fold/pressure.js";
import type { ChatLoop, ChatNoticeEvent } from "../chat-loop.js";
import type { AgentRuntime, ChatLoopContextCommandsState } from "../turn-state.js";
import { notConfiguredNotice } from "./messages.js";
import type { ChatLoopScope } from "./scope.js";
import { compactionFailureReason } from "./submit-fit.js";

/**
 * The operator's `/context compact` between turns. A compaction already running refuses the next one.
 */
export function createChatLoopContextCommands(
	loop: Pick<
		ChatLoopScope,
		"context" | "deps" | "emit" | "holdPrompt" | "moveTurn" | "prepareCompactionPaint" | "turnRuntime"
	>,
	state: ChatLoopContextCommandsState,
): Pick<ChatLoop, "compact"> {
	const { context, deps, emit, holdPrompt, moveTurn, prepareCompactionPaint, turnRuntime } = loop;
	/** An operator `/context compact` is between its start and its settled card. */
	let operatorCompactionRunning = false;
	return {
		async compact(instructions?: string): Promise<void> {
			const reply = (text: string, level: ChatNoticeEvent["level"] = "info"): void =>
				emit({ type: "notice", level, surface: "transcript", text, commandReply: true });
			// Session check runs BEFORE orchestrator-configuration so a fresh
			// TUI with nothing configured still reports the actionable "no
			// current session" message rather than the "not configured"
			// banner.
			if (!deps.session?.current()) {
				reply("[/context compact] no current session to compact; start one with /new or /resume first");
				return;
			}
			// A replay during an active turn can answer running calls as interrupted,
			// then append the actual results beside those answers when the tools finish.
			const busy = (): boolean => {
				if (state.phase.submits === 0) return false;
				reply("[/context compact] Wait for the current turn to finish before compacting.", "error");
				return true;
			};
			if (busy()) return;
			let agentRuntime: AgentRuntime | null;
			try {
				await turnRuntime.ensureLiveCapabilitiesForSelectedModel();
				agentRuntime = turnRuntime.ensureRuntime({ silent: true });
			} catch (err) {
				reply(`[/context compact] ${err instanceof Error ? err.message : String(err)}`);
				return;
			}
			if (!agentRuntime) {
				const main = mainRoute(deps.getSettings());
				reply(
					`[/context compact] ${notConfiguredNotice({ connection: main?.connection ?? null, model: main?.model ?? null })}`,
				);
				return;
			}
			// A second request while one runs would join it and report the same ending twice, and drop its own instructions.
			if (operatorCompactionRunning) {
				reply(
					"[/context compact] a compaction is already running; its card reports how it ends. Run /context compact again after that if it is still needed.",
					"warning",
				);
				return;
			}
			operatorCompactionRunning = true;
			let compacted = false;
			const paintCompaction = prepareCompactionPaint();
			const release = holdPrompt();
			moveTurn("compaction_started");
			try {
				await paintCompaction();
				// A prompt can start preparing or reach the stream while capability discovery or the paint yields.
				if (busy()) return;
				compacted = await context.runAutoCompact(agentRuntime, true, instructions, "force");
			} catch (err) {
				if (err instanceof Error && err.name === "AbortError") {
					// A forced compaction skips every cheaper stage, so a stop before the summary saved left the context as it was.
					const tokens = context.contextUsage().tokens;
					reply(
						`[/context compact] cancelled; context unchanged${tokens !== null ? ` at ${formatCount(tokens)} tokens` : ""}. /context compact starts it again.`,
					);
					return;
				}
				// A failed summary saved nothing either, and the operator needs that, the reason in words and the way on (HS14).
				const tokens = context.contextUsage().tokens;
				reply(
					`[/context compact] failed; context unchanged${tokens !== null ? ` at ${formatCount(tokens)} tokens` : ""}. ${compactionFailureReason(err)}. /context compact tries again; /model picks another route to summarize on.`,
					"error",
				);
				return;
			} finally {
				operatorCompactionRunning = false;
				release();
				moveTurn("compaction_ended");
			}
			if (!compacted && !context.lastCompactionWasNoGain()) {
				const entries = deps.readSessionEntries?.() ?? [];
				const hasMessages =
					entries.some((entry) => entry.kind === "message") || agentRuntime.agent.state.messages.length > 0;
				const usage = context.contextUsage();
				const used = usage.tokens !== null ? `${formatCount(usage.tokens)} tokens` : "unknown usage";
				const budget =
					usage.tokens !== null && usage.contextWindow > 0
						? `${formatCount(usage.tokens)} of ${formatCount(usage.contextWindow)} tokens used`
						: used;
				// Nothing was summarized, so instructions given for the summary went unused, and the operator should know (bt-11).
				const unused = instructions?.trim() ? ". Your compaction instructions were not used" : "";
				// A window this run capped small has no later turn that frees room, so the way on is a larger cap (memory-audit 13).
				const capped =
					usage.contextWindow > 0 &&
					usage.contextWindow < SMALL_WINDOW_TOKENS &&
					runOverrides().maxContextTokens === usage.contextWindow
						? `. This run's --max-context-tokens ${usage.contextWindow} leaves no older history to summarize; start again with a larger --max-context-tokens, or /new`
						: "";
				reply(
					hasMessages
						? `[/context compact] too short to compact (${budget}); every turn is still inside the kept recent window, so no older history can be summarized yet${capped}${unused}`
						: `[/context compact] session is empty; start a conversation first${unused}`,
				);
			}
		},
	};
}
