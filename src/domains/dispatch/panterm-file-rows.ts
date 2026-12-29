// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path, { posix } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parentPort } from "node:worker_threads";
import { shellQuote } from "../../core/shell-quote.js";
import type { PantermListRow } from "../../lib/panterm/control-types.js";
import type { FilePlace } from "./panterm-file-io.js";

interface Entry {
	name: string;
	inside: boolean;
	link: boolean;
}

const safe = (s: string) => Buffer.byteLength(s) <= 4096 && !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(s);
const status = ["status", "--porcelain=v1", "-z", "--no-renames", "--ignored=matching", "--", "."];
const prefix = ["rev-parse", "--show-prefix"];
const port = parentPort;
const live = new Map<string, AbortController>();

async function localEntries(dir: string): Promise<Entry[]> {
	const entries = await readdir(dir, { withFileTypes: true });
	const root = await realpath(dir);
	const rows: Entry[] = [];
	for (const entry of entries) {
		let inside = entry.isDirectory();
		let link = false;
		if (entry.isSymbolicLink()) {
			const name = path.join(dir, entry.name);
			inside = (await stat(name).catch(() => null))?.isDirectory() ?? false;
			const target = await realpath(name).catch(() => "");
			link = !target.startsWith(path.join(root, path.sep));
		}
		rows.push({ name: entry.name, inside, link });
	}
	return rows;
}

async function remote(place: FilePlace, signal: AbortSignal) {
	const { hostGit, onHost } = await import("./panterm-file-io.js");
	const target = place.path ? shellQuote(place.path) : '"$HOME"';
	const command = [
		`cd ${target} || exit 1`,
		`printf '%s\\0%s\\0' "$HOME" "$PWD"`,
		`find . -mindepth 1 -maxdepth 1 -printf '%f\\0%y%Y\\0' || exit 1`,
		`printf '\\0'`,
		hostGit(prefix),
		`printf '\\0'`,
		hostGit(status),
	].join("; ");
	const [home, dir, ...fields] = (await onHost(place.host, command, signal)).split("\0");
	if (!home?.startsWith("/") || !dir?.startsWith("/") || !safe(home) || !safe(dir)) throw new Error("Invalid location");
	const entries: Entry[] = [];
	let i = 0;
	while (fields[i]) {
		const name = fields[i++] ?? "";
		const type = fields[i++] ?? "";
		if (!name.includes("/")) entries.push({ name, inside: type.endsWith("d"), link: type.startsWith("l") });
	}
	return { home, dir, entries, base: fields[i + 1] ?? "", changes: fields.slice(i + 2).join("\0") };
}

function marks(base: string, changes: string): Map<string, string> {
	const result = new Map<string, string>();
	const root = base.replace(/\n$/u, "");
	for (const field of changes.split("\0")) {
		const file = field.slice(3);
		if (field.startsWith("!! ") && file.endsWith("/") && root.startsWith(file)) result.set("", "!");
		if (!file.startsWith(root)) continue;
		const name = file.slice(root.length).split("/")[0];
		const code = field.slice(0, 2).trim();
		if (!name || !code) continue;
		const mark = code === "??" ? "?" : code === "!!" ? "!" : code.includes("U") ? "U" : (code[0] ?? "");
		if (!result.has(name) || mark === "M" || result.get(name) === "!") result.set(name, mark);
	}
	return result;
}

function page(place: FilePlace, dir: string, home: string, entries: Entry[], git: Map<string, string>) {
	const paths = place.host ? posix : path;
	const parent = paths.dirname(dir);
	const title = dir === home ? "~" : dir.startsWith(home + paths.sep) ? `~${dir.slice(home.length)}` : dir;
	const filter = place.filter.toLowerCase();
	const keep = new Set(place.expanded);
	const matches = entries.filter(({ name, inside }) => {
		if (!place.hidden && name.startsWith(".")) return false;
		if (filter && !name.toLowerCase().includes(filter) && !(inside && keep.has(paths.join(dir, name)))) return false;
		return safe(name) && Buffer.byteLength(dir) + Buffer.byteLength(name) < 4096;
	});
	matches.sort((a, b) => Number(b.inside) - Number(a.inside) || a.name.localeCompare(b.name));
	const rows: PantermListRow[] = [
		{
			id: ":root",
			title,
			note: dir === parent ? "" : parent,
			right: "",
			state: "",
			icon: "root",
			inside: false,
		},
	];
	for (const { name, inside, link } of matches.slice(0, 500)) {
		rows.push({
			id: paths.join(dir, name),
			title: name,
			inside,
			icon: inside ? "folder" : "file",
			note: link ? "link" : "",
			right: git.get(name) ?? git.get("") ?? "",
			state: "",
		});
	}
	if (matches.length > 500)
		rows.push({
			id: ":more",
			title: `500 of ${matches.length}. Type to filter`,
			inside: false,
			icon: "hint",
			note: "",
			right: "",
			state: "",
		});
	return rows;
}

// Directory watches can block on installation or silently miss changes on mounted
// drives. Poll only live questions, never overlap reads, and keep Git off the TUI.
async function watch(seq: string, place: FilePlace, signal: AbortSignal) {
	if (place.filter) await delay(place.host ? 150 : 60, undefined, { signal }).catch(() => undefined);
	let last = "";
	const send = (rows: PantermListRow[]) => {
		const next = JSON.stringify(rows);
		if (!signal.aborted && last !== next) port?.postMessage({ seq, rows });
		last = next;
	};
	let stamp = -1;
	let entries: Entry[] = [];
	let git = new Map<string, string>();
	let nextGit = 0;
	while (!signal.aborted) {
		try {
			if (place.host) {
				const result = await remote(place, signal);
				send(page(place, result.dir, result.home, result.entries, marks(result.base, result.changes)));
			} else {
				const dir = place.path || homedir();
				const modified = (await stat(dir)).mtimeMs;
				if (stamp !== modified) {
					entries = await localEntries(dir);
					stamp = modified;
					send(page(place, dir, homedir(), entries, git));
					nextGit = 0;
				}
				if (!signal.aborted && performance.now() >= nextGit) {
					const { localGit } = await import("./panterm-file-io.js");
					if (signal.aborted) return;
					const base = await localGit(dir, prefix, signal).catch(() => "");
					const changes = base ? await localGit(dir, status, signal).catch(() => "") : "";
					git = marks(base, changes);
					send(page(place, dir, homedir(), entries, git));
					nextGit = performance.now() + 3000;
				}
			}
		} catch {
			stamp = -1;
			send([{ id: ":error", title: "Cannot read folder", icon: "hint", note: "", right: "", state: "", inside: false }]);
		}
		if (!signal.aborted) await delay(place.host ? 5000 : 850, undefined, { signal }).catch(() => undefined);
	}
}

port?.on("message", ({ seq, place }: { seq: string; place?: FilePlace }) => {
	if (!place) {
		live.get(seq)?.abort();
		live.delete(seq);
		return;
	}
	const controller = new AbortController();
	live.set(seq, controller);
	void watch(seq, place, controller.signal);
});
