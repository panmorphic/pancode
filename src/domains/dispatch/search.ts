// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { basename, isAbsolute } from "node:path";
import { sha256Hex } from "../../core/hash.js";
import type { PantermListRow, PantermListSource } from "../../lib/panterm/control-types.js";
import { createRedactionTally, redactSecretsText } from "../../lib/secrets/redact.js";
import { type ConversationHit, type FindQuery, findConversations } from "../session/index.js";
import { openBeside } from "./panterm-files.js";

export interface SearchItem {
	row: PantermListRow;
	hit?: ConversationHit;
	path?: string;
	thread?: string;
}

export function searchRows(
	seq: string,
	query: FindQuery,
	threads: PantermListSource,
	files: PantermListSource,
	signal: AbortSignal,
	publish: (items: SearchItem[]) => void,
	warn: (message: string) => void,
) {
	const { cwd, session, text } = query;
	if (!text.trim() || !isAbsolute(cwd) || /[\p{Cc}\p{Cf}]/u.test(cwd + session + text)) return publish([]);
	const here: SearchItem[] = [];
	const said: SearchItem[] = [];
	let topics: SearchItem[] = [];
	let paths: SearchItem[] = [];
	let hereReady = !session;
	const ids = new Map<string, string>();
	function id(key: string) {
		const value = ids.get(key) ?? String(ids.size + 1);
		ids.set(key, value);
		return value;
	}
	const update = () => {
		if (hereReady && !signal.aborted) publish([...here, ...topics, ...said, ...paths]);
	};
	signal.addEventListener(
		"abort",
		() => {
			threads.cancel(seq);
			files.cancel(seq);
		},
		{ once: true },
	);
	threads.query({
		seq,
		kind: "search",
		place: JSON.stringify({ text, cwd }),
		async replace(rows) {
			topics = rows.map((row) => ({ thread: row.id, row: { ...row, id: id(`thread:${row.id}`) } }));
			update();
		},
	});
	files.query({
		seq,
		kind: "search",
		place: JSON.stringify({ cwd, session, filter: text, host: "", path: cwd }),
		async replace(rows) {
			paths = rows.map((row) => ({ path: row.id, row: { ...row, id: id(`file:${row.id}`) } }));
			update();
		},
	});
	void findConversations(query, signal, (batch) => {
		hereReady = true;
		for (const hit of batch) {
			const current = hit.session === session;
			const note = redactSecretsText(`${hit.title} · ${basename(hit.cwd) || hit.cwd}`, createRedactionTally());
			(current ? here : said).push({
				hit,
				row: {
					// A recalled selection must survive a different arrival order from the name sources.
					id: current ? `here:${sha256Hex(hit.turn)}` : id(`hit:${hit.session}:${hit.turn}`),
					icon: "session",
					inside: false,
					state: current ? "here" : "said",
					title: hit.snippet,
					note,
					right: String(hit.at),
				},
			});
		}
		update();
	}).catch(() => {
		if (!signal.aborted) warn("Could not read saved conversations.");
		hereReady = true;
		update();
	});
}

export function windowSearch(
	threads: PantermListSource,
	files: PantermListSource,
	warn: (message: string) => void,
): PantermListSource {
	let active: { seq: string; query: FindQuery; controller: AbortController; items: SearchItem[] } | undefined;
	return {
		query(question) {
			active?.controller.abort();
			const query: FindQuery = JSON.parse(question.place);
			const controller = new AbortController();
			active = { seq: question.seq, query, controller, items: [] };
			searchRows(
				question.seq,
				query,
				threads,
				files,
				controller.signal,
				(items) => {
					if (!active || active.controller !== controller) return;
					active.items = items;
					void question.replace(items.map((item) => item.row));
				},
				warn,
			);
		},
		cancel(seq) {
			if (active?.seq !== seq) return;
			active.controller.abort();
			active = undefined;
		},
		action(seq, id) {
			if (!active || active.seq !== seq) return warn("The search changed. Search again.");
			const item = active.items.find((item) => item.row.id === id);
			if (!item) return warn("That search result is no longer available.");
			if (item.thread) return threads.action(seq, item.thread);
			const { session, text } = active.query;
			const file = item.hit
				? { session: item.hit.session, cwd: item.hit.cwd, turn: item.hit.turn, text }
				: { host: "", path: item.path ?? "", mark: "" };
			void openBeside({ session }, file).catch(() => warn("Could not open the search result."));
		},
	};
}
