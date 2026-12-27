// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { systemReminderBlock } from "../../core/reminder-framing.js";
import { loadFragments } from "../../lib/fragments/fragment-loader.js";
import { stripRowMarkers } from "../../lib/fragments/preconditions.js";

/**
 * Frame `text` in Panos's voice register as a host reminder ahead of the operator's words, leaving the cached system
 * prompt untouched (#422). The fragment is read per call, so turns without it pay no disk read and an edit applies on
 * the next request.
 */
export function withVoiceRegister(text: string): string {
	const fragment = loadFragments().byId.get("identity.voice-register");
	const body = fragment === undefined ? "" : stripRowMarkers(fragment.body).trim();
	return body.length === 0 ? text : `${systemReminderBlock([body])}\n\n${text}`;
}
