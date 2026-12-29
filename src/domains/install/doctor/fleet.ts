// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolve } from "node:path";
import { readSettings } from "../../../core/config.js";
import type { DoctorFinding } from "../doctor.js";

/**
 * Fleet preflight sweep: probes every configured fleet host over SSH and, under
 * `--fix`, persists the verdicts to the preflight store that dispatch consults.
 * A failing host is a WARN (ineligible for placement), never fatal.
 */
export async function runDoctorFleetChecks(
	projectRoot: string = process.cwd(),
	options: { fix?: boolean } = {},
): Promise<DoctorFinding[]> {
	let settings: ReturnType<typeof readSettings>;
	try {
		settings = readSettings();
	} catch {
		return [];
	}
	const hosts = settings.fleet?.hosts ?? [];
	if (hosts.length === 0) return [];
	const { fleetPreflightVerdict, fleetHostSandboxSummary } = await import("../../dispatch/fleet-preflight.js");
	const { testFleetHosts } = await import("../../dispatch/fleet-hosts.js");
	const root = resolve(projectRoot);
	const { records, routesNotRun, recorded, previous, current } = await testFleetHosts(
		hosts.map((host) => host.id),
		root,
		{ record: options.fix === true ? "best-effort" : false },
	);
	return records.map((record, index) => {
		const host = hosts[index];
		const eligible = host !== undefined && fleetPreflightVerdict(host, root, current).ok;
		const repaired = recorded && record.ok && eligible && !fleetPreflightVerdict(host, root, previous).ok;
		const connections = record.connections
			.map(
				(fact) =>
					`${fact.connectionId}: network=${fact.reachable}, listingAccess=${fact.authentication ?? "unknown"}, model=${fact.modelAvailable}, runtime=${fact.runtimeCompatible}`,
			)
			.join("; ");
		// Native workers are refused on a host with no sandbox (or no network isolation unless their egress is open)
		// unless it opts in, which a required sandbox ignores.
		const mode = settings.safety.sandbox;
		const sandboxUsable =
			record.sandbox?.available === true &&
			(mode !== "required" || record.sandbox.degraded === undefined) &&
			(settings.safety.egress.workers.mode === "open" || record.sandbox.network === null);
		const unsandboxedRefused =
			!sandboxUsable && mode !== "off" && (mode === "required" || host?.allowUnsandboxed !== true);
		const refusedWorkers = record.sandbox?.available ? "native workers needing network isolation" : "native workers";
		const sandbox = `${fleetHostSandboxSummary(record.sandbox)}${unsandboxedRefused ? `, ${refusedWorkers} refused (allowUnsandboxed admits them unless safety.sandbox is required)` : ""}`;
		const notRun = routesNotRun(record);
		return {
			ok: true,
			level: record.ok && notRun === null && !unsandboxedRefused ? ("ok" as const) : ("warn" as const),
			name: `fleet host ${record.hostId}`,
			detail: record.ok
				? `${notRun === null ? "checks passed" : `needs attention: ${notRun}`}; ${eligible ? "eligible from recorded preflight" : `not admitted, run fleet hosts test ${record.hostId} --record`}${recorded ? " (recorded)" : ""}: ${record.host}, pancode ${record.remoteVersion}, project=${record.project?.kind ?? "not verified"}, ${sandbox}; ${connections}${record.note ? `; note: ${record.note}` : ""}`
				: `needs attention: ${record.detail ?? "preflight failed"}${record.sandbox !== null && (!record.sandbox.available || record.sandbox.backend === null) ? `; ${sandbox}` : ""}`,
			...(repaired ? { repaired: true } : {}),
		};
	});
}
