// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import path from "node:path";
import { type CallFact, type CallFactProducer, isCallFact } from "../../core/call-fact.js";
import { withoutLeadingCdTo } from "../../core/leading-cd.js";
import { shellJoin } from "../../core/shell-quote.js";
import { ToolNames } from "../../core/tool-names.js";
import { shellExitSpeaksForCommand } from "../../tools/shell-exit-scope.js";
import { resolveVerifyCall, verifyResolutionArgv } from "../../tools/verify/resolve.js";
import { prepareVerifyArguments } from "../../tools/verify/surface.js";
import type { ObservedCheck } from "../session/task-board.js";
import { createCallFactProducer } from "./call-fact-producer.js";
import { validationCommandOf } from "./check-classifier.js";
import { checkRunsOutside, finalListAfterPlainSteps } from "./check-command-shape.js";
import { readCommand } from "./command-reading.js";
import { type DeclaredVerifierCommand, declaredCheckRuns, declaredVerifierCommands } from "./declared-checks.js";
import type { FinishContractEvidence, SessionVerifier } from "./finish-contract.js";
import {
	asRecord,
	callFactOf,
	capabilityEntries,
	pushEvidence,
	stringFromFirst,
	turnIdOf,
	validationCheckId,
} from "./finish-entries.js";
import { limitationEvidenceFromArgs } from "./finish-limitations.js";
import { dispatchRunRecordEvidence } from "./finish-validation-evidence.js";
import { checkIdentity, observedValidationCommand } from "./protected-artifacts.js";
import { runScriptCommand } from "./run-script-command.js";

/**
 * The one fold over host-authored CallFacts, shared by live `run-effects.ts` and every window replay.
 * Rows without a valid CallFact count as unknown, never as passed; operator `!` (`bashExecution`) rows
 * delegate exit/abort settlement to `createCallFactProducer`.
 */
interface FactFoldOptions {
	cwd: string;
	declared?: ReadonlyArray<DeclaredVerifierCommand> | undefined;
	scratchRoots?: ReadonlyArray<string> | undefined;
	env?: NodeJS.ProcessEnv | undefined;
}

interface FactFoldStep {
	id: string;
	tool: string;
	args?: Record<string, unknown> | undefined;
	fact: CallFact | undefined;
	at?: string | undefined;
	turnId?: string | null | undefined;
	result?: unknown;
	operatorBash?: { excludeFromContext: boolean } | undefined;
}

export interface StandingPassRecord {
	readonly check: ObservedCheck;
	readonly tool: string;
	readonly args: Record<string, unknown> | undefined;
	readonly result: unknown;
	readonly turnId: string | null;
	readonly declaredIds: ReadonlyArray<string>;
	readonly operatorBash?: { excludeFromContext: boolean } | undefined;
	readonly dispatchEvidence?: FinishContractEvidence | undefined;
}

interface StandingEntry extends Omit<StandingPassRecord, "check"> {
	name: string;
	identity: string;
	checkId?: string | undefined;
	passed: boolean;
	observedAt: string;
	sealed: boolean;
	fresh?: boolean;
	outsideCwd?: boolean;
	mutatedSelf?: boolean;
	sequence: number;
	callId?: string | undefined;
	dispatch?: boolean;
	receiptKeys: string[];
}

/** Settle an operator `!` (`bashExecution`) row through `createCallFactProducer`; cancelled rows settle nothing. */
export function operatorBashFact(entry: Record<string, unknown>, producer: CallFactProducer): CallFact | null {
	const command = typeof entry.command === "string" && entry.command ? entry.command : null;
	if (!command || entry.cancelled === true) return null;
	const cwd = typeof entry.cwd === "string" && entry.cwd ? entry.cwd : undefined;
	return producer.settle(undefined, {
		tool: ToolNames.Bash,
		args: cwd ? { command, cwd } : { command },
		verdictOutcome: "ok",
		result: { kind: "ok", details: entry },
	});
}

const effectiveBase = (root: string, args: Record<string, unknown> | undefined) =>
	typeof args?.cwd === "string" && args.cwd ? path.resolve(root, args.cwd) : root;

