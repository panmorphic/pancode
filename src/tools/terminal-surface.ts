// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { Type } from "typebox";
import { shellJoin } from "../core/shell-quote.js";
import { ToolNames } from "../core/tool-names.js";
import { TERMINAL_SURFACE_RULE_ID } from "../core/views/approval-words.js";
import type { ClassifierCall } from "../domains/safety/action-classifier.js";
import { UNSANDBOXED_REASON_ARG, unsandboxedReason } from "../domains/safety/unsandboxed-reason.js";
import { StringEnum } from "../engine/ai.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import type { PantermPlacement } from "../lib/panterm/control-types.js";
import type { TerminalHost, TerminalOpenPlan } from "../session-control/terminal-host.js";
import type { ToolSurface } from "./lazy-tool.js";
import {
	ARRANGE_ACTIONS,
	type ArrangeOp,
	arrangeActionRefusal,
	isArrangeAction,
	MARK_STATUS_VALUES,
	POSITION_VALUES,
	parseFloatRectArg,
	planArrange,
	TAB_COLOR_VALUES,
} from "./terminal-arrange.js";
import {
	DEFAULT_FLOAT_RECT,
	freeTerminalName,
	TERMINAL_ALL,
	TERMINAL_KINDS,
	TERMINAL_OWNED_CAP,
	TERMINAL_PLACEMENTS,
	TERMINAL_TASK_MAX,
	TERMINAL_VIEW_KINDS,
	type TerminalEntry,
	type TerminalKind,
	type TerminalPlacement,
	type TerminalSnapshot,
	terminalNameProblem,
} from "./terminal-registry.js";
import type { ToolConfirmation, ToolSpec } from "./tool-spec.js";
import { liveWindowFacts } from "./window-map.js";

const TERMINAL_ACTIONS = ["list", "open", "close", "focus", "title", "send"] as const;
type TerminalAction = (typeof TERMINAL_ACTIONS)[number];
type TargetAction = Exclude<TerminalAction, "list" | "open">;

export interface TerminalToolDeps {
	host: TerminalHost;
	/** The session's workspace, which a relative `cwd` resolves against. */
	workspace: () => string;
	/** The asking session, so `list` can say which surfaces it opened itself. */
	sessionId: () => string | null;
}

/** A shell line the call amounts to, admitted as the unsandboxed bash call it is. */
interface ShellEffect {
	readonly command: string;
	readonly cwd: string;
	readonly reason?: string;
}

/**
 * What admission resolved for one call, bound to the exact arguments object admission and execution share. The
 * operator approves the surface and plan resolved here; the body runs on them, never on a name looked up again.
 */
type TerminalAdmission =
	| { readonly kind: "unavailable"; readonly reason: string }
	| { readonly kind: "refused"; readonly message: string }
	| { readonly kind: "list" }
	| { readonly kind: "close-all" }
	| {
			readonly kind: "open";
			readonly plan: TerminalOpenPlan;
			readonly near: TerminalEntry | null;
			readonly snapshot: TerminalSnapshot;
			readonly asks: ReadonlyArray<string>;
			readonly shell?: ShellEffect;
	  }
	| {
			readonly kind: "target";
			readonly action: TargetAction;
			readonly entry: TerminalEntry;
			readonly snapshot: TerminalSnapshot;
			readonly asks: ReadonlyArray<string>;
			readonly text?: string;
			readonly shell?: ShellEffect;
	  };

type ArrangeAdmission =
	| { readonly kind: "unavailable"; readonly reason: string }
	| { readonly kind: "refused"; readonly message: string }
	| {
			readonly kind: "arrange";
			readonly op: ArrangeOp;
			readonly entries: ReadonlyArray<TerminalEntry>;
			readonly snapshot: TerminalSnapshot;
			readonly asks: ReadonlyArray<string>;
	  };

const admissions = new WeakMap<Record<string, unknown>, TerminalAdmission>();
const arrangeAdmissions = new WeakMap<Record<string, unknown>, ArrangeAdmission>();

/** The admission bound to `args`, or undefined for arguments that never passed `resolveAdmissionFacts`. */
export function admittedTerminalCall(args: Record<string, unknown>): TerminalAdmission | undefined {
	return admissions.get(args);
}

/** The arrange admission bound to `args`, or undefined for arguments that never passed `resolveAdmissionFacts`. */
export function admittedArrangeCall(args: Record<string, unknown>): ArrangeAdmission | undefined {
	return arrangeAdmissions.get(args);
}

