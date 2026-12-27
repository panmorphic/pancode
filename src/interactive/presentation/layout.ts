// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The presentation's layout stage: the Fleet Runs board, the chat renderer, command output, the pending rows and
 * the root layout, mounted with the editor.
 */

import { type Component, TuiAltScreen } from "../../engine/tui.js";
import { formatChatLinkFlash, openChatLink } from "../chat-link.js";
import { createCoalescingChatRenderer } from "../chat-renderer.js";
import { createCommandOutputRunIo } from "../command-output.js";
import { createDispatchBoardView } from "../dispatch-board.js";
import { buildLayout } from "../layout.js";
import { processAutoPacingAllowed } from "../stream-pacing-policy.js";
import type { PresentationScope } from "./scope.js";

const NO_ROWS: string[] = [];
const NOTHING: Component = { render: () => NO_ROWS, invalidate: () => {} };

export function createPresentationLayout(
	scope: Pick<
		PresentationScope,
		| "deps"
		| "requestRender"
		| "panelsStage"
		| "factsStage"
		| "editorStage"
		| "telemetrySnapshot"
		| "footer"
		| "transcriptView"
	>,
) {
	const { deps, requestRender } = scope;
	const { banner, chatPanel, dispatchBoardStore, followUpQueuePanel, renderTrace, settings } = scope.panelsStage;
	const { editor } = scope.editorStage;
	const dispatchBoard = createDispatchBoardView(
		() => dispatchBoardStore.rows(),
		() => scope.telemetrySnapshot,
		{ failureReview: scope.factsStage.failureReview, ...(deps.stateDir ? { stateDir: deps.stateDir } : {}) },
	);
	const autoEligible = processAutoPacingAllowed();
	const chatRenderer = createCoalescingChatRenderer({
		chatPanel,
		frameClock: deps.tui.frameClock,
		requestRender,
		...(deps.getSettings
			? {
					getSmoothStreamingMode: () => deps.getSettings?.().interface.smoothStreaming ?? "off",
					isAutoPacingAllowed: () => autoEligible && !deps.hasObservedBackpressure?.(),
					...(deps.onPacingChange ? { onPacingChange: deps.onPacingChange } : {}),
					...(deps.commitFrame ? { commitFrame: deps.commitFrame } : {}),
				}
			: {}),
		...(renderTrace
			? {
					onQueue: (eventSeq, action) => renderTrace.recordQueue(eventSeq, action),
					onPanelApplied: (eventSeq) => renderTrace.recordPanelApplied(eventSeq),
				}
			: {}),
	});
	const io = createCommandOutputRunIo({
		appendReplayBlock: (renderBlock) => chatRenderer.mutate(() => chatPanel.appendReplayBlock(renderBlock)),
		requestRender: () => {},
	});
	const pending: Component = deps.bootPending
		? {
				render: (width) => [...(deps.bootPending?.render(width) ?? []), ...followUpQueuePanel.render(width)],
				invalidate: () => {
					deps.bootPending?.invalidate();
					followUpQueuePanel.invalidate();
				},
			}
		: followUpQueuePanel;
	// On the regular screen the top belongs to the terminal's scrollback: the welcome scrolls away with the chat, and the
	// row that says where you are heads the footer.
	const mode = settings.interface?.mode ?? "regular";
	const above = mode === "fullscreen" ? NOTHING : banner;
	const root = buildLayout(
		{
			banner: deps.workspaceSurfaces?.banner(above) ?? above,
			chat: chatPanel,
			...(deps.workspaceSurfaces ? { workspace: deps.workspaceSurfaces.board } : {}),
			pending,
			activity: scope.footer.activity,
			editor,
			footer: scope.footer.view,
			...(deps.transcriptSide ? { transcriptSide: deps.transcriptSide } : {}),
			threadHeader: mode === "fullscreen" ? banner : { ...banner.line, transcriptMoved: banner.transcriptMoved },
		},
		{
			mode,
			fullscreenScrollbar: settings.interface?.fullscreenScrollbar ?? "auto",
			getTerminalRows: () => deps.terminal.rows ?? process.stdout.rows ?? 40,
			requestContentRender: requestRender,
			onTranscript: (view) => {
				scope.transcriptView = view;
			},
			onOpenLink: (url) => {
				const result = openChatLink(url);
				if (deps.tui instanceof TuiAltScreen) {
					const feedback = formatChatLinkFlash(result);
					deps.tui.flash(feedback.message, feedback.durationMs);
				}
			},
			// After the frame that asked: a forced request resets the renderer's baseline, which the frame still reads.
			requestFullRedraw: () => queueMicrotask(() => deps.tui.requestRender(true)),
		},
	);
	deps.mount?.(root, editor);
	return {
		chatRenderer,
		dispatchBoard,
		io,
		root,
	};
}
