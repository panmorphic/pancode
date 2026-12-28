// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { tmpdir } from "node:os";
import path from "node:path";
import { type CallFact, isCallFact } from "../../core/call-fact.js";
import type { ObservedProof } from "../../core/hoare.js";
import { gitExecFileAsync, gitExecFileSync } from "../../core/internal-git-run.js";
import { judgeByText, resolveOperand } from "../../core/path-canonical.js";
import { isSameOrDescendant } from "../../core/path-containment.js";
import { pancodeProjectRoot, projectLookupDirs } from "../../core/project-root.js";
import { ToolNames } from "../../core/tool-names.js";
import { effectiveToolCall, gatewayChainReceipts } from "../../core/tool-surface.js";
import { effectiveScratchRoots } from "../../lib/scratch-roots/scratch-roots.js";
import { shellExitSpeaksForCommand } from "../../tools/shell-exit-scope.js";
import { captureProofSnapshot, readObservedProof } from "../../tools/verify/proof.js";
import { isVerifyListing } from "../../tools/verify/surface.js";
import { toolBaseActionClass } from "./action-classifier.js";
import { createCallFactProducer } from "./call-fact-producer.js";
import { type CheckOutputReader, classifyCall, validationCommandOf } from "./check-classifier.js";
import { shellStatusMasked } from "./check-command-shape.js";
import { extractCommandDeleteTargets, extractCommandWriteTargets } from "./command-path-walks.js";
import { type CommandStepReading, readCommand, stepsOf } from "./command-reading.js";
import { declaredVerifierCommands } from "./declared-checks.js";
import type { SessionVerifier } from "./finish-contract.js";
import { asRecord, pairChainStepFacts } from "./finish-entries.js";
import { statSync } from "./judged-files.js";
import { createFactFold } from "./observed-checks.js";
import { detectAllValidationCommands, toolMutationPaths } from "./protected-artifacts.js";
import { COMPOUND_COMMAND_WORDS } from "./shell-command-verdict.js";

/** Observed workspace effects folded live over host-authored CallFacts through {@link createFactFold}. */
export interface RunEffects {
	proofs: ReadonlyMap<string, ObservedProof>;
	mutatedPaths: ReadonlySet<string>;
	failedMutationPaths: ReadonlySet<string>;
	readPaths: ReadonlySet<string>;
	validationCommands: ReadonlySet<string>;
	validationOutcomes: ReadonlyMap<string, boolean>;
	checkOutcomes: ReadonlyMap<string, boolean>;
	notRunChecks: ReadonlySet<string>;
	failedBashChecks?: ReadonlyMap<string, string>;
	baselineFailures?: ReadonlyMap<string, string>;
	mutationObserved: boolean;
	checksAllBlocked?: boolean;
	verificationCommands: ReadonlySet<string>;
	unattributableVerificationCommands: ReadonlySet<string>;
	writeRecordComplete: boolean;
	writeRecordDowngrades: ReadonlyArray<WriteRecordDowngrade>;
	executedShellCommands?: ReadonlyArray<string>;
	unclassifiedAfterLastCheck?: ReadonlyArray<string>;
	unclassifiedFailed?: ReadonlyArray<string>;
	failedWrites?: ReadonlyArray<string>;
}

interface WriteRecordDowngrade {
	reason: "opaque_tool_ran";
	tool: string;
	toolCallId: string;
}

export interface CheckFreshness {
	mutationObserved: boolean;
	verifyCalls: ReadonlySet<string>;
	tools: ReadonlySet<string>;
	verifyRuns: ReadonlyArray<{ check: string; command: string }>;
	verificationCommands: ReadonlySet<string>;
	staleVerifyRuns?: ReadonlyArray<{ check: string; command: string; editedAfter: ReadonlyArray<string> }>;
	staleVerificationCommands?: ReadonlyArray<{ command: string; editedAfter: ReadonlyArray<string> }>;
	passRetired?: boolean;
}

interface RunEffectsRecorderOptions {
	onWriteRecordDowngraded?(downgrade: WriteRecordDowngrade): void;
	env?: NodeJS.ProcessEnv;
	scratchRoots?: ReadonlyArray<string>;
	sessionVerifiers?: ReadonlyArray<SessionVerifier>;
	onWorkspaceChange?(toolCallId: string): void;
	gitHelpers?: boolean;
}

