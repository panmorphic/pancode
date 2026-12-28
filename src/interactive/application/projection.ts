// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The interactive application's projection stage: the chat event projection, the tool registry and
 * interop surface, submit expansions, the arcade egg and the interactive restart.
 */

import { GLYPH } from "../../core/glyphs.js";
import { scheduleHarnessFeature } from "../../core/harness-profile.js";
import { firePendingModelRestart } from "../../core/restart-request.js";
import { getTerminationCoordinator } from "../../core/termination.js";
import { openDetachedBatchViews } from "../../domains/dispatch/nudges/dispatch-nudge.js";
import type { RecordedDecisionRef, TurnReaderInput } from "../../domains/memory/index.js";
import { isArcadeTrigger } from "../../domains/session/easter-eggs.js";
import {
	countOpenItems,
	editMemberGoal,
	effectiveThreadId,
	filterEntriesToActivePath,
	foldTaskBoard,
	formatOpenPointsCounts,
	formatOpenPointsLine,
	type MemberRef,
	type OpenPointItem,
	type SessionEntry,
	type SessionMeta,
	threadForMember,
} from "../../domains/session/index.js";
import type { ChatLoopEvent } from "../../session-control/chat-loop.js";
import { ARCADE_PAUSED_NOTICE, openArcadeOverlay } from "../arcade-overlay.js";
import { readAwaySummary, renderAwayBlock } from "../away-summary.js";
import { appendNotice } from "../command-output.js";
import { dockTop } from "../dock.js";
import { expandInteractiveSubmitAsync, type InteractiveSubmitExpansion } from "../interactive-deps.js";
import { createInteractiveEventProjection } from "../interactive-event-projection.js";
import { createInteractiveRestart, interactiveRestartBusyReason } from "../interactive-restart.js";
import { formatPlatformKeybindingNotice } from "../keybinding-manager.js";
import { interopOverlaySurface } from "../overlays/interop.js";
import type { ApplicationScope } from "./scope.js";

const MAX_READER_USER_CHARS = 1_200;
const TITLE_REFRESH_DEBOUNCE_MS = 15_000;

function founderGoalRef(session: { current(): SessionMeta | null } | undefined, sessionId: string): MemberRef | null {
	const meta = session?.current();
	if (meta?.id !== sessionId) return null;
	const threadId = effectiveThreadId(meta);
	if (threadId !== `t_${sessionId}`) return null;
	try {
		const thread = threadForMember(meta);
		return thread.titleSource === "user" ? null : { sessionId, threadId, revision: thread.revision };
	} catch {
		// Unreadable goal header never blocks session titling.
		return null;
	}
}

function isGeneratedSessionName(meta: SessionMeta, name: string): boolean {
	try {
		const { title, titleSource } = threadForMember(meta);
		return titleSource === "semantic" && title === name;
	} catch {
		// Unreadable goal header proves nothing, so keep operator ownership.
		return false;
	}
}

function isNonOperatorUserPayload(payload: Record<string, unknown>): boolean {
	if (payload.synthetic === true || payload.automated === true) return true;
	if (typeof payload.origin === "string" && payload.origin.trim().length > 0) return true;
	if (payload.mail !== undefined) return true;
	if (typeof payload.source === "string" && payload.source !== "operator" && payload.source !== "user") return true;
	return false;
}

function isPrivateOrMailFraming(text: string): boolean {
	const trimmed = text.trimStart();
	return (
		trimmed.startsWith("<system-reminder>") ||
		trimmed.startsWith("<agent-mail") ||
		trimmed.startsWith("[Operator messages queued") ||
		trimmed.startsWith("[mail")
	);
}

function extractPlainTextBlocks(content: unknown, filterFraming: boolean): string {
	if (typeof content === "string") {
		if (filterFraming && isPrivateOrMailFraming(content)) return "";
		return content.trim();
	}
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (typeof block !== "object" || block === null) continue;
		const record = block as { type?: unknown; text?: unknown };
		if (record.type !== "text" || typeof record.text !== "string") continue;
		if (filterFraming && isPrivateOrMailFraming(record.text)) continue;
		const trimmed = record.text.trim();
		if (trimmed.length > 0) parts.push(trimmed);
	}
	return parts.join("\n").trim();
}

