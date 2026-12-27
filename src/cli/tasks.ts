// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { acceptanceFromTaskFlags, TaskAcceptanceError } from "../domains/dispatch/task-acceptance.js";
import { assertHandTarget } from "../domains/user-tasks/hand-target.js";
import { formatUserTaskHandoff } from "../domains/user-tasks/handoff.js";
import {
	createUserTasksStore,
	type UserTask,
	type UserTaskEdit,
	type UserTaskPlacement,
	type UserTasksStore,
	UserTasksStoreError,
} from "../domains/user-tasks/store.js";
import { readCommand } from "./lib/flags.js";
import { jsonDocument, writeCliFailure } from "./lib/json-out.js";
import { leaves as tasksLeaves, spec as tasksSpec } from "./specs/tasks.js";

const HELP = `Usage:
${[tasksSpec, ...tasksLeaves.filter((leaf) => leaf.path[1] !== "list")].map((each) => `  pancode ${each.usage}`).join("\n")}

list hides done and dropped tasks by default; pass --all to include them.
--expect and --verify are repeatable. Check ids must be declared in package.json or .pancode/verifiers.yaml.
edit changes only what it names: text or --title retitles, --expect and --verify replace the whole acceptance,
and --clear-note and --clear-acceptance remove them. Only open, handed, picked or blocked tasks can be edited.
Every verb prints lines for a person by default. With --json, list and reorder print the task array, edit, hand,
block, unblock, done and remove print the task record, and add prints {"version":1,"task":{...}}.`;

const TASK_ID = /^u[1-9]\d*$/u;

/** One task as `pancode tasks` lists it: id, state, title, links, and any blocked reason or completion claim. */
function taskLine(task: UserTask): string {
	const links = [
		...(task.boardTaskId !== undefined ? [`board ${task.boardTaskId}`] : []),
		...(task.handedSessionId !== undefined ? [`session ${task.handedSessionId}`] : []),
	];
	const said = task.status === "blocked" ? task.blockedReason : task.status === "done" ? task.evidence : undefined;
	const reason = said ? ` — ${said}` : "";
	return `${task.id}  ${task.status}  ${task.title}${links.length > 0 ? `  (${links.join(", ")})` : ""}${reason}`;
}

/** A caller's mistake the declarations cannot say: exit 2, nothing written. */
class TaskUsageError extends Error {}

/** The uN a verb or a flag names; a malformed id is a usage error, not a lookup. */
function taskId(token: string): string {
	if (!TASK_ID.test(token)) throw new TaskUsageError(`expected a task id (uN), got '${token}'`);
	return token;
}

function printTask(task: UserTask, json: boolean): void {
	console.log(json ? JSON.stringify(task, null, 2) : taskLine(task));
}

function printTasks(tasks: ReadonlyArray<UserTask>, json: boolean): void {
	if (json) console.log(JSON.stringify(tasks, null, 2));
	else if (tasks.length === 0) console.log("no operator tasks in this project; add one: pancode tasks add <text>");
	else for (const task of tasks) console.log(taskLine(task));
}

function isClosedTask(task: UserTask): boolean {
	return task.status === "done" || task.status === "dropped";
}

function printList(tasks: ReadonlyArray<UserTask>, all: boolean, json: boolean): void {
	const visible = all ? tasks : tasks.filter((task) => !isClosedTask(task));
	if (json || visible.length > 0 || tasks.length === 0) printTasks(visible, json);
	else console.log(`no active operator tasks (${tasks.length} done/dropped hidden; pass --all to show them)`);
}

function editPatch({ flags, positional: [, ...words] }: TaskCommand<"edit">): UserTaskEdit {
	const { title = words.length > 0 ? words.join(" ") : undefined, note, expect = [], verify = [] } = flags;
	const acceptance = flags["clear-acceptance"] ? null : acceptanceFromTaskFlags(process.cwd(), expect, verify);
	const patch = {
		...(title !== undefined ? { title } : {}),
		...(note !== undefined ? { note } : flags["clear-note"] ? { note: null } : {}),
		...(acceptance !== undefined ? { acceptance } : {}),
	};
	if (Object.keys(patch).length === 0) {
		throw new TaskUsageError("name a change: --title, --note, --clear-note, --expect, --verify or --clear-acceptance");
	}
	return patch;
}

function placement({ before, after, top }: TaskCommand<"reorder">["flags"]): UserTaskPlacement {
	if (before !== undefined) return { before: taskId(before) };
	if (after !== undefined) return { after: taskId(after) };
	return { position: top ? "top" : "bottom" };
}

