// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Interactive lifecycle controller for inline next-prompt ghost suggestions (#55).
 *
 * Receives follow-up next steps produced by the single post-turn reader (zero
 * separate model calls), invalidates on any lifecycle or draft change, and
 * exposes a non-mutating rotate/accept surface for the composer.
 */

import { sanitizeSuggestionText } from "../domains/memory/index.js";

const SUGGESTION_LABELS = ["Next", "Alt 1", "Alt 2", "Alt 3"] as const;

/** Narrow host seam supplied by the interactive shell when wiring #55. */
export interface SuggestionControllerHost {
	readonly isEnabled: () => boolean;
	readonly canDisplay: () => boolean;
	readonly getSessionId: () => string;
	readonly requestRender: () => void;
	readonly onDraftChanged?: () => void;
}

/** Ghost-text view for the currently active inline follow-up path. */
export interface SuggestionGhostView {
	readonly sessionId: string;
	readonly turnId: string;
	readonly label: string;
	readonly index: number;
	readonly position: number;
	readonly total: number;
	readonly text: string;
	readonly route: { readonly connectionId: string; readonly modelId: string };
}

interface ReadySuggestions {
	readonly sessionId: string;
	readonly turnId: string;
	readonly steps: readonly string[];
	readonly route: { readonly connectionId: string; readonly modelId: string };
}

export class SuggestionController {
	private readonly host: SuggestionControllerHost;
	private disposed = false;
	private ready: ReadySuggestions | null = null;
	private activeIndex = 0;

	constructor(host: SuggestionControllerHost) {
		this.host = host;
	}

	/** Publish sanitized follow-up steps from the post-turn reader. */
	setSuggestions(
		sessionId: string,
		turnId: string,
		steps: readonly string[],
		route?: { readonly connectionId: string; readonly modelId: string },
	): void {
		if (this.disposed) return;
		if (!this.host.isEnabled() || !this.host.canDisplay()) return;
		if (this.host.getSessionId() !== sessionId) return;
		const clean = steps
			.map((step) => sanitizeSuggestionText(step))
			.filter((step): step is string => step !== null)
			.slice(0, 4);
		if (clean.length === 0) return;
		this.ready = {
			sessionId,
			turnId,
			steps: clean,
			route: route ? { ...route } : { connectionId: "", modelId: "" },
		};
		this.activeIndex = 0;
		this.host.requestRender();
	}

	onTurnStart(): void {
		if (!this.disposed) this.invalidate();
	}

	onTurnAborted(): void {
		if (!this.disposed) this.invalidate();
	}

	onDraftMutation(): void {
		if (this.disposed) return;
		this.host.onDraftChanged?.();
		this.invalidate();
	}

	onSessionChange(_nextSessionId?: string): void {
		if (!this.disposed) this.invalidate();
	}

	onContextOrSettingsChange(): void {
		if (!this.disposed) this.invalidate();
	}

	cancel(): void {
		if (!this.disposed) this.invalidate();
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.invalidate();
	}

	getVisibleGhost(): SuggestionGhostView | null {
		const ready = this.currentVisibleReady();
		return ready === null ? null : this.buildGhostView(ready);
	}

	rotateNext(): SuggestionGhostView | null {
		const ready = this.currentVisibleReady();
		if (ready === null) return null;
		this.activeIndex = (this.activeIndex + 1) % ready.steps.length;
		this.host.requestRender();
		return this.buildGhostView(ready);
	}

	acceptGhost(): string | null {
		const ready = this.currentVisibleReady();
		if (ready === null) return null;
		const text = sanitizeSuggestionText(ready.steps[this.activeIndex] ?? "");
		this.invalidate();
		return text;
	}

	private buildGhostView(ready: ReadySuggestions): SuggestionGhostView {
		const text = ready.steps[this.activeIndex] ?? ready.steps[0] ?? "";
		return {
			sessionId: ready.sessionId,
			turnId: ready.turnId,
			label: SUGGESTION_LABELS[this.activeIndex] ?? "Next",
			index: this.activeIndex,
			position: this.activeIndex + 1,
			total: ready.steps.length,
			text,
			route: { ...ready.route },
		};
	}

	private currentVisibleReady(): ReadySuggestions | null {
		if (this.disposed) return null;
		if (!this.host.isEnabled()) {
			if (this.ready !== null) this.invalidate();
			return null;
		}
		if (this.ready === null || !this.host.canDisplay()) return null;
		if (this.host.getSessionId() !== this.ready.sessionId) return null;
		return this.ready;
	}

	private invalidate(): void {
		const changed = this.ready !== null;
		this.ready = null;
		this.activeIndex = 0;
		if (changed && !this.disposed) this.host.requestRender();
	}
}
