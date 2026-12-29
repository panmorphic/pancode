// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { parseRouteTarget } from "../../core/routes.js";
import { isRecord } from "../../core/type-guards.js";
import { admissionDiagnostic } from "../../domains/dispatch/admission-diagnostic.js";
import type { DispatchRequest } from "../../domains/dispatch/contract.js";
import { parseJsonStringArg } from "../dispatch-arguments.js";
import type { ToolInvokeOptions } from "../registry/contract.js";

type Operator = NonNullable<ToolInvokeOptions["dispatchOperator"]>;

// A host id embedded in a filename, path, or model name is not a placement instruction.
function namedHosts(operator: Operator, routes: ReadonlySet<string>): Map<string, string> {
	const { text } = operator.message;
	const hosts = new Map<string, string>();
	const word = /[`"']?([\w.-]+)[`"']?(?=$|[\s,;:!?)\]])/uy;
	const separator = /(?:\s*,\s*(?:(?:and|und)\s+)?|\s+(?:and|und)\s+)/iuy;
	for (const cue of text.matchAll(/(?<![\p{L}\p{N}_./\\-])(hosts?|on|auf|sur|en)\s+/giu)) {
		word.lastIndex = cue.index + cue[0].length;
		for (;;) {
			const id = word.exec(text)?.[1]?.replace(/\.$/u, "");
			if (!id || !operator.knownHost(id)) break;
			// Echo explicit pairs, never guess which item should get a particular host.
			const paired = /^\s+with\s+model\s+[`"']?([\w.:/@+-]+)/iu
				.exec(text.slice(word.lastIndex))?.[1]
				?.replace(/[.:]+$/u, "");
			hosts.set(id, paired && routes.has(paired) ? `${id} with model ${paired}` : id);
			if (cue[1]?.toLowerCase() !== "hosts") break;
			separator.lastIndex = word.lastIndex;
			if (!separator.test(text)) break;
			word.lastIndex = separator.lastIndex;
		}
	}
	return hosts;
}

function namedRoutes(operator: Operator): Set<string> {
	const routes = new Set<string>();
	for (const [token] of operator.message.text.matchAll(/(?<![\p{L}\p{N}_.:/\\-])[\w.-]+\/[\w.:/@+-]+/gu)) {
		const target = parseRouteTarget(token.replace(/[.:]+$/u, ""));
		if (target?.model && operator.knownRoute(target.connection, target.model))
			routes.add(`${target.connection}/${target.model}`);
	}
	return routes;
}

function asksForWorktree(text: string): boolean {
	for (const clause of text.split(/[;!?\n]|[.,](?=\s|$)/u)) {
		if (/\b(?:not|no|never|without|avoid|skip|don['’]?t|instead of|rather than)\b/iu.test(clause)) continue;
		if (
			/(?<![\w./\\-])(?:(?:in|use|using|create|give each)\s+(?:(?:a|an|its|their|own|separate|isolated|task)\s+)*|(?:isolated|own|separate)\s+(?:task\s+)?)worktrees?(?![\w/\\-]|\.\w)/iu.test(
				clause,
			)
		)
			return true;
	}
	return false;
}

function strings(raw: unknown): string[] {
	const value = parseJsonStringArg(raw);
	return Array.isArray(value)
		? value.filter((entry): entry is string => typeof entry === "string")
		: typeof value === "string"
			? [value]
			: [];
}

/** Warn, never infer a placement or grant a worktree from prose. */
export function unusedOperatorTargets(
	operator: Operator,
	args: Record<string, unknown>,
	requests: readonly DispatchRequest[],
	positions: readonly number[],
): string | null {
	const routes = namedRoutes(operator);
	const hosts = namedHosts(operator, routes);
	const worktree =
		args.worktree !== true && !requests.some((request) => request.worktree) && asksForWorktree(operator.message.text);
	if (!hosts.size && !routes.size && !worktree) return null;
	const use = (host: unknown, route: unknown) => {
		for (const id of strings(host)) hosts.delete(id.trim());
		for (const item of strings(route)) {
			const target = parseRouteTarget(item);
			if (target?.model) routes.delete(`${target.connection}/${target.model}`);
		}
	};
	use(args.host, args.route);
	for (const request of requests) use(request.hosts ?? request.host, request.route);
	if (isRecord(args.review)) use(args.review.host, args.review.route);
	if (args.mode === "compete") {
		if (isRecord(args.judge)) use(args.judge.host, args.judge.route);
		if (Array.isArray(args.candidates))
			for (const candidate of args.candidates) {
				if (isRecord(candidate)) use(candidate.host, candidate.route);
				else use(undefined, candidate);
			}
	}
	if (!hosts.size && !routes.size && !worktree) return null;
	const missing = [
		...(hosts.size ? [`tasks[i].host (worker machine): ${[...hosts.values()].join(", ")}`] : []),
		...(routes.size ? [`tasks[i].route (model): ${[...routes].join(", ")}`] : []),
		...(worktree ? ["worktree: true (each writer in its own task worktree)"] : []),
	];
	const items = requests.map((request, index) => {
		const first = request.task.slice(0, 120).trim().split(/\s+/u).slice(0, 10).join(" ");
		return `tasks[${(positions[index] ?? index + 1) - 1}] ${JSON.stringify(first)}`;
	});
	return admissionDiagnostic(
		`dispatch: nothing started. The operator named targets missing from this call: ${missing.join("; ")}. ` +
			`Resubmit the batch with the operator's assignments on the corresponding items, not just in task text. ${items.join("; ")}`,
	);
}
