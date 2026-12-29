// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * What a host's own worker needs to run a route: the runtime component this release pins, and the host user's sign-in
 * to that runtime. The fleet check records both, `ready for this project` promises them for the project's worker
 * routes, and placement refuses a host whose record rules a worker's route out. PanCode never starts a sign-in.
 */
import type { PancodeSettings } from "../../core/config.js";
import type { FleetHostSettings } from "../../core/defaults.js";
import { mainRoute, routeOf } from "../../core/route-layers.js";
import { collectAllRouteRoles } from "../../core/route-rows.js";
import { runCommandVector } from "../../core/safe-exec.js";
import {
	CLAUDE_AGENT_SDK_VERSION,
	COPILOT_SDK_VERSION,
	type RuntimeComponentId,
	runtimeComponentForRuntime,
} from "../install/index.js";
import { type ConnectionDescriptor, claudeLaunchUsesHostLogin } from "../providers/index.js";
import {
	type FleetPreflightRecord,
	type FleetPreflightVerdict,
	fleetPreflightVerdict,
	pancodeEntryCliBase,
	readFleetPreflightRecords,
} from "./fleet-preflight.js";
import type { FactState } from "./route-facts.js";
import { buildSshArgs, type SshHostEndpoint, sshCommandText } from "./transport.js";

/** One runtime component as the host's worker finds it. Unknown never counts against the host. */
export interface FleetHostRuntime {
	id: RuntimeComponentId;
	installed: FactState;
	signedIn: FactState;
	/** The host has no `copilot` command, so its Copilot sign-in goes through the GitHub CLI. */
	ghLogin?: true;
}

export const HOST_RUNTIMES: Readonly<
	Record<RuntimeComponentId, { name: string; version: string; size: string; account: string }>
> = {
	"copilot-sdk": {
		name: "GitHub Copilot SDK",
		version: COPILOT_SDK_VERSION,
		size: "about 250 MB",
		account: "GitHub Copilot",
	},
	"claude-sdk": { name: "Claude SDK", version: CLAUDE_AGENT_SDK_VERSION, size: "about 410 MB", account: "Claude" },
};

type RuntimeSettings = Readonly<PancodeSettings>;

/** Every connection the project's worker routes can take, by role; a role without a route follows main. */
function workerRouteConnections(settings: RuntimeSettings): ConnectionDescriptor[][] {
	const byId = new Map(settings.connections.map((connection) => [connection.id, connection]));
	return collectAllRouteRoles(settings)
		.filter((role) => role.group === "agents")
		.flatMap((role) => {
			const { status, targets } = routeOf(settings, role);
			const main = status === "unrouted" ? mainRoute(settings) : null;
			const connections = (main !== null ? [main] : targets).flatMap((target) => byId.get(target.connection) ?? []);
			return connections.length > 0 ? [connections] : [];
		});
}

/** The components the project's worker routes need on a host. */
export function workerRouteComponents(settings: RuntimeSettings): RuntimeComponentId[] {
	const runtimes = workerRouteConnections(settings).flat();
	return [...new Set(runtimes.flatMap((connection) => runtimeComponentForRuntime(connection.runtime) ?? []))];
}

/**
 * Claude Code keeps its login in a file on Linux: a subscription, a Console key or a Console profile. Elsewhere only its
 * keychain knows, so the answer stays unknown. A worker reads no user settings, so an `apiKeyHelper` there is no login.
 */
const CLAUDE_LOGIN = [
	`d="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"`,
	`if grep -qs '"claudeAiOauth"' "$d/.credentials.json" || grep -qsE '"primaryApiKey": *"[^"]' "\${CLAUDE_CONFIG_DIR:-$HOME}/.claude.json" || [ -n "$(ls -A "\${ANTHROPIC_CONFIG_DIR:-$HOME/.config/anthropic}/configs" 2>/dev/null)$CLAUDE_CODE_OAUTH_TOKEN$ANTHROPIC_API_KEY$ANTHROPIC_AUTH_TOKEN$ANTHROPIC_BASE_URL$ANTHROPIC_PROFILE$CLAUDE_CODE_USE_BEDROCK$CLAUDE_CODE_USE_VERTEX$CLAUDE_CODE_USE_FOUNDRY" ]; then echo claude-sdk.login=true; elif [ "$(uname)" = Linux ]; then echo claude-sdk.login=false; fi`,
];

