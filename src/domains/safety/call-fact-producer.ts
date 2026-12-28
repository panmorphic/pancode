// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The one CallFact producer, beside `check-classifier.ts`.
 *
 * Calls `classifyCall` and `settleCheckCall` once when a tool call settles, tracks the workspace tree revision and
 * backgrounded shell launches by host-trusted records, and never copies tool arguments or tool output text into a Fact
 * except through the classifier.
 */

import path from "node:path";
import {
	CALL_FACT_VERSION,
	type CallFact,
	type CallFactChanges,
	type CallFactCheck,
	type CallFactOutcome,
	type CallFactProducer,
	type CallFactSettlementInput,
	type CallFactToolResultView,
	callFactsIn,
	type KilledShellFactInput,
	type PreExecutionSettlement,
} from "../../core/call-fact.js";
import { sha256Hex } from "../../core/hash.js";
import { judgeByText } from "../../core/path-canonical.js";
import { isTestFilePath } from "../../core/test-paths.js";
import { ToolNames } from "../../core/tool-names.js";
import { effectiveToolCall } from "../../core/tool-surface.js";
import { isRecord } from "../../core/type-guards.js";
import { isRefusalToolResultError } from "../../tools/result-disposition.js";
import { parsePackageJson } from "../../tools/verify/toolchain.js";
import {
	type CallClassification,
	type CheckOutputReader,
	classifyCall,
	echoedCheckExit,
	settleCheckCall,
} from "./check-classifier.js";
import { type DeclaredVerifierCommand, declaredVerifierCommands, shellAndSegments } from "./declared-checks.js";
import type { SessionVerifier } from "./finish-contract.js";
import { executedFiles } from "./finish-executed-files.js";
import { statSync } from "./judged-files.js";
import { checkOutputReader, gitRunsConfiguredHelpers } from "./run-effects.js";
import { shellWritesOnlyNamedTargets } from "./shell-command-verdict.js";
import { packageScriptRun, VALIDATION_COMMAND_LABELS, validationMatch } from "./validation-check-match.js";

interface CallFactProducerOptions {
	cwd: string | (() => string);
	env?: NodeJS.ProcessEnv;
	scratchRoots?: ReadonlyArray<string> | (() => ReadonlyArray<string>);
	sessionVerifiers?: ReadonlyArray<SessionVerifier> | (() => ReadonlyArray<SessionVerifier>);
	initialRevision?: number;
}

interface LaunchedShell {
	readonly toolCallId?: string;
	readonly startRevision: number;
	readonly reading: CallClassification;
}

const NON_OPAQUE_WRITERS: ReadonlySet<string> = new Set([ToolNames.Edit, ToolNames.Write, ToolNames.Artifact]);
const SUITES: ReadonlySet<string> = new Set(VALIDATION_COMMAND_LABELS);

function workerPaths(runs: unknown, cwd: string): Record<string, string> {
	const paths: Record<string, string> = {};
	for (const run of Array.isArray(runs) ? runs : []) {
		if (!isRecord(run) || typeof run.agentId !== "string" || !run.agentId || !isRecord(run.placement)) continue;
		const { mode, applied, changedPaths, cwd: base } = run.placement;
		if (mode !== "current" && !(mode === "worktree" && applied === true)) continue;
		if (!Array.isArray(changedPaths)) continue;
		for (const file of changedPaths) {
			if (typeof file === "string")
				paths[path.resolve(mode === "current" && typeof base === "string" ? base : cwd, file)] = run.agentId;
		}
	}
	return paths;
}

function checkFiles(
	reading: CallClassification,
	created: ReadonlySet<string>,
	scripts: ReadonlySet<string>,
	cwd: string,
) {
	const { shellCommand: command, base } = reading;
	const files = new Set(command ? executedFiles(command, base, cwd) : []);
	const single = command ? shellAndSegments(command) : null;
	const [program = "", ...args] = single?.length === 1 ? (single[0] ?? []) : [];
	const run = packageScriptRun(program, args);
	const manifest = path.join(base, "package.json");
	if (run && !run.selectors.length && !(program === "bun" && run.script === "test")) {
		if (scripts.has(`${manifest}:${run.script}`)) files.add(manifest);
		else files.delete(manifest);
	}
	const suite = SUITES.has(validationMatch(program, args) ?? "") || run?.script.startsWith("test:") === true;
	if (suite) {
		for (const file of created) {
			const rel = path.relative(base, file);
			if (!rel.startsWith("..") && isTestFilePath(rel.split(path.sep).join("/"))) files.add(file);
		}
	}
	return { files, suite };
}

