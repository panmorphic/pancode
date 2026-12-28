// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolve } from "node:path";
import { pancodeProjectRoot } from "../../core/project-root.js";
import { scanShellLike } from "../../core/shell-scan.js";
import { ToolNames } from "../../core/tool-names.js";
import { isProjectVerifierCheckId, isVerificationScriptName } from "../../core/verification-scripts.js";
import { PROJECT_VERIFIER_CATALOG_RELATIVE_PATH } from "../../tools/verify/catalog.js";
import { trustVerdict } from "../evidence/trust-projection.js";
import { validateTrustStatus } from "../evidence/trust-status.js";
import { callVerdict } from "./check-classifier.js";
import { type DeclaredVerifierCommand, isWithinWorkspace } from "./declared-checks.js";
import type { FinishContractEvidence, ValidationExecutionEvidence } from "./finish-contract.js";
import { asRecord, packageScriptId, pushEvidence, stringFromFirst, validationCheckId } from "./finish-entries.js";
import type { StandingPassRecord } from "./observed-checks.js";
import { detectValidationCommand } from "./protected-artifacts.js";
import { runScriptCommand } from "./run-script-command.js";

/** Project the shared Fact fold's standing passing records and protected artifacts into FinishContractEvidence[]. */
export function collectValidationEvidence(
	standingPasses: ReadonlyMap<string, StandingPassRecord>,
	protectedArtifacts: ReadonlyArray<FinishContractEvidence>,
	acceptanceChecks: ReadonlySet<string>,
	workspaceRoot: string | undefined,
	declared: ReadonlyArray<DeclaredVerifierCommand>,
): FinishContractEvidence[] {
	const evidence: FinishContractEvidence[] = [];
	const seen = new Set<string>();
	for (const artifact of protectedArtifacts) pushEvidence(evidence, seen, artifact);
	const declaredById = new Map(declared.map((c) => [c.id, c] as const));
	const pushCmd = (
		summary: string,
		turnId: string | null,
		extra: Partial<Omit<FinishContractEvidence, "kind" | "summary" | "turnId">> = {},
	) =>
		pushEvidence(evidence, seen, {
			kind: "validation_command",
			summary: `validation command passed: ${summary}`,
			...extra,
			...(turnId !== null ? { turnId } : {}),
		});

	const pushDeclared = (
		ids: ReadonlyArray<string>,
		cmd: string,
		cwdArg: unknown,
		turnId: string | null,
		stripCd: boolean,
	) => {
		if (!ids.length || !workspaceRoot) return false;
		let emitted = false;
		for (const id of ids) {
			const check = declaredById.get(id);
			if (!check) continue;
			const root = !check.session && check.catalogRoot ? check.catalogRoot : workspaceRoot;
			const text = stripCd ? leadingCdCommand(cmd, cwdArg, workspaceRoot, root)?.command.trim() : cmd;
			if (!text) continue;
			const exec: ValidationExecutionEvidence =
				!check.session && check.segments.length === 1
					? {
							source: {
								kind: "project-catalog",
								path: resolve(
									check.catalogRoot ?? pancodeProjectRoot(workspaceRoot, "verifiers.yaml"),
									PROJECT_VERIFIER_CATALOG_RELATIVE_PATH,
								),
							},
							cwd: check.cwd,
							argv: [...(check.segments[0] ?? [])],
						}
					: {};
			pushCmd(`${text} (declared check ${id})`, turnId, { check: id, ...exec });
			emitted = true;
		}
		return emitted;
	};

	for (const rec of standingPasses.values()) {
		if (rec.dispatchEvidence) {
			pushEvidence(evidence, seen, rec.dispatchEvidence);
			continue;
		}
		const marker = rec.operatorBash?.excludeFromContext ? " [not sent to model]" : "";
		if (rec.tool === ToolNames.Verify) {
			const summary = typedValidationSummary(ToolNames.Verify, { args: rec.args ?? {} });
			if (summary) {
				const check = validationCheckId(summary);
				pushCmd(summary, rec.turnId, { ...(check ? { check } : {}), ...declaredCheckExecution(rec.result, check) });
			}
			const details = asRecord(asRecord(rec.result)?.details);
			if (typeof details?.command === "string")
				pushDeclared(rec.declaredIds, details.command, details.cwd, rec.turnId, false);
			continue;
		}
		const command =
			rec.tool === ToolNames.Bash
				? typeof rec.args?.command === "string"
					? rec.args.command
					: null
				: rec.tool === ToolNames.RunScript
					? runScriptCommand(rec.args)
					: null;
		let emitted = false;
		if (command !== null) {
			const exec = leadingCdCommand(command, rec.args?.cwd, workspaceRoot);
			const script = exec ? packageScriptId(exec.command.trim()) : undefined;
			const detected = !exec
				? null
				: script !== undefined && acceptanceChecks.has(script)
					? { kind: "validation" as const, matched: exec.command.trim() }
					: callVerdict(ToolNames.Bash, { command: exec.command }) === "check"
						? detectValidationCommand(exec.command)
						: null;
			if (exec && detected?.kind === "validation") {
				const check = validationCheckId(detected.matched);
				const execCwd = workspaceRoot ? resolve(workspaceRoot, typeof exec.cwd === "string" ? exec.cwd : ".") : "";
				const pkgExec: ValidationExecutionEvidence =
					workspaceRoot && script !== undefined
						? {
								source: { kind: "package.json", path: resolve(execCwd, "package.json") },
								cwd: execCwd,
								argv: exec.command.trim().split(/\s+/u),
							}
						: {};
				pushCmd(`${detected.matched}${marker}`, rec.turnId, { ...(check ? { check } : {}), ...pkgExec });
				emitted = true;
			}
			if (pushDeclared(rec.declaredIds, command, rec.args?.cwd, rec.turnId, true)) emitted = true;
		}
		if (!emitted) pushCmd(`${rec.check.name}${marker}`, rec.turnId, rec.check.check ? { check: rec.check.check } : {});
	}
	return evidence;
}

