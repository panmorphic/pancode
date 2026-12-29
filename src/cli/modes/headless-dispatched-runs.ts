// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { join } from "node:path";
import { withoutRepositoryEnv } from "../../core/internal-git.js";
import { gitExecFileSync } from "../../core/internal-git-run.js";
import { checkoutHead, repositoryRoot } from "../../core/project-root.js";
import { telemetryRunDirectory } from "../../core/telemetry/paths.js";
import type { WithheldChecks } from "../../core/telemetry/run-schemas.js";
import { sleep } from "../../core/timers.js";
import { ToolNames } from "../../core/tool-names.js";
import { runRecordEnded } from "../../core/views/run-lifecycle.js";
import { reportedCheckCommand, settledByObservedPass } from "../../domains/agents/result-contract-builder-report.js";
import type { DispatchContract } from "../../domains/dispatch/contract.js";
import { withoutLandCardClause } from "../../domains/dispatch/merge-gate.js";
import { type RunCallUsage, runUsageFromCallRecords } from "../../domains/dispatch/run-call-usage.js";
import { verifyCheckIdentity } from "../../domains/dispatch/run-findings.js";
import type { RunEnvelope, RunOutcome } from "../../domains/dispatch/types.js";
import { parsePackageJson } from "../../domains/safety/checks/toolchain.js";
import { declaredCheckRuns, shellAndSegments } from "../../domains/safety/declared-checks.js";
import { packageScriptId } from "../../domains/safety/finish-entries.js";
import { readCallJournalSync } from "../../domains/telemetry/call-journal.js";
import { READ_MODEL_FOLD } from "../../domains/telemetry/read-model/primitives.js";
import { readVerifiedRun } from "../../domains/telemetry/run-record.js";
import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import {
	type CollectivesViewScope,
	type CollectivesViewService,
	createCollectivesViewFollower,
	isCollectiveSettled,
} from "../../session-control/collectives-view.js";
import type { HeadlessMainAgentRunStats } from "./headless-run-types.js";
import type { RunJsonDispatchedRunOutcome, RunJsonVerifyResult } from "./run-json-schema.js";
import type { SettledRunEnvelope } from "./run-json-schema-v2.js";
import { verifyBaseOf } from "./run-verify.js";

const SETTLE_POLL_MS = 500;

/**
 * Event-driven settlement wiring for headless runs (spec §13 V1, R34): replaces the 500 ms `listRuns` polling loop
 * with the session-control collectives view (`ledger.appended`) plus terminal run events (`run.completed`,
 * `run.failed`, `run.settled`, `run.aborted`) and shutdown notification.
 */
export interface HeadlessCollectiveWaitOptions {
	readonly service: CollectivesViewService;
	readonly scope: CollectivesViewScope;
	readonly subscribeRunEnd?: (listener: (runId: string) => void) => () => void;
	readonly subscribeShutdown?: (listener: () => void) => () => void;
}

/** Terminal outcomes that mean a dispatched worker did not deliver. */
const UNDELIVERED_OUTCOMES: ReadonlySet<RunOutcome> = new Set([
	"failed",
	"timed_out",
	"stalled",
	"canceled",
	"denied_by_policy",
	"spawn_failed",
]);

export interface DispatchedRunsSettlement {
	/**
	 * Every run the headless turn dispatched, retried attempts included, oldest first: v2's `run_end.dispatch.runs`.
	 * A steer-canceled run reads as it does in `canceled`.
	 */
	runs: ReadonlyArray<RunEnvelope>;
	/** Runs still in flight when waiting stopped; shutdown drain cancels them. */
	live: ReadonlyArray<RunEnvelope>;
	/** Final attempts that ended without delivering (a retried attempt is not final). */
	undelivered: ReadonlyArray<RunEnvelope>;
	/**
	 * Final attempts of assignments the dispatching session canceled through monitor (ns:61). The caller asked for the
	 * cancel, so they read canceled and do not fail the run. A cancel during a scheduled retry finds the last attempt
	 * already sealed failed; its entry here still reads canceled and names that attempt's ending in its detail.
	 */
	canceled: ReadonlyArray<RunEnvelope>;
	/** Failures made good by a later delivery; the JSON envelope lists these separately (CLI-5). */
	superseded: ReadonlyArray<RunEnvelope>;
}

