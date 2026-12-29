// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * A batch whose tasks carry `id` or `depends_on` is a dependency plan: one approval-gated fleet plan whose steps
 * start once every step they depend on has succeeded, each with its predecessors' handoffs. The Scout continuation
 * seals the same artifact shape from a Scout split.
 */

import { isRecord } from "../core/type-guards.js";
import { AGENT_AUTOMATION_AUTHORITIES, type AgentAutomationAuthority } from "../domains/agents/spec.js";
import type { DispatchPlanTaskResolution, DispatchPreviewWave, DispatchRequest } from "../domains/dispatch/contract.js";
import { compileExecutionPlan, type ExecutionPlan } from "../domains/dispatch/execution-plan.js";
import { confineGrantOnlyWriters, writerSetConflict } from "../domains/dispatch/writer-set.js";
import {
	type dispatchRequestsFromArgs,
	RefusedTasksError,
	resolveEachTask,
	taskForbidsWritesRefusal,
	timeoutMsArg,
} from "./dispatch-arguments.js";
import { normalizeDispatchAdmission } from "./dispatch-normalize.js";
import type { ResolvedDispatchPlanArtifact } from "./dispatch-plan.js";
import type { DispatchExecutionSnapshot, DispatchSnapshotGateInput, DispatchToolDeps } from "./dispatch-types.js";

type ResolvedPlanTask = ResolvedDispatchPlanArtifact["tasks"][number];
type ParsedTasks = Extract<ReturnType<typeof dispatchRequestsFromArgs>, { ok: true }>;
type DispatchSnapshotFields = Pick<
	DispatchExecutionSnapshot & { kind: "dispatch" },
	"requests" | "positions" | "rejectedTasks" | "notices" | "mode"
> &
	DispatchSnapshotGateInput;

const STEP_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
/** Plan default when the dispatch domain does not report its worker limit; the Scout continuation uses the same. */
const DEFAULT_MAX_WORKERS = 4;

interface DependencyTaskRef {
	id: string;
	dependsOn: ReadonlyArray<string>;
}

/** What a sealed dependency plan carries from admission to the runner. */
interface PreparedDependencyPlan {
	artifact: ResolvedDispatchPlanArtifact;
	requests: DispatchRequest[];
	resolutions: DispatchPlanTaskResolution[];
	executionPlan: ExecutionPlan;
}

/** The admission controller's sealing stores and stages, lent to the dependency plan paths. */
export interface DependencyPlanAdmission {
	deps: DispatchToolDeps;
	state: {
		readonly taskResolutions: WeakMap<object, DispatchPlanTaskResolution>;
		readonly trustedExecutionPlans: WeakMap<Record<string, unknown>, ExecutionPlan>;
	};
	resolveTask(
		request: DispatchRequest,
		role: NonNullable<ResolvedPlanTask["role"]>,
		position: number,
		wave?: DispatchPreviewWave,
	): ResolvedPlanTask;
	costCeilingUsd(): number;
	/** Holds the plan admission built as this call's frozen, trusted plan; the arguments never carry it. */
	sealPlan(args: Record<string, unknown>, plan: ResolvedDispatchPlanArtifact): void;
	/** `sealPlan`, with the plan's worker slots reserved. */
	sealReservedPlan(args: Record<string, unknown>, plan: ResolvedDispatchPlanArtifact): void;
	trustExecution(args: Record<string, unknown>, snapshot: DispatchExecutionSnapshot): Record<string, unknown>;
	dispatchExecutionSnapshot(args: Record<string, unknown>, fields: DispatchSnapshotFields): DispatchExecutionSnapshot;
	fail(args: Record<string, unknown>, error: unknown): Record<string, unknown>;
}

export function deepFreeze<T>(value: T): T {
	if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
	for (const child of Object.values(value)) deepFreeze(child);
	return Object.freeze(value);
}

/**
 * The batch's step ids and edges, or null when no task names `id` or `depends_on` (the batch then runs by its mode).
 * Every refusal names the task and the fix, because the caller is a model that will retry.
 */
