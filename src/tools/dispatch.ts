// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { resolve } from "node:path";
import { incompleteInstallationAdvice } from "../core/incomplete-installation.js";
import { canonicalizeExistingPath } from "../core/path-canonical.js";
import { ToolNames } from "../core/tool-names.js";
import type { DispatchRequest } from "../domains/dispatch/contract.js";
import { createDispatchRunEventRegistry } from "../domains/dispatch/dispatch-run-events.js";
import { councilJudgeAgentId, gateDeciderAgentId, reviewDeciderAgentId } from "../domains/dispatch/execution-role.js";
import { requestedWriteNone } from "../domains/dispatch/obligation.js";
import { canonicalWriteRoots } from "../domains/dispatch/writer-set.js";
import type { ToolCallDispatchRole, ToolCallDispatchTask, ToolCallLanding } from "../domains/middleware/index.js";
import type { BuiltinToolSurface } from "./builtin-tool-catalog.js";
import { createDispatchAdmissionController } from "./dispatch-admission.js";
import { describeDispatchRosters, type ResolvedDispatchPlanArtifact } from "./dispatch-plan.js";
import { playbookHookLanding } from "./dispatch-playbook.js";
import { buildDispatchParameters, FULL_DISPATCH_SCHEMA_COMPOSITION } from "./dispatch-schema.js";
import type { DispatchExecutionSnapshot, DispatchToolDeps } from "./dispatch-types.js";

/**
 * Stable, lightweight dispatch surface. Admission remains synchronous so the
 * policy decision and provisional reservation are bound to the exact argument
 * object which the dynamically imported runner later consumes.
 */
type DispatchRunnerModule = Pick<typeof import("./dispatch-runner.js"), "runDispatchTool">;

function landingCwd(cwd: string | undefined): string {
	return canonicalizeExistingPath(resolve(process.cwd(), cwd ?? "."));
}

/**
 * A worker the request names, read-only when the request says so or when its
 * recipe is a read-only class, the same rule admission applies when it builds
 * the worker. The parser never sets request.readOnly for a read-only recipe,
 * so reading the request alone told a hook every scout or oracle could write.
 * A read-only worker lands with no write roots, since admission binds none.
 */
function writerLanding(
	request: DispatchRequest,
	role: ToolCallDispatchRole,
	worktree: boolean,
	capabilityClassOf: (agentId: string) => string | null,
): ToolCallDispatchTask {
	// The envelope's one definition of read-only, over what is known before admission resolves the envelope.
	const readOnly = requestedWriteNone({
		readOnly: request.readOnly,
		capabilityClass: capabilityClassOf(request.agentId),
		hoareContract: false,
	});
	return {
		role,
		agent: request.agentId,
		cwd: landingCwd(request.cwd),
		writeRoots: readOnly ? [] : [...(request.intent?.writeRoots ?? [])],
		writeBoundaries: readOnly ? [] : canonicalWriteRoots(request),
		worktree,
		readOnly,
	};
}

/** A gate worker the runner builds read-only from the base request, with no write roots of its own. */
function readerLanding(role: ToolCallDispatchRole, agent: string, cwd: string | undefined): ToolCallDispatchTask {
	return { role, agent, cwd: landingCwd(cwd), writeRoots: [], writeBoundaries: [], worktree: false, readOnly: true };
}

/**
 * A dispatch call's workers as admission parsed and sealed them, for the
 * awaited hook phase: every role the runner will start, so a hook judges the
 * agents, directories and write boundaries that will be used instead of
 * re-parsing the model's arguments. A sealed plan's agent for a role wins,
 * as it does when the runner pins the role's request to it.
 */
function dispatchHookLanding(
	snapshot: DispatchExecutionSnapshot | undefined,
	plan: ResolvedDispatchPlanArtifact | undefined,
	capabilityClassOf: (agentId: string) => string | null,
	hasAgent: (agentId: string) => boolean,
	playbookRoot: () => string,
): ToolCallLanding | null {
	if (snapshot === undefined || snapshot.kind === "refused") return null;
	if (snapshot.kind === "list") return { dispatch: { kind: "list" } };
	if (snapshot.kind === "playbook")
		return { dispatch: playbookHookLanding(snapshot.preview, playbookRoot(), capabilityClassOf) };
	if (snapshot.kind === "apply-winner")
		return { dispatch: { kind: "apply-winner", branch: snapshot.branch, cwd: snapshot.cwd } };
	if (snapshot.kind === "land") return { dispatch: { kind: "land", ref: snapshot.ref, cwd: snapshot.cwd } };
	if (snapshot.kind === "discard") return { dispatch: { kind: "discard", refs: [...snapshot.refs], cwd: snapshot.cwd } };
	if (snapshot.kind === "collective-add") {
		return {
			dispatch: {
				kind: "tasks",
				mode: "parallel",
				tasks: snapshot.requests.map((request) =>
					writerLanding(request, "task", request.worktree === true, capabilityClassOf),
				),
			},
		};
	}
	const planned = (role: string, position?: number): string | undefined =>
		plan?.tasks.find((task) => task.role === role && (position === undefined || task.position === position))?.agent;
	const base = snapshot.requests[0];
	const tasks: ToolCallDispatchTask[] = [];
	if (base !== undefined && snapshot.review !== undefined) {
		tasks.push(writerLanding(base, "builder", base.worktree === true, capabilityClassOf));
		tasks.push(
			readerLanding("reviewer", planned("reviewer") ?? reviewDeciderAgentId(snapshot.review.reviewer, hasAgent), base.cwd),
		);
	} else if (base !== undefined && snapshot.compete !== undefined) {
		// Each candidate runs in a scratch worktree the host creates for it.
		tasks.push(writerLanding(base, "candidate", true, capabilityClassOf));
		tasks.push(readerLanding("judge", planned("judge") ?? gateDeciderAgentId(snapshot.compete.judge?.agent), base.cwd));
	} else if (base !== undefined && snapshot.council !== undefined) {
		const council = snapshot.council;
		council.members.forEach((_member, index) => {
			tasks.push(readerLanding("member", planned("member", index + 1) ?? base.agentId, base.cwd));
		});
		// The synthesis judge's request names no cwd, so it runs where the host does.
		if (council.synthesis === "judge")
			tasks.push(
				readerLanding(
					"synthesis",
					planned("synthesis") ?? councilJudgeAgentId(council.judge?.agent, base.agentId),
					undefined,
				),
			);
	} else {
		for (const request of snapshot.requests)
			tasks.push(writerLanding(request, "task", request.worktree === true, capabilityClassOf));
	}
	return {
		dispatch: {
			kind: "tasks",
			mode: snapshot.mode,
			tasks,
			...(snapshot.compete !== undefined ? { candidates: snapshot.compete.candidates } : {}),
		},
	};
}

