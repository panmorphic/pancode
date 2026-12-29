// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** `pancode routes`: inspect, explain, edit, switch sets, and plan model-role routes across scopes. */

import { loadDomains } from "../core/domain-loader.js";
import { EXIT_CODES } from "../core/exit-codes.js";
import {
	formatRouteEntry,
	type RouteEntryValue,
	routeOf,
	routeWriteShadows,
	setRoute,
	type WritableRouteScope,
} from "../core/route-layers.js";
import {
	buildRouteRow,
	buildRouteTableSnapshot,
	findRoleSpec,
	formatRouteEntryText,
	formatRowOrigin,
	formatRowTarget,
	planWithInferredMain,
	type RouteRow,
	routeConnectionLookup,
	type SetupInUse,
	setupInUse,
	setupWords,
} from "../core/route-rows.js";
import { formatRouteTarget, ROLE_WANTS, SIDE_ROLES } from "../core/routes.js";
import { closestKnownKey, formatSettingsFailure } from "../core/settings-issues.js";
import { readStrictLayeredSettings, writeProjectRoutes } from "../core/settings-layers.js";
import { dataClassWord } from "../core/views/data-class-words.js";
import { discoverAgentRecipes } from "../domains/agents/index.js";
import { createAgentsDomainModule } from "../domains/agents/module.js";
import { routedAgents } from "../domains/agents/spec.js";
import { ConfigDomainModule } from "../domains/config/module.js";
import {
	createLiveRouteOrderer,
	createMeasuredRouteOrderer,
	createRouteQuotaDenial,
} from "../domains/dispatch/index.js";
import { createExtensionsDomainModule } from "../domains/extensions/module.js";
import { ensurePancodeState } from "../domains/install/index.js";
import { readServedPlugins } from "../domains/plugins/index.js";
import { PluginsDomainModule } from "../domains/plugins/module.js";
import {
	type ProvidersContract,
	planRoutes,
	type RouteInventoryAgent,
	type RoutePlan,
	type RouteStatusSnapshot,
	routeTableOptions,
} from "../domains/providers/index.js";
import { ProvidersDomainModule } from "../domains/providers/module.js";
import { getRuntimeRegistry } from "../domains/providers/registry.js";
import { SafetyDomainModule } from "../domains/safety/module.js";
import { loadSkills } from "../domains/skills/skills/loader.js";
import { readCommand } from "./lib/flags.js";
import { helpRequested, leafSpec } from "./lib/help.js";
import { jsonDocument, writeCliFailure, writeJson } from "./lib/json-out.js";
import type { ErrorSlug } from "./lib/slugs.js";
import { leaves as routesLeaves, spec as routesSpec } from "./specs/routes.js";
import { column, displayWidth, terminalColumns } from "./text-layout.js";

const HELP = `pancode routes

Inspect and edit model-role routes across user, project, and local scopes.

Usage:
  pancode routes [--json]
  pancode routes --why <role> [--json]
  pancode ${leafSpec(routesLeaves, "routes set").usage}
  pancode ${leafSpec(routesLeaves, "routes clear").usage}
  pancode ${leafSpec(routesLeaves, "routes use").usage}
  pancode ${leafSpec(routesLeaves, "routes plan").usage}

Scopes:
  user      ~/.config/pancode/settings.yaml (default)
  local     .pancode/settings.local.yaml (this machine, this project)
  project   .pancode/settings.yaml (shared with the repository)
`;

const settingScope = (scope: "user" | "project" | "local" = "user"): WritableRouteScope =>
	scope === "local" ? "project.local" : scope;

const displayScope = (scope: WritableRouteScope): "user" | "project" | "local" =>
	scope === "project.local" ? "local" : scope === "project" ? "project" : "user";

function fail(path: ReadonlyArray<string>, slug: ErrorSlug, message: string, json: boolean, code: number): number {
	writeCliFailure({ path, slug, message, json });
	return code;
}

const writeRouteAtScope = (scope: WritableRouteScope, key: string, value: RouteEntryValue | null, cwd: string): void =>
	setRoute(scope, key, value, { cwd, writers: { project: writeProjectRoutes } });

const ROUTES_LIVE_PROBE_TIMEOUT_MS = 3_000;

interface LoadedRouteEnv {
	settings: ReturnType<typeof readStrictLayeredSettings>["settings"];
	agents: RouteInventoryAgent[];
	statuses: ReadonlyArray<RouteStatusSnapshot>;
	providers?: ProvidersContract;
	knowledgeBase?: ProvidersContract["knowledgeBase"];
}

