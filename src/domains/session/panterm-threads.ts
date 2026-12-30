// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { SHARE_ENV, Worker } from "node:worker_threads";
import { sourceWorkerUrl } from "../../core/source-worker-url.js";
import { createSessionAsync, readSessionMeta } from "../../engine/session.js";
import type { PantermListQuery, PantermListRow } from "../../lib/panterm/control-types.js";
import { openThreadTab } from "../../lib/panterm/thread-tabs.js";
import type { SessionMeta } from "./contract.js";
import type { TopicRef } from "./thread-store.js";
import { changeTopic, observedTopic, threadFolders } from "./thread-store.js";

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

export function threadLists(owner: Owner, warn: (text: string) => void) {
	const lists = new Map<string, PantermListQuery>();
	let worker: Worker | undefined;

	function receive({ seq, rows }: { seq?: string; rows: PantermListRow[] }) {
		if (seq) void lists.get(seq)?.replace(rows);
		else for (const question of lists.values()) if (question.kind !== "search") void question.replace(rows);
	}

	function start() {
		const workerUrl = import.meta.url.endsWith(".ts")
			? sourceWorkerUrl(new URL("./panterm-thread-rows.ts", import.meta.url))
			: new URL("./session/thread-rows.js", import.meta.url);
		const source = new Worker(workerUrl, { execArgv: [], env: SHARE_ENV });
		source.on("message", receive);
		source.once("error", () => {
			if (worker !== source) return;
			worker = undefined;
			warn("Could not read threads.");
		});
		source.unref();
		return source;
	}

	async function act(text: string) {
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
				member = readSessionMeta(action.session);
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

	return {
		query(question: PantermListQuery) {
			lists.set(question.seq, question);
			if (question.kind === "search") {
				worker ??= start();
				worker.postMessage({ seq: question.seq, search: JSON.parse(question.place) });
			} else if (worker) worker.postMessage({ seq: question.seq });
			else worker = start();
		},
		cancel(seq: string) {
			if (lists.get(seq)?.kind === "search") worker?.postMessage({ seq, cancel: true });
			if (!lists.delete(seq) || lists.size || !worker) return;
			worker.off("message", receive);
			void worker.terminate();
			worker = undefined;
		},
		action(seq: string, text: string) {
			if (seq !== "0" && !lists.has(seq)) return;
			if (text.startsWith("next:")) worker?.postMessage({ seq, text });
			else void act(text).catch((err) => warn(err instanceof Error ? err.message : String(err)));
		},
	};
}
