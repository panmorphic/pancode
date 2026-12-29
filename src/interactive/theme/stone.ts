// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The footer's drawing: PanCode's mark pulled wide over three rows. Work fills from the left, context from the right,
 * and the amber point between them is the operator: lit on their turn, dim while PanCode works, open for a decision.
 *
 * `drawStone` is pure. It takes facts, the width and the colours, and holds the forms and cuts each width gets.
 */

import { asciiOnly, type ColorDepth, screenReaderMode } from "../../core/terminal-preferences.js";
import { rgbXterm, sgrFor } from "../../core/theme-sgr.js";
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "../../engine/tui.js";
import { GLYPH } from "./glyphs.js";
import { CHROME_LIGHT, STONE_TONES } from "./tokens.js";

export type Ink = readonly [number, number, number];
/** Words in one ink; the third part is bold. */
export type Run = readonly [text: string, ink: Ink | "error", bold?: boolean];

/** From this width on the words stand in their long forms. */
const WIDE = 118;
/** From this width on Detailed says over what it counted. */
const ROOMY = 100;
/** Where the light on the finished part stands still. */
const STILL = 0.9;
/** A notice cut shorter than this says nothing. */
const LEAST_NOTICE = 16;
/** Nor does what is asked, cut shorter than this. */
const LEAST_ASKED = 8;

export interface StoneColours {
	readonly light: boolean;
	/** Painted where nothing is drawn; null leaves the terminal's own ground. */
	readonly ground: Ink | null;
	readonly depth: ColorDepth;
	/** False where the terminal cannot show the shape: the words then stand alone. */
	readonly shape: boolean;
}

/** Who wants what, and the keys that answer right now. */
export interface StoneAsk {
	readonly who: string;
	/** `wants to push the branch`, which follows the name. */
	readonly wants: string;
	/** `push the branch?`, for a narrow footer. */
	readonly brief: string;
	readonly keys: ReadonlyArray<{ readonly key: string; readonly long: string; readonly short: string }>;
}

/** Enter and Esc with one word each; `enter` is null while Enter does nothing. */
export function decisionKeys(enter: string | null, esc: string): StoneAsk["keys"] {
	const says = (key: string, word: string) => ({ key, long: word, short: word });
	return [...(enter === null ? [] : [says(GLYPH.enterKey, enter)]), says("Esc", esc)];
}

export interface StoneFacts {
	readonly tasks: { readonly done: number; readonly total: number } | null;
	/** Stands in the place of the tasks' words while it lasts, in its longest form that fits. */
	readonly notice: { readonly forms: readonly string[]; readonly alarm: boolean } | null;
	/** Workers, shells and loops running, on the operator's turn too. */
	readonly running: number;
	/** The time of the turn at work; null on the operator's turn. */
	readonly clock: string | null;
	/** A decision the operator owes, which opens the point. */
	readonly ask: StoneAsk | null;
	/** The model's names, the longest first. */
	readonly model: readonly string[];
	readonly level: string;
	readonly autonomy: string;
	/** Set at yolo; `limit` names the cap that is nearly used up, `exposed` is `no sandbox` or `UNCONFINED` there. */
	readonly yolo: { readonly limit: string | null; readonly exposed: string | null } | null;
	/** Share of the context window in use; null while nobody knows. */
	readonly used: number | null;
	/** What the first and the last row say in Detailed, at their left and right ends; null leaves them empty. */
	readonly rows: {
		readonly runs: readonly [name: string, time: string];
		readonly spent: string;
		readonly route: string;
		readonly context: string;
	} | null;
}

type Tones = (typeof STONE_TONES)["dark"];

/** Without the shape nothing lights the ground under the dark words, so they take the ink of the others. */
export function tonesOn({ light, shape }: StoneColours): Tones {
	const k = light ? STONE_TONES.light : STONE_TONES.dark;
	return shape ? k : { ...k, dark: k.ink };
}

export function mixInk(from: Ink, to: Ink, share: number): Ink {
	const t = Math.max(0, Math.min(1, share));
	const at = (i: 0 | 1 | 2) => Math.round(from[i] + (to[i] - from[i]) * t);
	return [at(0), at(1), at(2)];
}

/** Behind dark lettering, soften the amber towards a light neutral rather than darkening the words' ground. */
export function pointGround(k: Tones, light: boolean, lettered: boolean): Ink {
	return lettered && !light ? mixInk(k.mid, k.ink, 0.4) : k.ground;
}

interface Cell {
	sign: string;
	ink: Run[1] | null;
	ground: Ink | null;
	bold: boolean;
}

