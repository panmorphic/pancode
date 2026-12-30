// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
/** Internal, read-only PanTerm pane. No session, prompt history or agent tools. */
import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { resolvePackageRoot } from "../core/package-root.js";
import { shellQuote } from "../core/shell-quote.js";
import { fromPlainTextDiff } from "../core/views/diff-model.js";
import { projectDiff } from "../core/views/diff-presentation.js";
import { stripTerminalSequences, truncateToWidth } from "../engine/tui.js";
import { imageCellRows } from "../lib/image/cell-image.js";
import { openPantermTab, PANTERM_PANE_ENV } from "../lib/panterm/control.js";
import { type FileSelection, listenView, replaceView, type ViewSelection } from "../lib/panterm/file-view.js";
import { openThreadTab, pantermTabLaunch } from "../lib/panterm/thread-tabs.js";
import { ConversationView } from "./conversation-view.js";
import { type FileView, fileViewFromBytes, lastFileViewTop, renderFileView, VIEW_BYTES } from "./file-viewer.js";
import { renderDiffViewModel } from "./renderers/diff.js";
import { pancodeTheme, SGR_RESET } from "./theme/index.js";

const { stdin, stdout } = process;
const theme = pancodeTheme();
let controller = new AbortController();
let file: FileView | undefined;
let conversation: ConversationView | undefined;
let image: Buffer | undefined;
let diff = "";
let label = "";
let notice = "";
let top = 0;
let changesOnly = false;
let generation = 0;

async function read({ host, path }: FileSelection, signal: AbortSignal) {
	if (host) {
		const { onHost } = await import("../domains/dispatch/panterm-file-io.js");
		const name = shellQuote(path);
		const encoded = await onHost(
			host,
			`test -f ${name} && test -r ${name} && head -c ${VIEW_BYTES + 1} -- ${name} | base64`,
			signal,
		);
		return Buffer.from(encoded, "base64");
	}
	if (!(await stat(path)).isFile()) throw new Error("Not a regular file");
	const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const facts = await handle.stat();
		if (!facts.isFile()) throw new Error("Not a regular file");
		const buffer = Buffer.alloc(Math.min(facts.size, VIEW_BYTES + 1));
		let length = 0;
		while (length < buffer.length) {
			const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
			if (!bytesRead) break;
			length += bytesRead;
		}
		return buffer.subarray(0, length);
	} finally {
		await handle.close();
	}
}

async function paint() {
	const frame = ++generation;
	const width = Math.max(1, stdout.columns - 2);
	const rows = Math.max(2, stdout.rows - 2);
	const clip = (text: string) => truncateToWidth(text, width);
	const out = [theme.style("selectedOption", clip(label), { bold: true })];
	if (notice) {
		out.push(theme.fg("annotation", clip(notice)));
	} else if (conversation) {
		out.push(...conversation.render(width, rows - 1));
		out[0] = theme.style("selectedOption", clip(`Conversation   ${conversation.position}`), { bold: true });
	} else if (image) {
		const pixels = await imageCellRows(image, { maxColumns: width, maxRows: rows - 1, depth: "truecolor" }).catch(
			() => null,
		);
		if (frame !== generation) return;
		out.push(...(pixels ?? ["Cannot display image"]));
	} else if (file) {
		const changes = diff
			? renderDiffViewModel(projectDiff(fromPlainTextDiff(diff, label), "detailed"), width, { theme })
			: [];
		if (changesOnly) {
			top = Math.min(top, Math.max(0, changes.length - rows + 1));
			out.push(...changes.slice(top, top + rows - 1));
		} else {
			const extra = changes.length && rows >= 9 ? Math.min(Math.floor(rows / 3), changes.length + 1) : 0;
			top = Math.min(top, lastFileViewTop(file, rows - extra));
			out.splice(0, 1, ...renderFileView(file, label, top, rows - extra, width, theme));
			if (extra) out.push(theme.style("annotation", "Git changes", { bold: true }), ...changes.slice(0, extra - 1));
		}
	}
	while (out.length < rows) out.push("");
	out.push(
		theme.fg(
			"annotation",
			clip(
				conversation
					? "Enter Open   n/p Hits   Esc Close"
					: `Read only   ${diff ? `d ${changesOnly ? "File" : "Changes"}   ` : ""}q Close`,
			),
		),
	);
	stdout.write(`\x1b[H\x1b[2J ${out.map(clip).join(`${SGR_RESET}\r\n `)}${SGR_RESET}`);
}