function pathStatFingerprint(target: string): string | null {
	try {
		const stats = judgeByText(() => statSync(target));
		return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}`;
	} catch {
		return null;
	}
}

function beforeStatsFor(
	tool: string,
	args: Record<string, unknown>,
	cwd: string,
	classify: (tool: string, args: Record<string, unknown>) => CallClassification,
): Map<string, string | null> | undefined {
	const targets =
		NON_OPAQUE_WRITERS.has(tool) && typeof args?.path === "string" && args.path.length > 0
			? [path.resolve(cwd, args.path)]
			: tool === ToolNames.Bash && typeof args?.command === "string"
				? classify(tool, args).changedPaths
				: [];
	return targets.length > 0 ? new Map(targets.map((abs) => [abs, pathStatFingerprint(abs)])) : undefined;
}

function checkFactOf(reading: CallClassification, settled: boolean): CallFactCheck | undefined {
	if (reading.verdict !== "check" || reading.identity === null || reading.name === null) return undefined;
	return {
		identity: reading.identity,
		name: reading.name,
		settled,
		declared: [...reading.declared],
		authored: [],
	};
}

function commandOutcomeOf(
	result: CallFactToolResultView | undefined,
	verdictOutcome: "ok" | "error" | "blocked",
	isCheck: boolean,
): { outcome: CallFactOutcome; echoed: number | null } {
	const details = result?.details;
	if (verdictOutcome === "blocked" || details?.lost === true) return { outcome: "none", echoed: null };
	const judged = isRecord(details?.judgement) ? details.judgement : null;
	const execution = judged?.execution;
	// A stop landing while a timer fires sets both flags; `details.outcome` names the one the result reports.
	if (details?.outcome === "abort" || execution === "aborted") return { outcome: "stopped", echoed: null };
	if (details?.outcome === "timeout" || execution === "timed-out") return { outcome: "timed_out", echoed: null };
	if (details?.outcome === "output-cap" || execution === "output-capped") return { outcome: "capped", echoed: null };
	if (details?.timedOut === true || details?.shellTimedOut === true) return { outcome: "timed_out", echoed: null };
	if (details?.aborted === true || details?.shellAborted === true) return { outcome: "stopped", echoed: null };
	if (details?.outputCapped === true) return { outcome: "capped", echoed: null };
	if (details?.unresolved === true) return { outcome: "none", echoed: null };
	const exitCode = details?.exitCode;
	// SIGPIPE (141) returns kind="ok" for non-check pipes (`grep | head`), while a check never passes on nonzero exit.
	const pipeClosedOk = !isCheck && result?.kind === "ok" && exitCode === 141;
	const nonZeroExit = typeof exitCode === "number" && exitCode !== 0 && !pipeClosedOk;
	const hardFailed = verdictOutcome === "error" || result?.kind === "error" || nonZeroExit;
	const echoed = hardFailed ? null : echoedCheckExit(details);
	if (hardFailed || (echoed !== null && echoed !== 0)) return { outcome: "failed", echoed };
	if (exitCode === null && result?.kind === "ok" && echoed === null) return { outcome: "none", echoed: null };
	return { outcome: "passed", echoed };
}

function mergeChanges(list: ReadonlyArray<CallFactChanges>): CallFactChanges {
	let unknown = false;
	const paths: string[] = [];
	for (const item of list) {
		if (item.kind === "unknown") {
			unknown = true;
			if (item.paths !== undefined) paths.push(...item.paths);
		} else if (item.kind === "paths") {
			paths.push(...item.paths);
		}
	}
	const unique = [...new Set(paths)];
	if (unknown) return unique.length > 0 ? { kind: "unknown", paths: unique } : { kind: "unknown" };
	if (unique.length > 0) return { kind: "paths", paths: unique };
	return { kind: "none" };
}

function chainFailureOutcome(steps: ReadonlyArray<CallFact>): CallFactOutcome {
	for (let index = steps.length - 1; index >= 0; index -= 1) {
		const outcome = steps[index]?.outcome;
		if (outcome === "timed_out" || outcome === "stopped" || outcome === "capped" || outcome === "failed") return outcome;
	}
	return "failed";
}

function isWithheldCall(input: CallFactSettlementInput, reading: CallClassification): boolean {
	if (input.notExecuted === "observation_budget") return true;
	if (input.verdictOutcome === "blocked" && input.blocked === "redundant-repeat") return true;
	if (input.mixedMediaWithheld === true) return true;
	// `read` retains image blocks in session history on text-only models so a later vision model sees them, while
	// provider projection omits them for this call's route.
	if (
		input.tool === ToolNames.Read &&
		input.supportsImages === false &&
		input.result?.kind === "ok" &&
		(input.result.images?.length ?? 0) > 0
	)
		return true;
	if (
		input.omittedImages !== undefined &&
		input.omittedImages.omitted > 0 &&
		input.omittedImages.omitted === input.omittedImages.total &&
		(input.tool === ToolNames.Read || !reading.changesTree)
	)
		return true;
	return false;
}

export function createCallFactProducer(options: CallFactProducerOptions): CallFactProducer {
	let currentRevision = Math.max(0, Math.floor(options.initialRevision ?? 0));
	const backgroundedShells = new Map<string, LaunchedShell>();
	let collected = new WeakMap<CallFactToolResultView, CallFact>();
	let cachedCwd: string | null = null;
	let cachedGitHelpers: boolean | undefined;
	let cachedOutputTarget: CheckOutputReader | undefined;
	let cachedDeclared: ReadonlyArray<DeclaredVerifierCommand> | undefined;
	const writers = new Map<string, string | null>();
	const createdFiles = new Set<string>();
	const scripts = new Set<string>();
	const manifests = new Map<string, Record<string, unknown>>();
	const remember = (fact: Pick<CallFact, "changes" | "created" | "workerWrites" | "changedScripts">) => {
		const { changes, created, workerWrites, changedScripts } = fact;
		if (changes.kind !== "none") for (const file of changes.paths ?? []) writers.set(file, null);
		for (const file of created ?? []) createdFiles.add(file);
		for (const [file, worker] of Object.entries(workerWrites ?? {})) writers.set(file, worker);
		for (const script of changedScripts ?? []) scripts.add(script);
	};

	const currentCwd = (): string => {
		const resolved = path.resolve(typeof options.cwd === "function" ? options.cwd() : options.cwd);
		if (cachedCwd !== resolved) {
			cachedCwd = resolved;
			cachedGitHelpers = undefined;
			cachedOutputTarget = undefined;
			cachedDeclared = undefined;
		}
		return resolved;
	};

	const readScratchRoots = (): ReadonlyArray<string> =>
		typeof options.scratchRoots === "function" ? options.scratchRoots() : (options.scratchRoots ?? []);

	const readSessionVerifiers = (): ReadonlyArray<SessionVerifier> =>
		typeof options.sessionVerifiers === "function" ? options.sessionVerifiers() : (options.sessionVerifiers ?? []);

	const gitHelpers = (cwd: string): boolean => {
		cachedGitHelpers ??= gitRunsConfiguredHelpers(cwd, options.env);
		return cachedGitHelpers;
	};

	const outputTarget = (cwd: string): CheckOutputReader => {
		cachedOutputTarget ??= checkOutputReader(cwd, options.env, readScratchRoots(), undefined, Date.now());
		return cachedOutputTarget;
	};

	const declaredChecks = (cwd: string): ReadonlyArray<DeclaredVerifierCommand> => {
		cachedDeclared ??= declaredVerifierCommands(cwd, readSessionVerifiers());
		return cachedDeclared;
	};

	const classify = (tool: string, args: Record<string, unknown> | undefined): CallClassification => {
		const cwd = currentCwd();
		const needsShellContext = tool === ToolNames.Bash || tool === ToolNames.RunScript || tool === ToolNames.Verify;
		return classifyCall(tool, args, {
			cwd,
			...(needsShellContext ? { gitHelpers: gitHelpers(cwd), declaredChecks: declaredChecks(cwd) } : {}),
			outputTarget: outputTarget(cwd),
		});
	};

	const settleExecutedReading = (
		reading: CallClassification,
		outcome: CallFactOutcome,
		echoed: number | null,
		startRevision: number,
		result: CallFactToolResultView | undefined,
		beforeStats?: ReadonlyMap<string, string | null>,
		input?: CallFactSettlementInput,
	): Pick<CallFact, "changes" | "created" | "check" | "workerWrites" | "changedScripts"> => {
		const cwd = currentCwd();
		const failed = outcome !== "passed";
		// A post-execution flow block withholds the result, not any writes the body already made.
		const settleOutcome = outcome === "none" && result !== undefined ? null : failed ? "error" : "ok";
		const settlement = settleCheckCall(reading, failed, settleOutcome, startRevision === currentRevision);
		let changes: CallFactChanges = { kind: "none" };
		if (settlement.mutation) {
			const unchangedWrite = result?.details?.unchanged === true && !reading.opaque;
			const failedNonOpaqueUnmoved =
				failed &&
				!reading.opaque &&
				beforeStats !== undefined &&
				reading.changedPaths.length > 0 &&
				reading.changedPaths.every(
					(target) => beforeStats.has(target) && pathStatFingerprint(target) === beforeStats.get(target),
				);
			if (!unchangedWrite && !failedNonOpaqueUnmoved) {
				const paths = [...new Set(reading.changedPaths)];
				if (!reading.opaque) {
					changes = paths.length > 0 ? { kind: "paths", paths } : { kind: "none" };
				} else {
					const gitCwd = path.relative(cwd, reading.base) === "" ? cwd : undefined;
					const namedOnly =
						reading.shellCommand !== null && shellWritesOnlyNamedTargets(reading.shellCommand, gitHelpers(cwd), gitCwd);
					changes =
						namedOnly && paths.length > 0
							? { kind: "paths", paths }
							: paths.length > 0
								? { kind: "unknown", paths }
								: { kind: "unknown" };
				}
				if (changes.kind !== "none") {
					outputTarget(cwd).changed(reading.changedPaths);
					currentRevision += 1;
				}
			}
		} else if (reading.verdict === "unknown") {
			changes = { kind: "unknown" };
		}
		const changed = changes.kind === "none" ? [] : (changes.paths ?? []);
		const created = changed.filter(
			(file) => beforeStats?.get(file) === null && (!failed || pathStatFingerprint(file) !== null),
		);
		const workerWrites =
			input?.tool === ToolNames.Dispatch || input?.tool === ToolNames.Monitor
				? workerPaths(result?.details?.runs, cwd)
				: {};
		const changedScripts: string[] = [];
		for (const file of [...changed, ...Object.keys(workerWrites)]) {
			const before = manifests.get(file);
			if (!before) continue;
			const after = parsePackageJson(file, cwd);
			if (after.ok)
				for (const id of Object.keys(after.scripts)) {
					if (before[id] !== after.scripts[id]) changedScripts.push(`${file}:${id}`);
				}
		}
		const observed = {
			changes,
			...(created.length ? { created } : {}),
			...(Object.keys(workerWrites).length ? { workerWrites } : {}),
			...(changedScripts.length ? { changedScripts } : {}),
		};
		remember(observed);
		const statusAttributable = echoed !== null || reading.shell?.statusAttributable !== false;
		const verdictReached = outcome === "passed" || outcome === "failed";
		let check = checkFactOf(reading, verdictReached && settlement.settled && statusAttributable);
		const command = reading.shellCommand;
		const { files, suite } = checkFiles(reading, createdFiles, scripts, cwd);
		if (input?.tool === ToolNames.RunScript && typeof input.args?.script === "string")
			files.add(path.resolve(reading.base, input.args.script));
		// Keep arbitrary script executions out of the completion classifier and its exit codes.
		const label = command ?? [...files][0];
		if (
			!check &&
			label &&
			verdictReached &&
			settlement.fresh &&
			statusAttributable &&
			(files.size || reading.verdict === "unknown" || (changes.kind === "unknown" && !changes.paths))
		) {
			check = {
				identity: sha256Hex(label),
				name: "script",
				settled: false,
				observedOnly: true,
				declared: [],
				authored: [],
			};
		}
		if (!check) return observed;
		const authored: string[] = [];
		const workers: Record<string, string> = {};
		for (const file of files) {
			const author = writers.get(file);
			if (author === null) authored.push(file);
			else if (author) workers[file] = author;
		}
		const declared = reading.declared.length > 0 || (input?.tool === ToolNames.Verify && command !== null);
		if (Object.keys(workers).length) check = { ...check, workers };
		else if (check.settled && !authored.length && (suite || declared)) check = { ...check, independent: true };
		return { ...observed, check: { ...check, authored } };
	};

	const settleStoppedOrCollectedShell = (
		id: string,
		command: string | undefined,
		cwdArg: string | undefined,
		storedResult: CallFactToolResultView,
	): CallFact => {
		// Re-reading a stored result neither runs its check again nor changes the tree a second time.
		const prior = collected.get(storedResult);
		if (prior) {
			const { check, ...rest } = prior;
			return {
				...rest,
				changes: { kind: "none" },
				...(check && !check.observedOnly ? { check: { ...check, settled: false } } : {}),
			};
		}
		const launched = backgroundedShells.get(id);
		backgroundedShells.delete(id);
		const reading =
			launched?.reading ??
			(command !== undefined && command.length > 0
				? classify(ToolNames.Bash, { command, ...(cwdArg !== undefined ? { cwd: cwdArg } : {}) })
				: null);
		const startRevision = launched?.startRevision ?? currentRevision;
		const { outcome, echoed } = commandOutcomeOf(
			storedResult,
			storedResult.kind === "error" ? "error" : "ok",
			reading?.verdict === "check",
		);
		const { check, ...observed } =
			reading === null
				? { changes: { kind: "none" } as const, check: undefined }
				: settleExecutedReading(reading, outcome, echoed, startRevision, storedResult);
		const fact: CallFact = {
			v: CALL_FACT_VERSION,
			delivery: "ran",
			outcome,
			...(launched?.toolCallId !== undefined ? { of: launched.toolCallId } : {}),
			revision: startRevision,
			revisionAfter: currentRevision,
			...observed,
			...(check && (launched || !check.observedOnly) ? { check: launched ? check : { ...check, settled: false } } : {}),
		};
		collected.set(storedResult, fact);
		return fact;
	};

	const settleKilledShells = (killed: ReadonlyArray<KilledShellFactInput>, fallbackRevision: number): CallFact => {
		if (killed.length === 0) {
			return {
				v: CALL_FACT_VERSION,
				delivery: "ran",
				outcome: "failed",
				revision: fallbackRevision,
				changes: { kind: "none" },
			};
		}
		if (killed.length === 1) {
			const [entry] = killed;
			if (entry !== undefined) {
				if (entry.storedResult === null) {
					const launched = backgroundedShells.get(entry.id);
					const check = launched ? checkFactOf(launched.reading, false) : undefined;
					return {
						v: CALL_FACT_VERSION,
						delivery: "running",
						outcome: "none",
						...(launched?.toolCallId !== undefined ? { of: launched.toolCallId } : {}),
						revision: launched?.startRevision ?? fallbackRevision,
						changes: { kind: "none" },
						...(check !== undefined ? { check } : {}),
					};
				}
				return settleStoppedOrCollectedShell(entry.id, entry.command, entry.cwd, entry.storedResult);
			}
		}
		const perShell: CallFact[] = [];
		let stillRunning = false;
		let firstOf: string | undefined;
		let earliestRevision = fallbackRevision;
		let hasRevision = false;
		for (const entry of killed) {
			if (entry.storedResult === null) {
				stillRunning = true;
				const launched = backgroundedShells.get(entry.id);
				if (firstOf === undefined && launched?.toolCallId !== undefined) firstOf = launched.toolCallId;
				if (launched !== undefined && (!hasRevision || launched.startRevision < earliestRevision)) {
					earliestRevision = launched.startRevision;
					hasRevision = true;
				}
				continue;
			}
			const fact = settleStoppedOrCollectedShell(entry.id, entry.command, entry.cwd, entry.storedResult);
			perShell.push(fact);
			if (firstOf === undefined && fact.of !== undefined) firstOf = fact.of;
			if (!hasRevision || fact.revision < earliestRevision) {
				earliestRevision = fact.revision;
				hasRevision = true;
			}
		}
		const changes = mergeChanges(perShell.map((fact) => fact.changes));
		if (stillRunning) {
			return {
				v: CALL_FACT_VERSION,
				delivery: "running",
				outcome: "none",
				...(firstOf !== undefined ? { of: firstOf } : {}),
				revision: earliestRevision,
				revisionAfter: currentRevision,
				changes,
			};
		}
		const outcome = perShell.some((fact) => fact.outcome === "stopped")
			? "stopped"
			: (perShell.find((fact) => fact.outcome !== "passed")?.outcome ?? "passed");
		return {
			v: CALL_FACT_VERSION,
			delivery: "ran",
			outcome,
			...(firstOf !== undefined ? { of: firstOf } : {}),
			revision: earliestRevision,
			revisionAfter: currentRevision,
			changes,
		};
	};

	return {
		revision() {
			return currentRevision;
		},

		start(tool, args) {
			const cwd = currentCwd();
			const file = path.resolve(
				cwd,
				typeof args.path === "string" && path.basename(args.path) === "package.json" ? args.path : "package.json",
			);
			if (!manifests.has(file)) {
				const pkg = parsePackageJson(file, cwd);
				manifests.set(file, pkg.ok ? pkg.scripts : {});
			}
			const beforeStats = beforeStatsFor(tool, args, cwd, classify);
			return {
				args,
				startRevision: currentRevision,
				...(beforeStats !== undefined ? { beforeStats } : {}),
			};
		},

		settle(token, input) {
			const startRevision = token?.startRevision ?? currentRevision;
			const details = input.result?.details;

			// 1. Pre-execution settlement signalled by a trusted host tool (e.g. bash urgent-mail before spawn).
			if (input.preExecution !== undefined) {
				return this.settlePreExecution(input.toolCallId, input.tool, input.args, input.preExecution);
			}

			// 2. Trusted completed background shell collection (`monitor(mode="collect", batch_id="sh-N")`).
			if (input.collectedShell !== undefined && input.verdictOutcome !== "blocked") {
				return settleStoppedOrCollectedShell(
					input.collectedShell.id,
					input.collectedShell.command,
					input.collectedShell.cwd,
					input.collectedShell.storedResult,
				);
			}

			// 3. Trusted background shell kill (`bash(command="kill sh-N")`).
			if (input.killedShells !== undefined && input.verdictOutcome !== "blocked") {
				return settleKilledShells(input.killedShells, startRevision);
			}

			// 4. Trusted running background shell launch or still-running poll.
			if (input.runningShell !== undefined && input.verdictOutcome !== "blocked") {
				const { id, command, cwd: shellCwd } = input.runningShell;
				if (input.tool === ToolNames.Bash) {
					const reading = classify(ToolNames.Bash, input.args);
					backgroundedShells.set(id, {
						...(input.toolCallId !== undefined ? { toolCallId: input.toolCallId } : {}),
						startRevision,
						reading,
					});
					const check = checkFactOf(reading, false);
					return {
						v: CALL_FACT_VERSION,
						delivery: "running",
						outcome: "none",
						revision: startRevision,
						changes: { kind: "none" },
						...(check !== undefined ? { check } : {}),
					};
				}
				const launched = backgroundedShells.get(id);
				const check = launched
					? checkFactOf(launched.reading, false)
					: checkFactOf(classify(ToolNames.Bash, { command, ...(shellCwd !== undefined ? { cwd: shellCwd } : {}) }), false);
				return {
					v: CALL_FACT_VERSION,
					delivery: "running",
					outcome: "none",
					...(launched?.toolCallId !== undefined ? { of: launched.toolCallId } : {}),
					revision: launched?.startRevision ?? startRevision,
					changes: { kind: "none" },
					...(check !== undefined ? { check } : {}),
				};
			}

			const reading = classify(input.tool, input.args);

			// 5. Withheld by host budget, redundant-repeat guard, or withheld/omitted image.
			if (isWithheldCall(input, reading)) {
				settleCheckCall(reading, true, "blocked", startRevision === currentRevision);
				const check = checkFactOf(reading, false);
				return {
					v: CALL_FACT_VERSION,
					delivery: "withheld",
					outcome: "none",
					revision: startRevision,
					changes: { kind: "none" },
					...(check !== undefined ? { check } : {}),
				};
			}

			// 6. Refused by safety policy, denied approval park, or structured tool refusal.
			if ((input.verdictOutcome === "blocked" && !token) || isRefusalToolResultError(input.result)) {
				settleCheckCall(reading, true, "blocked", startRevision === currentRevision);
				const check = checkFactOf(reading, false);
				return {
					v: CALL_FACT_VERSION,
					delivery: "refused",
					outcome: "none",
					revision: startRevision,
					changes: { kind: "none" },
					...(check !== undefined ? { check } : {}),
				};
			}

			// 7. Unresolved check that never started (e.g. undeclared check, unavailable runner, missing launcher).
			// Aborted checks also carry `unresolved: true`, so check abort first so a stopped check records `stopped`.
			const aborted =
				details?.outcome === "abort" ||
				details?.aborted === true ||
				(isRecord(details?.judgement) && details.judgement.execution === "aborted");
			const unresolvedNotStarted = details?.unresolved === true && !aborted;
			if (unresolvedNotStarted) {
				settleCheckCall(reading, true, "blocked", startRevision === currentRevision);
				const check = checkFactOf(reading, false);
				return {
					v: CALL_FACT_VERSION,
					delivery: "not_started",
					outcome: "none",
					revision: startRevision,
					changes: { kind: "none" },
					...(check !== undefined ? { check } : {}),
				};
			}

			// 8. Executed call: classify command outcome, settle once via `settleCheckCall`.
			const { outcome, echoed } = commandOutcomeOf(input.result, input.verdictOutcome, reading.verdict === "check");
			const observed = settleExecutedReading(
				reading,
				outcome,
				echoed,
				startRevision,
				input.result,
				token?.beforeStats,
				input,
			);
			return {
				v: CALL_FACT_VERSION,
				delivery: input.verdictOutcome === "blocked" ? "withheld" : "ran",
				outcome,
				revision: startRevision,
				...(currentRevision !== startRevision ? { revisionAfter: currentRevision } : {}),
				...observed,
			};
		},

		settlePreExecution(_toolCallId, tool, args, delivery: PreExecutionSettlement) {
			const effective = effectiveToolCall(tool, args);
			const reading = classify(effective.toolName, effective.args);
			settleCheckCall(reading, true, "blocked", true);
			const check = checkFactOf(reading, false);
			return {
				v: CALL_FACT_VERSION,
				delivery,
				outcome: "none",
				revision: currentRevision,
				changes: { kind: "none" },
				...(check !== undefined ? { check } : {}),
			};
		},

		settleChain(startRevision, steps, failed) {
			return {
				v: CALL_FACT_VERSION,
				delivery: "ran",
				outcome: failed ? chainFailureOutcome(steps) : "passed",
				revision: startRevision,
				revisionAfter: currentRevision,
				changes: mergeChanges(steps.map((step) => step.changes)),
				steps: [...steps],
			};
		},

		reset(initialRevision = 0, entries = []) {
			writers.clear();
			createdFiles.clear();
			manifests.clear();
			scripts.clear();
			for (const fact of callFactsIn(entries)) if (!fact.steps?.length) remember(fact);
			currentRevision = Math.max(0, Math.floor(initialRevision));
			backgroundedShells.clear();
			collected = new WeakMap();
			cachedGitHelpers = undefined;
			cachedOutputTarget = undefined;
			cachedDeclared = undefined;
		},
	};
}
