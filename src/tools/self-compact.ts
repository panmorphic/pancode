// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import { ToolNames } from "../core/tool-names.js";
import type { BuiltinToolSurface } from "./builtin-tool-catalog.js";

const NOTE_MAX_BYTES = 8192;

/** Checks the note only. The call itself is the saved note; the host compacts once this receipt settles. */
export const selfCompactTool: BuiltinToolSurface = {
	name: ToolNames.SelfCompact,
	description:
		"Save an exact handoff note and compact context before continuing this task. Call alone, with no sibling tools. Include current objective, decisions, evidence, paths, and next steps. A pending receipt is not proof of completion.",
	parameters: Type.Object({
		note_to_self: Type.String({
			maxLength: NOTE_MAX_BYTES,
			description: "Assistant-authored handoff text; nonblank, at most 8192 UTF-8 bytes. Preserved exactly.",
		}),
	}),
	async run(args) {
		const note = args.note_to_self;
		if (typeof note !== "string" || note.trim().length === 0)
			return { kind: "error", message: "note_to_self must be nonblank text" };
		const bytes = Buffer.byteLength(note, "utf8");
		if (bytes > NOTE_MAX_BYTES)
			return { kind: "error", message: `note_to_self is ${bytes} UTF-8 bytes; the limit is ${NOTE_MAX_BYTES}` };
		return { kind: "ok", output: "Note saved exactly. Compaction follows this receipt; then continue the task." };
	},
};
