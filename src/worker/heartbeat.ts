// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Worker-side heartbeat emitter.
 *
 * Beats ride the stderr control lane on a fixed interval so the orchestrator's
 * watchdog registers activity even when the model is mid-thinking with no
 * streaming output, and so a saturated bulk stdout queue can never starve them.
 * An initial beat fires immediately, so short runs still register once before
 * exit.
 *
 * The interval timer is `unref`'d: it reports liveness during the final
 * stdout drain without keeping the worker alive after the last write.
 */

import { emitControlFrame } from "./control-lane.js";

export function startWorkerHeartbeat(intervalMs = 1000, onBeat?: () => void): () => void {
	// A beat carries no timestamp: arrival on the orchestrator's clock is the
	// only instant liveness math may read.
	const beat = (): void => {
		emitControlFrame({ kind: "heartbeat" });
		onBeat?.();
	};
	beat();
	const id = setInterval(beat, intervalMs);
	id.unref?.();
	return () => clearInterval(id);
}
