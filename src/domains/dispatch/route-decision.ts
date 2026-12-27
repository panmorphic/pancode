// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Builders for the `RouteResolutionSummary` record carried by `route.decided` and
 * `run.settled.routeResolution`.
 */

import { ROUTE_SCOPES, type RouteResolution, type RouteScope } from "../../core/routes.js";
import type { RouteResolutionSummary } from "../../core/telemetry/run-schemas.js";

export type { RouteResolutionSummary };

const VALID_SCOPES: ReadonlySet<string> = new Set(ROUTE_SCOPES);

/** Build the persisted resolution summary for one executed target of a `RouteResolution`. */
export function routeResolutionSummary(input: {
	role: string;
	resolution: RouteResolution;
	connection: string;
	model: string | null;
	thinkingLevel: string | null;
	host: string;
	/** Explicit 0-based position in the target list when already known (e.g. from retry chain walk). */
	position?: number;
}): RouteResolutionSummary {
	const head = input.resolution.steps.find((step) => step.skipped === null) ?? null;
	const foundPosition = input.resolution.targets.findIndex(
		(target) => target.connection === input.connection && (target.model === null || target.model === input.model),
	);
	const position = input.position ?? (foundPosition >= 0 ? foundPosition : 0);
	return {
		role: input.role,
		target: {
			connection: input.connection,
			model: input.model,
			thinkingLevel: input.thinkingLevel,
			host: input.host,
		},
		origin:
			head === null
				? null
				: {
						scope: head.scope,
						key: head.key,
						...(head.set !== undefined ? { set: head.set } : {}),
					},
		position,
		order: input.resolution.order,
		reasons: [...(input.resolution.reasons ?? [])],
	};
}

/** Clone a `RouteResolutionSummary` without sharing nested target, origin, or reasons arrays. */
export function cloneRouteResolutionSummary(summary: RouteResolutionSummary): RouteResolutionSummary {
	return {
		role: summary.role,
		target: { ...summary.target },
		origin: summary.origin === null ? null : { ...summary.origin },
		position: summary.position,
		order: summary.order,
		reasons: [...summary.reasons],
	};
}

/** Parse a `<scope>:<key>` string (e.g. `user:agents`) into a `RouteResolutionSummary["origin"]`, or null. */
export function parseRouteOriginString(routeFrom: string | undefined): RouteResolutionSummary["origin"] {
	if (!routeFrom) return null;
	const colon = routeFrom.indexOf(":");
	if (colon <= 0) return null;
	const scope = routeFrom.slice(0, colon);
	const key = routeFrom.slice(colon + 1);
	if (!VALID_SCOPES.has(scope) || key.length === 0) return null;
	return { scope: scope as RouteScope, key };
}
