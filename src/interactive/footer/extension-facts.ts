// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Live extension status facts as the closed footer says them, each with its owner. */
import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";

/** One extension's current status line (a `ui: status` set or a long command's progress). */
export interface ExtensionFact {
	/** The pack id. */
	readonly id: string;
	/** The name the operator installed it under. */
	readonly owner: string;
	readonly text: string;
}

const OWNER_PREFIX_SEP = /^[\s:·-]+/u;

function cleanFactText(value: string): string {
	return sanitizeCallTargetText(value).trim();
}

export function extensionFactsKey(facts: ReadonlyArray<ExtensionFact> | undefined): string {
	if (!facts || facts.length === 0) return "";
	return facts.map((fact) => `${fact.id}\x1e${fact.owner}\x1e${fact.text}`).join("\x1f");
}

/**
 * `Owner: words`. A status that already opens with its owner's name ("Local
 * status ready") drops the repeated prefix and keeps the host's owner casing,
 * so the footer reads "Local status: ready".
 */
export function extensionFactLine(fact: ExtensionFact): string {
	const owner = cleanFactText(fact.owner);
	const text = cleanFactText(fact.text);
	if (text.length === 0) return "";
	const after = owner && text.toLowerCase().startsWith(owner.toLowerCase()) ? text.slice(owner.length) : null;
	const repeats = after !== null && (after === "" || OWNER_PREFIX_SEP.test(after));
	return [owner, repeats ? after.replace(OWNER_PREFIX_SEP, "") : text].filter(Boolean).join(": ");
}
