// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Watches detached batches, fleet roots, background shells, and worker permission asks; feeds the shared wake queue. */
import { countNoun } from "../core/views/count-words.js";
import { mailHost } from "../domains/agentives/index.js";
import type { DispatchContract } from "../domains/dispatch/contract.js";
import { fleetRootResultNotSavedMessage } from "../domains/dispatch/fleet-root-record.js";
import type { FleetRunLauncher } from "../domains/dispatch/fleet-run-launcher.js";
import {
	type DetachedBatchNudgeView,
	openDetachedBatchViews,
	uncollectedFleetRootViews,
} from "../domains/dispatch/nudges/dispatch-nudge.js";
import { dispatchOwnerOf, dispatchOwnership } from "../domains/dispatch/ownership.js";
import { WRITE_ROOTS_GRANT_TOOL } from "../domains/dispatch/write-root-requests.js";
import { jobIsComplete } from "../domains/scheduling/index.js";
import { TASK_TERMINAL_STATES } from "../lib/mailbox/envelope.js";
import { BACKGROUND_SHELL_PREFIX, type BackgroundWork } from "../tools/background-work.js";
import { grantRequestLines, requestsAwaitingMain } from "../tools/grant-request-text.js";
import type { JobOperations } from "../tools/job-types.js";
import type { ChatLoop } from "./chat-loop.js";
import { chatIsIdle, createWakeQueue, type WakeItem } from "./wake-queue.js";

const DETACHED_BATCH_WAKE_POLL_MS = 2_000;
const REFUSED_WAKE_RETRY_MS = 30_000;
const WAKES_PER_DECISION = 4;
export const DETACHED_BATCH_WAKE_ORIGIN = "background work";

export interface DetachedBatchDecision {
	id: string;
	batchId: string;
	lines: ReadonlyArray<string>;
}

type DecisionWake =
	| { readonly kind: "waking"; readonly refusals: number }
	| { readonly kind: "told" }
	| { readonly kind: "refused"; readonly refusals: number; readonly retryAt: number }
	| { readonly kind: "stopped"; readonly turnsEnded: number };

type DecisionWakeEvent = "look" | "admitted" | "refused" | "stopped";

function nextDecisionWake(
	state: DecisionWake | undefined,
	event: DecisionWakeEvent,
	at: number,
	turnsEnded: number,
): DecisionWake {
	if (event === "admitted" || state?.kind === "told") return { kind: "told" };
	if (event === "stopped") return { kind: "stopped", turnsEnded };
	const refusals = !state || state.kind === "stopped" ? 0 : state.refusals;
	if (event === "refused")
		return { kind: "refused", refusals: refusals + 1, retryAt: at + REFUSED_WAKE_RETRY_MS * 2 ** refusals };
	if (
		(state?.kind === "stopped" && turnsEnded <= state.turnsEnded) ||
		(state?.kind === "refused" && (refusals >= WAKES_PER_DECISION || at < state.retryAt))
	)
		return state;
	return { kind: "waking", refusals };
}

export interface DetachedBatchWakeDeps {
	openBatches(): ReadonlyArray<DetachedBatchNudgeView>;
	pendingDecisions(): ReadonlyArray<DetachedBatchDecision>;
	stillRunningExtra?(): ReadonlyArray<string>;
	chat: Pick<ChatLoop, "submit" | "turnPhase" | "queuedMessages" | "getSessionId"> &
		Partial<Pick<ChatLoop, "personActivity" | "wakeQueue" | "submitMachineTurn">>;
	operatorIdle(): boolean;
	showTurn?(text: string, origin: string): void;
	onUnsavedNotified?(rootId: string): void;
	pollMs?: number;
	now?: () => number;
	setInterval?: (callback: () => void, ms: number) => unknown;
	clearInterval?: (handle: unknown) => void;
}

export interface DetachedBatchWake {
	poke(): void;
	dispose(): void;
}

const finished = (v: DetachedBatchNudgeView) => v.total > 0 && v.terminal >= v.total;
const viewLabel = (v: DetachedBatchNudgeView, done: boolean) =>
	v.id.startsWith(BACKGROUND_SHELL_PREFIX)
		? `${v.id}: ${done ? "finished" : "running"}`
		: `batch ${v.id}: ${v.terminal}/${v.total} run(s) finished`;

export function detachedBatchDecisions(
	dispatch: Pick<DispatchContract, "detached" | "grants" | "owner">,
): DetachedBatchDecision[] {
	if (!dispatch.detached || !dispatch.grants) return [];
	const owner = dispatchOwnerOf(dispatch);
	const ownership = dispatchOwnership(owner);
	return dispatch.detached.list({ owner }).flatMap((record) => {
		if (!ownership.ownsBatch(record)) return [];
		const runIds = record.runs.flatMap((r) => [r.runId, r.assignmentId]);
		return requestsAwaitingMain(dispatch, runIds).map((v) => ({
			id: `${v.tool === WRITE_ROOTS_GRANT_TOOL ? "write-root" : "permission"}:${v.requestId}`,
			batchId: record.id,
			lines: grantRequestLines(v),
		}));
	});
}

