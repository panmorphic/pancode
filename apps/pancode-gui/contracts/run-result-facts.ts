// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Static } from "typebox";
import { Type } from "typebox";

const closed = { additionalProperties: false };
const text = Type.String({ maxLength: 4096 });
const nullableText = Type.Union([text, Type.Null()]);
const count = Type.Union([Type.Number({ minimum: 0 }), Type.Null()]);
export const RunResultFacts = Type.Object(
	{
		runId: text,
		outcome: nullableText,
		contract: nullableText,
		contractKind: nullableText,
		trust: nullableText,
		validation: nullableText,
		tokens: count,
		/** `tokens` as the server words it; the line shows this and never formats the count. */
		tokensDisplay: nullableText,
		elapsedMs: count,
		placement: Type.Union([
			Type.Object(
				{
					mode: Type.Union([Type.Literal("current"), Type.Literal("worktree")]),
					branch: Type.Optional(text),
					changedPaths: Type.Optional(Type.Array(text)),
				},
				closed,
			),
			Type.Null(),
		]),
		/** Says that this remote run no longer needs its rented host. */
		hostNotice: Type.Optional(text),
		unavailable: Type.Optional(Type.Literal(true)),
	},
	closed,
);
export type RunResultFacts = Static<typeof RunResultFacts>;
