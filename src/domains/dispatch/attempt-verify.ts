// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { accessSync, existsSync, constants as fsConstants } from "node:fs";
import { delimiter, join, resolve as resolvePath } from "node:path";
import { callFactsIn } from "../../core/call-fact.js";
import {
	HOST_VERIFICATION_EVENT,
	REFUSED_PACKAGE_CHECK_PREFIX,
	type RunRefusedPackageCheck,
	type VerificationSlotState,
} from "../../core/host-verification.js";
import { withNodeFallback } from "../../core/js-toolchain.js";
import { sandboxAvailability } from "../../core/sandbox/availability.js";
import { hostVerificationSandbox } from "../../core/sandbox/host-verification-sandbox.js";
import { shellLikeArgv } from "../../core/shell-argv.js";
import { isTestFilePath } from "../../core/test-paths.js";
import { ToolNames } from "../../core/tool-names.js";
import type { TurnEndReview } from "../../core/turn-end.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { bindHostVerificationHypotheses } from "../claims/index.js";
import { mergeFlowRestrictions } from "../safety/index.js";
import { activeRunAborted } from "./active-run-state.js";
import { confinePackageCheck } from "./attempt-fold.js";
import type { FinalizingAttempt, GradedSettlement } from "./attempt-state.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import { attemptEventIdentity } from "./bundle-support.js";
import {
	addedUntrackedPaths,
	changedCheckoutDiff,
	changedCheckoutPaths,
	snapshotCheckoutSince,
} from "./checkout-changes.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import {
	compareHostVerificationBase,
	hostVerificationRejection,
	runHostVerification,
	verificationBase,
} from "./host-verification.js";
import { checkedTree } from "./host-verification-memo.js";
import { failsTheSameOnBase, unavailableHostChecks } from "./host-verification-note.js";
import { nodeFileHasPass } from "./host-verification-replay.js";
import { runResolvedCheck } from "./host-verification-runner.js";
import { comparableTestTree, nodeTestCommand, type ResolvedCheck } from "./host-verification-scope.js";
import { DISPATCH_INTENT_VERIFICATION_CAP } from "./intent.js";
import {
	boundedCheck,
	compromisedCause,
	mergeGateVerdict,
	preservesPartialResult,
	removedTestCases,
	requestedCheckCommand,
	taskRequestsTestRemoval,
} from "./merge-gate.js";
import { receiptAssurance } from "./run-settlement.js";
import type { RunHostVerification, RunHostVerificationCheck } from "./types.js";
import { cloneValidationGrounding } from "./validation-grounding.js";
import type { VerificationSlotEvents } from "./verification-slot.js";
import { refreshTaskWorktreeIndex, taskWorktreeBaseDiff } from "./worktree/task-worktree.js";
import { taskWorktreeHoldsWork } from "./worktree/task-worktree-claims.js";
import { hasSharedWorktreeVenv } from "./worktree/task-worktree-dependencies.js";

function executableAvailableForCheck(argv: ReadonlyArray<string>, cwd: string, env: NodeJS.ProcessEnv): boolean {
	const bin = argv[0] ?? "";
	const found = (env.PATH ?? "").split(delimiter).some((dir) => {
		if (!dir) return false;
		try {
			accessSync(join(dir, bin), fsConstants.X_OK);
			return true;
		} catch {
			return false;
		}
	});
	return found && ((bin !== "node" && bin !== "tsx") || existsSync(resolvePath(cwd, argv[1] ?? "")));
}

