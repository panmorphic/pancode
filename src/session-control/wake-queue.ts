// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Shared wake queue and message for background work, peer mail, and scheduled jobs. */
import { randomUUID } from "node:crypto";
import type { ChatLoop } from "./chat-loop.js";
import type { MachineTurnRequest, MachineTurnResult } from "./job-turn-types.js";

export type WakeItem = Partial<Omit<MachineTurnRequest, "text" | "origin" | "display">> & {
	kind: "work" | "mail" | "job";
	label: string;
	result?: string;
	displayLine: string;
	origin: string;
	onQueued?: () => void;
	onAdmitted?: () => void;
};

export interface WakeSurface {
	operatorIdle?: () => boolean;
	stillRunning?: () => ReadonlyArray<string>;
	showTurn?: (text: string, origin: string) => void;
}

export interface WakeQueue {
	enqueue(item: WakeItem): Promise<MachineTurnResult>;
	bind(surface: WakeSurface): () => void;
	dispose(): void;
}

type WakeChat = Pick<ChatLoop, "submit" | "turnPhase" | "queuedMessages" | "getSessionId"> &
	Partial<Pick<ChatLoop, "submitMachineTurn">>;

const refused = (reason: string): MachineTurnResult => ({ status: "refused", turnId: null, reason });

function formatWakeMessage(items: ReadonlyArray<Pick<WakeItem, "label" | "result">>, running: ReadonlyArray<string>) {
	return [
		"[PanCode wake]",
		"Settled:",
		...items.flatMap((i) => (i.result?.trim() ? [`- ${i.label}`, i.result.trimEnd()] : [`- ${i.label}`])),
		"",
		running.length ? "Still running:" : "Still running: none",
		...running.map((line) => `- ${line}`),
	].join("\n");
}

function toRequest(
	items: ReadonlyArray<WakeItem>,
	running: ReadonlyArray<string>,
	sessionId: string,
	current: () => boolean,
): MachineTurnRequest {
	const machine = items.find((i) => i.kind !== "work");
	const displayLine = items
		.map((i) => i.displayLine)
		.filter(Boolean)
		.join(" · ");
	const origins = [...new Set(items.map((i) => i.origin).filter(Boolean))];
	const origin = origins.length === 1 ? (origins[0] ?? "wake") : origins.join(" + ") || "wake";
	const announcedWork = items.flatMap((i) => i.announcedWork ?? []);
	const mailTasks = items.flatMap((i) => i.mailTasks ?? []);
	return {
		jobId: machine?.jobId ?? "background-work",
		executionId: machine?.executionId ?? randomUUID(),
		// A safety judge must never read status or peer data as the operator's words.
		text: machine?.operatorAuthored && machine.result ? machine.result : formatWakeMessage(items, running),
		origin,
		sessionId,
		signal: machine?.signal ?? new AbortController().signal,
		isAdmissionCurrent: current,
		...(machine?.titleText !== undefined ? { titleText: machine.titleText } : {}),
		...(displayLine ? { display: { text: displayLine, note: origin } } : {}),
		...(announcedWork.length ? { announcedWork } : {}),
		...(mailTasks.length ? { mailTasks } : {}),
		...(machine?.operatorAuthored ? { operatorAuthored: true } : {}),
		...(machine?.constraints ? { constraints: machine.constraints } : {}),
		...(machine?.notice ? { notice: machine.notice } : {}),
		onStarting: () => {
			if (machine?.onStarting && !machine.onStarting()) return false;
			for (const i of items) i.onAdmitted?.();
			return true;
		},
	};
}

export const chatIsIdle = (chat: Pick<WakeChat, "turnPhase" | "queuedMessages">): boolean => {
	const { kind } = chat.turnPhase();
	const q = chat.queuedMessages();
	return kind !== "streaming" && kind !== "preparing" && q.steer.length + q.followUp.length === 0;
};

