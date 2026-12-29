// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Readable } from "node:stream";
import { WORKER_DELIVERY_WIRE_FRAME_MAX_BYTES } from "../../../lib/worker-wire/protocol.js";

/** Bound uncommitted frames independently on each pipe; EOF must wait for the last commit. */
export function createDeliveryDrain(
	pipe: Readable | null,
	onError: (error: unknown) => void,
	canResume: () => boolean = () => true,
) {
	const pending = new Set<Promise<void>>();
	let bytes = 0;
	let paused = false;
	return {
		track(size: number, operation: Promise<void>): void {
			bytes += size;
			const job = operation.catch(onError).finally(() => {
				pending.delete(job);
				bytes -= size;
				if (paused && pending.size < 512 && bytes < WORKER_DELIVERY_WIRE_FRAME_MAX_BYTES) {
					paused = false;
					if (canResume()) pipe?.resume();
				}
			});
			pending.add(job);
			if (pending.size >= 1024 || bytes >= 2 * WORKER_DELIVERY_WIRE_FRAME_MAX_BYTES) {
				paused = true;
				pipe?.pause();
			}
		},
		drain: () => Promise.all(pending),
	};
}
