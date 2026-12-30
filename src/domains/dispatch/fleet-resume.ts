// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { telemetryRunDirectory } from "../../core/telemetry/paths.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { readCollective } from "../agentives/index.js";
import type { Playbook } from "../agents/playbook.js";
import { readVerifiedRun } from "../telemetry/index.js";
import { configuredWorktreeRoot } from "./boot-recovery.js";
import { verifyLocalSealedDelivery } from "./delivery-receipt.js";
import { readHomeDeliveryRecord } from "./delivery-state.js";
import {
	compileExecutionPlan,
	type ExecutionPlan,
	type ExecutionPlanStepInput,
	executionPlanAncestors,
	executionPlanIdentityHash,
} from "./execution-plan.js";
import type { ExecutionSchedulerAdapter, ExecutionStepResult } from "./execution-scheduler.js";
import { liveFleetRoot, writeFleetRootRecord } from "./fleet-root-record.js";
import { journalStepVerdict } from "./fleet-run/settle.js";
import { type StepRun, sealedStepVerdicts, verifyReplayedStep } from "./fleet-step-run.js";
import { sealGoneFleetRootJournal } from "./ledger-recovery.js";
import { openFleetRootTelemetry } from "./run-telemetry.js";
import type { DispatchPlanState, FleetRunRecord } from "./state.js";
import * as store from "./state.js";
import { gitCheckoutRoot } from "./worktree/task-worktree.js";
import { listPreservedTaskWorktrees } from "./worktree/task-worktree-claims.js";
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
		if (
			loop?.role !== "check" &&
			!((plan.topology === "council" || plan.topology === "compete") && plan.onFailure === "continue") &&
			standing.get(id)?.succeeded === false
		)
			standing.delete(id);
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

export interface ResumableDispatchPlan {
	record: FleetRunRecord & { dispatch: DispatchPlanState };
	plan: ExecutionPlan;
	replayed: ReadonlyMap<string, ExecutionStepResult>;
	summary: string;
}

function ownsPlan(plan: DispatchPlanState, sessionId: string | null, contest?: string): boolean {
	return plan.compete?.contest === contest && (contest !== undefined || plan.sessionId === sessionId);
}

/**
 * The coordinator can die between a remote admission, the plan's started-id write and its step verdict.
 * The delivery engine alone reattaches. Until that run seals, do not offer a second launch; once it seals,
 * take over its answer only under the original seat, project, host and delivery bindings.
 */
