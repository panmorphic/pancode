// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import { ToolNames } from "../core/tool-names.js";
import { StringEnum } from "../engine/ai.js";
import type { ToolSurface } from "./lazy-tool.js";

export const steerToolSurface = {
	name: ToolNames.Steer,
	description:
		"Guide or cancel a running worker (run_id), answer a worker permission request (approve/deny + request_id), or edit an open collective graph (revise, cancel, admit_proposal, refuse_proposal).",
	parameters: Type.Object({
		run_id: Type.Optional(Type.String({ description: "Worker run id." })),
		action: StringEnum(["guide", "cancel", "approve", "deny", "revise", "admit_proposal", "refuse_proposal"]),
		message: Type.Optional(Type.String({ description: "guide: message; revise: new task prompt." })),
		request_id: Type.Optional(Type.String({ description: "approve/deny: permission request id." })),
		collective: Type.Optional(Type.String({ description: "Open collective id (graph edits)." })),
		task: Type.Optional(Type.String({ description: "Collective task/step id (revise/cancel)." })),
		base: Type.Optional(Type.Integer({ minimum: 1, description: "Expected task revision (revise/cancel)." })),
		writes: Type.Optional(Type.Array(Type.String(), { description: "revise: write roots (cannot widen)." })),
		depends_on: Type.Optional(Type.Array(Type.String(), { description: "revise: new dependency ids." })),
		on_running: Type.Optional(
			StringEnum(["refuse", "restart"], { description: "revise running task: refuse (default) or restart." }),
		),
		proposal_id: Type.Optional(Type.String({ description: "admit/refuse_proposal: graph.propose entry id." })),
		agent: Type.Optional(Type.String({ description: "admit_proposal: agent recipe override." })),
		reason: Type.Optional(Type.String({ description: "refuse_proposal: refusal reason." })),
		revise: Type.Optional(
			Type.Array(
				Type.Object({
					task: Type.String(),
					base: Type.Integer({ minimum: 1 }),
					prompt: Type.Optional(Type.String()),
					writes: Type.Optional(Type.Array(Type.String())),
					depends_on: Type.Optional(Type.Array(Type.String())),
				}),
				{ description: "Atomic graph.revise task edits." },
			),
		),
		rewire: Type.Optional(
			Type.Array(
				Type.Object({
					task: Type.String(),
					base: Type.Integer({ minimum: 1 }),
					depends_on: Type.Array(Type.String()),
				}),
				{ description: "Atomic graph.revise dependency rewires." },
			),
		),
		cancel: Type.Optional(
			Type.Array(
				Type.Object({
					task: Type.String(),
					base: Type.Integer({ minimum: 1 }),
				}),
				{ description: "Atomic graph.revise cancellations." },
			),
		),
	}),
} satisfies ToolSurface;