export function dependencyTaskRefs(
	args: Record<string, unknown>,
): { ok: true; refs: DependencyTaskRef[] | null } | { ok: false; message: string } {
	const tasks = args.tasks;
	if (!Array.isArray(tasks) || !tasks.some((item) => isRecord(item) && ("id" in item || "depends_on" in item))) {
		return { ok: true, refs: null };
	}
	const refs: DependencyTaskRef[] = [];
	for (const [index, item] of tasks.entries()) {
		const id = isRecord(item) ? item.id : undefined;
		if (typeof id !== "string" || !STEP_ID.test(id)) {
			return {
				ok: false,
				message: `dispatch: a dependency plan names every task; task ${index + 1} needs an id of letters, digits, '.', '_' or '-' (at most 64, starting with a letter or digit)`,
			};
		}
		if (refs.some((ref) => ref.id === id)) return { ok: false, message: `dispatch: two tasks share the id '${id}'` };
		const dependsOn = isRecord(item) ? (item.depends_on ?? []) : [];
		if (!Array.isArray(dependsOn) || dependsOn.some((dependency) => typeof dependency !== "string")) {
			return { ok: false, message: `dispatch: task '${id}' depends_on must be an array of task ids` };
		}
		refs.push({ id, dependsOn: [...new Set(dependsOn as string[])] });
	}
	for (const ref of refs) {
		const unknown = ref.dependsOn.find((dependency) => !refs.some((candidate) => candidate.id === dependency));
		if (unknown !== undefined) {
			return {
				ok: false,
				message: `dispatch: task '${ref.id}' depends on '${unknown}', which no task in this batch is named`,
			};
		}
	}
	const cycle = dependencyCycle(refs);
	if (cycle !== null) {
		return { ok: false, message: `dispatch: depends_on forms a cycle (${cycle.join(" -> ")}); a plan must be acyclic` };
	}
	return { ok: true, refs };
}

function dependencyCycle(refs: ReadonlyArray<DependencyTaskRef>): string[] | null {
	const edges = new Map(refs.map((ref) => [ref.id, ref.dependsOn]));
	const state = new Map<string, "open" | "done">();
	const path: string[] = [];
	const visit = (id: string): string[] | null => {
		if (state.get(id) === "done") return null;
		if (state.get(id) === "open") return [...path.slice(path.indexOf(id)), id];
		state.set(id, "open");
		path.push(id);
		for (const dependency of edges.get(id) ?? []) {
			const found = visit(dependency);
			if (found !== null) return found;
		}
		path.pop();
		state.set(id, "done");
		return null;
	};
	for (const ref of refs) {
		const found = visit(ref.id);
		if (found !== null) return found;
	}
	return null;
}

function dependencyPlanShapeRefusal(
	args: Record<string, unknown>,
	requests: ReadonlyArray<DispatchRequest>,
): string | null {
	if (args.mode !== undefined && args.mode !== "parallel") {
		return `dispatch: id and depends_on order the tasks themselves; drop mode=${String(args.mode)}, or drop id and depends_on to run the batch as ${String(args.mode)}`;
	}
	if (args.review !== undefined && args.review !== false) {
		return "dispatch: a dependency plan does not take review; add a reviewer task that depends_on the task to check";
	}
	if (args.detach === true)
		return "dispatch: a dependency plan runs attached, its steps start from this turn; drop detach";
	if (requests.some((request) => request.worktree === true)) {
		return "dispatch: dependency plan steps share one checkout so each sees its predecessors' changes; drop worktree";
	}
	if (requests.some((request) => request.externalReadRoot !== undefined)) {
		return "dispatch: a dependency plan reads inside the workspace only; dispatch the outside-root Scout on its own first";
	}
	return null;
}

function automationAuthority(capabilityClass: string): AgentAutomationAuthority | null {
	return (AGENT_AUTOMATION_AUTHORITIES as ReadonlyArray<string>).includes(capabilityClass)
		? (capabilityClass as AgentAutomationAuthority)
		: null;
}

function normalizeAndEnforceWriteRules(
	args: Record<string, unknown>,
	parsed: ParsedTasks,
	specs: ReadonlyArray<ReturnType<DispatchToolDeps["getAgentSpecs"]>[number]>,
	options?: { skipParallelReadOnlyNarrowing?: boolean },
): string[] {
	const notices = normalizeDispatchAdmission({
		args,
		walk: parsed.walk,
		requests: parsed.requests,
		positions: parsed.positions,
		mode: "parallel",
		specs,
		...(options?.skipParallelReadOnlyNarrowing === true ? { skipParallelReadOnlyNarrowing: true } : {}),
	});
	const writesArtifact = (id: string) => specs.find((spec) => spec.id === id)?.capabilityClass === "artifact-write";
	resolveEachTask(args, parsed, (request) => {
		const refusal = taskForbidsWritesRefusal(request, writesArtifact);
		if (refusal !== null) throw new Error(`dispatch: ${refusal}`);
	});
	return notices;
}