function extractNonFramedText(value: unknown): string {
	if (typeof value !== "string") return "";
	const trimmed = value.trim();
	if (trimmed.length === 0 || isPrivateOrMailFraming(trimmed)) return "";
	return trimmed;
}

interface ExtractedTurnForReader {
	readonly request: string;
	readonly reply: string;
	readonly changed: boolean;
	readonly turnEndId: string | null;
	readonly settledLeafTurnId: string | null;
	readonly activeTasks: readonly string[];
	readonly recentTools: readonly string[];
}

function extractTurnForReader(
	entries: ReadonlyArray<SessionEntry>,
	leafId: string | null,
	turnId: string,
): ExtractedTurnForReader | null {
	const active = filterEntriesToActivePath(entries, leafId ?? undefined);
	let request = "";
	let reply = "";
	let turnEndId: string | null = null;
	let changed = false;
	let settledLeafTurnId: string | null = leafId;
	let activeTasks: readonly string[] = [];
	let foundBoard = false;
	const recentTools: string[] = [];
	for (let i = active.length - 1; i >= 0; i -= 1) {
		const entry = active[i];
		if (!entry) continue;
		if (entry.kind === "custom" && entry.customType === "turnOutcome" && turnEndId === null) {
			const data = typeof entry.data === "object" && entry.data !== null ? (entry.data as Record<string, unknown>) : null;
			if (data?.turnId === turnId && typeof data.turnEnd === "object" && data.turnEnd !== null) {
				const end = data.turnEnd as { id?: unknown; effects?: { kind?: unknown } };
				if (typeof end.id === "string") turnEndId = end.id;
				if (typeof end.effects?.kind === "string" && end.effects.kind !== "none") changed = true;
				if (typeof entry.parentTurnId === "string") settledLeafTurnId = entry.parentTurnId;
			}
		} else if (!foundBoard && entry.kind === "taskLedger") {
			const board = foldTaskBoard([entry]);
			if (board && board.tasks.length > 0) {
				activeTasks = board.tasks
					.filter((task) => task.status !== "completed")
					.slice(0, 3)
					.map((task) => task.title);
			}
			foundBoard = true;
		} else if (recentTools.length < 4 && entry.kind === "message" && entry.role === "tool_result") {
			const name = (entry.payload as { toolName?: unknown } | null)?.toolName;
			if (typeof name === "string" && name.length > 0 && !recentTools.includes(name)) recentTools.push(name);
		} else if (entry.kind === "message") {
			const payload =
				typeof entry.payload === "object" && entry.payload !== null && !Array.isArray(entry.payload)
					? (entry.payload as Record<string, unknown>)
					: null;
			if (payload === null) continue;
			if (entry.role === "assistant" && reply.length === 0) {
				const contentText = extractPlainTextBlocks(payload.content, false);
				const text = contentText || (typeof payload.text === "string" ? payload.text.trim() : "");
				if (text.length > 0) {
					reply = text;
					settledLeafTurnId ??= entry.turnId;
				}
			} else if (entry.role === "user" && request.length === 0) {
				if (isNonOperatorUserPayload(payload)) return null;
				const display =
					typeof payload.display === "object" && payload.display !== null
						? (payload.display as { text?: unknown }).text
						: undefined;
				const text =
					extractNonFramedText(payload.operatorText) ||
					extractNonFramedText(display) ||
					extractPlainTextBlocks(payload.content, true) ||
					extractNonFramedText(payload.text);
				if (text.length > 0) request = text.slice(0, MAX_READER_USER_CHARS);
			}
		}
		if (request.length > 0 && reply.length > 0 && turnEndId !== null && foundBoard && recentTools.length >= 4) break;
	}
	if (request.length === 0 || reply.length === 0) return null;
	return { request, reply, changed, turnEndId, settledLeafTurnId, activeTasks, recentTools };
}

