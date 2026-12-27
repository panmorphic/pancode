// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { withOperatorSessionNotes } from "../../domains/memory/index.js";
import { coldCacheNoticeText } from "../cold-reasons.js";
import type { HostInserts } from "../host-inserts.js";
import type { createOperatorMemory } from "../operator-memory.js";
import type { TurnContext } from "../turn-context.js";
import { createTurnContext } from "../turn-context.js";
import type { TurnMiddleware } from "../turn-middleware.js";
import type { ChatLoopCompositionState } from "../turn-state.js";
import type { ChatLoopBase } from "./scope.js";

/** The chat loop's turn context. */
export function createChatLoopTurnContext(
	loop: ChatLoopBase,
	state: ChatLoopCompositionState,
	modules: {
		hostInserts: HostInserts;
		operatorMemory: ReturnType<typeof createOperatorMemory>;
		middleware: TurnMiddleware;
	},
): TurnContext {
	const { deps, emit, emitNotice } = loop;
	const { hostInserts, operatorMemory, middleware } = modules;
	return createTurnContext({
		hostInserts,
		isTurnActive: () => state.phase.submits > 0,
		turnSignal: () => state.submitOwner?.signal,
		standingTurnConstraints: () => state.sessionToolLimits,
		interactiveGuidance: deps.interactiveGuidance === true,
		operatorInterviews: deps.operatorInterviews === true,
		headless: deps.headless === true,
		...(deps.liveSteering === false ? { liveSteering: false } : {}),
		...(deps.sandboxAvailability ? { sandboxAvailability: deps.sandboxAvailability } : {}),
		state,
		getSettings: deps.getSettings,
		...(deps.getAutonomy ? { getAutonomy: deps.getAutonomy } : {}),
		providers: deps.providers,
		session: deps.session,
		prompts: deps.prompts,
		toolRegistry: deps.toolRegistry,
		telemetry: deps.telemetry,
		bus: deps.bus,
		readSessionEntries: deps.readSessionEntries,
		autoCompact: deps.autoCompact,
		// Notes the operator pinned to this session ride in the same `# Memory` section as stored records.
		getMemorySection: (request) =>
			withOperatorSessionNotes(deps.getMemorySection?.(request) ?? "", operatorMemory.sessionNotes()),
		...(deps.memoryEnabled ? { memoryEnabled: deps.memoryEnabled } : {}),
		getMemoryRecordStatuses: (ids) =>
			new Map([...(deps.getMemoryRecordStatuses?.(ids) ?? []), ...operatorMemory.noteStandings(ids)]),
		memoryCommitBridge: deps.memoryCommitBridge,
		getReadySkillCount: deps.getReadySkillCount,
		...(deps.pinnedContext ? { pinnedContext: deps.pinnedContext } : {}),
		runLimits: (runtime) => deps.runLimits?.(runtime.runtimeResolution, state.currentTurnConstraints) ?? "",
		...(deps.getRouteSources ? { getRouteSources: deps.getRouteSources } : {}),
		middleware,
		emitNotice,
		// #423: an estimate, not a fault, so it reads as one and ends when the call that answers it settles.
		emitCacheReuseNotice: (text) =>
			emit({ type: "notice", level: "info", surface: "footer", text, key: "context.cache.reuse-uncertain" }),
		emitCacheNotice: (reasons) =>
			emit({
				type: "notice",
				level: "info",
				surface: "footer",
				text: coldCacheNoticeText(reasons),
				key: "context.cache.cold",
				coldReasons: [...reasons],
			}),
	});
}