function planMembers(
	args: Record<string, unknown>,
	parsed: { requests: DispatchRequest[]; positions: number[] },
	refs: ReadonlyArray<DependencyTaskRef>,
	specs: ReturnType<DispatchToolDeps["getAgentSpecs"]>,
	labels: { incompleteIds: string; stepNoun: string },
) {
	return resolveEachTask(args, parsed, (request, position) => {
		const ref = refs[position - 1];
		if (ref === undefined) throw new Error(`dispatch: ${labels.incompleteIds} task ids are incomplete`);
		const spec = specs.find((candidate) => candidate.id === request.agentId);
		const authority =
			spec === undefined
				? null
				: request.readOnly === true
					? ("read-only" as const)
					: automationAuthority(spec.capabilityClass);
		if (spec === undefined || authority === null) {
			throw new Error(
				`dispatch: task '${ref.id}' runs '${request.agentId}'; ${labels.stepNoun} runs a read-only, verification, artifact-write or workspace-edit recipe`,
			);
		}
		return { ref, request, position, authority, contract: spec.resultContract.kind };
	});
}

function resolvePlanTasks(
	admission: DependencyPlanAdmission,
	args: Record<string, unknown>,
	parsed: ParsedTasks,
	members: ReturnType<typeof planMembers>,
	plan?: ExecutionPlan,
) {
	const specs = admission.deps.getAgentSpecs();
	const byStep = new Map(members.map((member, index) => [member.ref.id, { index, request: member.request }]));
	const placements = new Map<number, { index: number; wave: DispatchPreviewWave | undefined }>();
	let conflict: string | null = null;
	for (const [index, ids] of (plan?.waves ?? []).entries()) {
		const group = ids.map((id) => {
			const member = byStep.get(id);
			if (member === undefined) throw new Error(`dispatch: dependency plan is missing task '${id}'`);
			return member;
		});
		const requests = group.map(({ request }) => request);
		if (args.writers !== 1) {
			const refusal = writerSetConflict(requests, specs);
			if (refusal !== null) {
				if (!confineGrantOnlyWriters(requests, specs)) {
					conflict ??= `dispatch: dependency plan wave ${index + 1} (${ids.join(", ")}): ${refusal}`;
				}
			}
		}
		const wave = requests.length > 1 ? admission.deps.dispatch.beginPreviewWave?.(requests.length) : undefined;
		for (const [i, member] of group.entries()) {
			// The confined requests must reach both preview and launch, not just a temporary wave array.
			parsed.requests[member.index] = requests[i] ?? member.request;
			placements.set(member.index, { index, wave });
		}
	}
	const resolved = resolveEachTask(args, parsed, (request, position, index) => {
		const member = members[index];
		if (member === undefined) throw new Error(`dispatch: missing task ${position} in plan`);
		const placement = placements.get(index);
		const task = admission.resolveTask(request, "task", position, placement?.wave);
		const resolution = admission.state.taskResolutions.get(task);
		if (resolution === undefined) throw new Error(`dispatch: task '${member.ref.id}' has no resolved route`);
		if (resolution.independentWorktree)
			throw new Error(
				`dispatch: task '${member.ref.id}' must share the plan checkout, but ${resolution.host.id} has its own checkout; dispatch this writer separately with worktree: true`,
			);
		if (task.agent !== request.agentId)
			throw new Error(`dispatch: task '${member.ref.id}' changed agent during routing; specify agent explicitly`);
		return { ...member, request, task, resolution, wave: placement?.index ?? 0 };
	});
	// An individually refused member and its dependents leave before judging the remaining writers.
	if (conflict !== null) throw new Error(conflict);
	return resolved;
}

/**
 * Admit a dependency plan: resolve every task's route like any batch member, compile the graph into a fleet
 * execution plan whose steps hold an authority grant only under yolo, and seal both for the runner. The plan always
 * parks for the operator at default autonomy, because its source is never null.
 */