export interface RunEffectsRecorder {
	started(toolCallId: string): boolean;
	start(toolCallId: string, toolName: string, args: Record<string, unknown> | undefined): void;
	finish(toolCallId: string, failed: boolean, result?: unknown, fact?: CallFact): void;
	checkOutcome(toolCallId: string, outcome: "ok" | "error" | "blocked", unresolved?: boolean, fact?: CallFact): void;
	snapshot(): RunEffects;
	checkFreshness(): CheckFreshness;
	readonly gitHelpers: boolean;
}

const READ_PATH_TOOLS: ReadonlySet<string> = new Set([
	ToolNames.Read,
	ToolNames.Grep,
	ToolNames.Find,
	ToolNames.Ls,
	ToolNames.CodeNav,
]);
const ENUMERABLE_CLASSES: ReadonlySet<string> = new Set(["read", "write"]);
const GIT_HELPER_ARGV = [
	"config",
	"--get-regexp",
	"^(core\\.fsmonitor|diff\\.external|diff\\..+\\.(command|textconv))$",
];
const GIT_BOOL = /^(?:true|false|yes|no|on|off|1|0|)$/iu;
const ERREXIT_ABORTING: ReadonlySet<string> = new Set(["exit", "return", "exec", "trap", "eval", "source", "."]);

const isOpaqueTool = (tool: string, args: Record<string, unknown> | undefined) =>
	!(tool === ToolNames.Verify && isVerifyListing(args ?? {})) && !ENUMERABLE_CLASSES.has(toolBaseActionClass(tool));

function readToolTargetPath(tool: string, args: Record<string, unknown> | undefined, cwd: string): string | null {
	if (!READ_PATH_TOOLS.has(tool) || !args) return null;
	const raw = [args.path, args.file_path, args.file].find((v): v is string => typeof v === "string")?.trim() ?? "";
	if (!raw) return null;
	const resolved = path.resolve(cwd, raw);
	return isSameOrDescendant(resolved, cwd) ? path.relative(cwd, resolved) || "." : resolved;
}

