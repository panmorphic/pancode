// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Interactive dialog for post-turn open points: answer an open question,
 * keep a decision Panos made without you, change it, or leave items open.
 */

import { escapeTerminalControls } from "../../core/terminal-controls.js";
import type { OpenPointItem, OpenPointsEntry } from "../../domains/session/entries.js";
import { formatOpenPointsCounts, openPointsCounts } from "../../domains/session/open-points.js";
import { type Component, Input, matchesKey, type OverlayHandle, type TUI, wrapTextWithAnsi } from "../../engine/tui.js";
import { backOutOneLayer, type EscapeLayers, escapeHintEntry } from "../escape-layers.js";
import {
	fitHintEntries,
	fitRow,
	type HintEntry,
	selectionLabel,
	selectionMark,
	showPancodeOverlayFrame,
	windowRows,
} from "../overlay-frame.js";
import { emptyState, GLYPH, pancodeTheme, positionRow, rule } from "../theme/index.js";

const DEFAULT_WIDTH = 88;

export interface OpenPointTarget {
	readonly entry: OpenPointsEntry;
	readonly item: OpenPointItem;
}

export interface OpenPointsOverlayOptions {
	onAnswer: (target: OpenPointTarget, answer: string) => void;
	onKeep: (target: OpenPointTarget) => void;
	onChange: (target: OpenPointTarget, replacement: string) => void;
	onClose: () => void;
	requestRender?: () => void;
}

function flattenTargets(entries: ReadonlyArray<OpenPointsEntry>): OpenPointTarget[] {
	return entries.flatMap((entry) => entry.items.map((item) => ({ entry, item })));
}

class OpenPointsOverlayBody implements Component {
	private selectedIndex = 0;
	private editInput: Input | null = null;
	private editMode: "answer" | "change" | null = null;
	private editTarget: OpenPointTarget | null = null;
	private status: { kind: "ok" | "warning"; text: string } | null = null;

	constructor(
		private readonly getEntries: () => ReadonlyArray<OpenPointsEntry>,
		private readonly options: OpenPointsOverlayOptions,
	) {
		const rows = flattenTargets(this.readEntries());
		const firstOpen = rows.findIndex((row) => row.item.status === "open");
		if (firstOpen >= 0) this.selectedIndex = firstOpen;
	}

	private readEntries(): ReadonlyArray<OpenPointsEntry> {
		try {
			return this.getEntries();
		} catch (error) {
			this.status = { kind: "warning", text: error instanceof Error ? error.message : String(error) };
			return [];
		}
	}

	title(): string {
		const counts = openPointsCounts(this.readEntries());
		const summary = formatOpenPointsCounts(counts);
		return summary ? `Open points ${GLYPH.sep} ${summary}` : "Open points";
	}

	private escapeLayers(): EscapeLayers {
		return [
			this.editInput !== null && {
				verb: "back",
				back: () => {
					this.editInput = null;
					this.editMode = null;
					this.editTarget = null;
					this.status = null;
				},
			},
			{ verb: "close", back: () => this.options.onClose() },
		];
	}

	private railEntries(): HintEntry[] {
		const esc = escapeHintEntry(this.escapeLayers()) ?? { key: "Esc", verb: "close" };
		if (this.editInput !== null) return [{ key: "Enter", verb: "confirm", critical: true }, esc];
		const rows = flattenTargets(this.readEntries());
		const selected = rows[this.selectedIndex];
		if (selected === undefined) return [esc];
		const nav = rows.length > 1 ? [{ key: GLYPH.upDown, verb: "select" }] : [];
		if (selected.item.kind === "question") {
			return [...nav, { key: "a / Enter", verb: "answer" }, esc];
		}
		return [...nav, { key: "k", verb: "keep" }, { key: "c", verb: "change" }, esc];
	}

	footerHint(innerWidth: number): string {
		return fitHintEntries(this.railEntries(), Math.max(1, innerWidth - 3));
	}

