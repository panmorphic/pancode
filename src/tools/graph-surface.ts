// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import { GRAPH_ACTION_POLICY } from "../core/builtin-tools.js";
import { ToolNames } from "../core/tool-names.js";
import { StringEnum } from "../engine/ai.js";
import type { ToolSurface } from "./lazy-tool.js";

const GRAPH_ACTIONS = Object.keys(GRAPH_ACTION_POLICY);

export const graphToolSurface = {
	name: ToolNames.Graph,
	description:
		"Edit an open collective plan graph behind the gateway: revise, rewire, or cancel tasks, or admit/refuse member graph proposals.",
	parameters: Type.Object({
		action: StringEnum(GRAPH_ACTIONS),
		target: Type.Optional(Type.String({ description: "Open collective id (e.g. c1, ledger/c1) or member run id." })),
		task: Type.Optional(Type.String({ description: "Task/step id (revise/rewire/cancel)." })),
		base: Type.Optional(Type.Integer({ minimum: 1, description: "Expected task revision (revise/rewire/cancel)." })),
		message: Type.Optional(Type.String({ description: "revise: new task prompt." })),
		writes: Type.Optional(Type.Array(Type.String(), { description: "revise: write roots (cannot widen)." })),
		depends_on: Type.Optional(Type.Array(Type.String(), { description: "revise/rewire: new dependency ids." })),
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
