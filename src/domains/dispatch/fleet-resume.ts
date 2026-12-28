// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { type OwnerIdentity, ownerState } from "../../core/process-identity.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { effectiveSettings } from "../../core/settings-layers.js";
import type { TurnConstraints } from "../../core/turn-constraints.js";
import { pancodeStateDir } from "../../core/xdg.js";
import type { Playbook } from "../agents/playbook.js";
import { readVerifiedRun } from "../telemetry/index.js";
import type { LedgerBoardRef } from "./agent-ledger.js";
import type { DispatchPreparationOptions, DispatchRequest, DispatchSelectRule } from "./contract.js";
import { type ExecutionPlan, executionPlanAncestors, executionPlanIdentityHash } from "./execution-plan.js";
import type { ExecutionStepResult } from "./execution-scheduler.js";
import { liveFleetRoot } from "./fleet-root-record.js";
import { type StepRun, sealedStepVerdicts, verifyReplayedStep } from "./fleet-step-run.js";
import type { FleetRunRecord } from "./state.js";
import { gitCheckoutRoot, type PreservedTaskWorktree } from "./worktree/task-worktree.js";
import { listPreservedTaskWorktrees } from "./worktree/task-worktree-claims.js";
import { WORKTREE_COMMIT_REFUSED } from "./worktree/task-worktree-reasons.js";
import { stepStart } from "./worktree/task-worktree-step.js";
import { allowedWorktreeParents } from "./worktree/worktree-root.js";

interface FleetResumeStepDiff {
	index: number;
	prior: unknown;
	current: unknown;
	priorId: string;
	currentId: string;
	/** The step fields whose values differ, sorted; empty when the step was added or removed. */
	fields: string[];
}

/**
 * One line per changed step naming what changed (`task`, `writes`, `commandId`, ...), so a refused resume never reads
 * `a -> a`. A hash that differs with every step equal changed a plan-level setting the record does not keep per step.
 */
export function describeFleetResumeDiff(diff: ReadonlyArray<FleetResumeStepDiff>): string[] {
	if (diff.length === 0)
		return [
			"every step matches; a plan-level setting changed (the task, maxWorkers, writers, isolation, onFailure or loops)",
		];
	return diff.map((entry) => {
		const step = `step ${entry.index + 1}`;
		if (entry.prior === "(missing)") return `${step}: ${entry.currentId} added`;
		if (entry.current === "(missing)") return `${step}: ${entry.priorId} removed`;
		const id = entry.priorId === entry.currentId ? entry.currentId : `${entry.priorId} -> ${entry.currentId}`;
		return `${step} ${id}: ${entry.fields.join(", ")} changed`;
	});
}

function changedStepFields(prior: unknown, current: unknown): string[] {
	if (typeof prior !== "object" || prior === null || typeof current !== "object" || current === null) return [];
	const before = prior as Record<string, unknown>;
	const after = current as Record<string, unknown>;
	return [...new Set([...Object.keys(before), ...Object.keys(after)])]
		.filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]))
		.sort();
}

type FleetResumeRefusal =
	| { ok: false; reason: "fleet-name"; priorFleet: string; currentFleet: string }
	| { ok: false; reason: "workspace"; priorCwd: string; currentCwd: string }
	| { ok: false; reason: "running"; pid: number }
	| { ok: false; reason: "vars" }
	| {
			ok: false;
			reason: "plan-hash";
			priorHash: string;
			currentHash: string;
			diff: ReadonlyArray<FleetResumeStepDiff>;
	  };

type FleetResumePlan = { ok: true; replayed: ReadonlyMap<string, ExecutionStepResult> } | FleetResumeRefusal;

function sortedVars(vars: Readonly<Record<string, string>>): string {
	return JSON.stringify(Object.entries(vars).sort());
}

function withoutEndpoint(step: unknown): unknown {
	if (typeof step !== "object" || step === null || !("endpoint" in step)) return step;
	const { endpoint: _endpoint, ...rest } = step;
	return rest;
}

function stepIdentity(step: unknown): string {
	if (typeof step === "string") return step;
	if (typeof step === "object" && step !== null && "id" in step && typeof step.id === "string") return step.id;
	return "(missing)";
}

function canonicalPath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		// A workspace that no longer exists cannot match a live one by realpath;
		// the resolved spelling still compares it honestly.
		return resolve(path);
	}
}

interface TakenOverStep {
	result: ExecutionStepResult;
	/** Null for a command, and for a step taken unverified. */
	run: StepRun | null;
}

/**
 * What a resume takes over of `prior`: every step whose result is proven, wherever the plan lists it. What follows one
 * that is not runs again with it, and so does what follows a plan step, whose tasks this plan does not hold. A red check
 * stands with the repair that answered it, unless its loop ran out of tries, which starts that loop over.
 */