/** A steer-canceled run as it settles: canceled, with the sealed attempt's own ending kept when it was not one. */
function asSteerCanceled(run: RunEnvelope): RunEnvelope {
	if (run.outcome === "canceled") return { ...run, outcomeCode: null };
	const ended = run.outcomeCode ?? run.outcome ?? "unknown";
	return {
		...run,
		outcome: "canceled",
		outcomeCode: null,
		outcomeDetail: `canceled through monitor by the dispatching session before its retry; the last attempt ended ${ended}`,
	};
}

function dispatchedBy(dispatch: Pick<DispatchContract, "listRuns">, rootRunId: string): RunEnvelope[] {
	// The ledger selects before it copies rows; a fake that ignores `where` is still filtered here.
	const ours = (run: Readonly<RunEnvelope>): boolean => run.id !== rootRunId && run.lineage?.rootRunId === rootRunId;
	return dispatch.listRuns(undefined, ours).filter(ours);
}

/**
 * Wait for the collectives this run opened and any dispatched runs of `rootRunId` using event-driven view and bus
 * signals, never a 500 ms `listRuns` poll (R34). A collective opened before the run belongs to a process that died in
 * the middle of it, so nothing here can settle it: waiting on one left the event loop empty, and the resumed run
 * exited 0 with its own record still running.
 */
async function waitForHeadlessSettlement(
	dispatch: Pick<DispatchContract, "listRuns">,
	rootRunId: string,
	startedAt: string,
	isShuttingDown: () => boolean,
	wait: HeadlessCollectiveWaitOptions,
): Promise<void> {
	let settled = false;
	const unsubs: Array<() => void> = [];

	return await new Promise<void>((resolve) => {
		const follower = createCollectivesViewFollower(wait.service, wait.scope, { onUpdate: () => finishWhenDone() });
		unsubs.push(() => follower.stop());

		const finishWhenDone = (): void => {
			if (settled) return;
			const done =
				isShuttingDown() ||
				(follower
					.snapshot()
					.collectives.every(
						(collective) =>
							collective.inheritedFrom !== undefined ||
							(collective.openedAt ?? startedAt) < startedAt ||
							isCollectiveSettled(collective),
					) &&
					!dispatchedBy(dispatch, rootRunId).some((run) => !runRecordEnded(run)));
			if (!done) return;
			settled = true;
			for (const off of unsubs.splice(0)) off();
			resolve();
		};
		const check = (): void => {
			if (settled) return;
			follower.pull();
			finishWhenDone();
		};

		if (wait.subscribeShutdown !== undefined) {
			unsubs.push(wait.subscribeShutdown(check));
		}
		if (wait.subscribeRunEnd !== undefined) {
			unsubs.push(
				wait.subscribeRunEnd(() => {
					check();
					if (!settled) queueMicrotask(check);
				}),
			);
		}

		finishWhenDone();
		// Only fall back to polling if the caller wired no run-end subscription and a non-collective run is still live.
		if (
			!settled &&
			wait.subscribeRunEnd === undefined &&
			dispatchedBy(dispatch, rootRunId).some((run) => !runRecordEnded(run))
		) {
			const timer = setInterval(check, SETTLE_POLL_MS);
			timer.unref?.();
			unsubs.push(() => clearInterval(timer));
		}
	});
}

/**
 * Wait for every run the headless turn dispatched (and every collective it opened in the session's agentives ledger) to
 * settle, then report the runs that did not deliver. Detached runs are children of this process, so exiting while they
 * run drains and cancels them; before D3 a coordinator that ended its turn early silently discarded its whole fan-out.
 * Waiting stops when the process starts shutting down (a signal or `--timeout`), and whatever is still live is
 * returned so the caller can name it. Delivery is reconciled against the final checkout after acceptance checks.
 */
export async function settleDispatchedRuns(
	dispatch: Pick<DispatchContract, "listRuns" | "canceledBySteer">,
	rootRunId: string,
	startedAt: string,
	isShuttingDown: () => boolean,
	options: { collectives?: HeadlessCollectiveWaitOptions } = {},
): Promise<DispatchedRunsSettlement> {
	if (options.collectives !== undefined) {
		await waitForHeadlessSettlement(dispatch, rootRunId, startedAt, isShuttingDown, options.collectives);
	} else {
		while (!isShuttingDown() && dispatchedBy(dispatch, rootRunId).some((run) => !runRecordEnded(run))) {
			await sleep(SETTLE_POLL_MS);
		}
	}
	const runs = dispatchedBy(dispatch, rootRunId);
	const retried = new Set(
		runs.flatMap((run) => ((run.lineage?.attempt ?? 0) > 0 && run.lineage?.parentRunId ? [run.lineage.parentRunId] : [])),
	);
	const failed = runs.filter(
		(run) =>
			runRecordEnded(run) &&
			!retried.has(run.id) &&
			run.outcome !== undefined &&
			run.outcome !== null &&
			UNDELIVERED_OUTCOMES.has(run.outcome),
	);
	// The dispatch domain's typed marker, never the outcome text: only a cancel the monitor tool issued leaves the list.
	const steerCanceled = failed.filter((run) => dispatch.canceledBySteer?.(run.id) === true);
	const undeliveredCandidates = failed.filter((run) => !steerCanceled.includes(run));
	const canceled = steerCanceled.map(asSteerCanceled);
	// Oldest first; the sort is stable, so runs that started together keep the ledger's order.
	const ordered = [...runs].sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0));
	return {
		runs: ordered.map((run) => canceled.find((entry) => entry.id === run.id) ?? run),
		live: runs.filter((run) => !runRecordEnded(run)),
		undelivered: undeliveredCandidates,
		canceled,
		superseded: [],
	};
}