function workWakeItem(
	ready: ReadonlyArray<DetachedBatchNudgeView>,
	decisions: ReadonlyArray<DetachedBatchDecision>,
	unsaved: ReadonlyArray<DetachedBatchNudgeView>,
	callbacks: Pick<WakeItem, "sessionId" | "isAdmissionCurrent" | "onQueued" | "onAdmitted">,
): WakeItem {
	const commands = ready.filter((v) => v.id.startsWith(BACKGROUND_SHELL_PREFIX)).length;
	const batches = ready.filter((v) => !v.id.startsWith(BACKGROUND_SHELL_PREFIX));
	const runs = batches.reduce((s, v) => s + v.total, 0);
	const ended = (canceled: boolean) =>
		batches
			.flatMap((v) => Object.entries(v.terminalOutcomes ?? {}))
			.filter(([o]) => o !== "succeeded" && (o === "canceled") === canceled)
			.reduce((s, [, n]) => s + n, 0);
	const facts: string[] = [];
	if (runs) {
		const parts = [`${countNoun(runs, "background run")} finished`];
		if (ended(false)) parts.push(`${ended(false)} failed`);
		if (ended(true)) parts.push(`${ended(true)} canceled`);
		facts.push(parts.join(", "));
	}
	if (commands) facts.push(`${countNoun(commands, "background command")} finished`);
	for (const v of unsaved)
		facts.push(`a background fleet run finished, but its result was not saved: ${v.resultNotSaved}`);
	if (decisions.length)
		facts.push(`${countNoun(decisions.length, "worker request waits", "worker requests wait")} for Panos's decision`);
	const results: string[] = [];
	if (ready.length)
		results.push("Results are collected into this turn ([Collected] above). Act on them without polling status.");
	for (const v of unsaved) results.push(`Warning: ${fleetRootResultNotSavedMessage(v.id, v.resultNotSaved)}`);
	if (decisions.length)
		results.push(
			`${decisions.length} worker request(s) waiting for your decision:\n${decisions.map((d) => `batch ${d.batchId}: ${d.lines.join("\n")}`).join("\n")}`,
		);
	return {
		kind: "work",
		label: [
			...ready.map((v) => viewLabel(v, true)),
			...unsaved.map((v) => `fleet ${v.id}: result not saved (${v.resultNotSaved})`),
			...decisions.map((d) => `decision ${d.id} (batch ${d.batchId})`),
		].join("; "),
		result: results.join("\n"),
		displayLine: facts.join(" · "),
		origin: DETACHED_BATCH_WAKE_ORIGIN,
		announcedWork: ready.map((v) => v.id),
		...callbacks,
	};
}