export function takenOverSteps(
	plan: ExecutionPlan,
	prior: ReadonlyMap<string, ExecutionStepResult>,
	sealedRoot: string | null,
): Map<string, TakenOverStep> {
	const taken = new Map<string, TakenOverStep>();
	const verdictHolds = sealedRoot === null ? null : sealedStepVerdicts(sealedRoot);
	for (const step of plan.steps) {
		const result = prior.get(step.id);
		if (result === undefined || !result.integrityValid || (step.kind === "agent" && step.plan !== undefined)) continue;
		if (verdictHolds !== null && !verdictHolds(step.id, result)) continue;
		const verified = verdictHolds !== null ? verifyReplayedStep(step, result) : { ok: true as const, run: null };
		if (verified.ok) taken.set(step.id, { result, run: verified.run });
	}
	for (const { checkStepIds, repairStepIds } of plan.loops) {
		const spent = prior.get(checkStepIds.at(-1) ?? "")?.succeeded === false;
		for (const [at, id] of checkStepIds.entries())
			if (taken.get(id)?.result.succeeded === false && (spent || !taken.has(repairStepIds[at] ?? ""))) taken.delete(id);
	}
	for (const { id } of plan.steps)
		if ([...executionPlanAncestors(plan, id)].some((before) => prior.has(before) && !taken.has(before))) taken.delete(id);
	return taken;
}

/**
 * The results of a run whose change is still in the files once these are back at the start the worktree keeps: what was
 * recorded before the first step of that start. In a checkout no start is kept and the files stay. A step that failed is
 * not among them, a red check is.
 */
function standingResults(record: FleetRunRecord, plan: ExecutionPlan): Map<string, ExecutionStepResult> {
	const standing = new Map(record.steps.map(({ stepId, result }) => [stepId, result]));
	let restarted: string[] = [];
	try {
		if (plan.isolation === "worktree")
			restarted = stepStart({ path: record.cwd, runId: record.worktree ?? record.id })?.steps ?? [];
	} catch {
		// Without Git nothing tells what the files hold. The run opens the worktree next and says what is wrong.
		return new Map();
	}
	const back = record.steps.findIndex(({ stepId }) => restarted.includes(stepId));
	if (back >= 0) for (const { stepId } of record.steps.slice(back)) standing.delete(stepId);
	for (const { id, loop } of plan.steps)
		if (loop?.role !== "check" && standing.get(id)?.succeeded === false) standing.delete(id);
	return standing;
}

/** Validate a prior record and retain what {@link takenOverSteps} takes over from it. */
export function planFleetResume(
	record: FleetRunRecord,
	plan: ExecutionPlan,
	playbook: Pick<Playbook, "name">,
	vars: Readonly<Record<string, string>>,
	workspaceRoot: string,
	options?: { verifySealed?: boolean },
): FleetResumePlan {
	if (record.fleet !== playbook.name) {
		return { ok: false, reason: "fleet-name", priorFleet: record.fleet, currentFleet: playbook.name };
	}
	// The plan hash holds no absolute path, so without this a same-named fleet
	// in another project would replay that project's successful prefix here.
	if (canonicalPath(record.cwd) !== canonicalPath(workspaceRoot)) {
		return { ok: false, reason: "workspace", priorCwd: record.cwd, currentCwd: workspaceRoot };
	}
	// A root still executing would race its own resume over one workspace. A
	// null endedAt alone is not that proof: a crashed root never stamps it, and
	// resuming after a crash is the point. Only a live owner is.
	const owner = liveFleetRoot(record.id);
	if (owner !== null) return { ok: false, reason: "running", pid: owner.pid };
	if (sortedVars(record.vars) !== sortedVars(vars)) return { ok: false, reason: "vars" };
	// Endpoint limits and the foreground count are bound into `hash` at route
	// preflight, so a busier endpoint must not read as a changed plan.
	const priorHash = record.planIdentityHash;
	const currentHash = executionPlanIdentityHash(plan);
	if (priorHash !== currentHash) {
		const priorSteps = record.planSteps;
		const width = Math.max(priorSteps.length, plan.steps.length);
		const diff: FleetResumeStepDiff[] = [];
		for (let index = 0; index < width; index += 1) {
			const prior = priorSteps[index] ?? "(missing)";
			const current = plan.steps[index] ?? "(missing)";
			if (JSON.stringify(withoutEndpoint(prior)) === JSON.stringify(withoutEndpoint(current))) continue;
			diff.push({
				index,
				prior,
				current,
				priorId: stepIdentity(prior),
				currentId: stepIdentity(current),
				fields: changedStepFields(withoutEndpoint(prior), withoutEndpoint(current)),
			});
		}
		return { ok: false, reason: "plan-hash", priorHash, currentHash, diff };
	}
	const taken = takenOverSteps(plan, standingResults(record, plan), options?.verifySealed === true ? record.id : null);
	return { ok: true, replayed: new Map([...taken].map(([id, { result }]) => [id, result])) };
}

