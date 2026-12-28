// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { basename } from "node:path";
import { Type } from "typebox";
import { ToolNames } from "../core/tool-names.js";
import { errorText, isRecord } from "../core/type-guards.js";
import type { SessionMeta } from "../domains/session/contract.js";
import {
	type PreparedTaskBoardBatch,
	type TaskBoardMutation,
	type TaskBoardSnapshot,
	type TaskBoardStore,
	type TaskBoardTask,
	taskBoardCounts,
	unverifiedTaskChecks,
} from "../domains/session/task-board.js";
import type { Evidence, MemberRef, Thread, ThreadRow } from "../domains/session/thread-contract.js";
import {
	type UserTask,
	type UserTaskBatchTransition,
	type UserTasksStore,
	UserTasksStoreError,
} from "../domains/user-tasks/store.js";
import { StringEnum } from "../engine/ai.js";
import type { AskUserHandler, AskUserQuestion, AskUserResult } from "./ask-user.js";
import type { BuiltinToolSurface } from "./builtin-tool-catalog.js";
import {
	LIMITATION_REASON_TEXT,
	LIMITATION_REASONS,
	type LimitationRecord,
	OFF_ENUM_REASON,
	prepareLimitationOp,
	validateLimitationOp,
} from "./limitation.js";
import type { ToolInvokeOptions } from "./registry/contract.js";
import type { ToolResult } from "./tool-spec.js";

/**
 * The tasks tool: one batched surface for the session task board and typed
 * limitations (`op="limit"`). Every call takes `ops: [...]`, applied in order,
 * all or nothing, and persists at most ONE `taskLedger` row per call.
 */

const TASKS_OPS = ["plan", "add", "start", "done", "block", "drop", "pick", "list", "limit"] as const;
type TasksOp = (typeof TASKS_OPS)[number];

/** Plain-text status markers for model-facing output; the TUI owns glyphs. */
const STATUS_MARK: Record<TaskBoardTask["status"], string> = {
	pending: "[ ]",
	active: "[>]",
	completed: "[x]",
	blocked: "[!]",
	cancelled: "[-]",
};

/** The goal thread the current session belongs to; the host wires it so this tool never imports the store. */
export interface TasksThreadPort {
	/** The current session's bound goal, its visible members, its row projected with linked evidence and the caller's MemberRef; null without a session. Rejects on a malformed record. */
	read(): Promise<{
		thread: Thread;
		members: readonly SessionMeta[];
		row: ThreadRow;
		evidence: Evidence | null;
		member: MemberRef;
		/** The thread's folders in order (home first), each with why it cannot be a root now, or null. */
		folders: ReadonlyArray<{ path: string; problem: string | null }>;
	} | null>;
	/** Why settling now is refused (live work, operator input outstanding, another member busy), or null. */
	busy(row: ThreadRow): string | null;
	/** Persist Settled for `expected`; revalidates under the store lock and throws when stale. */
	settle(expected: MemberRef): Thread;
}

interface TasksToolDeps {
	board: TaskBoardStore;
	userTasks?: UserTasksStore;
	getSessionId?: () => string | null;
	thread?: TasksThreadPort;
	askUser?: AskUserHandler;
	/** True only when a human operator is attached; headless runs are false even with scripted answers. */
	interactive?: boolean;
	/** Worker surface: exposes and permits only `op="limit"` so workers gain no board or goal authority. */
	limitOnly?: boolean;
}

/**
 * Operator tasks this session may pick; a task handed to another session is that session's to deliver.
 * Matches `waitingOperatorTasks`: without a session, a task addressed to any session is not advertised.
 */
function waitingTrailer(tasks: ReadonlyArray<UserTask>, sessionId?: string | null): string[] {
	return tasks
		.filter(
			(task) =>
				task.status === "open" ||
				(task.status === "handed" && (task.handedSessionId === undefined || task.handedSessionId === (sessionId ?? null))),
		)
		.map(
			(task) =>
				`operator tasks waiting: ${task.id} ${JSON.stringify(task.title)} — durable status=${task.status}; ` +
				`not completed; pick only if this is the intended operator task, with ops=[{op:"pick", id:"${task.id}"}] before work`,
		);
}

