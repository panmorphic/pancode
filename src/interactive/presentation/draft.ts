// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** What Enter does with the composer's draft: run it, steer with it, or send it. */

import { parseSlashCommand } from "../../session-control/slash-commands.js";
import { parseEditorBashCommand } from "../editor-bash.js";

/** `text` is what Enter submits (`getTextForSubmit`): a pasted `!` stays a prompt. */
export function draftOperator(text: string, promptRoute?: (name: string) => "prompt" | "follow-up" | "command") {
	if (parseEditorBashCommand(text)) return "shell";
	if (!text.startsWith("/")) return null;
	const command = parseSlashCommand(text);
	if (command.kind === "unknown-command" && promptRoute) return promptRoute(command.token);
	return command.kind === "unknown" || command.kind === "empty" ? null : "command";
}
