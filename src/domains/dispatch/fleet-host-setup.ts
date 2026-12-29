// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolve } from "node:path";
import type { FleetHostSettings } from "../../core/defaults.js";
import { effectiveSettings } from "../../core/settings-layers.js";
import {
	describeFleetHostCheckout,
	describeFleetHostSync,
	executeFleetHostCheckout,
	executeFleetHostSync,
	prepareFleetHostCheckout,
	prepareFleetHostSync,
} from "./fleet-host-checkout.js";
import {
	describeFleetHostInstall,
	executeFleetHostInstall,
	packFleetClient,
	prepareFleetHostInstall,
} from "./fleet-host-install.js";
import {
	HOST_RUNTIMES,
	probeFleetHostRuntimes,
	workerRouteComponents,
	workerRouteReadiness,
} from "./fleet-host-runtimes.js";
import { fleetHost, removeFleetHost, testFleetHost } from "./fleet-hosts.js";
import {
	type FleetPreflightRecord,
	fleetMachineClaims,
	runFleetHostPreflight,
	setupManagesEntry,
} from "./fleet-preflight.js";
import { executeFleetToolInstall, prepareFleetToolInstall } from "./fleet-tool-install.js";

type FleetHostSetupOutcome = "ready" | "previewed" | "needs-attention" | "unreachable";

interface FleetHostSetupOptions {
	projectRoot?: string;
	/** Execute the installs and checkout the probe calls for; without it setup previews them and stops. */
	yes: boolean;
	/** Ask after displaying the prepared changes, while the reviewed artifacts are still held. */
	confirm?: () => Promise<boolean>;
	/** This setup run registered the host, so a refusal that the entry itself causes removes it again. */
	added?: boolean;
	/** Test seam for the SSH client binary. */
	sshBinary?: string;
	write: (line: string) => void;
	batch?: ReturnType<typeof fleetSetupBatch>;
}

/** A setup sweep reserves each machine before changing it, and packs the running client at most once. */
export function fleetSetupBatch(hosts: ReadonlyArray<FleetHostSettings>) {
	let client: ReturnType<typeof packFleetClient> | undefined;
	return {
		claim: fleetMachineClaims(hosts),
		prepare(host: FleetHostSettings) {
			client ??= packFleetClient();
			return prepareFleetHostInstall(host, client);
		},
		async cleanup() {
			// The per-host caller already reported a pack failure and packFleetClient cleaned up its directory.
			await client?.then(
				(pkg) => pkg.cleanup(),
				() => undefined,
			);
		},
	};
}

interface FleetHostSetupResult {
	outcome: FleetHostSetupOutcome;
	/** The recorded check, or the observation that stopped setup before recording. */
	record: FleetPreflightRecord;
	/** False when setup stopped before recording; it has already written why. */
	recorded: boolean;
	/** On a preview, one line per change setup would make on the host, for a confirm card too short for the details. */
	steps?: string[];
}

function destination(host: FleetHostSettings): string {
	return `${host.user !== undefined ? `${host.user}@` : ""}${host.host}${host.port !== undefined ? ` -p ${host.port}` : ""}`;
}

function copyIdDestination(host: FleetHostSettings): string {
	const target = `${host.user !== undefined ? `${host.user}@` : ""}${host.host}`;
	return host.port !== undefined ? `-p ${host.port} ${target}` : target;
}

/**
 * Probe, install this exact build and the runtime components the project's worker routes need when the host lacks them,
 * create the project's checkout when the host has none at this path or bring it to this branch and commit when it is
 * behind, then record the preflight that admits it. Rerunning after every rebuild is the intended use, so a host that
 * already has all of it is only re-recorded.
 */
