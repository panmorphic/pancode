// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path, { posix } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parentPort } from "node:worker_threads";
import { Minimatch } from "minimatch";
import { runCommandVector } from "../../core/safe-exec.js";
import { fallbackIgnoredDirs, rgIgnoreArgs } from "../../core/search-ignore.js";
import { shellQuote } from "../../core/shell-quote.js";
import type { PantermListRow } from "../../lib/panterm/control-types.js";
import { findExecutableOnPath } from "../../lib/programs/resolve.js";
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
const BACKGROUND_MS = 15_000;

interface Repository {
	controller: AbortController;
	listeners: Set<(changes: string) => void>;
	changes?: string;
}
const repositories = new Map<string, Repository>();

function gitPause(focused: boolean, started: number) {
	return Math.max(focused ? 3000 : BACKGROUND_MS, 20 * (performance.now() - started));
}

async function pollRepository(repo: Repository, root: string, focused: boolean) {
	const { signal } = repo.controller;
	const { localGit } = await import("./panterm-file-io.js");
	while (!signal.aborted) {
		const started = performance.now();
		const changes = await localGit(root, status, signal).catch(() => "");
		if (signal.aborted) return;
		const pause = gitPause(focused, started);
		if (changes !== repo.changes) {
			repo.changes = changes;
			for (const update of repo.listeners) update(changes);
		}
		await delay(pause, undefined, { signal }).catch(() => undefined);
	}
}

// Discover each worktree once per open folder. Its status is root-relative even
// for a subfolder, so all the questions in this pane can share one read.
async function followGit(
	dir: string,
	place: FilePlace,
	signal: AbortSignal,
	update: (git: Map<string, string>) => void,
) {
	const { localGit } = await import("./panterm-file-io.js");
	if (signal.aborted) return;
	const location = await localGit(dir, ["rev-parse", "--show-toplevel", "--show-prefix"], signal).catch(() => "");
	const [root, base] = location.split(/\r?\n/u);
	if (!root || base === undefined || !path.isAbsolute(root) || signal.aborted) return;
	const key = JSON.stringify([place.pane, place.focused, root]);
	let repo = repositories.get(key);
	if (!repo) {
		repo = { controller: new AbortController(), listeners: new Set() };
		repositories.set(key, repo);
		void pollRepository(repo, root, place.focused);
	}
	const listener = (changes: string) => update(marks(base, changes));
	repo.listeners.add(listener);
	signal.addEventListener(
		"abort",
		() => {
			repo.listeners.delete(listener);
			if (!repo.listeners.size) {
				repo.controller.abort();
				repositories.delete(key);
			}
		},
		{ once: true },
	);
	if (repo.changes !== undefined) listener(repo.changes);
}

async function localEntries(dir: string, signal: AbortSignal): Promise<Entry[]> {
	const entries = await readdir(dir, { withFileTypes: true });
	signal.throwIfAborted();
	const root = await realpath(dir);
	const rows: Entry[] = [];
	for (const entry of entries) {
		let inside = entry.isDirectory();
		let link = false;
		if (entry.isSymbolicLink()) {
			signal.throwIfAborted();
			const name = path.join(dir, entry.name);
			inside = (await stat(name).catch(() => null))?.isDirectory() ?? false;
			signal.throwIfAborted();
			const target = await realpath(name).catch(() => "");
			link = !target.startsWith(path.join(root, path.sep));
		}
		rows.push({ name: entry.name, inside, link });
	}
	return rows;
}

async function remote(place: FilePlace, signal: AbortSignal) {
	const { hostGit, onHost } = await import("./panterm-file-io.js");
	signal.throwIfAborted();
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
		if ((field.startsWith("!! ") || field.startsWith("?? ")) && file.endsWith("/") && root.startsWith(file))
			result.set("", field[0] ?? "");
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
	let following = false;
	while (!signal.aborted) {
		const started = performance.now();
		try {
			if (place.host) {
				const result = await remote(place, signal);
				send(page(place, result.dir, result.home, result.entries, marks(result.base, result.changes)));
			} else {
				const dir = place.path || homedir();
				const modified = (await stat(dir)).mtimeMs;
				if (signal.aborted) return;
				if (stamp !== modified) {
					entries = await localEntries(dir, signal);
					if (signal.aborted) return;
					stamp = modified;
					send(page(place, dir, homedir(), entries, git));
					if (!following) {
						following = true;
						void followGit(dir, place, signal, (marks) => {
							git = marks;
							if (stamp !== -1) send(page(place, dir, homedir(), entries, git));
						});
					}
				}
			}
		} catch {
			if (signal.aborted) return;
			stamp = -1;
			send([{ id: ":error", title: "Cannot read folder", icon: "hint", note: "", right: "", state: "", inside: false }]);
		}
		const pause = place.host ? Math.max(5000, gitPause(place.focused, started)) : place.focused ? 850 : BACKGROUND_MS;
		if (!signal.aborted) await delay(pause, undefined, { signal }).catch(() => undefined);
	}
}