const normalizedCommand = (tool: string, args: Record<string, unknown> | undefined, base: string) =>
	tool === ToolNames.Bash
		? typeof args?.command === "string" && args.command
			? withoutLeadingCdTo(args.command, base)
			: null
		: tool === ToolNames.RunScript
			? runScriptCommand(args)
			: null;

function resolveVerifyArgv(base: string, args: Record<string, unknown> | undefined, skipPkg = false): string[] | null {
	if (!args) return null;
	try {
		const res = resolveVerifyCall(base, args);
		return skipPkg && (res.kind === "package" || res.kind === "unresolved")
			? null
			: verifyResolutionArgv(res, args, base);
	} catch {
		return null;
	}
}

function verifyResolvedCommand(
	args: Record<string, unknown> | undefined,
	result: unknown,
	base: string,
): string | null {
	const d = asRecord(asRecord(result)?.details);
	if (typeof d?.command === "string" && d.command) return d.command;
	if (Array.isArray(d?.argv) && d.argv.length && d.argv.every((a) => typeof a === "string")) return shellJoin(d.argv);
	const argv = resolveVerifyArgv(base, args);
	return argv ? shellJoin(argv) : null;
}

function receiptValidationNames(
	tool: string,
	args: Record<string, unknown> | undefined,
	base: string,
	name: string,
	declaredIds: ReadonlyArray<string>,
): string[] {
	let vocab = validationCommandOf(tool, args, "finish-contract");
	if (vocab?.startsWith("npm run ") && tool === ToolNames.Verify)
		vocab = resolveVerifyArgv(base, args, true)?.join(" ") ?? vocab;
	const label = vocab !== null && tool === ToolNames.Bash ? name : vocab;
	return declaredIds.length || label ? [...declaredIds, ...(label ? [label] : [])] : [name];
}

function addNotRunAliases(
	tool: string,
	args: Record<string, unknown> | undefined,
	checkName: string,
	verifyCommand: string | null,
	aliasesMap: Map<string, Set<string>>,
	notRun: Set<string>,
): void {
	const key =
		tool === ToolNames.Bash
			? checkName
			: tool === ToolNames.Verify && typeof args?.check === "string"
				? args.check.trim()
				: "";
	if (!key) return;
	const aliases = new Set<string>(tool === ToolNames.Bash ? [checkName] : (aliasesMap.get(key) ?? []));
	if (tool === ToolNames.Bash) {
		const first = readCommand(checkName).checkSteps[0];
		if (first?.joinedBy === ";") aliases.add(checkName.slice(0, first.tokens.at(-1)?.end));
	} else {
		const argv = prepareVerifyArguments(args ?? {}).args;
		const spell =
			Array.isArray(argv) && argv.length && argv.every((a) => typeof a === "string") ? `${key} ${shellJoin(argv)}` : null;
		for (const k of [key, ...(spell ? [spell] : [])]) aliases.add(k).add(`${ToolNames.Verify} ${k}`);
		if (verifyCommand) aliases.add(observedValidationCommand(verifyCommand));
	}
	aliasesMap.set(key, aliases);
	for (const a of aliases) notRun.add(a);
}

function resolveCheck(
	fact: CallFact,
	tool: string,
	args: Record<string, unknown> | undefined,
	base: string,
	root: string,
	command: string | null,
	verifyCommand: string | null,
	declared: ReadonlyArray<DeclaredVerifierCommand>,
	onCurrentTree: boolean,
) {
	const cmd = command ?? verifyCommand;
	const runs = cmd && declared.length ? declaredCheckRuns(cmd, base, declared) : [];
	if (!fact.check && (!command || !runs.length || (fact.outcome !== "passed" && fact.outcome !== "failed"))) return null;
	const allDeclared = [...new Set([...(fact.check?.declared ?? []), ...runs.map((r) => r.check.id)])];
	const obs = command ? observedValidationCommand(command) : "";
	const prefix = base === root ? "" : `cwd=${base}: `;
	const name = fact.check?.name ?? `${prefix}${obs}`;
	const identity = fact.check?.identity ?? `${prefix}${checkIdentity(obs)}`;
	const outsideCwd = fact.check
		? name.startsWith("cwd=") || (command !== null && checkRunsOutside(command, base, root) && !allDeclared.length)
		: checkRunsOutside(command as string, base, runs[0]?.check.session ? root : (runs[0]?.check.catalogRoot ?? root));
	const settled = fact.check
		? fact.check.settled && (fact.outcome === "failed" || (fact.outcome === "passed" && onCurrentTree))
		: shellExitSpeaksForCommand(command as string) && (fact.outcome === "failed" || (onCurrentTree && !outsideCwd));
	const grounding =
		!outsideCwd && base === root
			? fact.check
				? (validationCommandOf(tool, args, "grounding") ?? name)
				: obs
			: undefined;
	return {
		identity,
		name,
		settled,
		declared: allDeclared,
		checkId: grounding ? validationCheckId(grounding) : undefined,
		outsideCwd,
		readerPromoted: !fact.check,
	};
}

