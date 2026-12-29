// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolve } from "node:path";
import { pancodeProjectRoot } from "../../core/project-root.js";
import { scanShellLike } from "../../core/shell-scan.js";
import { ToolNames } from "../../core/tool-names.js";
import { asRecord } from "../../core/type-guards.js";
import { isProjectVerifierCheckId, isVerificationScriptName } from "../../core/verification-scripts.js";
import { trustVerdict } from "../evidence/trust-projection.js";
import { validateTrustStatus } from "../evidence/trust-status.js";
import { callVerdict } from "./check-classifier.js";
import { PROJECT_VERIFIER_CATALOG_RELATIVE_PATH } from "./checks/catalog.js";
import { verifyArgumentScope } from "./checks/surface.js";
import { type DeclaredVerifierCommand, isWithinWorkspace } from "./declared-checks.js";
import type { FinishContractEvidence, ValidationExecutionEvidence } from "./finish-contract.js";
import { packageScriptId, pushEvidence, stringFromFirst, validationCheckId } from "./finish-entries.js";
import type { StandingPassRecord } from "./observed-checks.js";
import { detectValidationCommand } from "./protected-artifacts.js";
import { runScriptCommand } from "./run-script-command.js";

/** Project the shared Fact fold's standing passing records and protected artifacts into FinishContractEvidence[]. */
export function collectValidationEvidence(
	standingPasses: ReadonlyMap<string, StandingPassRecord>,
	protectedArtifacts: ReadonlyArray<FinishContractEvidence>,
	acceptanceChecks: ReadonlySet<string>,
	workspaceRoot: string | undefined,
): FinishContractEvidence[] {
	const evidence: FinishContractEvidence[] = [];
	const seen = new Set<string>();
	for (const artifact of protectedArtifacts) pushEvidence(evidence, seen, artifact);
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
		checks: ReadonlyArray<DeclaredVerifierCommand>,
		cmd: string,
		cwdArg: unknown,
		turnId: string | null,
		stripCd: boolean,
	) => {
		if (!checks.length || !workspaceRoot) return false;
		let emitted = false;
		for (const check of checks) {
			const { id } = check;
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
		const marker = rec.operatorBash === true ? " [not sent to model]" : "";
		if (rec.tool === ToolNames.Verify) {
			const summary = typedValidationSummary(ToolNames.Verify, { args: rec.args ?? {} });
			if (summary) {
				const check = validationCheckId(summary);
				pushCmd(summary, rec.turnId, { ...(check ? { check } : {}), ...declaredCheckExecution(rec.result, check) });
			}
			const details = asRecord(asRecord(rec.result)?.details);
			if (typeof details?.command === "string")
				pushDeclared(rec.declared, details.command, details.cwd, rec.turnId, false);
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
			if (pushDeclared(rec.declared, command, rec.args?.cwd, rec.turnId, true)) emitted = true;
		}
		if (!emitted) pushCmd(`${rec.check.name}${marker}`, rec.turnId, rec.check.check ? { check: rec.check.check } : {});
	}
	return evidence;
}

export function typedValidationSummary(toolName: string, payload: Record<string, unknown>): string | null {
	if (toolName !== "verify") return null;
	const args = asRecord(payload.args ?? payload.arguments ?? payload.input);
	const check = typeof args?.check === "string" ? args.check.trim() : "";
	const scoped = verifyArgumentScope(args ?? undefined);
	if (scoped && (isVerificationScriptName(check) || isProjectVerifierCheckId(check))) return scoped.name;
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
	const runs = Array.isArray(d.runs) ? d.runs.map(asRecord) : [d];
	const first = runs[0];
	if (!first || d.failedCount || d.partialCount || (d.runCount !== undefined && d.runCount !== runs.length)) return null;
	for (const run of runs) {
		if (!run || typeof run.runId !== "string" || !run.runId || (run.outcome && run.outcome !== "succeeded")) return null;
		const trust = validateTrustStatus(run.trustStatus);
		const verdict = trust.ok ? trustVerdict(trust.status) : null;
		if (verdict !== "grounded" && verdict !== "reviewed") return null;
	}
	const agent = (item: unknown) => stringFromFirst(asRecord(item) ?? {}, ["agentId", "agent", "agent_id"]);
	const agentId = agent(first) ?? agent(Array.isArray(args?.tasks) ? args.tasks[0] : null) ?? agent(args) ?? "coder";
	const more = runs.length > 1 ? ` (+${runs.length - 1} more)` : "";
	const summary = `dispatch run record passed: run ${first.runId} agent ${agentId}${more}`;
	return { kind: "dispatch_run_record", summary, ...(turnId !== null ? { turnId } : {}) };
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