async function withRouteEnv(
	cwd: string,
	path: ReadonlyArray<string>,
	json: boolean,
	run: (env: LoadedRouteEnv) => number,
	options: { live?: boolean } = {},
): Promise<number> {
	ensurePancodeState();
	const loaded = await loadDomains([
		ConfigDomainModule,
		SafetyDomainModule,
		PluginsDomainModule,
		createExtensionsDomainModule({ servedPlugins: readServedPlugins }),
		createAgentsDomainModule({ loadSkills }),
		ProvidersDomainModule,
	]);
	try {
		const providers = loaded.getContract("providers");
		if (options.live === true && providers !== undefined) {
			try {
				await providers.probeAllLive({
					reasoning: false,
					signal: AbortSignal.timeout(ROUTES_LIVE_PROBE_TIMEOUT_MS),
				});
			} catch {
				// Best-effort live catalog refresh: fall back to static/cached statuses when a probe times out or fails.
			}
		}
		const { settings } = readStrictLayeredSettings(cwd);
		const statuses = providers?.list() ?? [];
		return run({
			settings,
			agents: routedAgents(loaded.getContract("agents")?.listSpecs() ?? [], settings),
			statuses,
			...(providers !== undefined ? { providers } : {}),
			...(providers?.knowledgeBase !== undefined ? { knowledgeBase: providers.knowledgeBase } : {}),
		});
	} catch (error) {
		return fail(path, "io", formatSettingsFailure(error), json, EXIT_CODES.failed);
	} finally {
		await loaded.stop();
	}
}

function formatTable(
	rows: ReadonlyArray<RouteRow>,
	setup: SetupInUse | null,
	isTty = process.stdout.isTTY === true,
): string {
	const dataText = (r: RouteRow): string => (r.dataClass !== undefined ? dataClassWord(r.dataClass) : "");
	const roleW = Math.max(8, ...rows.map((r) => displayWidth(r.role))) + 2;
	const dataW = Math.max(4, ...rows.map((r) => displayWidth(dataText(r)))) + 2;
	let targetW: number;
	let originW: number;
	let showData: boolean;
	if (isTty) {
		const remaining = Math.max(30, terminalColumns() - roleW - 12);
		const baseTargetW = Math.max(20, Math.floor(remaining * 0.52));
		const naturalTargetW = Math.max(6, ...rows.map((r) => displayWidth(formatRowTarget(r)))) + 2;
		const minTargetW = Math.max(20, Math.min(baseTargetW, naturalTargetW));
		if (remaining - dataW >= minTargetW + 14) {
			showData = true;
			const afterData = remaining - dataW;
			targetW = Math.max(minTargetW, Math.min(baseTargetW, afterData - 14));
			originW = Math.max(14, afterData - targetW);
		} else {
			// Drop the DATA column whole on narrow terminals so TARGET keeps its width and class words are never clipped mid-word (#50).
			showData = false;
			targetW = baseTargetW;
			originW = Math.max(14, remaining - targetW);
		}
	} else {
		// Redirected or piped output keeps full target, data, and source text without 80-column truncation.
		showData = true;
		targetW = Math.max(6, ...rows.map((r) => displayWidth(formatRowTarget(r)))) + 2;
		originW = Math.max(6, ...rows.map((r) => displayWidth(formatRowOrigin(r)))) + 2;
	}
	const header = showData
		? `${column("ROLE", roleW - 2)}  ${column("TARGET", targetW - 2)}  ${column("DATA", dataW - 2)}  ${column("SOURCE", originW - 2)}  STATE`
		: `${column("ROLE", roleW - 2)}  ${column("TARGET", targetW - 2)}  ${column("SOURCE", originW - 2)}  STATE`;
	return `${[
		...(setup !== null ? [`Setup: ${setupWords(setup)}`] : []),
		header,
		...rows.map((r) =>
			(showData
				? `${column(r.role, roleW - 2)}  ${column(formatRowTarget(r), targetW - 2)}  ${column(dataText(r), dataW - 2)}  ${column(formatRowOrigin(r), originW - 2)}  ${r.state ?? ""}`
				: `${column(r.role, roleW - 2)}  ${column(formatRowTarget(r), targetW - 2)}  ${column(formatRowOrigin(r), originW - 2)}  ${r.state ?? ""}`
			).trimEnd(),
		),
	].join("\n")}\n`;
}

