// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { renderUsdLimit } from "../core/telemetry/render.js";
import type { WorkerContextPolicy, WorkerContextProvenance } from "../domains/context/worker/contract.js";

/**
 * Plan-scale dispatch detection and the operator-facing plan artifact.
 *
 * A dispatch call is plan-scale when it fans out more than one task, runs a
 * compete topology, applies a compete winner, or places work on a remote
 * fleet host. Default autonomy routes exactly these calls through
 * ONE plan approval: the registry parks the call with the rendered plan as
 * the ask, and approving it approves the whole plan. Yolo never stops;
 * the dispatch tool logs the same artifact's hash into every run's receipt
 * (RunPlanProvenance) so the chain records what would have been approved.
 *
 * The dispatch tool's admission planner seals a resolved artifact for each
 * production call and holds it beside the arguments, never in them. That
 * artifact pins effective connection/model/host choices and any active route
 * approval into execution.
 */

import { sha256Hex } from "../core/hash.js";
import { gitExecFileSync } from "../core/internal-git-run.js";
import { splitRouteReason } from "../core/routes.js";
import { isRecord } from "../core/type-guards.js";
import { refusedTaskLines } from "../core/views/approval-words.js";
import type { ResultContract } from "../domains/agents/result-contract-types.js";
import type { AgentAutomationAuthority } from "../domains/agents/spec.js";
import type { DispatchRequest } from "../domains/dispatch/contract.js";
import type { ExecutionRole } from "../domains/dispatch/execution-role.js";
import type { FleetRunCard } from "../domains/dispatch/fleet-run-card.js";
import type { DispatchIntent } from "../domains/dispatch/intent.js";
import { DispatchPathScopeInferenceError, resolveDispatchPathScope } from "../domains/dispatch/path-scope.js";
import { cloneRouteResolutionSummary, type RouteResolutionSummary } from "../domains/dispatch/route-decision.js";
import type { RoutingIntent } from "../domains/dispatch/routing-intent.js";
import type { DispatchPlanTopology, RunPlanProvenance } from "../domains/dispatch/types.js";
import type { DispatchFailoverCandidate, DispatchFailoverMode } from "../domains/dispatch/validation.js";
import { COUNCIL_DEFAULT_AGENT_ID, type DispatchRejectedTask, prepareDispatchArguments } from "./dispatch-arguments.js";
import type { DispatchCouncilSettings, DispatchToolDeps } from "./dispatch-types.js";

export type { DispatchPlanTopology };

/**
 * A fleet plan's origin: a Scout split it continues, a batch whose tasks named their own dependencies, or a
 * playbook whose card (`DispatchPlanView.fleetRun`) lists its steps; `planHash` is that card's approval identity.
 */
type DispatchPlanSource =
	| null
	| {
			kind: "scout-transition";
			runId: string;
			runDigest: string;
			executionPlanHash: string;
	  }
	| { kind: "dependency-plan"; executionPlanHash: string }
	| { kind: "playbook"; name: string; planHash: string };

/** The execution plan a Scout or dependency-plan source seals; a playbook seals its card instead. */
export function sourceExecutionPlanHash(source: DispatchPlanSource): string | null {
	return source === null || source.kind === "playbook" ? null : source.executionPlanHash;
}

/** A source as a dispatched run's provenance records it; a playbook run is recorded by its own fleet root. */
export function provenancePlanSource(source: DispatchPlanSource): RunPlanProvenance["source"] {
	return source === null || source.kind === "playbook" ? null : { ...source };
}

type DispatchPlanAuthorityGrant = null | {
	requested: AgentAutomationAuthority;
	basis: "operator-plan-approval" | "yolo-policy" | "harness-read-only";
};