function interruptedCouncilRuns(record: FleetRunRecord): Map<string, ExecutionStepResult> | null {
	const recovered = new Map<string, ExecutionStepResult>();
	const saved = record.dispatch;
	if (saved?.mode !== "council") return recovered;
	const ref = saved.collective;
	const view = ref && readCollective(ref.ledger, ref.collective);
	if (ref && view?.policy.root !== record.id) throw new Error(`Cannot verify the collective of ${record.id}.`);
	const settled = new Set(record.steps.map((step) => step.stepId));
	const carried = new Set(view?.policy.resumes?.replayed.map(({ step }) => step));
	const ids = record.stepIds.filter((id) => !carried.has(id));
	const stateDir = pancodeStateDir();
	let rows: ReturnType<typeof store.readLedgerSnapshot> | undefined;
	for (const [index, id] of ids.entries()) {
		if (settled.has(id)) continue;
		const request = saved.requests[id];
		const task = view?.tasks[index];
		const attempts = task ? view?.attempts.filter((attempt) => attempt.task === task.id && attempt.run) : undefined;
		const joined = attempts?.at(-1);
		const started = saved.started[id];
		const runId = joined?.run ?? started;
		if (!runId) continue;
		rows ??= store.readLedgerSnapshot(null, stateDir);
		const row = rows.runs.find((run) => run.id === runId);
		const delivery = readHomeDeliveryRecord(stateDir, runId);
		const pin = request?.plannedHost?.id ?? request?.host;
		if (!delivery && row?.host?.kind !== "ssh" && (!pin || pin === "local")) continue;
		const mismatch = () =>
			new Error(`Cannot verify remote council step '${id}' of ${record.id} (run ${runId}); refusing to repeat it.`);
		if (
			!request ||
			!row ||
			!request.council ||
			!request.gate ||
			row.sessionId !== saved.sessionId ||
			canonicalPath(row.cwd) !== canonicalPath(request.cwd ?? record.cwd) ||
			row.agentId !== request.agentId ||
			row.host?.kind !== "ssh" ||
			(pin !== undefined && row.host.id !== pin) ||
			(delivery && (delivery.host.id !== row.host.id || delivery.sessionId !== saved.sessionId)) ||
			row.council?.group !== saved.council?.group ||
			!row.council ||
			row.council.group !== request.council.group ||
			row.council.label !== request.council.label ||
			row.council.round !== request.council.round ||
			row.gate?.group !== row.council.group ||
			row.gate.role !== request.gate.role ||
			row.gate.cycle !== row.council.round ||
			(joined &&
				(row.ledgerLocator?.collective !== ref?.collective ||
					row.ledgerLocator?.ledger !== ref?.ledger ||
					row.ledgerLocator?.member !== joined.member ||
					(started && !attempts?.some((a) => a.run === started))))
		)
			throw mismatch();

		const verified = delivery?.rootDigest
			? verifyLocalSealedDelivery(stateDir, runId, delivery.deliveryId, delivery.rootDigest)
			: null;
		const run = verified ? (verified.ok ? verified.verifiedRun : null) : readVerifiedRun(stateDir, runId);
		if (!run) return null;
		const facts = run.settled;
		if (
			facts.host?.id !== row.host.id ||
			facts.host.kind !== "ssh" ||
			facts.agentId !== row.agentId ||
			(joined?.end?.settlement && joined.end.settlement !== facts.digest) ||
			(delivery && !verified && facts.outcome === "succeeded")
		)
			throw mismatch();
		const succeeded = facts.outcome === "succeeded" && facts.exitCode === 0;
		if (succeeded && run.result?.state !== "resolved") throw mismatch();
		recovered.set(id, {
			stepId: id,
			assignmentId: started ?? runId,
			terminalRunId: runId,
			runDigest: facts.digest,
			output: run.result?.state === "resolved" ? (run.result.value.output?.text ?? "") : "",
			integrityValid: true,
			succeeded,
		});
	}
	return recovered;
}

export function openDispatchPlan(
	plan: ExecutionPlan,
	cwd: string,
	dispatch: DispatchPlanState,
	resume?: Pick<ExecutionSchedulerAdapter, "replayed" | "resumedFrom">,
) {
	if (plan.steps.length < 2) return null;
	const id = `fleet-${randomBytes(6).toString("hex")}`;
	const resumedFrom = resume?.resumedFrom ?? null;
	if (resumedFrom && (dispatch.mode === "council" || dispatch.mode === "compete")) {
		const prior = /^fleet-[a-f0-9]{12}$/.test(resumedFrom) && store.readFleetRun(resumedFrom);
		if (
			!prior ||
			prior.fleet !== plan.rootTask ||
			!prior.dispatch ||
			!ownsPlan(prior.dispatch, dispatch.sessionId, dispatch.compete?.contest) ||
			liveFleetRoot(resumedFrom) ||
			prior.steps.some(({ stepId, result }) => resume?.replayed?.get(stepId)?.runDigest !== result.runDigest)
		)
			throw new Error(`Cannot verify the interrupted ${dispatch.mode} plan.`);
		const recovered = interruptedCouncilRuns(prior);
		if (
			!recovered ||
			[...recovered].some(([id, result]) => {
				const replay = resume?.replayed?.get(id);
				return replay?.terminalRunId !== result.terminalRunId || replay.runDigest !== result.runDigest;
			})
		)
			throw new Error(`Cannot resume ${resumedFrom} while an SSH delivery is unresolved; refusing a second launch.`);
	}
	const record: FleetRunRecord = {
		version: 1,
		id,
		cwd,
		fleet: plan.rootTask,
		planHash: plan.hash,
		planIdentityHash: executionPlanIdentityHash(plan),
		stepIds: plan.steps.map((s) => s.id),
		planSteps: [...plan.steps],
		vars: {},
		startedAt: new Date().toISOString(),
		endedAt: null,
		resumedFrom,
		steps: [...(resume?.replayed ?? [])].map(([stepId, result]) => ({ stepId, result })),
		dispatch,
	};
	writeFleetRootRecord({ rootId: id, playbook: plan.rootTask, cwd, session: dispatch.sessionId });
	const telemetry = openFleetRootTelemetry(id, dispatch.sessionId, telemetryRunDirectory(pancodeStateDir(), id));
	let flushing: Promise<void> = Promise.resolve();
	let queued: Promise<void> | null = null;
	/** Resolves once the record as it is now is on the disk. Writes made during one flush share the next. */
	const flush = (): Promise<void> => {
		queued ??= flushing
			.catch(() => undefined)
			.then(() => {
				queued = null;
				flushing = store.flushFleetRun(id);
				return flushing;
			});
		return queued;
	};
	return {
		root: { id, resumedFrom },
		ready: telemetry.then(async (writer) => {
			// A second crash must leave either the old root or a new one with all its verdicts.
			for (const { stepId, result } of record.steps) await journalStepVerdict(writer, stepId, result);
			store.publishDispatchPlan(record);
		}),
		save(collective: DispatchPlanState["collective"] | null) {
			if (collective) dispatch.collective = collective;
			store.writeFleetRun(record, false);
			// A flush that fails is reported by the step that settles next, which waits for its own.
			void flush().catch(() => undefined);
		},
		settle: async (stepId: string, result: ExecutionStepResult) => {
			await journalStepVerdict(await telemetry, stepId, result);
			record.steps.push({ stepId, result });
			store.writeFleetRun(record, false);
			await flush();
		},
		close: async (keep: boolean) => {
			await (await telemetry).close();
			await (queued ?? flushing).catch(() => undefined);
			if (!keep) store.deleteDispatchPlan(id);
		},
	};
}

