// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import path from "node:path";
import type { CallFact, CallFactProducer } from "../../core/call-fact.js";
import { withoutLeadingCdTo } from "../../core/leading-cd.js";
import { shellJoin } from "../../core/shell-quote.js";
import { ToolNames } from "../../core/tool-names.js";
import { asRecord } from "../../core/type-guards.js";
import type { ObservedCheck } from "../session/task-board.js";
import { createCallFactProducer } from "./call-fact-producer.js";
import { echoedCheckExit, validationCommandOf } from "./check-classifier.js";
import { checkRunsOutside, finalListAfterPlainSteps } from "./check-command-shape.js";
import { resolveVerifyCall, verifyResolutionArgv } from "./checks/resolve.js";
import { verifyArgumentScope } from "./checks/surface.js";
import { readCommand } from "./command-reading.js";
import { type DeclaredVerifierCommand, declaredCheckRuns, declaredVerifierCommands } from "./declared-checks.js";
import type { FinishContractEvidence, SessionVerifier } from "./finish-contract.js";
import {
	callFactOf,
	capabilityEntries,
	packageScriptId,
	pushEvidence,
	stringFromFirst,
	turnIdOf,
	validationCheckId,
} from "./finish-entries.js";
import { limitationEvidence } from "./finish-limitations.js";
import { dispatchRunRecordEvidence } from "./finish-validation-evidence.js";
import { checkIdentity, observedValidationCommand } from "./protected-artifacts.js";
import { READ_ONLY_FILTERS } from "./read-only-steps.js";
import { runScriptCommand } from "./run-script-command.js";
import { isCheckStep } from "./shell-command-verdict.js";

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
	fileCalls?: FileCall[];
}

export interface FileCall {
	tool: string;
	args: Record<string, unknown> | undefined;
	fact: CallFact;
}

interface FactFoldStep {
	id: string;
	tool: string;
	args?: Record<string, unknown> | undefined;
	fact: CallFact;
	startedAtMutation?: number | undefined;
	at?: string | undefined;
	turnId?: string | null | undefined;
	result?: unknown;
	/** Undefined for non-operator calls; true when excluded from model context (`!!`), false for `!`. */
	operatorBash?: boolean | undefined;
}

export interface StandingPassRecord {
	readonly check: ObservedCheck;
	readonly tool: string;
	readonly args: Record<string, unknown> | undefined;
	readonly result: unknown;
	readonly turnId: string | null;
	readonly declared: ReadonlyArray<DeclaredVerifierCommand>;
	readonly operatorBash?: boolean | undefined;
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
	launchId?: string;
	dispatch?: boolean;
	outcomeKeys: string[];
	/** The matcher needs the original id alongside argv, but a focused outcome must not settle that id. */
	verifyId?: string | undefined;
	receiptLabel?: string | undefined;
}

function currentWorkspaceCheck(entry: StandingEntry): boolean {
	return entry.sealed && entry.fresh === true && !entry.outsideCwd;
}

function shellHead(name: string) {
	const [first, ...rest] = readCommand(name).checkSteps;
	return { first, rest, command: name.slice(0, first?.tokens.at(-1)?.end) };
}