function sealedWork(run: RunEnvelope, stateDir: string) {
	try {
		const record = readVerifiedRun(stateDir, run.id);
		if (!record || record.settled.outcome !== run.outcome || record.settled.outcomeCode !== (run.outcomeCode ?? null))
			return null;
		const tree = record.result?.state === "resolved" ? record.result.value.worktree : null;
		if (
			!tree?.root ||
			!tree.commit ||
			tree.commit === tree.base ||
			!tree.changedPaths?.length ||
			tree.reason === "operator_discarded"
		)
			return null;
		return {
			root: tree.root,
			commit: tree.commit,
			withheldChecks: tree.withheldChecks,
			applied: record.settled.worktree?.applied === true && tree.landing?.changed !== false,
			landedCommit: tree.landing?.after ?? tree.commit,
			paths: new Set(tree.changedPaths),
			deleted: new Set(tree.deletedPaths),
		};
	} catch {
		// An unreadable or unsealed result proves no delivery.
		return null;
	}
}

/** Only a pinned commit counts. A kept branch may have moved or been deleted since settlement. */
function containsCommit(root: string, head: string, commit: string): boolean {
	if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(commit)) return false;
	try {
		gitExecFileSync(["-C", root, "merge-base", "--is-ancestor", commit, head], {
			stdio: "ignore",
			timeout: 5_000,
			env: { ...withoutRepositoryEnv(), GIT_NO_REPLACE_OBJECTS: "1" },
		});
		return true;
	} catch {
		// A missing object or ancestry proof leaves the original failure standing.
		return false;
	}
}

type SealedWork = NonNullable<ReturnType<typeof sealedWork>>;

/** A retry can change the prompt and worktree path, but must land every earlier output, including deletions. */
function replacesWork(original: SealedWork, replacement: SealedWork | null, head: string): boolean {
	if (!replacement?.applied || replacement.root !== original.root) return false;
	for (const path of original.paths) {
		if (!replacement.paths.has(path) || replacement.deleted.has(path) !== original.deleted.has(path)) return false;
	}
	return containsCommit(original.root, head, replacement.landedCommit);
}

/** Only whole, successful project scripts can stand for an unrun command inside them. */
function postMergeChecks(stats: HeadlessMainAgentRunStats, launched: ReadonlyMap<string, string>, commit: string) {
	const outcomes = new Map<string, boolean>();
	const scripts = new Map<string, string>();
	for (const call of stats.runEffects.currentCheckCalls()) {
		if (launched.get(call.id) !== commit) continue;
		// A catalog id is not proof of a package script of the same name. Match the resolved command instead.
		const verify = call.tool === ToolNames.Verify;
		const narrowed = verify && verifyCheckIdentity(call.args) !== verifyCheckIdentity({ check: call.args?.check });
		const record = (key: string) => outcomes.set(key, call.passed && outcomes.get(key) !== false);
		for (const key of verify ? call.keys.slice(1) : call.keys) {
			record(key);
			const script = packageScriptId(key);
			if (call.passed && script && !/^bun\s+test\b/u.test(key)) scripts.set(key, script);
		}
		if (!narrowed) {
			if (verify && call.keys[0]) record(`verify ${call.keys[0]}`);
			for (const check of call.declared) if (!check.session) record(`verify ${check.id}`);
		}
	}
	const cwd = process.cwd();
	let manifest: ReturnType<typeof parsePackageJson> | undefined;
	return (checks: WithheldChecks) =>
		checks.names.every((name) => {
			if (checks.kind === "failed") return settledByObservedPass(name, outcomes);
			// A worker may annotate its request, e.g. "npm test (full suite) — intentionally not run ...".
			const requested = name.split(/\s+[—–]\s+/u, 1)[0]?.trim() ?? "";
			if (settledByObservedPass(requested, outcomes)) return true;
			if (!scripts.size) return false;
			const segments = shellAndSegments(reportedCheckCommand(requested));
			if (!segments) return false;
			manifest ??= parsePackageJson(join(cwd, "package.json"), cwd);
			if (!manifest.ok) return false;
			for (const [command, id] of scripts) {
				if (!settledByObservedPass(command, outcomes)) continue;
				const body = manifest.scripts[id];
				if (
					typeof body === "string" &&
					shellAndSegments(body) &&
					declaredCheckRuns(body, cwd, [{ id, segments, cwd, session: false }]).length > 0
				)
					return true;
			}
			return false;
		});
}

