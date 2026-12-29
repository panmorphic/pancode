// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readSettings } from "../core/config.js";
import type { FleetHostSettings } from "../core/defaults.js";
import { effectiveSettings } from "../core/settings-layers.js";
import { remoteJobsByHost } from "../domains/dispatch/delivery-status.js";
import { workerRouteReadiness } from "../domains/dispatch/fleet-host-runtimes.js";
import {
	addFleetHost,
	FILES_LEFT_ON_HOST,
	fleetHost,
	inspectFleetHosts,
	readActiveLeaseHosts,
	removeFleetHost,
	testFleetHost,
} from "../domains/dispatch/fleet-hosts.js";
import type { FleetPreflightRecord } from "../domains/dispatch/fleet-preflight.js";
import { fleetHostSandboxSummary } from "../domains/dispatch/fleet-preflight.js";
import { type CommandFlags, readCommand } from "./lib/flags.js";
import { leafSpec } from "./lib/help.js";
import { leaves as fleetLeaves } from "./specs/fleet.js";

/** How many runs that still need a host `list` names before it only counts them. */
const LISTED_JOBS = 5;

const HOSTS = {
	add: leafSpec(fleetLeaves, "fleet hosts add"),
	discover: leafSpec(fleetLeaves, "fleet hosts discover"),
	install: leafSpec(fleetLeaves, "fleet hosts install"),
	installProgram: leafSpec(fleetLeaves, "fleet hosts programs install"),
	list: leafSpec(fleetLeaves, "fleet hosts list"),
	remove: leafSpec(fleetLeaves, "fleet hosts remove"),
	setup: leafSpec(fleetLeaves, "fleet hosts setup"),
	test: leafSpec(fleetLeaves, "fleet hosts test"),
} as const;

function hostSub(spec: { readonly usage: string }): string {
	return spec.usage.slice("fleet hosts ".length);
}

const HELP = `pancode fleet hosts <command>

Register an SSH machine here to open its GUI or send a worker there.
Opening it shows its projects and sessions. Sending a worker keeps your session here.

  setup <id> [--host <SSH alias or address> and add flags] [--yes]
  setup --all [--yes]                   add the host when --host is given, install this exact build
                                        and the runtime components this project's worker routes
                                        need when the host lacks them, create the project checkout or
                                        bring it to this branch and commit when it is behind
                                        (preview without --yes), and record the check; rerun
                                        after every rebuild or land
  add <id> --host <SSH alias or address> [--user <name>] [--port <number>]
      [--identity-file <path>] [--entry <worker command>] [--version-command <command>]
      [--labels <comma-separated labels>] [--max-workers <number>] [--test] [--record]
                                        register a host (--max-workers defaults to 1); --test
                                        probes it after adding, --record also records the check
  ${hostSub(HOSTS.discover)}                     list your own computers from Tailscale and SSH config
  ${hostSub(HOSTS.install)}                  preview a user-level install of this exact client; --yes executes
  ${hostSub(HOSTS.installProgram)}  preview a user-level remote install of asciinema, copilot-sdk or
                                           claude-sdk pinned by the host's PanCode; --yes executes
  ${hostSub(HOSTS.list)}                         show recorded readiness, check age and runs that still need the host
  ${hostSub(HOSTS.remove)}                           remove a host without deleting remote files
  ${hostSub(HOSTS.test)}         probe without remote writes; --record updates local eligibility

Only workers need a passing check for this project: the same build and path,
with shared files or a matching clean checkout, and a host that runs its worker
routes. Setup previews what is missing and names a sign-in for you to do there.
Opening the GUI needs a compatible build, not a copy of your project.
`;

class HostsUsageError extends Error {}

type HostFlags = Omit<CommandFlags<(typeof HOSTS)["add"]>, "test" | "record" | "host">;

function hostFromFlags(id: string, sshHost: string, flags: HostFlags): FleetHostSettings {
	return {
		id,
		host: sshHost,
		maxWorkers: flags["max-workers"] ?? 1,
		residency: "observe",
		...(flags.user !== undefined ? { user: flags.user } : {}),
		...(flags["identity-file"] !== undefined ? { identityFile: flags["identity-file"] } : {}),
		...(flags.entry !== undefined ? { pancodeEntry: flags.entry } : {}),
		...(flags["version-command"] !== undefined ? { pancodeVersionCommand: flags["version-command"] } : {}),
		...(flags.port !== undefined ? { port: flags.port } : {}),
		...(flags.labels !== undefined
			? {
					labels: flags.labels
						.split(",")
						.map((value) => value.trim())
						.filter(Boolean),
				}
			: {}),
	};
}