async function runRefusedPackageChecks(
	rt: DispatchRuntime,
	attempt: FinalizingAttempt,
	existing: RunHostVerification | undefined,
	skipHostChecks: boolean,
	input: Partial<
		Pick<Parameters<typeof runResolvedCheck>[0], "slot" | "env" | "shellSandbox" | "onDiagnostic" | "signal">
	>,
): Promise<{
	hostVerification: RunHostVerification | undefined;
	refusedPackageChecks: RunRefusedPackageCheck[];
	ranResolvedChecks: ResolvedCheck[];
}> {
	const { activeRun, envelope, refusedPackageChecks: candidates, req } = attempt;
	const baseCwd = req.taskWorktree?.path ?? req.candidateWorktree?.path ?? attempt.lifecycle.cwd;
	const sandbox = input.shellSandbox;
	const earlyReason = skipHostChecks
		? "host_checks_skipped"
		: activeRunAborted(activeRun.state)
			? "aborted"
			: sandbox === undefined
				? "no_sandbox"
				: null;
	const recorded: RunRefusedPackageCheck[] = candidates.map((c) => ({
		command: c.command,
		status: "unattended",
		reason: c.eligible ? (earlyReason ?? "aborted") : (c.ineligibleReason ?? "ineligible"),
		...(c.overflowCount !== undefined ? { overflowCount: c.overflowCount } : {}),
	}));
	const mark = (idx: number, status: RunRefusedPackageCheck["status"], reason?: string) => {
		recorded[idx] = { command: candidates[idx]?.command ?? "", status, ...(reason ? { reason } : {}) };
	};
	const finish = (hv: RunHostVerification | undefined = existing, ranResolvedChecks: ResolvedCheck[] = []) => ({
		hostVerification: hv,
		refusedPackageChecks: recorded,
		ranResolvedChecks,
	});
	if (earlyReason !== null || sandbox === undefined) return finish();
	// Re-check confinement before showing the card so any TOCTOU swap during the worker run is never offered.
	const cardEntries: Array<{ idx: number; command: string; argv: string[]; targetPath: string; rawCwd?: string }> = [];
	for (const [idx, c] of candidates.entries()) {
		if (!c.eligible) continue;
		if (!confinePackageCheck(baseCwd, c.eligible.rawCwd, c.eligible.targetPath))
			mark(idx, "unattended", "outside_worktree");
		else cardEntries.push({ idx, command: c.command, ...c.eligible });
	}
	if (cardEntries.length === 0) return finish();
	const ans = await rt.grants.askRefusedCheck(activeRun, {
		agentId: req.agentId,
		runId: envelope.id,
		commands: cardEntries.map((e) => e.command),
		cwd: baseCwd,
		...(req.taskWorktree ? { branch: req.taskWorktree.branch } : {}),
	});
	if (ans?.choice !== "run") {
		const status = ans === null ? "unattended" : "skipped";
		for (const e of cardEntries) mark(e.idx, status, ans === null ? "card_not_shown" : undefined);
		return finish();
	}
	const ran: RunHostVerificationCheck[] = [];
	const ranResolvedChecks: ResolvedCheck[] = [];
	const env = withNodeFallback(input.env ?? process.env);
	for (const [i, entry] of cardEntries.entries()) {
		if (activeRunAborted(activeRun.state)) {
			mark(entry.idx, "unattended", "aborted");
			continue;
		}
		// Re-canonicalize cwd and target immediately before spawning to block TOCTOU symlink swaps (79).
		const confined = confinePackageCheck(baseCwd, entry.rawCwd, entry.targetPath);
		if (!confined) {
			mark(entry.idx, "unattended", "outside_worktree");
			continue;
		}
		if (!executableAvailableForCheck(entry.argv, confined.cwd, env)) {
			mark(entry.idx, "unattended", "executable_unavailable");
			continue;
		}
		const resolvedCheck: ResolvedCheck = {
			check: `${REFUSED_PACKAGE_CHECK_PREFIX}${i + 1}`,
			argv: entry.argv,
			cwd: confined.cwd,
			timeoutMs: 120_000,
			kind: "command",
		};
		const { check } = await runResolvedCheck({
			...input,
			runId: envelope.id,
			index: (req.resolvedVerification?.length ?? 0) + i,
			resolvedCheck,
			stateDir: pancodeStateDir(),
			env,
			taskWorktree: (req.taskWorktree ?? req.candidateWorktree) !== undefined,
			shellSandbox: sandbox,
		});
		// Aborted, unexecuted or stale checks stay unrun and never reject the run.
		if (activeRunAborted(activeRun.state)) mark(entry.idx, "unattended", "aborted");
		else if (check.notRun !== undefined) mark(entry.idx, "unattended", "not_run");
		else {
			ran.push(check);
			ranResolvedChecks.push(resolvedCheck);
			mark(entry.idx, "run");
		}
	}
	if (ran.length === 0) return finish();
	// Append-only: a refused package check may reject on failure, never upgrade an undeclared run to verified.
	const status: RunHostVerification["status"] = ran.some((c) => c.exitCode !== 0)
		? "rejected"
		: (existing?.status ?? "skipped");
	return finish({ ...(existing ?? {}), status, checks: [...(existing?.checks ?? []), ...ran] }, ranResolvedChecks);
}