function pathStatFingerprint(target: string): string | null {
	try {
		const s = judgeByText(() => statSync(target));
		return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}`;
	} catch {
		return null;
	}
}

function parseGitHelpers(listing: string): boolean {
	const map = new Map<string, string>();
	for (const line of listing.split("\n")) {
		if (!line) continue;
		const i = line.indexOf(" ");
		map.set(i === -1 ? line : line.slice(0, i), i === -1 ? "true" : line.slice(i + 1));
	}
	return [...map].some(([k, v]) => (k === "core.fsmonitor" ? !GIT_BOOL.test(v) : v.length > 0));
}

const isNoGitMatch = (err: unknown) => {
	const e = err as { code?: unknown; status?: unknown };
	return e.code === "ENOENT" || e.code === 1 || e.status === 1;
};

export function gitRunsConfiguredHelpers(cwd: string, env: NodeJS.ProcessEnv = process.env): boolean {
	try {
		return parseGitHelpers(
			gitExecFileSync(GIT_HELPER_ARGV, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }),
		);
	} catch (err) {
		return !isNoGitMatch(err);
	}
}

export async function gitRunsConfiguredHelpersAsync(
	cwd: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
	try {
		return parseGitHelpers(
			(await gitExecFileAsync(GIT_HELPER_ARGV, { cwd, env, encoding: "utf8", timeout: 5000 })).stdout,
		);
	} catch (err) {
		return !isNoGitMatch(err);
	}
}

/** Where a check's output lands (x4-2): shared by the CallFact producer and workspace progress checks. */
export function checkOutputReader(
	cwd: string,
	env: NodeJS.ProcessEnv = process.env,
	configuredScratchRoots: ReadonlyArray<string> = [],
	gitAnswers = new Map<string, boolean>(),
	startedAt?: number,
): CheckOutputReader & { outsideOrScratch(base: string, countExternal?: boolean): (target: string) => boolean } {
	const git = (args: string[], target: string, answer: (status: number | null) => boolean): boolean => {
		const key = `${args[0]}\0${target}`;
		let known = gitAnswers.get(key);
		if (known === undefined) {
			try {
				gitExecFileSync([...args, "--", target], { cwd, env, stdio: "ignore", timeout: 5000 });
				known = answer(0);
			} catch (err) {
				const s = (err as { status?: unknown }).status;
				known = answer(typeof s === "number" ? s : null);
			}
			gitAnswers.set(key, known);
		}
		return known;
	};
	let scratch: string[] | undefined;
	const changedByRun = new Set<string>();
	const predatesRun = (resolved: string): boolean => {
		if (startedAt === undefined) return false;
		try {
			const born = statSync(resolved).birthtimeMs;
			return born > 0 && born < startedAt;
		} catch {
			return false;
		}
	};
	const expand = (base: string, target: string): string | null => {
		const out = target
			.replace(/^~(?=\/|$)/u, "$HOME")
			.replace(/\$\{(TMPDIR|HOME)\}|\$(TMPDIR|HOME)(?![A-Za-z0-9_])/gu, (_, b, bare) => env[b ?? bare] || "\0");
		return /^~|[$`\0]/u.test(out) ? null : resolveOperand(base, out);
	};
	const inScratch = (resolved: string): boolean => {
		const inWs = isSameOrDescendant(resolved, cwd);
		const contains = (r: string) => isSameOrDescendant(resolved, r) && !(inWs && isSameOrDescendant(cwd, r));
		if (contains(tmpdir())) return true;
		scratch ??= effectiveScratchRoots(configuredScratchRoots, cwd);
		return scratch.some(contains);
	};
	const reader = (base: string, logs?: ReadonlySet<string>) => (target: string) => {
		if (/\.log$/u.test(target)) return true;
		const resolved = expand(base, target);
		if (!resolved) return false;
		if (
			!isSameOrDescendant(resolved, cwd) ||
			inScratch(resolved) ||
			git(["check-ignore", "-q"], resolved, (s) => s === 0)
		)
			return true;
		return (
			logs?.has(target) === true &&
			!changedByRun.has(resolved) &&
			git(["ls-files", "--error-unmatch"], resolved, (s) => s === 1) &&
			!predatesRun(resolved)
		);
	};
	return Object.assign(reader, {
		changed: (paths: Iterable<string>) => {
			for (const t of paths) changedByRun.add(t);
		},
		outside: (base: string) => (target: string) => {
			const resolved = expand(base, target);
			return resolved !== null && !isSameOrDescendant(resolved, cwd);
		},
		outsideOrScratch:
			(base: string, countExternal = false) =>
			(target: string) => {
				const resolved = expand(base, target);
				return resolved !== null && ((!countExternal && !isSameOrDescendant(resolved, cwd)) || inScratch(resolved));
			},
	});
}

export function callChangesTree(
	toolName: string,
	args: Record<string, unknown> | undefined,
	cwd: string,
	options: { env?: NodeJS.ProcessEnv; scratchRoots?: ReadonlyArray<string>; gitHelpers?: boolean } = {},
): boolean {
	const reader = checkOutputReader(cwd, options.env, options.scratchRoots);
	const outputTarget: CheckOutputReader = Object.assign(
		(base: string, logs?: ReadonlySet<string>) => reader(base, logs),
		{
			changed: reader.changed,
			outside: (base: string) =>
				reader.outsideOrScratch(base, toolName === ToolNames.Edit || toolName === ToolNames.Write),
		},
	);
	return classifyCall(toolName, args, { cwd, outputTarget, gitHelpers: options.gitHelpers === true }).changesTree;
}

/** Whether a settled call passed a check that speaks for it; legacy callers without a Fact delegate to the producer. */
export function checkPassedForCall(
	toolName: string,
	args: Record<string, unknown> | undefined,
	details: Readonly<Record<string, unknown>> | undefined,
	cwd: string,
	fact?: CallFact,
): boolean {
	const ok = (f: CallFact) => f.delivery === "ran" && f.outcome === "passed" && f.check?.settled === true;
	if (fact !== undefined) return isCallFact(fact) && ok(fact);
	if (details?.unresolved === true || details?.kind === "error") return false;
	const collect =
		toolName === ToolNames.Monitor &&
		details?.mode === "collect-shell" &&
		details.complete === true &&
		details.shellCollected === true &&
		typeof details.command === "string";
	const tool = collect ? ToolNames.Bash : toolName;
	if (tool === ToolNames.Bash && details?.outcome !== "success") return false;
	return ok(
		createCallFactProducer({ cwd }).settle(undefined, {
			tool,
			args: collect
				? { command: details.command, ...(typeof details.cwd === "string" ? { cwd: details.cwd } : {}) }
				: args,
			verdictOutcome: "ok",
			result: { kind: "ok", ...(details ? { details } : {}) },
		}),
	);
}