export interface DispatchPlanTaskView {
	record?: boolean;
	agent: string;
	/** Exact bounded task being approved, sanitized only when rendered. */
	task: string;
	/** Exact canonical bounded briefing approved for this task. */
	briefing?: string;
	context?: WorkerContextPolicy;
	workerContext?: WorkerContextProvenance;
	worktree?: true;
	apply?: "merge" | "preserve";
	worktreeDestination?: string;
	model?: string;
	host?: string;
	/** Effective transport identity; host is authenticated for SSH placement. */
	hostKind?: "local" | "ssh";
	sshHost?: string;
	/** Effective configured connection id used as the execution pin. */
	connection?: string;
	/** Coordinator role when the topology expands one user task into several runs. */
	role?: "task" | "builder" | "reviewer" | "candidate" | "judge" | "member" | "synthesis";
	council?: { label: string; color?: string; round: number; rounds: number; synthesis: "none" | "judge" | "vote" };
	/** One-based source task or gate cycle/candidate number. */
	position?: number;
	/** Hard routing bounds sealed into the plan. */
	routingIntent?: RoutingIntent;
	/** Approved failover mode sealed into the plan. */
	failover?: DispatchFailoverMode;
	/** Exact approved fallback tuples, order-significant, present only for approved failover. */
	allowedCandidates?: ReadonlyArray<DispatchFailoverCandidate>;
	/** Resolved route summary sealed into the plan; null on un-previewed drafts. */
	routeResolution?: RouteResolutionSummary | null;
	/** Concrete baseline and authenticated authority basis for agent:auto; null for explicit requests. */
	agentSelection: NonNullable<DispatchRequest["agentSelection"]> | null;
	stepId: string | null;
	dependencies: ReadonlyArray<string>;
	executionRole: ExecutionRole;
	expectedResultContract: ResultContract["kind"] | null;
	authorityGrant: DispatchPlanAuthorityGrant;
	wave: number | null;
	intent?: DispatchIntent;
	resolvedVerification?: NonNullable<DispatchRequest["resolvedVerification"]>;
	/** Admission parts only the run can settle, shown on the card as checked at run. */
	checkedAtRun?: ReadonlyArray<string>;
	/** The bounds that stop this run (cost estimate, or wall clock and tool ceiling on an unpriced route). */
	limits?: string;
	/** Where the run writes, from its envelope (M7). */
	writes?: string;
	/** Resolved thinking level sealed onto the approved task so plan pinning preserves `:thinking`. */
	thinkingLevel?: NonNullable<DispatchRequest["thinkingLevel"]>;
	/** First `explainRoute` line naming the route and where it came from. */
	route?: string;
	/** `<scope>:<key>` origin of the winning route (for example `user:agents`). */
	routeFrom?: string;
	/** Targets skipped during route resolution before the winning target was taken. */
	routeSkipped?: ReadonlyArray<{ target: string; reason: string }>;
	/** Capabilities the run's envelope withheld, one line each (M7). */
	withheld?: ReadonlyArray<string>;
	/** Each candidate route's forecast beside the choice, one line each, the route that runs first (R4). */
	forecasts?: ReadonlyArray<string>;
}

export interface DispatchPlanView {
	topology: DispatchPlanTopology;
	taskCount: number;
	/** True when this call requires plan approval at default autonomy. */
	planScale: boolean;
	/**
	 * Set when a plan-scale call is admitted at default autonomy without the plan stop: every task of the
	 * host-sealed plan is a read-only run on this machine (maintainer 2026-11-21 13:40Z). See `isReadOnlyPlan`.
	 */
	readOnlyPlan?: true;
	tasks: DispatchPlanTaskView[];
	/** What the call also asked for and admission refused, one line per reason; `text` carries the same lines. */
	refused?: string[];
	/**
	 * Rendered plan artifact, deterministic for identical arguments against an
	 * unchanged working tree. The tree is an input because an intent-less task's scope
	 * lines resolve a "../"-leading prose token by probing the dispatch root, so
	 * creating or deleting the probed file between two renders of the same call
	 * changes this text and the hash below. Nothing re-derives the hash to compare
	 * it; both renders of one call happen in the same synchronous admission pass.
	 */
	text: string;
	/** sha256 of the rendered artifact. */
	hash: string;
	/** Scheduling ceiling visible in the approved artifact; 0 means no session ceiling. */
	costCeilingUsd?: number;
	/** Whole-plan deadline for a fleet dependency plan. */
	deadlineMs?: number;
	/** Supervised compete-winner confirmation, when this is an apply action. */
	confirmation?: { branch: string; group: string; index: number; cwd?: string };
	/** The playbook's approval card when this call starts a playbook run; `text` is then the card's text. */
	fleetRun?: FleetRunCard;
}

