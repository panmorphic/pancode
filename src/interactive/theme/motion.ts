// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Theme-scoped OKLCH motion painters.
 *
 * Every SGR color emitted for motion lives here under `src/interactive/theme/`, reading its
 * endpoints dynamically from `roleRgb(theme, role)` so `adaptPalette` contrast solutions and
 * unknown-background host-ink fallbacks apply automatically. Static fallbacks return plain
 * semantic tokens whenever motion is disabled, color depth is 16/none/NO_COLOR, or the terminal
 * background is unknown.
 */

import type { Color } from "../../engine/tui.js";
import {
	colorToOklch,
	mixColors,
	oklchColor,
	rgbColor,
	stripTerminalSequences,
	styleText,
	visibleWidth,
} from "../../engine/tui.js";
import { easePancode, tuiMotionAllowed } from "../motion.js";
import type { PaintMods, PancodeTheme, PancodeToken } from "./tokens.js";
import { roleRgb } from "./tokens.js";

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
// Guard RTL / Arabic / Hebrew text so per-grapheme ANSI wraps never disrupt terminal bidi shaping.
const RTL_OR_ARABIC = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/u;

/** True when `theme` can paint 24-bit OKLCH motion ramps (truecolor + known terminal background). */
export function hasTruecolorMotionPalette(theme: PancodeTheme): boolean {
	return theme.truecolor && roleRgb(theme, "wordmark") !== null;
}

function roleColor(theme: PancodeTheme, role: PancodeToken): Color | null {
	if (!theme.truecolor) return null;
	const rgb = roleRgb(theme, role);
	return rgb === null ? null : rgbColor(rgb[0], rgb[1], rgb[2]);
}

/**
 * Perceptual OKLab (Cartesian) interpolation between a neutral/base ink and a chromatic brand accent.
 * Avoids the yellow-green hue detour that polar OKLCH takes when leaving a warm-ivory neutral (`#d6d2c7`).
 */
function mixOklab(from: Color, to: Color, t: number): Color {
	const clamped = Math.max(0, Math.min(1, t));
	if (clamped <= 0) return from;
	if (clamped >= 1) return to;
	const a = colorToOklch(from);
	const b = colorToOklch(to);
	const aRad = (a.h * Math.PI) / 180;
	const bRad = (b.h * Math.PI) / 180;
	const ma = a.c * Math.cos(aRad) * (1 - clamped) + b.c * Math.cos(bRad) * clamped;
	const mb = a.c * Math.sin(aRad) * (1 - clamped) + b.c * Math.sin(bRad) * clamped;
	return oklchColor(a.l + (b.l - a.l) * clamped, Math.hypot(ma, mb), (Math.atan2(mb, ma) * 180) / Math.PI);
}

/**
 * Three-facet cool PanCode brand-spectrum shimmer (Brand Emerald -> OKLCH Teal bridge -> Brand Azure)
 * sweeping at constant font weight across a short active status phrase.
 *
 * Strips any terminal sequences before grapheme segmentation so truncated inputs never leak raw
 * SGR fragments, and advances by cumulative cell width for uniform visual travel. Never toggles
 * bold per character and never adds warm amber to healthy working states.
 */
export function paintBrandShimmer(
	theme: PancodeTheme,
	text: string,
	phase: number,
	baseRole: PancodeToken = "fieldValue",
): string {
	const plain = stripTerminalSequences(text);
	if (plain.length === 0) return "";
	if (!tuiMotionAllowed() || !theme.truecolor || RTL_OR_ARABIC.test(plain)) return theme.fg(baseRole, plain);
	const base = roleColor(theme, baseRole);
	const pan = roleColor(theme, "wordmark");
	const code = roleColor(theme, "wordmarkCode");
	if (base === null || pan === null || code === null) return theme.fg(baseRole, plain);

	const graphemes = Array.from(GRAPHEME_SEGMENTER.segment(plain), ({ segment }) => ({
		segment,
		width: Math.max(0, visibleWidth(segment)),
	}));
	let totalCells = 0;
	for (const entry of graphemes) totalCells += entry.width;
	const halfBand = 7.5;
	const pad = 7.5;
	const normalized = ((phase % 1) + 1) % 1;
	const head = normalized * (totalCells + pad * 2) - pad;
	let cursor = 0;
	let out = "";
	for (const { segment, width } of graphemes) {
		const center = cursor + width * 0.5;
		cursor += width;
		const distance = Math.abs(center - head);
		if (distance > halfBand) {
			out += styleText(segment, { fg: base }, "truecolor");
			continue;
		}
		const envelope = 0.5 * (1 + Math.cos((Math.PI * distance) / halfBand));
		const spectrumPos = (head - center + halfBand) / (halfBand * 2);
		const accent = mixColors(pan, code, spectrumPos, "oklch");
		const mixed = mixOklab(base, accent, envelope);
		out += styleText(segment, { fg: mixed }, "truecolor");
	}
	return out;
}

/**
 * One-shot perceptual OKLab transition between two semantic roles using PanCode's easing curve.
 * Settles identically to `theme.style(toRole, text, mods)` once `progress >= 1` or when static.
 */
export function paintRoleTransition(
	theme: PancodeTheme,
	text: string,
	fromRole: PancodeToken,
	toRole: PancodeToken,
	progress: number,
	mods: Omit<PaintMods, "fg"> = {},
): string {
	if (text.length === 0) return "";
	const clamped = Math.max(0, Math.min(1, progress));
	if (!tuiMotionAllowed() || !theme.truecolor || clamped >= 1 || fromRole === toRole) {
		return theme.style(toRole, text, mods);
	}
	const from = roleColor(theme, fromRole);
	const to = roleColor(theme, toRole);
	if (from === null || to === null) return theme.style(toRole, text, mods);
	if (clamped <= 0) return theme.style(fromRole, text, mods);
	const mixed = mixOklab(from, to, easePancode(clamped));
	return styleText(
		text,
		{
			fg: mixed,
			...(mods.bold === true ? { bold: true } : {}),
			...(mods.italic === true ? { italic: true } : {}),
			...(mods.underline === true ? { underline: true } : {}),
			...(mods.dim === true ? { dim: true } : {}),
			...(mods.inverse === true ? { inverse: true } : {}),
		},
		"truecolor",
	);
}
