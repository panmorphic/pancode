// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { bindHubActivitySink } from "../core/hub-activity.js";
import type { SessionContract } from "../domains/session/index.js";

export function bindSessionHubActivity(session: SessionContract): () => void {
	return bindHubActivitySink((activity) => {
		const current = session.current();
		if (!current) return false;
		const attributed = { ...activity, sessionId: activity.sessionId ?? current.id };
		session.appendEntry({
			kind: "custom",
			customType: activity.type,
			parentTurnId: activity.turnId ?? null,
			timestamp: activity.at,
			data: attributed,
			display: false,
		});
		return true;
	});
}