/** Create the one Fact fold used live (`step` in O(1) per call) and in replay (`addEntries`). */
export function createFactFold(options: FactFoldOptions) {
	const root = path.resolve(options.cwd);
	const declared = options.declared ?? [];
	const entries = new Map<string, StandingEntry>();
	const limitations: FinishContractEvidence[] = [];
	const seenLimitations = new Set<string>();
	const protectedArtifacts: FinishContractEvidence[] = [];
	const seenArtifacts = new Set<string>();
	const notRunChecks = new Set<string>();
	const notRunAliases = new Map<string, Set<string>>();
	const checkingCalls = new Map<string, "ok" | "error" | "blocked" | null>();
	const unclassifiedCalls: Array<{ sequence: number; label: string; failed: boolean }> = [];
	const mutationPathsByCount = new Map<number, string[]>();
	const launched = new Map<string, { tool: string; args: Record<string, unknown> | undefined; mutationCount: number }>();
	const pendingCalls = new Map<
		string,
		{ tool: string; args: Record<string, unknown> | undefined; turnId: string | null }
	>();
	let retired: { checks: string[]; change: string } | null = null;
	let mutationCount = 0;
	let passRetired = false;
	let sequence = 0;
	let latestRev: number | null = null;
	let foldedEntries = 0;
	let operatorProducer: CallFactProducer | undefined;
	const lazyProducer = () => {
		operatorProducer ??= createCallFactProducer({
			cwd: root,
			...(options.env ? { env: options.env } : {}),
			...(options.scratchRoots ? { scratchRoots: options.scratchRoots } : {}),
			sessionVerifiers: declared
				.filter((c) => c.session)
				.map((c) => ({ id: c.id, command: c.segments.map((s) => s.join(" ")).join(" && ") })),
		});
		return operatorProducer;
	};

	const step = (input: FactFoldStep) => {
		const { fact } = input;
		if (!fact || !isCallFact(fact) || fact.steps?.length) return null;
		const at = input.at ?? "";
		const revEnd = fact.revisionAfter ?? fact.revision;
		const running = fact.delivery === "running";
		const origin = fact.of !== undefined ? launched.get(fact.of) : undefined;
		const effectiveTool = running
			? input.tool
			: (origin?.tool ?? (fact.of && input.tool === ToolNames.Monitor ? ToolNames.Bash : input.tool));
		const details = fact.of && !running ? asRecord(asRecord(input.result)?.details) : null;
		const effectiveArgs = running
			? input.args
			: (origin?.args ??
				(typeof details?.command === "string" && details.command
					? { command: details.command, ...(typeof details.cwd === "string" && details.cwd ? { cwd: details.cwd } : {}) }
					: undefined) ??
				input.args);
		const launchMutationCount = origin?.mutationCount ?? mutationCount;
		const base = effectiveBase(root, effectiveArgs);
		const effectiveCommand = normalizedCommand(effectiveTool, effectiveArgs, base);
		const verifyCommand =
			!running && effectiveTool === ToolNames.Verify ? verifyResolvedCommand(effectiveArgs, input.result, base) : null;
		const out = (mutated: boolean, checkSettled: boolean) => ({
			mutated,
			checkSettled,
			launchMutationCount,
			effectiveTool,
			effectiveArgs,
			effectiveCommand,
			verifyCommand,
		});
		if (running) {
			if (fact.of === undefined) {
				launched.set(input.id, { tool: input.tool, args: input.args, mutationCount });
				if (fact.check) checkingCalls.set(input.id, null);
			}
			if (!input.operatorBash) latestRev = Math.max(latestRev ?? 0, fact.revision);
			return out(false, false);
		}
		if (fact.of !== undefined && fact.delivery === "ran") launched.delete(fact.of);
		const onCurrentTree =
			(input.operatorBash !== undefined || latestRev === null || fact.revision >= latestRev) &&
			(origin === undefined || origin.mutationCount === mutationCount);
		const changePaths = fact.changes.kind !== "none" && fact.changes.paths ? fact.changes.paths : undefined;
		let mutated =
			fact.delivery !== "refused" &&
			fact.delivery !== "held" &&
			fact.delivery !== "not_started" &&
			fact.changes.kind !== "none" &&
			(fact.changes.kind === "paths" ||
				Boolean(changePaths?.length) ||
				(fact.of !== undefined
					? revEnd > (latestRev ?? fact.revision)
					: fact.revisionAfter !== undefined && fact.revisionAfter > fact.revision));
		const checkInfo =
			fact.delivery === "ran"
				? resolveCheck(
						fact,
						effectiveTool,
						effectiveArgs,
						base,
						root,
						effectiveCommand,
						verifyCommand,
						declared,
						onCurrentTree,
					)
				: null;
		if (checkInfo?.readerPromoted && fact.changes.kind === "unknown" && !changePaths?.length) mutated = false;
		if (!input.operatorBash) latestRev = Math.max(latestRev ?? 0, revEnd);

		if (mutated) {
			const cleared = [...entries.values()].flatMap((e) => (e.passed ? [e.checkId ?? e.name] : []));
			if (cleared.length) {
				passRetired = true;
				const target =
					changePaths?.[0] ?? (typeof effectiveArgs?.path === "string" ? path.resolve(root, effectiveArgs.path) : undefined);
				retired = {
					checks: [...new Set(cleared)],
					change:
						effectiveCommand ??
						verifyCommand ??
						(target ? `${effectiveTool} ${path.relative(root, target) || target}` : effectiveTool),
				};
			}
			for (const [name, e] of entries) {
				if (e.passed) entries.delete(name);
				else Object.assign(e, { sealed: false, fresh: false });
			}
			notRunAliases.clear();
			notRunChecks.clear();
			unclassifiedCalls.length = 0;
			mutationPathsByCount.set(++mutationCount, changePaths ? [...changePaths] : []);
		}

		if (fact.delivery !== "ran") {
			if (fact.check) {
				checkingCalls.set(fact.of ?? input.id, "blocked");
				if (fact.delivery === "not_started" && onCurrentTree)
					addNotRunAliases(effectiveTool, effectiveArgs, fact.check.name, verifyCommand, notRunAliases, notRunChecks);
			}
			return out(mutated, false);
		}

		sequence += 1;
		if (checkInfo) checkingCalls.set(fact.of ?? input.id, fact.outcome === "passed" ? "ok" : "error");

		let checkSettled = false;
		if (checkInfo?.settled && (fact.outcome === "passed" || fact.outcome === "failed")) {
			checkSettled = true;
			const passed = fact.outcome === "passed";
			const proofCheck =
				effectiveTool === ToolNames.Verify && typeof effectiveArgs?.check === "string" ? effectiveArgs.check.trim() : "";
			const receiptKeys =
				effectiveTool === ToolNames.Verify
					? proofCheck
						? [proofCheck, ...(verifyCommand ? [observedValidationCommand(verifyCommand)] : [])]
						: []
					: [checkInfo.name];
			const affected = new Set(receiptKeys);
			for (const earlier of entries.values()) {
				if (earlier.identity !== checkInfo.identity || earlier.name === checkInfo.name) continue;
				for (const k of earlier.receiptKeys) affected.add(k);
				if (earlier.passed !== passed) Object.assign(earlier, { passed, observedAt: at, callId: undefined });
				Object.assign(earlier, { sealed: true, sequence, fresh: false });
			}
			for (const [check, aliases] of notRunAliases) {
				if (![...affected].some((k) => aliases.has(k) || aliases.has(`${ToolNames.Verify} ${k}`))) continue;
				for (const a of aliases) notRunChecks.delete(a);
				notRunAliases.delete(check);
			}
			entries.set(checkInfo.name, {
				name: checkInfo.name,
				identity: checkInfo.identity,
				checkId: checkInfo.checkId,
				passed,
				observedAt: at,
				sealed: true,
				fresh: onCurrentTree && (!mutated || passed),
				outsideCwd: checkInfo.outsideCwd,
				mutatedSelf: mutated,
				sequence,
				callId: input.id,
				tool: effectiveTool,
				args: effectiveArgs,
				result: input.result,
				turnId: input.turnId ?? null,
				declaredIds: checkInfo.declared,
				operatorBash: input.operatorBash,
				receiptKeys,
			});
		} else if (fact.changes.kind === "unknown" && !mutated && !checkInfo) {
			const failed = fact.outcome !== "passed" && fact.outcome !== "none";
			if (failed || [...entries.values()].some((e) => e.sealed && !e.dispatch))
				unclassifiedCalls.push({
					sequence,
					label: effectiveTool === ToolNames.Bash ? (effectiveCommand ?? effectiveTool) : effectiveTool,
					failed,
				});
		}

		if (effectiveTool === ToolNames.Limitation && fact.outcome === "passed")
			pushEvidence(limitations, seenLimitations, limitationEvidenceFromArgs(effectiveArgs, input.turnId));

		if (effectiveTool === ToolNames.Dispatch && fact.outcome === "passed") {
			const dispatchEvidence = dispatchRunRecordEvidence(input.result, effectiveArgs, input.turnId ?? null);
			const run = dispatchEvidence?.summary.replace(/^dispatch run record passed: /u, "");
			if (dispatchEvidence && run)
				entries.set(run, {
					name: run,
					identity: `dispatch:${run}`,
					passed: true,
					observedAt: at,
					sealed: false,
					sequence,
					callId: input.id,
					dispatch: true,
					tool: effectiveTool,
					args: effectiveArgs,
					result: input.result,
					turnId: input.turnId ?? null,
					declaredIds: [],
					dispatchEvidence,
					receiptKeys: [],
				});
		}
		return out(mutated, checkSettled);
	};

	const addEntry = (entry: unknown, index: number): void => {
		const item = asRecord(entry);
		if (!item) return;
		const at = typeof item.timestamp === "string" ? item.timestamp : "";
		if (item.kind === "protectedArtifact" && item.action === "protect") {
			const p = asRecord(item.artifact)?.path;
			const turnId = turnIdOf(entry);
			if (typeof p === "string" && p.trim())
				pushEvidence(protectedArtifacts, seenArtifacts, {
					kind: "protected_artifact",
					summary: `protected artifact recorded: ${p.trim()}`,
					...(turnId !== null ? { turnId } : {}),
				});
			return;
		}
		if (item.kind === "bashExecution") {
			const fact = operatorBashFact(item, lazyProducer());
			if (!fact) return;
			const cwd = typeof item.cwd === "string" && item.cwd ? item.cwd : undefined;
			step({
				id: `#${index}`,
				tool: ToolNames.Bash,
				args: cwd ? { command: item.command as string, cwd } : { command: item.command as string },
				fact,
				at,
				turnId: turnIdOf(entry),
				operatorBash: { excludeFromContext: item.excludeFromContext === true },
			});
			return;
		}
		const p = item.kind === "message" ? asRecord(item.payload) : null;
		const id = p ? stringFromFirst(p, ["toolCallId", "tool_call_id", "id"]) : null;
		if (!p || !id) return;
		if (item.role === "tool_call") {
			const tool = stringFromFirst(p, ["name", "toolName", "tool"]);
			if (tool)
				pendingCalls.set(id, {
					tool,
					args: asRecord(p.args ?? p.arguments ?? p.input) ?? undefined,
					turnId: turnIdOf(entry),
				});
		} else if (item.role === "tool_result") {
			const fact = callFactOf(entry);
			const call = pendingCalls.get(id);
			pendingCalls.delete(id);
			const tool = call?.tool ?? stringFromFirst(p, ["toolName", "name", "tool"]) ?? "";
			if (fact && !fact.steps?.length && tool)
				step({ id, tool, args: call?.args, fact, at, turnId: call?.turnId ?? turnIdOf(entry), result: p.result });
		}
	};

	return {
		step,
		addEntries: (list: ReadonlyArray<unknown>) => {
			for (const entry of capabilityEntries(list)) addEntry(entry, foldedEntries++);
		},
		currentMutationCount: () => mutationCount,
		read() {
			const all = [...entries.values()];
			const redIds = new Set(all.flatMap((e) => (!e.passed && e.checkId ? [e.checkId] : [])));
			const checks: ObservedCheck[] = [];
			const standingPasses = new Map<string, StandingPassRecord>();
			const dispatchRuns = new Set<string>();
			for (const e of all) {
				const checkId = e.passed && e.checkId && redIds.has(e.checkId) ? undefined : e.checkId;
				const observed: ObservedCheck = {
					name: e.name,
					...(checkId ? { check: checkId } : {}),
					passed: e.passed,
					observedAt: e.observedAt,
				};
				checks.push(observed);
				if (e.dispatch) dispatchRuns.add(e.name);
				if (e.passed && e.callId !== undefined) standingPasses.set(e.callId, { ...e, check: observed });
			}
			const sealed = all.filter((e) => e.sealed).sort((a, b) => a.sequence - b.sequence);
			const checkOutcomes = new Map<string, boolean>();
			const validationOutcomes = new Map<string, boolean>();
			const validationCommands = new Set<string>();
			const failedBashChecks = new Map<string, string>();
			for (const e of sealed) {
				for (const k of e.receiptKeys) checkOutcomes.set(k, e.passed);
				if (e.tool !== ToolNames.Verify) validationOutcomes.set(e.name, e.passed);
				if (e.passed && e.fresh && !e.outsideCwd)
					for (const n of receiptValidationNames(e.tool, e.args, effectiveBase(root, e.args), e.name, e.declaredIds))
						validationCommands.add(n);
				if (
					!e.passed &&
					e.fresh &&
					!e.mutatedSelf &&
					e.tool !== ToolNames.Verify &&
					effectiveBase(root, e.args) === root &&
					!e.outsideCwd
				) {
					const first = readCommand(e.name).checkSteps[0];
					failedBashChecks.set(
						e.name,
						observedValidationCommand(
							finalListAfterPlainSteps(e.name) ??
								(first?.joinedBy === ";" ? e.name.slice(0, first.tokens.at(-1)?.end) : e.name),
						),
					);
				}
			}
			const oldest = sealed[0]?.sequence ?? Number.POSITIVE_INFINITY;
			return {
				checks,
				standingPasses,
				failing: sealed.filter((e) => !e.passed).map((e) => e.name),
				failedAfterChange: sealed.filter((e) => !e.passed && e.fresh && !e.outsideCwd).map((e) => e.name),
				dispatchRuns,
				retired,
				limitations,
				protectedArtifacts,
				mutationCount,
				passRetired,
				mutationPathsByCount,
				validationCommands,
				validationOutcomes,
				failedBashChecks,
				checkOutcomes,
				notRunChecks: new Set([...notRunChecks].filter((k) => !checkOutcomes.has(k))),
				checksAllBlocked: checkingCalls.size > 0 && [...checkingCalls.values()].every((v) => v === "blocked"),
				unclassifiedAfterLastCheck: unclassifiedCalls.filter((c) => c.failed || c.sequence > oldest).map((c) => c.label),
				unclassifiedFailed: unclassifiedCalls.filter((c) => c.failed).map((c) => c.label),
			};
		},
	};
}

