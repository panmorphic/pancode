// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseRouteTarget } from "../../core/routes.js";
import { isRecord } from "../../core/type-guards.js";
import { dispatchJobRecipe } from "../../domains/agents/dispatch-jobs.js";
import type { AgentSpec } from "../../domains/agents/spec.js";
import { admissionDiagnostic } from "../../domains/dispatch/admission-diagnostic.js";
import { asksForMutation, classifyAgentTask } from "../../domains/dispatch/agent-candidates.js";
import type { CheckoutRootLookup } from "../../domains/dispatch/worktree/task-worktree.js";
import { declaresWrites, dispatchTaskArgs, parseJsonStringArg } from "../dispatch-arguments.js";
import type { ToolInvokeOptions } from "../registry/contract.js";

type Operator = NonNullable<ToolInvokeOptions["dispatchOperator"]>;
type Pins = { host?: string; route?: string };
type Mention = { at: number; field: keyof Pins; value: string };

const NEGATION =
	/\b(?:not|no|never|without|avoid|skip|don['’]?t|instead of|rather than|nicht|ohne|kein(?:e|en|em|er|es)?)\b/iu;
const WORKTREE =
	/(?<![\w./\\-])(?:(?:in|use|using|create|give each)\s+(?:(?:a|an|its|their|own|separate|isolated|task)\s+)*|(?:isolated|own|separate|eigen\w*|isoliert\w*)\s+(?:task[ -])?)worktrees?(?![\w/\\-]|\.\w)/iu;
const PATH =
	/(?<![\p{L}\p{N}_.:/\\-])(?:\.\/)?(?:[\p{L}\p{N}_.+-]+\/)+[\p{L}\p{N}_.+-]+|(?<![\p{L}\p{N}_.:/\\-])[\p{L}\p{N}_+-]+\.[\p{L}\p{N}_.+-]+/gu;
const LOCAL = /(?<![\w./\\-])(?:here|hier|on this machine|auf diesem rechner|auf dieser maschine)(?![\w/\\-]|\.\w)/iu;
const FIELDS = ["host", "route"] as const;

function pathKey(token: string): string {
	return token.replace(/^\.\//u, "").replace(/[./]+$/u, "");
}

// Keep offsets: the same route can belong to several different files. A host
// inside a path, route or filename is not a separate placement instruction.
function mentions(operator: Operator): Mention[] {
	const { text } = operator.message;
	const found: Mention[] = [];
	const word = /[`"']?([\w.-]+)[`"']?(?=$|[\s,;:!?)\]])/uy;
	const separator = /(?:\s*,\s*(?:(?:and|und)\s+)?|\s+(?:and|und)\s+)/iuy;
	for (const cue of text.matchAll(/(?<![\p{L}\p{N}_./\\-])(hosts?|on|auf|sur|en)\s+/giu)) {
		word.lastIndex = cue.index + cue[0].length;
		for (;;) {
			const id = word.exec(text)?.[1]?.replace(/\.$/u, "");
			if (!id || (id !== "local" && !operator.knownHost(id))) break;
			found.push({ at: cue.index, field: "host", value: id });
			if (cue[1]?.toLowerCase() !== "hosts") break;
			separator.lastIndex = word.lastIndex;
			if (!separator.test(text)) break;
			word.lastIndex = separator.lastIndex;
		}
	}
	for (const match of text.matchAll(/(?<![\p{L}\p{N}_.:/\\-])[\w.-]+\/[\w.:/@+-]+/gu)) {
		const value = match[0].replace(/[.:]+$/u, "");
		const target = parseRouteTarget(value);
		if (target?.model && operator.knownRoute(target.connection, target.model))
			found.push({ at: match.index, field: "route", value });
	}
	return found.sort((a, b) => a.at - b.at);
}

function taskPaths(item: Record<string, unknown>): Set<string> {
	const paths = new Set<string>();
	if (typeof item.task === "string") for (const match of item.task.matchAll(PATH)) paths.add(pathKey(match[0]));
	if (isRecord(item.intent)) {
		for (const key of ["read_roots", "write_roots", "relevant_paths", "expected_outputs"]) {
			const values = item.intent[key];
			if (Array.isArray(values)) for (const value of values) if (typeof value === "string") paths.add(pathKey(value));
		}
	}
	return paths;
}

function values(raw: unknown): string[] {
	const value = parseJsonStringArg(raw);
	return Array.isArray(value)
		? value.filter((entry): entry is string => typeof entry === "string")
		: typeof value === "string"
			? [value]
			: [];
}

function matches(field: keyof Pins, actual: string, wanted: string): boolean {
	if (actual.trim() === wanted) return true;
	if (field === "host") return false;
	const a = parseRouteTarget(actual);
	const b = parseRouteTarget(wanted);
	return (
		!!a &&
		!!b &&
		a.connection === b.connection &&
		a.model === b.model &&
		(b.thinkingLevel === null || a.thinkingLevel === b.thinkingLevel)
	);
}

const SENDS =
	/\b(?:send|dispatch|use|start|launch|spawn|deploy|assign|ask|run|schick\w*|sende\w*|starte\w*|nimm|nutze\w*|verwende\w*|beauftrage\w*)\b/iu;
const COUNT =
	"(?:an?|one|two|three|four|five|six|seven|eight|nine|ten|\\d{1,2}|another|ein(?:e|en|em)?|zwei|drei|vier|fünf|sechs|sieben|acht|neun|zehn)";

/** The one agent the operator told Panos to send ("send four testers"); null when the message sends none or names several. */
function sentAgent(text: string, specs: ReadonlyArray<AgentSpec>): AgentSpec | null {
	const named = new Set<AgentSpec>();
	let sends = false;
	for (const spec of specs) {
		if (spec.audience === "internal" || !/^[\w-]+$/u.test(spec.id)) continue;
		const mention = new RegExp(
			`(?<![\\w./\\\\-])${COUNT}\\s+(?:[\\w-]+\\s+){0,2}?${spec.id}(?:s|n|en)?(?![\\w/\\\\-]|\\.\\w)`,
			"giu",
		);
		for (const match of text.matchAll(mention)) {
			const clause =
				text
					.slice(0, match.index)
					.split(/[,;:\n]|[.!?]\s/u)
					.at(-1) ?? "";
			if (NEGATION.test(clause)) return null;
			// "Send four testers, one tester per host" names its agent twice and sends it once.
			sends ||= SENDS.test(clause);
			named.add(spec);
		}
	}
	const [only] = named;
	return sends && named.size === 1 && only !== undefined ? only : null;
}

/**
 * The agent the operator named, for each task that names none. A change goes to it only when it can write and is no
 * specialist for another job: "send a tester, then fix what fails" leaves the fix to the fix's own recipe.
 */
export function fillOperatorAgent(
	text: string,
	args: Record<string, unknown>,
	specs: ReadonlyArray<AgentSpec>,
): string[] {
	const { tasks } = args;
	if (!Array.isArray(tasks) || args.mode === "council") return [];
	const items = tasks.map((_, index) => dispatchTaskArgs(args, index) ?? {});
	if (items.every((item) => item.agent !== undefined)) return [];
	const spec = sentAgent(text, specs);
	if (spec === null || items.some((item) => item.agent !== undefined && item.agent !== spec.id)) return [];
	const specialist = (["add-tests", "docs"] as const).some((job) => dispatchJobRecipe(job) === spec.id);
	const notices: string[] = [];
	args.tasks = tasks.map((task: unknown, index) => {
		const item = items[index] ?? {};
		if (item.agent !== undefined || typeof item.task !== "string") return task;
		const suits =
			!(declaresWrites(item) || asksForMutation(item.task)) ||
			(spec.capabilityClass === "workspace-edit" &&
				(!specialist || dispatchJobRecipe(classifyAgentTask(item.task).job) === spec.id));
		if (!suits) return task;
		notices.push(`[dispatch normalize] tasks[${index}] agent ${spec.id}: from the operator's message.`);
		return { ...(isRecord(task) ? task : { task }), agent: spec.id };
	});
	return notices;
}

/** Change only the fresh argument container. A single ambiguous or contradictory
 * assignment leaves the entire batch untouched, including worktree placement. */
export function normalizeOperatorTargets(
	operator: Operator,
	args: Record<string, unknown>,
	workspace: string,
	checkoutRoot: CheckoutRootLookup,
): { notices: string[] } | { refusal: string } {
	const tasks = args.tasks;
	if (!Array.isArray(tasks) || !tasks.length || args.mode === "council") return { notices: [] };
	const text = operator.message.text;
	const targets = mentions(operator);
	if (!targets.length && !LOCAL.test(text) && !WORKTREE.test(text)) return { notices: [] };
	const items = tasks.map((_, index) => dispatchTaskArgs(args, index) ?? {});
	const owners = new Map<string, number | null>();
	for (const [index, item] of items.entries()) {
		for (const path of taskPaths(item)) owners.set(path, owners.has(path) ? null : index);
	}
	const wanted = { host: new Set<string>(), route: new Set<string>() };
	// An assignment to a named file cannot also satisfy an unanchored mention
	// of the same host/model in a different clause.
	const unbound = { host: new Set<string>(), route: new Set<string>() };
	const pins = items.map((): Pins => ({}));
	let uncertain = false;
	let worktree = false;
	let cursor = 0;
	let start = 0;
	for (const boundary of text.matchAll(/[,;\n]|[.!?](?=\s|$)|\s+(?:and|und)\s+|$/giu)) {
		const clause = text.slice(start, boundary.index);
		const offset = start;
		start = boundary.index + boundary[0].length;
		const group = { host: new Set<string>(), route: new Set<string>() };
		const routeOffsets = new Set<number>();
		while (cursor < targets.length) {
			const target = targets[cursor];
			if (!target || target.at >= boundary.index) break;
			group[target.field].add(target.value);
			if (target.field === "route") routeOffsets.add(target.at - offset);
			cursor++;
		}
		const negated = NEGATION.test(clause);
		if (!negated && WORKTREE.test(clause)) worktree = true;
		const here = LOCAL.test(clause);
		if (!here && !group.host.size && !group.route.size) continue;
		const paths = new Set<string>();
		for (const match of clause.matchAll(PATH)) {
			const path = pathKey(match[0]);
			if (!path || path.split("/").includes("..") || routeOffsets.has(match.index)) continue;
			if (owners.has(path) || existsSync(join(workspace, path))) paths.add(path);
		}
		// "Its result comes back here" describes landing, not a worker placement.
		if (here && (paths.size || group.route.size)) group.host.add("local");
		if (!group.host.size && !group.route.size) continue;
		const ambiguous = negated || group.host.size > 1 || group.route.size > 1 || paths.size !== 1;
		for (const field of FIELDS) {
			for (const value of group[field]) {
				wanted[field].add(value);
				if (ambiguous) unbound[field].add(value);
			}
		}
		if (ambiguous) continue;
		const index = owners.get([...paths][0] ?? "");
		const pin = index == null ? undefined : pins[index];
		if (!pin) {
			uncertain = true;
			continue;
		}
		for (const field of FIELDS) {
			const [value] = group[field];
			if (!value) continue;
			if (pin[field] !== undefined && pin[field] !== value) {
				pin[field] = "?";
				uncertain = true;
			} else pin[field] = value;
		}
	}

	const account = (entry: Record<string, unknown>) => {
		for (const field of FIELDS)
			for (const value of values(entry[field]))
				for (const named of unbound[field]) if (matches(field, value, named)) unbound[field].delete(named);
	};
	account(args);
	if (isRecord(args.review)) account(args.review);
	if (args.mode === "compete") {
		if (isRecord(args.judge)) account(args.judge);
		if (Array.isArray(args.candidates))
			for (const candidate of args.candidates) account(isRecord(candidate) ? candidate : { route: candidate });
	}
	const notices: string[] = [];
	const placed = tasks.map((task: unknown, index) => {
		const item = items[index];
		const pin = pins[index];
		if (!item || !pin) return task;
		account(item);
		const patch: Pins = {};
		const fields: string[] = [];
		for (const field of FIELDS) {
			const value = pin[field];
			if (value === undefined || value === "?") continue;
			if (Object.hasOwn(item, field)) {
				const sent = values(item[field]);
				if (sent.length !== 1 || !matches(field, sent[0] ?? "", value)) uncertain = true;
				continue;
			}
			patch[field] = value;
			fields.push(`${field} ${value}`);
		}
		if (!fields.length) return task;
		notices.push(`[dispatch normalize] tasks[${index}] ${fields.join(", ")}: from the operator's message.`);
		return { ...(isRecord(task) ? task : { task }), ...patch };
	});
	const needsTree = worktree && args.worktree !== true && !items.some((item) => item.worktree === true);
	const addTree =
		needsTree && !items.some((item) => Object.hasOwn(item, "worktree")) && checkoutRoot(workspace) !== null;
	if (uncertain || unbound.host.size || unbound.route.size || (needsTree && !addTree)) {
		const named = [
			...(wanted.host.size ? [`tasks[i].host: ${[...wanted.host].join(", ")}`] : []),
			...(wanted.route.size ? [`tasks[i].route: ${[...wanted.route].join(", ")}`] : []),
			...(needsTree ? ["worktree: true"] : []),
		];
		const hints = items.map((item, index) => {
			const task =
				typeof item.task === "string" ? item.task.slice(0, 120).trim().split(/\s+/u).slice(0, 10).join(" ") : "";
			const fields = {
				...(wanted.host.size ? { host: pins[index]?.host ?? item.host ?? "?" } : {}),
				...(wanted.route.size ? { route: pins[index]?.route ?? item.route ?? "?" } : {}),
				...(needsTree ? { worktree: true } : {}),
			};
			return `tasks[${index}] ${JSON.stringify(task)}: ${JSON.stringify(fields)}`;
		});
		return {
			refusal: admissionDiagnostic(
				`dispatch: nothing started. The operator's targets are missing, ambiguous or contradicted: ${named.join("; ")}. Resubmit with these fields on each item, replacing "?" from the operator's message: ${hints.join("; ")}`,
			),
		};
	}
	if (notices.length) args.tasks = placed;
	if (addTree) {
		args.worktree = true;
		notices.push("[dispatch normalize] worktree: true from the operator's message.");
	}
	return { notices };
}
