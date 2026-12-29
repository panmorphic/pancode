// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic

import { clockLocal } from "../../core/format-time.js";
import { selfSentHeading, WORKER_RESULT_ORIGIN } from "../../core/turn-origin.js";
import type { TranscriptEntry } from "../chat-transcript-model.js";
import type { ClipboardCopyWriter } from "../command-clipboard.js";
import type { ChatPanelScope } from "./scope.js";

type UserEntry = Extract<TranscriptEntry, { role: "user" }>;
export type PromptAction = "copy" | "rewind" | "fork";

export interface PromptActions {
	copy: ClipboardCopyWriter;
	feedback: (message: string) => void;
	rewind: (snapshot: number) => void;
	fork: (turnId: string) => void;
	snapshots: () => readonly { n: number; turnId?: string }[];
	activeTurnId: () => string | null;
}

export function userRowSpeaker(origin: string | undefined): "You" | "PanCode" {
	return origin === WORKER_RESULT_ORIGIN || selfSentHeading(origin) !== undefined ? "PanCode" : "You";
}

export function promptFacts(entry: UserEntry, interactive: boolean) {
	const prompt = entry.prompt;
	if (!prompt || (entry.status?.() ?? "committed") !== "committed") return null;
	const actions: PromptAction[] = [];
	if (interactive) {
		actions.push("copy");
		if (prompt.snapshot !== undefined) actions.push("rewind");
		if (prompt.turnId !== undefined) actions.push("fork");
	}
	return {
		number: prompt.number,
		time: clockLocal(entry.at).slice(0, 5),
		words: entry.text.match(/\S+/gu)?.filter((word) => /\p{L}/u.test(word)).length ?? 0,
		actions,
		copied: prompt.copied === true,
	};
}

export function createChatPrompts(scope: ChatPanelScope) {
	const actions = scope.options.promptActions;
	let count = 0;
	let pending: UserEntry | undefined;
	let batch: UserEntry[] = [];
	let replay: { turnId: string; synthetic: boolean } | undefined;
	const byTurn = new Map<string, UserEntry[]>();
	let copied: UserEntry | undefined;
	let timer: NodeJS.Timeout | undefined;

	const invalidate = (entry: UserEntry): void => {
		scope.cache.invalidateEntryCache(entry);
		scope.cache.markDirty();
	};
	const refreshSnapshots = (): void => {
		if (!actions || !byTurn.size) return;
		// Newest first: the last record for a turn is the one before its first write.
		const snapshots = new Map(actions.snapshots().map(({ turnId, n }) => [turnId, n]));
		for (const [id, entries] of byTurn) {
			const n = snapshots.get(id);
			for (const entry of entries) {
				if (!entry.prompt || entry.prompt.snapshot === n) continue;
				if (n === undefined) delete entry.prompt.snapshot;
				else entry.prompt.snapshot = n;
				invalidate(entry);
			}
		}
	};
	const clearCopied = (): void => {
		clearTimeout(timer);
		if (copied?.prompt) {
			delete copied.prompt.copied;
			invalidate(copied);
		}
		copied = undefined;
	};
	return {
		add(entry: UserEntry, first = true): void {
			if (pending && pending.status?.() !== "committed") count--;
			pending = undefined;
			if (first) batch = [];
			if (scope.options.unboundedToolBodies || replay?.synthetic || userRowSpeaker(entry.origin) !== "You") return;
			const status = entry.status?.() ?? "committed";
			if (status !== "pending" && status !== "committed") return;
			if (status === "pending") pending = entry;
			entry.prompt = { number: ++count };
			batch.push(entry);
		},
		replayPrompt(before: number, turnId?: string, synthetic = false): void {
			count = before;
			pending = undefined;
			batch = [];
			replay = turnId === undefined ? undefined : { turnId, synthetic };
			if (!replay) refreshSnapshots();
		},
		answered(): void {
			if (!batch.length || !scope.options.copyMarks) return;
			const turnId = replay?.turnId ?? actions?.activeTurnId() ?? scope.runTurnId;
			if (!turnId) return;
			for (const entry of batch) {
				if (!entry.prompt) continue;
				entry.prompt.turnId = turnId;
				if (!replay) invalidate(entry);
			}
			byTurn.set(turnId, batch);
			batch = [];
		},
		refreshSnapshots,
		act(entry: UserEntry, action: PromptAction): void {
			const prompt = entry.prompt;
			if (!actions || !prompt) return;
			if (action === "rewind" && prompt.snapshot !== undefined) actions.rewind(prompt.snapshot);
			if (action === "fork" && prompt.turnId !== undefined) actions.fork(prompt.turnId);
			if (action !== "copy") return;
			void actions.copy(entry.text).then((result) => {
				if (result !== true) return actions.feedback(result || "Could not copy prompt");
				if (scope.cache.entryIndex(entry) < 0) return;
				clearCopied();
				copied = entry;
				prompt.copied = true;
				invalidate(entry);
				scope.options.requestRender?.();
				timer = setTimeout(() => {
					clearCopied();
					scope.options.requestRender?.();
				}, 1500).unref();
			});
		},
		reset(): void {
			clearCopied();
			pending = undefined;
			batch = [];
			count = 0;
			replay = undefined;
			byTurn.clear();
		},
	};
}