/** Bits 1, 2, 4 and 8 are the upper left, upper right, lower left and lower right quarter. */
const QUADRANTS = " ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█";
const QUARTERS = [
	[0.25, 0.25],
	[0.75, 0.25],
	[0.25, 0.75],
	[0.75, 0.75],
] as const;
const graphemes = new Intl.Segmenter();

/** Cells to draw on: shapes in quarter cells first, then words that keep the ground they land on. */
export class Sheet {
	private readonly rows: Cell[][];

	constructor(
		private readonly cols: number,
		rows: number,
		private readonly colours: StoneColours,
	) {
		this.rows = Array.from({ length: rows }, () =>
			Array.from({ length: cols }, () => ({ sign: " ", ink: null, ground: colours.ground, bold: false })),
		);
	}

	groundAt(x: number, y: number): Ink | null {
		return this.rows[y]?.[x]?.ground ?? null;
	}

	/** `where` names the piece under a point, null for none; `tone` colours a piece in one cell. Rows `from` up to `to`. */
	shape<Piece extends string>(
		where: (x: number, y: number) => Piece | null,
		tone: (piece: Piece, x: number, y: number) => Ink,
		from = 0,
		to = this.rows.length,
	): void {
		if (!this.colours.shape) return;
		for (let y = from; y < to; y++) {
			for (const [x, cell] of (this.rows[y] ?? []).entries()) {
				const under = QUARTERS.map(([dx, dy]) => where(x + dx, y + dy));
				const count = (piece: Piece | null) => under.filter((other) => other === piece).length;
				// A cell holds two colours, so the two pieces that cover most of it.
				const [most = null, next = null] = [...new Set(under)].sort((a, b) => count(b) - count(a));
				const piece = most ?? next;
				if (piece === null) continue;
				if (count(piece) === 4) {
					cell.ground = tone(piece, x, y);
					continue;
				}
				cell.sign = QUADRANTS[under.reduce((bits, other, i) => bits + (other === piece ? 1 << i : 0), 0)] ?? " ";
				cell.ink = tone(piece, x, y);
				if (most !== null && next !== null) cell.ground = tone(next, x, y);
			}
		}
	}

	words(from: number, y: number, runs: readonly Run[]): void {
		let x = Math.round(from);
		for (const [text, ink, bold = false] of runs) {
			for (const { segment } of graphemes.segment(text)) {
				const width = visibleWidth(segment);
				const cell = this.rows[y]?.[x];
				if (width > 0 && cell && x + width <= this.cols) {
					Object.assign(cell, { sign: segment, ink, bold });
					const second = width === 2 ? this.rows[y]?.[x + 1] : undefined;
					if (second) second.sign = "";
				}
				x += width;
			}
		}
	}

	/** Only the strokes carry red. Compact keeps the two sloping sides beside the word. */
	outline(middle: number, half: number): void {
		if (screenReaderMode()) return;
		const ascii = asciiOnly();
		const last = this.rows.length - 1;
		for (let y = 0; y <= last; y++) {
			const radius = half - y;
			this.words(middle - radius, y, [[ascii ? "\\" : "╲", "error"]]);
			this.words(middle + radius - 1, y, [[ascii ? "/" : "╱", "error"]]);
			if (y === 0 || y === last) this.words(middle - radius + 1, y, [[GLYPH.rule.repeat(2 * radius - 2), "error"]]);
		}
	}

	lines(): string[] {
		const { depth, light } = this.colours;
		const edge = sgrFor({ fg: "error" }, depth, light ? "light" : "dark").open;
		const part = (plane: 38 | 48, ink: Run[1] | null): string => {
			if (ink === null || depth === "none") return "";
			if (ink === "error") return `;${edge}`;
			if (depth === "16") return "";
			return depth === "truecolor" ? `;${plane};2;${ink.join(";")}` : `;${plane};5;${rgbXterm(ink)}`;
		};
		return this.rows.map((row) => {
			let line = "";
			let last = "";
			for (const { sign, ink, ground, bold } of row) {
				if (sign === "") continue;
				const paint = `\u001b[0${bold ? ";1" : ""}${part(38, sign === " " ? null : ink)}${part(48, ground)}m`;
				line += paint === last ? sign : paint + sign;
				last = paint;
			}
			return `${line}\u001b[0m`;
		});
	}
}

export const wide = (runs: readonly Run[]): number => runs.reduce((sum, [text]) => sum + visibleWidth(text), 0);
export const cut = (text: string, room: number): string =>
	room < 1 ? "" : stripTerminalSequences(truncateToWidth(text, room, GLYPH.ellipsis, false)).trimEnd();
/** The first form that fits. */
export const fitting = (forms: ReadonlyArray<readonly Run[]>, room: number): readonly Run[] =>
	forms.find((form) => wide(form) <= room) ?? [];