export async function findResumablePlans(sessionId: string | null, cwd: string, contest?: string) {
	const all = store.listFleetRuns().filter((r): r is ResumableDispatchPlan["record"] => !!r.dispatch);
	const superseded = new Set(all.flatMap((r) => (r.resumedFrom ? [r.resumedFrom] : [])));
	const out: ResumableDispatchPlan[] = [];
	for (const record of all) {
		const d = record.dispatch;
		if (!ownsPlan(d, sessionId, contest)) continue;
		if (superseded.has(record.id) || record.endedAt !== null || liveFleetRoot(record.id)) continue;
		await sealGoneFleetRootJournal(record.id);
		const plan = compileExecutionPlan({
			topology: d.mode,
			rootTask: record.fleet,
			steps: record.planSteps as ExecutionPlanStepInput[],
			maxWorkers: d.maxWorkers,
			...(d.writers ? { writers: d.writers } : {}),
			...((d.mode === "sequential" || d.mode === "pipeline") && record.planSteps.length > 1 ? { edgePolicy: d.mode } : {}),
			onFailure: d.mode === "parallel" || d.mode === "council" || d.mode === "compete" ? "continue" : "stop",
		});
		const planned = planFleetResume(record, plan, { name: record.fleet }, {}, cwd, { verifySealed: true });
		if (!planned.ok || planned.replayed.size >= plan.steps.length) continue;
		const recovered = interruptedCouncilRuns(record);
		if (!recovered) continue;
		const replayed = new Map([...planned.replayed, ...recovered]);
		if (
			record.steps.some(
				({ stepId, result }) =>
					(result.succeeded || d.mode === "council" || d.mode === "compete") && !planned.replayed.has(stepId),
			)
		)
			throw new Error(`Cannot verify completed steps of ${record.id}; refusing to repeat them.`);
		const root = gitCheckoutRoot(record.cwd);
		const wt = root ? listPreservedTaskWorktrees(root, allowedWorktreeParents(configuredWorktreeRoot(root), root)) : [];
		const kept = new Map(wt.filter((e) => !e.stale).map((e) => [e.runId, e]));
		const detail = plan.steps.map((s) => {
			const runId = d.started[s.id];
			const st = replayed.has(s.id) ? "done" : runId ? "broken off" : "waiting";
			const k = st === "broken off" && runId ? kept.get(runId) : undefined;
			return `${s.id} (${s.kind === "agent" ? s.agentId : s.commandId}): ${st}${k ? ` [kept ${k.branch} at ${k.path}]` : ""}`;
		});
		const summary = `${record.fleet} (${record.id}) — ${detail.join(", ")}`;
		out.push({ record, plan, replayed, summary });
	}
	return out;
}