function renderTaskBoardText(
	board: TaskBoardSnapshot,
	userTasks: ReadonlyArray<UserTask> = [],
	after?: TasksOp,
	sessionId?: string | null,
): string {
	const counts = taskBoardCounts(board);
	const lines: string[] = [`board "${board.title}" ${counts.completed}/${counts.total} done`];
	for (const task of board.tasks) {
		let line = `${STATUS_MARK[task.status]} ${task.id} ${task.title}`;
		if (task.origin === "user" && !task.userTaskId) line += " (the operator's step)";
		if (task.status === "completed" && task.evidence) line += ` — completion claim: ${task.evidence}`;
		const unverified = unverifiedTaskChecks(task);
		if (unverified) {
			const reasons = [
				...(unverified.failed.length > 0 ? [`failed: ${unverified.failed.join(", ")}`] : []),
				...(unverified.noRecordedPass.length > 0 ? [`no recorded pass: ${unverified.noRecordedPass.join(", ")}`] : []),
			];
			line += ` — completion unverified (required checks ${reasons.join("; ")})`;
		}
		if (task.status === "blocked" && task.reason) line += ` — blocked: ${task.reason}`;
		if (task.status === "cancelled" && task.reason) line += ` — dropped: ${task.reason}`;
		lines.push(line);
		for (const run of task.runs ?? [])
			lines.push(`  dispatched run ${run.id} (${run.agent}): ${run.outcome ?? "running"}`);
		const operatorTask = userTasks.find((item) => item.id === task.userTaskId);
		if (task.userTaskId) {
			lines.push(
				`  operator task ${task.userTaskId}: durable status=${operatorTask?.status ?? "unavailable"}; ` +
					`session=${operatorTask?.handedSessionId ?? "unlinked"}; board task=${operatorTask?.boardTaskId ?? "unlinked"}` +
					`${operatorTask?.status === "blocked" && operatorTask.blockedReason ? `; blocked reason=${operatorTask.blockedReason}` : ""}`,
			);
		}
		const outputs = operatorTask?.acceptance?.expectedOutputs;
		if (outputs?.length) lines.push(`  expected outputs: ${outputs.join(", ")}`);
		for (const item of task.requiredValidationEvidence ?? []) {
			const acceptance = item.id.startsWith(`${task.id}.acceptance.`);
			const check = item.command ?? item.description;
			if (acceptance && item.status === "required") {
				lines.push(
					`  acceptance requirement: ${check} (${item.notes ?? "pending"}; declaration only; execution status is in verification receipts)`,
				);
			} else {
				const label = acceptance
					? "acceptance result"
					: item.status === "required"
						? "validation requirement"
						: "validation result";
				lines.push(`  ${label}: ${check} (${item.status}${item.notes ? `; ${item.notes}` : ""})`);
			}
		}
	}
	if (after === "done") {
		lines.push("next: review this board; add any newly needed authorized step and drop any that no longer apply.");
	} else if ((after === "plan" || after === "start") && counts.open > 0) {
		lines.push(
			`next: carry out only operator-authorized work; use op="start" before working a pending task. ` +
				`An explicit request to start a demo or inspection authorizes read-only work within that request's scope without another approval. ` +
				`Block only tasks that propose unrequested file changes or await a real operator decision, naming that decision; continue other authorized tasks.`,
		);
	}
	lines.push(...waitingTrailer(userTasks, sessionId));
	return lines.join("\n");
}

function batchDetails(
	ops: ReadonlyArray<TasksOp>,
	board: TaskBoardSnapshot | null,
	limitations: ReadonlyArray<LimitationRecord>,
): Record<string, unknown> {
	const out: Record<string, unknown> = { ops: [...ops] };
	if (board !== null) {
		out.boardId = board.boardId;
		out.title = board.title;
		out.counts = taskBoardCounts(board);
		out.tasks = board.tasks.map((task) => ({ ...task }));
	}
	if (limitations.length > 0) out.limitations = limitations.map((item) => ({ ...item, paths: [...item.paths] }));
	return out;
}

const TOP_KEYS: ReadonlySet<string> = new Set(["ops", "scope"]);
const LIMIT_ONLY_TOP_KEYS: ReadonlySet<string> = new Set(["ops"]);

const OP_KEYS: Readonly<Record<TasksOp, ReadonlySet<string>>> = {
	plan: new Set(["op", "title", "tasks", "initialStatus", "note"]),
	add: new Set(["op", "tasks", "id", "initialStatus", "note"]),
	start: new Set(["op", "id"]),
	done: new Set(["op", "id", "note"]),
	block: new Set(["op", "id", "note"]),
	drop: new Set(["op", "id", "note"]),
	pick: new Set(["op", "id"]),
	list: new Set(["op"]),
	limit: new Set(["op", "scope", "reason", "paths"]),
};

// Keys small models guessed in place of the real ones (bt-22). Dropping them
// silently left `done` without its note and `start` without its id; refusing
// unknown keys names the exact key to use instead.
const OP_KEY_HINTS: Readonly<Record<string, string>> = {
	action: "op",
	task_id: "id",
	taskId: "id",
	task: "id",
	evidence: "note",
	verification: "note",
	summary: "note",
	notes: "note",
	comment: "note",
	result: "note",
	name: "title",
	steps: "tasks",
	items: "tasks",
	status: "initialStatus",
	initial_status: "initialStatus",
};

function opFailure(index: number, opLabel: string, reason: string, refusal?: string): ToolResult {
	const suffix = /nothing changed|nothing was recorded/iu.test(reason) ? "" : "; nothing changed";
	return {
		kind: "error",
		message: `tasks: op ${index + 1} (${opLabel}): ${reason}${suffix}`,
		...(refusal ? { details: { refusal } } : {}),
	};
}

function unknownTopKeyError(args: Record<string, unknown>, limitOnly: boolean): string | null {
	const allowed = limitOnly ? LIMIT_ONLY_TOP_KEYS : TOP_KEYS;
	const unknown = Object.keys(args).find((key) => !allowed.has(key));
	if (unknown === undefined) return null;
	if (limitOnly) {
		return `tasks: unknown key "${unknown}"; pass ops: [{ op: "limit", scope: "...", reason: "..." }]`;
	}
	return `tasks: unknown key "${unknown}"; tasks takes ops: [{ op: "...", ... }] and optional scope`;
}

