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
	type KilledShellFactInput,
	type PreExecutionSettlement,
} from "../../core/call-fact.js";
import { judgeByText } from "../../core/path-canonical.js";
import { ToolNames } from "../../core/tool-names.js";
import { effectiveToolCall } from "../../core/tool-surface.js";
import { isRecord } from "../../core/type-guards.js";
import { isRefusalToolResultError } from "../../tools/result-disposition.js";
import { type CheckAuthorshipReading, createSessionAuthorTracker } from "./check-authorship.js";
import {
	type CallClassification,
	type CheckOutputReader,
	classifyCall,
	echoedCheckExit,
	settleCheckCall,
} from "./check-classifier.js";
import { type DeclaredVerifierCommand, declaredVerifierCommands } from "./declared-checks.js";
import type { SessionVerifier } from "./finish-contract.js";
import { statSync } from "./judged-files.js";
import { checkOutputReader, gitRunsConfiguredHelpers } from "./run-effects.js";
import { shellWritesOnlyNamedTargets } from "./shell-command-verdict.js";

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
	readonly startMs: number;
	readonly args: Record<string, unknown> | undefined;
	readonly reading: CallClassification;
}

const NON_OPAQUE_WRITERS: ReadonlySet<string> = new Set([ToolNames.Edit, ToolNames.Write, ToolNames.Artifact]);