/**
 * Ask the host's own worker CLI, which resolves a component exactly as its workers do. A CLI of another release pins
 * its own version, so its answer about that one is unknown here.
 */
export async function probeFleetHostRuntimes(
	host: SshHostEndpoint,
	settings: RuntimeSettings,
	sshBinary = "ssh",
): Promise<FleetHostRuntime[]> {
	const ids = [
		...new Set(settings.connections.flatMap((connection) => runtimeComponentForRuntime(connection.runtime) ?? [])),
	];
	const cli = pancodeEntryCliBase(host);
	if (ids.length === 0) return [];
	const script = ids.flatMap((id) => [
		...(cli !== null
			? [`printf '${id}.component=%s\\n' "$(${cli} programs status ${id} --json </dev/null 2>/dev/null | tr -d '\\n')"`]
			: []),
		...(id === "claude-sdk"
			? CLAUDE_LOGIN
			: cli !== null
				? [
						`printf '${id}.login=%s\\n' "$(${cli} auth status ${id} --json </dev/null 2>/dev/null | tr -d '\\n')"`,
						"command -v copilot >/dev/null 2>&1 || echo copilot-sdk.gh=yes",
					]
				: []),
	]);
	const result = await runCommandVector(sshBinary, buildSshArgs(host, script.join("; ")), {
		timeoutMs: 30_000,
		maxOutputBytes: 64_000,
	});
	const lines = result.stdout.split("\n").map((line) => line.trim());
	const answer = (prefix: string) => lines.find((line) => line.startsWith(prefix))?.slice(prefix.length) ?? "";
	return ids.map((id) => {
		const component = parseObject(answer(`${id}.component=`));
		const installed =
			component?.version === HOST_RUNTIMES[id].version && typeof component.installed === "boolean"
				? (`${component.installed}` as const)
				: "unknown";
		return {
			id,
			installed,
			signedIn: id === "claude-sdk" ? loginFact(answer("claude-sdk.login=")) : copilotLogin(answer(`${id}.login=`)),
			...(id === "copilot-sdk" && answer("copilot-sdk.gh=") !== "" ? { ghLogin: true as const } : {}),
		};
	});
}

function parseObject(text: string): Record<string, unknown> | null {
	try {
		const value: unknown = JSON.parse(text);
		return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
	} catch {
		// No answer or an older CLI's: the fact stays unknown.
		return null;
	}
}

function loginFact(text: string): FactState {
	return text === "true" || text === "false" ? text : "unknown";
}

/** `auth status` is also absent when the component is missing or its runtime did not start, which proves no sign-out. */
function copilotLogin(text: string): FactState {
	const rows = parseObject(text)?.credentials;
	const row = Array.isArray(rows) ? (rows[0] as { state?: unknown; source?: unknown } | undefined) : undefined;
	if (row?.state === "present") return "true";
	return row?.state === "absent" && typeof row.source === "string" && row.source.startsWith("not signed in")
		? "false"
		: "unknown";
}

interface RuntimeGap {
	problem: string;
	fix: string;
}

/** Why this host cannot run a worker on `connection`, or null when nothing it reported says so. */
function runtimeGap(
	host: FleetHostSettings,
	runtimes: ReadonlyArray<FleetHostRuntime>,
	connection: ConnectionDescriptor,
): RuntimeGap | null {
	const id = runtimeComponentForRuntime(connection.runtime);
	const found = runtimes.find((runtime) => runtime.id === id);
	if (id === null || found === undefined) return null;
	const { name, version, account } = HOST_RUNTIMES[id];
	if (found.installed === "false")
		return {
			problem: `the ${name} ${version} is not installed there`,
			fix: `run 'pancode fleet hosts setup ${host.id} --yes'`,
		};
	if (found.signedIn !== "false" || (id === "claude-sdk" && !claudeLaunchUsesHostLogin(connection.auth))) return null;
	const login = id === "claude-sdk" ? ["claude", "auth", "login"] : [found.ghLogin ? "gh" : "copilot", "login"];
	if (found.ghLogin) login.splice(1, 0, "auth");
	return {
		problem: `${account} is not signed in there`,
		fix: `sign in yourself with '${sshCommandText(host, login, true)}', then run 'pancode fleet hosts test ${host.id} --record'`,
	};
}