export const sessionChangesTree =
	(settings: () => { safety: { scratchRoots: ReadonlyArray<string> } }) =>
	(toolName: string, args: Record<string, unknown> | undefined, cwd: string) =>
		callChangesTree(toolName, args, cwd, { scratchRoots: settings().safety.scratchRoots });

export function notRunCheckIds(effects: Pick<RunEffects, "notRunChecks">): string[] {
	const prefix = `${ToolNames.Verify} `;
	const calls = [...effects.notRunChecks].flatMap((k) =>
		k.startsWith(prefix) && effects.notRunChecks.has(k.slice(prefix.length)) ? [k.slice(prefix.length)] : [],
	);
	return calls.filter((c) => !calls.some((other) => other.startsWith(`${c} `)));
}

function updateErrexit(argv: ReadonlyArray<string>, current: boolean, allowEnable: boolean): boolean {
	if (argv[0] !== "set") return current;
	let next = current;
	for (let i = 1; i < argv.length; i += 1) {
		const arg = argv[i] ?? "";
		if (arg === "--" || arg === "-") break;
		const enable = /^-[A-Za-z]+$/u.test(arg);
		if (!enable && !/^\+[A-Za-z]+$/u.test(arg)) continue;
		if (arg.includes("e") && (!enable || allowEnable)) next = enable;
		if (arg.includes("o")) {
			if (argv[i + 1] === "errexit" && (!enable || allowEnable)) next = enable;
			i += 1;
		}
	}
	return next;
}

function splitGroundingBashChecks(
	command: string,
	statusAttributable: boolean,
): { attributable: string[]; unattributable: string[] } {
	const all = detectAllValidationCommands(command, "grounding");
	if (!all.length || statusAttributable) return { attributable: all, unattributable: [] };
	const tokens = shellStatusMasked(command) ? [] : readCommand(command).bodyless;
	const steps = tokens.at(-1)?.operator && tokens.at(-1)?.value === "&" ? [] : stepsOf(tokens);
	if (
		!steps.length ||
		steps.some(
			(s) =>
				(s.opens ?? 0) > 0 ||
				(s.closes ?? 0) > 0 ||
				s.tokens.some((t) => t.hiddenContent || t.unterminated) ||
				s.argv
					.slice(0, (s.index ?? s.argv.length) + 1)
					.some((w) => COMPOUND_COMMAND_WORDS.has(w) || ERREXIT_ABORTING.has(w)),
		)
	)
		return { attributable: [], unattributable: all };
	const lists: CommandStepReading[][] = [];
	let current: CommandStepReading[] = [];
	for (const step of steps) {
		current.push(step);
		if (!step.joinedBy || step.joinedBy === ";") {
			lists.push(current);
			current = [];
		}
	}
	if (current.length) lists.push(current);
	let errexit = false;
	const attributable: string[] = [];
	for (let i = 0; i < lists.length; i += 1) {
		const list = lists[i] ?? [];
		if (
			i === lists.length - 1
				? list.every((s, idx) => idx === list.length - 1 || s.joinedBy === "&&")
				: errexit && list.length === 1
		) {
			for (const s of list) {
				const first = s.tokens[0];
				const last = s.tokens.at(-1);
				if (first && last)
					for (const cmd of detectAllValidationCommands(command.slice(first.start, last.end), "grounding"))
						if (!attributable.includes(cmd)) attributable.push(cmd);
			}
		}
		for (const s of list)
			errexit = updateErrexit(s.index === null ? [] : s.argv.slice(s.index), errexit, list.length === 1);
	}
	const attSet = new Set(attributable);
	return { attributable, unattributable: all.filter((cmd) => !attSet.has(cmd)) };
}

