// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { SHARE_ENV, Worker } from "node:worker_threads";
import { resolvePackageRoot } from "../../core/package-root.js";
import { sourceWorkerUrl } from "../../core/source-worker-url.js";

export interface FindQuery {
	text: string;
	cwd: string;
	session: string;
}

export interface ConversationHit {
	session: string;
	turn: string;
	cwd: string;
	title: string;
	snippet: string;
	at: number;
}

export interface ConversationLine {
	turn: string;
	role: "user" | "assistant";
	text: string;
}

export type FindRequest = FindQuery | { read: string; cwd: string };

function run<T>(request: FindRequest, signal: AbortSignal, receive: (batch: T[]) => void): Promise<void> {
	if (signal.aborted) return Promise.resolve();
	const url = import.meta.url.endsWith(".ts")
		? sourceWorkerUrl(new URL("./find-worker.ts", import.meta.url))
		: pathToFileURL(join(resolvePackageRoot(), "dist", "session", "find.js"));
	return new Promise((resolve, reject) => {
		const stopped = new Int32Array(new SharedArrayBuffer(4));
		const worker = new Worker(url, { workerData: { request, stopped }, execArgv: [], env: SHARE_ENV });
		// Let safe-exec reap rg before the worker exits.
		const cancel = () => {
			Atomics.store(stopped, 0, 1);
			worker.postMessage("cancel");
		};
		signal.addEventListener("abort", cancel, { once: true });
		worker.on("message", (batch: T[]) => {
			if (!signal.aborted) receive(batch);
		});
		worker.once("error", reject);
		worker.once("exit", (code) => {
			signal.removeEventListener("abort", cancel);
			if (code && !signal.aborted) reject(new Error("Could not search conversations"));
			else resolve();
		});
	});
}

export function findConversations(query: FindQuery, signal: AbortSignal, receive: (hits: ConversationHit[]) => void) {
	return run(query, signal, receive);
}

export async function readConversation(hit: Pick<ConversationHit, "session" | "cwd">, signal: AbortSignal) {
	const lines: ConversationLine[] = [];
	await run<ConversationLine>({ read: hit.session, cwd: hit.cwd }, signal, (batch) => lines.push(...batch));
	return lines;
}