/** A pass before a manual merge cannot certify it. Pin HEAD at launch, not at collection or turn end. */
export function trackDispatchChecks(stats: HeadlessMainAgentRunStats) {
	const launched = new Map<string, string>();
	let verifyHead: string | null = null;
	let requestedCount = 0;
	const head = () => {
		const root = repositoryRoot(process.cwd());
		return root === null ? null : (checkoutHead(root) ?? verifyBaseOf(root)?.commit ?? null);
	};
	return {
		start(id: string) {
			if (!stats.toolStats.has(ToolNames.Dispatch)) return;
			const call = stats.pendingCalls.get(id);
			if (
				!call ||
				(!call.planStepIds &&
					call.tool !== ToolNames.Verify &&
					call.tool !== ToolNames.Bash &&
					call.tool !== ToolNames.RunScript)
			)
				return;
			const commit = head();
			if (!commit) return;
			if (call.planStepIds) {
				for (const step of call.planStepIds) launched.set(`${id}:${step}`, commit);
			} else launched.set(id, commit);
		},
		startVerify(settlement: DispatchedRunsSettlement, count: number) {
			requestedCount = count;
			if (settlement.undelivered.some((run) => run.outcomeCode === "merge_withheld")) verifyHead = head();
		},
		/** Only the parent's delivery decision changes. The worker's sealed failure remains in dispatch.runs. */
		reconcile(
			settlement: DispatchedRunsSettlement,
			stateDir: string,
			verify: RunJsonVerifyResult[] | null,
			supersedeSameTask: boolean,
		) {
			if (!settlement.undelivered.length) return;
			const work = new Map<RunEnvelope, SealedWork | null>();
			const read = (run: RunEnvelope) => {
				if (!work.has(run)) work.set(run, sealedWork(run, stateDir));
				return work.get(run) ?? null;
			};
			let final: ReturnType<typeof verifyBaseOf> | undefined;
			let passed: ReturnType<typeof postMergeChecks> | undefined;
			const superseded: RunEnvelope[] = [];
			const succeeded = settlement.runs.filter((run) => run.outcome === "succeeded");
			settlement.undelivered = settlement.undelivered.filter((failed) => {
				const later = succeeded.filter(
					(run) =>
						run.agentId === failed.agentId &&
						(run.lineage?.parentRunId ?? null) === (failed.lineage?.parentRunId ?? null) &&
						run.startedAt > failed.startedAt,
				);
				if (!later.length && failed.outcomeCode !== "merge_withheld") return true;
				const original = read(failed);
				if (!original) {
					// CLI-5's byte-identical redispatch rule for tasks without committed outputs.
					if (
						supersedeSameTask &&
						failed.outcomeCode !== "merge_withheld" &&
						later.some((run) => run.task === failed.task)
					) {
						superseded.push(failed);
						return false;
					}
					return true;
				}
				if (final === undefined) final = verifyBaseOf(process.cwd());
				if (!final || original.root !== final.root || failed.outcome !== "failed") return true;
				const { root, commit } = final;
				for (const run of later) {
					if (failed.endedAt === null || run.startedAt < failed.endedAt) continue;
					if (!replacesWork(original, read(run), commit)) continue;
					superseded.push(failed);
					return false;
				}
				if (failed.outcomeCode !== "merge_withheld" || !original.withheldChecks?.names.length) return true;
				const accepted =
					verifyHead === commit &&
					requestedCount > 0 &&
					verify?.length === requestedCount &&
					verify.every((check) => check.passed);
				if (!accepted) {
					passed ??= postMergeChecks(stats, launched, commit);
					if (!passed(original.withheldChecks)) return true;
				}
				if (!containsCommit(root, commit, original.commit)) return true;
				stats.mergedTaskWorktrees++;
				return false;
			});
			settlement.superseded = superseded;
		},
	};
}