/** The checks passed and the host runs every worker route of this project, else what it does not run and why. */
function routesNotRun(record: FleetPreflightRecord): string | null {
	return record.ok
		? workerRouteReadiness(fleetHost(record.hostId), record.runtimes, effectiveSettings(undefined, process.cwd())).reason
		: null;
}

function writeRecord(record: FleetPreflightRecord, recorded: boolean): void {
	const notRun = routesNotRun(record);
	process.stdout.write(
		`${record.hostId}: ${record.ok && notRun === null ? "checks passed" : "needs attention"}${recorded ? " (recorded)" : " (observation only)"}\n`,
	);
	if (record.project)
		process.stdout.write(
			`  project=${record.project.kind}${record.project.head ? ` commit=${record.project.head}` : ""}\n`,
		);
	if (record.sandbox !== null) process.stdout.write(`  ${fleetHostSandboxSummary(record.sandbox)}\n`);
	if (record.detail) process.stdout.write(`  ${record.detail}\n`);
	if (notRun) process.stdout.write(`  ${notRun}\n`);
	if (record.note) process.stdout.write(`  note: ${record.note}\n`);
	for (const fact of record.connections)
		process.stdout.write(
			`  ${fact.connectionId}: network=${fact.reachable} listingAccess=${fact.authentication ?? "unknown"} model=${fact.modelAvailable} runtime=${fact.runtimeCompatible}\n`,
		);
}

/** Registration only checks the requested id, address and flags, so a refusal is a usage error, not a failed step. */
function registerHost(host: FleetHostSettings): void {
	try {
		addFleetHost(host);
	} catch (error) {
		throw new HostsUsageError(error instanceof Error ? error.message : String(error));
	}
}