export function admitDependencyPlan(
	admission: DependencyPlanAdmission,
	args: Record<string, unknown>,
	parsed: ParsedTasks,
	refs: ReadonlyArray<DependencyTaskRef>,
): Record<string, unknown> {
	try {
		const refusal = dependencyPlanShapeRefusal(args, parsed.requests);
		if (refusal !== null) return admission.fail(args, refusal);
		const specs = admission.deps.getAgentSpecs();
		const notices = normalizeAndEnforceWriteRules(args, parsed, specs);
		const yolo = admission.deps.getAutonomy?.() === "yolo";
		const members = planMembers(args, parsed, refs, specs, {
			incompleteIds: "dependency plan",
			stepNoun: "a dependency plan step",
		});
		const executionPlan = compileExecutionPlan({
			topology: "fleet",
			rootTask: `dependency plan: ${members.map(({ ref }) => ref.id).join(", ")}`,
			maxWorkers: Math.max(1, Math.min(admission.deps.dispatch.maxWorkers?.() ?? DEFAULT_MAX_WORKERS, members.length)),
			...(args.writers === 1 ? { writers: 1 as const } : {}),
			onFailure: "stop",
			steps: members.map(({ ref, request, authority, contract }) => ({
				id: ref.id,
				agentId: request.agentId,
				executionRole: request.executionRole,
				scope: authority === "read-only" || authority === "verification" ? "readonly" : "workspace",
				expectedResultContract: contract,
				requestedAuthority: authority,
				approvedAuthority: yolo ? authority : null,
				dependencies: [...ref.dependsOn],
				task: request.task,
			})),
		});
		const resolved = resolvePlanTasks(admission, args, parsed, members, executionPlan);
		const basis = yolo ? "yolo-policy" : "operator-plan-approval";
		const prepared: PreparedDependencyPlan = {
			artifact: {
				topology: "fleet",
				source: { kind: "dependency-plan", executionPlanHash: executionPlan.hash },
				maxWorkers: executionPlan.maxWorkers,
				onFailure: executionPlan.onFailure,
				tasks: resolved.map(({ ref, position, task, authority, contract, wave }) => ({
					...task,
					stepId: ref.id,
					dependencies: [...ref.dependsOn],
					expectedResultContract: contract,
					authorityGrant: { requested: authority, basis },
					wave,
					role: "task" as const,
					position,
				})),
				costCeilingUsd: admission.costCeilingUsd(),
				deadlineMs: timeoutMsArg(args) ?? null,
			},
			requests: parsed.requests,
			resolutions: resolved.map(({ resolution }) => resolution),
			executionPlan,
		};
		return sealDependencyPlan(admission, args, prepared, {
			positions: parsed.positions,
			...(parsed.rejectedTasks.length > 0 ? { rejectedTasks: parsed.rejectedTasks } : {}),
			...(notices.length > 0 ? { notices } : {}),
		});
	} catch (error) {
		if (error instanceof RefusedTasksError) throw error;
		return admission.fail(args, error);
	}
}

/** Reserve, seal and trust one compiled dependency plan; the runner executes exactly this plan or nothing. */
export function sealDependencyPlan(
	admission: DependencyPlanAdmission,
	args: Record<string, unknown>,
	prepared: PreparedDependencyPlan,
	fields: Pick<DispatchSnapshotFields, "positions" | "rejectedTasks" | "notices"> = {},
): Record<string, unknown> {
	for (const [index, task] of prepared.artifact.tasks.entries()) {
		const resolution = prepared.resolutions[index];
		if (resolution === undefined) throw new Error("dispatch: dependency plan route resolution is incomplete");
		admission.state.taskResolutions.set(task, resolution);
	}
	admission.sealReservedPlan(args, prepared.artifact);
	admission.state.trustedExecutionPlans.set(args, deepFreeze(structuredClone(prepared.executionPlan)));
	return admission.trustExecution(
		args,
		admission.dispatchExecutionSnapshot(args, {
			requests: prepared.requests,
			...fields,
			mode: "parallel",
		}),
	);
}

