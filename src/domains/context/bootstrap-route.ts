// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type RouteSettingsView, routeOf, targetWithDefaultModel } from "../../core/route-layers.js";
import { agentRole, explainRoute } from "../../core/routes.js";
import type { ThinkingLevel } from "../../core/views/thinking-levels.js";

/**
 * The internal agent that reads a repository and returns the handbook payload.
 * It exists as its own recipe rather than as a prompt layered over Scout: a
 * recipe's `resultContract` is enforced in the worker and sealed by the
 * orchestrator, so a task prompt claiming to override it changes nothing a
 * model is graded on. Scout obeying its own recipe was the bug.
 */
export const CONTEXT_BOOTSTRAP_AGENT_ID = "context-bootstrap";

export interface BootstrapRoute {
	connection: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
}

const MAX_MODEL_LABEL_CHARS = 64;

function resolveBootstrapRouteInternal(settings: RouteSettingsView): {
	route: BootstrapRoute | null;
	error?: string;
} {
	const resolution = routeOf(settings, agentRole(CONTEXT_BOOTSTRAP_AGENT_ID, "balanced"));
	const first = resolution.targets[0];
	if (resolution.status !== "routed" || first === undefined) {
		return {
			route: null,
			error: `bootstrap has no route: ${explainRoute(resolution).join("\n")}`,
		};
	}
	const head = resolution.steps.find((step) => step.skipped === null);
	const route = targetWithDefaultModel(settings, first);
	const explicit = head?.key === CONTEXT_BOOTSTRAP_AGENT_ID;
	const thinkingLevel =
		!explicit && (route.thinkingLevel === "xhigh" || route.thinkingLevel === "max") ? "medium" : route.thinkingLevel;
	return {
		route: {
			connection: route.connection,
			...(route.model ? { model: route.model } : {}),
			...(thinkingLevel ? { thinkingLevel } : {}),
		},
	};
}

/**
 * The bootstrap agent's route, resolved through the shared route table (`context-bootstrap` -> `agents.balanced` -> `agents`).
 * Inherited `xhigh` or `max` thinking levels (meant for coders) are capped to `medium`; an explicit
 * `context-bootstrap` route keeps its configured level.
 */
export function resolveBootstrapRoute(settings: RouteSettingsView): BootstrapRoute {
	const resolved = resolveBootstrapRouteInternal(settings);
	if (resolved.route === null) throw new Error(resolved.error ?? "bootstrap has no route");
	return resolved.route;
}

/** Resolve the bootstrap route without throwing when the role is off or unrouted. */
export function tryResolveBootstrapRoute(settings: RouteSettingsView | undefined): BootstrapRoute | null {
	if (!settings) return null;
	return resolveBootstrapRouteInternal(settings).route;
}

/** Fill `route.model` from the matching connection's `defaultModel` when a CLI `--connection` override left it unset. */
export function withBootstrapRouteDefaultModel(settings: RouteSettingsView, route: BootstrapRoute): BootstrapRoute {
	if (route.model) return route;
	const filled = targetWithDefaultModel(settings, {
		connection: route.connection,
		model: null,
		thinkingLevel: route.thinkingLevel ?? null,
	});
	return {
		connection: filled.connection,
		...(filled.model ? { model: filled.model } : {}),
		...(route.thinkingLevel ? { thinkingLevel: route.thinkingLevel } : {}),
	};
}

/** Bounded operator-visible label for a bootstrap route's model, or null when unrouted. */
export function bootstrapRouteModelLabel(
	route: Pick<BootstrapRoute, "connection" | "model"> | null | undefined,
): string | null {
	if (!route) return null;
	const raw = (route.model ?? route.connection).replace(/\s+/gu, " ").trim();
	if (raw.length === 0) return null;
	return raw.length > MAX_MODEL_LABEL_CHARS ? `${raw.slice(0, MAX_MODEL_LABEL_CHARS - 1)}…` : raw;
}