function formatPlanOutput(plan: RoutePlan): string {
	const lines = [
		...(plan.main ? [`main -> ${formatRouteTarget(plan.main)}`] : []),
		...Object.entries(plan.table.routes).map(
			([role, entry]) =>
				`${role} -> ${formatRouteEntryText(entry)}${plan.reasons[role] ? `  (${plan.reasons[role]})` : ""}`,
		),
		...(plan.pendingProposals.length > 0
			? [
					"",
					"Suggestions to confirm, metered or Hosted (pin manually with `pancode routes set`):",
					...plan.pendingProposals.map((p) => `  ${p.role} -> ${formatRouteTarget(p.target)}  (${p.reason})`),
				]
			: []),
		...(plan.unrouted.length > 0 ? ["", "Unrouted:", ...plan.unrouted.map((u) => `  ${u.role}: ${u.reason}`)] : []),
	];
	return lines.length === 0
		? "No routes to plan; configure a connection first with `pancode configure`.\n"
		: `${lines.join("\n")}\n`;
}

const KNOWN_STATIC_ROUTE_KEYS: ReadonlyArray<string> = [
	"main",
	"side",
	"agents",
	...ROLE_WANTS.map((want) => `agents.${want}`),
	...SIDE_ROLES.map((spec) => spec.id),
];

function unknownRouteKeyWarning(
	key: string,
	settings: ReturnType<typeof readStrictLayeredSettings>["settings"],
	cwd: string,
): string | null {
	if (key === "use" || key.startsWith("task.")) return null;
	const known = new Set<string>(KNOWN_STATIC_ROUTE_KEYS);
	for (const recipe of discoverAgentRecipes(loadSkills, cwd)) known.add(recipe.id);
	for (const peer of settings.integrations.externalAgents?.entries ?? []) known.add(peer.id);
	if (known.has(key)) return null;
	const suggestion = closestKnownKey(key, [...known]);
	return suggestion !== null
		? `Warning: '${key}' is not a known role or agent id (did you mean '${suggestion}'?).`
		: `Warning: '${key}' is not a known role or agent id.`;
}

function runWriteSubcommand(sub: "set" | "clear" | "use", args: ReadonlyArray<string>, cwd: string): number {
	const path = ["routes", sub];
	const command = readCommand(leafSpec(routesLeaves, `routes ${sub}`), args, HELP);
	if (typeof command === "number") return command;
	const { flags, positional } = command;
	const json = flags.json === true;
	const scope = settingScope(flags.scope);
	const [name, ...targets] = positional;
	let key: string;
	let value: RouteEntryValue | null;
	let payload: Record<string, unknown>;
	let summary: string;

	if (sub === "set") {
		const order = "order" in flags ? flags.order : undefined;
		const hosts = (("host" in flags ? flags.host : undefined) ?? []).flatMap((v) =>
			v
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean),
		);
		if (targets.length === 0 && hosts.length === 0) return command.usageError("name a <target> or a --host");
		key = name;
		value =
			hosts.length === 0 && (order === undefined || order === "listed")
				? targets.length === 1
					? (targets[0] as string)
					: targets
				: {
						...(targets.length === 1 ? { to: targets[0] as string } : targets.length > 1 ? { to: targets } : {}),
						...(hosts.length === 1 ? { host: hosts[0] as string } : hosts.length > 1 ? { host: hosts } : {}),
						...(order !== undefined ? { order } : {}),
					};
		payload = { role: name, value, scope: displayScope(scope) };
		summary = `Saved routes.${name} (${displayScope(scope)}).`;
	} else if (sub === "clear") {
		key = name;
		value = null;
		payload = { role: key, cleared: true, scope: displayScope(scope) };
		summary = `Cleared routes.${key} (${displayScope(scope)}).`;
	} else {
		try {
			const defined = Object.keys(readStrictLayeredSettings(cwd).settings.routeSets ?? {});
			if (!defined.includes(name))
				return fail(
					path,
					"not_found",
					`no route set named '${name}'; defined: ${defined.join(", ") || "none"}`,
					json,
					EXIT_CODES.failed,
				);
		} catch (error) {
			return fail(path, "usage", formatSettingsFailure(error), json, EXIT_CODES.notStarted);
		}
		key = "use";
		value = name;
		payload = { use: name, scope: displayScope(scope) };
		summary = `Setup: ${name} (${displayScope(scope)}).`;
	}

	try {
		writeRouteAtScope(scope, key, value, cwd);
		const afterSettings = readStrictLayeredSettings(cwd).settings;
		const shadows = value === null ? [] : routeWriteShadows(afterSettings, scope, key);
		const warning = sub === "set" ? unknownRouteKeyWarning(key, afterSettings, cwd) : null;
		if (json) {
			writeJson(
				process.stdout,
				jsonDocument({
					...payload,
					...(shadows.length > 0 ? { shadowedBy: shadows } : {}),
					...(warning !== null ? { warning } : {}),
				}),
			);
		} else {
			const lines = [summary];
			if (shadows.length > 0) lines.push(`Overridden here by ${shadows.join(", ")}.`);
			if (warning !== null) lines.push(warning);
			process.stdout.write(`${lines.join("\n")}\n`);
		}
		return EXIT_CODES.success;
	} catch (error) {
		return fail(path, "usage", formatSettingsFailure(error), json, EXIT_CODES.notStarted);
	}
}