interface IgnoreRule {
	base: string;
	directory: boolean;
	include: boolean;
	glob: Minimatch;
}

async function walkNames(root: string, signal: AbortSignal, offer: (file: string) => void) {
	const excluded = fallbackIgnoredDirs(false);
	const pending: { base: string; rules: IgnoreRule[] }[] = [{ base: "", rules: [] }];
	while (pending.length && !signal.aborted) {
		const next = pending.pop();
		if (!next) break;
		const { base } = next;
		const dir = path.join(root, base);
		const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
		const rules = next.rules.slice();
		for (const name of [".gitignore", ".ignore", ".rgignore"]) {
			if (!entries.some((e) => e.name === name && e.isFile())) continue;
			const content = await readFile(path.join(dir, name), { encoding: "utf8", signal }).catch(() => "");
			for (const raw of content.split(/\r?\n/u)) {
				const line = raw.trimEnd();
				if (!line || line.startsWith("#")) continue;
				const pattern = line.replace(/^!/u, "").replace(/\/$/u, "");
				const glob = new Minimatch(pattern.replace(/^\//u, ""), {
					matchBase: !pattern.includes("/"),
					dot: true,
					nonegate: true,
					noext: true,
					nobrace: true,
				});
				rules.push({ base, glob, directory: line.endsWith("/"), include: line.startsWith("!") });
			}
		}
		const latestFirst = rules.slice().reverse();
		for (const entry of entries) {
			if (signal.aborted) return;
			if (!entry.isDirectory() && !entry.isFile()) continue;
			const file = base + entry.name;
			if (!safe(file) || (entry.isDirectory() && excluded.has(entry.name))) continue;
			const rule = latestFirst.find(
				(r) => (!r.directory || entry.isDirectory()) && r.glob.match(file.slice(r.base.length)),
			);
			if (rule && !rule.include) continue;
			if (entry.isDirectory()) pending.push({ base: `${file}/`, rules });
			else offer(path.normalize(file));
		}
	}
}

async function names(seq: string, place: FilePlace, signal: AbortSignal) {
	const rg = findExecutableOnPath("rg");
	const rows: PantermListRow[] = [];
	const enough = new AbortController();
	const stop = AbortSignal.any([signal, enough.signal, AbortSignal.timeout(2000)]);
	const needle = place.filter.toLowerCase();
	function offer(file: string) {
		if (stop.aborted || !file.toLowerCase().includes(needle) || !safe(file)) return;
		rows.push({
			id: path.join(place.cwd, file),
			title: path.basename(file),
			note: path.dirname(file),
			icon: "file",
			state: "file",
			right: "",
			inside: false,
		});
		if (rows.length === 12) enough.abort();
	}
	if (rg) {
		let pending = "";
		const decoder = new TextDecoder();
		await runCommandVector(rg, ["--no-config", "--files", "-0", ...rgIgnoreArgs(place.cwd, false)], {
			cwd: place.cwd,
			workspaceRoot: place.cwd,
			signal: stop,
			timeoutMs: 2000,
			killGraceMs: 50,
			output: {
				onStdout(chunk) {
					if (stop.aborted) return;
					const files = (pending + decoder.decode(chunk, { stream: true })).split("\0");
					pending = files.pop() ?? "";
					for (const file of files) {
						offer(file);
						if (stop.aborted) break;
					}
				},
			},
		});
	} else await walkNames(place.cwd, stop, offer);
	if (!signal.aborted) port?.postMessage({ seq, rows });
}

port?.on("message", ({ seq, place, search }: { seq: string; place?: FilePlace; search?: boolean }) => {
	if (!place) {
		live.get(seq)?.abort();
		live.delete(seq);
		return;
	}
	const controller = new AbortController();
	live.set(seq, controller);
	if (search) void names(seq, place, controller.signal).catch(() => port.postMessage({ seq, rows: [] }));
	else void watch(seq, place, controller.signal);
});
