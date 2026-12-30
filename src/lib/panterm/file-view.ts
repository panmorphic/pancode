// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { createHash } from "node:crypto";
import { join } from "node:path";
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
}

export type ViewSelection = FileSelection | ConversationSelection;

/** Replacements go directly to the view, never through terminal input, titles, tags or replay. */
export function fileViewSocket(pane: string): string {
	const key = createHash("sha256").update(`${process.env[PANTERM_CONTROL_ENV]}:${pane}`).digest("hex").slice(0, 20);
	return process.platform === "win32"
		? `\\\\.\\pipe\\pancode-files-${key}`
		: join(pancodeStateDir(), `files-${key}.sock`);
}