interface WorkerTestInvocation {
	argv: string[];
	runner: "node" | "python";
	files?: string[];
}

interface WorkerTestRun extends WorkerTestInvocation {
	command: string;
	reds: string[];
	requests: string[];
	filesToProve: WorkerTestRun[];
	proof?: { fingerprint: string; baseline: boolean };
}

/** Only replay plain test invocations with stable, named failure output. No wrappers, fail-fast or plugin flags (#77). */
function workerTestArgv(command: string): WorkerTestInvocation | null {
	// Workers often switch pytest's cache off; both host runs get a private one, so the flag changes nothing here.
	const cleaned = command.replace(/ -p no:cacheprovider(?= |$)/gu, "");
	const argv = shellLikeArgv(cleaned, { rejectComments: true });
	if (argv instanceof Error) return null;
	if (nodeTestCommand(argv)) return cleaned === command ? { argv, runner: "node" } : null;
	// A file selection is never an alias for the suite. Only worker reruns can opt into this narrower command.
	const [program, verb, script, separator] = argv;
	const start =
		program === "node" && verb === "--test"
			? 2
			: program === "npm" && verb === "test" && script === "--"
				? 3
				: program === "npm" && verb === "run" && script === "test" && separator === "--"
					? 4
					: null;
	if (start !== null) {
		const files = argv.slice(start);
		if (
			cleaned !== command ||
			!files.length ||
			!files.every(
				(file) =>
					/^(?:\.\/)?(?:[\w@][\w.@-]*\/)*[\w@][\w.@-]*\.[cm]?[jt]s$/u.test(file) &&
					!file.split("/").includes("node_modules"),
			)
		)
			return null;
		return { argv, runner: "node", files };
	}
	const moduleFlag = argv[1] === "-B" ? 2 : 1;
	const module = /^python3?$/u.test(argv[0] ?? "") && argv[moduleFlag] === "-m";
	const [runner, ...args] = module ? argv.slice(moduleFlag + 1) : argv;
	if (cleaned !== command && runner !== "pytest") return null;
	if (runner !== "pytest" && !(runner === "unittest" && module)) return null;
	if (args.some((arg) => !/^(?:-[qv]|discover|[\w.][\w./-]*\.py)$/u.test(arg) || arg.split("/").includes("..")))
		return null;
	// Both host runs get fresh private scratch. Neither should depend on (or update) a previous pytest cache.
	return { argv: runner === "pytest" ? [...argv, "-o", "cache_dir=/tmp/pytest-cache"] : argv, runner: "python" };
}

