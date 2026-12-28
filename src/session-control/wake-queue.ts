// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * One wake queue and one wake message shared by all three idle-wake sources:
 * background work (detached batches, fleet roots, background shells, worker
 * permission requests), peer mail/receipts, and scheduled jobs.
 *
 * Compatible wakes that arrive while busy or within the short coalesce window
 * merge into one turn and one message naming what settled, its result, and
 * what still runs, so a newly woken session has no reason to ask for status.
 */
import { randomUUID } from "node:crypto";
import type { TurnConstraints } from "../core/turn-constraints.js";
import type { ChatLoop } from "./chat-loop.js";
import type { MachineTurnResult } from "./job-turn-types.js";

const DEFAULT_COALESCE_MS = 250;

export interface WakeItem {
	kind: "work" | "mail" | "job";
	label: string;
	result?: string;
	displayLine: string;
	origin: string;
	announcedWork?: ReadonlyArray<string>;
	titleText?: string;
	jobId?: string;
	executionId?: string;
	sessionId?: string;
	constraints?: TurnConstraints;
	operatorAuthored?: boolean;
	notice?: string;
	signal?: AbortSignal;
	isAdmissionCurrent?: () => boolean;
	onStarting?: () => boolean;
	onQueued?: () => void;
	onAdmitted?: () => void;
}

export interface WakeSurface {
	operatorIdle?: () => boolean;
	stillRunning?: () => ReadonlyArray<string>;
	showTurn?: (text: string, origin: string) => void;
}

export interface WakeQueue {
	enqueue(item: WakeItem): Promise<MachineTurnResult>;
	bind(surface: WakeSurface): () => void;
	poke(): void;
	dispose(): void;
}

interface QueuedWake {
	item: WakeItem;
	resolve: (result: MachineTurnResult) => void;
}

/** One wake message shared by every wake source: what settled, its result, what still runs. */
export function formatWakeMessage(
	settled: ReadonlyArray<Pick<WakeItem, "label" | "result">>,
	stillRunning: ReadonlyArray<string>,
): string {
	const lines = ["[PanCode wake]", "Settled:"];
	for (const item of settled) {
		lines.push(`- ${item.label}`);
		if (item.result !== undefined && item.result.trim().length > 0) lines.push(item.result.trimEnd());
	}
	lines.push("", stillRunning.length > 0 ? "Still running:" : "Still running: none");
	for (const line of stillRunning) lines.push(`- ${line}`);
	return lines.join("\n");
}

type WakeChat = Pick<ChatLoop, "submit" | "turnPhase" | "queuedMessages" | "getSessionId"> &
	Partial<Pick<ChatLoop, "submitMachineTurn" | "machineTurnAvailable">>;