async function select(selection: ViewSelection) {
	if ("turn" in selection) {
		controller.abort();
		controller = new AbortController();
		const { signal } = controller;
		label = "Conversation";
		notice = "Loading…";
		conversation = undefined;
		void paint();
		try {
			const view = await ConversationView.open(selection, signal);
			if (signal.aborted) return;
			conversation = view;
			notice = "";
		} catch {
			if (signal.aborted) return;
			notice = "Cannot read this conversation";
		}
		void paint();
		return;
	}
	const { path, host, mark } = selection;
	if (
		typeof path !== "string" ||
		typeof host !== "string" ||
		!(host ? path.startsWith("/") : isAbsolute(path)) ||
		/[\p{Cc}\p{Cf}]/u.test(path + host)
	)
		return;
	controller.abort();
	controller = new AbortController();
	const { signal } = controller;
	top = 0;
	conversation = undefined;
	file = undefined;
	image = undefined;
	changesOnly = false;
	diff = "";
	label = `${host ? `${host}:` : ""}${basename(path)}`;
	notice = "Loading…";
	void paint();
	try {
		const bytes = await read(selection, signal);
		if (signal.aborted) return;
		notice = "";
		if (bytes.length > VIEW_BYTES) notice = "Over 512 KiB, not shown";
		else if (/\.(png|jpe?g|webp|gif)$/iu.test(path)) image = bytes;
		else {
			file = fileViewFromBytes(path, bytes);
			if (file.summary.startsWith("binary")) notice = file.summary;
			else if (mark === "?") file.summary = `New file   ${file.summary}`;
		}
		void paint();
		if (file && !notice && mark !== "!" && mark !== "?") {
			const { fileDiff } = await import("../domains/dispatch/panterm-file-io.js");
			if (signal.aborted) return;
			const patch = await fileDiff(host, path, signal).catch(() => "");
			if (!signal.aborted && patch) {
				diff = stripTerminalSequences(patch.slice(Math.max(0, patch.indexOf("@@ ")))).replace(/[^\P{Cc}\n\t]/gu, " ");
				void paint();
			}
		}
	} catch {
		if (!signal.aborted) {
			notice = "Cannot read this file";
			void paint();
		}
	}
}

async function resume(view: ConversationView) {
	const hit = view.location;
	let paneId: string | undefined;
	const result = await openThreadTab(
		{ sessionId: hit.session, threadId: null, home: hit.cwd, title: "" },
		{
			openTab: async (launch) => {
				// This process is the viewer, not the CLI entry the usual tab launch inherits.
				const attach = launch.args?.at(-2) === "attach";
				const cli = pantermTabLaunch(
					attach ? ["session", "attach", hit.session] : ["--resume", hit.session],
					{ cwd: hit.cwd, title: "" },
					{
						env: process.env,
						platform: process.platform,
						execPath: process.execPath,
						entryScript: join(resolvePackageRoot(), "dist", "cli", "index.js"),
					},
				);
				const opened = await openPantermTab({ ...launch, ...cli });
				if (opened.ok && !attach) paneId = opened.paneId;
				return opened;
			},
		},
	);
	if (!result.ok) throw new Error(result.error);
	if (result.tab === "focused") paneId = result.paneId;
	if (paneId) await replaceView(`chat:${paneId}`, hit, 120);
}

const pane = process.env[PANTERM_PANE_ENV];
if (pane && stdin.isTTY && stdout.isTTY && process.argv[2]) {
	const close = listenView(
		pane,
		(selection) => void select(selection),
		() => {
			notice = "Cannot connect the file view";
			void paint();
		},
	);
	const stop = () => {
		controller.abort();
		close();
		stdin.pause();
	};
	process.once("SIGHUP", stop);
	process.once("SIGTERM", stop);
	stdin.once("end", stop);
	stdin.setRawMode(true);
	stdout.write("\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h");
	if (process.argv[2] !== "conversation") {
		try {
			const selection = JSON.parse(Buffer.from(process.argv[2], "base64url").toString());
			if (selection && typeof selection === "object") void select(selection);
		} catch {
			// An invalid launch can still accept a replacement from the window.
		}
	}
	stdout.on("resize", () => void paint());
	stdin.on("data", (input: Buffer) => {
		const key = input.toString();
		if (key === "q" || key === "\x03" || key === "\x1b") {
			stdin.setRawMode(false);
			stop();
			stdout.write("\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l");
			return;
		}
		if (conversation) {
			const view = conversation;
			notice = "";
			if (key === "\r")
				void resume(view).catch(() => {
					if (view === conversation) {
						notice = "Could not open this conversation";
						void paint();
					}
				});
			else view.input(key);
			void paint();
			return;
		}
		if (key === "d" && diff) {
			changesOnly = !changesOnly;
			top = 0;
		} else if (key === "\x1b[A" || key === "k") top--;
		else if (key === "\x1b[B" || key === "j") top++;
		else if (key === "\x1b[5~") top -= stdout.rows - 4;
		else if (key === "\x1b[6~") top += stdout.rows - 4;
		else if (key.startsWith("\x1b[<64;")) top -= 3;
		else if (key.startsWith("\x1b[<65;")) top += 3;
		else return;
		top = Math.max(0, top);
		void paint();
	});
}