function proofSnapshotRoot(value: unknown, cwd: string): string | null {
	const rec = asRecord(value);
	if (rec !== null && "root" in rec) {
		if (typeof rec.root !== "string" || !rec.root) return null;
		const candidate = path.resolve(rec.root);
		return projectLookupDirs(cwd).includes(candidate) ? candidate : null;
	}
	return pancodeProjectRoot(cwd, "verifiers.yaml");
}

function resolvedMutationPaths(tool: string, args: Record<string, unknown> | undefined, cwd: string): string[] {
	const base = typeof args?.cwd === "string" && args.cwd ? path.resolve(cwd, args.cwd) : cwd;
	const raw =
		tool === ToolNames.Bash
			? typeof args?.command === "string"
				? [...extractCommandWriteTargets(args.command), ...extractCommandDeleteTargets(args.command)]
				: []
			: toolMutationPaths(tool, args);
	return raw.map((t) => path.resolve(base, t));
}

interface PendingCall {
	tool: string;
	args: Record<string, unknown> | undefined;
	readPath: string | null;
	proofCheck: string | null;
	targetPaths: string[];
	beforeStats: Map<string, string | null> | undefined;
	fact: CallFact | undefined;
}

/** Live O(1)-per-call RunEffects recorder backed by {@link createFactFold}. Calls without a Fact count as unknown. */
export function createRunEffectsRecorder(cwd: string, options: RunEffectsRecorderOptions = {}): RunEffectsRecorder {
	const declared = declaredVerifierCommands(cwd, options.sessionVerifiers);
	let cachedGitHelpers = options.gitHelpers;
	const getGitHelpers = () => {
		cachedGitHelpers ??= gitRunsConfiguredHelpers(cwd, options.env);
		return cachedGitHelpers;
	};
	const fold = createFactFold({ cwd, declared, scratchRoots: options.scratchRoots, env: options.env });
	const pending = new Map<string, PendingCall>();
	const mutatedPaths = new Set<string>();
	const readPaths = new Set<string>();
	const failedMutationPaths = new Set<string>();
	const failedWrites = new Map<string, string | null>();
	const toolsRanAt = new Map<string, number>();
	const verifyCallsRanAt = new Map<string, number>();
	const passedVerifyRuns = new Map<string, { check: string; command: string; revision: number }>();
	const verifyCmdRevs = new Map<string, number>();
	const unattributableVerifyCmds = new Set<string>();
	const downgrades = new Map<string, WriteRecordDowngrade>();
	const executedShellCommands: string[] = [];
	const proofs = new Map<string, { observed: ObservedProof; root: string }>();
	const latestProofCalls = new Map<string, string>();

	const recordOpaque = (id: string, tool: string, args: Record<string, unknown> | undefined) => {
		if (!isOpaqueTool(tool, args)) return;
		const d: WriteRecordDowngrade = { reason: "opaque_tool_ran", tool, toolCallId: id };
		const first = downgrades.size === 0;
		downgrades.set(id, d);
		if (first) options.onWriteRecordDowngraded?.({ ...d });
	};
	const recordVerifyCmd = (cmd: string, rev: number) => {
		if (rev > (verifyCmdRevs.get(cmd) ?? -1)) verifyCmdRevs.set(cmd, rev);
	};

	return {
		get gitHelpers() {
			return getGitHelpers();
		},
		started: (id) => pending.has(id),
		start(id, tool, args) {
			const proofCheck = tool === ToolNames.Verify && typeof args?.check === "string" ? args.check.trim() : null;
			if (proofCheck !== null) {
				proofs.delete(proofCheck);
				latestProofCalls.set(proofCheck, id);
			}
			const targetPaths = resolvedMutationPaths(tool, args, cwd);
			pending.set(id, {
				tool,
				args,
				readPath: readToolTargetPath(tool, args, cwd),
				proofCheck,
				targetPaths,
				beforeStats:
					isOpaqueTool(tool, args) && targetPaths.length
						? new Map(targetPaths.map((t) => [t, pathStatFingerprint(t)] as const))
						: undefined,
				fact: undefined,
			});
		},
		checkOutcome(id, _reported, _unresolved, fact) {
			const entry = pending.get(id);
			if (entry && fact && isCallFact(fact)) entry.fact = fact;
		},
		finish(id, _callFailed, result, explicitFact) {
			const call = pending.get(id);
			pending.delete(id);
			const fact = explicitFact && isCallFact(explicitFact) ? explicitFact : call?.fact;
			if (!call || !fact || !isCallFact(fact)) return;
			if (call.tool === ToolNames.Gateway && fact.steps?.length) {
				const children = gatewayChainReceipts(ToolNames.Gateway, result);
				if (children.length) {
					const stepFacts = pairChainStepFacts(fact, asRecord(asRecord(result)?.details), call.args);
					for (const child of children) {
						const childId = `${id}:${child.id}`;
						this.start(childId, child.capability, child.args);
						this.finish(childId, child.admission.outcome !== "ok", child.result, stepFacts.get(child.id));
					}
					return;
				}
			}
			const out = fold.step({ id, tool: call.tool, args: call.args, fact, result });
			if (!out) return;
			const { mutated, checkSettled, launchMutationCount, effectiveTool, effectiveArgs, effectiveCommand, verifyCommand } =
				out;
			const rev = fold.currentMutationCount();
			if (fact.delivery === "running") return recordOpaque(id, effectiveTool, effectiveArgs);
			if (fact.delivery !== "ran") {
				if (fact.delivery === "refused" || fact.delivery === "held")
					for (const t of call.targetPaths) failedMutationPaths.add(t);
				return;
			}
			recordOpaque(id, effectiveTool, effectiveArgs);
			const checkedAfterOwnMutation = mutated && fact.outcome === "passed" && (!fact.check || checkSettled);
			const checkedRev = launchMutationCount + (checkedAfterOwnMutation ? 1 : 0);
			if (checkedRev === rev) {
				toolsRanAt.set(effectiveTool, rev);
				if (effectiveTool === ToolNames.Verify) verifyCallsRanAt.set(id, rev);
				if (fact.of && call.tool !== effectiveTool) toolsRanAt.set(call.tool, rev);
			}
			if (fact.outcome !== "passed") {
				const opaque = isOpaqueTool(effectiveTool, effectiveArgs);
				const targets = call.targetPaths.length
					? call.targetPaths
					: fact.changes.kind !== "none" && fact.changes.paths
						? [...fact.changes.paths]
						: [];
				for (const t of targets) {
					if (opaque && call.beforeStats && pathStatFingerprint(t) !== call.beforeStats.get(t)) continue;
					failedMutationPaths.add(t);
					if (effectiveTool !== ToolNames.Bash) failedWrites.set(t, pathStatFingerprint(t));
				}
				return;
			}
			if (call.proofCheck && latestProofCalls.get(call.proofCheck) === id) {
				const value = asRecord(asRecord(result)?.details)?.proof;
				const proof = readObservedProof(value, call.proofCheck, id);
				const proofRoot = proof ? proofSnapshotRoot(value, cwd) : null;
				if (proof && proofRoot) proofs.set(call.proofCheck, { observed: proof, root: proofRoot });
			}
			if (mutated) options.onWorkspaceChange?.(id);
			for (const t of [
				...call.targetPaths,
				...(fact.changes.kind !== "none" && fact.changes.paths ? fact.changes.paths : []),
			]) {
				mutatedPaths.add(t);
				failedWrites.delete(t);
			}
			if (call.readPath !== null) readPaths.add(call.readPath);
			if (effectiveTool === ToolNames.Bash && effectiveCommand) {
				const split = splitGroundingBashChecks(
					effectiveCommand,
					checkSettled || shellExitSpeaksForCommand(effectiveCommand),
				);
				for (const c of split.attributable) recordVerifyCmd(c, checkedRev);
				for (const c of split.unattributable) unattributableVerifyCmds.add(c);
				executedShellCommands.push(effectiveCommand);
			} else if (effectiveTool === ToolNames.Verify) {
				recordVerifyCmd("tool:verify", checkedRev);
				if (verifyCommand) {
					const ran = validationCommandOf(ToolNames.Bash, { command: verifyCommand }, "grounding");
					if (ran) recordVerifyCmd(ran, checkedRev);
					executedShellCommands.push(verifyCommand);
					if (call.proofCheck)
						passedVerifyRuns.set(id, { check: call.proofCheck, command: verifyCommand, revision: launchMutationCount });
				}
			} else {
				const vCmd = validationCommandOf(effectiveTool, effectiveArgs, "grounding");
				if (vCmd) recordVerifyCmd(vCmd, checkedRev);
				if (effectiveCommand) executedShellCommands.push(effectiveCommand);
			}
		},
		snapshot() {
			const state = fold.read();
			const currentProofs = new Map<string, ObservedProof>();
			for (const [check, e] of proofs) {
				try {
					if (captureProofSnapshot(e.root, e.observed.proof.inputs) === e.observed.snapshot)
						currentProofs.set(check, e.observed);
				} catch {
					// Missing or unreadable inputs cannot ground a claim.
				}
			}
			return {
				proofs: currentProofs,
				mutatedPaths: new Set(mutatedPaths),
				readPaths: new Set(readPaths),
				failedMutationPaths: new Set([...failedMutationPaths].filter((t) => !mutatedPaths.has(t))),
				validationCommands: state.validationCommands,
				validationOutcomes: state.validationOutcomes,
				...(state.failedBashChecks.size ? { failedBashChecks: state.failedBashChecks } : {}),
				checkOutcomes: state.checkOutcomes,
				notRunChecks: state.notRunChecks,
				mutationObserved: state.mutationCount > 0,
				checksAllBlocked: state.checksAllBlocked,
				verificationCommands: new Set(verifyCmdRevs.keys()),
				unattributableVerificationCommands: new Set(unattributableVerifyCmds),
				writeRecordComplete: downgrades.size === 0,
				writeRecordDowngrades: [...downgrades.values()].map((e) => ({ ...e })),
				executedShellCommands: [...executedShellCommands],
				unclassifiedAfterLastCheck: state.unclassifiedAfterLastCheck,
				unclassifiedFailed: state.unclassifiedFailed,
				failedWrites: [...failedWrites.keys()].filter((f) => pathStatFingerprint(f) === failedWrites.get(f)),
			};
		},
		checkFreshness() {
			const state = fold.read();
			const rev = state.mutationCount;
			const current = (m: ReadonlyMap<string, number>) => new Set([...m].filter(([, r]) => r === rev).map(([k]) => k));
			const editedAfter = (fromRev: number) =>
				[
					...new Set(
						[...state.mutationPathsByCount].flatMap(([r, ps]) =>
							r > fromRev ? ps.map((p) => (path.relative(cwd, p) || p).replace(/\\/gu, "/")) : [],
						),
					),
				].sort();
			const staleVerifyRuns = [...passedVerifyRuns.values()]
				.filter((r) => r.revision < rev)
				.map(({ check, command, revision }) => ({ check, command, editedAfter: editedAfter(revision) }));
			const staleVerificationCommands = [...verifyCmdRevs]
				.filter(([, r]) => r < rev)
				.map(([command, r]) => ({ command, editedAfter: editedAfter(r) }));
			return {
				mutationObserved: rev > 0,
				passRetired: state.passRetired,
				verifyCalls: current(verifyCallsRanAt),
				tools: current(toolsRanAt),
				verifyRuns: [...passedVerifyRuns.values()]
					.filter((r) => r.revision === rev)
					.map(({ check, command }) => ({ check, command })),
				verificationCommands: current(verifyCmdRevs),
				...(staleVerifyRuns.length ? { staleVerifyRuns } : {}),
				...(staleVerificationCommands.length ? { staleVerificationCommands } : {}),
			};
		},
	};
}

export function recordToolExecutionEffects(
	recorder: RunEffectsRecorder,
	event: {
		type: string;
		toolCallId?: unknown;
		toolName?: unknown;
		tool?: unknown;
		args?: unknown;
		result?: unknown;
		isError?: unknown;
		fact?: unknown;
	},
): void {
	if (typeof event.toolCallId !== "string" || !event.toolCallId) return;
	if (event.type === "tool_execution_start") {
		const toolName =
			typeof event.toolName === "string" ? event.toolName : typeof event.tool === "string" ? event.tool : null;
		if (!toolName) return;
		const call = effectiveToolCall(toolName, event.args);
		recorder.start(event.toolCallId, call.toolName, call.args);
	} else if (event.type === "tool_execution_end") {
		recorder.finish(
			event.toolCallId,
			event.isError === true,
			event.result,
			isCallFact(event.fact) ? event.fact : undefined,
		);
	}
}