	private advanceToNextOpen(rows: ReadonlyArray<OpenPointTarget>): void {
		const next = rows.findIndex((row, index) => index > this.selectedIndex && row.item.status === "open");
		if (next >= 0) {
			this.selectedIndex = next;
			return;
		}
		const any = rows.findIndex((row) => row.item.status === "open");
		if (any >= 0) this.selectedIndex = any;
	}

	private openInput(target: OpenPointTarget, mode: "answer" | "change"): void {
		const input = new Input();
		input.setValue(target.item.resolution ?? "");
		input.onSubmit = (raw) => {
			const text = raw.trim();
			if (text.length === 0) {
				this.status = { kind: "warning", text: "Type a response first, or press Esc to go back." };
				this.options.requestRender?.();
				return;
			}
			try {
				if (mode === "answer") this.options.onAnswer(target, text);
				else this.options.onChange(target, text);
				this.editInput = null;
				this.editMode = null;
				this.editTarget = null;
				this.status = {
					kind: "ok",
					text: mode === "answer" ? "Answer recorded on decision board." : "Changed decision recorded on decision board.",
				};
				this.advanceToNextOpen(flattenTargets(this.readEntries()));
			} catch (error) {
				this.status = { kind: "warning", text: error instanceof Error ? error.message : String(error) };
			}
			this.options.requestRender?.();
		};
		input.onEscape = () => {
			this.editInput = null;
			this.editMode = null;
			this.editTarget = null;
			this.status = null;
			this.options.requestRender?.();
		};
		this.editInput = input;
		this.editMode = mode;
		this.editTarget = target;
		this.status = null;
		this.options.requestRender?.();
	}

	handleInput(data: string): void {
		if (this.editInput !== null) {
			this.editInput.handleInput(data);
			this.options.requestRender?.();
			return;
		}
		if (matchesKey(data, "escape")) {
			backOutOneLayer(this.escapeLayers());
			this.options.requestRender?.();
			return;
		}
		const rows = flattenTargets(this.readEntries());
		if (rows.length === 0) return;
		if (this.selectedIndex >= rows.length) this.selectedIndex = rows.length - 1;
		if (matchesKey(data, "up")) {
			this.selectedIndex = this.selectedIndex > 0 ? this.selectedIndex - 1 : rows.length - 1;
			this.status = null;
			this.options.requestRender?.();
			return;
		}
		if (matchesKey(data, "down")) {
			this.selectedIndex = (this.selectedIndex + 1) % rows.length;
			this.status = null;
			this.options.requestRender?.();
			return;
		}
		const selected = rows[this.selectedIndex];
		if (selected === undefined) return;
		if (selected.item.kind === "question") {
			if (matchesKey(data, "return") || matchesKey(data, "a")) {
				this.openInput(selected, "answer");
			}
			return;
		}
		if (matchesKey(data, "k")) {
			try {
				this.options.onKeep(selected);
				this.status = { kind: "ok", text: "Decision kept and confirmed on decision board." };
				this.advanceToNextOpen(flattenTargets(this.readEntries()));
			} catch (error) {
				this.status = { kind: "warning", text: error instanceof Error ? error.message : String(error) };
			}
			this.options.requestRender?.();
			return;
		}
		if (matchesKey(data, "c") || matchesKey(data, "return")) {
			this.openInput(selected, "change");
		}
	}