export function createAppProjection(scope: ApplicationScope) {
	const {
		deps,
		terminal,
		tui,
		exitSummary,
		sessionTranscript,
		sessionFile,
		recordChatEventIngress,
		refreshLiveWorkspaceGit,
	} = scope;
	const { operatorExtensions, turnObservations, devSession } = scope.appExtensions;
	/** Whether a run is live: only a steer it delivers between `agent_start` and `agent_end` is a committed turn. */
	let inRun = false;
	/** Last operator turn id checked for an away summary, so retries never duplicate the block. */
	let lastAwayTurnId: string | null = null;
	/** Active turn metadata for `#55` next-prompt suggestions. */
	let activeSuggestionTurn: { turnId: string | null; synthetic: boolean; aborted: boolean } | null = null;
	/** Sessions whose title belongs explicitly to the operator (pre-existing non-generated or `/rename`). */
	const operatorOwnedTitles = new Set<string>();
	const seenTitleSessions = new Set<string>();
	const lastTitledAt = new Map<string, number>();
	/** Monotonic generation invalidating deferred post-turn reader work across new turns, aborts, session changes, and dispose. */
	let suggestionSettleGeneration = 0;
	const invalidatePendingSuggestionSettle = (): void => {
		suggestionSettleGeneration += 1;
		deps.turnReader?.cancel();
	};
	const stopSuggestionSessionWatchers = [
		...(["session.reattached", "session.parked", "session.turn_switched"] as const).map((channel) =>
			deps.bus?.subscribe?.(channel, () => {
				lastAwayTurnId = null;
				activeSuggestionTurn = null;
				invalidatePendingSuggestionSettle();
			}),
		),
		deps.bus?.subscribe?.("session.renamed", (payload) => {
			if (payload.sessionId) {
				seenTitleSessions.add(payload.sessionId);
				operatorOwnedTitles.add(payload.sessionId);
			}
		}),
	].filter((stop): stop is () => void => typeof stop === "function");
	/**
	 * Every committed turn is observed here, from the engine's own events, whatever started it: `agent_start` fires only
	 * after the turn's user row is on the ledger, so a refused preflight or a capture-only statement never counts; its
	 * `synthetic` flag (from `requestContinuation`) excludes synthetic continuations directly without guessing from
	 * rendered text, and its `turnId` counts recovery re-prompts once and is recorded before later ingress listeners
	 * (such as `--session-file`) can snapshot the ledger. A steer the live run delivers counts on its `queued_user_turn`;
	 * one before any run started is a stranded resubmit that counts at its own `agent_start`. The ledger is recounted at
	 * turn boundaries, never on a repaint.
	 */
	const observeCommittedTurn = (event: ChatLoopEvent): void => {
		if (event.type === "agent_start") {
			inRun = true;
			invalidatePendingSuggestionSettle();
			const start = event as { turnId?: unknown; synthetic?: unknown };
			const turnId = typeof start.turnId === "string" && start.turnId.trim().length > 0 ? start.turnId : null;
			activeSuggestionTurn = {
				turnId,
				synthetic: start.synthetic === true,
				aborted: false,
			};
			scope.suggestionController?.onTurnStart();
			if (start.synthetic !== true) {
				sessionTranscript.recordCommittedTurn(turnId ?? undefined);
				if (turnId !== null && turnId !== lastAwayTurnId) {
					lastAwayTurnId = turnId;
					const sessionId = deps.session?.current()?.id ?? deps.getSessionId?.() ?? null;
					if (sessionId !== null) {
						try {
							const summary = readAwaySummary(sessionTranscript.readStructuredEntries(sessionId), turnId);
							if (summary !== null) {
								const cwd = deps.session?.current()?.cwd ?? process.cwd();
								chatRenderer.mutate(() => chatPanel.appendReplayBlock((width) => renderAwayBlock(summary, width, cwd)));
							}
						} catch {
							// Best effort: an unreadable ledger must never block the live turn.
						}
					}
				}
			}
			sessionTranscript.refreshTurnCount();
		} else if (event.type === "queued_user_turn") {
			if (inRun && event.kind !== "interrupt") sessionTranscript.recordCommittedTurn();
		} else if (event.type === "message_start" && event.message.role === "assistant") {
			sessionTranscript.refreshTurnCount();
		} else if (event.type === "agent_end") {
			inRun = false;
			sessionTranscript.refreshTurnCount();
		}
	};
	const {
		projectTrust,
		keybindings,
		editor,
		notify,
		statusController,
		presentation,
		chatPanel,
		chatRenderer,
		followUpQueuePanel,
		agentProgress,
		desktopNotifications,
		staleBuildNotice,
		footer,
		notifications,
		busNoticeSink,
	} = scope.appPresentation;
	const platformWarnings = process.stdin.isTTY ? keybindings.platformWarnings() : [];
	const initialNotices = [
		...(deps.initialNotices ?? []),
		...(platformWarnings.length > 0 ? [formatPlatformKeybindingNotice(platformWarnings)] : []),
	];
	const rawEventProjection = createInteractiveEventProjection({
		// The row stays after the queue is gone, so it names no key: the strip above the composer does while one is held.
		heldQueueNotice: (count) => `${count} queued message${count === 1 ? " was" : "s were"} held, not sent`,
		restoreDroppedQueue: (texts) => {
			const current = editor.getExpandedText();
			editor.setLiteralText([texts.join("\n\n"), current].filter((part) => part.trim().length > 0).join("\n\n"));
			notify(
				"info",
				`${texts.length === 1 ? "1 message" : `${texts.length} messages`} queued behind the old session ${texts.length === 1 ? "was" : "were"} put back in the editor`,
				"session:queue",
			);
		},
		isReloadReporting: () => deps.reloadClasses?.active === true,
		bus: deps.bus,
		chat: deps.chat,
		status: statusController,
		...(initialNotices.length > 0 ? { initialNotices } : {}),
		...(deps.getSettings ? { getSettings: deps.getSettings } : {}),
		getSessionId: () => deps.chat.getSessionId(),
		getTerminalColumns: () => terminal.columns,
		onChatEventIngress: (event) => {
			observeCommittedTurn(event);
			turnObservations?.chatEvent(event);
			exitSummary.observeChat(event);
			sessionFile?.observeChat(event);
			const ingress = recordChatEventIngress(event);
			presentation.recordChatEvent(event);
			return ingress;
		},
		applyChatEvent: chatRenderer.applyEvent,
		setFollowUpMessages: (messages) => {
			followUpQueuePanel.setMessages(messages);
			// A navigator on screen stays open when the run drains the queue under it and
			// says so, because closing it handed the next key, meant for a message, to the
			// composer. One drained behind an approval card is put away when the card closes
			// (`restorable` in the overlay lifecycle).
		},
		isAskUserWaiting: () => scope.overlayLifecycle.isAskUserWaiting(),
		closeAskUserSession: () => scope.overlayLifecycle.closeAskUserSession(),
		resetAskUserCancellation: () => scope.overlayLifecycle.resetAskUserCancellation(),
		recordToolStart: (toolName, toolCallId) => {
			presentation.recordToolStart(toolCallId, toolName);
			turnObservations?.toolStart(toolCallId);
		},
		recordToolEnd: (toolName, toolCallId, isError, settledAsSteps) => {
			presentation.recordToolEnd({ toolCallId, ...(settledAsSteps ? { settledAsSteps } : {}) });
			turnObservations?.toolEnd(toolName, toolCallId, isError);
		},
		setLastTurnSummary: (summary) => presentation.setLastTurnSummary(summary),
		startTerminalProgress: () => agentProgress.start(),
		stopTerminalProgress: () => agentProgress.stop(),
		onTurnAborted: () => {
			invalidatePendingSuggestionSettle();
			if (activeSuggestionTurn !== null) activeSuggestionTurn.aborted = true;
			scope.suggestionController?.onTurnAborted();
		},
		onTurnEnded: () => {
			const stopReason = statusController.current().summary?.stopReason;
			desktopNotifications.turnEnded(stopReason);
			scope.detachedBatchWake.poke();
			devSession?.poke();
			staleBuildNotice();
			firePendingModelRestart();
			const finishedTurn = activeSuggestionTurn;
			activeSuggestionTurn = null;
			const turnReader = deps.turnReader;
			if (
				turnReader === undefined ||
				finishedTurn === null ||
				finishedTurn.synthetic ||
				finishedTurn.aborted ||
				finishedTurn.turnId === null ||
				stopReason === "error" ||
				stopReason === "aborted"
			) {
				return;
			}
			const expectedSessionId = deps.session?.current()?.id ?? deps.getSessionId?.() ?? "";
			if (expectedSessionId.length === 0) return;
			const generation = ++suggestionSettleGeneration;
			const turnId = finishedTurn.turnId;
			const triggerAfterSettle = (): void => {
				if (generation !== suggestionSettleGeneration) return;
				const settledStopReason = statusController.current().summary?.stopReason;
				if (settledStopReason === "error" || settledStopReason === "aborted") return;
				const currentMeta = deps.session?.current() ?? null;
				const currentSessionId = currentMeta?.id ?? deps.getSessionId?.() ?? "";
				if (currentSessionId.length === 0 || currentSessionId !== expectedSessionId) return;
				try {
					if (!seenTitleSessions.has(currentSessionId)) {
						seenTitleSessions.add(currentSessionId);
						const existingName = currentMeta?.name?.trim() ?? "";
						if (currentMeta && existingName.length > 0 && !isGeneratedSessionName(currentMeta, existingName)) {
							operatorOwnedTitles.add(currentSessionId);
						}
					}
					const entries = sessionTranscript.readStructuredEntries(currentSessionId);
					const extracted = extractTurnForReader(entries, deps.session?.leafId?.() ?? null, turnId);
					if (extracted === null) return;
					const nowMs = Date.now();
					const prevTitleAt = lastTitledAt.get(currentSessionId) ?? 0;
					const needTitle =
						!operatorOwnedTitles.has(currentSessionId) &&
						(prevTitleAt === 0 || nowMs - prevTitleAt >= TITLE_REFRESH_DEBOUNCE_MS);
					const goal = needTitle ? founderGoalRef(deps.session, currentSessionId) : null;
					const phoneListening = scope.appPresentation.attachController.isPhoneListening();
					const needNextSteps = deps.getSettings?.().interface.nextPromptSuggestions !== false;
					const recordedDecisions: RecordedDecisionRef[] = (deps.getDecisionBoard?.() ?? [])
						.filter((row) => row.origin === "agent")
						.flatMap((row) =>
							row.decisions
								.filter((decision) => decision.status === "active")
								.map((decision) => ({
									key: decision.key,
									value: decision.value,
									...(decision.label ? { label: decision.label } : {}),
								})),
						);
					const readerInput: TurnReaderInput = {
						request: extracted.request,
						reply: extracted.reply,
						changed: extracted.changed,
						recordedDecisions,
						needTitle,
						phoneListening,
						needNextSteps,
						activeTasks: extracted.activeTasks,
						recentTools: extracted.recentTools,
						sessionId: currentSessionId,
					};
					void turnReader
						.read(readerInput)
						.then((outcome) => {
							if (generation !== suggestionSettleGeneration || outcome.status !== "ready") return;
							const liveSessionId = deps.session?.current()?.id ?? deps.getSessionId?.() ?? "";
							if (liveSessionId !== expectedSessionId) return;
							const { result } = outcome;
							if (result.title && needTitle && !operatorOwnedTitles.has(currentSessionId)) {
								lastTitledAt.set(currentSessionId, Date.now());
								try {
									deps.session?.setName(result.title.title, currentSessionId);
								} catch {
									// Title persistence failure never interrupts the UI.
								}
								if (goal !== null) {
									try {
										editMemberGoal(goal, { kind: "semantic", title: result.title.title });
									} catch {
										// Goal may have moved or been named by the operator meanwhile.
									}
								}
								deps.bus?.emit("session.title_changed", {
									sessionId: currentSessionId,
									title: result.title.title,
									...(result.title.state !== undefined ? { state: result.title.state } : {}),
									source: "memory",
								});
							}
							if (result.nextSteps.length > 0) {
								scope.suggestionController?.setSuggestions(currentSessionId, turnId, result.nextSteps, result.route);
							}
							if ((result.findings.length > 0 || result.spoken !== undefined) && extracted.turnEndId !== null) {
								const items: OpenPointItem[] = result.findings.map((finding, idx) => ({
									id: `op_${idx + 1}`,
									kind: finding.kind,
									quote: finding.quote,
									summary: finding.summary,
									...(finding.key !== undefined ? { key: finding.key } : {}),
									...(finding.value !== undefined ? { value: finding.value } : {}),
									...(finding.options !== undefined ? { options: [...finding.options] } : {}),
									status: "open",
								}));
								const parentTurnId = extracted.settledLeafTurnId ?? deps.session?.leafId?.() ?? null;
								try {
									deps.session?.appendEntry({
										kind: "openPoints",
										parentTurnId,
										turnEndId: extracted.turnEndId,
										userTurnId: turnId,
										items,
										...(result.spoken !== undefined ? { spoken: result.spoken } : {}),
									});
								} catch {
									// Best-effort post-turn findings persistence never throws into the event loop.
								}
								const keyLabel = keybindings.actionLabel("pancode.openpoints.open");
								const line = formatOpenPointsLine(items, keyLabel);
								if (line !== null) scope.appPresentation.chatPanel.setTurnOpenPoints(turnId, line);
								sessionFile.refreshOpenPoints();
								if (phoneListening || scope.appPresentation.attachController.isPhoneListening()) {
									scope.appPresentation.attachController.notifyOpenPoints(
										result.spoken,
										formatOpenPointsCounts(countOpenItems(items)),
									);
								}
							}
						})
						.catch(() => {
							// Best-effort post-turn reader never surfaces errors onto the chat loop.
						});
				} catch {
					// Best effort: unreadable session history never blocks turn settlement.
				}
			};
			if (deps.chat.turnPhase().kind !== "idle") {
				void deps.chat.whenSettled().then(triggerAfterSettle, () => {});
			} else {
				triggerAfterSettle();
			}
		},
		refreshLiveWorkspaceGit: (force) => void refreshLiveWorkspaceGit(force),
		refreshFooter: () => {
			presentation.announceSettingChanges();
			footer.refresh();
		},
		requestRender: () => tui.requestRender(),
		notify,
		dismissNotification: (key) => notifications.dismiss(key),
		supersedeWorkNotifications: () => notifications.supersede("work"),
		appendTranscriptNotice: (level, text, source) => appendNotice(level, text, busNoticeSink, source),
		refreshSettingsOverlay: () => scope.overlayLifecycle.refreshSettingsOverlay(),
		onConfigHotReload: (settings) => {
			// Read the effective view so an unrelated hot reload keeps any session-scoped keybinding override.
			const effective = deps.getSettings?.() ?? settings;
			tui.frameClock.setRate(effective.interface.frameRate);
			keybindings.reload(effective.interface.keybindings ?? {});
			scope.suggestionController?.onContextOrSettingsChange();
			presentation.announceSettingChanges();
			footer.refresh();
			tui.requestRender();
			chatRenderer.setSmoothStreamingMode(effective.interface.smoothStreaming);
		},
	});
	const disposePrimary = (): void => {
		activeSuggestionTurn = null;
		invalidatePendingSuggestionSettle();
		rawEventProjection.disposePrimary();
	};
	const disposeRemaining = (): void => {
		activeSuggestionTurn = null;
		invalidatePendingSuggestionSettle();
		for (const stop of stopSuggestionSessionWatchers.splice(0)) stop();
		rawEventProjection.disposeRemaining();
	};
	const eventProjection = {
		disposePrimary,
		disposeRemaining,
		dispose(): void {
			disposePrimary();
			disposeRemaining();
		},
	};
	// The overlay reads the report this process already produced at boot; it
	// never probes on a keystroke.
	const interop = deps.interop;
	// `/council` reaches execution only through the tool registry, so the
	// approval overlay this application already installs on it is the same one an
	// operator-typed council parks.
	const toolRegistry = deps.toolRegistry;
	const interopSurface = interop ? interopOverlaySurface(interop, (level, text) => notify(level, text)) : null;
	// What the operator uses themselves retires the matching tip.
	// A host that passes no settings reader records nothing.
	// The profile write is synchronous and durable, and it runs on the Enter path of
	// any `@` or slash submit: it held the acknowledging frame 10 to 20 ms. The frame
	// goes out on the next tick, ahead of this immediate.
	const recordFeature = (feature: string): void => {
		if (deps.getSettings) scheduleHarnessFeature(feature);
	};
	// Every submit expansion in flight owns its controller, so a second submit
	// never orphans the first. A huge `@file.pdf` could otherwise hold Enter for
	// two 60 s poppler timeouts with no way out; Esc, Ctrl+C and shutdown abort
	// it, and the status line names the file while it is read.
	const submitExpansions = new Set<AbortController>();
	const SUBMIT_EXPANSION_STATUS = "submit:expanding";
	const expandSubmitCancellable = async (text: string): Promise<InteractiveSubmitExpansion> => {
		const controller = new AbortController();
		submitExpansions.add(controller);
		try {
			const expansion = await expandInteractiveSubmitAsync(text, deps.resources, process.cwd(), {
				signal: controller.signal,
				...(deps.mcpSubmit ? { mcp: deps.mcpSubmit } : {}),
				onExtract: (shortPath) =>
					notifications.add({
						level: "info",
						text: `Reading ${shortPath} ${GLYPH.sep} Esc cancels and keeps your message`,
						key: SUBMIT_EXPANSION_STATUS,
						ttlMs: 0,
					}),
			});
			// A cancel that lands after the last read still wins; the operator asked for nothing to be sent.
			controller.signal.throwIfAborted();
			return expansion;
		} finally {
			submitExpansions.delete(controller);
			if (submitExpansions.size === 0) notifications.dismiss(SUBMIT_EXPANSION_STATUS);
		}
	};
	// `/oracle`, `/council` and `/poll` wait on their workers outside any turn, so Esc and Ctrl+C stop them here.
	const stoppableCommands = new Set<AbortController>();
	const beginStoppable = (): { signal: AbortSignal; end(): void } => {
		const controller = new AbortController();
		stoppableCommands.add(controller);
		return { signal: controller.signal, end: () => void stoppableCommands.delete(controller) };
	};
	const openOperatorWaits = () => [...submitExpansions, ...stoppableCommands].filter((wait) => !wait.signal.aborted);
	const cancelOperatorWaits = (): boolean => {
		const waits = openOperatorWaits();
		for (const wait of waits) wait.abort();
		return waits.length > 0;
	};
	const arcadeNeedsOperator = (): boolean =>
		scope.overlayLifecycle?.getState() === "permission-confirm" || dockTop(tui)?.frame.dockAwaitingInput?.() === true;
	const noticeArcadePaused = (): void => {
		notifications.add({ level: "info", key: "arcade:paused", text: ARCADE_PAUSED_NOTICE, ttlMs: 6_000 });
	};
	const openArcadeEgg = (text: string): boolean => {
		if (!isArcadeTrigger(text) || scope.arcade?.isOpen()) return false;
		if (scope.arcade?.isPaused()) {
			if (!scope.arcade.resume())
				notifications.add({
					level: "info",
					key: "arcade:paused",
					text: "Ms. PanCode waits until PanCode's question is answered",
					ttlMs: 4_000,
				});
			return true;
		}
		scope.arcade = openArcadeOverlay(tui, {
			needsOperator: arcadeNeedsOperator,
			onPause: noticeArcadePaused,
			onClose: () => {
				scope.arcade = null;
			},
		});
		return true;
	};

	// `restart_session` asks for a restart during a turn; it runs once that turn has settled.
	const interactiveRestart = createInteractiveRestart({
		...(deps.session ? { session: deps.session } : {}),
		stateDir: deps.stateDir,
		saveWorkspace: () => operatorExtensions?.saveWorkspace(),
		busyReason: () =>
			interactiveRestartBusyReason({
				chat: deps.chat,
				dispatch: deps.dispatch,
				...(deps.jobs ? { jobs: deps.jobs } : {}),
				...(deps.backgroundWork ? { backgroundWork: deps.backgroundWork } : {}),
				operator: operatorExtensions,
				editorBash: scope.editorSubmit.hasActiveEditorBash(),
				reloading: deps.reloadClasses?.active === true,
				shuttingDown: scope.shutdownArmed !== false || getTerminationCoordinator().getPhase() !== "idle",
			}),
		settle: () => deps.chat.whenSettled(),
		confirmFolder: projectTrust.confirmFolder,
		openBatchCount: () => openDetachedBatchViews(deps.dispatch).length,
		armHandoff: (target, cwd) => deps.armRestartHandoff?.(target, cwd),
		shutdown: () => scope.applicationController.shutdown(),
		notify,
		answer: (text) => appendNotice("info", text, busNoticeSink),
	});

	return {
		eventProjection,
		toolRegistry,
		interopSurface,
		recordFeature,
		expandSubmitCancellable,
		beginStoppable,
		openOperatorWaits,
		cancelOperatorWaits,
		noticeArcadePaused,
		openArcadeEgg,
		interactiveRestart,
	};
}