/** The session a hand names. */
function handSession(raw: string | undefined): string | undefined {
	if (raw === undefined) return undefined;
	const session = raw.trim();
	if (session.length === 0 || /\s/u.test(session)) {
		throw new TaskUsageError("--session requires a session id without whitespace");
	}
	assertHandTarget(process.cwd(), session);
	return session;
}

function hand(store: UserTasksStore, { flags, positional: [token] }: TaskCommand<"hand">): void {
	const id = taskId(token);
	const session = handSession(flags.session);
	const task = store.hand(id, session);
	printTask(task, flags.json === true);
	console.error(
		session === undefined
			? "CLI hand records the inbox state only; it does not start a session or submit the interactive /tasks hand turn. " +
					"Pass this pickup prompt to pancode run in the same project:\n" +
					formatUserTaskHandoff(task)
			: `CLI hand recorded the inbox state for session ${session}; a PanCode terminal on that session submits the pickup turn itself, ` +
					`or pass this pickup prompt to pancode run --resume ${session}:\n` +
					formatUserTaskHandoff(task),
	);
}

/** Usage errors and refused store changes exit 2; a missing task, an unreadable store or check catalog exits 1. */
function reportFailure(error: unknown, path: ReadonlyArray<string>, json: boolean): number {
	const message = error instanceof Error ? error.message : String(error);
	const code = error instanceof UserTasksStoreError ? error.code : null;
	const refused = error instanceof TaskUsageError || error instanceof TaskAcceptanceError;
	const usage = refused || code === "invalid_state" || code === "validation";
	writeCliFailure({ path, slug: usage ? "usage" : code === "not_found" ? "not_found" : "io", message, json });
	return usage ? 2 : 1;
}

type Verb = (typeof tasksLeaves)[number]["path"][1];
type TaskLeaf<V extends Verb> = Extract<(typeof tasksLeaves)[number], { readonly path: readonly ["tasks", V] }>;
type TaskCommand<V extends Verb> = Exclude<ReturnType<typeof readCommand<TaskLeaf<V>>>, number>;

/** What each verb does with its arguments once they are read. `done` and `remove` leave an odd id to the store. */
const VERBS: { readonly [V in Verb]: (store: UserTasksStore, command: TaskCommand<V>, json: boolean) => void } = {
	list: (store, { flags }, json) => printList(store.snapshot(), flags.all === true, json),
	add: (store, { flags, positional }, json) => {
		const acceptance = acceptanceFromTaskFlags(process.cwd(), flags.expect ?? [], flags.verify ?? []);
		const task = store.add(positional.join(" "), flags.note, acceptance);
		if (json) console.log(JSON.stringify(jsonDocument({ task })));
		else console.log(`logged operator task ${task.id}: ${task.title}`);
	},
	edit: (store, command, json) => printTask(store.edit(taskId(command.positional[0]), editPatch(command)), json),
	reorder: (store, { flags, positional: [id] }, json) => printTasks(store.reorder(taskId(id), placement(flags)), json),
	block: (store, { positional: [id, ...reason] }, json) => printTask(store.block(taskId(id), reason.join(" ")), json),
	unblock: (store, { positional: [id] }, json) => printTask(store.unblock(taskId(id)), json),
	done: (store, { positional: [id] }, json) => printTask(store.done(id), json),
	remove: (store, { positional: [id] }, json) => printTask(store.drop(id), json),
	hand,
};

function runVerb<V extends Verb>(spec: TaskLeaf<V>, args: ReadonlyArray<string>): number {
	const command = readCommand(spec, args, `${HELP}\n`);
	if (typeof command === "number") return command;
	const json = args.includes("--json");
	try {
		VERBS[spec.path[1] as V](createUserTasksStore({ cwd: process.cwd() }), command as TaskCommand<V>, json);
		return 0;
	} catch (error) {
		return reportFailure(error, spec.path, json);
	}
}

/** Without a verb `tasks` lists. */
export function runTasksCommand(argv: string[]): number {
	const [verb = "list", ...rest] = argv[0]?.startsWith("-") ? ["list", ...argv] : argv;
	const spec = tasksLeaves.find((leaf) => leaf.path[1] === verb);
	if (spec !== undefined) return runVerb(spec, rest);
	const json = argv.includes("--json");
	writeCliFailure({ path: ["tasks"], slug: "unknown_command", message: `unknown tasks command: ${verb}`, json });
	return 2;
}