function foldEntries(list: ReadonlyArray<unknown>, options: FactFoldOptions) {
	const fold = createFactFold(options);
	fold.addEntries(list);
	return fold.read();
}

function workWindowStart(entries: ReadonlyArray<unknown>, boardId: string, taskId: string): number {
	const statuses = (entry: Record<string, unknown>) =>
		new Map(
			(Array.isArray(entry.subgoals) ? entry.subgoals : []).flatMap((g) => {
				const item = asRecord(g);
				return item && typeof item.id === "string" ? [[item.id, item.status] as const] : [];
			}),
		);
	let start = -1;
	let latest: Map<string, unknown> | null = null;
	for (let i = entries.length - 1; i >= 0; i -= 1) {
		const item = asRecord(entries[i]);
		if (item?.kind !== "taskLedger" || item.boardId !== boardId) continue;
		const cur = statuses(item);
		latest ??= cur;
		const same = cur.size === latest.size && [...cur].every(([id, s]) => latest?.get(id) === s);
		if (!(latest.get(taskId) === "active" ? cur.get(taskId) === "active" : same)) break;
		start = i;
	}
	return start;
}

export function standingChecks(
	entries: ReadonlyArray<unknown>,
	boardId: string,
	taskId: string,
	workspaceRoot: string,
	scratchRoots: ReadonlyArray<string> = [],
	sessionVerifiers: ReadonlyArray<SessionVerifier> = [],
): ReadonlyArray<ObservedCheck> {
	const start = workWindowStart(entries, boardId, taskId);
	return start === -1
		? []
		: standingChecksFrom(
				entries,
				start,
				workspaceRoot,
				scratchRoots,
				declaredVerifierCommands(workspaceRoot, sessionVerifiers),
			);
}