export function createWakeQueue(deps: { chat: () => WakeChat; coalesceMs?: number }): WakeQueue {
	const coalesceMs = deps.coalesceMs ?? DEFAULT_COALESCE_MS;
	const queue: QueuedWake[] = [];
	let surface: WakeSurface = {};
	let timer: ReturnType<typeof setTimeout> | null = null;
	let flushing = false;
	let disposed = false;

	const clearTimer = (): void => {
		if (timer !== null) {
			clearTimeout(timer);
			timer = null;
		}
	};

	const sessionIdle = (chat: WakeChat): boolean => {
		const { kind } = chat.turnPhase();
		if (kind === "streaming" || kind === "preparing") return false;
		const queued = chat.queuedMessages();
		return queued.steer.length + queued.followUp.length === 0;
	};

	const canRun = (chat: WakeChat, item: WakeItem): boolean => {
		if (item.kind === "work") return sessionIdle(chat) && (surface.operatorIdle?.() ?? true);
		return chat.machineTurnAvailable ? chat.machineTurnAvailable() : sessionIdle(chat);
	};

	const isolated = (item: WakeItem): boolean => item.constraints !== undefined || item.operatorAuthored === true;

	const schedule = (delayMs: number): void => {
		if (disposed || flushing || queue.length === 0) return;
		if (delayMs <= 0) {
			clearTimer();
			void flush();
			return;
		}
		if (timer === null) {
			timer = setTimeout(() => {
				timer = null;
				void flush();
			}, delayMs);
			timer.unref?.();
		}
	};

	const flush = async (): Promise<void> => {
		if (disposed || flushing || queue.length === 0) return;
		let chat: WakeChat;
		try {
			chat = deps.chat();
		} catch {
			return;
		}
		for (let i = queue.length - 1; i >= 0; i -= 1) {
			const entry = queue[i] as QueuedWake;
			if (entry.item.signal?.aborted === true || entry.item.isAdmissionCurrent?.() === false) {
				queue.splice(i, 1);
				entry.resolve({ status: "refused", turnId: null, reason: "wake admission is no longer current" });
			}
		}
		const headIndex = queue.findIndex((entry) => canRun(chat, entry.item));
		if (headIndex < 0) return;
		const head = queue[headIndex] as QueuedWake;
		const batch: QueuedWake[] = [];
		if (isolated(head.item)) {
			queue.splice(headIndex, 1);
			batch.push(head);
		} else {
			for (let i = 0; i < queue.length; ) {
				const candidate = queue[i] as QueuedWake;
				if (!isolated(candidate.item) && canRun(chat, candidate.item)) {
					queue.splice(i, 1);
					batch.push(candidate);
				} else {
					i += 1;
				}
			}
		}
		const items = batch.map((entry) => entry.item);
		const stillRunning = surface.stillRunning?.() ?? [];
		const text = formatWakeMessage(items, stillRunning);
		const displayLine = items
			.map((item) => item.displayLine)
			.filter((line) => line.length > 0)
			.join(" · ");
		const origins = [...new Set(items.map((item) => item.origin).filter((o) => o.length > 0))];
		const origin = origins.length === 1 ? (origins[0] as string) : origins.join(" + ") || "wake";
		const announcedWork = items.flatMap((item) => item.announcedWork ?? []);
		const titleText = items
			.map((item) => item.titleText)
			.filter((t): t is string => typeof t === "string" && t.length > 0)
			.join("\n");
		const sessionId = items.find((item) => item.sessionId !== undefined)?.sessionId ?? chat.getSessionId();
		const signals = items.map((item) => item.signal).filter((s): s is AbortSignal => s !== undefined);
		const signal =
			signals.length === 0
				? new AbortController().signal
				: signals.length === 1
					? (signals[0] as AbortSignal)
					: AbortSignal.any(signals);
		const isAdmissionCurrent = (): boolean =>
			!disposed &&
			(sessionId === null || chat.getSessionId() === sessionId) &&
			items.every((item) => item.isAdmissionCurrent?.() !== false);

		flushing = true;
		let result: MachineTurnResult = { status: "refused", turnId: null, reason: "wake did not run" };
		try {
			if (chat.submitMachineTurn !== undefined && sessionId !== null) {
				result = await chat.submitMachineTurn({
					jobId: items.length === 1 && items[0]?.jobId ? items[0].jobId : "wake",
					executionId: items.length === 1 && items[0]?.executionId ? items[0].executionId : randomUUID(),
					text,
					...(titleText.length > 0 ? { titleText } : {}),
					origin,
					...(displayLine.length > 0 ? { display: { text: displayLine, note: origin } } : {}),
					...(announcedWork.length > 0 ? { announcedWork } : {}),
					...(items.length === 1 && items[0]?.operatorAuthored === true ? { operatorAuthored: true } : {}),
					...(items.length === 1 && items[0]?.constraints !== undefined ? { constraints: items[0].constraints } : {}),
					...(items.length === 1 && items[0]?.notice !== undefined ? { notice: items[0].notice } : {}),
					sessionId,
					signal,
					isAdmissionCurrent,
					onStarting: () => {
						for (const item of items) {
							if (item.onStarting && !item.onStarting()) return false;
						}
						for (const item of items) item.onAdmitted?.();
						return true;
					},
				});
			} else {
				let admitted = false;
				await chat.submit(text, {
					...(displayLine.length > 0 ? { display: { text: displayLine, note: origin } } : {}),
					origin,
					...(announcedWork.length > 0 ? { announcedWork } : {}),
					isAdmissionCurrent,
					onQueued: () => {
						for (const item of items) item.onQueued?.();
					},
					onAdmitted: () => {
						admitted = true;
						for (const item of items) item.onAdmitted?.();
						if (displayLine.length > 0) surface.showTurn?.(displayLine, origin);
					},
				});
				result = admitted
					? { status: "succeeded", turnId: null, text: "" }
					: { status: "refused", turnId: null, reason: "submit was not admitted" };
			}
		} catch (error) {
			result = {
				status: "failed",
				turnId: null,
				reason: error instanceof Error ? error.message : String(error),
			};
		} finally {
			flushing = false;
			for (const entry of batch) entry.resolve(result);
			if (!disposed && queue.length > 0) schedule(coalesceMs);
		}
	};

	return {
		enqueue(item) {
			if (disposed) return Promise.resolve({ status: "refused", turnId: null, reason: "wake queue disposed" });
			return new Promise<MachineTurnResult>((resolve) => {
				queue.push({ item, resolve });
				schedule(coalesceMs);
			});
		},
		bind(next) {
			surface = next;
			return () => {
				if (surface === next) surface = {};
			};
		},
		poke() {
			schedule(0);
		},
		dispose() {
			disposed = true;
			clearTimer();
			for (const entry of queue.splice(0)) {
				entry.resolve({ status: "refused", turnId: null, reason: "wake queue disposed" });
			}
		},
	};
}