export function createDetachedBatchWake(deps: DetachedBatchWakeDeps): DetachedBatchWake {
	const pollMs = deps.pollMs ?? DETACHED_BATCH_WAKE_POLL_MS;
	const now = deps.now ?? (() => performance.now());
	const startTimer = deps.setInterval ?? ((cb, ms) => setInterval(cb, ms).unref());
	const stopTimer = deps.clearInterval ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>));
	const ownQueue = !deps.chat.wakeQueue;
	const queue = deps.chat.wakeQueue ?? createWakeQueue({ chat: () => deps.chat, coalesceMs: 0 });
	const watching = new Set<string>();
	const decisionWakes = new Map<string, DecisionWake>();
	let timer: unknown = null;
	let disposed = false;

	const unbindQueue = queue.bind({
		operatorIdle: deps.operatorIdle,
		stillRunning: () => {
			try {
				return [
					...deps
						.openBatches()
						.filter((v) => v.resultNotSaved === undefined && !finished(v))
						.map((v) => viewLabel(v, false)),
					...(deps.stillRunningExtra?.() ?? []),
				];
			} catch {
				return [];
			}
		},
		submit: deps.chat.submit,
		...(deps.showTurn ? { showTurn: deps.showTurn } : {}),
	});
	const syncTimer = () => {
		if (!disposed && watching.size > 0) timer ??= startTimer(check, pollMs);
		else if (timer !== null) {
			stopTimer(timer);
			timer = null;
		}
	};
	const activity = () => deps.chat.personActivity?.() ?? { stops: 0, turnsEnded: 0 };
	const move = (ids: ReadonlyArray<string>, ev: DecisionWakeEvent) => {
		for (const id of ids)
			decisionWakes.set(id, nextDecisionWake(decisionWakes.get(id), ev, now(), activity().turnsEnded));
	};

	function check(): void {
		if (disposed) return;
		let views: ReadonlyArray<DetachedBatchNudgeView>;
		let decisions: ReadonlyArray<DetachedBatchDecision>;
		try {
			views = deps.openBatches();
			decisions = deps.pendingDecisions();
		} catch {
			return;
		}
		const open = new Set(views.map((v) => v.id));
		for (const id of [...watching]) if (!open.has(id)) watching.delete(id);
		const pending = new Set(decisions.map((d) => d.id));
		for (const id of [...decisionWakes.keys()]) if (!pending.has(id)) decisionWakes.delete(id);
		for (const v of views) if (v.resultNotSaved === undefined && !finished(v)) watching.add(v.id);
		const ready = views.filter((v) => v.resultNotSaved === undefined && finished(v) && watching.has(v.id));
		const unsaved = views.filter((v) => v.resultNotSaved !== undefined && watching.has(v.id));
		const fresh = decisions.filter(
			({ id, batchId }) =>
				watching.has(batchId) &&
				decisionWakes.get(id)?.kind !== "waking" &&
				nextDecisionWake(decisionWakes.get(id), "look", now(), activity().turnsEnded).kind === "waking",
		);
		const freshIds = fresh.map((d) => d.id);
		if ((ready.length || unsaved.length || fresh.length) && chatIsIdle(deps.chat) && deps.operatorIdle()) {
			for (const v of [...ready, ...unsaved]) watching.delete(v.id);
			move(freshIds, "look");
			const unsavedIds = unsaved.map((v) => v.id);
			const sessionId = deps.chat.getSessionId();
			const { stops } = activity();
			void queue
				.enqueue(
					workWakeItem(ready, fresh, unsaved, {
						...(sessionId !== null ? { sessionId } : {}),
						isAdmissionCurrent: () => !disposed && deps.chat.getSessionId() === sessionId,
						onQueued: () => move(freshIds, "admitted"),
						onAdmitted: () => {
							move(freshIds, "admitted");
							for (const id of unsavedIds) deps.onUnsavedNotified?.(id);
						},
					}),
				)
				.then((result) => {
					if (
						result.status === "refused" &&
						!disposed &&
						deps.chat.getSessionId() === sessionId &&
						(!chatIsIdle(deps.chat) || !deps.operatorIdle())
					)
						for (const v of [...ready, ...unsaved]) watching.add(v.id);
				})
				.finally(() => {
					move(freshIds, activity().stops > stops ? "stopped" : "refused");
					syncTimer();
				});
		}
		syncTimer();
	}

	return {
		poke: check,
		dispose() {
			disposed = true;
			watching.clear();
			decisionWakes.clear();
			unbindQueue();
			if (ownQueue) queue.dispose();
			syncTimer();
		},
	};
}

export interface BackgroundWorkSources {
	dispatch: Pick<DispatchContract, "detached" | "grants" | "owner" | "getRun" | "assignments" | "collectives">;
	fleetRuns?: Pick<FleetRunLauncher, "uncollected" | "markCollected"> | null;
	backgroundWork?: Pick<BackgroundWork, "views" | "subscribe">;
	jobs?: Pick<JobOperations, "list">;
}

export function openBackgroundWork({
	dispatch,
	fleetRuns,
	backgroundWork,
}: BackgroundWorkSources): DetachedBatchNudgeView[] {
	return [
		...openDetachedBatchViews(dispatch),
		...uncollectedFleetRootViews(fleetRuns),
		...(backgroundWork?.views(dispatch.owner?.().sessionId) ?? []),
	];
}

export function createBackgroundWorkWake(
	sources: BackgroundWorkSources,
	surface: Pick<DetachedBatchWakeDeps, "chat" | "operatorIdle" | "showTurn">,
): DetachedBatchWake {
	const { dispatch, fleetRuns, backgroundWork } = sources;
	const wake = createDetachedBatchWake({
		...surface,
		openBatches: () => openBackgroundWork(sources),
		pendingDecisions: () => detachedBatchDecisions(dispatch),
		stillRunningExtra: () => {
			const sid = surface.chat.getSessionId();
			return [
				...(sources.jobs?.list() ?? [])
					.filter((j) => !jobIsComplete(j))
					.map(
						(j) => `job ${j.id}: ${j.state}${j.nextDueAt !== null ? ` (next ${new Date(j.nextDueAt).toISOString()})` : ""}`,
					),
				...(sid !== null ? (mailHost(sid)?.tasks().assigned ?? []) : [])
					.filter((t) => !TASK_TERMINAL_STATES.has(t.state))
					.map((t) => `task:${t.taskId} on ${t.assignee}: ${t.state}`),
			];
		},
		...(fleetRuns ? { onUnsavedNotified: fleetRuns.markCollected } : {}),
	});
	const unsubscribe = backgroundWork?.subscribe((_shell, change) => {
		if (change === "finished") wake.poke();
	});
	return {
		poke: wake.poke,
		dispose(): void {
			unsubscribe?.();
			wake.dispose();
		},
	};
}