/** Why none of `connections` can run a worker on this host, or null when one of them can. */
export function hostRouteRefusal(
	host: FleetHostSettings,
	runtimes: ReadonlyArray<FleetHostRuntime>,
	connections: ReadonlyArray<ConnectionDescriptor>,
): string | null {
	const gaps = connections.map((connection) => ({ connection, gap: runtimeGap(host, runtimes, connection) }));
	const [first] = gaps;
	if (!first?.gap || gaps.some(({ gap }) => gap === null)) return null;
	return `host '${host.id}' cannot run a worker on ${first.connection.id}: ${first.gap.problem}; ${first.gap.fix}`;
}

/** The same refusal for a worker already placed on `hostId`, so a list of fallbacks skips what that host cannot run. */
export function placedRouteRefusal(
	hostId: string | undefined,
	projectRoot: string,
	settings: RuntimeSettings | undefined,
): (connection: ConnectionDescriptor) => string | null {
	const host = settings?.fleet.hosts.find((entry) => entry.id === hostId);
	const runtimes =
		host === undefined
			? undefined
			: readFleetPreflightRecords().find((entry) => entry.hostId === hostId && entry.projectRoot === projectRoot)
					?.runtimes;
	return (connection) => (host && runtimes ? hostRouteRefusal(host, runtimes, [connection]) : null);
}

interface WorkerRouteReadiness {
	/** How many of the project's worker routes this host can run. */
	runs: "all" | "some" | "none";
	/** What does not run there, why, and what the operator does about it; null when every route runs. */
	reason: string | null;
}

export function workerRouteReadiness(
	host: FleetHostSettings,
	runtimes: ReadonlyArray<FleetHostRuntime>,
	settings: RuntimeSettings,
): WorkerRouteReadiness {
	const running = new Set<string>();
	const blocked = new Map<string, { gap: RuntimeGap; connections: Set<string> }>();
	for (const connections of workerRouteConnections(settings)) {
		const gaps = connections.map((connection) => runtimeGap(host, runtimes, connection));
		const usable = connections[gaps.indexOf(null)];
		if (usable !== undefined) {
			running.add(usable.id);
			continue;
		}
		const gap = gaps[0];
		if (!gap) continue;
		const group = blocked.get(gap.problem) ?? { gap, connections: new Set() };
		for (const connection of connections) group.connections.add(connection.id);
		blocked.set(gap.problem, group);
	}
	if (blocked.size === 0) return { runs: "all", reason: null };
	const why = [...blocked.values()]
		.map(({ gap, connections }) => `${[...connections].join(", ")}: ${gap.problem}; ${gap.fix}`)
		.join(". ");
	return running.size > 0
		? { runs: "some", reason: `runs only this project's workers on ${[...running].join(", ")}. ${why}` }
		: { runs: "none", reason: `runs none of this project's workers. ${why}` };
}

export interface FleetProjectReadiness extends FleetPreflightVerdict {
	/** The host is admitted and runs every worker route of the project. `ok` alone still admits the routes it can run. */
	ready: boolean;
	runs: WorkerRouteReadiness["runs"];
}

/** The recorded check together with the project's worker routes: what every surface that says "ready" reads. */
export function fleetProjectReadiness(
	host: FleetHostSettings,
	projectRoot: string,
	settings: RuntimeSettings | undefined,
	records: ReadonlyArray<FleetPreflightRecord> = readFleetPreflightRecords(),
): FleetProjectReadiness {
	const verdict = fleetPreflightVerdict(host, projectRoot, records);
	const record = records.find((entry) => entry.hostId === host.id && entry.projectRoot === projectRoot);
	if (!verdict.ok || record === undefined) return { ...verdict, ready: false, runs: "none" };
	const routes: WorkerRouteReadiness =
		settings === undefined ? { runs: "all", reason: null } : workerRouteReadiness(host, record.runtimes, settings);
	return { ...verdict, ...routes, ready: routes.runs === "all" };
}
