// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { type ConversationLine, readConversation } from "../domains/session/find.js";
import { findAltScreenSearchMatches, sliceByColumn, stripTerminalSequences } from "../engine/tui.js";
import type { ConversationSelection } from "../lib/panterm/file-view.js";
import { renderEntryLines } from "./chat-entry-rows.js";
import { OSC133_PROMPT_START } from "./chat-ink.js";
import { pancodeTheme, transcriptSearchTheme } from "./theme/index.js";
import { transcriptDetail } from "./transcript-detail.js";

interface Match {
	turn: string;
	occurrence: number;
	row: number;
}

/** The pane and the terminal picker share the same redacted transcript, scroll position and hit navigation. */
export class ConversationView {
	private width = 0;
	private rows: string[] = [];
	private matches: Match[] = [];
	private current = 0;
	private top = 0;
	private height = 1;

	private constructor(
		private selection: ConversationSelection,
		private lines: ConversationLine[],
	) {}

	static async open(selection: ConversationSelection, signal: AbortSignal) {
		const lines = await readConversation(selection, signal);
		if (!lines.some((line) => line.turn === selection.turn)) throw new Error("This turn is no longer available");
		return new ConversationView(selection, lines);
	}

	get location() {
		const match = this.matches[this.current];
		return match ? { ...this.selection, turn: match.turn, occurrence: match.occurrence } : this.selection;
	}

	get position() {
		return this.matches.length ? `${this.current + 1}/${this.matches.length}` : "";
	}

	private layout(width: number) {
		const target = this.location;
		const theme = pancodeTheme();
		const mark = transcriptSearchTheme(theme).searchCurrentMatchStyle;
		this.width = width;
		this.rows = [];
		this.matches = [];
		const detail = transcriptDetail("standard");
		for (const line of this.lines) {
			const wrapped = renderEntryLines(
				line.role === "user"
					? { role: "user", text: line.text, at: 0 }
					: {
							role: "assistant",
							pending: false,
							isError: false,
							segments: [{ kind: "text", text: line.text, finalized: true }],
						},
				width,
				0,
				true,
				false,
				false,
				detail,
				this.height,
			);
			const speaker = wrapped.shift()?.replace(OSC133_PROMPT_START, "");
			if (speaker) this.rows.push(speaker);
			const hits = findAltScreenSearchMatches(wrapped, target.text);
			for (const [occurrence, hit] of hits.entries()) {
				this.matches.push({ turn: line.turn, occurrence, row: this.rows.length + (hit.segments[0]?.row ?? 0) });
			}
			for (const hit of hits.reverse()) {
				for (const { row, startCol, endCol } of hit.segments.reverse()) {
					const text = wrapped[row] ?? "";
					wrapped[row] =
						sliceByColumn(text, 0, startCol) +
						mark(stripTerminalSequences(sliceByColumn(text, startCol, endCol - startCol))) +
						sliceByColumn(text, endCol, width);
				}
			}
			this.rows.push(...wrapped, "");
		}
		this.current = Math.max(
			0,
			this.matches.findIndex((m) => m.turn === target.turn && m.occurrence === (target.occurrence ?? 0)),
		);
		this.reveal();
	}

	private reveal() {
		this.top = (this.matches[this.current]?.row ?? 0) - Math.max(1, Math.floor(this.height / 3));
	}

	render(width: number, height: number) {
		this.height = Math.max(1, height);
		if (width !== this.width) this.layout(width);
		this.top = Math.max(0, Math.min(this.top, this.rows.length - this.height));
		return this.rows.slice(this.top, this.top + this.height);
	}

	input(key: string) {
		if ((key === "n" || key === "N" || key === "p") && this.matches.length) {
			this.current = (this.current + (key === "n" ? 1 : -1) + this.matches.length) % this.matches.length;
			this.reveal();
		} else if (key === "\x1b[A" || key === "k") this.top--;
		else if (key === "\x1b[B" || key === "j") this.top++;
		else if (key === "\x1b[5~") this.top -= this.height;
		else if (key === "\x1b[6~") this.top += this.height;
		else if (key.startsWith("\x1b[<64;")) this.top -= 3;
		else if (key.startsWith("\x1b[<65;")) this.top += 3;
	}
}
