// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import { ToolNames } from "../core/tool-names.js";
import { byteLength } from "../core/truncate-utf8.js";
import type { DecisionBoardStore } from "../domains/session/decision-board.js";
import { decisionRef } from "../domains/session/entries.js";
import type { BuiltinToolSurface } from "./builtin-tool-catalog.js";
import type { ToolResult } from "./tool-spec.js";

/**
 * The model's own design decisions, recorded on the session decision board
 * beside the operator's `ask_user` answers, and the operator's rulings it
 * relays from their own messages (`operator_words`, `source: "operator-message"`). A `decide` call appends one
 * `decisionLedger` entry with `origin: "agent"` and one `DecisionRecord` with
 * `source: "agent"`, the alternatives the model rejected, and why. Dispatch
 * seals every active decision's ref onto the run envelope and receipt, and
 * the commit seams turn the same refs into `PanCode-Decision:` trailers, so a
 * receipt or a commit names the choices it was made under.
 */

const DECIDE_CAPS = Object.freeze({
	keyBytes: 64,
	valueBytes: 512,
	alternatives: 6,
	alternativeBytes: 256,
	rationaleBytes: 1024,
	labelBytes: 128,
	operatorWordsBytes: 1024,
});

const KEBAB_KEY = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

/** `Cache_Key` names the same decision as `cache-key`; refusing it cost a round per spelling (C-24). */
function kebabKey(key: string): string {
	return key.toLowerCase().replaceAll("_", "-");
}

function boundedText(value: unknown, field: string, cap: number): string {
	if (typeof value !== "string") throw new Error(`decide: ${field} must be a string`);
	const trimmed = value.trim();
	if (trimmed.length === 0) throw new Error(`decide: ${field} is required`);
	const bytes = byteLength(trimmed);
	if (bytes > cap) throw new Error(`decide: ${field} exceeds the ${cap}-byte cap (${bytes} bytes)`);
	return trimmed;
}

function boundedAlternatives(value: unknown): string[] {
	if (!Array.isArray(value) || value.length === 0)
		throw new Error("decide: alternatives must list at least one option you rejected");
	if (value.length > DECIDE_CAPS.alternatives)
		throw new Error(`decide: alternatives exceeds the ${DECIDE_CAPS.alternatives}-entry cap (${value.length} entries)`);
	return Array.from(value, (entry, index) => boundedText(entry, `alternatives[${index}]`, DECIDE_CAPS.alternativeBytes));
}

export function createDecideTool(deps: { decisionBoard?: DecisionBoardStore } = {}): BuiltinToolSurface {
	return {
		name: ToolNames.Decide,
		description:
			'Record a decision, e.g. {"key":"cache-key","value":"Full path","alternatives":["Basename"],"rationale":"Avoid collisions","open":true}. ' +
			"When args are known, batch with the next authorized work in gateway op=chain (work's after=[decideId]). " +
			"Success needs no confirmation and proves neither permission nor implementation. Revise before commit with the same key. " +
			"Only an operator ruling closes an open choice. To revise the operator's choice, quote their ruling in operator_words; ask only if missing.",
		parameters: Type.Object({
			key: Type.String({
				description: `kebab-case id, e.g. "cache-key-shape" (<=${DECIDE_CAPS.keyBytes}B).`,
			}),
			value: Type.String({ description: `Chosen option (<=${DECIDE_CAPS.valueBytes}B).` }),
			alternatives: Type.Array(Type.String(), {
				description: `1-${DECIDE_CAPS.alternatives} rejected options (<=${DECIDE_CAPS.alternativeBytes}B each).`,
			}),
			rationale: Type.String({
				description: `Why value won (<=${DECIDE_CAPS.rationaleBytes}B).`,
			}),
			label: Type.Optional(
				Type.String({
					description: `Short title (<=${DECIDE_CAPS.labelBytes}B).`,
				}),
			),
			operator_words: Type.Optional(
				Type.String({
					description: `Verbatim quote stating the choice from this session's operator message or steer (<=${DECIDE_CAPS.operatorWordsBytes}B).`,
				}),
			),
			open: Type.Optional(
				Type.Boolean({
					description:
						'Required for your own decisions: set true, even if told "you decide". Omit with operator_words (even false is refused).',
				}),
			),
		}),
		async run(args): Promise<ToolResult> {
			try {
				const given = boundedText(args.key, "key", DECIDE_CAPS.keyBytes);
				const key = kebabKey(given);
				if (!KEBAB_KEY.test(key))
					throw new Error("decide: key must be kebab-case (lowercase letters, digits, single hyphens)");
				const value = boundedText(args.value, "value", DECIDE_CAPS.valueBytes);
				const alternatives = boundedAlternatives(args.alternatives);
				const rationale = boundedText(args.rationale, "rationale", DECIDE_CAPS.rationaleBytes);
				const label =
					args.label !== undefined && args.label !== null
						? boundedText(args.label, "label", DECIDE_CAPS.labelBytes)
						: undefined;
				const operatorWords =
					args.operator_words !== undefined && args.operator_words !== null
						? boundedText(args.operator_words, "operator_words", DECIDE_CAPS.operatorWordsBytes)
						: undefined;
				if (args.open !== undefined && typeof args.open !== "boolean") throw new Error("decide: open must be a boolean");
				const open = args.open === true;
				if (args.open !== undefined && operatorWords !== undefined)
					throw new Error("decide: open cannot be combined with operator_words; an operator ruling is already confirmed");
				if (deps.decisionBoard === undefined)
					throw new Error("decide: no session decision board is available in this context");
				const outcome = deps.decisionBoard.recordAgentDecision({
					key,
					value,
					alternatives,
					rationale,
					...(label !== undefined ? { label } : {}),
					...(operatorWords !== undefined ? { operatorWords } : {}),
					...(open ? { open: true } : {}),
				});
				const ref = decisionRef(outcome.entry.interviewId, key);
				const isOpen = outcome.entry.decisions[0]?.open === true;
				const supersededNote =
					outcome.superseded === null
						? ""
						: ` (supersedes ${decisionRef(outcome.superseded.interviewId, outcome.superseded.key)})`;
				const keyNote = key === given ? "" : ` (key read as "${key}" from "${given}")`;
				const sourceNote = operatorWords !== undefined ? " as the operator's, from their message" : "";
				const openNote = isOpen ? " (open — unconfirmed by operator)" : "";
				return {
					kind: "ok",
					output: `decision recorded${sourceNote}${openNote}: ${key} = ${value} [${ref}]${supersededNote}${keyNote}\n`,
					details: {
						decision: {
							ref,
							key,
							value,
							alternatives,
							rationale,
							...(label !== undefined ? { label } : {}),
							...(operatorWords !== undefined ? { source: "operator-message", quote: operatorWords } : {}),
							...(isOpen ? { open: true } : {}),
							...(outcome.superseded !== null
								? { superseded: decisionRef(outcome.superseded.interviewId, outcome.superseded.key) }
								: {}),
						},
					},
				};
			} catch (error) {
				return { kind: "error", message: error instanceof Error ? error.message : String(error) };
			}
		},
	};
}