export interface ResolvedDispatchPlanArtifact {
	topology: DispatchPlanTopology;
	source: DispatchPlanSource;
	maxWorkers: number | null;
	onFailure: "stop" | "continue" | null;
	tasks: Array<
		Required<Pick<DispatchPlanTaskView, "agent" | "task" | "model" | "host" | "connection">> &
			Required<Pick<DispatchPlanTaskView, "hostKind" | "failover">> &
			Required<Pick<DispatchPlanTaskView, "routingIntent">> &
			Pick<
				DispatchPlanTaskView,
				| "briefing"
				| "record"
				| "context"
				| "workerContext"
				| "worktree"
				| "apply"
				| "worktreeDestination"
				| "sshHost"
				| "role"
				| "council"
				| "position"
				| "allowedCandidates"
				| "intent"
				| "resolvedVerification"
				| "checkedAtRun"
				| "limits"
				| "writes"
				| "thinkingLevel"
				| "route"
				| "routeFrom"
				| "routeSkipped"
				| "routeResolution"
				| "withheld"
				| "forecasts"
			> &
			Required<
				Pick<
					DispatchPlanTaskView,
					| "agentSelection"
					| "stepId"
					| "dependencies"
					| "executionRole"
					| "expectedResultContract"
					| "authorityGrant"
					| "wave"
				>
			>
	>;
	costCeilingUsd: number;
	deadlineMs: number | null;
	confirmation?: { branch: string; group: string; index: number; cwd?: string };
}

export function withResolvedPlanTaskPin(
	request: DispatchRequest,
	task: ResolvedDispatchPlanArtifact["tasks"][number] | undefined,
	options: { pinTask?: boolean; pinBriefing?: boolean } = {},
): DispatchRequest {
	if (task === undefined) return request;
	if (task.workerContext !== undefined && request.contextSeed?.provenance.contentHash !== task.workerContext.contentHash)
		throw new Error("worker context: admitted seed no longer matches the plan");
	const {
		record: _record,
		briefing: _briefing,
		context: _context,
		contextSeed: _contextSeed,
		failover: _failover,
		allowedCandidates: _candidates,
		agentSelection: _agentSelection,
		routeResolution: _routeResolution,
		assignmentDeadlineAt: _deadline,
		assignmentHardDeadlineAt: _hardDeadline,
		runWallMs: _wall,
		executionRole: _executionRole,
		...base
	} = request;
	return {
		...base,
		agentId: task.agent,
		...(task.record !== undefined ? { record: task.record } : {}),
		...(task.context ? { context: structuredClone(task.context) } : {}),
		...(task.workerContext && request.contextSeed ? { contextSeed: structuredClone(request.contextSeed) } : {}),
		executionRole: task.executionRole,
		...(request.reservation !== undefined &&
		(task.stepId !== null || (task.role !== undefined && task.position !== undefined))
			? {
					reservation: {
						ownerId: request.reservation.ownerId,
						memberId: task.stepId ?? `${task.role}-${task.position}`,
					},
				}
			: {}),
		routingIntent: structuredClone(task.routingIntent),
		failover: task.failover,
		...(task.agentSelection === null ? {} : { agentSelection: structuredClone(task.agentSelection) }),
		...(task.routeResolution !== undefined && task.routeResolution !== null
			? { routeResolution: cloneRouteResolutionSummary(task.routeResolution) }
			: {}),
		...(task.allowedCandidates === undefined
			? {}
			: { allowedCandidates: task.allowedCandidates.map((candidate) => ({ ...candidate })) }),
		task: options.pinTask === false ? request.task : task.task,
		...(options.pinBriefing === false
			? request.briefing !== undefined
				? { briefing: request.briefing }
				: {}
			: task.briefing !== undefined
				? { briefing: task.briefing }
				: {}),
		...(task.worktree === true
			? {
					worktree: true as const,
					apply: task.apply ?? "merge",
					...(task.worktreeDestination === undefined ? {} : { taskWorktreeDestination: task.worktreeDestination }),
				}
			: {}),
		...(task.intent !== undefined ? { intent: structuredClone(task.intent) } : {}),
		...(task.resolvedVerification !== undefined
			? { resolvedVerification: task.resolvedVerification.map((check) => ({ ...check, argv: [...check.argv] })) }
			: {}),
		connection: task.connection,
		model: task.model,
		...(task.thinkingLevel !== undefined ? { thinkingLevel: task.thinkingLevel } : {}),
		...(task.routeFrom !== undefined ? { routeFrom: task.routeFrom } : {}),
		...(task.routeSkipped !== undefined && task.routeSkipped.length > 0
			? { routeSkipped: task.routeSkipped.map((entry) => ({ ...entry })) }
			: {}),
		host: task.host,
		plannedHost: {
			id: task.host,
			kind: task.hostKind,
			...(task.sshHost !== undefined ? { host: task.sshHost } : {}),
		},
	};
}

