// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { Worker } from "node:worker_threads";
import { sourceWorkerUrl } from "../../../core/source-worker-url.js";
import type { CodewikiBuildWorkerData } from "./build-worker-protocol.js";

function buildWorkerUrl(): URL {
	// Inside a source worker tsx appends a query to this module's URL.
	if (!new URL(import.meta.url).pathname.endsWith(".ts")) return new URL("./codewiki/build-worker.js", import.meta.url);
	return sourceWorkerUrl(new URL("./build-worker.ts", import.meta.url));
}

export function startBuildWorker(workerData: CodewikiBuildWorkerData, maxOldGenerationSizeMb = 1024): Worker {
	// Do not inherit test-runner/application `--import` hooks. In particular,
	// `--import tsx` would be re-resolved from a hermetic fixture cwd before the
	// source bootstrap can install its absolute loader.
	// A runaway read or parse fails the worker, not the host process.
	return new Worker(buildWorkerUrl(), { workerData, execArgv: [], resourceLimits: { maxOldGenerationSizeMb } });
}
