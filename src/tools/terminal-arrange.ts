// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Admission and validation for the fifteen window-arrangement actions of the `arrange` tool:
 * `move`, `resize`, `hide`, `show`, `reorder`, `group`, `fold`, `pin`, `color`, `mark`, `stack`, `zoom`, `swap`,
 * `layout`, and `next-waiting`.
 *
 * Resolves every surface name to its live PanTerm entry/id at admission time so the operator approves exact targets
 * and the tool body never looks up names a second time.
 */
import { isRecord } from "../core/type-guards.js";
import type { SurfaceState } from "../core/views/surface-state.js";
import type {
	PantermFloatOrder,
	PantermFloatRect,
	PantermLayoutNode,
	PantermPlacement,
	PantermTabColor,
	PantermTabGrouping,
	PantermTabLayout,
	PantermTabMoveHow,
	PantermTabStatus,
} from "../lib/panterm/control-types.js";
import type { TerminalEntry, TerminalPlacement, TerminalSnapshot } from "./terminal-registry.js";

export const ARRANGE_ACTIONS = [
	"move",
	"resize",
	"hide",
	"show",
	"reorder",
	"group",
	"fold",
	"pin",
	"color",
	"mark",
	"stack",
	"zoom",
	"swap",
	"layout",
	"next-waiting",
] as const;
type ArrangeAction = (typeof ARRANGE_ACTIONS)[number];

export function isArrangeAction(action: string): action is ArrangeAction {
	return (ARRANGE_ACTIONS as ReadonlyArray<string>).includes(action);
}

export function arrangeActionRefusal(action: ArrangeAction): string {
	return `action=${action} is on the arrange tool; call gateway(op="call", capability="arrange", args={...})`;
}

export const TAB_COLOR_VALUES = ["default", "red", "orange", "yellow", "green", "blue", "purple"] as const;
export const MARK_STATUS_VALUES = ["idle", "working", "waiting", "done", "failed"] as const;
export const POSITION_VALUES = ["first", "last", "before", "after", "front", "back", "up", "down"] as const;

export type ArrangeOp =
	| { readonly action: "move"; readonly entry: TerminalEntry; readonly placement: PantermPlacement }
	| { readonly action: "resize"; readonly entry: TerminalEntry; readonly ratio: number }
	| { readonly action: "hide"; readonly entry: TerminalEntry }
	| { readonly action: "show"; readonly entry: TerminalEntry }
	| { readonly action: "reorder"; readonly entry: TerminalEntry; readonly how: PantermTabMoveHow; readonly ref?: string }
	| { readonly action: "group"; readonly entry: TerminalEntry; readonly mode: PantermTabGrouping; readonly key?: string }
	| { readonly action: "fold"; readonly entry: TerminalEntry; readonly on: boolean }
	| { readonly action: "pin"; readonly entry: TerminalEntry; readonly on: boolean }
	| { readonly action: "color"; readonly entry: TerminalEntry; readonly color: PantermTabColor }
	| { readonly action: "mark"; readonly entry: TerminalEntry; readonly status: PantermTabStatus }
	| { readonly action: "stack"; readonly entry: TerminalEntry; readonly to: PantermFloatOrder }
	| { readonly action: "zoom"; readonly entry: TerminalEntry; readonly on: boolean }
	| { readonly action: "swap"; readonly a: TerminalEntry; readonly b: TerminalEntry }
	| { readonly action: "layout-read"; readonly entry: TerminalEntry }
	| { readonly action: "layout-apply"; readonly entry: TerminalEntry; readonly layout: PantermTabLayout }
	| { readonly action: "next-waiting" };

type ArrangeAdmission =
	| { readonly kind: "refused"; readonly message: string }
	| { readonly kind: "arrange"; readonly op: ArrangeOp; readonly asks: ReadonlyArray<string> };

interface ArrangeHelpers {
	describe(entry: TerminalEntry): string;
	notOwned(entry: TerminalEntry): string;
	tabRunsSession(entry: TerminalEntry, snapshot: TerminalSnapshot, paneOnly?: boolean): boolean;
	placementFor(
		args: Record<string, unknown>,
		snapshot: TerminalSnapshot,
		defaultWhere?: TerminalPlacement,
	): { placement: PantermPlacement; near: TerminalEntry | null; asks: string[] } | string;
	ratioOf(args: Record<string, unknown>): number | undefined | string;
	readonly sessionStaysShown: string;
}

const CONTROL_CHAR_RE = /\p{Cc}/u;
const GROUP_KEY_MAX = 64;
const LAYOUT_MAX_DEPTH = 8;

