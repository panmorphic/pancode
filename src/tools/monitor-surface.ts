// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import { MONITOR_ACTION_POLICY } from "../core/builtin-tools.js";
import { ToolNames } from "../core/tool-names.js";
import { StringEnum } from "../engine/ai.js";
import type { ToolSurface } from "./lazy-tool.js";

const MONITOR_ACTIONS = Object.keys(MONITOR_ACTION_POLICY);

export const monitorToolSurface = {
	name: ToolNames.Monitor,
	description:
		"Inspect, collect, guide, cancel, or approve/deny runs, batches, background shells (sh-N), jobs (job-...), peer sessions (session:<id>|creator), mailed tasks (task:<id>), and plans (fleet-... or collective). Omit target to list.",
	parameters: Type.Object({
		action: Type.Optional(StringEnum(MONITOR_ACTIONS, { description: "Default: status with target, else list." })),
		target: Type.Optional(
			Type.Union([Type.String(), Type.Array(Type.String(), { minItems: 1 })], {
				description:
					"Run/batch id (or array of run ids for collect), sh-N, job-..., session:<id>|creator, task:<id>, or plan id.",
			}),
		),
		message: Type.Optional(Type.String({ description: "guide: steering message." })),
		request_id: Type.Optional(Type.String({ description: "approve/deny: permission request id." })),
		timeout_ms: Type.Optional(Type.Number({ description: "Max wait ms (<=600000; wait 60000, collect 600000)." })),
		offset: Type.Optional(Type.Integer({ minimum: 0, description: "UTF-8 byte offset (answer)." })),
	}),
} satisfies ToolSurface;