function unknownOpKeyError(op: TasksOp, entry: Record<string, unknown>): string | null {
	const allowed = OP_KEYS[op];
	const unknown = Object.keys(entry).find((key) => key !== OFF_ENUM_REASON && !allowed.has(key));
	if (unknown === undefined) return null;
	if (unknown === "reason" && op !== "limit") return 'unknown key "reason"; use note';
	const hint = OP_KEY_HINTS[unknown];
	return hint ? `unknown key "${unknown}"; use ${hint}` : `unknown key "${unknown}" for op "${op}"`;
}

function stringArg(args: Record<string, unknown>, key: string): string | null {
	const value = args[key];
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function taskTitlesArg(args: Record<string, unknown>): string[] {
	const value = args.tasks;
	if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
	if (typeof value === "string" && value.trim().length > 0) return [value];
	return [];
}

function mutationFromOp(
	op: Exclude<TasksOp, "list" | "limit" | "pick">,
	entry: Record<string, unknown>,
): TaskBoardMutation | { error: string } {
	const initialStatus = entry.initialStatus;
	if (initialStatus !== undefined && initialStatus !== "pending" && initialStatus !== "blocked") {
		return { error: 'initialStatus must be pending or blocked, e.g. initialStatus="blocked"' };
	}
	const initial: { initialStatus?: "pending" | "blocked"; reason?: string } = {
		...(initialStatus ? { initialStatus } : {}),
		...(initialStatus === "blocked" ? { reason: stringArg(entry, "note") ?? "" } : {}),
	};
	switch (op) {
		case "plan": {
			const title = stringArg(entry, "title");
			if (!title) return { error: 'plan requires title (the board name), e.g. title="Fix the flaky test"' };
			return { op: "plan", title, tasks: taskTitlesArg(entry), ...initial };
		}
		case "add": {
			const after = stringArg(entry, "id");
			return { op: "add", tasks: taskTitlesArg(entry), ...(after ? { after } : {}), ...initial };
		}
		case "start":
		case "done":
		case "block":
		case "drop": {
			const id = stringArg(entry, "id");
			if (!id) return { error: `${op} requires id (e.g. id="t2")` };
			const note = stringArg(entry, "note");
			if (op === "start") return { op: "start", id };
			if (op === "done") return { op: "done", id, evidence: note ?? "" };
			if (op === "block") return { op: "block", id, reason: note ?? "" };
			return note ? { op: "drop", id, reason: note } : { op: "drop", id };
		}
	}
}

type BoardApplyResult = ReturnType<TaskBoardStore["apply"]>;

type LinkedBatchStep = {
	readonly opIndex: number;
	readonly transition: UserTaskBatchTransition;
};

function formatInboxTransitionError(step: LinkedBatchStep, sessionId: string | null, error: unknown): ToolResult {
	const { opIndex, transition } = step;
	const durable = error instanceof UserTasksStoreError ? error.task : undefined;
	if (transition.kind === "pick") {
		if (error instanceof UserTasksStoreError && error.code === "not_found") {
			return opFailure(opIndex, "pick", `operator task ${transition.id} was not found`);
		}
		if (durable && durable.status !== "open" && durable.status !== "handed") {
			return opFailure(opIndex, "pick", `operator task ${transition.id} is ${durable.status}; it cannot be picked`);
		}
		if (durable?.handedSessionId !== undefined && sessionId !== null && durable.handedSessionId !== sessionId) {
			return opFailure(
				opIndex,
				"pick",
				`operator task ${transition.id} is handed to session ${durable.handedSessionId}; only that session picks it`,
			);
		}
		return opFailure(opIndex, "pick", `could not pick operator task ${transition.id}: ${errorText(error)}`);
	}
	if (durable?.status === "dropped") {
		return opFailure(
			opIndex,
			transition.kind,
			`the operator dropped ${durable.id}; ${transition.boardTaskId} is unchanged. Drop it with op="drop" id="${transition.boardTaskId}" instead`,
		);
	}
	if (transition.kind === "block" && durable?.status === "done") {
		return opFailure(
			opIndex,
			"block",
			`operator task ${durable.id} is already done; ${transition.boardTaskId} is unchanged. Close it with op="done" or drop it with op="drop" instead of blocking it`,
		);
	}
	if (durable && durable.handedSessionId !== undefined && sessionId !== null && durable.handedSessionId !== sessionId) {
		return opFailure(
			opIndex,
			transition.kind,
			`the operator reassigned ${durable.id} to session ${durable.handedSessionId}; ${transition.boardTaskId} is unchanged and ${durable.id} stays with that session. Drop it with op="drop" id="${transition.boardTaskId}" instead`,
		);
	}
	return opFailure(opIndex, transition.kind, errorText(error));
}

const THREAD_OP_KEYS: ReadonlySet<string> = new Set(["op", "note"]);
const NO_GOAL = "tasks: no goal is bound to this session";
const SETTLE_OPTIONS = { settle: "Settle this goal", keep: "Keep it open" } as const;

type ThreadRead = NonNullable<Awaited<ReturnType<TasksThreadPort["read"]>>>;

function threadDetails(op: "list" | "done", thread: Thread, state: string): Record<string, unknown> {
	return { scope: "thread", ops: [op], threadId: thread.id, revision: thread.revision, state };
}

function linksSummary(thread: Thread): string | null {
	const { plan, local, forge } = thread.links ?? {};
	const parts = [
		...(plan ? [`plan root ${plan.rootId} in session ${plan.sessionId}`] : []),
		...(local ? [`branch ${local.branch} -> ${local.targetRef}`] : []),
		...(forge ? [`${forge.host}/${forge.owner}/${forge.repo} ${forge.kind} #${forge.number}`] : []),
	];
	return parts.length > 0 ? parts.join("; ") : null;
}

function evidenceReasons(evidence: Evidence | null): string {
	return evidence && evidence.reasons.length > 0 ? evidence.reasons.join("; ") : "no recorded evidence";
}

function foldersSummary({ folders }: ThreadRead): string {
	if (folders.length === 0) return "folders: none attached";
	const described = folders.map(
		({ path, problem }, index) =>
			`${path} (${index === 0 ? "home" : "root"}${problem === null ? "" : `, refused: ${problem}`})`,
	);
	return `folders: ${described.join(", ")}`;
}

function configSummary(thread: Thread): string {
	const { routes, autonomy } = thread.config ?? {};
	const set = [
		...Object.entries(routes ?? {}).map(
			([role, route]) => `route ${role} ${typeof route === "string" ? route : JSON.stringify(route)}`,
		),
		...(autonomy !== undefined ? [`autonomy ${autonomy}`] : []),
	];
	return set.length === 0
		? "config: none from this goal; settings come from project local, then user settings"
		: `config: this goal sets ${set.join(", ")}; anything unset comes from project local, then user settings`;
}

function renderThreadText(read: ThreadRead): string {
	const { thread, members, row, evidence, member } = read;
	const links = linksSummary(thread);
	const lines = [
		`goal ${JSON.stringify(row.title)} revision ${thread.revision}`,
		...(thread.goal ? [`stated goal: ${thread.goal}`] : []),
		`disposition: ${thread.disposition}`,
		`state: ${row.state}${row.reason ? ` (${row.reason})` : ""}`,
		...(links ? [`links: ${links}`] : []),
		foldersSummary(read),
		configSummary(thread),
		"members:",
		...members.map(
			(meta) =>
				`  ${meta.id} ${meta.name ?? "unnamed"} ${basename(meta.cwd) || "unknown"}${meta.id === member.sessionId ? " (this session)" : ""}`,
		),
		`progress: ${row.activeRuns} active runs, ${row.completedRuns} completed runs` +
			(row.steps ? `, ${row.steps.done}/${row.steps.total} goal steps` : ""),
		evidence ? `evidence: plan ${evidence.plan}, git ${evidence.git}; ${evidenceReasons(evidence)}` : "evidence: unknown",
	];
	return lines.join("\n");
}

/** Only the operator's own pick of the settle option confirms; scripted, automatic or timed-out rounds never do. */
function settleAnswer(result: AskUserResult): "confirmed" | "kept" | { refused: string } {
	if (result.unavailable || result.unscripted || result.noOperator) return { refused: "no operator could be asked" };
	if (result.timedOut) return { refused: "nobody answered in time" };
	if (result.cancelled) return "kept";
	const answer = result.answers.length === 1 ? result.answers[0] : undefined;
	if (answer?.auto || answer?.scripted) return { refused: "the answer was not the operator's own" };
	return answer?.options?.length === 1 && answer.options[0] === SETTLE_OPTIONS.settle ? "confirmed" : "kept";
}

/**
 * Goal-thread scope: single-op `ops: [{ op: "list" }]` reads the bound goal; `ops: [{ op: "done", note }]`
 * proposes settling it. Settling persists only on the attached operator's one-shot confirmation and a fresh read.
 */
async function runThreadScope(
	deps: TasksToolDeps,
	args: Record<string, unknown>,
	options: ToolInvokeOptions | undefined,
): Promise<ToolResult> {
	const topErr = unknownTopKeyError(args, false);
	if (topErr) return { kind: "error", message: topErr };
	if (!Array.isArray(args.ops) || args.ops.length !== 1 || !isRecord(args.ops[0])) {
		return {
			kind: "error",
			message: 'tasks: scope="thread" takes exactly one op: ops=[{ op: "list" }] or ops=[{ op: "done", note: "..." }]',
		};
	}
	const entry = args.ops[0];
	const op = typeof entry.op === "string" ? entry.op : "";
	const extra = Object.keys(entry).find((key) => !THREAD_OP_KEYS.has(key));
	if ((op !== "list" && op !== "done") || extra !== undefined) {
		const culprit = extra !== undefined ? `key "${extra}"` : `op "${op}"`;
		return {
			kind: "error",
			message: `tasks: scope="thread" takes only op="list" or op="done" with note; ${culprit} is not accepted`,
		};
	}
	const port = deps.thread;
	if (!port) return { kind: "error", message: NO_GOAL };
	const note = stringArg(entry, "note");
	if (op === "done" && !note) {
		return { kind: "error", message: 'tasks: scope="thread" done requires note, the reason the goal is complete' };
	}
	let first: ThreadRead | null;
	try {
		first = await port.read();
	} catch (error) {
		return { kind: "error", message: `tasks: could not read the goal: ${errorText(error)}` };
	}
	if (!first) return { kind: "error", message: NO_GOAL };
	if (op === "list") {
		return { kind: "ok", output: renderThreadText(first), details: threadDetails("list", first.thread, first.row.state) };
	}
	const title = JSON.stringify(first.row.title);
	if (first.row.state === "Settled" || first.row.state === "Archived") {
		return { kind: "error", message: `tasks: goal ${title} is already ${first.row.state}; nothing changed` };
	}
	const refusal = (read: ThreadRead): ToolResult | null => {
		const busy = port.busy(read.row);
		return busy ? { kind: "error", message: `tasks: goal ${title} cannot settle now: ${busy}; nothing changed` } : null;
	};
	try {
		const busy = refusal(first);
		if (busy) return busy;
	} catch (error) {
		return { kind: "error", message: `tasks: could not check the goal: ${errorText(error)}` };
	}
	if (!deps.interactive || !deps.askUser) {
		return {
			kind: "error",
			message:
				"tasks: settling a goal needs the operator's confirmation, and no operator can confirm here; tell the operator instead",
		};
	}
	const question: AskUserQuestion = {
		header: "Settle goal",
		question: [
			`Settle goal ${title} (revision ${first.thread.revision})?`,
			`Stated goal: ${first.thread.goal ?? "none"}`,
			`Evidence: ${evidenceReasons(first.evidence)}`,
			`Agent's reason: ${note}`,
		].join("\n"),
		options: [{ label: SETTLE_OPTIONS.settle }, { label: SETTLE_OPTIONS.keep }],
		// Opens on keeping it: an Enter that lands as the agent's card appears must not settle the goal.
		defaultOption: 1,
		fixedChoices: true,
	};
	let answer: ReturnType<typeof settleAnswer>;
	try {
		answer = settleAnswer(await deps.askUser([question], options));
	} catch (error) {
		return { kind: "error", message: `tasks: the operator could not be asked: ${errorText(error)}; nothing changed` };
	}
	if (answer === "kept") return { kind: "ok", output: "the operator kept the goal open; nothing changed" };
	if (answer !== "confirmed") {
		return { kind: "error", message: `tasks: goal ${title} was not settled: ${answer.refused}; nothing changed` };
	}
	try {
		const fresh = await port.read();
		const same =
			fresh !== null &&
			fresh.thread.id === first.thread.id &&
			fresh.thread.revision === first.thread.revision &&
			fresh.member.sessionId === first.member.sessionId &&
			fresh.member.threadId === first.member.threadId &&
			fresh.member.revision === first.member.revision;
		if (!same) return { kind: "error", message: "tasks: goal changed while waiting; nothing changed" };
		const busy = refusal(fresh);
		if (busy) return busy;
		const settled = port.settle(fresh.member);
		return {
			kind: "ok",
			output: `goal ${title} settled on the operator's confirmation; revision ${settled.revision}`,
			details: threadDetails("done", settled, "Settled"),
		};
	} catch (error) {
		return { kind: "error", message: `tasks: goal ${title} was not settled: ${errorText(error)}` };
	}
}

function prepareSingleOp(raw: unknown): unknown {
	if (!isRecord(raw)) return raw;
	const prepared: Record<string, unknown> = { ...raw };
	if (prepared.op === "limit") return prepareLimitationOp(prepared);
	const idPrefix = prepared.op === "pick" ? "u" : "t";
	if (prepared.id !== undefined) {
		if (typeof prepared.id === "number" && Number.isFinite(prepared.id)) prepared.id = `${idPrefix}${prepared.id}`;
		else if (typeof prepared.id === "string" && /^\d+$/.test(prepared.id.trim()))
			prepared.id = `${idPrefix}${prepared.id.trim()}`;
	}
	if (typeof prepared.tasks === "string" && prepared.tasks.trim().startsWith("[")) {
		try {
			const parsed = JSON.parse(prepared.tasks);
			if (Array.isArray(parsed)) prepared.tasks = parsed;
		} catch {
			// leave the raw string; taskTitlesArg treats it as one title
		}
	}
	if (Array.isArray(prepared.tasks)) {
		prepared.tasks = prepared.tasks.map((task: unknown) =>
			task !== null && typeof task === "object" && "title" in task && typeof task.title === "string" ? task.title : task,
		);
	}
	return prepared;
}

function prepareTasksArgs(args: Record<string, unknown>): Record<string, unknown> {
	const prepared: Record<string, unknown> = { ...args };
	if (typeof prepared.ops === "string" && prepared.ops.trim().startsWith("[")) {
		try {
			const parsed = JSON.parse(prepared.ops);
			if (Array.isArray(parsed)) prepared.ops = parsed;
		} catch {
			// leave malformed string for validation to refuse clearly
		}
	}
	if (prepared.scope === "thread") return prepared;
	if (Array.isArray(prepared.ops)) {
		prepared.ops = prepared.ops.map(prepareSingleOp);
	}
	return prepared;
}

function fullTasksParameters() {
	return Type.Object({
		ops: Type.Array(
			Type.Object({
				op: StringEnum(TASKS_OPS, {
					description: "plan, add, start, done, block, drop, pick, list, or limit.",
				}),
				title: Type.Optional(Type.String({ description: "Board title (plan)." })),
				tasks: Type.Optional(Type.Array(Type.String(), { description: "Task titles (plan, add)." })),
				initialStatus: Type.Optional(
					StringEnum(["pending", "blocked"], {
						description: "Initial state for plan/add; use blocked plus note for proposals awaiting a decision.",
					}),
				),
				id: Type.Optional(
					Type.String({
						description: 'Task id like "t2"; for add, the task to insert after; operator id "u2" for pick.',
					}),
				),
				note: Type.Optional(
					Type.String({
						description: "Completion claim with failed/unrun checks (done), or reason (block, drop, initialStatus=blocked).",
					}),
				),
				scope: Type.Optional(Type.String({ description: "limit: what could not be verified, in one sentence." })),
				reason: Type.Optional(
					StringEnum(LIMITATION_REASONS, {
						description: `limit: ${LIMITATION_REASON_TEXT.join("; ")}.`,
					}),
				),
				paths: Type.Optional(
					Type.Array(Type.String(), {
						description:
							"limit: repository-relative paths left unverified, for write-root the paths you need to write, or for remove the files to delete.",
					}),
				),
			}),
			{ minItems: 1, description: "Operations applied in order, all or nothing, stored as one board snapshot." },
		),
		scope: Type.Optional(
			StringEnum(["board", "thread"], {
				description: "board (default), or thread for this session's goal (single list or done op).",
			}),
		),
	});
}

function limitOnlyTasksParameters() {
	return Type.Object({
		ops: Type.Array(
			Type.Object({
				op: StringEnum(["limit"] as const, { description: 'Always "limit".' }),
				scope: Type.String({ description: "What could not be verified, in one sentence." }),
				reason: StringEnum(LIMITATION_REASONS, {
					description: `${LIMITATION_REASON_TEXT.join("; ")}.`,
				}),
				paths: Type.Optional(
					Type.Array(Type.String(), {
						description:
							"Repository-relative paths left unverified, for write-root the paths you need to write, or for remove the files to delete.",
					}),
				),
			}),
			{ minItems: 1, description: "Limitation operations applied in order, all or nothing." },
		),
	});
}

export function createTasksTool(deps: TasksToolDeps): BuiltinToolSurface {
	const limitOnly = deps.limitOnly === true;

	const runBoardBatch = async (rawArgs: Record<string, unknown>, options?: ToolInvokeOptions): Promise<ToolResult> => {
		const args = prepareTasksArgs(rawArgs);
		const topError = unknownTopKeyError(args, limitOnly);
		if (topError) return { kind: "error", message: topError };
		if (!Array.isArray(args.ops) || args.ops.length === 0) {
			return {
				kind: "error",
				message: limitOnly
					? 'tasks: ops must be a non-empty array of limit operations, e.g. ops=[{ op: "limit", scope: "...", reason: "write-root", paths: ["..."] }]'
					: `tasks: ops must be a non-empty array of operations (${TASKS_OPS.join(", ")})`,
			};
		}

		const allowedOps: ReadonlyArray<string> = limitOnly ? ["limit"] : TASKS_OPS;
		const sessionId = deps.getSessionId?.() ?? null;
		const sessionKey = options?.sessionId ?? options?.runId ?? "";
		const rawOps = args.ops;
		const hasNonLimitOp = rawOps.some((item) => !isRecord(item) || item.op !== "limit");
		const mayMutateBoard = rawOps.some((item) => isRecord(item) && item.op !== "limit" && item.op !== "list");

		let opNames: TasksOp[] = [];
		let limitations: LimitationRecord[] = [];
		let sawBoardOp = false;
		let lastBoardOp: TasksOp | undefined;
		let preparedBatch: PreparedTaskBoardBatch | null = null;
		let linkedSteps: LinkedBatchStep[] = [];
		let committedBoardResult: BoardApplyResult | undefined;

		const prepareAgainstInbox = (reconciledTasks: ReadonlyArray<UserTask>) => {
			opNames = [];
			limitations = [];
			sawBoardOp = false;
			lastBoardOp = undefined;
			preparedBatch = null;
			linkedSteps = [];
			committedBoardResult = undefined;
			const mutations: Array<{ opIndex: number; op: TasksOp; mutation: TaskBoardMutation }> = [];
			const pickedInBatch = new Set<string>();

			for (let index = 0; index < rawOps.length; index += 1) {
				const rawEntry = rawOps[index];
				if (!isRecord(rawEntry)) {
					return {
						ok: false as const,
						refused: opFailure(index, "unknown", "each entry in ops must be an object with an op field"),
					};
				}
				const rawOp = typeof rawEntry.op === "string" ? rawEntry.op : "";
				if (!allowedOps.includes(rawOp)) {
					const reason = limitOnly
						? `only op="limit" is permitted in this context (got "${rawOp}")`
						: `unknown op "${rawOp}"; expected one of ${TASKS_OPS.join(", ")}`;
					return { ok: false as const, refused: opFailure(index, rawOp || "unknown", reason) };
				}
				const op = rawOp as TasksOp;
				const keyErr = unknownOpKeyError(op, rawEntry);
				if (keyErr) return { ok: false as const, refused: opFailure(index, op, keyErr) };
				opNames.push(op);

				if (op === "limit") {
					const checked = validateLimitationOp(rawEntry, sessionKey);
					if (!checked.ok) {
						return { ok: false as const, refused: opFailure(index, "limit", checked.message, checked.refusal) };
					}
					limitations.push(checked.limitation);
					continue;
				}

				sawBoardOp = true;
				lastBoardOp = op;
				if (op === "list") continue;

				const entry =
					options?.turnConstraints?.mode === "proposal" && (op === "plan" || op === "add")
						? {
								...rawEntry,
								initialStatus: "blocked",
								note: stringArg(rawEntry, "note") ?? "Awaiting the operator's decision on this proposal.",
							}
						: rawEntry;

				if (op === "pick") {
					if (!deps.userTasks) {
						return { ok: false as const, refused: opFailure(index, "pick", "operator task inbox is unavailable") };
					}
					if (!sessionId) {
						return { ok: false as const, refused: opFailure(index, "pick", "pick requires an active session") };
					}
					const id = stringArg(entry, "id");
					if (!id || !/^u[1-9]\d*$/.test(id)) {
						return {
							ok: false as const,
							refused: opFailure(index, "pick", 'pick requires an operator task id (e.g. id="u3")'),
						};
					}
					if (pickedInBatch.has(id)) {
						return {
							ok: false as const,
							refused: opFailure(index, "pick", `operator task ${id} is already picked in this call`),
						};
					}
					const durable = reconciledTasks.find((task) => task.id === id);
					if (!durable) {
						return { ok: false as const, refused: opFailure(index, "pick", `operator task ${id} was not found`) };
					}
					if (durable.status !== "open" && durable.status !== "handed") {
						return {
							ok: false as const,
							refused: opFailure(index, "pick", `operator task ${id} is ${durable.status}; it cannot be picked`),
						};
					}
					if (durable.handedSessionId !== undefined && durable.handedSessionId !== sessionId) {
						return {
							ok: false as const,
							refused: opFailure(
								index,
								"pick",
								`operator task ${id} is handed to session ${durable.handedSessionId}; only that session picks it`,
							),
						};
					}
					pickedInBatch.add(id);
					mutations.push({
						opIndex: index,
						op: "pick",
						mutation: {
							op: "pick",
							title: durable.title,
							userTaskId: durable.id,
							...(durable.acceptance ? { verification: durable.acceptance.verification } : {}),
						},
					});
					continue;
				}

				const mutation = mutationFromOp(op, entry);
				if ("error" in mutation) return { ok: false as const, refused: opFailure(index, op, mutation.error) };
				mutations.push({ opIndex: index, op, mutation });
			}

			if (mutations.length === 0) return { ok: true as const, plan: null };
			const batch = deps.board.prepareBatch(mutations.map((item) => item.mutation));
			if (!batch.ok) {
				const culprit = mutations[batch.failedIndex];
				return {
					ok: false as const,
					refused: opFailure(culprit?.opIndex ?? batch.failedIndex, culprit?.op ?? "unknown", batch.message),
				};
			}
			const prepared = batch.prepared;
			preparedBatch = prepared;
			if (prepared === null) return { ok: true as const, plan: null };

			// Each link was resolved at its own simulation step in prepareBatch, never by looking up reusable tN ids.
			linkedSteps = prepared.linkedSteps.map((step): LinkedBatchStep => {
				const opIndex = mutations[step.mutationIndex]?.opIndex ?? step.mutationIndex;
				if (step.kind === "pick") {
					return { opIndex, transition: { kind: "pick", id: step.userTaskId, boardTaskId: step.rowId } };
				}
				if (step.kind === "done") {
					return {
						opIndex,
						transition: { kind: "done", id: step.userTaskId, boardTaskId: step.rowId, evidence: step.evidence },
					};
				}
				return {
					opIndex,
					transition: { kind: "block", id: step.userTaskId, boardTaskId: step.rowId, reason: step.reason },
				};
			});

			return {
				ok: true as const,
				plan: {
					transitions: linkedSteps.map((item) => item.transition),
					commitBoard() {
						committedBoardResult = prepared.commit();
						return committedBoardResult.ok
							? { ok: true as const }
							: { ok: false as const, message: committedBoardResult.message };
					},
				},
			};
		};

		let userTasks: ReadonlyArray<UserTask> = [];
		let alreadyDoneIds: ReadonlyArray<string> = [];

		if (!limitOnly && hasNonLimitOp && deps.userTasks) {
			const currentLinks =
				deps.board
					.snapshot()
					?.tasks.flatMap((task) =>
						task.userTaskId ? [{ userTaskId: task.userTaskId, boardTaskId: task.id, status: task.status }] : [],
					) ?? [];
			let batchOutcome: ReturnType<UserTasksStore["runBatch"]>;
			try {
				batchOutcome = deps.userTasks.runBatch(currentLinks, sessionId, { mayMutate: mayMutateBoard }, prepareAgainstInbox);
			} catch (error) {
				return { kind: "error", message: `tasks: could not update the operator task inbox: ${errorText(error)}` };
			}
			if (!batchOutcome.ok) {
				if ("refused" in batchOutcome) return batchOutcome.refused as ToolResult;
				if (batchOutcome.failedTransitionIndex !== undefined) {
					const step = linkedSteps[batchOutcome.failedTransitionIndex];
					if (step !== undefined) return formatInboxTransitionError(step, sessionId, batchOutcome.error);
				}
				if (batchOutcome.boardCommitted && committedBoardResult?.ok) {
					return {
						kind: "error",
						message: `tasks: board updated durably, but the operator inbox could not be saved: ${errorText(batchOutcome.error)}`,
						details: batchDetails(opNames, committedBoardResult.board, limitations),
					};
				}
				const why = batchOutcome.message ?? errorText(batchOutcome.error);
				return { kind: "error", message: `tasks: ${why}; nothing changed` };
			}
			userTasks = batchOutcome.tasks;
			alreadyDoneIds = batchOutcome.alreadyDoneIds;
		} else {
			const prepared = prepareAgainstInbox([]);
			if (!prepared.ok) return prepared.refused;
			if (prepared.plan !== null) {
				const committed = prepared.plan.commitBoard();
				if (!committed.ok) return { kind: "error", message: `tasks: ${committed.message}; nothing changed` };
			}
		}

		let finalBoard: TaskBoardSnapshot | null = null;
		let boardNotes: ReadonlyArray<string> = [];
		if (committedBoardResult !== undefined) {
			if (!committedBoardResult.ok) {
				return { kind: "error", message: `tasks: ${committedBoardResult.message}; nothing changed` };
			}
			finalBoard = committedBoardResult.board;
			boardNotes = committedBoardResult.notes;
		} else if (sawBoardOp) {
			finalBoard = deps.board.snapshot();
		}

		const operatorAlreadyDoneNotes = alreadyDoneIds.map((userTaskId) => {
			const rowId =
				linkedSteps.find((step) => step.transition.kind === "done" && step.transition.id === userTaskId)?.transition
					.boardTaskId ?? "linked row";
			return `note: the operator already marked ${userTaskId} done; ${rowId} is closed and the operator task is unchanged`;
		});

		// Render output cleanly for every op family that ran.
		const outputLines: string[] = [];
		for (const limitation of limitations) {
			const pathSuffix = limitation.paths.length > 0 ? ` paths=${limitation.paths.join(",")}` : "";
			outputLines.push(`limitation recorded: ${limitation.scope} (reason=${limitation.reason}${pathSuffix})`);
		}
		outputLines.push(...operatorAlreadyDoneNotes);
		for (const note of boardNotes) outputLines.push(`note: ${note}`);
		const autoStartedId = (preparedBatch as PreparedTaskBoardBatch | null)?.autoStartedId;
		if (autoStartedId) outputLines.push(`note: started next pending task ${autoStartedId}`);
		if (sawBoardOp) {
			if (finalBoard !== null) {
				const afterHint = lastBoardOp === "list" || lastBoardOp === "pick" ? undefined : lastBoardOp;
				outputLines.push(renderTaskBoardText(finalBoard, userTasks, afterHint, sessionId));
			} else {
				outputLines.push(
					'no task board yet; for an operator handoff, pick the intended uN before work; otherwise declare one with ops=[{op:"plan", title:"...", tasks:[...]}]',
					...waitingTrailer(userTasks, sessionId),
				);
			}
		}
		const output = outputLines.join("\n") + (sawBoardOp ? "" : "\n");
		return { kind: "ok", output, details: batchDetails(opNames, sawBoardOp ? finalBoard : null, limitations) };
	};

	const spec: BuiltinToolSurface = {
		name: ToolNames.Tasks,
		description: limitOnly
			? 'Record a needed check or boundary that could not run here with ops=[{op:"limit", scope, reason, paths?}]. ' +
				"Applied in order, all or nothing. The receipt stands in for validation evidence at the finish gate, " +
				'signals outside-write-root paths with reason="write-root", or asks the host to unlink exact-file roots with reason="remove".'
			: "Live session task board and limitation recorder. Takes ops: [...] applied in order, all or nothing, stored as one board snapshot. " +
				"Ops: plan, add, start, done, block, drop, pick, list, limit. " +
				"Use for 3+ authorized steps or any dispatched work: plan replaces the board; add appends or inserts after id; each row is one checkable step (dispatch and collection share a row). " +
				"start a row before work; mark rows done with a note of what you observed (naming failed or unrun checks) as soon as you check their results. " +
				"done automatically starts the next pending row unless the same call starts another. " +
				"Use limit (scope, reason, optional paths) to record a check this turn needed but could not run; the receipt stands in for validation evidence at the finish gate. " +
				"Read the returned board: add newly needed steps, drop moot ones. Use list if state is missing or stale. " +
				"block unfinished work with a reason or drop it; a done note is a claim, not a verification receipt. " +
				"For operator handoff, pick the intended uN before work, no others, and use its linked tN; CLI hand alone does not pick it. " +
				"Confirm the returned row is completed and the operator task done on the same session/board link; report IDs and states. " +
				"A self-created plan is not operator authorization; for proposal-only work, plan/add with initialStatus=blocked and a note naming the decision. " +
				'scope="thread" lists this session\'s goal (ops=[{op:"list"}]), or proposes settling it (ops=[{op:"done", note:"..."}]); only the operator\'s confirmation persists it.',
		parameters: limitOnly ? limitOnlyTasksParameters() : fullTasksParameters(),
		prepareArguments: prepareTasksArgs,
		run: runBoardBatch,
	};

	return {
		...spec,
		run: (args, options) => {
			if (args.scope === "thread") {
				if (limitOnly) {
					return Promise.resolve({
						kind: "error",
						message: 'tasks: scope="thread" is not permitted in this context; only op="limit" is allowed',
					});
				}
				return runThreadScope(deps, prepareTasksArgs(args), options);
			}
			if (args.scope !== undefined && args.scope !== "board") {
				return Promise.resolve({ kind: "error", message: 'tasks: scope must be "board" or "thread"' });
			}
			return spec.run(args, options);
		},
	};
}
