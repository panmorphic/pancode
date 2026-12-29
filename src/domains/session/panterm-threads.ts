// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { type FSWatcher, readdirSync, watch } from "node:fs";
import { basename, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { relative } from "../../core/format-time.js";
import { readRegularFileSync, unlinkedStateDirectory } from "../../core/state-boundary.js";
import { pancodeStatePath } from "../../core/xdg.js";
import { createSessionAsync, readSessionMetaFile } from "../../engine/session.js";
import { liveSessionOwner } from "../../lib/heartbeat/live-owner.js";
import type { PantermListQuery, PantermListRow } from "../../lib/panterm/control-types.js";
import { openThreadTab } from "../../lib/panterm/thread-tabs.js";
import type { SessionMeta } from "./contract.js";
import type { Thread } from "./thread-contract.js";
import { projectThread } from "./thread-projection.js";
import type { TopicRef } from "./thread-store.js";
import { changeTopic, effectiveThreadId, observedTopic, parseThread, threadFolders } from "./thread-store.js";

interface Owner {
	current(): SessionMeta | null;
	create(): void;
}

type Action =
	| { op: "create"; name: string; fromTab?: boolean; session?: string }
	| { op: "move"; target: TopicRef | null; session: string }
	| { op: "rename"; target: TopicRef; name: string }
	| { op: "open" | "parked" | "settled" | "start"; target: TopicRef }
	| { op: "resume"; session: string };

const clean = (text: string) =>
	text
		.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, " ")
		.slice(0, 384)
		.replace(/\p{Cs}/gu, "");
const activity = (m: SessionMeta) => m.lastActivityAt ?? m.endedAt ?? m.lastCheckpointAt ?? m.createdAt;
const signals = {
	currentId: null,
	live: new Set<string>(),
	waiting: new Set<string>(),
	runs: [],
	evidence: { plan: "unknown", git: "unknown", reasons: [] },
} as const;

function directories(path: string) {
	try {
		return readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isDirectory());
	} catch {
		return [];
	}
}

function topicRows(thread: Thread, members: SessionMeta[]) {
	const projected = projectThread(thread, members, signals);
	// Member folders are context, not permission to add writable roots to the thread.
	const folders = [...new Set([...(thread.resources?.folders ?? []), ...projected.folders])];
	const forge = thread.links?.forge;
	const note = [
		folders.map((folder) => basename(folder) || folder).join(", "),
		thread.links?.local?.branch.slice("refs/heads/".length),
		forge && `${forge.kind === "pr" ? "PR" : "Issue"} ${forge.number}`,
	]
		.filter(Boolean)
		.join(" · ");
	const header: PantermListRow = {
		id: thread.id,
		icon: "thread",
		title: clean(projected.title),
		note: clean(note),
		state: thread.disposition,
		right: String(thread.revision),
		inside: false,
	};
	return { header, ordered: projected.members };
}

/** Read metadata only. Yield between short slices even on a cold catalog; never walk ledgers on the input loop. */
async function scan(
	signal: AbortSignal,
	observe: (path: string) => void,
	publish: (rows: PantermListRow[], members: Map<string, SessionMeta>) => void,
	initial: boolean,
) {
	const root = pancodeStatePath();
	const headers = join(root, "threads");
	const sessions = join(root, "sessions");
	const groups = new Map<string, { thread: Thread; members: SessionMeta[]; at: number }>();
	const now = Date.now();
	let deadline = performance.now() + 2;
	observe(root);
	observe(sessions);
	observe(headers);
	if (!unlinkedStateDirectory(root, headers)) return publish([], new Map());
	const files = readdirSync(headers);
	const preview: Thread[] = [];
	for (const file of files) {
		if (!file.startsWith("t_") || !file.endsWith(".json")) continue;
		if (performance.now() >= deadline) {
			// Named topics are real even before the membership walk. Never replace a good list with a preview on refresh.
			if (initial && files.length > 128 && preview.length) {
				preview.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
				publish(
					preview.slice(0, 24).map((thread) => topicRows(thread, []).header),
					new Map(),
				);
				initial = false;
			}
			await setImmediate();
			if (signal.aborted) return;
			deadline = performance.now() + 2;
		}
		const id = file.slice(0, -5);
		try {
			const path = join(headers, file);
			const thread = parseThread(readRegularFileSync(path), id, path);
			if (initial && (thread.titleSource === "user" || thread.goal)) preview.push(thread);
			groups.set(id, { thread, members: [], at: Date.parse(thread.updatedAt) });
		} catch {
			// A damaged header must not suppress unrelated topics.
		}
	}
	for (const bucket of directories(sessions)) {
		const folder = join(sessions, bucket.name);
		observe(folder);
		for (const entry of directories(folder)) {
			if (performance.now() >= deadline) {
				await setImmediate();
				if (signal.aborted) return;
				deadline = performance.now() + 2;
			}
			const read = readSessionMetaFile(join(folder, entry.name, "meta.json"), entry.name);
			if (!read.ok || read.meta.id !== entry.name || read.meta.cwdHash !== bucket.name) continue;
			const member = read.meta as SessionMeta;
			const group = groups.get(effectiveThreadId(member));
			if (!group) continue;
			member.lastActivityAt = activity(member);
			group.members.push(member);
			group.at = Math.max(group.at, Date.parse(member.lastActivityAt));
		}
	}
	const topics = [...groups.values()].filter(
		({ thread, members }) => thread.titleSource === "user" || thread.goal || members.length > 1,
	);
	topics.sort((a, b) => b.at - a.at);
	const rows: PantermListRow[] = [];
	const bySession = new Map<string, SessionMeta>();
	for (const { thread, members } of topics) {
		if (performance.now() >= deadline) {
			await setImmediate();
			if (signal.aborted) return;
			deadline = performance.now() + 2;
		}
		const { header, ordered } = topicRows(thread, members);
		rows.push(header);
		for (const member of ordered) {
			if (performance.now() >= deadline) {
				await setImmediate();
				if (signal.aborted) return;
				deadline = performance.now() + 2;
			}
			observe(join(sessions, member.cwdHash, member.id));
			bySession.set(member.id, member);
			rows.push({
				id: member.id,
				icon: "session",
				title: clean(member.name || basename(member.cwd) || "Session"),
				note: thread.id,
				right: relative(activity(member), now, { compact: true, fallback: "" }),
				state: liveSessionOwner(member) ? "live" : now - Date.parse(activity(member)) < 7 * 86400000 ? "recent" : "older",
				inside: false,
			});
		}
	}
	publish(rows, bySession);
}