/** One host execution per command, whether requested, reported red, or observed red under several receipt keys. */
export async function confirmWorkerChecks(
	rt: DispatchRuntime,
	attempt: FinalizingAttempt,
	failures: ReadonlyMap<string, string>,
	requested: readonly string[],
) {
	const baselineFailures = new Map<string, string>();
	const answered = new Set<string>();
	const result = { baselineFailures, answered };
	if (failures.size === 0 && !requested.length) return result;
	const { lifecycle, req, checkoutBaseline, envelope, remoteReturn, remoteImport } = attempt;
	if (lifecycle.runtimeKind !== "http" || req.expect === "red" || lifecycle.readOnly || req.council) return result;
	// Independent SSH trees are judged only after import into the local task checkout, never on a partial return.
	if (remoteReturn && (!remoteImport || remoteImport.unaccountedWork || remoteImport.applyPhase === "held"))
		return result;
	const worktree = verificationBase(req, checkoutBaseline);
	if (!worktree || sandboxAvailability().backend !== "bwrap") return result;
	const tests = new Map<string, WorkerTestRun>();
	const schedule = (invocation: WorkerTestInvocation, command: string): WorkerTestRun | null => {
		const key = JSON.stringify(invocation.argv);
		const prior = tests.get(key);
		if (prior) return prior;
		if (rt.core.safety.evaluate({ tool: ToolNames.Bash, args: { command } }).kind !== "allow") return null;
		let argv = invocation.argv;
		if (invocation.files?.length === 1) {
			// TAP frames test stdout as comments, unlike spec. The host fixes this reporter after validating
			// the worker's flag-free selection, and admits the exact invocation used on both trees.
			argv = [...argv.slice(0, -1), "--test-reporter=tap", ...invocation.files];
			if (rt.core.safety.evaluate({ tool: ToolNames.Bash, args: { command: argv.join(" ") } }).kind !== "allow")
				return null;
		}
		const test: WorkerTestRun = { ...invocation, argv, command, reds: [], requests: [], filesToProve: [] };
		tests.set(key, test);
		return test;
	};
	const add = (name: string, command: string, kind: "reds" | "requests") => {
		const invocation = workerTestArgv(command);
		if (!invocation) return;
		// Verify's receipt also has the unqualified check id. Never index a file-only red by that wider key.
		if (invocation.files && kind === "reds" && name !== command) return;
		const { files, argv } = invocation;
		if (files && files.length > DISPATCH_INTENT_VERIFICATION_CAP) return;
		const test = schedule(invocation, command);
		if (!test) return;
		// The combined invocation must stand, but spec/TAP totals do not say which file passed. Require
		// separate evidence per file, sharing it with any other request for that exact selection.
		if (files && files.length > 1 && !test.filesToProve.length) {
			const prefix = argv.slice(0, -files.length);
			const selections: WorkerTestRun[] = [];
			for (const file of new Set(files)) {
				const selected = [...prefix, file];
				const single = schedule({ argv: selected, runner: "node", files: [file] }, selected.join(" "));
				if (!single) return;
				selections.push(single);
			}
			test.filesToProve = selections;
		}
		test[kind].push(name);
	};
	for (const [name, command] of failures) add(name, command, "reds");
	for (const name of requested) {
		const command = requestedCheckCommand(name, lifecycle.cwd);
		if (command) add(name, command, "requests");
	}
	if (!tests.size) return result;
	const { cwd } = lifecycle;
	const sandbox = hostVerificationSandbox(lifecycle.settings, worktree);
	if (!sandbox) return result;
	if (!comparableTestTree(worktree)) return result;
	const { signal } = rt.control.cancellationFor(rt.control.controlRootOf(envelope.id));
	// The network stays as declared checks have it. The base replay is always offline, so a test that needs the network
	// differs there and stays red; offline on both sides, one connection error would hide what the change broke.
	const shellSandbox = {
		...sandbox,
		readOnly: true as const,
		writableRoots: [],
	};
	let index = 0;
	for (const test of tests.values()) {
		const { argv, runner, files } = test;
		if (signal.aborted) break;
		const resolvedCheck: ResolvedCheck = {
			check: `worker-red-${index + 1}`,
			argv,
			cwd,
			timeoutMs: 120_000,
			kind: "command",
		};
		try {
			const { check, completeOutput } = await runResolvedCheck({
				runId: envelope.id,
				index: index++,
				resolvedCheck,
				stateDir: pancodeStateDir(),
				env: process.env,
				signal,
				shellSandbox,
				...(files ? { testSelection: { files, worktree } } : {}),
			});
			if (completeOutput === undefined || check.notRun || !check.tree || signal.aborted) continue;
			if (files?.length === 1 && !nodeFileHasPass(completeOutput, files[0] as string)) continue;
			if (check.exitCode === 0) {
				if (!/^(?:#|ℹ) tests 0\s*$/mu.test(completeOutput))
					test.proof = { fingerprint: check.tree.fingerprint, baseline: false };
				continue;
			}
			await compareHostVerificationBase({
				verification: { status: "rejected", checks: [check] },
				testOutputs: new Map([[check.check, { runner, output: completeOutput }]]),
				request: { ...req, resolvedVerification: [resolvedCheck] },
				checkoutBaseline,
				...(sandbox.homeReads ? { homeReads: sandbox.homeReads } : {}),
				signal,
			});
			if (!signal.aborted && failsTheSameOnBase(check) && check.tree.fingerprint === checkedTree(cwd)?.tree.fingerprint) {
				test.proof = { fingerprint: check.tree.fingerprint, baseline: true };
			}
		} catch (error) {
			reportDispatchDiagnostic(`compare worker check for ${envelope.id}`, error);
		}
	}
	for (const { command, proof, filesToProve, reds, requests } of tests.values()) {
		if (!proof || (!reds.length && !requests.length)) continue;
		if (filesToProve.some((test) => test.proof?.fingerprint !== proof.fingerprint)) continue;
		if (proof.baseline) {
			for (const name of reds) baselineFailures.set(name, command);
			if (!reds.length) baselineFailures.set(command, command);
		}
		for (const name of requests) answered.add(name);
	}
	return result;
}

export async function verifyAttemptOnHost(rt: DispatchRuntime, attempt: FinalizingAttempt, settling: GradedSettlement) {
	const { context } = rt;
	const { checkoutBaseline, envelope, lifecycle, req, settlement } = attempt;
	const {
		appliedResultContract,
		graded,
		regrade,
		detailNotes,
		finalText,
		gradeContract,
		gradeFacts,
		observedRunEffects,
		sealedResultContractFact,
		validationGrounding,
	} = settling;
	if (req.taskWorktree !== undefined) await refreshTaskWorktreeIndex(req.taskWorktree);

	// Skip host verification for council seats and for read-only non-reviewer/non-verifier workers
	// that changed no files in the checkout. Reviewers' and verifiers' declared checks still run.
	const checkoutBefore = lifecycle.runtimeKind === "subprocess" ? checkoutBaseline : null;
	const checkoutAfter = checkoutBaseline === null ? null : await snapshotCheckoutSince(checkoutBaseline, lifecycle.cwd);
	const checkoutDelta =
		checkoutBaseline !== null && checkoutAfter !== null && checkoutAfter.root === checkoutBaseline.root
			? changedCheckoutPaths(checkoutBaseline, checkoutAfter)
			: null;
	const observedNoCheckoutChanges = checkoutDelta?.length === 0;
	// A structured handback may have no assistant text for the finish window, and a subprocess has no tool
	// trail. Only reject a contradictory done when the host can also account for the absence of work (#83).
	const work = gradeFacts.work;
	if (settling.reportsNoTask && work?.completion?.state === "done" && graded.outcome === "succeeded") {
		work.noTaskAndNoChange =
			req.taskWorktree !== undefined
				? !taskWorktreeHoldsWork(req.taskWorktree)
				: checkoutBaseline !== null
					? observedNoCheckoutChanges
					: gradeContract.toolLaneObserved && !observedRunEffects.mutationObserved;
		regrade();
	}
	const isReviewOrVerificationRole =
		req.executionRole === "reviewer" ||
		req.executionRole === "checker" ||
		lifecycle.capabilityClass === "verification" ||
		req.resultContractOverride?.kind === "review-verdict";
	const unchangedReader =
		lifecycle.readOnly && !isReviewOrVerificationRole && (checkoutBaseline === null || observedNoCheckoutChanges);
	// Internal batches can assign a declared check to a scout. A retry's internal origin must not opt it in.
	const internalCheck = (req.rootRequestOrigin ?? lifecycle.requestOrigin) === "internal" && req.readOnly !== true;
	const runHostChecks =
		req.council === undefined && (req.resolvedVerification?.length ?? 0) > 0 && (!unchangedReader || internalCheck);
	const skipHostChecks = req.council !== undefined || unchangedReader;
	const hostVerificationSandboxPolicy =
		runHostChecks || (!skipHostChecks && attempt.refusedPackageChecks.length > 0)
			? hostVerificationSandbox(lifecycle.settings, req.taskWorktree ?? req.candidateWorktree ?? lifecycle.cwd)
			: undefined;
	// The worker has ended, so the card's phase is the run's own: a check queued behind the machine's one
	// verification slot says so instead of reading as a worker waiting for its model.
	let hostVerificationPhase: VerificationSlotState | null = null;
	const publishHostVerificationPhase = (message: VerificationSlotState): void => {
		if (hostVerificationPhase === message) return;
		hostVerificationPhase = message;
		context.bus.emit("run.progressed", {
			...attemptEventIdentity(envelope.id, req, lifecycle),
			event: { type: HOST_VERIFICATION_EVENT, message },
		});
	};
	const hostVerificationSlot: VerificationSlotEvents = {
		onWaiting: () => publishHostVerificationPhase("waiting for a verification slot"),
		onTaken: () => publishHostVerificationPhase("running host checks"),
		onUnavailable: (error) => reportDispatchDiagnostic(`take the verification slot for ${envelope.id}`, error),
	};
	const verificationWorktree = req.taskWorktree ?? req.candidateWorktree;
	const sharedVenv =
		hostVerificationSandboxPolicy !== undefined &&
		verificationWorktree !== undefined &&
		hasSharedWorktreeVenv(verificationWorktree);
	const { signal } = rt.control.cancellationFor(rt.control.controlRootOf(envelope.id));
	let request = req;
	if (!runHostChecks && req.resolvedVerification !== undefined) {
		const { resolvedVerification: _skippedChecks, ...withoutChecks } = req;
		request = withoutChecks;
	}
	const hostVerificationInput = {
		runId: envelope.id,
		signal,
		request,
		workerSuccessful: graded.outcome === "succeeded",
		...(hostVerificationSandboxPolicy !== undefined ? { shellSandbox: hostVerificationSandboxPolicy } : {}),
		...(sharedVenv ? { env: { ...process.env, UV_OFFLINE: "1", UV_NO_SYNC: "1" } } : {}),
		onDiagnostic: (error: unknown) => reportDispatchDiagnostic(`write host verification memo for ${envelope.id}`, error),
		slot: hostVerificationSlot,
	};
	// The hypotheses each declared check tests are bound now, before any of them starts (#406): a check-start
	// record per bound check enters the project's log, so a slate that lands while they run is not credited.
	let hypothesisBindings: ReadonlyMap<string, ReadonlyArray<string>> | undefined;
	if (runHostChecks) {
		try {
			hypothesisBindings = await bindHostVerificationHypotheses(
				req.taskWorktree?.root ?? lifecycle.cwd,
				envelope.id,
				(req.resolvedVerification ?? []).map((check) => check.check),
			);
		} catch (error) {
			reportDispatchDiagnostic(`bind hypotheses for ${envelope.id}`, error);
		}
	}
	// This await is the batch barrier. It already sits before
	// buildReceiptDraft below, which is why batch settlement needs no
	// receipt restructuring: every member parks here with its outcome
	// resolved and nothing sealed.
	let hostVerification: RunHostVerification | undefined;
	if (settlement !== undefined) hostVerification = await settlement.arrive(hostVerificationInput);
	else if (runHostChecks) hostVerification = await runHostVerification(hostVerificationInput);
	let refusedPackageChecks: RunRefusedPackageCheck[] = [];
	if (attempt.refusedPackageChecks.length > 0) {
		const refused = await runRefusedPackageChecks(rt, attempt, hostVerification, skipHostChecks, hostVerificationInput);
		hostVerification = refused.hostVerification;
		refusedPackageChecks = refused.refusedPackageChecks;
		if (refused.ranResolvedChecks.length > 0)
			request = {
				...request,
				resolvedVerification: [...(request.resolvedVerification ?? []), ...refused.ranResolvedChecks],
			};
	}
	if (hostVerification !== undefined) {
		await compareHostVerificationBase({
			verification: hostVerification,
			checkoutBaseline,
			signal,
			request,
			slot: hostVerificationSlot,
			...(hostVerificationSandboxPolicy?.homeReads !== undefined
				? { homeReads: hostVerificationSandboxPolicy.homeReads }
				: {}),
		});
	}
	// Refused attempts often leave their probe script behind; the operator learns of it here, not by accident.
	const strayFiles =
		attempt.refusalLimit !== null && checkoutBaseline !== null && checkoutAfter !== null
			? addedUntrackedPaths(checkoutBaseline, checkoutAfter)
			: [];
	const strayNote =
		strayFiles.length > 0
			? `untracked files this run left in the checkout: ${strayFiles.slice(0, 5).join(", ")}${strayFiles.length > 5 ? `, and ${strayFiles.length - 5} more` : ""}`
			: null;
	const hostRejection = hostVerificationRejection(hostVerification);
	const workerSucceeded = graded.outcome === "succeeded";
	gradeFacts.host = {
		rejection: hostRejection === null ? null : { code: hostRejection.outcomeCode, detail: hostRejection.detail },
	};
	regrade();
	detailNotes.push(...unavailableHostChecks(hostVerification?.checks));
	// A run in the current tree has no merge to withhold, so a change that
	// deletes existing test cases fails the run instead; the edits stay for
	// the operator to judge (flywheel F-D1). A task that asks for the removal is exempt.
	if (checkoutBefore !== null && graded.outcome === "succeeded" && !taskRequestsTestRemoval(req.task)) {
		gradeFacts.removedTests = removedTestCases(
			await changedCheckoutDiff(checkoutBefore, checkoutAfter, (path) => isTestFilePath(path) || path.endsWith(".rs")),
		);
		regrade();
	}
	if (strayNote !== null) {
		detailNotes.push(strayNote);
		attempt.failureMessage = [attempt.failureMessage, strayNote].filter(Boolean).join("; ");
	}
	const { baselineFailures } = observedRunEffects;
	if (baselineFailures?.size)
		detailNotes.push(
			`already failing before the change: ${[...new Set(baselineFailures.values())].map(boundedCheck).join("; ")}`,
		);
	// The detail the operator reads so far: the graded words, then the notes beside them.
	const notedDetail = (): string | null => [graded.detail, ...detailNotes].filter(Boolean).join("; ") || null;
	// Assurance is the one value the merge gate, the exit code and a parent's finish contract read (4.8).
	const verificationFacts = attempt.workerVerification(baselineFailures, hostVerification);
	const { checks, typedValidations, verification } = verificationFacts;
	const receiptGrounding = validationGrounding === null ? null : cloneValidationGrounding(validationGrounding);
	const assuranceQuality = { typedValidations, resultContract: sealedResultContractFact };
	const assurance = receiptAssurance({
		quality: assuranceQuality,
		validationGrounding: receiptGrounding,
		...(hostVerification !== undefined ? { hostVerification } : {}),
		verification,
	});
	// What lowered it, in the merge gate's words: the checks this run executed that failed on its final tree.
	const failedChecks = assuranceQuality.typedValidations
		.filter((fact) => !fact.passed)
		.map((fact) => fact.sourceId.replace(/^[\w-]+:/u, ""));
	let doubtReview: TurnEndReview | undefined;
	const reviewDoubt = rt.options?.workerAskJudge?.seat()?.reviewDoubt;
	if (
		gradeContract.role === "builder" &&
		graded.outcome === "succeeded" &&
		checks.allPassingSelfWritten &&
		hostVerification?.status !== "verified" &&
		failedChecks.length === 0
	) {
		const facts = [...callFactsIn(attempt.finishContractEntries)].flatMap((f) =>
			f.check ? [`${f.check.name}: ${f.outcome}`] : [],
		);
		if (checks.doubt) facts.unshift(checks.doubt);
		doubtReview = await reviewDoubt?.({
			runId: envelope.id,
			cwd: verificationWorktree?.path ?? lifecycle.cwd,
			request: req.task,
			claim: finalText ?? "",
			facts,
			changedPaths: [...observedRunEffects.mutatedPaths, ...checks.files],
			author: { connection: attempt.admission.connectionId, model: attempt.admission.wireModelId },
			inheritedFlow: mergeFlowRestrictions(attempt.spec.flowRestrictions, attempt.trustedFlow),
			signal,
		});
		doubtReview ??= { id: envelope.id, status: "unavailable" };
		if (doubtReview.status !== "passed" && doubtReview.status !== "failed")
			detailNotes.push(`nobody read it (${doubtReview.status})`);
	}
	const reviewFailed = doubtReview?.status === "failed";
	// A test-first step's red is its deliverable, but only a failure the host observed; a claim alone is not red.
	const expectedRed = req.expect === "red" && assurance === "compromised" && failedChecks.length > 0;
	const assuranceFact = reviewFailed
		? { value: "compromised" as const, cause: "self-written-check review failed" }
		: {
				value: assurance,
				...compromisedCause(
					appliedResultContract,
					finalText,
					failedChecks,
					observedRunEffects.notRunChecks,
					observedRunEffects.checkOutcomes,
					baselineFailures,
				),
				...(expectedRed ? { expectedRed: true } : {}),
			};
	// A worker whose own report lists a failing check does not land on the
	// operator's branch unless host verification passed. With no declared
	// check the merge used to rest on the exit status alone, and a Git
	// Master's `npm test: exit 1` commit merged onto main (flywheel s5r2).
	// The tree is still committed to its preserved branch, so a failure the
	// operator knows was already there costs one merge command.
	// A worktree that holds nothing has no merge to withhold. Gating it failed a read-only run over a
	// "no check needed" line in the worker's report and left an empty branch behind; without the gate it
	// takes the ordinary applied path, which removes the worktree and its branch.
	const mergeGateInput =
		!reviewFailed &&
		req.taskWorktree !== undefined &&
		(req.apply ?? "merge") === "merge" &&
		graded.outcome === "succeeded" &&
		taskWorktreeHoldsWork(req.taskWorktree)
			? {
					assurance,
					failedChecks,
					notRunChecks: observedRunEffects.notRunChecks,
					checkOutcomes: observedRunEffects.checkOutcomes,
					...(baselineFailures ? { baselineFailures } : {}),
					...(settling.answeredChecks ? { answeredChecks: settling.answeredChecks } : {}),
					...(hostVerification !== undefined ? { hostVerification } : {}),
					...(expectedRed ? { expectedRed: true } : {}),
					contract: appliedResultContract,
					output: finalText,
					branch: req.taskWorktree.branch,
					// Removal the task asked for is what was asked (flywheel F-D1).
					removedTests: taskRequestsTestRemoval(req.task)
						? []
						: removedTestCases(taskWorktreeBaseDiff(req.taskWorktree) ?? ""),
				}
			: null;
	const withheldVerdict = mergeGateInput === null ? null : mergeGateVerdict(mergeGateInput);
	// One grade (4.8): a builder whose assurance is compromised is not delivered. A merge-mode branch with work is
	// held by the merge gate, which reads the same assurance, and graded with its landing below.
	if (mergeGateInput === null) {
		gradeFacts.assurance = assuranceFact;
		regrade();
	}
	// Its branch is kept like any failed verification, committed for the operator's one land command.
	const assuranceHeld = req.taskWorktree !== undefined && graded.outcomeCode === "assurance_compromised";
	// Any worktree run whose worker finished cleanly but failed host verification or post-worker grading
	// commits its edits onto its preserved branch (whether apply is merge or preserve) so every
	// finished worktree worker hands back one committed shape (#94).
	const failedVerification = req.taskWorktree !== undefined && workerSucceeded && graded.outcome !== "succeeded";
	// A worker stopped at its tool-call cap, or one that reported it did not
	// finish, commits what it changed on its preserved branch as a partial
	// result: never merged, never dropped.
	const cappedPartial =
		!workerSucceeded && preservesPartialResult(graded.outcomeCode, req.taskWorktree !== undefined, graded.outcome);

	return {
		hypothesisBindings,
		verificationFacts,
		receiptGrounding,
		hostVerification,
		refusedPackageChecks,
		checkoutDelta,
		notedDetail,
		assurance: assuranceFact.value,
		assuranceFact,
		mergeGateInput,
		withheldVerdict,
		assuranceHeld,
		failedVerification,
		cappedPartial,
		doubtReview,
	};
}
