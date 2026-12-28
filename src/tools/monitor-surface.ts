// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import { MONITOR_ACTION_POLICY, monitorTargetKind } from "../core/builtin-tools.js";
import { ToolNames } from "../core/tool-names.js";
import { StringEnum } from "../engine/ai.js";
import type { ToolSurface } from "./lazy-tool.js";

export const monitorToolSurface = {
	name: ToolNames.Monitor,
	description:
		"List work, or get target status. Collect waits for results. Guide with message; approve/deny with request_id.",
	safetyCall(args) {
		if (typeof args.target !== "string") return;
		const target = args.target.trim();
		const kind = monitorTargetKind(target);
		if (args.action === "cancel" && kind === "shell" && /^sh-\d+$/u.test(target))
			return { tool: ToolNames.Bash, args: { command: `kill ${target}` } };
		if (args.action === "cancel" && kind === "job")
			return { tool: ToolNames.Job, args: { action: "cancel", job_id: target } };
		if (kind === "peer" && args.action === "guide")
			return { tool: ToolNames.Agents, args: { action: "send", to: target, text: args.message, urgent: true } };
	},
	parameters: Type.Object({
		action: Type.Optional(StringEnum(Object.keys(MONITOR_ACTION_POLICY))),
		target: Type.Optional(
			Type.Union([Type.String(), Type.Array(Type.String(), { minItems: 1 })], {
				description: "Run, batch, fleet or plan id, sh-N, job-..., session:<id>, creator, task:<id>, or run ids (collect).",
			}),
		),
		message: Type.Optional(Type.String()),
		request_id: Type.Optional(Type.String()),
		timeout_ms: Type.Optional(Type.Number({ description: "Max wait ms (<=600000; wait 60000, collect 600000)." })),
		offset: Type.Optional(Type.Integer({ minimum: 0, description: "UTF-8 byte offset (answer)." })),
	}),
} satisfies ToolSurface;
