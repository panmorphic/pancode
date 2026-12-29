// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { terminalBackground } from "../../core/terminal-background.js";
import { asciiOnly } from "../../core/terminal-preferences.js";
import { mixRgb } from "../../core/theme-contrast.js";
import { leadingCopyMark, rgbColor, styleText, visibleWidth } from "../../engine/tui.js";
import { GLYPH } from "./glyphs.js";
import { EMPTY_PROMPT_INK, type PancodeTheme, roleRgb, SGR_BOLD, SGR_RESET } from "./tokens.js";

type Paint = (text: string) => string;
/** Bound the colour changes on a wide terminal, including when a timer redraws. */
const RAMP_STEPS = 32;

/** The input box's three colours: its two rules, the mark before the text, and the words of an empty box. */
export interface BoxInk {
	readonly line: (text: string, start?: number, width?: number) => string;
	readonly mark: Paint;
	readonly dim: Paint;
}

export function boxInk(theme: PancodeTheme): BoxInk {
	const ground = terminalBackground();
	const mark: Paint = (text) => theme.style("composerRail", text, { bold: true });
	const pan = theme.truecolor ? roleRgb(theme, "wordmark") : null;
	const code = theme.truecolor ? roleRgb(theme, "wordmarkCode") : null;
	return {
		line(text, start = 0, width = text.length) {
			if (!pan || !code || !text) return mark(text);
			// Ease through teal like First light. The clock interrupts the rule without restarting the ramp.
			let out = SGR_BOLD;
			let previous = -1;
			for (let i = 0; i < text.length; i++) {
				const step = Math.round(((start + i) * RAMP_STEPS) / Math.max(1, width - 1));
				if (step !== previous) {
					const t = step / RAMP_STEPS;
					const rgb = mixRgb(pan, code, t * t * (3 - 2 * t));
					out += `\x1b[38;2;${rgb.join(";")}m`;
					previous = step;
				}
				out += text[i];
			}
			return out + SGR_RESET;
		},
		mark,
		dim: (text) =>
			theme.truecolor && ground !== null
				? styleText(text, { fg: rgbColor(...EMPTY_PROMPT_INK[ground]) }, "truecolor")
				: theme.fg("annotation", text),
	};
}

/** Resume the ramp at its physical column, even when words interrupt both ends of the rule. */
export function cutRule(line: BoxInk["line"], width: number, left: string, share = 1, tail = 0, right = ""): string {
	const { laneRule: heavy, meterHalf: stop, meterEmpty: thin } = GLYPH;
	const start = asciiOnly() ? heavy : "╺";
	const at = left ? 5 + visibleWidth(left) : 0;
	const cells = width - at - 1 - tail;
	if (cells < 1) return left && right ? cutRule(line, width, left) : line(heavy.repeat(width));
	const fill = share > 0 && share < 1 ? heavy.repeat(Math.round((cells - 1) * share)) + stop : "";
	const track = (left ? start : heavy) + fill.padEnd(cells + (right ? 0 : tail), share >= 1 ? heavy : thin);
	const lead = left ? `${line(heavy + heavy + stop, 0, width)} ${left} ` : "";
	if (!right) return lead + line(track, at, width);
	const end = start + heavy.repeat(tail - visibleWidth(right) - 4);
	return `${lead}${line(track + stop, at, width)} ${right} ${line(end, width - end.length, width)}`;
}

/** The input box: the first two cells of a row are free, and the mark stands in the first row's. */
export function drawBox(rows: readonly string[], width: number, ink: BoxInk, enter = "", right = ""): string[] {
	const rule = ink.line(GLYPH.laneRule.repeat(width));
	const left = enter && `${ink.mark(GLYPH.enterKey)} ${enter}`;
	const top = left || right ? cutRule(ink.line, width, left, 1, right ? visibleWidth(right) + 6 : 0, right) : rule;
	const [first = "", ...rest] = rows;
	const lead = leadingCopyMark(first)?.length ?? 0;
	return [top, `${first.slice(0, lead)}${ink.mark(GLYPH.user)} ${first.slice(lead + 2)}`, ...rest, rule];
}
