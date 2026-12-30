// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { createHash } from "node:crypto";
import { lstatSync, unlinkSync } from "node:fs";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pancodeStateDir } from "../../core/xdg.js";
import { PANTERM_CONTROL_ENV } from "./control.js";

export interface FileSelection {
	host: string;
	path: string;
	mark: string;
}

export interface ConversationSelection {
	session: string;
	cwd: string;
	turn: string;
	text: string;
	occurrence?: number;
}

export type ViewSelection = FileSelection | ConversationSelection;

export function listenView(pane: string, receive: (selection: ViewSelection) => void, failed: () => void) {
	const server = createServer((socket) => {
		let text = "";
		socket.setEncoding("utf8");
		socket.setTimeout(2000, () => socket.destroy());
		socket.on("data", (chunk) => {
			text += chunk;
			if (text.length > 32768) socket.destroy();
		});
		socket.on("error", () => socket.destroy());
		socket.on("end", () => {
			try {
				const selection = JSON.parse(text);
				if (selection && typeof selection === "object") receive(selection);
			} catch {
				// A closing source can leave an incomplete replacement.
			}
		});
	});
	server.on("error", failed);
	const address = fileViewSocket(pane);
	if (process.platform !== "win32" && lstatSync(address, { throwIfNoEntry: false })?.isSocket()) unlinkSync(address);
	server.listen(address);
	return () => {
		server.close();
	};
}

export async function replaceView(pane: string, file: ViewSelection, attempts = 20): Promise<void> {
	const delivered = () =>
		new Promise<boolean>((resolve) => {
			const socket = connect(fileViewSocket(pane));
			socket.once("connect", () => socket.end(JSON.stringify(file)));
			socket.once("error", () => resolve(false));
			socket.once("close", (error) => resolve(!error));
			socket.setTimeout(1000, () => socket.destroy(new Error("View busy")));
		});
	// A second click may arrive before Node has started listening in the new pane.
	for (let i = 0; i < attempts; i++) {
		if (await delivered()) return;
		await delay(50);
	}
	throw new Error("The view is unavailable. Close it and try again.");
}

/** Replacements go directly to the view, never through terminal input, titles, tags or replay. */
export function fileViewSocket(pane: string): string {
	const key = createHash("sha256").update(`${process.env[PANTERM_CONTROL_ENV]}:${pane}`).digest("hex").slice(0, 20);
	return process.platform === "win32"
		? `\\\\.\\pipe\\pancode-files-${key}`
		: join(pancodeStateDir(), `files-${key}.sock`);
}