function str(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** Keep terminal control bytes and line breaks out of approval artifacts without losing their identity. */
function safeField(value: string, bindChangedValue = true, keepLines = false): string {
	let result = "";
	for (const character of value) {
		const code = character.codePointAt(0) ?? 0;
		// A JSON-quoted preview keeps its line breaks escaped on the plan line, so a reader can show them as rows.
		if (keepLines && character === "\n") result += "\n";
		else if (keepLines && character === "\t") result += " ";
		else result += code < 32 || (code >= 127 && code <= 159) ? "?" : character;
		if (result.length >= 256) {
			result = `${result.slice(0, 255)}…`;
			break;
		}
	}
	if (!bindChangedValue || result === value) return result;
	return `${result}{sha256=${sha256Hex(value)}}`;
}

/**
 * The scope lines of the approval artifact, for a task with no typed intent.
 *
 * `cwd` is the dispatch's own working directory, not this process's: prose
 * inference probes a "../"-leading token against the dispatch root, so a plan
 * rendered against `process.cwd()` would show the operator a working context
 * the run does not resolve whenever the call carries an explicit `cwd` (a
 * worktree, most often). Passing it makes this render and admission read the
 * same tree, which is also the sense in which the artifact is deterministic:
 * identical arguments against an unchanged tree, not against any tree.
 */
function renderInferredPathScope(task: DispatchPlanTaskView, cwd: string | undefined): string[] {
	if (task.intent !== undefined) return [];
	let scope: ReturnType<typeof resolveDispatchPathScope>;
	try {
		scope = resolveDispatchPathScope({
			agentId: task.agent,
			executionRole: task.executionRole,
			task: task.task,
			...(cwd !== undefined ? { cwd } : {}),
			...(task.briefing !== undefined ? { briefing: task.briefing } : {}),
		});
	} catch (error) {
		// Admission renders this plan before any tool hook fires. A throw here
		// escaped every hook, so the turn record, the loop guard and the audit
		// never saw the call; the run itself rejects the same scope with its error.
		if (!(error instanceof DispatchPathScopeInferenceError)) throw error;
		return [`    scope mode=inferred unresolved=${error.code}`];
	}
	const lines = ["    scope mode=inferred"];
	for (const [policy, entries] of [
		["working_context", scope.provenance.workingContextPaths],
		["write_boundary", scope.provenance.writeBoundaries],
	] as const) {
		for (const entry of entries) {
			for (const evidence of entry.evidence) {
				lines.push(
					`    scope ${policy} path=${JSON.stringify(safeField(entry.path))} provenance=${evidence.provenance} source=${evidence.source} confidence=${evidence.confidence} reason=${evidence.reason}`,
				);
			}
		}
	}
	if (scope.provenance.workingContextPaths.length === 0 && scope.provenance.writeBoundaries.length === 0) {
		lines.push("    scope policy_paths=none");
	}
	// Named here as well as on the dispatch-time notice, because this artifact is
	// the surface an operator approves: a token the run anchored somewhere the
	// prose did not spell, or discarded outright, would otherwise be visible in
	// the plan only as a scope line that has no counterpart in the task text.
	for (const entry of scope.parentTokens) {
		lines.push(
			`    scope parent_token raw=${JSON.stringify(safeField(entry.token))} resolved=${
				entry.resolved === null ? "dropped" : JSON.stringify(safeField(entry.resolved))
			} source=${entry.source}`,
		);
	}
	return lines;
}

function firstString(value: unknown): string | undefined {
	if (typeof value === "string" && value.trim().length > 0) return value.trim();
	if (Array.isArray(value) && typeof value[0] === "string" && value[0].trim().length > 0) return value[0].trim();
	return undefined;
}

function taskViews(args: Record<string, unknown>): DispatchPlanTaskView[] {
	const tasks = Array.isArray(args.tasks) ? args.tasks : [];
	const sharedAgent = str(args.agent) ?? "coder";
	const sharedHost = firstString(args.host);
	const sharedRoute = firstString(args.route);
	return tasks.map((item) => {
		const record = isRecord(item) ? item : {};
		const view: DispatchPlanTaskView = {
			agent: str(record.agent) ?? sharedAgent,
			task: str(item) ?? str(record.task) ?? "(invalid task)",
			agentSelection: null,
			stepId: null,
			dependencies: [],
			executionRole: "builder",
			expectedResultContract: null,
			authorityGrant: null,
			wave: null,
		};
		const capture = "record" in record ? record.record : args.record;
		if (typeof capture === "boolean") view.record = capture;
		const briefing = "briefing" in record ? str(record.briefing) : str(args.briefing);
		if (briefing !== undefined) view.briefing = briefing;
		const worktree = "worktree" in record ? record.worktree : args.worktree;
		if (worktree === true) {
			view.worktree = true;
			const apply = "apply" in record ? record.apply : args.apply;
			view.apply = apply === "preserve" ? "preserve" : "merge";
		}
		const host = firstString(record.host) ?? sharedHost;
		if (host !== undefined) view.host = host;
		const route = firstString(record.route) ?? sharedRoute;
		if (route !== undefined) view.route = route;
		const failover = failoverModeOf(record.failover) ?? failoverModeOf(args.failover);
		if (failover !== undefined) view.failover = failover;
		const rawCandidates = "allowedCandidates" in record ? record.allowedCandidates : args.allowedCandidates;
		const candidates = canonicalCandidates(rawCandidates);
		if (failover === "approved" && candidates !== null) view.allowedCandidates = candidates;
		return view;
	});
}

function failoverModeOf(value: unknown): DispatchFailoverMode | undefined {
	return value === "none" || value === "approved" ? value : undefined;
}

/**
 * Canonicalize an approved failover envelope: trim every field, drop malformed
 * tuples, and preserve order (order is the approved preference and is part of
 * the plan hash). Returns null when the list is absent or empty after cleanup.
 */
function canonicalCandidates(value: unknown): DispatchFailoverCandidate[] | null {
	if (!Array.isArray(value)) return null;
	const out: DispatchFailoverCandidate[] = [];
	for (const item of value) {
		if (!isRecord(item)) return null;
		const agentId = str(item.agentId);
		const connection = str(item.connection);
		const model = str(item.model);
		const host = str(item.host);
		if (!agentId || !connection || !model || !host) return null;
		out.push({ agentId, connection, model, host });
	}
	return out.length > 0 ? out : null;
}

/** Select topology without rendering unresolved task scope or consulting provider state. */
export function dispatchPlanTopology(args: Record<string, unknown>): DispatchPlanTopology {
	if (isRecord(args.apply_winner)) return "compete";
	if (args.mode === "compete") return "compete";
	if (args.mode === "council") return "council";
	if (args.review === true || isRecord(args.review)) return "review";
	if (args.detach === true) return "detached";
	if (args.mode === "sequential") return "sequential";
	if (args.mode === "pipeline") return "pipeline";
	return "parallel";
}

function winnerLandPreview(
	confirmation: NonNullable<ResolvedDispatchPlanArtifact["confirmation"]>,
	fallbackCwd: string | undefined,
): { destination: string; mode: "fast-forward" | "merge"; subject: string } | null {
	const root = confirmation.cwd ?? fallbackCwd ?? process.cwd();
	try {
		const destination = gitExecFileSync(["-C", root, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim();
		let mode: "fast-forward" | "merge" = "merge";
		try {
			gitExecFileSync(["-C", root, "merge-base", "--is-ancestor", "HEAD", confirmation.branch], { encoding: "utf8" });
			mode = "fast-forward";
		} catch {
			mode = "merge";
		}
		const subject = gitExecFileSync(["-C", root, "log", "-1", "--format=%s", confirmation.branch], {
			encoding: "utf8",
		}).trim();
		return {
			destination: destination.length > 0 && destination !== "HEAD" ? destination : "HEAD",
			mode,
			subject,
		};
	} catch {
		return null;
	}
}

function councilSeatText({ label, agent, host, route }: DispatchCouncilSettings["members"][number]): string {
	const target = typeof route === "string" ? route : route?.join(" -> ");
	return `${safeField(label)}=${safeField(agent ?? COUNCIL_DEFAULT_AGENT_ID)}${host ? `@${safeField(host)}` : ""}${target ? ` via ${safeField(target)}` : ""}`;
}

export function describeDispatchRosters(deps: Pick<DispatchToolDeps, "getWorkerRosters">): string[] {
	return Object.entries(deps.getWorkerRosters?.() ?? {}).map(
		([name, roster]) => `${safeField(name)}: ${roster.members.map(councilSeatText).join("; ")}`,
	);
}

function renderPlanText(
	topology: DispatchPlanTopology,
	tasks: ReadonlyArray<DispatchPlanTaskView>,
	refused: ReadonlyArray<string>,
	costCeilingUsd: number | undefined,
	deadlineMs: number | null,
	source: DispatchPlanSource,
	maxWorkers: number | null,
	onFailure: ResolvedDispatchPlanArtifact["onFailure"],
	cwd: string | undefined,
	confirmation?: ResolvedDispatchPlanArtifact["confirmation"],
): string {
	const isWinnerLand = confirmation !== undefined && tasks.length === 0;
	// Only admitted seats belong here: the operator's text may name a roster the call didn't use.
	const seats = new Set<string>();
	if (topology === "council") {
		for (const task of tasks) {
			if (task.role !== "member" || !task.council) continue;
			const route = [task.connection, task.model].filter(Boolean).join("/");
			seats.add(councilSeatText({ label: task.council.label, agent: task.agent, host: task.host ?? "local", route }));
		}
	}
	const lines = [
		`dispatch plan: topology=${topology} tasks=${tasks.length}${seats.size ? ` seats: ${[...seats].join("; ")}` : ""}`,
		...refused,
		...(isWinnerLand
			? []
			: [
					`advisory session cost baseline: ${costCeilingUsd === undefined ? "unavailable" : costCeilingUsd === 0 ? "no ceiling" : renderUsdLimit(costCeilingUsd)}`,
				]),
		`deadline: ${deadlineMs === null ? "none (advisory planning)" : `${deadlineMs}ms whole-plan`}`,
	];
	if (confirmation !== undefined) {
		const land = winnerLandPreview(confirmation, cwd);
		lines.push(
			`winner confirmation: group=${safeField(confirmation.group)} candidate=${confirmation.index} branch=${safeField(confirmation.branch)}${confirmation.cwd === undefined ? "" : ` cwd=${safeField(confirmation.cwd)}`}${land === null ? "" : ` destination=${safeField(land.destination)} mode=${land.mode} subject=${JSON.stringify(safeField(land.subject, false, true))}`}`,
		);
	}
	if (source !== null) {
		const origin =
			source.kind === "scout-transition"
				? `scout-transition run=${safeField(source.runId)} run-digest=${source.runDigest} execution-plan=${source.executionPlanHash}`
				: source.kind === "playbook"
					? `playbook name=${safeField(source.name)} plan=${source.planHash}`
					: `dependency-plan execution-plan=${source.executionPlanHash}`;
		lines.push(`source: ${origin} max-workers=${maxWorkers ?? "?"} on-failure=${onFailure ?? "?"}`);
	}
	for (const [index, task] of tasks.entries()) {
		const model = task.model !== undefined ? ` model=${safeField(task.model)}` : "";
		const connection = task.connection !== undefined ? ` connection=${safeField(task.connection)}` : "";
		const host = ` host=${safeField(task.host ?? "local")}${
			task.hostKind !== undefined ? ` kind=${task.hostKind}` : ""
		}${task.sshHost !== undefined ? ` sshHost=${safeField(task.sshHost)}` : ""}`;
		const role =
			task.role !== undefined ? ` role=${task.role}${task.position !== undefined ? `#${task.position}` : ""}` : "";
		const failover = task.failover !== undefined ? ` failover=${task.failover}` : "";
		const routing = task.routingIntent;
		const routingText =
			routing === undefined
				? ""
				: ` maxCostUsd=${routing.maxCostUsd ?? "none"} deadlineMs=${routing.deadlineMs ?? "none"}`;
		lines.push(
			`  ${index + 1}.${role} agent=${safeField(task.agent)}${connection}${model}${host}${failover}${routingText} task_bytes=${Buffer.byteLength(task.task, "utf8")} task_sha256=${sha256Hex(task.task)} task_preview=${JSON.stringify(safeField(task.task, false, true))}`,
		);
		if (task.council !== undefined) {
			lines.push(
				`    council label=${safeField(task.council.label)} color=${safeField(task.council.color ?? "none")} round=${task.council.round} rounds=${task.council.rounds} synthesis=${task.council.synthesis}`,
			);
		}
		if (task.record === true) lines.push("    record=true (bounded redacted display asciicast)");
		if (task.limits !== undefined) lines.push(`    limits: ${safeField(task.limits)}`);
		if (task.writes !== undefined) lines.push(`    writes: ${safeField(task.writes)}`);
		const liveClauses: string[] = [];
		for (const reason of task.routeResolution?.reasons ?? []) {
			const { live } = splitRouteReason(reason);
			if (live !== null && !liveClauses.includes(live)) liveClauses.push(live);
		}
		const liveSummary = liveClauses.length > 0 ? liveClauses.join("; ") : undefined;
		if (task.route !== undefined && liveSummary !== undefined) {
			lines.push(`    route: ${safeField(task.route)}; ${safeField(liveSummary)}`);
		} else if (task.route !== undefined) {
			lines.push(`    route: ${safeField(task.route)}`);
		} else if (liveSummary !== undefined) {
			lines.push(`    route: ${safeField(liveSummary)}`);
		}
		if (task.routeResolution?.order === "measured" && task.routeResolution.reasons.length > 0) {
			const historyLines = task.routeResolution.reasons.flatMap((reason) => {
				const { history } = splitRouteReason(reason);
				return history !== null ? [history] : [];
			});
			if (historyLines.length > 0) {
				lines.push("    order follows run history");
				for (const reason of historyLines) lines.push(`      ${safeField(reason)}`);
			}
		}
		for (const line of task.withheld ?? []) lines.push(`    withheld: ${safeField(line)}`);
		for (const line of task.forecasts ?? []) lines.push(`    forecast: ${safeField(line)}`);
		for (const note of task.checkedAtRun ?? []) lines.push(`    checked at run: ${safeField(note)}`);
		if (task.worktree === true)
			lines.push(
				`    worktree=true apply=${task.apply ?? "merge"} destination=${safeField(task.worktreeDestination ?? "unresolved")}`,
			);
		if (task.allowedCandidates !== undefined) {
			for (const [candidateIndex, candidate] of task.allowedCandidates.entries()) {
				lines.push(
					`    candidate#${candidateIndex + 1} agent=${safeField(candidate.agentId)} connection=${safeField(candidate.connection)} model=${safeField(candidate.model)} host=${safeField(candidate.host)}`,
				);
			}
		}
		if (task.agentSelection !== null) {
			lines.push(
				`    agent-selection=auto baseline=${safeField(task.agentSelection.baselineAgentId)} authority=${task.agentSelection.approvedAuthorities.map((authority) => safeField(authority)).join(",")} basis=${task.agentSelection.authorityBasis}`,
			);
		}
		if (task.stepId !== null) {
			lines.push(
				`    step=${safeField(task.stepId)} wave=${task.wave ?? "?"} role=${task.executionRole} dependencies=${task.dependencies.map((dependency) => safeField(dependency)).join(",") || "none"} result=${task.expectedResultContract ?? "none"} authority=${task.authorityGrant?.requested ?? "none"} basis=${task.authorityGrant?.basis ?? "none"}`,
			);
		}
		if (task.context !== undefined)
			lines.push(
				`    context=${task.context.mode}${task.workerContext ? ` tokens=${task.workerContext.estimatedTokens} omitted=${task.workerContext.omittedMessages} sha256=${task.workerContext.contentHash}` : ""}`,
			);
		if (task.briefing !== undefined) {
			lines.push(
				`    briefing_bytes=${Buffer.byteLength(task.briefing, "utf8")} briefing_sha256=${sha256Hex(task.briefing)} briefing_preview=${JSON.stringify(safeField(task.briefing, false, true))}`,
			);
		}
		if (task.intent !== undefined) {
			const serialized = JSON.stringify(task.intent);
			lines.push(`    intent_sha256=${sha256Hex(serialized)}`);
		}
		lines.push(...renderInferredPathScope(task, cwd));
		for (const check of task.resolvedVerification ?? []) {
			lines.push(
				`    verification check=${safeField(check.check)}${check.kind !== undefined ? ` kind=${check.kind}` : ""} argv=${JSON.stringify(check.argv)} cwd=${JSON.stringify(check.cwd)} timeout_ms=${check.timeoutMs}`,
			);
		}
	}
	return lines.join("\n");
}

/** Topologies that only fan tasks out or chain them; gates (review, compete, council), detached and fleet runs are not here. */
const READ_ONLY_PLAN_TOPOLOGIES: ReadonlySet<DispatchPlanTopology> = new Set(["parallel", "sequential", "pipeline"]);

/**
 * Whether a sealed plan changes nothing and stays on this machine, so default autonomy need not stop for it
 * (maintainer 2026-11-21 13:40Z; a headless default run could otherwise never fan out, lab L9). Every task must
 * have resolved to the `explorer` role, which admission derives from the recipe's capability class or a read-only
 * request and the envelope then enforces, never from the task text. A task that names write roots or expected
 * outputs, runs in a worktree, sits in a gate, carries an approved failover, an agent selection or an authority
 * grant, carries a host verification check (the host runs it outside the worker's read-only envelope), or leaves
 * the local host keeps the approval, as does any plan with a Scout source or a confirmation, or a call that
 * declared any write scope (`declaredWriteScope`).
 */
function isReadOnlyPlan(
	artifact: ResolvedDispatchPlanArtifact,
	applyWinner: boolean,
	declaredWriteScope: boolean,
): boolean {
	if (applyWinner || declaredWriteScope || artifact.source !== null || artifact.confirmation !== undefined) return false;
	if (!READ_ONLY_PLAN_TOPOLOGIES.has(artifact.topology) || artifact.tasks.length === 0) return false;
	return artifact.tasks.every(
		(task) =>
			task.executionRole === "explorer" &&
			(task.role === undefined || task.role === "task") &&
			task.hostKind === "local" &&
			task.host === "local" &&
			task.worktree !== true &&
			task.apply === undefined &&
			task.failover === "none" &&
			task.council === undefined &&
			task.agentSelection === null &&
			task.authorityGrant === null &&
			(task.resolvedVerification?.length ?? 0) === 0 &&
			(task.intent === undefined ||
				(task.intent.writeRoots.length === 0 &&
					task.intent.expectedOutputs.length === 0 &&
					task.intent.verification.length === 0)),
	);
}

/**
 * Whether the call declared a write scope anywhere: write roots or expected outputs on the batch or on a task.
 * Intent normalization drops a `.` write root (the whole workspace), so the sealed intent alone would read that
 * declaration as none; admission seals this judgement into the snapshot's plan view, and it can only keep a stop.
 */
function declaresWriteScope(args: Record<string, unknown>): boolean {
	const listed = (value: unknown) => Array.isArray(value) && value.length > 0;
	const declares = (holder: unknown) =>
		isRecord(holder) &&
		isRecord(holder.intent) &&
		(listed(holder.intent.write_roots) || listed(holder.intent.expected_outputs));
	return declares(args) || (Array.isArray(args.tasks) && args.tasks.some(declares));
}

/**
 * Derive the plan view for a dispatch tool call from the plan admission sealed for it. Without one the view is a
 * draft of the arguments, normalized as the tool itself normalizes them, and is never judged read-only.
 */
export function describeDispatchPlan(
	rawArgs: Record<string, unknown> | undefined,
	plan?: ResolvedDispatchPlanArtifact,
	rejectedTasks: ReadonlyArray<DispatchRejectedTask> = [],
): DispatchPlanView {
	const args = prepareDispatchArguments(rawArgs ?? {});
	const topology = plan?.topology ?? dispatchPlanTopology(args);
	const tasks = plan?.tasks ?? taskViews(args);
	const costCeilingUsd = plan?.costCeilingUsd;
	const deadlineMs = plan?.deadlineMs ?? null;
	const confirmation = plan?.confirmation;
	const source = plan?.source ?? null;
	const maxWorkers = plan?.maxWorkers ?? null;
	const onFailure = plan?.onFailure ?? null;
	const remote = tasks.some((task) => task.host !== undefined && task.host !== "local");
	const planScale =
		args.list !== true &&
		(tasks.length > 1 ||
			source !== null ||
			topology === "compete" ||
			topology === "council" ||
			remote ||
			tasks.some((task) => task.failover === "approved") ||
			confirmation !== undefined ||
			isRecord(args.apply_winner));
	const refused = refusedTaskLines(rejectedTasks).map((line) => safeField(line, false));
	const text = renderPlanText(
		topology,
		tasks,
		refused,
		costCeilingUsd,
		deadlineMs,
		source,
		maxWorkers,
		onFailure,
		// Read off the whole call rather than a task view: `cwd` is one top-level
		// dispatch argument, so it survives on both the freshly parsed path and
		// the resolved-artifact path, where the sealed task shape carries no cwd.
		str(args.cwd),
		confirmation,
	);
	return {
		topology,
		taskCount: Math.max(1, tasks.length),
		planScale,
		...(planScale &&
		plan !== undefined &&
		isReadOnlyPlan(plan, isRecord(args.apply_winner), declaresWriteScope(rawArgs ?? {}) || declaresWriteScope(args))
			? { readOnlyPlan: true as const }
			: {}),
		tasks,
		...(refused.length > 0 ? { refused } : {}),
		text,
		hash: sha256Hex(text),
		...(costCeilingUsd !== undefined ? { costCeilingUsd } : {}),
		...(deadlineMs !== null ? { deadlineMs } : {}),
		...(confirmation !== undefined ? { confirmation } : {}),
	};
}