export function threadLists(owner: Owner, warn: (text: string) => void) {
	const lists = new Map<string, { close(): void; action(text: string): void }>();
	const fail = (err: unknown) => warn(err instanceof Error ? err.message : String(err));

	async function act(text: string, members: Map<string, SessionMeta>) {
		const action: Action = JSON.parse(text);
		if (action.op === "create" || action.op === "move") {
			if (action.op === "create" && !action.fromTab)
				return changeTopic({ kind: "create", name: action.name, cwd: process.cwd() });
			if ((owner.current()?.id ?? "") !== action.session) throw new Error("This tab changed session; try again");
			if (!owner.current()) owner.create();
			const member = owner.current();
			if (!member) throw new Error("Start a session in this tab first");
			return action.op === "create"
				? changeTopic({ kind: "create", member, name: action.name, cwd: member.cwd })
				: changeTopic({ kind: "move", member, target: action.target });
		}
		if (action.op === "resume" || action.op === "start") {
			let member: SessionMeta;
			if (action.op === "resume") {
				const saved = members.get(action.session);
				if (!saved) throw new Error("Session no longer listed");
				member = saved;
			} else {
				const thread = observedTopic(action.target);
				const cwd = threadFolders(thread)[0];
				if (!cwd || thread.disposition === "archived") throw new Error("This thread needs an available home folder");
				const fresh = await createSessionAsync({ cwd, metaExtras: { threadId: thread.id } });
				await fresh.writer.close();
				member = fresh.meta;
			}
			// A same-titled sibling is not a match for a specific session.
			const opened = await openThreadTab({
				threadId: null,
				sessionId: member.id,
				home: member.cwd,
				title: "",
			});
			if (!opened.ok) throw new Error(opened.error);
			return;
		}
		return changeTopic({
			kind: "edit",
			target: action.target,
			edit: action.op === "rename" ? { kind: "rename", title: action.name } : { kind: "disposition", value: action.op },
		});
	}

	function query(question: PantermListQuery) {
		const watchers = new Map<string, FSWatcher>();
		const abort = new AbortController();
		let timer: NodeJS.Timeout | undefined;
		let running = false;
		let dirty = false;
		let members = new Map<string, SessionMeta>();
		let rows: PantermListRow[] = [];
		let generation = 0;
		function page(offset: number) {
			const part = rows.slice(offset, offset + 256);
			if (offset + part.length < rows.length)
				part.push({
					id: `next:${generation}:${offset + part.length}`,
					icon: "more",
					title: "",
					note: "",
					right: "",
					state: "",
					inside: false,
				});
			if (offset)
				part.unshift({ id: ":append", icon: "append", title: "", note: "", right: "", state: "", inside: false });
			void question.replace(part);
		}
		function update() {
			if (running) dirty = true;
			else timer ??= setTimeout(refresh, 35);
		}
		function observe(path: string) {
			if (watchers.has(path)) return;
			try {
				const watcher = watch(path, { persistent: false }, (_, file) => {
					if (path === pancodeStatePath() && file !== "sessions" && file !== "threads") return;
					if (!file?.includes(".") || file.endsWith(".json") || file === "catalog.lock") update();
				});
				watcher.on("error", () => watchers.delete(path));
				watchers.set(path, watcher);
			} catch {
				// The directory may not exist until its first write.
			}
		}
		async function refresh() {
			timer = undefined;
			running = true;
			try {
				await scan(
					abort.signal,
					observe,
					(next, sessions) => {
						members = sessions;
						rows = next;
						generation++;
						page(0);
					},
					generation === 0,
				);
			} catch (err) {
				fail(err);
			} finally {
				running = false;
				if (dirty && !abort.signal.aborted) update();
				dirty = false;
			}
		}
		lists.set(question.seq, {
			close() {
				abort.abort();
				clearTimeout(timer);
				for (const watcher of watchers.values()) watcher.close();
			},
			action(text) {
				if (text.startsWith("next:")) {
					const [, version, offset] = text.split(":");
					if (Number(version) === generation) page(Number(offset));
				} else void act(text, members).catch(fail);
			},
		});
		void refresh();
	}
	return {
		query,
		cancel(seq: string) {
			lists.get(seq)?.close();
			lists.delete(seq);
		},
		action(seq: string, text: string) {
			if (seq === "0") void act(text, new Map()).catch(fail);
			else lists.get(seq)?.action(text);
		},
	};
}
