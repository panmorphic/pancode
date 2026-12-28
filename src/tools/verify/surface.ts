// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import { ToolNames } from "../../core/tool-names.js";
import { VERIFICATION_SCRIPT_FAMILY_HINT } from "../../core/verification-scripts.js";
import { prepareVerifyArguments } from "../../domains/safety/checks/surface.js";
import { UNSANDBOXED_REASON_DESCRIPTION } from "../../domains/safety/unsandboxed-reason.js";
import { StringEnum } from "../../engine/ai.js";
import type { ToolSurface } from "../lazy-tool.js";

export const BROWSER_MODES = ["auto", "required", "off"] as const;

export const verifyToolSurface: ToolSurface = {
	name: ToolNames.Verify,
	description:
		'Run a declared or build/CI check. Missing or unknown id only lists checks (not evidence). check="frontend" validates HTML/CSS/JS at path.',
	parameters: Type.Object({
		check: Type.Optional(
			Type.String({
				description: `Check id, script (${VERIFICATION_SCRIPT_FAMILY_HINT}), or "frontend".`,
			}),
		),
		path: Type.Optional(Type.String({ description: "frontend: artifact path." })),
		args: Type.Optional(Type.Array(Type.String(), { description: "Appended args (after -- for package scripts)." })),
		browser: Type.Optional(StringEnum(BROWSER_MODES, { description: "frontend: browser mode." })),
		cwd: Type.Optional(Type.String({ description: "Script cwd." })),
		unsandboxed: Type.Optional(
			Type.Boolean({ description: "Retry outside sandbox only after sandbox broke it; operator decides." }),
		),
		unsandboxed_reason: Type.Optional(Type.String({ description: UNSANDBOXED_REASON_DESCRIPTION })),
		timeout_ms: Type.Optional(Type.Number({ description: "Timeout ms (non-declared)." })),
		max_output_bytes: Type.Optional(Type.Number({ description: "Output byte cap." })),
	}),
	prepareArguments: prepareVerifyArguments,
};
