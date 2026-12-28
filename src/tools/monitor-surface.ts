// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import { ToolNames } from "../core/tool-names.js";
import { StringEnum } from "../engine/ai.js";
import type { ToolSurface } from "./lazy-tool.js";

export const monitorToolSurface = {
	name: ToolNames.Monitor,
	description:
		"Inspect dispatched worker runs (status, peek, record, answer, tools, wait, collect) and session jobs (scope=jobs or job_id with status/wait). Empty history means no runs; never dispatch just to inspect history.",
	parameters: Type.Object({
		scope: Type.Optional(StringEnum(["jobs"])),
		job_id: Type.Optional(Type.String({ description: "Session job id (status/wait)." })),
		run_id: Type.Optional(Type.String({ description: "Worker run id (omit for list)." })),
		mode: Type.Optional(
			StringEnum(["status", "peek", "record", "answer", "list", "wait", "collect", "tools"], {
				description:
					"Default: status with run_id, else list. answer pages sealed output by offset; tools lists tool calls.",
			}),
		),
		batch_id: Type.Optional(Type.String({ description: "Detached batch id or background bash id sh-<n> (collect)." })),
		run_ids: Type.Optional(Type.Array(Type.String(), { description: "Run ids to collect." })),
		timeout_ms: Type.Optional(
			Type.Number({ description: "Max wait ms (<=600000; wait default 60000, collect 600000)." }),
		),
		offset: Type.Optional(Type.Integer({ minimum: 0, description: "UTF-8 byte offset (answer, default 0)." })),
	}),
} satisfies ToolSurface;