type KeptWorktree = { runId: string; branch: string; path: string; base: string; reason: string };

export interface DispatchPlanRecord {
	version: 1;
	id: string;
	sessionId: string | null;
	cwd: string;
	mode: "parallel" | "sequential" | "pipeline";
	writers?: 1;
	origin: string;
	plan: ExecutionPlan;
	requests: Record<string, DispatchRequest>;
	steps: Record<string, ExecutionStepResult>;
	activeSteps: Record<string, { runId: string; base?: string; landBase?: string; startedAt: string }>;
	keptWorktrees?: Record<string, KeptWorktree>;
	envelope?: { deadlineMs?: number; tokens?: number; runs?: number };
	timeoutMs?: number;
	select?: DispatchSelectRule;
	explicitPreserve?: boolean;
	turnConstraints?: TurnConstraints;
	hostRun?: DispatchPreparationOptions["hostRun"];
	baseCommit?: string;
	collective: LedgerBoardRef | null;
	owner: OwnerIdentity;
	startedAt: string;
	endedAt: string | null;
	status: "running" | "completed" | "canceled" | "halted" | "failed";
	resumedFrom?: string | null;
}

export interface InterruptedDispatchPlan {
	record: DispatchPlanRecord;
	steps: Array<{ stepId: string; agentId: string; state: "done" | "broken" | "waiting"; runId?: string; base?: string; keptWorktree?: KeptWorktree }>;
	replayed: Map<string, ExecutionStepResult>;
	done: InterruptedDispatchPlan["steps"];
	broken: InterruptedDispatchPlan["steps"];
	waiting: InterruptedDispatchPlan["steps"];
}

