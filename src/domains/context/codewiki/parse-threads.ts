// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { once } from "node:events";
import type { BuiltFile, CodewikiBuildProgress, ParseSource } from "./build-worker-protocol.js";
import type { CooperativeSlicer } from "./cooperative.js";
import { startBuildWorker } from "./start-build-worker.js";

/** Files a thread takes at a time: enough to outweigh a message, few enough that the threads end together. */
const BATCH = 16;
const THREAD_HEAP_MB = 512;

/** Parse files side by side. This thread reads them, so one reader sees every file, and the results keep their order. */
export async function parseInThreads(input: {
	cwd: string;
	relPaths: ReadonlyArray<string>;
	threads: number;
	read: (path: string) => string | null;
	slicer: CooperativeSlicer;
	onProgress: ((progress: CodewikiBuildProgress) => void) | undefined;
}): Promise<Array<BuiltFile | null>> {
	const { cwd, relPaths, read, slicer, onProgress } = input;
	const total = relPaths.length;
	const built = new Array<BuiltFile | null>(total).fill(null);
	let next = 0;
	let done = 0;
	const work = async (): Promise<void> => {
		const thread = startBuildWorker({ parse: { cwd } }, THREAD_HEAP_MB);
		const failed = once(thread, "exit").then(([code]) => {
			throw new Error(`codewiki parse thread exited with code ${code}`);
		});
		failed.catch(() => undefined);
		try {
			while (next < total) {
				const start = next;
				next = Math.min(start + BATCH, total);
				const sources: ParseSource[] = [];
				for (const path of relPaths.slice(start, next)) {
					await slicer.tick();
					sources.push({ path, text: read(path) });
				}
				// Name a file before it is parsed so a stalled or dying thread reports about where.
				onProgress?.({ stage: "parse", current: done, total, path: relPaths[start] as string });
				const answer = once(thread, "message") as Promise<[Array<BuiltFile | null>]>;
				thread.postMessage(sources);
				const [parsed] = await Promise.race([answer, failed]);
				for (const [offset, file] of parsed.entries()) built[start + offset] = file;
				done += parsed.length;
				onProgress?.({ stage: "parse", current: done, total, path: relPaths[next - 1] as string });
			}
		} catch (error) {
			// The build has failed; the other threads take no more files.
			next = total;
			throw error;
		} finally {
			void thread.terminate();
		}
	};
	await Promise.all(Array.from({ length: input.threads }, work));
	return built;
}