export const createStandingChecks = (): typeof standingChecks => standingChecks;

export function createRunGitHelpersRelay() {
	let noted: { root: string; gitHelpers: boolean } | undefined;
	return {
		note: (workspaceRoot: string, gitHelpers: boolean) => {
			noted = { root: path.resolve(workspaceRoot), gitHelpers };
		},
		read: (workspaceRoot: string) => (noted?.root === path.resolve(workspaceRoot) ? noted.gitHelpers : undefined),
	};
}

export const standingChecksFrom = (
	entries: ReadonlyArray<unknown>,
	start: number,
	workspaceRoot: string,
	scratchRoots: ReadonlyArray<string> = [],
	declared: ReadonlyArray<DeclaredVerifierCommand> = declaredVerifierCommands(workspaceRoot, []),
): ReadonlyArray<ObservedCheck> =>
	foldEntries(entries.slice(start), { cwd: workspaceRoot, scratchRoots, declared }).checks;

export function followStandingChecks(
	_entries: ReadonlyArray<unknown>,
	workspaceRoot: string,
	scratchRoots: ReadonlyArray<string>,
	declared: ReadonlyArray<DeclaredVerifierCommand>,
) {
	const fold = createFactFold({ cwd: workspaceRoot, scratchRoots, declared });
	return {
		add: fold.addEntries,
		checks: () => {
			const { checks, dispatchRuns } = fold.read();
			return checks.filter((c) => !dispatchRuns.has(c.name));
		},
	};
}