	render(width: number): string[] {
		const theme = pancodeTheme();
		const inner = Math.max(24, width || DEFAULT_WIDTH);
		const rows = flattenTargets(this.readEntries());
		if (rows.length === 0) {
			return emptyState(theme, "No open questions or unconfirmed decisions on this branch.", inner);
		}
		if (this.selectedIndex >= rows.length) this.selectedIndex = rows.length - 1;
		const lines: string[] = [];
		const counts = openPointsCounts(this.readEntries());
		const statusLabel = formatOpenPointsCounts(counts) ?? "All points confirmed";
		lines.push(
			positionRow(
				theme,
				{
					start: this.selectedIndex + 1,
					end: this.selectedIndex + 1,
					total: rows.length,
					unit: "points",
					keys: [statusLabel],
				},
				inner,
			),
		);
		lines.push(rule(theme, inner));

		const blocks = rows.map((row, index) => {
			const selected = index === this.selectedIndex;
			const { item } = row;
			const isOpen = item.status === "open";
			const glyph = isOpen ? theme.fg("warning", GLYPH.warn) : theme.fg("success", GLYPH.ok);
			const kindTag = theme.fg("annotation", item.kind === "question" ? "[question]" : "[decision]");
			const summaryText = escapeTerminalControls(item.summary);
			const summary = selected ? selectionLabel(true, summaryText) : summaryText;
			const badge = isOpen ? theme.fg("warning", "[open]") : theme.fg("success", `[${item.status}]`);
			const itemLines = [fitRow(`${selectionMark(selected)} ${glyph} ${kindTag} ${summary} ${badge}`, inner)];
			if (selected) {
				const indent = "    ";
				const room = Math.max(12, inner - indent.length);
				const quote = escapeTerminalControls(item.quote);
				for (const wrapped of wrapTextWithAnsi(theme.fg("annotation", `quote: "${quote}"`), room)) {
					itemLines.push(fitRow(`${indent}${wrapped}`, inner));
				}
				if (item.kind === "decision" && item.value) {
					itemLines.push(
						fitRow(`${indent}${theme.fg("fieldName", "chosen:")} ${escapeTerminalControls(item.value)}`, inner),
					);
				}
				if (item.options && item.options.length > 0) {
					itemLines.push(
						fitRow(
							`${indent}${theme.fg("fieldName", "options:")} ${escapeTerminalControls(item.options.join(` ${GLYPH.sep} `))}`,
							inner,
						),
					);
				}
				if (item.resolution) {
					itemLines.push(
						fitRow(`${indent}${theme.fg("success", "confirmed:")} ${escapeTerminalControls(item.resolution)}`, inner),
					);
				}
			}
			return itemLines;
		});

		const flat: string[] = [];
		let selectedStart = 0;
		for (let i = 0; i < blocks.length; i += 1) {
			if (i === this.selectedIndex) selectedStart = flat.length;
			flat.push(...(blocks[i] as string[]));
		}
		const maxListRows = 16;
		const visible = windowRows(flat, selectedStart, maxListRows);
		lines.push(...visible.window);

		if (this.editInput !== null && this.editTarget !== null) {
			lines.push(rule(theme, inner));
			const prompt =
				this.editMode === "answer"
					? `Answer for: ${escapeTerminalControls(this.editTarget.item.summary)}`
					: `Change decision (${escapeTerminalControls(this.editTarget.item.value ?? this.editTarget.item.summary)}):`;
			lines.push(fitRow(theme.fg("fieldName", prompt), inner));
			for (const row of this.editInput.render(inner)) lines.push(fitRow(row, inner));
		}

		if (this.status !== null) {
			lines.push(rule(theme, inner));
			const tone = this.status.kind === "ok" ? "success" : "warning";
			lines.push(fitRow(theme.fg(tone, this.status.text), inner));
		}
		return lines;
	}

	invalidate(): void {
		this.editInput?.invalidate();
	}
}

/** Mount the post-turn open-points review dialog. */
export function openOpenPointsOverlay(
	tui: TUI,
	getEntries: () => ReadonlyArray<OpenPointsEntry>,
	options: OpenPointsOverlayOptions,
): OverlayHandle {
	const body = new OpenPointsOverlayBody(getEntries, {
		...options,
		requestRender: options.requestRender ?? (() => tui.requestRender()),
	});
	return showPancodeOverlayFrame(tui, body, {
		markerId: "open-points",
		size: "half",
		title: () => body.title(),
		footerHint: (innerWidth) => body.footerHint(innerWidth),
	});
}
