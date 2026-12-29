// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { DEFAULT_SETTINGS } from "../../core/defaults.js";
import { mainRoute } from "../../core/route-layers.js";
import { detectTerminalKeyHost } from "../../core/terminal-keys.js";
import { renderEffectivePromptContext } from "../../domains/context/index.js";
import { selectProjectPreload } from "../../domains/context/preload.js";
import { summarizeTrustStatus } from "../../domains/evidence/index.js";
import { resolveModelRuntimeCapabilitiesForProviders } from "../../domains/providers/index.js";
import { createQuotaSummaryFeed } from "../../domains/providers/quota/summary-feed.js";
import { type TUI, TuiAltScreen } from "../../engine/tui.js";
import { createAssistantGenerationTiming, liveThroughput } from "../../session-control/assistant-generation-timing.js";
import type { ChatLoopEvent } from "../../session-control/chat-loop.js";
import { readWorkerRunResultFacts } from "../../session-control/worker-run-results.js";
import { createChatPanel } from "../chat-panel.js";
import { turnDoubtLine } from "../chat-turn-receipt.js";
import { createContextActivityStore } from "../context-activity.js";
import { createDispatchBoardStore } from "../dispatch-board-store.js";
import { primeDurableFleetPlans, readDurableFleetPlans } from "../fleet-plan-history.js";
import { readDurableWorkerRuns, recordedRunUsage } from "../fleet-run-history.js";
import { createFollowUpQueuePanel } from "../follow-up-queue-panel.js";
import { getActiveRenderTrace } from "../interactive-shell.js";
import { createKeybindingManager } from "../keybinding-manager.js";
import { createLastCheck } from "../last-check.js";
import { motionClockFor, pantermMotion } from "../motion.js";
import { createStatusController, humanWaitTotalMs } from "../status/index.js";
import { GLYPH } from "../theme/index.js";
import { createWelcomeDashboard } from "../welcome-dashboard.js";
import { bindWorkerResponseLimit } from "../worker-activity.js";
import type { PresentationScope } from "./scope.js";

/** Run readers that need no presentation state: durable result facts and the evidence domain's trust summary. */
const STATIC_RUN_READERS = {
	readRunResult: (runId: string) => readWorkerRunResultFacts(runId),
	summarizeTrust: summarizeTrustStatus,
};