/** Roomy enough for a branch name plus the merge recovery hint, small enough for one stderr line. */
const OUTCOME_DETAIL_MAX_CHARS = 600;

export function boundedOutcomeDetail(detail: string): string {
	const clean = sanitizeCallTargetText(detail);
	return clean.length <= OUTCOME_DETAIL_MAX_CHARS ? clean : `${clean.slice(0, OUTCOME_DETAIL_MAX_CHARS - 1)}…`;
}

/**
 * One entry per run: `id (agent, <outcomeCode or outcome>): <detail>`. A
 * receipt's outcomeCode and outcomeDetail carry the reason (a rejected host
 * check, a withheld merge and its recovery hint), so a headless operator who
 * sees only stderr gets them for every run that has them.
 */
export function describeRuns(runs: ReadonlyArray<RunEnvelope>): string {
	return runs
		.map((run) => {
			const outcome = run.outcomeCode ?? run.outcome;
			const detail = run.outcomeDetail ? `: ${boundedOutcomeDetail(withoutLandCardClause(run.outcomeDetail))}` : "";
			return `${run.id} (${run.agentId}${outcome ? `, ${outcome}` : ""})${detail}`;
		})
		.join(", ");
}

/**
 * The sealed envelope (staticHead included) each run's journal settled with, by run id (M-18), so `run
 * --output-format json` names what a dispatched run was allowed. A run whose journal holds no envelope, or cannot be
 * read, is left out rather than guessed. The read is synchronous: the caller runs it between the turn and the v2
 * envelope, where a yielded tick lets other writers into stdout ahead of the envelope.
 */
export function settledRunEnvelopes(runIds: ReadonlyArray<string>, stateDir: string): Map<string, SettledRunEnvelope> {
	const envelopes = new Map<string, SettledRunEnvelope>();
	for (const runId of runIds) {
		try {
			const read = readCallJournalSync(telemetryRunDirectory(stateDir, runId), ["run.settled"]);
			for (const { record } of read.records) {
				if (record.k === "run.settled" && record.data.envelope !== undefined) envelopes.set(runId, record.data.envelope);
			}
		} catch {
			// An unreadable journal leaves the run without an envelope in the report; the run's own outcome stands.
		}
	}
	return envelopes;
}

/**
 * Each dispatched run's own calls, folded from its run journal as `run_end.usage.children` folds them, so the
 * per-run rows of `run_end.dispatch.runs` add up to the children's scope. A run whose journal holds neither a call nor a
 * reported aggregate, or cannot be read, is left out. Synchronous for the same reason as {@link settledRunEnvelopes}.
 */
export function settledRunUsage(runIds: ReadonlyArray<string>, stateDir: string): Map<string, RunCallUsage> {
	const usage = new Map<string, RunCallUsage>();
	for (const runId of runIds) {
		try {
			const read = readCallJournalSync(telemetryRunDirectory(stateDir, runId));
			const records = read.records.map(({ record }) => record);
			const folded = runUsageFromCallRecords(records, READ_MODEL_FOLD);
			// An ACP delegation reports one run-scope aggregate and no call of its own; that aggregate is the run's usage.
			if (folded.callIds.length > 0 || records.some((record) => record.k === "run.usage_reported"))
				usage.set(runId, folded);
		} catch {
			// An unreadable journal leaves the run without usage in the report; the children's scope still counts it.
		}
	}
	return usage;
}

export function projectDispatchedRunOutcome(run: RunEnvelope): RunJsonDispatchedRunOutcome {
	const route =
		typeof run.connectionId === "string" &&
		run.connectionId.length > 0 &&
		typeof run.wireModelId === "string" &&
		run.wireModelId.length > 0 &&
		typeof run.runtimeId === "string" &&
		run.runtimeId.length > 0
			? { connectionId: run.connectionId, wireModelId: run.wireModelId, runtimeId: run.runtimeId }
			: undefined;
	const routeWarning =
		typeof run.routeWarning === "string" && run.routeWarning.trim().length > 0
			? boundedOutcomeDetail(run.routeWarning)
			: undefined;
	return {
		runId: run.id,
		agentId: run.agentId,
		outcome: run.outcome ?? null,
		outcomeCode: run.outcomeCode ?? null,
		outcomeDetail: run.outcomeDetail ? boundedOutcomeDetail(run.outcomeDetail) : null,
		...(route !== undefined ? { route } : {}),
		...(routeWarning !== undefined ? { routeWarning } : {}),
	};
}