async function runPlan(args: ReadonlyArray<string>, cwd: string): Promise<number> {
	const path = ["routes", "plan"];
	const command = readCommand(leafSpec(routesLeaves, "routes plan"), args, HELP);
	if (typeof command === "number") return command;
	const { apply = false, json = false } = command.flags;
	const scope = settingScope(command.flags.scope);
	return withRouteEnv(cwd, path, json, (env) => {
		const registry = getRuntimeRegistry();
		const plan = planWithInferredMain(env.settings, (main) =>
			planRoutes({
				settings: env.settings,
				main,
				statuses: env.statuses,
				runtimeFor: (id) => registry.get(id),
				agents: env.agents,
				...(env.knowledgeBase !== undefined ? { knowledgeBase: env.knowledgeBase } : {}),
			}),
		);
		const applied: string[] = [];
		if (apply) {
			// A routed or explicitly disabled main is the operator's own: rewriting it from an inferred target would drop
			// fallbacks, overwrite `off`, or copy a narrower scope's main into this one.
			if (plan.main !== null && routeOf(env.settings, "main").status === "unrouted") {
				writeRouteAtScope(scope, "main", formatRouteTarget(plan.main), cwd);
				applied.push("main");
			}
			for (const [role, entry] of Object.entries(plan.table.routes)) {
				writeRouteAtScope(scope, role, formatRouteEntry(entry), cwd);
				applied.push(role);
			}
		}
		if (json) {
			writeJson(
				process.stdout,
				jsonDocument({
					main: plan.main ? formatRouteTarget(plan.main) : null,
					routes: Object.fromEntries(Object.entries(plan.table.routes).map(([r, e]) => [r, formatRouteEntry(e)])),
					reasons: plan.reasons,
					proposals: plan.pendingProposals.map((p) => ({
						role: p.role,
						target: formatRouteTarget(p.target),
						reason: p.reason,
					})),
					unrouted: plan.unrouted,
					...(apply ? { applied, scope: displayScope(scope) } : {}),
				}),
			);
		} else {
			process.stdout.write(formatPlanOutput(plan));
			if (apply)
				process.stdout.write(
					applied.length > 0
						? `Applied ${applied.length} route${applied.length === 1 ? "" : "s"} (${displayScope(scope)}).\n`
						: "Nothing to apply.\n",
				);
		}
		return EXIT_CODES.success;
	});
}

export async function runRoutesCommand(args: ReadonlyArray<string>, cwd = process.cwd()): Promise<number> {
	const first = args[0];
	if (first === "set" || first === "clear" || first === "use") return runWriteSubcommand(first, args.slice(1), cwd);
	if (first === "plan") return runPlan(args.slice(1), cwd);
	if (first !== undefined && !first.startsWith("-") && !helpRequested(args)) {
		const message = `unknown routes subcommand: ${first}`;
		return fail(["routes"], "unknown_command", message, args.includes("--json"), EXIT_CODES.notStarted);
	}
	const command = readCommand(routesSpec, args, HELP);
	if (typeof command === "number") return command;
	const { json = false, why: whyRole } = command.flags;
	return withRouteEnv(
		cwd,
		["routes"],
		json,
		(env) => {
			const orderMeasured = createMeasuredRouteOrderer();
			const registry = getRuntimeRegistry();
			const options = {
				...routeTableOptions(
					env,
					undefined,
					env.providers === undefined ? undefined : createRouteQuotaDenial(env.providers),
				),
				connectionFor: routeConnectionLookup(env.settings.connections, (id) => registry.get(id)?.tier),
				orderMeasured,
			};
			if (whyRole !== undefined) {
				const orderLive =
					env.providers !== undefined
						? createLiveRouteOrderer({ settings: env.settings, providers: env.providers })
						: undefined;
				const row = buildRouteRow(env.settings, findRoleSpec(whyRole, env.agents), {
					...options,
					...(orderLive !== undefined ? { orderLive } : {}),
				});
				if (json) writeJson(process.stdout, jsonDocument({ row, explanation: row.explanation }));
				else process.stdout.write(`${row.explanation.join("\n")}\n`);
				return EXIT_CODES.success;
			}
			const snapshot = buildRouteTableSnapshot(env.settings, options);
			if (json) writeJson(process.stdout, jsonDocument(snapshot));
			else process.stdout.write(formatTable(snapshot.rows, setupInUse(env.settings, snapshot.rows)));
			return EXIT_CODES.success;
		},
		{ live: whyRole === undefined },
	);
}