/** Only a settled single check can also answer by its own argv. Never infer a status from its output. */
function plainCheck(entry: StandingEntry): { plainCommand?: string } {
	if (entry.tool !== ToolNames.Bash) return {};
	const { first, rest, command } = shellHead(entry.name);
	if (!first || !rest.length || !isCheckStep(first) || first.grouped) return {};
	let join = first.joinedBy;
	const echoed = echoedCheckExit(asRecord(asRecord(entry.result)?.details)) !== null;
	for (const step of rest) {
		if (step.grouped || step.index !== 0 || isCheckStep(step) || step.tokens.some((t) => t.substitutions)) return {};
		const [tool = ""] = step.argv;
		if (join === "|" || join === "|&") {
			if (!entry.passed) return {};
			if (!/^(?:cat|tee|head|tail|grep|cut|tr|wc|jq)$/u.test(tool) && !READ_ONLY_FILTERS.get(tool)?.(step.args)) return {};
		} else if (
			(tool !== "echo" && tool !== "printf") ||
			!(join === ";" ? echoed : join === "&&" && (entry.passed || echoed))
		)
			return {};
		join = step.joinedBy;
	}
	return { plainCommand: observedValidationCommand(command) };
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

function verifyResolvedCommand(
	args: Record<string, unknown> | undefined,
	result: unknown,
	base: string,
): string | null {
	const d = asRecord(asRecord(result)?.details);
	if (typeof d?.command === "string" && d.command) return d.command;
	if (Array.isArray(d?.argv) && d.argv.length && d.argv.every((a) => typeof a === "string")) return shellJoin(d.argv);
	if (!args) return null;
	try {
		const argv = verifyResolutionArgv(resolveVerifyCall(base, args), args, base);
		return argv ? shellJoin(argv) : null;
	} catch {
		return null;
	}
}

function addNotRunAliases(
	tool: string,
	verifyName: string | undefined,
	checkName: string,
	verifyCommand: string | null,
	aliasesMap: Map<string, Set<string>>,
	notRun: Set<string>,
): void {
	const key = tool === ToolNames.Bash ? checkName : verifyName;
	if (!key) return;
	const aliases = new Set<string>(tool === ToolNames.Bash ? [checkName] : (aliasesMap.get(key) ?? []));
	if (tool === ToolNames.Bash) {
		const first = readCommand(checkName).checkSteps[0];
		if (first?.joinedBy === ";") aliases.add(checkName.slice(0, first.tokens.at(-1)?.end));
	} else {
		aliases.add(key);
		if (!key.startsWith("verify ")) aliases.add(`verify ${key}`);
		if (verifyCommand) aliases.add(observedValidationCommand(verifyCommand));
	}
	aliasesMap.set(key, aliases);
	for (const a of aliases) notRun.add(a);
}

function resolveCheck(
	check: CallFact["check"],
	tool: string,
	args: Record<string, unknown> | undefined,
	base: string,
	root: string,
	command: string | null,
	verifyCommand: string | null,
	declared: ReadonlyArray<DeclaredVerifierCommand>,
	canSettle: boolean,
) {
	const cmd = command ?? verifyCommand;
	const runs = cmd
		? declaredCheckRuns(cmd, base, declared)
				.map((run) => run.check)
				.filter(({ id }) => !check || tool === ToolNames.Verify || check.declared.includes(id))
		: [];
	// Only the reader knows the operator's acceptance scripts. A matching step inside a
	// larger shell command cannot establish that the script judged the final tree.
	if (!check) {
		const script = command && base === root ? packageScriptId(command.trim()) : undefined;
		if (!script || !runs.some((check) => check.session && check.id === script)) return null;
	}
	const name = check?.name ?? observedValidationCommand(command ?? "");
	const outsideCwd = base !== root || (!!command && !runs.length && checkRunsOutside(command, base, root));
	const grounding = !outsideCwd ? (validationCommandOf(tool, args, "grounding") ?? name) : null;
	return {
		identity: check?.identity ?? checkIdentity(name),
		name,
		settled: (check?.settled ?? true) && canSettle,
		declared: runs,
		checkId: grounding ? validationCheckId(grounding) : undefined,
		outsideCwd,
		readerPromoted: !check,
	};
}

/** Live events step directly; each replay owns its window and only pairs calls inside it. */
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
	type Start = {
		tool: string;
		args: Record<string, unknown> | undefined;
		mutationCount: number;
		turnId?: string | null;
	};
	const launched = new Map<string, Start>();
	const collected = new Set<string>();
	const pendingCalls = new Map<string, Start>();
	let retired: { checks: string[]; change: string } | null = null;
	let mutationCount = 0;
	let passRetired = false;
	let sequence = 0;
	let latestRev: number | null = null;
	let foldedEntries = 0;
	let operatorProducer: CallFactProducer | undefined;

	const step = (input: FactFoldStep) => {
		const { fact } = input;
		if (fact.steps?.length || (fact.of && collected.has(fact.of))) return null;
		// Authorship may annotate an ordinary script. It is not a classifier check.
		const check = fact.check?.observedOnly ? undefined : fact.check;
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
		const launchMutationCount = origin?.mutationCount ?? input.startedAtMutation ?? mutationCount;
		const base = effectiveBase(root, effectiveArgs);
		const effectiveCommand = normalizedCommand(effectiveTool, effectiveArgs, base);
		const verifyId =
			effectiveTool === ToolNames.Verify && typeof effectiveArgs?.check === "string"
				? effectiveArgs.check.trim()
				: undefined;
		const scope = verifyId ? verifyArgumentScope(effectiveArgs) : null;
		const verifyName = scope?.name ?? verifyId;
		const resolved =
			!running && verifyId && scope?.argv !== null ? verifyResolvedCommand(effectiveArgs, input.result, base) : null;
		// A result label without the selection must not stand in for the argv the host classified.
		const verifyCommand =
			scope && resolved && check?.identity !== checkIdentity(observedValidationCommand(resolved)) ? null : resolved;
		const out = (mutated: boolean, checkSettled: boolean) => ({
			mutated,
			checkSettled,
			launchMutationCount,
			effectiveTool,
			effectiveArgs,
			effectiveCommand,
			verifyCommand,
			verifyScope: scope,
		});
		if (running) {
			if (fact.of === undefined) {
				launched.set(input.id, { tool: input.tool, args: input.args, mutationCount: launchMutationCount });
				if (check) checkingCalls.set(input.id, null);
			}
			if (input.operatorBash === undefined) latestRev = Math.max(latestRev ?? 0, fact.revision);
			return out(false, false);
		}
		if (fact.of !== undefined && fact.delivery === "ran") {
			collected.add(fact.of);
			launched.delete(fact.of);
		}
		const onCurrentTree =
			(input.operatorBash !== undefined || latestRev === null || fact.revision >= latestRev) &&
			launchMutationCount === mutationCount;
		const changePaths = fact.changes.kind !== "none" && fact.changes.paths ? fact.changes.paths : undefined;
		let mutated =
			fact.delivery !== "refused" &&
			fact.delivery !== "held" &&
			fact.delivery !== "not_started" &&
			fact.changes.kind !== "none" &&
			(fact.changes.kind === "paths" ||
				Boolean(changePaths?.length) ||
				revEnd > (input.operatorBash !== undefined ? fact.revision : Math.max(latestRev ?? 0, fact.revision)));
		const checkInfo =
			fact.delivery === "ran"
				? resolveCheck(
						check,
						effectiveTool,
						effectiveArgs,
						base,
						root,
						effectiveCommand,
						verifyCommand,
						declared,
						fact.outcome === "failed" || onCurrentTree,
					)
				: null;
		if (checkInfo?.readerPromoted && fact.changes.kind === "unknown" && !changePaths?.length) mutated = false;
		if (input.operatorBash === undefined) latestRev = Math.max(latestRev ?? 0, revEnd);

		if (mutated) {
			const cleared = new Set<string>();
			for (const [name, e] of entries) {
				if (e.passed) {
					cleared.add(e.checkId ?? e.name);
					if (!e.dispatch) passRetired = true;
					entries.delete(name);
				} else {
					e.sealed = e.fresh = false;
				}
			}
			if (cleared.size) {
				const target =
					changePaths?.[0] ?? (typeof effectiveArgs?.path === "string" ? path.resolve(root, effectiveArgs.path) : undefined);
				retired = {
					checks: [...cleared],
					change:
						effectiveCommand ??
						verifyCommand ??
						(target ? `${effectiveTool} ${path.relative(root, target) || target}` : effectiveTool),
				};
			}
			notRunAliases.clear();
			notRunChecks.clear();
			unclassifiedCalls.length = 0;
			mutationPathsByCount.set(++mutationCount, changePaths ? [...changePaths] : []);
		}

		if (fact.delivery !== "ran") {
			if (check) {
				checkingCalls.set(fact.of ?? input.id, "blocked");
				if (fact.delivery === "not_started" && onCurrentTree)
					addNotRunAliases(effectiveTool, verifyName, check.name, verifyCommand, notRunAliases, notRunChecks);
			}
			return out(mutated, false);
		}

		options.fileCalls?.push({ tool: effectiveTool, args: effectiveArgs, fact });
		sequence += 1;
		if (checkInfo) checkingCalls.set(fact.of ?? input.id, fact.outcome === "passed" ? "ok" : "error");

		let checkSettled = false;
		if (checkInfo?.settled && (fact.outcome === "passed" || fact.outcome === "failed")) {
			checkSettled = true;
			const passed = fact.outcome === "passed";
			// The call changed the tree (if at all) once, before its checks. Only the host's successful
			// member reading can settle individual identities, never a fresh parse of an old receipt.
			const members = check?.members;
			if (members) entries.delete(checkInfo.name);
			for (const [index, member] of (members ?? [checkInfo]).entries()) {
				const args = members ? { ...effectiveArgs, command: member.name } : effectiveArgs;
				const observed =
					members && check
						? resolveCheck(
								{ ...check, name: member.name, identity: member.identity },
								effectiveTool,
								args,
								base,
								root,
								member.name,
								null,
								declared,
								true,
							)
						: checkInfo;
				if (!observed) continue;
				const outcomeKeys =
					effectiveTool === ToolNames.Verify
						? verifyName
							? [verifyName, ...(verifyCommand ? [observedValidationCommand(verifyCommand)] : [])]
							: []
						: [observed.name];
				const label = validationCommandOf(effectiveTool, args, "finish-contract");
				const receiptLabel = scope
					? (verifyCommand ?? scope.name)
					: verifyCommand && label?.startsWith("npm run ") && !packageScriptId(verifyCommand)
						? verifyCommand
						: label || !observed.declared.length
							? observed.name
							: undefined;
				const affected = new Set(outcomeKeys);
				for (const earlier of entries.values()) {
					if (earlier.identity !== observed.identity || earlier.name === observed.name) continue;
					for (const k of earlier.outcomeKeys) affected.add(k);
					if (earlier.passed !== passed) {
						earlier.passed = passed;
						earlier.observedAt = at;
						earlier.callId = undefined;
						earlier.fresh = false;
					}
					earlier.sealed = true;
					earlier.sequence = sequence;
				}
				for (const [check, aliases] of notRunAliases) {
					if (![...affected].some((k) => aliases.has(k) || aliases.has(`${ToolNames.Verify} ${k}`))) continue;
					for (const a of aliases) notRunChecks.delete(a);
					notRunAliases.delete(check);
				}
				// The display label alone can be the same for distinct argv, including in older Facts.
				const entryKey = scope ? JSON.stringify([scope.name, observed.identity]) : observed.name;
				entries.set(entryKey, {
					// Keep the write visible on a single hand-off such as `npm ci && npm test`.
					name: scope?.name ?? (mutated && members?.length === 1 ? checkInfo.name : observed.name),
					identity: observed.identity,
					checkId: scope ? undefined : observed.checkId,
					passed,
					observedAt: at,
					sealed: true,
					fresh: onCurrentTree && (!mutated || passed),
					outsideCwd: observed.outsideCwd,
					mutatedSelf: mutated,
					sequence,
					callId: index === 0 ? input.id : `${input.id}:check:${index}`,
					launchId: fact.of ?? input.id,
					tool: effectiveTool,
					args,
					result: input.result,
					turnId: input.turnId ?? null,
					declared: observed.declared,
					operatorBash: input.operatorBash,
					outcomeKeys,
					verifyId: scope?.argv === null ? undefined : verifyId,
					receiptLabel,
				});
			}
		} else if (fact.changes.kind === "unknown" && !mutated && !checkInfo) {
			const failed = fact.outcome !== "passed" && fact.outcome !== "none";
			if (failed || entries.size)
				unclassifiedCalls.push({
					sequence,
					label: effectiveTool === ToolNames.Bash ? (effectiveCommand ?? effectiveTool) : effectiveTool,
					failed,
				});
		}

		if (effectiveTool === ToolNames.Tasks && fact.outcome === "passed")
			for (const item of limitationEvidence(effectiveArgs, input.result, input.turnId))
				pushEvidence(limitations, seenLimitations, item);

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
					declared: [],
					dispatchEvidence,
					outcomeKeys: [],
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
			const { command, cwd } = item;
			if (typeof command !== "string" || !command || item.cancelled === true) return;
			operatorProducer ??= createCallFactProducer({
				cwd: root,
				...(options.env ? { env: options.env } : {}),
				...(options.scratchRoots ? { scratchRoots: options.scratchRoots } : {}),
				sessionVerifiers: declared
					.filter((c) => c.session)
					.map((c) => ({ id: c.id, command: c.segments.map((s) => shellJoin(s)).join(" && ") })),
			});
			const args = typeof cwd === "string" && cwd ? { command, cwd } : { command };
			step({
				id: `#${index}`,
				tool: ToolNames.Bash,
				args,
				fact: operatorProducer.settle(undefined, {
					tool: ToolNames.Bash,
					args,
					verdictOutcome: "ok",
					result: { kind: "ok", details: item },
				}),
				at,
				turnId: turnIdOf(entry),
				operatorBash: item.excludeFromContext === true,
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
					mutationCount,
					args: asRecord(p.args ?? p.arguments ?? p.input) ?? undefined,
					turnId: turnIdOf(entry),
				});
		} else if (item.role === "tool_result") {
			const fact = callFactOf(entry);
			const call = pendingCalls.get(id);
			pendingCalls.delete(id);
			if (fact && call) step({ id, ...call, startedAtMutation: call.mutationCount, fact, at, result: p.result });
		}
	};

	return {
		step,
		addEntries: (list: ReadonlyArray<unknown>) => {
			for (const entry of capabilityEntries(list)) addEntry(entry, foldedEntries++);
		},
		currentMutationCount: () => mutationCount,
		currentCheckCalls: () =>
			[...entries.values()]
				.sort((a, b) => a.sequence - b.sequence)
				.flatMap((entry) =>
					entry.launchId !== undefined && currentWorkspaceCheck(entry)
						? [
								{
									id: entry.launchId,
									passed: entry.passed,
									tool: entry.tool,
									args: entry.args,
									keys: entry.verifyId ? [entry.verifyId, ...entry.outcomeKeys.slice(1)] : entry.outcomeKeys,
									...plainCheck(entry),
									declared: entry.declared,
								},
							]
						: [],
				),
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
			const failedWorkerChecks = new Map<string, string>();
			for (const e of sealed) {
				for (const k of e.outcomeKeys) checkOutcomes.set(k, e.passed);
				if (e.tool !== ToolNames.Verify) validationOutcomes.set(e.name, e.passed);
				if (e.passed && currentWorkspaceCheck(e)) {
					for (const check of e.declared) validationCommands.add(check.id);
					if (e.receiptLabel) validationCommands.add(e.receiptLabel);
				}
				if (!e.passed && e.fresh && !e.mutatedSelf && effectiveBase(root, e.args) === root && !e.outsideCwd) {
					if (e.tool === ToolNames.Verify) {
						// The resolved command must be the one the host classified, not just a label on the tool result.
						const [id, resolved] = e.outcomeKeys;
						if (!id) continue;
						// Before an SSH return the local tree may not resolve argv. A bare package check still has
						// its host-assigned script name; never turn a narrowed check into a full-suite run.
						const bareScript =
							e.identity === `check:${e.name}` &&
							e.name === `npm run ${id}` &&
							Object.keys(e.args ?? {}).every((key) => ["check", "timeout_ms", "max_output_bytes"].includes(key));
						const command = resolved ?? e.name;
						const identity = checkIdentity(command);
						if (identity !== e.identity && !(bareScript && identity === checkIdentity(e.name))) continue;
						for (const key of [e.name, e.identity, id, command]) failedWorkerChecks.set(key, command);
						if (id === e.verifyId) failedWorkerChecks.set(`verify ${id}`, command);
						continue;
					}
					const { first, command } = shellHead(e.name);
					failedWorkerChecks.set(
						e.name,
						observedValidationCommand(finalListAfterPlainSteps(e.name) ?? (first?.joinedBy === ";" ? command : e.name)),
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
				failedWorkerChecks,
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
): string[] {
	const { checks, dispatchRuns } = foldEntries(entries.slice(start), {
		cwd: workspaceRoot,
		scratchRoots,
		declared: declaredVerifierCommands(workspaceRoot, []),
	});
	return checks.flatMap((c) => (c.passed && dispatchRuns.has(c.name) ? [c.name] : []));
}

export type RunCheckFacts = ReturnType<typeof runCheckFacts>;

export function runCheckFacts(
	entries: ReadonlyArray<unknown>,
	workspaceRoot: string,
	declared: ReadonlyArray<DeclaredVerifierCommand>,
) {
	const fileCalls: FileCall[] = [];
	const { standingPasses, failing, failedAfterChange, retired, limitations, protectedArtifacts } = foldEntries(entries, {
		cwd: workspaceRoot,
		declared,
		fileCalls,
	});
	return {
		fileCalls,
		standingPasses,
		limitations,
		protectedArtifacts,
		failing,
		failedAfterChange,
		...(retired && !standingPasses.size ? { retired } : {}),
	};
}