export function standingDispatchRuns(
	entries: ReadonlyArray<unknown>,
	start: number,
	workspaceRoot: string,
	scratchRoots: ReadonlyArray<string> = [],
	_gitHelpers?: boolean,
): string[] {
	const { checks, dispatchRuns } = foldEntries(entries.slice(start), {
		cwd: workspaceRoot,
		scratchRoots,
		declared: declaredVerifierCommands(workspaceRoot, []),
	});
	return checks.flatMap((c) => (c.passed && dispatchRuns.has(c.name) ? [c.name] : []));
}

export interface RunCheckFacts {
	passCalls: ReadonlyMap<string, ObservedCheck>;
	standingPasses: ReadonlyMap<string, StandingPassRecord>;
	limitations: ReadonlyArray<FinishContractEvidence>;
	protectedArtifacts: ReadonlyArray<FinishContractEvidence>;
	failing: ReadonlyArray<string>;
	failedAfterChange: ReadonlyArray<string>;
	retired?: { checks: ReadonlyArray<string>; change: string };
}

export function runCheckFacts(
	entries: ReadonlyArray<unknown>,
	workspaceRoot: string,
	declared: ReadonlyArray<DeclaredVerifierCommand>,
	_gitHelpers?: boolean,
): RunCheckFacts {
	const { standingPasses, failing, failedAfterChange, retired, limitations, protectedArtifacts } = foldEntries(entries, {
		cwd: workspaceRoot,
		declared,
	});
	const passCalls = new Map([...standingPasses].map(([id, r]) => [id, r.check] as const));
	return {
		passCalls,
		standingPasses,
		limitations,
		protectedArtifacts,
		failing,
		failedAfterChange,
		...(retired && !passCalls.size ? { retired } : {}),
	};
}