function pathStatFingerprint(target: string): string | null {
	try {
		const stats = judgeByText(() => statSync(target));
		return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}`;
	} catch {
		return null;
	}
}

function checkFactOf(
	reading: CallClassification,
	settled: boolean,
	authorship?: CheckAuthorshipReading,
): CallFactCheck | undefined {
	if (reading.verdict === "check" && reading.identity !== null && reading.name !== null) {
		return {
			identity: reading.identity,
			name: reading.name,
			settled,
			declared: [...reading.declared],
			authored: authorship ? [...authorship.authored] : [],
			...(authorship && authorship.authoredBy.length > 0 ? { authoredBy: [...authorship.authoredBy] } : {}),
			...(authorship?.authorshipUnknown === true ? { authorshipUnknown: true as const } : {}),
		};
	}
	if (authorship?.synthetic !== undefined) {
		return {
			identity: authorship.synthetic.identity,
			name: authorship.synthetic.name,
			settled: authorship.synthetic.settled,
			declared: [],
			authored: [...authorship.authored],
			...(authorship.authoredBy.length > 0 ? { authoredBy: [...authorship.authoredBy] } : {}),
			...(authorship.authorshipUnknown === true ? { authorshipUnknown: true as const } : {}),
		};
	}
	return undefined;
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
	const authors = createSessionAuthorTracker();
	let cachedCwd: string | null = null;
	let cachedGitHelpers: boolean | undefined;
	let cachedOutputTarget: CheckOutputReader | undefined;
	let cachedDeclared: ReadonlyArray<DeclaredVerifierCommand> | undefined;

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
		tool: string,
		args: Record<string, unknown> | undefined,
		reading: CallClassification,
		outcome: CallFactOutcome,
		echoed: number | null,
		startRevision: number,
		startMs: number,
		result: CallFactToolResultView | undefined,
		beforeStats?: ReadonlyMap<string, string | null>,
	): { changes: CallFactChanges; check?: CallFactCheck } => {
		const cwd = currentCwd();
		const endMs = Date.now();
		const failed = outcome !== "passed";
		const startedOnCurrentTree = startRevision === currentRevision;
		// A post-execution flow block withholds the result, not any writes the body already made.
		const settleOutcome = outcome === "none" && result !== undefined ? null : failed ? "error" : "ok";
		const settlement = settleCheckCall(reading, failed, settleOutcome, startedOnCurrentTree);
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
		const rawShellCommand =
			reading.shellCommand ?? (tool === ToolNames.Bash && typeof args?.command === "string" ? args.command : null);
		const isWorkerCollection = tool === ToolNames.Dispatch || tool === ToolNames.Monitor;
		if (isWorkerCollection) {
			authors.recordWorkerChanges(result, cwd);
		} else if (settlement.mutation && changes.kind !== "none") {
			authors.recordSelfChanges(changes, rawShellCommand, reading.base, startMs, endMs);
		}
		const authorship = authors.inspectCheck({
			tool,
			args,
			reading,
			cwd,
			outcome,
			echoed,
			startedOnCurrentTree,
		});
		if (!isWorkerCollection && !settlement.mutation && changes.kind === "unknown") {
			authors.recordSelfChanges(changes, rawShellCommand, reading.base, startMs, endMs);
		}
		const statusAttributable = echoed !== null || reading.shell?.statusAttributable !== false;
		const verdictReached = outcome === "passed" || outcome === "failed";
		const check = checkFactOf(reading, verdictReached && settlement.settled && statusAttributable, authorship);
		return { changes, ...(check !== undefined ? { check } : {}) };
	};

	const settleStoppedOrCollectedShell = (
		id: string,
		command: string | undefined,
		cwdArg: string | undefined,
		storedResult: CallFactToolResultView,
	): CallFact => {
		// Re-reading a stored result neither runs its check again nor changes the tree a second time.
		const prior = collected.get(storedResult);
		if (prior)
			return {
				...prior,
				changes: { kind: "none" },
				...(prior.check ? { check: { ...prior.check, settled: false } } : {}),
			};
		const launched = backgroundedShells.get(id);
		backgroundedShells.delete(id);
		const fallbackArgs =
			command !== undefined && command.length > 0
				? { command, ...(cwdArg !== undefined ? { cwd: cwdArg } : {}) }
				: undefined;
		const reading = launched?.reading ?? (fallbackArgs !== undefined ? classify(ToolNames.Bash, fallbackArgs) : null);
		const startRevision = launched?.startRevision ?? currentRevision;
		const startMs = launched?.startMs ?? Date.now();
		const { outcome, echoed } = commandOutcomeOf(
			storedResult,
			storedResult.kind === "error" ? "error" : "ok",
			reading?.verdict === "check",
		);
		const { changes, check } =
			reading === null
				? { changes: { kind: "none" } as const, check: undefined }
				: settleExecutedReading(
						ToolNames.Bash,
						launched?.args ?? fallbackArgs,
						reading,
						outcome,
						echoed,
						startRevision,
						startMs,
						storedResult,
					);
		const fact: CallFact = {
			v: CALL_FACT_VERSION,
			delivery: "ran",
			outcome,
			...(launched?.toolCallId !== undefined ? { of: launched.toolCallId } : {}),
			revision: startRevision,
			revisionAfter: currentRevision,
			changes,
			...(check !== undefined ? { check: launched ? check : { ...check, settled: false } } : {}),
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
			const startMs = authors.beforeCall(tool, args, cwd);
			let beforeStats: Map<string, string | null> | undefined;
			if (NON_OPAQUE_WRITERS.has(tool) && typeof args?.path === "string" && args.path.length > 0) {
				const abs = path.resolve(cwd, args.path);
				beforeStats = new Map([[abs, pathStatFingerprint(abs)]]);
			}
			return {
				args,
				startRevision: currentRevision,
				startMs,
				...(beforeStats !== undefined ? { beforeStats } : {}),
			};
		},

		settle(token, input) {
			const startRevision = token?.startRevision ?? currentRevision;
			const startMs = token?.startMs ?? Date.now();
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
						startMs,
						args: input.args,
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
			const { changes, check } = settleExecutedReading(
				input.tool,
				input.args,
				reading,
				outcome,
				echoed,
				startRevision,
				startMs,
				input.result,
				token?.beforeStats,
			);
			return {
				v: CALL_FACT_VERSION,
				delivery: input.verdictOutcome === "blocked" ? "withheld" : "ran",
				outcome,
				revision: startRevision,
				...(currentRevision !== startRevision ? { revisionAfter: currentRevision } : {}),
				changes,
				...(check !== undefined ? { check } : {}),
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

		reset(initialRevision = 0, entries?: ReadonlyArray<unknown>) {
			currentRevision = Math.max(0, Math.floor(initialRevision));
			backgroundedShells.clear();
			collected = new WeakMap();
			cachedGitHelpers = undefined;
			cachedOutputTarget = undefined;
			cachedDeclared = undefined;
			if (entries !== undefined && entries.length > 0) {
				authors.seedFromEntries(entries, currentCwd());
			} else {
				authors.clear();
			}
		},
	};
}
