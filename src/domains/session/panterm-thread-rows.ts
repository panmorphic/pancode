// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { lstatSync, readdirSync, watch } from "node:fs";
import { basename, join } from "node:path";
import { parentPort } from "node:worker_threads";
import { isSafeId } from "../../core/safe-id.js";
import { readRegularFileSync, unlinkedStateDirectory } from "../../core/state-boundary.js";
import { pancodeStatePath } from "../../core/xdg.js";
import type { PantermListRow } from "../../lib/panterm/control-types.js";
import { createRedactionTally, redactSecretsText } from "../../lib/secrets/redact.js";
import type { SessionMeta } from "./contract.js";
import type { Thread } from "./thread-contract.js";
import { effectiveThreadId, parseThread } from "./thread-record.js";

const root = pancodeStatePath();
const headers = join(root, "threads");
const sessions = join(root, "sessions");
type SessionReader = Awaited<ReturnType<typeof loadSessionReader>>;
let reader: SessionReader | undefined;

// Named headers need neither a ledger reader nor the projection's message-redaction code.
async function loadSessionReader() {
	const [{ readSessionMetaFile }, { liveSessionOwner }, { projectThread }] = await Promise.all([
		import("../../engine/session.js"),
		import("../../lib/heartbeat/live-owner.js"),
		import("./thread-projection.js"),
	]);
	return { readSessionMetaFile, liveSessionOwner, projectThread };
}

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

const threads = new Map<string, Thread>();
const members = new Map<string, Map<string, SessionMeta>>();
const membership = new Map<string, string>();
const dirty = new Set<string>();
const topics = new Map<string, { at: number; rows: PantermListRow[] }>();
const searches = new Map<string, { text: string; cwd: string }>();

function names(seq: string) {
	const query = searches.get(seq);
	if (!query) return;
	const found: PantermListRow[] = [];
	const local = (id: string) => [...(members.get(id)?.values() ?? [])].some((m) => m.cwd === query.cwd);
	for (const [
		,
		{
			rows: [thread, ...children],
			at,
		},
	] of [...topics].sort(([a, x], [b, y]) => Number(local(b)) - Number(local(a)) || y.at - x.at)) {
		if (!thread || thread.state === "archived") continue;
		const title = redactSecretsText(thread.title, createRedactionTally());
		if (!title.toLowerCase().includes(query.text.toLowerCase())) continue;
		const member = children.find((row) => row.state === "live") ?? children[0];
		if (!member && !reader) continue;
		const action = member
			? { op: "resume", session: member.id }
			: { op: "start", target: { id: thread.id, revision: Number(thread.right) } };
		found.push({
			...thread,
			title,
			note: redactSecretsText(thread.note, createRedactionTally()),
			id: JSON.stringify(action),
			state: "thread",
			right: Number.isFinite(at) ? String(at) : "",
		});
		if (found.length === 12) break;
	}
	parentPort?.postMessage({ seq, rows: found });
}

function project(id: string) {
	const thread = threads.get(id);
	const group = members.get(id);
	if (!thread || (thread.titleSource !== "user" && !thread.goal && (group?.size ?? 0) < 2)) {
		topics.delete(id);
		return;
	}
	const projected = reader?.projectThread(thread, group ? [...group.values()] : [], signals);
	// Member folders are context, not permission to add writable roots to the thread.
	const folders = [...new Set([...(thread.resources?.folders ?? []), ...(projected?.folders ?? [])])];
	const forge = thread.links?.forge;
	const note = [
		folders.map((folder) => basename(folder) || folder).join(", "),
		thread.links?.local?.branch.slice("refs/heads/".length),
		forge && `${forge.kind === "pr" ? "PR" : "Issue"} ${forge.number}`,
	]
		.filter(Boolean)
		.join(" · ");
	const rows: PantermListRow[] = [
		{
			id: thread.id,
			icon: "thread",
			title: clean(projected?.title ?? thread.title ?? thread.goal ?? "Untitled goal"),
			note: clean(note),
			state: thread.disposition,
			right: String(thread.revision),
			inside: false,
		},
	];
	const now = Date.now();
	let at = Date.parse(thread.updatedAt);
	if (reader && projected)
		for (const member of projected.members) {
			const time = Date.parse(activity(member));
			at = Math.max(at, time);
			rows.push({
				id: member.id,
				icon: "session",
				title: clean(member.name || basename(member.cwd) || "Session"),
				note: id,
				right: Number.isFinite(time) ? String(time) : "",
				state: reader.liveSessionOwner(member) ? "live" : now - time < 7 * 86400000 ? "recent" : "older",
				inside: false,
			});
		}
	topics.set(id, { at, rows });
}

let rows: PantermListRow[] = [];
let generation = 0;
function page(offset: number, seq?: string) {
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
	if (offset) part.unshift({ id: ":append", icon: "append", title: "", note: "", right: "", state: "", inside: false });
	parentPort?.postMessage({ seq, rows: part });
}

function publish() {
	for (const id of dirty) project(id);
	dirty.clear();
	const next = [...topics.values()].sort((a, b) => b.at - a.at).flatMap((t) => t.rows);
	if (
		generation &&
		next.length === rows.length &&
		next.every((row, i) => row === rows[i] || JSON.stringify(row) === JSON.stringify(rows[i]))
	)
		return;
	rows = next;
	generation++;
	page(0);
	for (const seq of searches.keys()) names(seq);
}