export function createWakeQueue(deps: { chat: () => WakeChat; coalesceMs?: number }): WakeQueue {
	const coalesceMs = deps.coalesceMs ?? 250;
	const queue: Array<{ item: WakeItem; resolve: (r: MachineTurnResult) => void }> = [];
	let surface: WakeSurface = {};
	let timer: ReturnType<typeof setTimeout> | null = null;
	let flushing = false;
	let disposed = false;

	const schedule = (ms: number): void => {
		if (disposed || flushing || !queue.length) return;
		if (ms <= 0) {
			if (timer) clearTimeout(timer);
			timer = null;
			void flush();
		} else if (!timer) {
			timer = setTimeout(() => {
				timer = null;
				void flush();
			}, ms);
			timer.unref?.();
		}
	};

	const flush = async (): Promise<void> => {
		if (disposed || flushing || !queue.length) return;
		const chat = deps.chat();
		for (let i = queue.length - 1; i >= 0; i -= 1) {
			const e = queue[i];
			if (
				e &&
				(e.item.signal?.aborted ||
					e.item.isAdmissionCurrent?.() === false ||
					(e.item.kind === "work" && (!chatIsIdle(chat) || surface.operatorIdle?.() === false)))
			) {
				queue.splice(i, 1);
				e.resolve(refused("wake admission is no longer current"));
			}
		}
		const head = queue.shift();
		if (!head) return;
		// A job owns its start, constraints, cancellation and receipt. Only merge work notices with one mail turn.
		const batch = [head];
		let machine = head.item.kind !== "work";
		while (head.item.kind !== "job" && queue[0] && queue[0].item.sessionId === head.item.sessionId) {
			const { kind } = queue[0].item;
			if (kind === "job" || (kind === "mail" && machine)) break;
			machine ||= kind === "mail";
			batch.push(...queue.splice(0, 1));
		}
		const items = batch.map((e) => e.item);
		const sessionId = head.item.sessionId ?? chat.getSessionId();
		const current = () =>
			!disposed &&
			(sessionId === null || chat.getSessionId() === sessionId) &&
			items.every((i) => i.isAdmissionCurrent?.() !== false);
		const req = toRequest(items, surface.stillRunning?.() ?? [], sessionId ?? "", current);

		flushing = true;
		let result: MachineTurnResult = refused("wake did not run");
		try {
			if (machine) {
				if (chat.submitMachineTurn && sessionId !== null) result = await chat.submitMachineTurn(req);
			} else {
				let admitted = false;
				await chat.submit(req.text, {
					...(req.display ? { display: req.display } : {}),
					origin: req.origin,
					...(req.announcedWork ? { announcedWork: req.announcedWork } : {}),
					isAdmissionCurrent: current,
					onQueued: () => {
						for (const i of items) i.onQueued?.();
					},
					onAdmitted: () => {
						admitted = true;
						for (const i of items) i.onAdmitted?.();
						if (req.display) surface.showTurn?.(req.display.text, req.origin);
					},
				});
				result = admitted ? { status: "succeeded", turnId: null, text: "" } : refused("submit was not admitted");
			}
		} catch (error) {
			result = { status: "failed", turnId: null, reason: error instanceof Error ? error.message : String(error) };
		} finally {
			flushing = false;
			for (const e of batch) e.resolve(result);
			if (!disposed && queue.length) schedule(coalesceMs);
		}
	};

	return {
		enqueue: (item) =>
			disposed
				? Promise.resolve(refused("wake queue disposed"))
				: new Promise((resolve) => {
						queue.push({ item, resolve });
						schedule(coalesceMs);
					}),
		bind: (next) => {
			surface = next;
			return () => {
				if (surface === next) surface = {};
			};
		},
		dispose() {
			disposed = true;
			if (timer) clearTimeout(timer);
			timer = null;
			for (const e of queue.splice(0)) e.resolve(refused("wake queue disposed"));
		},
	};
}
