// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { spawn } from "node:child_process";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { availableParallelism } from "node:os";

// `pnpm run build`: the generated runtime-registration.mjs, then the bundles beside the source pack, the code map and
// the preparsed YAML, which read the source tree and never dist/. `--clean` empties dist/ first; `--watch` rebuilds
// the bundles only.
if (process.argv.includes("--asset-worker")) {
	// The source pack compresses on the thread pool while the code map parses on this thread.
	await Promise.all([import("./build-source-pack.js"), import("./build-codewiki-asset.js")]);
	await import("./build-preparsed-yaml.js");
} else {
	const watch = process.argv.includes("--watch");
	if (process.argv.includes("--clean")) rmSync("dist", { recursive: true, force: true });
	// The runtime child loads the generated module from src/, and the bundle imports it too.
	(await import("./build-runtime-registration.js")).writeRuntimeRegistration();
	// Every source file is compressed on libuv's pool, which has four threads unless a process starts with more.
	const assets = watch
		? undefined
		: spawn(process.execPath, [...process.execArgv, import.meta.filename, "--asset-worker"], {
				stdio: "inherit",
				env: { ...process.env, UV_THREADPOOL_SIZE: String(Math.max(4, availableParallelism())) },
			});
	for (const [signal, code] of [
		["SIGINT", 130],
		["SIGTERM", 143],
	] as const)
		process.once(signal, () => {
			assets?.kill(signal);
			process.exit(code);
		});
	const { bundle } = await import("./bundle.js");
	const [bundled, assetExit] = await Promise.allSettled([bundle(watch), assets && once(assets, "close")]);
	// esbuild has printed its own diagnostics, which it lists on the error it throws.
	if (bundled.status === "rejected" && !(bundled.reason as { errors?: unknown }).errors) throw bundled.reason;
	if (bundled.status === "rejected" || assetExit.status === "rejected" || (assetExit.value?.[0] ?? 0) !== 0)
		process.exitCode = 1;
}