export function createPresentationPanels(scope: PresentationScope) {
	const { deps, requestRender } = scope;
	const settings = deps.getSettings?.() ?? structuredClone(DEFAULT_SETTINGS);
	// Read per render, so a limit changed in /settings is the one a silent worker's words name.
	bindWorkerResponseLimit(() => {
		const ms = (deps.getSettings?.() ?? settings).safety.limits.workerResponseTimeoutMs;
		return Number.isFinite(ms) && ms > 0 ? ms : null;
	});
	const keybindings = deps.keybindings ?? createKeybindingManager(settings, process.env, detectTerminalKeyHost());
	const { getLiveWorkspaceSnapshot } = deps.workspaceFacts;
	const quotaSummary = createQuotaSummaryFeed({
		onUpdate: () => {
			scope.footer?.refresh();
			requestRender();
		},
	});
	const announcedPreloadCwds = new Set<string>();
	const motionClock = motionClockFor(deps.tui);
	/**
	 * Coverage is a session fact, not something to put in the operator's face: one short notice per folder that expires,
	 * with /context holding the detail.
	 */
	const announcePartialPreload = (cwd: string): void => {
		if (announcedPreloadCwds.has(cwd)) return;
		const current = deps.getSettings?.();
		const main = current ? mainRoute(current) : null;
		const tools = resolveModelRuntimeCapabilitiesForProviders(deps.providers, main?.connection, main?.model)?.capabilities
			.tools;
		const preload = selectProjectPreload(renderEffectivePromptContext(cwd), tools ?? null, { cwd }).classification;
		if (preload.mode !== "partial") return;
		announcedPreloadCwds.add(cwd);
		const file = /^([^:]+):/u.exec(preload.label)?.[1] ?? "project instructions";
		scope.notifications.add({
			level: "info",
			text: `${file} is only partly loaded ${GLYPH.sep} /context for details`,
			key: "project-preload",
			ttlMs: 8_000,
		});
	};
	const lastCheck = createLastCheck({
		sessionId: () => deps.session?.current()?.id ?? null,
		readEntries: () => deps.session?.readEntries() ?? [],
		scratchRoots: () => (deps.getSettings?.() ?? settings).safety.scratchRoots,
		subscribe: deps.chat.onEvent,
		onRead: requestRender,
	});
	const banner = createWelcomeDashboard({
		providers: deps.providers,
		getTerminalRows: () => (deps.tui as Partial<Pick<TUI, "terminal">>).terminal?.rows,
		getWorkspaceSnapshot: getLiveWorkspaceSnapshot,
		getDetails: () => ({
			link: deps.getThreadLink?.() ?? null,
			check: lastCheck.current(),
			since: deps.session?.current()?.createdAt ?? null,
		}),
		getAsked: (view) => chatPanel.askedAbove(view),
		hasTranscript: () => chatPanel.renderRegions(deps.terminal.columns).rows > 0,
		isPlaceTaken: () => deps.transcriptSide?.shown() === true || (deps.workspaceSurfaces?.active() ?? null) !== null,
		scrollsAway: settings.interface.mode !== "fullscreen",
		motionClock,
		onFactsRefreshed: requestRender,
		...(deps.getProjectConfigReminder ? { getProjectConfigReminder: deps.getProjectConfigReminder } : {}),
		...(deps.getSettings ? { getSettings: deps.getSettings } : {}),
		// Session history loads lazily, off the Stage 0 closure. Both reads run once per folder, off the frame.
		readLastSession: async (cwd, now) => {
			const prior = (await import("../../domains/session/history.js")).latestPriorSession(cwd, "", now);
			try {
				announcePartialPreload(cwd);
			} catch {
				// Instructions that cannot be read are /context's to report.
			}
			return prior && { lastActiveAt: prior.lastActiveAt, preview: prior.firstMessagePreview, name: prior.name };
		},
	});
	// A boot-time `--continue`/`--session` resume opens onto an existing
	// conversation, so the launchpad's fresh-start onboarding would be a lie
	// before the operator has typed anything.
	if (deps.startsResumed === true) banner.collapseToSessionHeader();
	const renderTrace = getActiveRenderTrace();
	// The closed footer counts workers but leaves their progress to the transcript.
	const fleetOwnsLiveProgress = (): boolean =>
		deps.getOverlayState?.() === "dispatch-board" || scope.footer?.isExpanded() === true;
	const chatPanel = createChatPanel({
		textFlow: {
			clock: deps.tui.frameClock,
			enabled: () =>
				(deps.getSettings?.() ?? settings).interface.smoothText &&
				pantermMotion() &&
				!(deps.tui instanceof TuiAltScreen && (deps.tui.isSearchFocused || deps.tui.hasActiveSelection())),
		},
		...(settings.interface.mode === "fullscreen" && deps.promptActions ? { promptActions: deps.promptActions } : {}),
		getRunConnection: () => deps.chat.lastRunSnapshot?.()?.connectionId ?? null,
		getRunModel: () => deps.chat.lastRunSnapshot?.()?.wireModelId ?? null,
		getTurnCompletion: () => deps.chat.lastTurnCompletion?.() ?? null,
		formatTurnDoubt: (doubts) =>
			turnDoubtLine(
				doubts,
				keybindings.actionLabel("pancode.doubt.return"),
				keybindings.actionLabel("pancode.turn.record"),
			),
		isCommandRunning: (id) =>
			deps.backgroundWork?.list().some((shell) => shell.id === id && shell.state === "running") === true,
		...(deps.telemetry.read ? { getTelemetry: () => deps.telemetry.read?.live() ?? null } : {}),
		getOutputStyle: () => deps.getSettings?.().interface.outputDetail ?? "standard",
		fleetOwnsLiveProgress,
		// The TUI mode needs a restart to change, so the boot settings name the renderer for the panel's life (#453).
		copyMarks: settings.interface.mode === "fullscreen",
		getTerminalRows: () => process.stdout.rows ?? 40,
		getStopRequestedAt: () => {
			const status = statusController.current();
			return status.phase === "cancelling" ? (status.cancelRequestedAt ?? null) : null;
		},
		getHumanWaitMs: () => humanWaitTotalMs(statusController.current(), Date.now()),
		...(deps.recordTurnTiming ? { recordTurnTiming: deps.recordTurnTiming } : {}),
		...(deps.adoptLiveWorker ? { adoptLiveWorker: deps.adoptLiveWorker } : {}),
		getPendingOperatorMessages: () => deps.chat.pendingOperatorMessages?.() ?? [],
		requestRender,
		motionClock,
		...(renderTrace ? { onRenderMetrics: (metrics) => renderTrace.recordPanelRender(metrics) } : {}),
		// Rendering ahead yields to input between steps and waits out a stream.
		// A width, height or style change re-lays out the rows on the screen at once and the rest in these idle steps, on
		// both screens (TUI-4). This is the one switch: without it a layout change renders every entry.
		deferRelayout: true,
		scheduleIdle: (step, soon) => {
			const run = (): void => {
				if (scope.tickersStopped) return;
				if (!soon && deps.chat.isStreaming()) {
					setTimeout(run, 250).unref();
					return;
				}
				if (step()) setImmediate(run).unref();
			};
			setImmediate(run).unref();
		},
	});
	const followUpQueuePanel = createFollowUpQueuePanel({
		getNavigateKey: () => keybindings.actionLabel("pancode.queue.open"),
		getSendNowKey: () => keybindings.actionLabel("pancode.message.interrupt"),
		...(deps.getOverlayState ? { getOverlayState: deps.getOverlayState } : {}),
		isHeld: () => {
			const pending = deps.chat.pendingOperatorMessages?.();
			if (pending !== undefined && pending.length > 0) return pending.some((entry) => entry.held);
			return deps.chat.turnPhase().kind === "idle";
		},
	});
	const statusController = createStatusController({
		chat: deps.chat,
		providers: deps.providers,
		bus: deps.bus,
		...(deps.getSettings ? { getSettings: deps.getSettings } : {}),
		...(deps.isApprovalWaiting ? { isApprovalWaiting: deps.isApprovalWaiting } : {}),
	});
	const unbindRunReaders = deps.telemetryRunReaders?.bindRunReaders({
		dispatchSnapshot: () => deps.dispatch.snapshot(),
		...STATIC_RUN_READERS,
	});
	const notifyHistory = (): void => {
		if (scope.tickersStopped) return;
		scope.bumpFacts?.();
		scope.footer?.refresh();
		requestRender();
	};
	const dispatchBoardStore = createDispatchBoardStore(
		deps.telemetry,
		() => readDurableFleetPlans(process.cwd(), deps.getSettings?.().fleet.worktrees.root),
		() => readDurableWorkerRuns(process.cwd(), deps.getSettings?.().fleet.worktrees.root, notifyHistory),
		recordedRunUsage,
		() => deps.chat.getSessionId(),
		deps.dispatch.collectives?.waiting,
	);
	let hasLocalPlan = false;
	const plans = dispatchBoardStore.plans;
	if (plans !== undefined) {
		const startPlan = plans.start;
		plans.start = (rootId, preview, origin) => {
			hasLocalPlan = true;
			startPlan(rootId, preview, origin);
			notifyHistory();
		};
	}
	const hasPlanHistory = (): boolean =>
		hasLocalPlan || primeDurableFleetPlans(process.cwd(), deps.getSettings?.().fleet.worktrees.root, notifyHistory);
	const contextActivityStore = createContextActivityStore(deps.bus, () => deps.chat.getSessionId());

	const visitToolCounts = new Map<string, number>();
	const activeTools = new Map<string, string>();
	scope.telemetrySnapshot = deps.telemetry.snapshot();
	/** Routes that streamed reasoning this session, which the thinking rail then cannot deny. */
	const reasoningRoutes = new Set<string>();
	const routeKey = (connection: string | null | undefined, model: string | null | undefined): string =>
		`${connection ?? ""}#${model ?? ""}`;
	/** Route and asked level pairs a turn already ran under, so a level the route cannot honor is news once. */
	const thinkingNotesDelivered = new Set<string>();
	const thinkingNoteKey = (): string => {
		const settings = deps.getSettings?.();
		const main = settings ? mainRoute(settings) : null;
		return `${routeKey(main?.connection, main?.model)}#${main?.thinkingLevel ?? "off"}`;
	};
	let generation: ReturnType<typeof createAssistantGenerationTiming> | null = null;
	const recordChatEvent = (event: ChatLoopEvent): void => {
		if (event.type === "agent_start") {
			thinkingNotesDelivered.add(thinkingNoteKey());
			generation = createAssistantGenerationTiming();
		} else if (event.type === "agent_end") generation = null;
		generation?.record(event, performance.now());
		if (event.type !== "thinking_delta" || event.delta.length === 0) return;
		const current = deps.getSettings?.();
		const main = current ? mainRoute(current) : null;
		const key = routeKey(main?.connection, main?.model);
		if (reasoningRoutes.has(key)) return;
		reasoningRoutes.add(key);
		deps.tui.requestRender();
	};
	return {
		banner,
		lastCheck,
		chatPanel,
		contextActivityStore,
		dispatchBoardStore,
		fleetOwnsLiveProgress,
		followUpQueuePanel,
		activeTools,
		visitToolCounts,
		getLiveWorkspaceSnapshot,
		getThroughput: () => generation && liveThroughput(generation, performance.now()),
		hasPlanHistory,
		keybindings,
		quotaSummary,
		reasoningRoutes,
		recordChatEvent,
		renderTrace,
		routeKey,
		settings,
		statusController,
		thinkingNotesDelivered,
		unbindRunReaders,
	};
}