function refused(message: string): ArrangeAdmission {
	return { kind: "refused", message };
}

function textArg(args: Record<string, unknown>, key: string): string | undefined {
	const value = args[key];
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function boolArg(args: Record<string, unknown>, key: string, defaultValue: boolean): boolean | string {
	const value = args[key];
	if (value === undefined) return defaultValue;
	return typeof value === "boolean" ? value : `${key} is true or false`;
}

/** Validate a float rectangle `{x, y, width, height}` in thousandths (0..1000). */
export function parseFloatRectArg(raw: unknown): PantermFloatRect | string | undefined {
	if (raw === undefined) return undefined;
	if (!isRecord(raw)) return "rect is an object with integer x, y, width, height (thousandths, 0..1000)";
	const { x, y, width, height } = raw;
	if (![x, y, width, height].every((v): v is number => typeof v === "number" && Number.isInteger(v)))
		return "rect x, y, width and height must be integers";
	const [rx, ry, rw, rh] = [x as number, y as number, width as number, height as number];
	if (rx < 0 || ry < 0 || rw <= 0 || rh <= 0 || rx + rw > 1000 || ry + rh > 1000)
		return "rect must have positive width and height and fit within 0..1000";
	return { x: rx, y: ry, width: rw, height: rh };
}

function tabAsk(verb: string, entry: TerminalEntry, helpers: ArrangeHelpers): string[] {
	if (entry.self) return [`${verb} this PanCode's own tab`];
	if (!entry.owned) return [`${verb} ${helpers.describe(entry)}, ${helpers.notOwned(entry)}`];
	if (entry.hasForeignPanes)
		return [`${verb} ${helpers.describe(entry)}, which also holds surfaces this session did not open`];
	return [];
}

function parseLayoutApply(raw: unknown, tabId: string, snapshot: TerminalSnapshot): PantermTabLayout | string {
	if (!isRecord(raw)) return "layout must be an object";
	const tabPaneIds = new Set(
		snapshot.entries
			.filter((entry) => entry.tabId === tabId && entry.paneId !== null)
			.map((entry) => entry.paneId as string),
	);
	if (tabPaneIds.size === 0) return "the tab has no panes to arrange";
	const seen = new Set<string>();
	const tiled = new Set<string>();

	const resolvePane = (name: unknown): string | string[] => {
		if (typeof name !== "string" || name.trim().length === 0) return ["layout pane name must be a non-empty string"];
		const found = snapshot.find(name);
		if (!found || found.paneId === null) return [`unknown pane '${name}' in layout`];
		if (found.tabId !== tabId) return [`pane '${name}' is not in this tab`];
		if (seen.has(found.paneId)) return [`pane '${name}' appears more than once in layout`];
		seen.add(found.paneId);
		return found.paneId;
	};

	const parseNode = (node: unknown, depth: number): PantermLayoutNode | string => {
		if (depth > LAYOUT_MAX_DEPTH) return `a tab's panes cannot be split more than ${LAYOUT_MAX_DEPTH} levels deep`;
		if (!isRecord(node)) return "invalid layout node";
		if ("pane" in node) {
			const id = resolvePane(node.pane);
			if (Array.isArray(id)) return id[0] as string;
			tiled.add(id);
			return { pane: id };
		}
		const { split, ratio, first, second } = node;
		if (split !== "right" && split !== "down") return "layout split direction must be 'right' or 'down'";
		if (typeof ratio !== "number" || !Number.isFinite(ratio) || ratio < 0.1 || ratio > 0.9)
			return "layout split ratio must be a number from 0.1 to 0.9";
		const left = parseNode(first, depth + 1);
		if (typeof left === "string") return left;
		const right = parseNode(second, depth + 1);
		if (typeof right === "string") return right;
		return { split, ratio: Math.round(ratio * 1000), first: left, second: right };
	};

	const tiles = parseNode(raw.tiles, 0);
	if (typeof tiles === "string") return tiles;

	const floats: Array<{ readonly pane: string; readonly rect: PantermFloatRect }> = [];
	if (raw.floats !== undefined) {
		if (!Array.isArray(raw.floats)) return "layout floats must be an array";
		for (const item of raw.floats) {
			if (!isRecord(item)) return "invalid float entry in layout";
			const id = resolvePane(item.pane);
			if (Array.isArray(id)) return id[0] as string;
			const rect = parseFloatRectArg(item.rect);
			if (rect === undefined) return "layout float entry requires rect";
			if (typeof rect === "string") return rect;
			floats.push({ pane: id, rect });
		}
	}

	for (const paneId of tabPaneIds) {
		if (!seen.has(paneId)) {
			const missing = snapshot.entries.find((e) => e.paneId === paneId)?.name ?? paneId;
			return `layout leaves out pane '${missing}'`;
		}
	}

	let zoomed: string | null = null;
	if (raw.zoomed !== undefined && raw.zoomed !== null) {
		if (typeof raw.zoomed !== "string" || raw.zoomed.trim().length === 0) return "layout zoomed must be a pane name";
		const target = snapshot.find(raw.zoomed);
		if (!target || target.paneId === null || target.tabId !== tabId)
			return `layout zoomed pane '${raw.zoomed}' is not in this tab`;
		if (!tiled.has(target.paneId)) return "a float cannot be zoomed";
		zoomed = target.paneId;
	}
	return { zoomed, floats, tiles };
}

export function planArrange(
	action: ArrangeAction,
	entry: TerminalEntry | undefined,
	args: Record<string, unknown>,
	snapshot: TerminalSnapshot,
	helpers: ArrangeHelpers,
): ArrangeAdmission {
	const ok = (op: ArrangeOp, asks: ReadonlyArray<string>): ArrangeAdmission => ({ kind: "arrange", op, asks });
	if (action === "next-waiting") {
		if (args.name !== undefined) return refused("action=next-waiting takes no name");
		const waiting = snapshot.entries.filter((e) => e.status === "waiting");
		if (waiting.length === 0) return refused("no pane needs input");
		return ok(
			{ action: "next-waiting" },
			waiting.some((e) => !e.owned)
				? ["focus the next pane waiting for input, which may be one this session did not open"]
				: [],
		);
	}

	if (entry === undefined) return refused(`action=${action} needs name; terminal action=list shows the names`);
	const notTab = entry.kind !== "tab" && !entry.self;

	if (action === "move") {
		if (entry.self || !entry.paneId) return refused("move needs a named pane other than self");
		const dest = helpers.placementFor(args, snapshot, args.hidden === true ? "tab" : undefined);
		if (typeof dest === "string") return refused(dest);
		const { placement, near, asks } = dest;
		if (placement.where === "parked" && helpers.tabRunsSession(entry, snapshot, true))
			return refused(helpers.sessionStaysShown);
		if (near?.paneId === entry.paneId && placement.where !== "float") return refused("a pane cannot split itself");
		if (!entry.owned || entry.hasForeignPanes) {
			const who = entry.owned ? "which also holds surfaces this session did not open" : helpers.notOwned(entry);
			asks.unshift(`move ${helpers.describe(entry)} to ${placement.where}, ${who}`);
		}
		return ok({ action: "move", entry, placement }, asks);
	}

	if (action === "resize") {
		const ratio = helpers.ratioOf(args);
		if (ratio === undefined) return refused("action=resize needs ratio, from 0.1 to 0.9");
		if (typeof ratio === "string") return refused(ratio);
		if (entry.paneId === null) return refused(`'${entry.name}' is a tab of several panes; name one of its panes`);
		return ok(
			{ action: "resize", entry, ratio },
			entry.owned || entry.self ? [] : [`resize ${helpers.describe(entry)}, ${helpers.notOwned(entry)}`],
		);
	}

	if (action === "hide") {
		if (helpers.tabRunsSession(entry, snapshot, entry.kind === "pane"))
			return refused(`${entry.name} is not hidden: ${helpers.sessionStaysShown}`);
		if (entry.self) return refused("self is this PanCode's own pane: hide does not reach it");
		const asks = entry.owned ? [] : [`hide ${helpers.describe(entry)}, ${helpers.notOwned(entry)}`];
		if (asks.length === 0 && entry.kind === "tab" && entry.hasForeignPanes)
			asks.push(`hide ${helpers.describe(entry)}, which also holds surfaces this session did not open`);
		return ok({ action: "hide", entry }, asks);
	}

	if (action === "show") {
		if (entry.self) return refused("self is this PanCode's own pane: show does not reach it");
		if (entry.kind !== "tab") return refused(`${entry.name} is a pane; only a hidden tab is shown`);
		return ok(
			{ action: "show", entry },
			entry.owned ? [] : [`show ${helpers.describe(entry)}, ${helpers.notOwned(entry)}`],
		);
	}

	if (action === "reorder") {
		if (notTab) return refused(`${entry.name} is a pane; reorder names a tab`);
		if (entry.hidden) return refused(`${entry.name} is hidden; show it first`);
		const hasIndex = args.index !== undefined;
		const pos = textArg(args, "position");
		if (hasIndex === (pos !== undefined)) return refused("action=reorder needs either index or position");
		let how: PantermTabMoveHow;
		let ref: string | undefined;
		if (hasIndex) {
			if (typeof args.index !== "number" || !Number.isInteger(args.index) || args.index < 0)
				return refused("index must be a non-negative integer");
			how = "index";
			ref = String(args.index);
		} else {
			if (pos !== "first" && pos !== "last" && pos !== "before" && pos !== "after")
				return refused("reorder position is first, last, before or after");
			how = pos;
			if (pos === "before" || pos === "after") {
				const nearName = textArg(args, "near");
				if (nearName === undefined) return refused(`reorder position=${pos} needs near`);
				const near = snapshot.find(nearName);
				if (near === undefined) return refused(`no surface is named '${nearName}'; terminal action=list shows the names`);
				if ((near.kind !== "tab" && !near.self) || near.hidden)
					return refused("reorder near must name a visible strip tab");
				if (near.tabId === entry.tabId) return refused("a tab cannot move relative to itself");
				ref = near.tabId;
			}
		}
		return ok(
			{ action: "reorder", entry, how, ...(ref !== undefined ? { ref } : {}) },
			tabAsk("reorder", entry, helpers),
		);
	}

	if (action === "group") {
		if (notTab) return refused(`${entry.name} is a pane; group names a tab`);
		if (entry.pinned) return refused("unpin the tab before grouping it");
		const group = textArg(args, "group");
		if (group === undefined) return refused("action=group needs group (a key, auto, or none)");
		let mode: PantermTabGrouping;
		let key: string | undefined;
		if (group === "auto" || group === "none") mode = group;
		else {
			if (group.length > GROUP_KEY_MAX || CONTROL_CHAR_RE.test(group))
				return refused(`group key must be 1-${GROUP_KEY_MAX} printable characters`);
			mode = "set";
			key = group;
		}
		return ok({ action: "group", entry, mode, ...(key !== undefined ? { key } : {}) }, tabAsk("group", entry, helpers));
	}

	if (action === "fold") {
		if (notTab) return refused(`${entry.name} is a pane; fold names a tab`);
		if (!entry.group) return refused("the tab has no group");
		const on = boolArg(args, "on", true);
		if (typeof on === "string") return refused(on);
		const foreign = snapshot.entries.some(
			(e) => (e.kind === "tab" || e.self) && e.group === entry.group && (!e.owned || e.hasForeignPanes || e.self),
		);
		return ok(
			{ action: "fold", entry, on },
			foreign
				? [`${on ? "fold" : "unfold"} group ${JSON.stringify(entry.group)}, which includes tabs this session did not open`]
				: [],
		);
	}

	if (action === "pin") {
		if (notTab) return refused(`${entry.name} is a pane; pin names a tab`);
		const on = boolArg(args, "on", true);
		if (typeof on === "string") return refused(on);
		if (on && entry.hidden) return refused("show the tab before pinning it");
		return ok({ action: "pin", entry, on }, tabAsk(on ? "pin" : "unpin", entry, helpers));
	}

	if (action === "color") {
		if (notTab) return refused(`${entry.name} is a pane; color names a tab`);
		const color = textArg(args, "color");
		if (color === undefined || !(TAB_COLOR_VALUES as ReadonlyArray<string>).includes(color))
			return refused(`action=color needs color, one of ${TAB_COLOR_VALUES.join(", ")}`);
		return ok({ action: "color", entry, color: color as PantermTabColor }, tabAsk(`colour ${color} on`, entry, helpers));
	}

	if (action === "mark") {
		if (entry.self) return refused("a PanCode session sets its own mark");
		const status = textArg(args, "status");
		if (status === undefined || !(MARK_STATUS_VALUES as ReadonlyArray<string>).includes(status))
			return refused(`action=mark needs status, one of ${MARK_STATUS_VALUES.join(", ")}`);
		if (entry.exited) return refused(`'${entry.name}' exited with code ${entry.exited.code}; it cannot be marked`);
		if (helpers.tabRunsSession(entry, snapshot, entry.kind === "pane"))
			return refused("a PanCode session sets its own mark");
		const asks =
			entry.kind === "tab"
				? tabAsk("mark", entry, helpers)
				: entry.owned
					? []
					: [`mark ${helpers.describe(entry)}, ${helpers.notOwned(entry)}`];
		return ok({ action: "mark", entry, status: status as SurfaceState }, asks);
	}

	if (action === "stack") {
		if (entry.self) return refused("self is not a floating pane");
		if (entry.paneId === null || entry.place !== "float") return refused(`'${entry.name}' is not a floating pane`);
		const hasIndex = args.index !== undefined;
		const pos = textArg(args, "position");
		if (hasIndex === (pos !== undefined)) return refused("action=stack needs either position or index");
		let to: PantermFloatOrder;
		if (hasIndex) {
			if (typeof args.index !== "number" || !Number.isInteger(args.index) || args.index < 1)
				return refused("stack index must be a positive integer (1 is the back)");
			to = args.index;
		} else {
			if (pos !== "front" && pos !== "back" && pos !== "up" && pos !== "down")
				return refused("stack position is front, back, up or down");
			to = pos;
		}
		return ok(
			{ action: "stack", entry, to },
			entry.owned ? [] : [`reorder float ${helpers.describe(entry)}, ${helpers.notOwned(entry)}`],
		);
	}

	if (action === "zoom") {
		if (entry.paneId === null) return refused(`'${entry.name}' is a tab of several panes; name one of its panes`);
		if (entry.place === "float") return refused("a float cannot be zoomed");
		if (entry.hidden) return refused("show the tab before zooming a pane");
		const on = boolArg(args, "on", true);
		if (typeof on === "string") return refused(on);
		const tabHasForeign = snapshot.entries.some(
			(e) => e.tabId === entry.tabId && !e.self && (!e.owned || e.hasForeignPanes),
		);
		const verb = on ? "zoom" : "unzoom";
		const subject = entry.self ? "self" : helpers.describe(entry);
		const asks =
			!entry.self && !entry.owned
				? [`${verb} ${subject}, ${helpers.notOwned(entry)}`]
				: tabHasForeign
					? [`${verb} ${subject} in a tab that holds surfaces this session did not open`]
					: [];
		return ok({ action: "zoom", entry, on }, asks);
	}

	if (action === "swap") {
		const checkSwapPane = (pane: TerminalEntry): string | null =>
			pane.self
				? "self cannot be swapped"
				: pane.paneId === null
					? `'${pane.name}' is a tab of several panes; name one of its panes`
					: pane.hidden
						? "show the tab before swapping its pane"
						: null;
		const entryErr = checkSwapPane(entry);
		if (entryErr) return refused(entryErr);
		const nearName = textArg(args, "near");
		if (nearName === undefined) return refused("action=swap needs near, the other pane");
		const other = snapshot.find(nearName);
		if (other === undefined) return refused(`no surface is named '${nearName}'; terminal action=list shows the names`);
		const otherErr = checkSwapPane(other);
		if (otherErr) return refused(otherErr);
		if (other.paneId === entry.paneId) return refused("cannot swap a pane with itself");
		const asks: string[] = [];
		if (!entry.owned) asks.push(`swap ${helpers.describe(entry)}, ${helpers.notOwned(entry)}`);
		if (!other.owned) asks.push(`swap ${helpers.describe(other)}, ${helpers.notOwned(other)}`);
		if (entry.tabId !== other.tabId) {
			for (const pane of [entry, other]) {
				const tab = snapshot.entries.find((e) => e.kind === "tab" && e.tabId === pane.tabId);
				if (tab !== undefined) {
					if (tab.id === pane.id && !pane.owned) continue;
					if (!tab.owned || tab.hasForeignPanes) {
						const who = tab.owned ? "which also holds surfaces this session did not open" : helpers.notOwned(tab);
						asks.push(`swap across ${helpers.describe(tab)}, ${who}`);
					}
				} else if (snapshot.entries.some((e) => e.tabId === pane.tabId && !e.self && !e.owned)) {
					asks.push(
						`swap ${helpers.describe(pane)} across this PanCode's tab, which holds surfaces this session did not open`,
					);
				}
			}
		}
		return ok({ action: "swap", a: entry, b: other }, asks);
	}

	// action === "layout"
	if (args.layout === undefined) return ok({ action: "layout-read", entry }, []);
	if (entry.hidden) return refused("show the tab before applying a layout");
	const parsed = parseLayoutApply(args.layout, entry.tabId, snapshot);
	if (typeof parsed === "string") return refused(parsed);
	const foreignOrSelf = snapshot.entries.some(
		(e) => e.tabId === entry.tabId && (e.self || !e.owned || e.hasForeignPanes),
	);
	return ok(
		{ action: "layout-apply", entry, layout: parsed },
		foreignOrSelf ? [`apply a layout to ${entry.self ? "this PanCode's own tab" : helpers.describe(entry)}`] : [],
	);
}