export function writeDispatchPlanRecord(record: DispatchPlanRecord, stateDir = pancodeStateDir()): void {
	safeResourceWrite(join(stateDir, "dispatch-plans", `${record.id}.json`), `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

function listDispatchPlanRecords(stateDir = pancodeStateDir()): DispatchPlanRecord[] {
	const dir = join(stateDir, "dispatch-plans");
	if (!existsSync(dir)) return [];
	try {
		return readdirSync(dir)
			.filter((name) => name.endsWith(".json"))
			.map((name) => ({ name, at: statSync(join(dir, name), { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
			.sort((a, b) => b.at - a.at)
			.slice(0, 32)
			.flatMap(({ name }) => {
				try {
					const r = JSON.parse(readFileSync(join(dir, name), "utf8")) as Partial<DispatchPlanRecord>;
					return r.version === 1 && typeof r.id === "string" && typeof r.cwd === "string" && r.plan ? [r as DispatchPlanRecord] : [];
				} catch {
					// Half-written or foreign record costs only its own row.
					return [];
				}
			})
			.sort((a, b) => (Date.parse(b.startedAt) || 0) - (Date.parse(a.startedAt) || 0));
	} catch {
		return [];
	}
}

function preservedByRunId(cwd: string): Map<string, KeptWorktree> {
	const root = gitCheckoutRoot(cwd);
	if (root === null) return new Map();
	let setting: ReturnType<typeof effectiveSettings>["fleet"]["worktrees"]["root"] = "disk";
	try {
		setting = effectiveSettings(undefined, root).fleet.worktrees.root;
	} catch {
		// Fall back to default disk worktree parent when settings cannot be read.
	}
	return new Map(
		listPreservedTaskWorktrees(root, allowedWorktreeParents(setting, root))
			.filter((entry) => !entry.stale)
			.map((e) => [e.runId, { runId: e.runId, branch: e.branch, path: e.path, base: e.base, reason: e.reason }]),
	);
}

/** Attach preserved worktree info from boot recovery onto broken-off steps of crashed plans without running anything. */
export function recordPreservedWorktreesOnInterruptedPlans(
	preserved: ReadonlyArray<PreservedTaskWorktree>,
	stateDir = pancodeStateDir(),
): void {
	if (!preserved.length) return;
	const byRun = new Map(preserved.map((e) => [e.runId, { runId: e.runId, branch: e.branch, path: e.path, base: e.base, reason: e.reason }]));
	for (const record of listDispatchPlanRecords(stateDir)) {
		if (record.status !== "running" || record.endedAt !== null || ownerState(record.owner) !== "gone") continue;
		const kept = { ...(record.keptWorktrees ?? {}) };
		let changed = false;
		for (const [stepId, active] of Object.entries(record.activeSteps)) {
			const hit = byRun.get(active.runId);
			if (hit) {
				kept[stepId] = hit;
				changed = true;
			}
		}
		if (changed) writeDispatchPlanRecord({ ...record, keptWorktrees: kept }, stateDir);
	}
}

function verifiedStep(stepId: string, runId: string, rec: ExecutionStepResult | undefined, landBase: string | undefined, stateDir: string): ExecutionStepResult | null {
	const v = readVerifiedRun(stateDir, runId);
	if (!v || v.settled.outcome !== "succeeded" || (rec && rec.runDigest !== v.settled.digest)) return null;
	const wt = v.result?.state === "resolved" ? v.result.value.worktree : null;
	if (wt?.reason === WORKTREE_COMMIT_REFUSED) return null;
	if (rec) return rec;
	const chainBase = v.settled.worktree?.applied !== true && wt?.commit ? { taskWorktreeBase: wt.commit, ...(landBase ? { taskWorktreeLandBase: landBase } : {}) } : undefined;
	return { stepId, assignmentId: runId, terminalRunId: runId, runDigest: v.settled.digest, output: v.result?.state === "resolved" ? (v.result.value.output?.text ?? "") : "", integrityValid: true, succeeded: true, ...(chainBase ? { chainBase } : {}) };
}

/** Inspect crashed dispatch plans owned by this session; verifies every finished step's seal and never launches work. */
export function inspectInterruptedDispatchPlans(sessionId: string | null, cwd: string, stateDir = pancodeStateDir()): InterruptedDispatchPlan[] {
	const records = listDispatchPlanRecords(stateDir);
	const superseded = new Set(records.flatMap((r) => (r.resumedFrom ? [r.resumedFrom] : [])));
	const canonCwd = canonicalPath(cwd);
	const cache = new Map<string, Map<string, KeptWorktree>>();
	const plans: InterruptedDispatchPlan[] = [];
	for (const record of records) {
		if (superseded.has(record.id) || record.status !== "running" || record.endedAt !== null || ownerState(record.owner) !== "gone") continue;
		if (sessionId !== null ? record.sessionId !== sessionId : record.sessionId !== null || canonicalPath(record.cwd) !== canonCwd) continue;
		const key = canonicalPath(record.cwd);
		const preserved = cache.get(key) ?? (cache.set(key, preservedByRunId(record.cwd)).get(key) as Map<string, KeptWorktree>);
		const replayed = new Map<string, ExecutionStepResult>();
		const steps: InterruptedDispatchPlan["steps"] = [];
		for (const step of record.plan.steps) {
			const agentId = step.kind === "agent" ? step.agentId : step.commandId;
			const rec = record.steps[step.id];
			const active = record.activeSteps[step.id];
			const verified = rec?.succeeded && rec.integrityValid
				? verifiedStep(step.id, rec.terminalRunId, rec, undefined, stateDir)
				: active ? verifiedStep(step.id, active.runId, undefined, active.landBase, stateDir) : null;
			if (verified) {
				replayed.set(step.id, verified);
				steps.push({ stepId: step.id, agentId, state: "done", runId: verified.terminalRunId });
			} else if (active || rec) {
				const runId = active?.runId ?? rec?.terminalRunId;
				const keptWorktree = record.keptWorktrees?.[step.id] ?? (runId ? preserved.get(runId) : undefined);
				const base = active?.base ?? record.requests[step.id]?.taskWorktreeBase ?? record.baseCommit;
				steps.push({ stepId: step.id, agentId, state: "broken", ...(runId ? { runId } : {}), ...(base ? { base } : {}), ...(keptWorktree ? { keptWorktree } : {}) });
			} else steps.push({ stepId: step.id, agentId, state: "waiting" });
		}
		for (const entry of steps) {
			if (entry.state === "done" && [...executionPlanAncestors(record.plan, entry.stepId)].some((dep) => !replayed.has(dep))) {
				replayed.delete(entry.stepId);
				entry.state = "waiting";
			}
		}
		const done = steps.filter((s) => s.state === "done");
		const broken = steps.filter((s) => s.state === "broken");
		const waiting = steps.filter((s) => s.state === "waiting");
		if (broken.length || waiting.length) plans.push({ record, steps, replayed, done, broken, waiting });
	}
	return plans;
}

export function formatInterruptedPlanSummary(plan: InterruptedDispatchPlan): string {
	return [
		`${plan.record.mode} plan ${plan.record.id}: ${plan.done.length} done, ${plan.broken.length} broken off, ${plan.waiting.length} waiting`,
		...plan.broken.flatMap((s) =>
			s.keptWorktree ? [`kept worktree for ${s.stepId}: ${s.keptWorktree.branch} at ${s.keptWorktree.path}`] : [],
		),
	].join("; ");
}