function admissionFailureResult(message: string) {
	return {
		kind: "error" as const,
		message: message.startsWith("dispatch: ") ? message : `dispatch: plan admission failed: ${message}`,
		// Admission started nothing, so the loop does not hold the response's later changes for it.
		details: { refusal: { kind: "dispatch_admission" } },
	};
}

export function createDispatchTool(inputDeps: DispatchToolDeps): BuiltinToolSurface {
	const deps: DispatchToolDeps = {
		...inputDeps,
		runEvents: inputDeps.runEvents ?? createDispatchRunEventRegistry(),
	};
	const admission = createDispatchAdmissionController(deps);
	let runnerPromise: Promise<DispatchRunnerModule> | null = null;
	const loadRunner = (): Promise<DispatchRunnerModule> => {
		runnerPromise ??= import("./dispatch-runner.js");
		return runnerPromise;
	};

	return {
		name: ToolNames.Dispatch,
		// Agent recipes live in Catalogs; detailed coordination and evidence discipline live in the role prompt.
		description:
			"Delegate to PanCode workers (omitted agent picks by job). Waits by default. Declare intent per task; expected_outputs are repo-relative files (e.g. src/a.ts), never commit, prose, or '.'. The host commits task worktrees; workers only edit and report. For a batch, put host (worker machine) and route (connection/model) inside each tasks item, not at the top level.",
		// Composed once per session: council, compete, and adaptive-routing fields
		// are advertised only when the fleet can exercise them (see dispatch-schema.ts).
		parameters: buildDispatchParameters(deps.getSchemaComposition?.() ?? FULL_DISPATCH_SCHEMA_COMPOSITION),
		async resolveAdmissionFacts(args) {
			// The plan card forecasts each task from the route history. A failure here is the preview's to report.
			if (args.task !== undefined || args.tasks !== undefined)
				await deps.dispatch.checkRouteHistory?.().catch(() => undefined);
			return args;
		},
		prepareAdmissionArguments: admission.prepareAdmissionArguments,
		disposeAdmissionArguments: admission.disposeAdmissionArguments,
		prepareArguments: admission.prepareArguments,
		describeDispatchPlan: admission.describeDispatchPlan,
		describeDispatchRosters: () => describeDispatchRosters(deps),
		hostEffectCalls: admission.hostEffectCalls,
		rewriteNarrows: admission.rewriteNarrows,
		describeHookLanding: (args) =>
			dispatchHookLanding(
				admission.state.trustedExecutionSnapshots.get(args),
				admission.state.trustedResolvedPlans.get(args),
				(agentId) => deps.getAgentSpecs().find((spec) => spec.id === agentId)?.capabilityClass ?? null,
				(agentId) => deps.getAgentSpecs().some((spec) => spec.id === agentId),
				() => deps.playbooks?.workspaceRoot() ?? deps.getWorkspaceRoot?.() ?? process.cwd(),
			),
		async run(rawArgs, options) {
			const args = admission.prepareArguments(rawArgs, options?.dispatchOperator);
			const snapshot = admission.state.trustedExecutionSnapshots.get(args);
			if (snapshot?.kind === "refused") return admissionFailureResult(snapshot.message);
			let runner: DispatchRunnerModule;
			try {
				runner = await loadRunner();
			} catch (error) {
				return {
					kind: "error",
					message:
						incompleteInstallationAdvice(error) ??
						`dispatch: implementation unavailable: ${error instanceof Error ? error.message : String(error)}`,
				};
			}
			const result = await runner.runDispatchTool(deps, admission.state, args, options);
			const notices = snapshot?.kind === "dispatch" ? (snapshot.notices ?? []) : [];
			if (notices.length === 0) return result;
			return result.kind === "ok"
				? { ...result, output: `${notices.join("\n")}\n\n${result.output}` }
				: { ...result, message: `${notices.join("\n")}\n\n${result.message}` };
		},
	};
}
