// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { pancodeStateDir } from "../../core/xdg.js";
import { readVerifiedRun } from "../telemetry/index.js";
import { DispatchAdmissionError } from "./admission-error.js";

/** Only a transient failure of an identified machine. A bad pin, trust decision or checkout is still a refusal. */
export class HostUnavailableError extends DispatchAdmissionError {
	readonly reason: string;

	constructor(
		readonly hostId: string,
		detail: string,
	) {
		const reason = `fleet host '${hostId}' ${detail}`;
		super(`dispatch: admission denied: ${reason}`);
		this.name = "HostUnavailableError";
		this.reason = reason;
	}
}

export function hostUnavailableReason(error: unknown): string | null {
	return error instanceof HostUnavailableError ? error.reason : null;
}

/** A gate can have the live result or its verified replay. Never infer link loss from worker-supplied prose. */
export function lostHostReason(receipt: {
	runId: string;
	digest: string;
	host?: { id: string };
	outcome: string;
	record?: { settled: { frameType: string | null } };
}): string | null {
	const hostId = receipt.host?.id;
	if (!hostId || hostId === "local" || (receipt.outcome !== "failed" && receipt.outcome !== "spawn_failed")) return null;
	const record = receipt.record ?? readVerifiedRun(pancodeStateDir(), receipt.runId, receipt.digest);
	switch (record?.settled.frameType) {
		case "ssh_connect":
			return `SSH connection to host '${hostId}' failed before the worker started`;
		case "ssh_link":
			return `SSH link to host '${hostId}' was lost`;
		default:
			return null;
	}
}