function collectiveAdditionTaskRefs(
	args: Record<string, unknown>,
	count: number,
): { ok: true; refs: DependencyTaskRef[] } | { ok: false; message: string } {
	const tasks = args.tasks;
	const isTaskList = Array.isArray(tasks);
	const length = isTaskList ? tasks.length : count;
	const refs: DependencyTaskRef[] = [];
	for (let index = 0; index < length; index += 1) {
		const item = isTaskList ? tasks[index] : undefined;
		const rawId = isTaskList ? (isRecord(item) ? item.id : undefined) : index === 0 ? args.id : undefined;
		const id = typeof rawId === "string" && rawId.trim().length > 0 ? rawId.trim() : `add-${index + 1}`;
		if (!STEP_ID.test(id)) {
			const label = isTaskList ? `added task ${index + 1}` : "added task";
			return { ok: false, message: `dispatch: ${label} needs a valid id of letters, digits, '.', '_' or '-'` };
		}
		if (isTaskList && refs.some((ref) => ref.id === id)) {
			return { ok: false, message: `dispatch: two added tasks share the id '${id}'` };
		}
		const rawDeps = isTaskList
			? isRecord(item)
				? (item.depends_on ?? [])
				: []
			: index === 0
				? (args.depends_on ?? [])
				: [];
		if (!Array.isArray(rawDeps) || rawDeps.some((dep) => typeof dep !== "string")) {
			return { ok: false, message: `dispatch: task '${id}' depends_on must be an array of task or step ids` };
		}
		refs.push({ id, dependsOn: [...new Set(rawDeps as string[])] });
	}
	return { ok: true, refs };
}

/**
 * Admit a live R3 addition of tasks to an open collective. Dependencies may refer to tasks already in the collective
 * (including completed ones) or earlier tasks in this addition; the live collective controller validates the full
 * resulting graph atomically at execution time.
 */
export function admitCollectiveAddition(
	admission: DependencyPlanAdmission,
	args: Record<string, unknown>,
	parsed: ParsedTasks,
	collective: string,
	admitProposal?: string,
): Record<string, unknown> {
	try {
		const refusal = dependencyPlanShapeRefusal(args, parsed.requests);
		if (refusal !== null) return admission.fail(args, refusal);
		const refsResult = collectiveAdditionTaskRefs(args, parsed.requests.length);
		if (!refsResult.ok) return admission.fail(args, refsResult.message);
		const specs = admission.deps.getAgentSpecs();
		const notices = normalizeAndEnforceWriteRules(args, parsed, specs, { skipParallelReadOnlyNarrowing: true });
		const yolo = admission.deps.getAutonomy?.() === "yolo";
		const members = planMembers(args, parsed, refsResult.refs, specs, {
			incompleteIds: "collective addition",
			stepNoun: "a collective step",
		});
		const resolved = resolvePlanTasks(admission, args, parsed, members);
		const readOnly = resolved.every(
			({ authority, request, resolution }) =>
				(authority === "read-only" || authority === "verification") &&
				(request.intent?.writeRoots.length ?? 0) === 0 &&
				resolution.host.kind === "local",
		);
		const basis = yolo ? "yolo-policy" : "operator-plan-approval";
		const artifact: ResolvedDispatchPlanArtifact = {
			topology: "fleet",
			source: null,
			maxWorkers: resolved.length,
			onFailure: "stop",
			tasks: resolved.map(({ ref, task, authority, contract }, index) => ({
				...task,
				stepId: ref.id,
				dependencies: [...ref.dependsOn],
				expectedResultContract: contract,
				authorityGrant: { requested: authority, basis },
				wave: 0,
				role: "task" as const,
				position: index + 1,
			})),
			costCeilingUsd: admission.costCeilingUsd(),
			deadlineMs: timeoutMsArg(args) ?? null,
		};
		for (const [index, task] of artifact.tasks.entries()) {
			const resolution = resolved[index]?.resolution;
			if (resolution !== undefined) admission.state.taskResolutions.set(task, resolution);
		}
		admission.sealReservedPlan(args, artifact);
		const baseSnapshot = admission.dispatchExecutionSnapshot(args, {
			requests: parsed.requests,
			positions: parsed.positions,
			...(notices.length > 0 ? { notices } : {}),
			mode: "parallel",
		});
		if (baseSnapshot.kind !== "dispatch") {
			return admission.fail(args, "dispatch: failed to build plan view for collective addition");
		}
		return admission.trustExecution(args, {
			kind: "collective-add",
			collective,
			planView: baseSnapshot.planView,
			requests: parsed.requests,
			stepIds: resolved.map(({ ref }) => ref.id),
			dependencies: resolved.map(({ ref }) => [...ref.dependsOn]),
			authorities: resolved.map(({ authority }) => authority),
			contracts: resolved.map(({ contract }) => contract),
			...(admitProposal === undefined ? {} : { admitProposal }),
			...(notices.length > 0 ? { notices } : {}),
			readOnly,
		});
	} catch (error) {
		return admission.fail(args, error);
	}
}
