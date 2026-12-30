// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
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
import { CHROME_LIGHT, chatGround, STONE_INKS, STONE_TONES } from "./tokens.js";

export type Ink = readonly [number, number, number];
/** Words in one ink; the third part is bold. */
export type Run = readonly [text: string, ink: Ink | keyof typeof STONE_INKS, bold?: boolean];

/** From this width on the words stand in their long forms. */
const WIDE = 118;
/** From this width on Detailed says over what it counted. */
const ROOMY = 100;
/** Where the light on the finished part stands still. */
const STILL = 0.9;
/** The shortest useful description of a decision. */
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
	readonly inbox: number;
	/** Stands in the place of the tasks' words while it lasts, in its longest form that fits. */
	readonly notice: { readonly forms: readonly string[]; readonly alarm: boolean } | null;
	readonly activity: readonly string[];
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

type Tones = (typeof STONE_TONES)["dark"] & { readonly ground: Ink };

/** Without the shape nothing lights the ground under the dark words, so they take the ink of the others. */
export function tonesOn({ light, shape }: StoneColours): Tones {
	const k = light ? STONE_TONES.light : STONE_TONES.dark;
	return { ...k, ground: chatGround(light), dark: shape ? k.dark : k.ink };
}

export function mixInk(from: Ink, to: Ink, share: number): Ink {
	const t = Math.max(0, Math.min(1, share));
	return [
		Math.round(from[0] + (to[0] - from[0]) * t),
		Math.round(from[1] + (to[1] - from[1]) * t),
		Math.round(from[2] + (to[2] - from[2]) * t),
	];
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
				const a = where(x + 0.25, y + 0.25);
				const b = where(x + 0.75, y + 0.25);
				const c = where(x + 0.25, y + 0.75);
				const d = where(x + 0.75, y + 0.75);
				// Only cells on an edge need a count and a choice of glyph.
				if (a === b && a === c && a === d) {
					if (a !== null) cell.ground = tone(a, x, y);
					continue;
				}
				const under = [a, b, c, d];
				const count = (piece: Piece | null) => under.filter((other) => other === piece).length;
				// A cell holds two colours, so the two pieces that cover most of it.
				const [most = null, next = null] = [...new Set(under)].sort((a, b) => count(b) - count(a));
				const piece = most ?? next;
				if (piece === null) continue;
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
		const named = (ink: keyof typeof STONE_INKS) => sgrFor({ fg: STONE_INKS[ink] }, depth, light ? "light" : "dark").open;
		const inks = { error: named("error"), accent: named("accent") };
		const part = (plane: 38 | 48, ink: Run[1] | null): string => {
			if (ink === null || depth === "none") return "";
			if (typeof ink === "string") return `;${inks[ink]}`;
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
	return form.length > 0 || room < 1 ? form : says(cut(forms.at(-1) ?? "", room));
}

/** The activity starts at the left inset. The turn clock always ends against the cut. */
export function drawActivity(
	sheet: Sheet,
	facts: StoneFacts,
	k: Tones,
	room: number,
	before: StoneFacts["notice"] = null,
): void {
	const { activity, clock, running } = facts;
	const short = activity.at(-1) ?? "";
	const first = activity[0] ?? short;
	const time =
		clock && (before || room < visibleWidth(first) + clock.length + 2)
			? clock.replace(" min", "m").replaceAll(" ", "")
			: clock;
	const end = time && room >= time.length + 2 + Math.min(visibleWidth(short), 8) ? time : "";
	const available = room - (end ? end.length + 2 : 0);
	const noticeRoom = available - Math.min(visibleWidth(short), 14) - 2;
	const notice = before && noticeRoom > 0 ? noticeRuns(before, noticeRoom, k) : [];
	const indent = notice.length ? wide(notice) + 2 : 0;
	const space = available - indent;
	const label = activity.find((text) => visibleWidth(text) <= space) ?? cut(short, space);
	const count = `${running} running`;
	sheet.words(3, 1, notice);
	sheet.words(3 + indent, 1, [[label, !clock && !facts.ask ? mixInk(k.amber, k.ink, 0.6) : k.ink, true]]);
	if (end) sheet.words(3 + room - end.length, 1, [[end, k.ink, true]]);
	else if (running && !clock && space >= visibleWidth(label) + count.length + 2)
		sheet.words(3 + room - count.length, 1, [[count, k.ink]]);
}

/** Reserve the warning and model first. The inbox stands before the model, never shortening it. */
export function shoulder(
	{ model, inbox, level, autonomy, ask, yolo }: StoneFacts,
	k: Tones,
	room: number,
	warning: string,
	form: "open" | "closed" | "compact",
): Run[] {
	const runs: Run[] = warning ? [[`${warning}  `, k.ink, true]] : [];
	const space = room - wide(runs);
	const name = inbox > 0 && model.find((text) => visibleWidth(text) <= space);
	const inboxGap = name ? Math.min(5, space - visibleWidth(`${inbox} inbox${name}`)) : 0;
	if (inboxGap >= 2) runs.push([String(inbox), "accent", true], [` inbox${" ".repeat(inboxGap)}`, k.ink]);
	const free = room - wide(runs);
	const opened = form === "open";
	const tails: [string, number][] = [];
	if (opened && level) tails.push([` ${level}`, Infinity]);
	if (form === "closed" && !yolo && !ask) {
		if (level) tails.push([` ${[level, autonomy].filter(Boolean).join(", ")}`, 8]);
		if (autonomy) tails.push([` ${autonomy}`, 4]);
	}
	tails.push(["", opened ? 1 : yolo ? 4 : ask ? Infinity : 1]);
	for (const [tail, least] of tails) {
		const available = free - visibleWidth(tail);
		const full = model.find((text) => visibleWidth(text) <= available);
		if (inboxGap >= 2 && full !== name) continue;
		const text = full ?? cut(model.at(-1) ?? "", available);
		if (!full && visibleWidth(text) < least) continue;
		runs.push([text, k.ink, true], [tail, opened ? k.ink : k.mid]);
		return runs;
	}
	return warning ? [[warning, k.ink, true]] : [];
}

/** The three rows. `glint` is where the light stands on the finished part, 0 at its left end and 1 at its right. */
export function drawStone(
	facts: StoneFacts,
	cols: number,
	colours: StoneColours,
	glint = STILL,
	compact = false,
): string[] {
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

	let leftKeys = "";
	let percent = facts.used === null ? "" : `${Math.round(facts.used * 100)}%`;

	const exposed = yolo?.exposed ?? "";
	let said: Run[] = yolo ? [["YOLO", k.ink, true]] : [];
	if (ask !== null) {
		let keys = small
			? ask.keys.map(({ key, short }) => `  ${key} ${short}`).join("")
			: ` ${ask.keys.map(({ key, long }) => `   ${key} ${long}`).join("")}`;
		// The point never reaches what stands beside it, so the words between the name and the keys give way.
		const activityRoom = Math.min(18, middle - 20);
		const roomBeside = (words: string): number =>
			2 * Math.floor(middle - Math.max(activityRoom, visibleWidth(words)) - (yolo ? 8 : 10)) - visibleWidth(keys);
		const prefix = yolo ? "YOLO " : "";
		if (yolo && roomBeside(exposed + percent) < visibleWidth(prefix + ask.who)) percent = "";
		// On a narrow split the keys move left rather than cutting the mode or its sandbox warning.
		if (yolo && roomBeside(exposed) < prefix.length + Math.min(6, visibleWidth(ask.who))) {
			leftKeys = keys.trim();
			keys = "";
		}
		const room = roomBeside(yolo ? exposed + percent : percent + (small ? "" : name)) - prefix.length;
		const terse = room < visibleWidth(ask.who) + 2 + LEAST_ASKED;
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
		sheet.words(3, 0, [[cut(name, room - visibleWidth(took)) + took, k.ink]]);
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
	const notice =
		facts.notice ??
		(leftKeys ? { forms: [leftKeys], alarm: false } : crowded && limit ? { forms: [limit], alarm: true } : null);
	const room = Math.floor(near) - 3;
	drawActivity(sheet, facts, k, room, compact ? notice : null);
	if (!compact) {
		const message = notice ? noticeRuns(notice, room, k) : [];
		if (notice) sheet.words(3, 2, message);
		if (tasks) {
			const count: Run = [`${tasks.done} of ${tasks.total}`, k.ink, true];
			const free = room - (notice ? wide(message) + 2 : 0);
			const done = fitting([[count, [small ? " done" : " tasks done", k.ink]], [count]], free);
			sheet.words(notice ? near - wide(done) : 3, 2, done);
		} else if (!notice && rows?.spent) {
			const spent = cols >= ROOMY ? `${rows.spent} this session` : rows.spent;
			sheet.words(3, 2, [[cut(spent, room), mixInk(k.mid, k.ink, 0.65)]]);
		}
	}

	if (yolo || !ask || !small)
		word(shoulder(facts, k, span, crowded ? exposed : warnings, compact ? "compact" : "closed"), far);
	word([[percent, k.ink, true]], percentAt);
	return sheet.lines();
}