export async function runFleetHosts(args: ReadonlyArray<string>): Promise<number> {
	if (args.includes("--help") || args.includes("-h") || args[0] === "help") {
		process.stdout.write(HELP);
		return 0;
	}
	try {
		const sub = args[0];
		if (sub === "list") {
			const command = readCommand(HOSTS.list, args.slice(1));
			if (typeof command === "number") return command;
			const leaseHosts = readActiveLeaseHosts();
			const hosts = inspectFleetHosts(process.cwd(), leaseHosts);
			const { jobs, unreadable } = await remoteJobsByHost();
			if (command.flags.json) {
				const listed = hosts.map((item) => ({ ...item, remoteJobs: jobs.get(item.host.id) ?? [] }));
				process.stdout.write(`${JSON.stringify({ hosts: listed, unreadableJobs: unreadable }, null, 2)}\n`);
			} else {
				process.stdout.write(`local  implicit local worker host  active=${leaseHosts.local ?? 0}\n`);
				for (const item of hosts) {
					const age = item.ageMs === null ? "never" : `${Math.floor(item.ageMs / 60_000)}m ago`;
					const seenMs = item.lastSeenAt !== null ? Date.now() - Date.parse(item.lastSeenAt) : null;
					const lastSeen =
						item.activeWorkers > 0
							? "busy"
							: seenMs !== null && Number.isFinite(seenMs)
								? `${Math.max(0, Math.floor(seenMs / 60_000))}m ago`
								: "never";
					process.stdout.write(
						`${item.host.id}  ${item.host.host}  ${item.readiness}  active=${item.activeWorkers}/${item.host.maxWorkers}  lastSeen=${lastSeen}  checked ${age}  labels=${item.host.labels?.join(",") || "none"}\n`,
					);
					if (item.reason) process.stdout.write(`  ${item.reason}\n`);
					const remoteJobs = jobs.get(item.host.id) ?? [];
					const lines = remoteJobs.map((job) => `run ${job.runId}: ${job.status}`);
					const folded = remoteJobs.filter((job) => !job.safeToStop).length - LISTED_JOBS;
					if (folded > 0)
						lines.splice(
							LISTED_JOBS,
							folded,
							`${folded} more run${folded === 1 ? " still needs" : "s still need"} this host; --json lists ${folded === 1 ? "it" : "them"}`,
						);
					for (const line of lines) process.stdout.write(`  ${line}\n`);
				}
				if (unreadable.length > 0)
					process.stdout.write(
						`PanCode cannot read the delivery record of ${unreadable.length} remote run${unreadable.length === 1 ? "" : "s"}, so it cannot say whether the host is still needed: ${unreadable.slice(0, LISTED_JOBS).join(", ")}${unreadable.length > LISTED_JOBS ? ", ..." : ""}\n`,
					);
				if (!hosts.length)
					process.stdout.write("No remote hosts. Set one up with 'pancode fleet hosts setup <id> --host <host>'.\n");
			}
			return 0;
		}
		if (sub === "remove") {
			const command = readCommand(HOSTS.remove, args.slice(1));
			if (typeof command === "number") return command;
			const [id] = command.positional;
			const running = readActiveLeaseHosts()[id] ?? 0;
			removeFleetHost(id);
			process.stdout.write(`Removed host ${id}. ${FILES_LEFT_ON_HOST}\n`);
			if (running > 0)
				process.stdout.write(
					`  ${running} worker${running === 1 ? " is" : "s are"} still running there; each finishes and returns its result, and no new work goes there.\n`,
				);
			return 0;
		}
		if (sub === "add") {
			const command = readCommand(HOSTS.add, args.slice(1));
			if (typeof command === "number") return command;
			const { test, record, ...flags } = command.flags;
			const host = hostFromFlags(command.positional[0], flags.host, flags);
			registerHost(host);
			process.stdout.write(`Added ${host.id} (${host.host}).\n`);
			if (test || record) return runFleetHosts(["test", host.id, ...(record ? ["--record"] : [])]);
			process.stdout.write(`Next: pancode fleet hosts setup ${host.id}\n`);
			return 0;
		}
		if (sub === "setup") {
			const command = readCommand(HOSTS.setup, args.slice(1));
			if (typeof command === "number") return command;
			const { all, yes = false, ...flags } = command.flags;
			const [id] = command.positional;
			const describesHost = Object.keys(flags).length > 0;
			if (all && describesHost) return command.usageError("--all does not take host flags");
			const hosts = readSettings().fleet.hosts;
			const known = new Set(hosts.map((host) => host.id));
			const ids = id === undefined ? [...known] : [id];
			let added = false;
			if (id !== undefined) {
				if (!known.has(id)) {
					if (flags.host === undefined)
						throw new HostsUsageError(`unknown fleet host '${id}'; give --host <SSH alias or address> to add it`);
					registerHost(hostFromFlags(id, flags.host, flags));
					process.stdout.write(`Added ${id} (${flags.host}).\n`);
					added = true;
				} else if (describesHost) {
					throw new HostsUsageError(`host '${id}' already exists; change its connection with remove and add`);
				}
			}
			if (ids.length === 0) {
				process.stdout.write("No remote hosts. Set one up with 'pancode fleet hosts setup <id> --host <host>'.\n");
				return 0;
			}
			const { fleetSetupBatch, setupFleetHost } = await import("../domains/dispatch/fleet-host-setup.js");
			const batch = all ? fleetSetupBatch(hosts) : undefined;
			try {
				const results = await Promise.all(
					ids.map(async (id) => {
						try {
							const result = await setupFleetHost(id, {
								yes,
								added,
								...(batch ? { batch } : {}),
								write: (line) => process.stdout.write(`${batch && !line.startsWith(`${id}:`) ? `${id}: ` : ""}${line}\n`),
							});
							if (result.recorded) writeRecord(result.record, true);
							return result.outcome === "ready" || result.outcome === "previewed";
						} catch (error) {
							if (!batch) throw error;
							process.stderr.write(`pancode fleet hosts: ${id}: ${error instanceof Error ? error.message : String(error)}\n`);
							return false;
						}
					}),
				);
				return results.every(Boolean) ? 0 : 1;
			} finally {
				await batch?.cleanup();
			}
		}
		if (sub === "discover") {
			const command = readCommand(HOSTS.discover, args.slice(1));
			if (typeof command === "number") return command;
			const [{ findMyMachines }, { interopUserHome }] = await Promise.all([
				import("../domains/dispatch/fleet-host-discovery.js"),
				import("../core/xdg.js"),
			]);
			const home = interopUserHome();
			const hosts = home === null ? [] : readSettings().fleet.hosts;
			const machines = await findMyMachines({ home, hosts });
			if (command.flags.json) {
				const { computers, ...rest } = machines;
				process.stdout.write(`${JSON.stringify({ ...rest, candidates: computers }, null, 2)}\n`);
				return 0;
			}
			if (machines.self !== null) {
				process.stdout.write(
					`This computer: ${machines.self.dnsName ?? "local"}${machines.self.os ? ` (${machines.self.os})` : ""}\n`,
				);
			}
			if (machines.reason !== null) {
				process.stdout.write(`${machines.reason}\n`);
			}
			if (machines.computers.length > 0) {
				process.stdout.write("Other computers (SSH and worker readiness are not checked):\n");
				for (const c of machines.computers) {
					const kindStatus =
						c.source === "ssh-config"
							? "SSH config"
							: `${c.os ?? "OS unknown"}, ${c.online === true ? "online" : c.online === false ? "offline" : "status unknown"}`;
					const parts = [`${c.name} (${kindStatus})`, c.address];
					if (c.registeredAs !== null) parts.push(`registered as host '${c.registeredAs}'`);
					if (c.note !== null) parts.push(c.note);
					process.stdout.write(`${parts.join("  ")}\n`);
				}
			} else {
				process.stdout.write("No other computers found. You can still add an SSH alias or address directly.\n");
			}
			if (machines.tailscale === "ok" || machines.phones > 0) {
				process.stdout.write(`Phones: ${machines.phones}\n`);
			}
			process.stdout.write("Set one up: pancode fleet hosts setup <id> --host <address>\n");
			return 0;
		}
		if (sub === "install") {
			const command = readCommand(HOSTS.install, args.slice(1));
			if (typeof command === "number") return command;
			const { prepareFleetHostInstall, describeFleetHostInstall, executeFleetHostInstall } = await import(
				"../domains/dispatch/fleet-host-install.js"
			);
			const plan = await prepareFleetHostInstall(fleetHost(command.positional[0]));
			try {
				process.stdout.write(`${describeFleetHostInstall(plan)}\n`);
				if (!command.flags.yes) {
					process.stdout.write(`Run 'pancode fleet hosts install ${plan.host.id} --yes' to execute.\n`);
					return 0;
				}
				await executeFleetHostInstall(plan);
				process.stdout.write(`Installed and version-verified. Next: pancode fleet hosts setup ${plan.host.id}\n`);
				return 0;
			} finally {
				plan.cleanup();
			}
		}
		if (sub === "programs") {
			const { prepareFleetToolInstall, describeFleetToolInstall, executeFleetToolInstall, FLEET_TOOLS, isFleetTool } =
				await import("../domains/dispatch/index.js");
			const usage = `programs install requires <host-id> and one of ${FLEET_TOOLS.join(", ")}`;
			if (args[1] !== "install") throw new HostsUsageError(usage);
			const command = readCommand(HOSTS.installProgram, args.slice(2));
			if (typeof command === "number") return command;
			const [id, program] = command.positional;
			if (!isFleetTool(program)) return command.usageError(usage);
			const plan = prepareFleetToolInstall(id, program);
			process.stdout.write(`${describeFleetToolInstall(plan)}\n`);
			if (!command.flags.yes) {
				process.stdout.write(`Run 'pancode fleet hosts programs install ${plan.host.id} ${program} --yes' to execute.\n`);
				return 0;
			}
			const output = await executeFleetToolInstall(plan);
			process.stdout.write(`${output.trim()}\n`);
			return 0;
		}
		if (sub === "test") {
			const command = readCommand(HOSTS.test, args.slice(1));
			if (typeof command === "number") return command;
			const { json, record: recorded = false } = command.flags;
			const record = await testFleetHost(command.positional[0], process.cwd(), { record: recorded });
			const notRun = routesNotRun(record);
			const ready = record.ok && notRun === null;
			if (json)
				process.stdout.write(`${JSON.stringify({ ...record, ok: ready, detail: record.detail ?? notRun }, null, 2)}\n`);
			else {
				writeRecord(record, recorded);
				if (record.ok && !recorded)
					process.stdout.write(`Record this check with: pancode fleet hosts test ${record.hostId} --record\n`);
			}
			return ready ? 0 : 1;
		}
		throw new HostsUsageError(`unknown host command '${sub ?? ""}'`);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (error instanceof HostsUsageError) {
			process.stderr.write(`pancode fleet hosts: ${message}\n${HELP}`);
			return 2;
		}
		process.stderr.write(`pancode fleet hosts: ${message}\n`);
		return 1;
	}
}