function header(file: string) {
	const id = file.slice(0, -5);
	const path = join(headers, file);
	dirty.add(id);
	try {
		threads.set(id, parseThread(readRegularFileSync(path), id, path));
	} catch {
		// A missing or damaged header must not suppress unrelated topics.
		threads.delete(id);
	}
}

function forget(path: string) {
	const prior = membership.get(path);
	if (prior) {
		dirty.add(prior);
		const group = members.get(prior);
		group?.delete(path);
		if (!group?.size) members.delete(prior);
		membership.delete(path);
	}
}

function member(bucket: string, name: string, path: string) {
	if (!reader) return;
	forget(path);
	const read = reader.readSessionMetaFile(path, name);
	if (!read.ok || read.meta.id !== name || read.meta.cwdHash !== bucket) return;
	const meta = read.meta as SessionMeta;
	meta.lastActivityAt = activity(meta);
	const id = effectiveThreadId(meta);
	const group = members.get(id) ?? new Map<string, SessionMeta>();
	group.set(path, meta);
	members.set(id, group);
	membership.set(path, id);
	dirty.add(id);
}

// Atomic replacement can notify more than once. Watch the containing directory, never the replaced inode.
const pending = new Map<string, () => void>();
let timer: NodeJS.Timeout | undefined;
function enqueue(path: string, read: () => void) {
	pending.set(path, read);
	if (timer) return;
	timer = setTimeout(() => {
		timer = undefined;
		for (const refresh of pending.values()) refresh();
		pending.clear();
		if (dirty.size) publish();
	}, 25);
}

function observe(dir: string, changed: (name: string) => void) {
	try {
		const watcher = watch(dir, (_, file) => {
			if (file && isSafeId(file)) changed(file);
		});
		watcher.on("error", () => watcher.close());
		return watcher;
	} catch {
		// A session can vanish between enumeration and watch installation.
		return null;
	}
}

// Install each watch before enumerating its children. A newly created directory costs only its own subtree.
function subdirectories(dir: string, attach: (name: string, path: string) => () => void) {
	const children = new Map<string, () => void>();
	function sync(name: string) {
		const path = join(dir, name);
		if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) {
			if (!children.has(name)) children.set(name, attach(name, path));
		} else {
			children.get(name)?.();
			children.delete(name);
		}
	}
	const watcher = observe(dir, (name) => enqueue(join(dir, name), () => sync(name)));
	try {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.isDirectory()) children.set(entry.name, attach(entry.name, join(dir, entry.name)));
		}
	} catch {
		// A folder that cannot be read, or left between its listing and this read, has no sessions to show.
	}
	return () => {
		watcher?.close();
		for (const close of children.values()) close();
	};
}

function watchSessions() {
	return subdirectories(sessions, (bucket, folder) =>
		subdirectories(folder, (name, dir) => {
			const path = join(dir, "meta.json");
			const read = () => member(bucket, name, path);
			const watcher = observe(dir, (file) => {
				if (file === "meta.json") enqueue(path, read);
			});
			read();
			return () => {
				watcher?.close();
				pending.delete(path);
				forget(path);
			};
		}),
	);
}

function watchThreads() {
	const isHeader = (file: string) => file.startsWith("t_") && file.endsWith(".json");
	const watcher = observe(headers, (file) => {
		if (isHeader(file)) enqueue(join(headers, file), () => header(file));
	});
	const files = readdirSync(headers).filter(isHeader);
	let named = false;
	const previewAt = performance.now() + 3;
	for (const file of files) {
		header(file);
		if (!generation) {
			const thread = threads.get(file.slice(0, -5));
			named ||= thread?.titleSource === "user" || !!thread?.goal;
			if (named && performance.now() >= previewAt) publish();
		}
	}
	if (!generation && named) publish();
	return () => {
		watcher?.close();
		for (const id of threads.keys()) dirty.add(id);
		threads.clear();
	};
}

function follow(path: string, attach: () => () => void) {
	let close: (() => void) | undefined;
	return () => {
		if (unlinkedStateDirectory(root, path)) close ??= attach();
		else {
			close?.();
			close = undefined;
		}
	};
}

async function start() {
	const syncThreads = follow(headers, watchThreads);
	const syncSessions = follow(sessions, watchSessions);
	observe(root, (file) => {
		if (file === "threads") enqueue(headers, syncThreads);
		if (reader && file === "sessions") enqueue(sessions, syncSessions);
	});
	syncThreads();
	reader = await loadSessionReader();
	syncSessions();
	publish();
	for (const seq of searches.keys()) names(seq);
}

if (parentPort) {
	parentPort.on(
		"message",
		({
			seq,
			text,
			search,
			cancel,
		}: {
			seq: string;
			text?: string;
			search?: { text: string; cwd: string };
			cancel?: boolean;
		}) => {
			if (cancel) return searches.delete(seq);
			if (search) {
				searches.set(seq, search);
				return names(seq);
			}
			if (!text) return page(0, seq);
			const [, version, offset] = text.split(":");
			if (Number(version) === generation) page(Number(offset), seq);
		},
	);
	void start();
}