/** The longest keys an asked send types, all of them shown on the card. */
const ASKED_SEND_MAX = 200;
/** Longest tab title accepted by `action=title`. */
const TITLE_MAX = 120;
const RATIO_MIN = 0.1;
const RATIO_MAX = 0.9;
/** A run, ledger, fleet root or session id handed to a PanCode view: never an option. */
const VIEW_REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const KIND_ARGS: Readonly<Record<TerminalKind, ReadonlyArray<string>>> = {
	panos: ["task"],
	"worker-view": ["run"],
	dashboard: ["run"],
	"pancode-view": ["session"],
	command: ["command", UNSANDBOXED_REASON_ARG],
};
const KIND_ARG_NAMES = ["task", "run", "session", "command", UNSANDBOXED_REASON_ARG];

function text(args: Record<string, unknown>, key: string): string | undefined {
	const value = args[key];
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function refused(message: string): TerminalAdmission {
	return { kind: "refused", message };
}

/** How a card or a list names a surface: its name, what it is, and its (untrusted, sanitized) title. */
function describeTerminalEntry(entry: TerminalEntry): string {
	const what = entry.launch ?? entry.kind;
	const title = sanitizeCallTargetText(entry.title).replace(/\s+/gu, " ").trim().slice(0, 60);
	return `${what} ${entry.name}${title.length > 0 ? ` ${JSON.stringify(title)}` : ""}`;
}

function notOwned(entry: TerminalEntry): string {
	return entry.ownerSession !== null
		? `which session ${sanitizeCallTargetText(entry.ownerSession)} opened`
		: "which this session did not open";
}

function ratioOf(args: Record<string, unknown>): number | undefined | string {
	if (args.ratio === undefined) return undefined;
	const ratio = args.ratio;
	if (typeof ratio !== "number" || !Number.isFinite(ratio) || ratio < RATIO_MIN || ratio > RATIO_MAX)
		return `ratio is a number from ${RATIO_MIN} to ${RATIO_MAX}`;
	return ratio;
}

/** A line typed into a shell runs as a command: the keys without their final Enter. */
function typedShell(entry: TerminalEntry, typed: string, workspace: string): ShellEffect {
	return { command: typed.replace(/[\r\n]+$/u, ""), cwd: entry.cwd.length > 0 ? entry.cwd : workspace };
}

function planTarget(
	action: TargetAction,
	entry: TerminalEntry,
	args: Record<string, unknown>,
	snapshot: TerminalSnapshot,
	workspace: string,
): TerminalAdmission {
	const subject = describeTerminalEntry(entry);
	if (entry.self && action !== "focus")
		return refused(
			"self is this PanCode's own pane: focus reaches it on terminal (and resize, zoom, layout, reorder, group, fold, pin, color on arrange); close, title and send do not",
		);
	const asks = (clause: string): string[] =>
		entry.owned || entry.self ? [] : [`${clause} ${subject}, ${notOwned(entry)}`];
	if (action === "focus") return { kind: "target", action, entry, snapshot, asks: asks(action) };
	if (action === "close") {
		// Closing a tab takes every pane in it off the screen, the ones this session did not open too.
		const tabAsks = asks(action);
		if (tabAsks.length === 0 && entry.kind === "tab" && entry.hasForeignPanes)
			tabAsks.push(`${action} ${subject}, which also holds surfaces this session did not open`);
		return { kind: "target", action, entry, snapshot, asks: tabAsks };
	}
	if (action === "title") {
		if (typeof args.text !== "string") return refused("action=title needs text (empty restores the automatic title)");
		if (args.text.includes("\0")) return refused("title cannot contain a NUL byte");
		const clean = sanitizeCallTargetText(args.text);
		if (clean.length > TITLE_MAX) return refused(`title is at most ${TITLE_MAX} characters`);
		return {
			kind: "target",
			action,
			entry,
			snapshot,
			asks: asks(entry.kind === "tab" ? "retitle" : "label"),
			text: clean,
		};
	}
	const typed = typeof args.text === "string" ? args.text : "";
	if (typed.length === 0) return refused("action=send needs text, the keys to type");
	if (typed.includes("\0")) return refused("send text cannot contain a NUL byte");
	if (entry.exited) return refused(`'${entry.name}' exited with code ${entry.exited.code}; it cannot receive keys`);
	if (entry.paneId === null) return refused(`'${entry.name}' is a tab of several panes; name one of its panes`);
	// Only a read-only PanCode view that this process opened itself accepts keys without asking.
	if (entry.owned && entry.openedHere && entry.launch !== null && TERMINAL_VIEW_KINDS.has(entry.launch))
		return { kind: "target", action, entry, snapshot, asks: [], text: typed };
	// Every other send requires operator approval on the card, which must show every key verbatim.
	if (typed.length > ASKED_SEND_MAX)
		return refused(`keys the operator approves are at most ${ASKED_SEND_MAX} characters; send them in parts`);
	// Keys typed into a live PanCode session could answer its approval card, and work goes to it by mail.
	if (entry.owned && entry.launch === "panos")
		return {
			kind: "target",
			action,
			entry,
			snapshot,
			asks: [`type ${JSON.stringify(typed)} into PanCode session ${subject}`],
			text: typed,
		};
	// Keys typed into a surface this session did not open go to the operator alone, who reads them on the card.
	if (!entry.owned)
		return {
			kind: "target",
			action,
			entry,
			snapshot,
			asks: [`type ${JSON.stringify(typed)} into ${subject}, ${notOwned(entry)}`],
			text: typed,
		};
	// An owned command pane, or any surface whose tag this process did not open itself (resumed or externally tagged),
	// always asks the operator on terminal-surface and still runs through the bash safety net so hard blocks hold.
	const who = entry.openedHere ? subject : `${subject}, which this process did not open`;
	return {
		kind: "target",
		action,
		entry,
		snapshot,
		asks: [`type ${JSON.stringify(typed)} into ${who}`],
		text: typed,
		shell: typedShell(entry, typed, workspace),
	};
}

/** Why no PanCode session runs in a hidden tab (maintainer, 2026-12-14): nobody would see it ask. */
const SESSION_STAYS_SHOWN =
	"a PanCode session may need input, so its tab stays in the strip; hidden is for commands and views";

/**
 * Whether a PanCode session runs in `tab`: one this session launched there, or any live session whose heartbeat
 * names one of the tab's panes, whoever opened it.
 */
function tabRunsSession(tab: TerminalEntry, snapshot: TerminalSnapshot, paneOnly = false): boolean {
	const live = liveWindowFacts(() => null);
	return snapshot.entries.some(
		(entry) =>
			(paneOnly ? entry.paneId === tab.paneId : entry.tabId === tab.tabId) &&
			(entry.self ||
				entry.reportedKind === "panos" ||
				entry.launch === "panos" ||
				(entry.paneId !== null && live.sessionInPane(entry.paneId, entry) !== null)),
	);
}

async function directoryProblem(path: string): Promise<string | null> {
	try {
		return (await stat(path)).isDirectory() ? null : `cwd ${path} is not a directory`;
	} catch {
		return `cwd ${path} does not exist`;
	}
}

function placementFor(
	args: Record<string, unknown>,
	snapshot: TerminalSnapshot,
	defaultWhere?: TerminalPlacement,
): { placement: PantermPlacement; near: TerminalEntry | null; asks: string[] } | string {
	const where = text(args, "where") ?? defaultWhere;
	if (!where || (!(TERMINAL_PLACEMENTS as readonly string[]).includes(where) && where !== "hidden"))
		return `where is one of ${TERMINAL_PLACEMENTS.join(", ")}, hidden`;
	if (args.hidden !== undefined && typeof args.hidden !== "boolean") return "hidden is true or false";
	if (args.hidden && where !== "tab" && where !== "hidden") return "hidden applies only to a tab";
	const parsedRect = parseFloatRectArg(args.rect);
	if (typeof parsedRect === "string") return parsedRect;
	if (parsedRect !== undefined && where !== "float") return "rect applies only to where=float";
	const nearName = text(args, "near");
	if (where === "tab" || where === "hidden") {
		if (nearName || args.ratio !== undefined) return "near applies only to a split or float; ratio only to a split";
		return { placement: { where: args.hidden || where === "hidden" ? "parked" : "tab" }, near: null, asks: [] };
	}
	const near = snapshot.find(nearName ?? "self");
	if (!near)
		return nearName ? `no surface is named '${nearName}'; action=list shows the names` : "name a surface with near";
	if (near.hidden) return "show the target tab before placing a pane there";
	const asks: string[] = [];
	if (!near.self && (!near.owned || near.hasForeignPanes)) {
		const who = near.owned ? "which also holds surfaces this session did not open" : notOwned(near);
		asks.push(`${where === "float" ? "float over" : "split"} ${describeTerminalEntry(near)}, ${who}`);
	}
	if (where === "float") {
		if (args.ratio !== undefined) return "ratio applies only to a split";
		return { placement: { where, target: near.tabId, rect: parsedRect ?? DEFAULT_FLOAT_RECT }, near, asks };
	}
	if (where !== "right" && where !== "down") return "unknown split direction";
	if (!near.paneId || near.place === "float") return "name a tiled pane to split with near";
	const ratio = ratioOf(args);
	if (typeof ratio === "string") return ratio;
	return { placement: { where, target: near.paneId, ...(ratio !== undefined ? { ratio } : {}) }, near, asks };
}

type HostTab = NonNullable<TerminalOpenPlan["remote"]>;

/** `host`: the fleet host tab an open asks for, resolved from the user's own settings; a string says why not. */
async function hostTabFor(args: Record<string, unknown>, kind: TerminalKind): Promise<HostTab | string | undefined> {
	if (args.host === undefined) return undefined;
	const host = text(args, "host");
	if (host === undefined) return "host is a fleet host id";
	if (kind !== "panos" && kind !== "command") return "host opens kind=panos or kind=command";
	if (args.task !== undefined && kind !== "panos") return "task with host needs kind=panos";
	const where = text(args, "where") ?? "tab";
	if (args.hidden === true || (where !== "tab" && where !== "right" && where !== "down"))
		return "host opens where=tab, right or down";
	const name = text(args, "name");
	const cwd = text(args, "cwd");
	const command = text(args, "command");
	if (kind === "panos" && (cwd === undefined || !cwd.startsWith("/")))
		return "kind=panos with host needs cwd, an absolute path on that host";
	if (kind === "command" && command === undefined) return "kind=command needs command";
	const { planHostTab } = await import("../domains/dispatch/index.js");
	const launchToken = kind === "panos" ? (await import("../lib/mailbox/store.js")).newLaunchToken() : undefined;
	const planned = planHostTab(host, {
		...(name !== undefined ? { name } : {}),
		...(cwd !== undefined ? { cwd } : {}),
		...(command !== undefined ? { command } : {}),
		...(launchToken !== undefined ? { launchToken } : {}),
	});
	return planned.ok ? planned.tab : planned.error;
}

/** A host tab is the ssh line the window runs, admitted as the unsandboxed bash call it is, with a plain reason. */
function hostShell(remote: HostTab, cwd: string, stated: string | null): ShellEffect {
	const folder = remote.cwd !== undefined ? ` in ${remote.cwd}` : "";
	const program = remote.program.length > 120 ? `${remote.program.slice(0, 119)}…` : remote.program;
	const session = `tmux session pc-${remote.name}${folder}`;
	const what = `opens a tab on fleet host ${remote.endpoint.id}: ${session} runs ${program}`;
	return { command: shellJoin(remote.argv), cwd, reason: stated === null ? what : `${what}; ${stated}` };
}

async function planOpen(
	args: Record<string, unknown>,
	snapshot: TerminalSnapshot,
	workspace: string,
): Promise<TerminalAdmission> {
	const kindArg = text(args, "kind");
	if (kindArg === undefined || !(TERMINAL_KINDS as ReadonlyArray<string>).includes(kindArg))
		return refused(`action=open needs kind, one of ${TERMINAL_KINDS.join(", ")}`);
	const kind = kindArg as TerminalKind;
	for (const key of KIND_ARG_NAMES)
		if (args[key] !== undefined && !KIND_ARGS[kind].includes(key))
			return refused(`${key} does not apply to kind=${kind}`);
	const remote = await hostTabFor(args, kind);
	if (typeof remote === "string") return refused(remote);
	const taskBoard = kind === "dashboard" && args.run === undefined;
	const dest = placementFor(args, snapshot, taskBoard && !args.hidden && snapshot.find("self")?.place ? "float" : "tab");
	if (typeof dest === "string") return refused(dest);
	const { placement, near, asks } = dest;
	const hidden = placement.where === "parked";
	const where = placement.where === "parked" ? "tab" : placement.where;
	if (where === "float" && (kind === "panos" || (kind === "dashboard" && !taskBoard)))
		return refused("a PanCode session or fleet board opens in a tab or split");
	if (hidden && kind === "panos") return refused(`kind=panos does not open hidden: ${SESSION_STAYS_SHOWN}`);
	const name = remote?.name ?? text(args, "name") ?? freeTerminalName(snapshot, kind);
	const nameProblem = terminalNameProblem(name);
	if (nameProblem !== null) return refused(nameProblem);
	if (snapshot.find(name) !== undefined) return refused(`'${name}' already names a surface; choose another name`);
	// A host tab's cwd is a path on that host; the ssh that attaches to it starts in the workspace.
	const cwdArg = remote === undefined ? text(args, "cwd") : undefined;
	const cwd = cwdArg === undefined ? workspace : isAbsolute(cwdArg) ? cwdArg : resolve(workspace, cwdArg);
	const cwdProblem = await directoryProblem(cwd);
	if (cwdProblem !== null) return refused(cwdProblem);
	if (snapshot.owned >= TERMINAL_OWNED_CAP)
		asks.push(`open a surface past this session's ${TERMINAL_OWNED_CAP} open ones (it has ${snapshot.owned})`);
	const plan: TerminalOpenPlan = {
		name,
		kind,
		where,
		cwd,
		...(kind === "dashboard" ? { board: taskBoard ? ("task" as const) : ("fleet" as const) } : {}),
		...(hidden ? { hidden } : {}),
		...(remote !== undefined ? { remote } : {}),
		...("target" in placement ? { nearId: placement.target } : {}),
		...("ratio" in placement && placement.ratio !== undefined ? { ratio: placement.ratio } : {}),
		...(placement.where === "float" && args.rect !== undefined ? { rect: placement.rect } : {}),
	};
	const placed = { kind: "open" as const, near: near ?? null, snapshot, asks };
	if (kind === "panos" && remote !== undefined) {
		if (asks.length > 0)
			return refused(
				`a host tab opens only as a new tab or beside a surface this session opened, within its ${TERMINAL_OWNED_CAP} open surfaces`,
			);
		const task = text(args, "task");
		if (task?.includes("\0")) return refused("task cannot contain a NUL byte");
		if (task !== undefined && task.length > TERMINAL_TASK_MAX)
			return refused(`task is over ${TERMINAL_TASK_MAX} characters; put the detail in a file and name it`);
		const hostPlan = { ...plan, ...(task !== undefined ? { task } : {}) };
		return { ...placed, plan: hostPlan, shell: hostShell(remote, cwd, null) };
	}
	if (kind === "panos") {
		const task = text(args, "task");
		if (task?.includes("\0")) return refused("task cannot contain a NUL byte");
		if (task !== undefined && task.length > TERMINAL_TASK_MAX)
			return refused(`task is over ${TERMINAL_TASK_MAX} characters; put the detail in a file and name it`);
		return { ...placed, plan: { ...plan, ...(task !== undefined ? { task } : {}) } };
	}
	if (kind === "command") {
		const command = text(args, "command");
		if (command === undefined) return refused("kind=command needs command");
		if (command.includes("\0")) return refused("command cannot contain a NUL byte");
		// The command's card is the unsandboxed-bash one; a second, operator-only reason would not show on it.
		if (asks.length > 0)
			return refused(
				`a command opens only as a new tab or beside a surface this session opened, within its ${TERMINAL_OWNED_CAP} open surfaces`,
			);
		const reason = unsandboxedReason(args);
		if (reason === null)
			return refused(
				`kind=command needs ${UNSANDBOXED_REASON_ARG}: the command runs in a terminal tab as the operator, outside the sandbox, and the operator reads why on the approval card`,
			);
		const shell = remote !== undefined ? hostShell(remote, cwd, reason) : { command, cwd, reason };
		return { ...placed, plan: { ...plan, command }, shell };
	}
	const refKey = kind === "pancode-view" ? "session" : "run";
	const ref = text(args, refKey);
	if (ref === undefined && kind !== "dashboard") return refused(`kind=${kind} needs ${refKey}`);
	if (ref !== undefined && !VIEW_REF.test(ref)) return refused(`${refKey} '${ref}' is not an id`);
	const target = ref === undefined ? {} : kind === "pancode-view" ? { session: ref } : { run: ref };
	// A worker tab Panos opens is its own to clean up: the view closes it once the run has ended (#68).
	const cleanup = kind === "worker-view" && where === "tab" ? { closesAfterRun: true } : {};
	return { ...placed, plan: { ...plan, ...target, ...cleanup } };
}

async function resolveTerminalAdmission(
	args: Record<string, unknown>,
	deps: TerminalToolDeps,
): Promise<TerminalAdmission> {
	if (deps.host.surfaceUnavailable !== null) return { kind: "unavailable", reason: deps.host.surfaceUnavailable };
	const action = text(args, "action");
	if (action !== undefined && isArrangeAction(action)) return refused(arrangeActionRefusal(action));
	// A misnamed argument would otherwise be dropped and its default used: `folder` opened a session in the workspace.
	const known = Object.keys(terminalToolSurface.parameters.properties);
	const unknown = Object.keys(args).filter((key) => !known.includes(key));
	if (unknown.length > 0)
		return refused(`terminal takes no ${unknown.join(", ")}; its arguments are ${known.join(", ")}`);
	if (action === undefined || !(TERMINAL_ACTIONS as ReadonlyArray<string>).includes(action))
		return refused(`action is one of ${TERMINAL_ACTIONS.join(", ")}`);
	if (args.host !== undefined && action !== "open") return refused("host applies only to action=open");
	if (action === "list") return { kind: "list" };
	if (action === "close" && text(args, "name")?.toLowerCase() === TERMINAL_ALL) return { kind: "close-all" };
	const listed = await deps.host.snapshot();
	if (!listed.ok)
		return listed.kind === "unavailable" ? { kind: "unavailable", reason: listed.error } : refused(listed.error);
	if (action === "open") return await planOpen(args, listed.snapshot, deps.workspace());
	const name = text(args, "name");
	if (name === undefined) return refused(`action=${action} needs name; action=list shows the names`);
	const entry = listed.snapshot.find(name);
	if (entry === undefined) return refused(`no surface is named '${name}'; action=list shows the names`);
	return planTarget(action as TargetAction, entry, args, listed.snapshot, deps.workspace());
}

async function resolveArrangeAdmission(
	args: Record<string, unknown>,
	deps: TerminalToolDeps,
): Promise<ArrangeAdmission> {
	if (deps.host.surfaceUnavailable !== null) return { kind: "unavailable", reason: deps.host.surfaceUnavailable };
	const action = text(args, "action");
	if (action !== undefined && (TERMINAL_ACTIONS as ReadonlyArray<string>).includes(action))
		return { kind: "refused", message: `action=${action} is on the terminal tool` };
	const known = Object.keys(arrangeToolSurface.parameters.properties);
	const unknown = Object.keys(args).filter((key) => !known.includes(key));
	if (unknown.length > 0)
		return {
			kind: "refused",
			message: `arrange takes no ${unknown.join(", ")}; its arguments are ${known.join(", ")}`,
		};
	if (action === undefined || !isArrangeAction(action))
		return { kind: "refused", message: `action is one of ${ARRANGE_ACTIONS.join(", ")}` };
	const listed = await deps.host.snapshot();
	if (!listed.ok)
		return listed.kind === "unavailable"
			? { kind: "unavailable", reason: listed.error }
			: { kind: "refused", message: listed.error };
	let entry: TerminalEntry | undefined;
	if (action !== "next-waiting") {
		const name = text(args, "name");
		if (name === undefined)
			return { kind: "refused", message: `action=${action} needs name; terminal action=list shows the names` };
		entry = listed.snapshot.find(name);
		if (entry === undefined)
			return { kind: "refused", message: `no surface is named '${name}'; terminal action=list shows the names` };
	}
	const planned = planArrange(action, entry, args, listed.snapshot, {
		describe: describeTerminalEntry,
		notOwned,
		tabRunsSession,
		placementFor,
		ratioOf,
		sessionStaysShown: SESSION_STAYS_SHOWN,
	});
	return planned.kind === "arrange" ? { ...planned, snapshot: listed.snapshot } : planned;
}

function makeAdmissionHooks<T extends { readonly kind: string; readonly asks?: ReadonlyArray<string> }>(
	map: WeakMap<Record<string, unknown>, T>,
	resolve: (args: Record<string, unknown>) => Promise<T>,
	onError: (message: string) => T,
): Pick<ToolSpec, "resolveAdmissionFacts" | "confirmationFor" | "disposeAdmissionArguments"> {
	return {
		async resolveAdmissionFacts(rawArgs) {
			const bound: Record<string, unknown> = { ...rawArgs };
			let admission: T;
			try {
				admission = await resolve(rawArgs);
			} catch (error) {
				admission = onError(error instanceof Error ? error.message : String(error));
			}
			map.set(bound, admission);
			return bound;
		},
		confirmationFor(args): ToolConfirmation | undefined {
			const admission = map.get(args);
			if (!admission?.asks || admission.asks.length === 0) return undefined;
			return {
				ruleId: TERMINAL_SURFACE_RULE_ID,
				detail: `The agent asks to ${admission.asks.join(", and to ")}.`,
				hints: [],
			};
		},
		disposeAdmissionArguments(args) {
			map.delete(args);
		},
	};
}

/**
 * Admission for the `terminal` tool: resolve every name to the surface it means now, bind that to the arguments,
 * and ask the operator for anything this session does not own or past its cap. The ask is operator-only: the
 * operator's other tabs and sessions are theirs, so neither the safety judge nor yolo answers it.
 */
export function createTerminalAdmissionHooks(
	deps: TerminalToolDeps,
): Pick<ToolSpec, "resolveAdmissionFacts" | "confirmationFor" | "disposeAdmissionArguments"> {
	return makeAdmissionHooks(admissions, (rawArgs) => resolveTerminalAdmission(rawArgs, deps), refused);
}

/** Same surface resolution and operator-only ownership asks for `arrange` behind the gateway. */
export function createArrangeAdmissionHooks(
	deps: TerminalToolDeps,
): Pick<ToolSpec, "resolveAdmissionFacts" | "confirmationFor" | "disposeAdmissionArguments"> {
	return makeAdmissionHooks(
		arrangeAdmissions,
		(rawArgs) => resolveArrangeAdmission(rawArgs, deps),
		(message): ArrangeAdmission => ({ kind: "refused", message }),
	);
}

function shellCall(shell: ShellEffect): ClassifierCall {
	return {
		tool: ToolNames.Bash,
		args: {
			command: shell.command,
			cwd: shell.cwd,
			unsandboxed: true,
			...(shell.reason !== undefined ? { [UNSANDBOXED_REASON_ARG]: shell.reason } : {}),
		},
	};
}

const TERMINAL_DESCRIPTION =
	"Manage window tabs/panes by name (self, owned, ext-<n>); mutations return changed rows. " +
	`Owned ops are free up to ${TERMINAL_OWNED_CAP} open; foreign surfaces ask the operator. ` +
	"open: panos (peer session), worker-view, dashboard (task float without run; fleet board with run), pancode-view, command. " +
	"send is free only on views opened here; message sessions via agents.";

const ARRANGE_DESCRIPTION =
	"Rearrange tabs and panes in the PanCode window or an attended terminal multiplexer (herdr, tmux, Zellij) using the same surface names terminal(action='list') shows (self, owned names, ext-<n>). " +
	"Every mutating action returns the changed rows after the window confirms it. " +
	"move places an existing pane without restarting it (and with where=float sets a float's rect). " +
	"resize sets a tiled pane's split share (0.1..0.9). " +
	"hide takes a tab or pane out of the strip without restarting it; show brings a hidden tab back (a PanCode session is never hidden). " +
	"reorder moves a tab in the strip. group puts a tab in a group, fold folds a group into one stack, pin and color decorate a tab, mark sets the status mark of a tab or pane. " +
	"stack raises or lowers a float. zoom lets one pane fill its tab while others keep running. swap exchanges two panes. " +
	"layout reads a tab's arrangement (omit layout), or applies one read earlier to the same panes. next-waiting focuses the next pane waiting for input. " +
	"Owned surfaces are free; foreign surfaces and tabs with foreign panes ask the operator. " +
	"On self only resize, layout read, and zoom (without foreign panes) are free; reorder, group, fold, pin, color, and layout apply ask; move, hide, show, mark, swap, and stack are refused. " +
	"Older windows and multiplexers report fewer fields and say which actions they do not support.";

/** The model's direct door to PanTerm tabs and panes; admission and execution share the facts bound above. */
export const terminalToolSurface = {
	name: ToolNames.Terminal,
	description: TERMINAL_DESCRIPTION,
	parameters: Type.Object({
		action: StringEnum([...TERMINAL_ACTIONS]),
		name: Type.Optional(Type.String({ description: "open: new name; others: surface name." })),
		kind: Type.Optional(StringEnum([...TERMINAL_KINDS])),
		where: Type.Optional(
			StringEnum([...TERMINAL_PLACEMENTS, "hidden"], {
				description: "open: placement (default tab; task board: float).",
			}),
		),
		hidden: Type.Optional(Type.Boolean({ description: "open command/view tab hidden." })),
		near: Type.Optional(Type.String({ description: "open split/float target (default self)." })),
		cwd: Type.Optional(Type.String({ description: "open: dir (default workspace)." })),
		host: Type.Optional(
			Type.String({ description: "open on fleet host via ssh tmux pc-<name> (panos/command; abs cwd for panos)." }),
		),
		task: Type.Optional(Type.String({ description: "open panos: initial task if given, sent by mail." })),
		run: Type.Optional(Type.String({ description: "open worker-view/dashboard: run or ledger id." })),
		session: Type.Optional(Type.String({ description: "open pancode-view: session id." })),
		command: Type.Optional(Type.String({ description: "open command: shell command." })),
		[UNSANDBOXED_REASON_ARG]: Type.Optional(
			Type.String({ description: "open command: why unsandboxed (shown to operator)." }),
		),
		text: Type.Optional(
			Type.String({
				description: "title: tab title (empty resets) or pane label; send: verbatim keys (real CR \\r for Enter).",
			}),
		),
		ratio: Type.Optional(Type.Number({ description: "open split share 0.1..0.9." })),
		rect: Type.Optional(
			Type.Object(
				{
					x: Type.Number(),
					y: Type.Number(),
					width: Type.Number(),
					height: Type.Number(),
				},
				{ description: "open float (only when asked): thousandths 0..1000, default 667,0,333,500." },
			),
		),
	}),
	// Intercept arrange actions before wire enum validation so a live model call gets the one-line redirect to arrange.
	modelArguments: {
		prepare(args) {
			const action = text(args, "action");
			if (action !== undefined && isArrangeAction(action)) throw new Error(`terminal: ${arrangeActionRefusal(action)}`);
			return args;
		},
		restore(args) {
			return args;
		},
	},
	safetyCall(args) {
		const admission = admissions.get(args);
		// Arguments admission never resolved fail closed: whatever could run a shell line is judged as one.
		if (admission === undefined) {
			const host = text(args, "host");
			if (args.action === "open" && host !== undefined) {
				const remoteCommand = args.kind === "command" ? text(args, "command") : undefined;
				const reason = unsandboxedReason(args);
				return shellCall({
					command: shellJoin(["ssh", "--", host, ...(remoteCommand !== undefined ? [remoteCommand] : [])]),
					cwd: process.cwd(),
					...(reason !== null ? { reason } : {}),
				});
			}
			if (args.action === "open" && args.kind === "command" && typeof args.command === "string")
				return shellCall({
					command: args.command,
					cwd: typeof args.cwd === "string" && args.cwd.trim().length > 0 ? args.cwd.trim() : process.cwd(),
					...(unsandboxedReason(args) !== null ? { reason: unsandboxedReason(args) as string } : {}),
				});
			if (args.action === "send" && typeof args.text === "string")
				return shellCall({ command: args.text, cwd: process.cwd() });
			return undefined;
		}
		if ((admission.kind === "open" || admission.kind === "target") && admission.shell !== undefined)
			return shellCall(admission.shell);
		return undefined;
	},
} satisfies ToolSurface;

/** Secondary window-arrangement actions behind the gateway, sharing surface names and ownership asks with `terminal`. */
export const arrangeToolSurface = {
	name: ToolNames.Arrange,
	description: ARRANGE_DESCRIPTION,
	parameters: Type.Object({
		action: StringEnum([...ARRANGE_ACTIONS], { description: "What to arrange." }),
		name: Type.Optional(
			Type.String({
				description:
					"Surface name from terminal(action='list') (self, owned name, or ext-<n>). layout takes a tab or a pane for its tab; next-waiting takes no name.",
			}),
		),
		where: Type.Optional(
			StringEnum([...TERMINAL_PLACEMENTS, "hidden"], {
				description: "move: tab, hidden, split right/down near a tile, or float over near's tab.",
			}),
		),
		hidden: Type.Optional(Type.Boolean({ description: "move: true to hide the pane (equivalent to where='hidden')." })),
		near: Type.Optional(
			Type.String({
				description:
					"move: the surface to split or float over (default self). reorder before/after: the reference tab. swap: the other pane.",
			}),
		),
		ratio: Type.Optional(
			Type.Number({
				description: "move as a split, or resize: the pane's share, 0.1 to 0.9; resize answers the share the window set.",
			}),
		),
		rect: Type.Optional(
			Type.Object(
				{
					x: Type.Number(),
					y: Type.Number(),
					width: Type.Number(),
					height: Type.Number(),
				},
				{
					description:
						"move with where=float: the rectangle in thousandths of the tab (x+width and y+height at most 1000). Default 667,0,333,500.",
				},
			),
		),
		position: Type.Optional(
			StringEnum([...POSITION_VALUES], {
				description:
					"reorder: first, last, or before/after the tab named by near. stack: front, back, up or down among the floats of its tab.",
			}),
		),
		index: Type.Optional(
			Type.Number({
				description: "reorder: the tab's zero-based place in the strip. stack: the float's z, 1 is the back.",
			}),
		),
		group: Type.Optional(
			Type.String({
				description:
					"group: a group key that list shows (join it), a new label (start one), auto (the opener's group) or none (stand alone).",
			}),
		),
		on: Type.Optional(
			Type.Boolean({
				description: "fold, pin, zoom: true (default) or false to undo. fold false returns the group to automatic folding.",
			}),
		),
		color: Type.Optional(
			StringEnum([...TAB_COLOR_VALUES], { description: "color: the tab's colour; default clears it." }),
		),
		status: Type.Optional(
			StringEnum([...MARK_STATUS_VALUES], { description: "mark: the status mark of a tab or pane; idle clears it." }),
		),
		layout: Type.Optional(
			Type.Object(
				{},
				{
					additionalProperties: true,
					description: "layout: omit to read a tab's arrangement; pass a value read earlier to apply it to the same panes.",
				},
			),
		),
	}),
} satisfies ToolSurface;
