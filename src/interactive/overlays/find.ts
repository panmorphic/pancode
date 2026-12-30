// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { fileLists } from "../../domains/dispatch/panterm-files.js";
import { type SearchItem, searchRows } from "../../domains/dispatch/search.js";
import type { SessionMeta } from "../../domains/session/contract.js";
import { threadLists } from "../../domains/session/panterm-threads.js";
import { Input, matchesKey, type OverlayHandle, type TUI, TuiAltScreen, truncateToWidth } from "../../engine/tui.js";
import type { ConversationSelection } from "../../lib/panterm/file-view.js";
import { ConversationView } from "../conversation-view.js";
import { type FileView, lastFileViewTop, loadFileView, renderFileView } from "../file-viewer.js";
import { revealConversation } from "../layout.js";
import {
	buildResponsiveHint,
	centeredWindow,
	FILTER_HINT,
	FocusBox,
	showPancodeOverlayFrame,
} from "../overlay-frame.js";
import { pancodeTheme, selectionRow } from "../theme/index.js";

interface FindDeps {
	current(): SessionMeta | null;
	close(): void;
	warn(message: string): void;
	resume(id: string, location?: ConversationSelection): Promise<void>;
}

const groups: Record<string, string> = {
	here: "This conversation",
	thread: "Thread",
	said: "Conversation",
	file: "File",
};

export function openFindOverlay(tui: TUI, initial: string, deps: FindDeps): OverlayHandle {
	const input = new Input();
	input.setValue(initial);
	const threads = threadLists({ current: deps.current, create() {} }, deps.warn);
	const files = fileLists(async () => {}, deps.warn);
	let controller = new AbortController();
	let seq = 0;
	let items: SearchItem[] = [];
	let selected = 0;
	let budget = 12;
	let reading: ConversationView | undefined;
	let file: FileView | undefined;
	let top = 0;
	let loading: AbortController | undefined;
	let message = "";
	let timer: NodeJS.Timeout | undefined;

	function search() {
		controller.abort();
		controller = new AbortController();
		const { signal } = controller;
		const text = input.getValue().trim();
		const meta = deps.current();
		const query = { text, cwd: meta?.cwd ?? process.cwd(), session: meta?.id ?? "" };
		items = [];
		selected = 0;
		message = text ? "Searching…" : "Type to search conversations, threads and files";
		clearTimeout(timer);
		if (!text) return;
		const run = () =>
			searchRows(
				String(++seq),
				query,
				threads,
				files,
				signal,
				(next) => {
					if (loading || reading || file) return;
					const id = items[selected]?.row.id;
					items = next;
					if (id && selected > 0)
						selected = Math.max(
							0,
							items.findIndex((item) => item.row.id === id),
						);
					message = "No matches";
					tui.requestRender();
				},
				deps.warn,
			);
		if (seq === 0) run();
		else timer = setTimeout(run, 50);
	}

	async function choose() {
		if (loading) return;
		if (reading) {
			const location = reading.location;
			deps.close();
			await deps.resume(location.session, location);
			return;
		}
		const item = items[selected];
		if (!item) return;
		if (item.path) {
			file = loadFileView(item.path);
			top = 0;
		} else if (item.thread) {
			const action = JSON.parse(item.thread);
			if (action.op !== "resume") return deps.warn("This thread has no saved conversation.");
			deps.close();
			await deps.resume(action.session);
		} else if (item.hit) {
			const { session, cwd, turn } = item.hit;
			const location = { session, cwd, turn, text: input.getValue().trim() };
			if (item.row.state === "here" && tui instanceof TuiAltScreen && deps.current()?.id === session) {
				deps.close();
				revealConversation(tui, location);
				return;
			}
			const request = new AbortController();
			loading = request;
			const { signal } = request;
			tui.requestRender();
			try {
				const view = await ConversationView.open(location, signal);
				if (!signal.aborted) reading = view;
			} catch {
				if (!signal.aborted) deps.warn("Could not read this conversation.");
			} finally {
				if (loading === request) loading = undefined;
			}
		}
		tui.requestRender();
	}

	const body = {
		setBodyRows(rows: number) {
			budget = rows || 12;
		},
		invalidate() {
			input.invalidate();
		},
		render(width: number) {
			const theme = pancodeTheme();
			if (loading) return [theme.fg("annotation", "Reading…")];
			if (reading) return reading.render(width, budget);
			if (file) return renderFileView(file, items[selected]?.row.title ?? "File", top, budget, width, theme);
			const out = [...input.render(width)];
			if (!items.length) return [...out, theme.fg("annotation", message)];
			const [from, to] = centeredWindow(items.length, selected, Math.max(1, Math.floor((budget - out.length) / 2)));
			for (let i = from; i < to; i++) {
				const row = items[i]?.row;
				if (!row) continue;
				out.push(
					...selectionRow(theme, {
						width,
						focused: i === selected,
						label: row.title,
						meta: groups[row.state] ?? "",
						description: truncateToWidth(row.note, Math.max(1, width - 4)),
					}),
				);
			}
			return out;
		},
	};
	const box = new FocusBox(body, {
		inputTarget: input,
		onInput(data) {
			if (matchesKey(data, "escape")) {
				if (!reading && !file && !loading) return deps.close();
				loading?.abort();
				loading = undefined;
				reading = undefined;
				file = undefined;
				tui.requestRender();
				return;
			}
			if (loading) return;
			if (file) {
				if (matchesKey(data, "down")) top++;
				if (matchesKey(data, "up")) top--;
				if (matchesKey(data, "pageDown")) top += budget;
				if (matchesKey(data, "pageUp")) top -= budget;
				top = Math.max(0, Math.min(lastFileViewTop(file, budget), top));
			} else if (matchesKey(data, "enter")) void choose();
			else if (reading) reading.input(data);
			else if (matchesKey(data, "up")) selected = Math.max(0, selected - 1);
			else if (matchesKey(data, "down")) selected = Math.max(0, Math.min(items.length - 1, selected + 1));
			else {
				const before = input.getValue();
				input.handleInput(data);
				if (input.getValue() !== before) search();
			}
			tui.requestRender();
		},
	});
	search();
	const handle = showPancodeOverlayFrame(tui, box, {
		markerId: "find",
		size: "half",
		title: () => (reading ? `Conversation   ${reading.position}` : file ? "File" : "Find"),
		footerHint: (width) =>
			buildResponsiveHint(
				reading
					? [
							{ key: "n/p", verb: "next/previous" },
							{ key: "Enter", verb: "resume" },
						]
					: file
						? [{ key: "↑↓", verb: "scroll" }]
						: [
								FILTER_HINT,
								{ key: "↑↓", verb: "select" },
								{ key: "Enter", verb: items[selected]?.row.state === "said" ? "read" : "open" },
							],
				reading || file || loading ? "back" : "close",
			)(width),
	});
	return {
		...handle,
		hide() {
			clearTimeout(timer);
			loading?.abort();
			controller.abort();
			handle.hide();
		},
	};
}