export async function setupFleetHost(id: string, options: FleetHostSetupOptions): Promise<FleetHostSetupResult> {
	const projectRoot = resolve(options.projectRoot ?? process.cwd());
	const host = fleetHost(id, projectRoot);
	const write = options.write;
	write(`${id}: checking ${destination(host)} over SSH`);
	const ssh = options.sshBinary !== undefined ? { sshBinary: options.sshBinary } : {};
	const probe = await runFleetHostPreflight(host, projectRoot, ssh);
	if (!probe.checks.reachable) {
		write(`  ${probe.detail ?? "unreachable"}`);
		const detail = probe.detail ?? "";
		if (/tailscale ssh requires an additional check|login\.tailscale\.com\/a\//iu.test(detail)) {
			write(
				"  This computer asks you to confirm in a browser before it lets you in, so unattended work would stop. Use an SSH key, or change that rule in Tailscale.",
			);
		} else if (/spawn ssh ENOENT/iu.test(detail)) {
			write(
				`  ssh is not installed on this computer; install the OpenSSH client (Debian/Ubuntu: sudo apt-get install -y openssh-client; Fedora: sudo dnf install -y openssh-clients; Arch: sudo pacman -S openssh), then run 'pancode fleet hosts setup ${id}'.`,
			);
		} else {
			// A name or network failure is not a key problem; sending the operator to accept a host key would not fix it.
			write(
				/could not resolve|name or service not known|nodename nor servname|no route to host|network is unreachable|connection refused|timed out/iu.test(
					detail,
				)
					? `  Check the address and that ${host.host} is on and reachable from this machine, then run 'pancode fleet hosts setup ${id}'.`
					: `  Setup needs key-based SSH and a known host key. Create a key with 'ssh-keygen -t ed25519' if ~/.ssh has none, then copy it with 'ssh-copy-id ${copyIdDestination(host)}'. Run 'ssh ${destination(host)} true' once to accept the host key, then run 'pancode fleet hosts setup ${id}'.`,
			);
		}
		return { outcome: "unreachable", record: probe, recorded: false };
	}
	// Installing on a machine another host holds would only end in a failed check.
	const settings = effectiveSettings(undefined, projectRoot);
	const claim = options.batch?.claim ?? fleetMachineClaims(settings.fleet.hosts);
	const conflict = claim(id, probe.machine);
	if (conflict !== null) {
		const { twin } = conflict;
		probe.ok = false;
		probe.detail = conflict.detail;
		if (options.added === true) {
			removeFleetHost(id);
			write(`  host '${id}' is the same machine as host '${twin}', so setup did not keep the '${id}' entry it added.`);
			write(
				`  Use host '${twin}' for this machine. To reach it under this name or address instead, run 'pancode fleet hosts remove ${twin}', then rerun this setup.`,
			);
		} else {
			write(`  ${probe.detail}`);
			write(
				`  Remove one entry with 'pancode fleet hosts remove ${id}' or 'pancode fleet hosts remove ${twin}', then rerun setup for the one you keep.`,
			);
		}
		return { outcome: "needs-attention", record: probe, recorded: false };
	}
	const needsInstall = !probe.checks.pancodePresent || !probe.checks.versionMatch;
	if (needsInstall && !setupManagesEntry(host)) {
		write(`  ${probe.detail ?? "the worker entry does not run this build"}`);
		return { outcome: "needs-attention", record: probe, recorded: false };
	}
	const indent = (text: string) =>
		text
			.split("\n")
			.map((line) => `  ${line}`)
			.join("\n");
	if (needsInstall || !probe.checks.pathParity) write(`  ${probe.detail ?? "the host does not run this build"}`);
	// Another release on the host answers for its own pins, so what this one lacks is only known once it is installed.
	const runtimes = await probeFleetHostRuntimes(host, settings, options.sshBinary);
	const needed = new Set(workerRouteComponents(settings));
	const components = runtimes.flatMap(({ id, installed }) =>
		needed.has(id) && (installed === "false" || (needsInstall && installed === "unknown")) ? [id] : [],
	);
	const componentLine = (id: (typeof components)[number]) => {
		const { name, version, size } = HOST_RUNTIMES[id];
		const known = runtimes.find((entry) => entry.id === id)?.installed === "false";
		return `Install the ${name} ${version} on ${host.id}${known ? "" : " if it is missing"} (${size}); this project's worker routes need it.`;
	};
	const install = needsInstall ? await (options.batch?.prepare(host) ?? prepareFleetHostInstall(host)) : null;
	let checkout: Awaited<ReturnType<typeof prepareFleetHostCheckout>> | null = null;
	let sync: Awaited<ReturnType<typeof prepareFleetHostSync>> = null;
	try {
		if (install !== null) write(indent(describeFleetHostInstall(install)));
		// The probe found no project at this path, so the first add can bring it instead of a hand clone on every host.
		if (!probe.checks.pathParity) {
			checkout = await prepareFleetHostCheckout(host, projectRoot);
			write(indent("refusal" in checkout ? checkout.refusal : describeFleetHostCheckout(checkout)));
		} else {
			// A change that landed here leaves every host behind, and only this checkout can bring it the new commits.
			sync = await prepareFleetHostSync(host, projectRoot);
			if (sync !== null) write(indent("refusal" in sync ? sync.refusal : describeFleetHostSync(sync)));
		}
		for (const id of components) write(`  ${componentLine(id)}`);
		const plannedCheckout = checkout !== null && !("refusal" in checkout) ? checkout : null;
		const plannedSync = sync !== null && !("refusal" in sync) ? sync : null;
		if (install === null && components.length === 0 && plannedCheckout === null && plannedSync === null) {
			// Nothing to change on the host; the recorded check below says what still stands in the way.
		} else if (!options.yes && !(await options.confirm?.())) {
			const steps = [
				...(install !== null ? ["install PanCode"] : []),
				...components.map((id) => `install the ${HOST_RUNTIMES[id].name}`),
				...(plannedCheckout !== null ? ["create the checkout"] : []),
				...(plannedSync !== null
					? [plannedSync.fromBranch === plannedSync.branch ? "fast-forward the checkout" : "switch the checkout's branch"]
					: []),
			];
			// Setup installs components but never signs in, so the preview already names what it will leave open.
			const open = workerRouteReadiness(
				host,
				runtimes.map((runtime) => ({ ...runtime, installed: "true" })),
				settings,
			).reason;
			if (open !== null) write(`  Setup does not sign in to a runtime. Until you do, this host ${open}.`);
			write(`  Run 'pancode fleet hosts setup ${id} --yes' to ${steps.join(" and ")}, then record.`);
			const headline = (text: string): string => text.split("\n")[0] ?? text;
			return {
				outcome: "previewed",
				record: probe,
				recorded: false,
				steps: [
					...(install !== null ? [headline(describeFleetHostInstall(install))] : []),
					...components.map(componentLine),
					...(plannedCheckout !== null ? [headline(describeFleetHostCheckout(plannedCheckout))] : []),
					...(plannedSync !== null ? [headline(describeFleetHostSync(plannedSync))] : []),
				],
			};
		}
		if (install !== null) {
			await executeFleetHostInstall(install);
			write("  Installed and version-verified.");
		}
		if (components.length > 0) {
			const current =
				install === null ? runtimes : await probeFleetHostRuntimes(fleetHost(id), settings, options.sshBinary);
			for (const { id: component, installed } of current) {
				if (!needed.has(component) || installed !== "false") continue;
				// A failed component leaves the host short of these routes only; the recorded check below says so.
				try {
					await executeFleetToolInstall(prepareFleetToolInstall(id, component));
					write(`  Installed the ${HOST_RUNTIMES[component].name} ${HOST_RUNTIMES[component].version}.`);
				} catch (error) {
					write(`  ${error instanceof Error ? error.message : String(error)}`);
				}
			}
		}
		if (plannedCheckout !== null) {
			// A refused or failed clone is this host's finding; the recorded check below still runs.
			try {
				await executeFleetHostCheckout(plannedCheckout);
				write(`  Created ${plannedCheckout.root} at commit ${plannedCheckout.head.slice(0, 8)}.`);
			} catch (error) {
				write(`  ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		if (plannedSync !== null) {
			try {
				await executeFleetHostSync(plannedSync);
				write(
					`  ${plannedSync.root} is on ${plannedSync.branch} at ${plannedSync.to.slice(0, 8)} (it was on ${plannedSync.fromBranch} at ${plannedSync.from.slice(0, 8)}).`,
				);
			} catch (error) {
				write(`  ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	} finally {
		if (!options.batch) install?.cleanup();
		if (checkout !== null && !("refusal" in checkout)) checkout.cleanup();
		if (sync !== null && !("refusal" in sync)) sync.cleanup();
	}
	const record = await testFleetHost(id, projectRoot, { record: true, ...ssh });
	const ready = record.ok && workerRouteReadiness(fleetHost(id, projectRoot), record.runtimes, settings).runs === "all";
	return { outcome: ready ? "ready" : "needs-attention", record, recorded: true };
}