export function typedValidationSummary(toolName: string, payload: Record<string, unknown>): string | null {
	if (toolName !== "verify") return null;
	const args = asRecord(payload.args ?? payload.arguments ?? payload.input);
	const check = typeof args?.check === "string" ? args.check.trim() : "";
	if (check === "frontend")
		return `verify frontend ${typeof args?.path === "string" && args.path.trim() ? args.path.trim() : "artifact"}`;
	if (isVerificationScriptName(check)) return `npm run ${check}`;
	return isProjectVerifierCheckId(check) ? `verify ${check}` : null;
}

/** Summarize a passing dispatch call's result using batch counts and canonical five-axis `trustStatus`. */
export function dispatchRunRecordEvidence(
	result: unknown,
	args: Record<string, unknown> | undefined,
	turnId: string | null,
): FinishContractEvidence | null {
	const d = asRecord(asRecord(result)?.details);
	if (!d) return null;
	const defAgent = stringFromFirst(args ?? {}, ["agent", "agent_id", "agentId"]);
	const tasks = Array.isArray(args?.tasks) && args.tasks.length ? args.tasks : null;
	const firstTask = tasks ? asRecord(tasks[0]) : null;
	const fallback = tasks
		? ((firstTask ? stringFromFirst(firstTask, ["agent", "agent_id", "agentId"]) : null) ?? defAgent ?? "coder")
		: (defAgent ?? "unknown");
	const runs = Array.isArray(d.runs) ? d.runs.map(asRecord) : null;
	let summary: string | null = null;
	if (runs) {
		if (
			runs.length > 0 &&
			runs.every((r) => r && passedDispatchRun(r)) &&
			(typeof d.failedCount !== "number" || d.failedCount === 0) &&
			(typeof d.partialCount !== "number" || d.partialCount === 0)
		) {
			const r0 = runs[0];
			summary = `dispatch run record passed: run ${typeof r0?.runId === "string" && r0.runId ? r0.runId : "unknown"} agent ${typeof r0?.agentId === "string" && r0.agentId ? r0.agentId : fallback}${runs.length > 1 ? ` (+${runs.length - 1} more)` : ""}`;
		}
	} else if (typeof d.runId === "string" && d.runId && passedDispatchRun(d)) {
		summary = `dispatch run record passed: run ${d.runId} agent ${typeof d.agentId === "string" && d.agentId ? d.agentId : fallback}`;
	}
	return summary ? { kind: "dispatch_run_record", summary, ...(turnId !== null ? { turnId } : {}) } : null;
}

function passedDispatchRun(run: Record<string, unknown>): boolean {
	if (run.outcome !== undefined && run.outcome !== "succeeded") return false;
	if (!("trustStatus" in run)) return true;
	const trust = validateTrustStatus(run.trustStatus);
	const verdict = trust.ok ? trustVerdict(trust.status) : null;
	return verdict === "grounded" || verdict === "reviewed";
}

function declaredCheckExecution(result: unknown, check: string | undefined): ValidationExecutionEvidence {
	const d = asRecord(asRecord(result)?.details);
	const src = asRecord(d?.source);
	if (
		!d ||
		d.check !== check ||
		(src?.kind !== "package.json" && src?.kind !== "project-catalog") ||
		typeof src.path !== "string" ||
		typeof d.cwd !== "string" ||
		!Array.isArray(d.argv) ||
		!d.argv.every((a): a is string => typeof a === "string")
	)
		return {};
	if (
		src.kind === "project-catalog" &&
		(!Array.isArray(d.declaredCommand) ||
			d.declaredCommand.length !== d.argv.length ||
			!d.declaredCommand.every((a, i) => a === (d.argv as string[])[i]) ||
			typeof d.declaredCwd !== "string" ||
			typeof d.declaredTimeoutMs !== "number" ||
			typeof d.durationMs !== "number" ||
			d.durationMs > d.declaredTimeoutMs ||
			resolve(src.path, "../..", d.declaredCwd) !== d.cwd)
	)
		return {};
	return {
		source: { kind: src.kind, path: src.path },
		cwd: d.cwd,
		argv: d.argv,
		...(typeof d.durationMs === "number" ? { durationMs: d.durationMs } : {}),
	};
}

function leadingCdCommand(
	command: string,
	cwd: unknown,
	workspaceRoot: string | undefined,
	allowedRoot: string | undefined = workspaceRoot,
): { command: string; cwd: unknown } | null {
	const [head, dir, sep] = scanShellLike(command);
	if (head?.value !== "cd") return { command, cwd };
	if (
		!workspaceRoot ||
		!allowedRoot ||
		!dir ||
		dir.operator ||
		dir.substitutions?.length ||
		dir.homeRelative ||
		/[$`]/u.test(dir.value) ||
		!sep?.operator ||
		sep.value !== "&&"
	)
		return null;
	const executionCwd = resolve(workspaceRoot, typeof cwd === "string" ? cwd : ".", dir.value);
	return isWithinWorkspace(executionCwd, allowedRoot)
		? { command: command.slice(sep.end).trim(), cwd: executionCwd }
		: null;
}