/** A notice in its longest form that fits, or its shortest one cut. */
export function noticeRuns(
	{ forms, alarm }: NonNullable<StoneFacts["notice"]>,
	room: number,
	k: Tones,
): readonly Run[] {
	const says = (text: string): Run[] => [[text, alarm ? k.hot : k.ink, alarm]];
	const form = fitting(forms.map(says), room);
	return form.length > 0 || room < LEAST_NOTICE ? form : says(cut(forms.at(-1) ?? "", room));
}

/** The three rows. `glint` is where the light stands on the finished part, 0 at its left end and 1 at its right. */
export function drawStone(facts: StoneFacts, cols: number, colours: StoneColours, glint = STILL): string[] {
	const k = tonesOn(colours);
	const sheet = new Sheet(cols, 3, colours);
	const { ask, yolo, clock, tasks } = facts;
	const name = facts.model.at(-1) ?? "";
	const small = cols < WIDE;
	const busy = clock !== null && ask === null;
	const middle = yolo ? Math.floor(cols / 2) : cols / 2;
	const left = 1;
	const right = cols - 1;
	const side = middle - 5;

	let turn: Run = clock === null && ask === null ? ["Your turn", k.amber, true] : [clock ?? "", k.ink, true];
	let percent = facts.used === null ? "" : `${Math.round(facts.used * 100)}%`;

	const exposed = yolo?.exposed ?? "";
	let said: Run[] = yolo ? [["YOLO", k.ink, true]] : [];
	if (ask !== null) {
		let keys = small
			? ask.keys.map(({ key, short }) => `  ${key} ${short}`).join("")
			: ` ${ask.keys.map(({ key, long }) => `   ${key} ${long}`).join("")}`;
		// The point never reaches what stands beside it, so the words between the name and the keys give way.
		const roomBeside = (words: string): number =>
			2 * Math.floor(middle - Math.max(wide([turn]), visibleWidth(words)) - (yolo ? 8 : 10)) - visibleWidth(keys);
		const prefix = yolo ? "YOLO " : "";
		if (yolo && roomBeside(exposed + percent) < visibleWidth(prefix + ask.who)) percent = "";
		// On a narrow split the keys move left rather than cutting the mode or its sandbox warning.
		if (yolo && roomBeside(exposed) < prefix.length + Math.min(6, visibleWidth(ask.who))) {
			turn = [keys.trim(), k.ink, true];
			keys = "";
		}
		const room = roomBeside(yolo ? exposed + percent : percent + (small ? "" : name)) - prefix.length;
		const terse = yolo && room < visibleWidth(ask.who) + 2 + LEAST_ASKED;
		const what = terse ? "" : small ? ask.brief : ask.wants;
		const who = cut(ask.who, what === "" ? room : Math.floor(room / 2));
		const link = what === "" ? "" : small ? ": " : " ";
		const told = cut(what, room - visibleWidth(who + link));
		// A few letters of it say nothing; the card above has it whole.
		const asks = told !== what && visibleWidth(told) < LEAST_ASKED;
		const ink = yolo ? k.ink : k.dark;
		said = [
			[(prefix + who).trimEnd() + (asks ? "" : link), ink, true],
			[asks ? " asks" : told, ink],
			[keys, ink, true],
		];
	}
	/** Half the width of the point at its top. */
	const open = Math.ceil(wide(said) / 2) + (ask && !yolo ? 5 : 3);
	const done = ask === null && tasks !== null && tasks.total > 0 ? (tasks.done / tasks.total) * side : 0;
	const used = facts.used === null ? 0 : Math.min(side, Math.max(6, facts.used * side));

	const where = (x: number, y: number) => {
		const off = x - middle;
		const half = open - y;
		if (Math.abs(off) < half) return yolo ? null : "you";
		const corner = (x < left + 0.5 || x > right - 0.5) && (y < 0.5 || y > 2.5);
		if (Math.abs(off) < half + 1 || x < left || x > right || corner) return null;
		if (off < 0) return done > 0 && x < left + done + y - 1.5 ? "done" : "work";
		return used > 0 && x > right - used + 1.5 - y ? "used" : "free";
	};
	const deep = colours.light ? 0.2 : 0.13;
	const lit = colours.light ? 0.62 : 0.44;
	const wash = (ink: Ink, strength: number) => mixInk(k.ground, ink, strength * CHROME_LIGHT);
	const point = pointGround(k, colours.light, ask !== null);
	sheet.shape(where, (piece, x, y) => {
		const near = 0.08 * (1 - Math.min(1, Math.abs(x - middle) / middle));
		if (piece === "you")
			return busy
				? wash(k.youTop, colours.light ? 0.24 : 0.17)
				: mixInk(point, mixInk(k.youTop, k.youFoot, y / 2.5), CHROME_LIGHT);
		if (piece === "work") return wash(k.work, deep + near);
		if (piece === "done") return wash(k.work, lit + 0.16 * Math.exp(-(((x - y - left) / done - glint) ** 2) * 30));
		// The last row ends just short of the foot tone, as the first drawing of it did.
		return wash(mixInk(k.contextTop, k.contextFoot, Math.min(0.9999, y / 2)), piece === "used" ? lit : deep + near);
	});
	if (yolo) sheet.outline(middle, open);

	const { rows } = facts;
	if (rows !== null && ask === null) {
		const room = Math.floor(middle) - open - 4;
		const soft = mixInk(k.mid, k.ink, 0.65);
		const [name, time] = rows.runs;
		const took = time && `  ${time}`;
		const spent = rows.spent && cols >= ROOMY ? `${rows.spent} this session` : rows.spent;
		sheet.words(3, 0, [[cut(name, room - visibleWidth(took)) + took, k.ink]]);
		sheet.words(3, 2, [[cut(spent, room), soft]]);
		for (const [y, words] of [[0, rows.route] as const, [2, rows.context] as const]) {
			const said = cut(words, room);
			sheet.words(right - 2 - visibleWidth(said), y, [[said, soft]]);
		}
	}

	const word = (runs: readonly Run[], from: number) => sheet.words(from, 1, runs);
	word(said, Math.round(middle - wide(said) / 2));

	const near = middle - open - 2;
	const far = middle + open + 2;
	const rightRoom = cols - 3 - Math.round(far);
	if (exposed && visibleWidth(exposed + percent) > rightRoom) percent = "";
	const percentAt = right - 1.5 - visibleWidth(percent);
	const span = Math.round(percentAt) - 1 - Math.round(far);
	const limit = yolo?.limit ?? "";
	const warnings = [exposed, limit].filter(Boolean).join("  ");
	const crowded = visibleWidth(warnings) > span;
	const notice = facts.notice ?? (crowded && limit ? { forms: [limit], alarm: true } : null);
	const counted: Run = [`${tasks?.done} of ${tasks?.total}`, k.ink, true];
	const ends: Run[][] =
		tasks !== null && ask === null ? [[counted, [small ? " done" : " tasks done", k.ink]], [counted]] : [];
	const shortest = notice?.forms.at(-1) ?? "";
	// The count of what runs is the first to give way, to the question and to a notice.
	const count = `${facts.running} running${turn[0] && "  "}`;
	const free = near - 3 - wide([turn]) - (shortest ? visibleWidth(shortest) + 2 : 0);
	const counts = facts.running > 0 && visibleWidth(count) <= free;
	const beside: Run[] = [[counts ? count : "", k.ink], turn];
	let room = near - wide(beside) - 2 - 3;
	// The lit point says whose turn it is, so its words make room for a notice; the clock does where nothing else helps.
	if (ask === null && visibleWidth(shortest) > room && (clock === null || room < LEAST_NOTICE)) room = near - 3;
	else word(beside, near - wide(beside));
	word(notice ? noticeRuns(notice, room, k) : fitting(ends, room), 3);

	const rest = (...parts: string[]): string => {
		const words = parts.filter(Boolean).join(", ");
		return words === "" ? "" : ` ${words}`;
	};
	const each = (form: (model: string) => Run[]): Run[][] => facts.model.map(form);
	/** Every name in full, then the last one cut, as long as `least` cells of it stay. */
	const names = (room: number, least: number): string[] => {
		const short = cut(name, room);
		return [...facts.model, ...(visibleWidth(short) >= least ? [short] : [])];
	};
	const named = (tail: string, least: number): Run[][] =>
		names(span - visibleWidth(tail), least).map((model) => [
			[model, k.ink, true],
			[tail, k.mid],
		]);
	if (yolo) {
		const warning = crowded ? exposed : warnings;
		const gap = warning ? "  " : "";
		const room = span - visibleWidth(warning + gap);
		const model = names(room, 4).find((form) => visibleWidth(form) <= room);
		word([[warning + (model ? gap + model : ""), k.ink, true]], far);
	} else {
		const forms: Run[][] =
			ask !== null
				? small
					? []
					: each((model) => [[model, k.ink, true]])
				: [...named(rest(facts.level, facts.autonomy), 8), ...named(rest(facts.autonomy), 4), ...named("", 1)];
		word(fitting(forms, span), far);
	}
	word([[percent, k.ink, true]], percentAt);
	return sheet.lines();
}
