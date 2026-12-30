// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic

import { stat } from "node:fs/promises";
import { connect } from "node:net";
import { isAbsolute, join, posix, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { SHARE_ENV, Worker } from "node:worker_threads";
import { resolveExternalEditor } from "../../core/external-editor.js";
import { resolvePackageRoot } from "../../core/package-root.js";
import { launchDetached, runCommandVector } from "../../core/safe-exec.js";
import { shellLikeArgv } from "../../core/shell-argv.js";
import { terminalBackground } from "../../core/terminal-background.js";
import { readSessionMeta } from "../../engine/session.js";
import { focusPantermTab, listPantermSurfaces, placePantermPane, sendPantermText } from "../../lib/panterm/control.js";
import type { PantermListQuery, PantermListRow } from "../../lib/panterm/control-types.js";
import { fileViewSocket, type ViewSelection } from "../../lib/panterm/file-view.js";
import { pantermTabLaunch } from "../../lib/panterm/thread-tabs.js";
import { findExecutableOnPath } from "../../lib/programs/resolve.js";
import { sourceWorkerUrl } from "../context/index.js";
import type { MemberRef, SessionMeta } from "../session/index.js";
import { editMemberGoal, threadForMember } from "../session/index.js";
import type { FilePlace } from "./panterm-file-io.js";

interface Listing {
	question: PantermListQuery;
	place: FilePlace;
	rows: PantermListRow[];
	member: MemberRef | null;
}

function namedThread({ session, host }: FilePlace): MemberRef | null {
	if (!session || host) return null;
	try {
		const thread = threadForMember(readSessionMeta(session) as SessionMeta);
		return thread.title ? { sessionId: session, threadId: thread.id, revision: thread.revision } : null;
	} catch {
		// The tab may not have saved a first message yet.
		return null;
	}
}

function editorCommand(): string[] | null {
	const command = resolveExternalEditor();
	if (!command) return null;
	const words = shellLikeArgv(command);
	return words instanceof Error ? null : words;
}

async function showFolder(folder: string) {
	const { WSL_DISTRO_NAME, WSL_INTEROP } = process.env;
	if (process.platform === "linux" && (WSL_DISTRO_NAME || WSL_INTEROP)) {
		const options = {
			timeoutMs: 5000,
			maxOutputBytes: 32 * 1024,
			env: { ...(WSL_INTEROP ? { WSL_INTEROP } : {}), ...(WSL_DISTRO_NAME ? { WSL_DISTRO_NAME } : {}) },
		};
		const wslpath = findExecutableOnPath("wslpath") ?? "/usr/bin/wslpath";
		const converted = await runCommandVector(wslpath, ["-w", folder], options);
		const path = converted.stdout.replace(/\r?\n$/u, "");
		if (converted.exitCode !== 0 || converted.timedOut || !path || /[\r\n]/u.test(path))
			throw new Error("Could not convert folder to a Windows path");
		const explorer = findExecutableOnPath("explorer.exe") ?? "/mnt/c/Windows/explorer.exe";
		const result = await runCommandVector(explorer, [path], options);
		// Explorer also returns 1 when an existing Explorer window takes the request.
		if (result.timedOut || (result.exitCode !== 0 && result.exitCode !== 1)) throw new Error("Could not show folder");
		return;
	}
	const program = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer.exe" : "xdg-open";
	launchDetached(program, [folder], {
		passThrough: ["DISPLAY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "XAUTHORITY"],
	});
}

async function replace(pane: string, file: ViewSelection): Promise<void> {
	const delivered = () =>
		new Promise<boolean>((resolve) => {
			const socket = connect(fileViewSocket(pane));
			socket.once("connect", () => socket.end(JSON.stringify(file)));
			socket.once("error", () => resolve(false));
			socket.once("close", (error) => resolve(!error));
			socket.setTimeout(1000, () => socket.destroy(new Error("File view busy")));
		});
	// A second click may arrive before Node has started listening in the new pane.
	for (let i = 0; i < 20; i++) {
		if (await delivered()) return;
		await delay(50);
	}
	throw new Error("The file view is unavailable. Close it and try again.");
}

export async function openBeside(place: { pane?: string; session: string }, file: ViewSelection): Promise<void> {
	const listed = await listPantermSurfaces();
	if (!listed.ok) throw new Error(listed.error);
	const tab = listed.surfaces.find((s) => s.kind === "tab" && s.focused);
	const active = listed.surfaces.find((s) => s.kind === "pane" && s.tabId === tab?.id && s.focused);
	const pane = place.pane ?? active?.tag?.split("/file-view/")[1] ?? active?.id;
	const owner = listed.surfaces.find((s) => s.id === pane && s.kind === "pane");
	if (!owner || !pane) throw new Error("No active pane");
	if ("turn" in file && file.session === place.session) return replace(`chat:${pane}`, file);
	const tag = `${place.session || pane}/file-view/${pane}`;
	const view = listed.surfaces.find(
		(s) => s.kind === "pane" && s.tag?.endsWith(`/file-view/${pane}`) && s.tabId === owner.tabId,
	);
	if (view) {
		await replace(view.id, file);
		if ("turn" in file) await focusPantermTab(view.id);
		return;
	}
	const entry = join(resolvePackageRoot(), "dist", "interactive", "file-view.js");
	const launch = pantermTabLaunch(
		[entry, Buffer.from(JSON.stringify(file)).toString("base64url")],
		{ cwd: "", title: "" },
		{ env: process.env, platform: process.platform, execPath: process.execPath },
	);
	const opened = await placePantermPane({
		source: "new",
		where: "right",
		target: pane,
		focus: "turn" in file,
		launch: { ...launch, tag, env: { PANCODE_THEME: terminalBackground() ?? "dark" } },
	});
	if (!opened.ok) throw new Error(opened.error);
}

export function fileLists(open: (place: { host: string; cwd: string }) => Promise<void>, warn: (text: string) => void) {
	const listings = new Map<string, Listing>();
	let worker: Worker | undefined;
	let opening = Promise.resolve();
	let idle: NodeJS.Timeout | undefined;
	let editor: string[] | null = null;
	function start() {
		const url = import.meta.url.endsWith(".ts")
			? sourceWorkerUrl(new URL("./panterm-file-rows.ts", import.meta.url))
			: new URL("./dispatch/file-rows.js", import.meta.url);
		const source = new Worker(url, { execArgv: [], env: SHARE_ENV });
		source.unref();
		editor = editorCommand();
		source.on("message", ({ seq, rows }: { seq: string; rows: PantermListRow[] }) => {
			const listing = listings.get(seq);
			if (!listing) return;
			if (listing.question.kind === "search") {
				listing.rows = rows;
				void listing.question.replace(rows);
				return;
			}
			listing.member = namedThread(listing.place);
			listing.rows = rows.map((row) => ({
				...row,
				state: row.inside ? (listing.member ? "thread" : "") : editor && !listing.place.host ? "editor" : "",
			}));
			void listing.question.replace(listing.rows);
		});
		source.once("error", () => {
			worker = undefined;
			warn("Could not start the folder reader.");
		});
		return source;
	}

	async function act(listing: Listing, id: string) {
		const [verb, path] = JSON.parse(id);
		const { place, member } = listing;
		const row = listing.rows.find((r) => r.id === path && (r.icon === "file" || r.icon === "folder"));
		if (!row) return;
		if (verb === "copy") {
			const { copyToSystemClipboard } = await import("../../engine/clipboard.js");
			await copyToSystemClipboard(row.id, (sequence) => process.stdout.write(sequence));
		} else if (row.inside) {
			if (verb === "session") await open({ host: place.host, cwd: row.id });
			if (verb === "attach" && member) {
				const current = namedThread(place);
				if (current?.threadId === member.threadId) editMemberGoal(current, { kind: "attach", folder: row.id });
			}
			if (verb === "show" && !place.host && (await stat(row.id)).isDirectory()) await showFolder(row.id);
		} else if (verb === "open") {
			opening = opening
				.then(() => openBeside(place, { host: place.host, path: row.id, mark: row.right }))
				.catch(() => warn("Could not open the file view."));
		} else if (verb === "mention") {
			const local = place.host ? posix.relative(place.cwd || "/", row.id) : relative(place.cwd, row.id);
			const name = !place.cwd || local.startsWith("..") ? row.id : local;
			const mention = /[\s"]/u.test(name) ? JSON.stringify(name) : name;
			await sendPantermText(place.pane, `\x1b[200~@${mention} \x1b[201~`);
		} else if (verb === "editor" && !place.host && editor?.[0]) {
			const launch = pantermTabLaunch(
				[...editor.slice(1), row.id],
				{ cwd: place.cwd, title: "" },
				{ env: process.env, platform: process.platform, execPath: editor[0] },
			);
			const opened = await placePantermPane({ source: "new", where: "right", target: place.pane, focus: true, launch });
			if (!opened.ok) throw new Error(opened.error);
		}
	}

	return {
		query(question: PantermListQuery) {
			const place: FilePlace = JSON.parse(question.place);
			if (place.path && !(place.host ? posix.isAbsolute : isAbsolute)(place.path)) return;
			clearTimeout(idle);
			worker ??= start();
			listings.set(question.seq, { question, place, member: null, rows: [] });
			worker.postMessage({ seq: question.seq, place, search: question.kind === "search" });
		},
		cancel(seq: string) {
			if (!listings.delete(seq)) return;
			worker?.postMessage({ seq });
			if (!listings.size) {
				idle = setTimeout(() => {
					void worker?.terminate();
					worker = undefined;
				}, 5000);
				idle.unref();
			}
		},
		action(seq: string, id: string) {
			const listing = listings.get(seq);
			if (!listing) return false;
			void act(listing, id).catch(() => warn("Could not complete the file action."));
			return true;
		},
	};
}
