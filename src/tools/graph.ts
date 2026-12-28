// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { isRecord } from "../core/type-guards.js";
import { heldLedger } from "../domains/agentives/index.js";
import { AGENT_AUTOMATION_AUTHORITIES, type AgentAutomationAuthority, type AgentSpec } from "../domains/agents/spec.js";
import type { DispatchContract, DispatchRequest } from "../domains/dispatch/contract.js";
import { normalizeDispatchIntent } from "../domains/dispatch/intent.js";
import {
	editableCollective,
	type LiveCollectiveHandle,
	type LiveGraphAddTask,
	type LiveGraphCancelTask,
	type LiveGraphEditApproval,
	type LiveGraphReviseTask,
	type LiveGraphRewireTask,
	liveEditApproval,
} from "../domains/dispatch/live-collectives.js";
import type { AutonomyLevel } from "../lib/autonomy/autonomy.js";
import type { BuiltinToolSurface } from "./builtin-tool-catalog.js";
import { graphToolSurface } from "./graph-surface.js";
import type { ToolInvokeOptions } from "./registry/contract.js";
import type { ToolResult } from "./tool-spec.js";

interface GraphToolDeps {
	dispatch: DispatchContract;
	getAgentSpecs?: () => ReadonlyArray<AgentSpec>;
	getAutonomy?: () => AutonomyLevel;
	getOperatorAutonomy?: () => AutonomyLevel;
}

const err = (message: string): ToolResult => ({ kind: "error", message: `graph: ${message}` });
const trimmed = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const positiveInt = (value: unknown): number | null =>
	typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : null;
const stringList = (value: unknown): string[] | null =>
	Array.isArray(value) && value.every((item) => typeof item === "string")
		? value.map((item) => item.trim()).filter((item) => item.length > 0)
		: null;

function resolveHandle(
	deps: GraphToolDeps,
	target: string,
	options: ToolInvokeOptions | undefined,
): { ok: true; handle: LiveCollectiveHandle } | { ok: false; result: ToolResult } {
	if (target.length === 0) return { ok: false, result: err("missing target (collective id or member run id)") };
	const caller = options?.sessionId ?? deps.dispatch.owner?.().sessionId ?? null;
	const byCollective = editableCollective(deps.dispatch.collectives, { collective: target }, caller);
	if (byCollective.ok) return byCollective;
	const byRun = editableCollective(deps.dispatch.collectives, { runId: target }, caller);
	return byRun.ok ? byRun : { ok: false, result: err(byCollective.reason) };
}

function editApproval(
	deps: GraphToolDeps,
	options: ToolInvokeOptions | undefined,
	readOnly: true,
): LiveGraphEditApproval;
function editApproval(
	deps: GraphToolDeps,
	options: ToolInvokeOptions | undefined,
	readOnly: boolean,
): LiveGraphEditApproval | undefined;
function editApproval(
	deps: GraphToolDeps,
	options: ToolInvokeOptions | undefined,
	readOnly: boolean,
): LiveGraphEditApproval | undefined {
	const planAutonomy = deps.getOperatorAutonomy?.() ?? deps.getAutonomy?.() ?? "default";
	return liveEditApproval(options?.approval, planAutonomy, readOnly);
}

function parseCancels(value: unknown[]): LiveGraphCancelTask[] | ToolResult {
	const cancels: LiveGraphCancelTask[] = [];
	for (const item of value) {
		if (!isRecord(item) || trimmed(item.task).length === 0) return err("each cancel entry requires a non-empty task id");
		const base = positiveInt(item.base);
		if (base === null) return err(`cancel for '${String(item.task)}' requires a positive integer base revision`);
		cancels.push({ stepId: trimmed(item.task), baseRev: base });
	}
	return cancels;
}

function parseRewires(value: unknown[]): LiveGraphRewireTask[] | ToolResult {
	const rewires: LiveGraphRewireTask[] = [];
	for (const item of value) {
		if (!isRecord(item) || trimmed(item.task).length === 0) return err("each rewire entry requires a non-empty task id");
		const base = positiveInt(item.base);
		if (base === null) return err(`rewire for '${String(item.task)}' requires a positive integer base revision`);
		const deps = stringList(item.depends_on);
		if (deps === null) return err(`rewire for '${String(item.task)}' requires a depends_on string array`);
		rewires.push({ stepId: trimmed(item.task), baseRev: base, dependencies: deps });
	}
	return rewires;
}

async function cancelTasks(
	deps: GraphToolDeps,
	args: Record<string, unknown>,
	handle: LiveCollectiveHandle,
	options: ToolInvokeOptions | undefined,
): Promise<ToolResult> {
	let cancels: LiveGraphCancelTask[];
	if (Array.isArray(args.cancel)) {
		const parsed = parseCancels(args.cancel);
		if (!Array.isArray(parsed)) return parsed;
		cancels = parsed;
	} else {
		const task = trimmed(args.task);
		if (!task) return err("action=cancel requires task (or cancel array) with base revision");
		const base = positiveInt(args.base);
		if (base === null) return err(`action=cancel for '${task}' requires a positive integer base revision`);
		cancels = [{ stepId: task, baseRev: base }];
	}
	if (cancels.length === 0) return err("action=cancel requires at least one task to cancel");
	const result = await handle.applyEdit({ approval: editApproval(deps, options, true), cancel: cancels });
	if (!result.ok) return err(result.reason);
	const cancelledSteps = result.cancelled.map((entry) => entry.stepId);
	return {
		kind: "ok",
		output: `cancelled task(s) [${cancelledSteps.join(", ")}] in collective ${handle.collectiveId} (entry ${result.entryId}).`,
		details: {
			action: "cancel",
			collective: handle.collectiveId,
			ledger: handle.ledgerId,
			entryId: result.entryId,
			cancelledSteps,
			cancelled: result.cancelled,
		},
	};
}

async function reviseOrRewire(
	deps: GraphToolDeps,
	action: "revise" | "rewire",
	args: Record<string, unknown>,
	handle: LiveCollectiveHandle,
	options: ToolInvokeOptions | undefined,
): Promise<ToolResult> {
	const onRunning = args.on_running === undefined ? "refuse" : args.on_running;
	if (onRunning !== "refuse" && onRunning !== "restart")
		return err(`on_running must be 'refuse' or 'restart'; got '${String(onRunning)}'`);
	const revise: LiveGraphReviseTask[] = [];
	let rewire: LiveGraphRewireTask[] = [];
	let cancels: LiveGraphCancelTask[] = [];
	if (Array.isArray(args.revise)) {
		for (const item of args.revise) {
			if (!isRecord(item) || trimmed(item.task).length === 0) return err("each revise entry requires a non-empty task id");
			const base = positiveInt(item.base);
			if (base === null) return err(`revise for '${String(item.task)}' requires a positive integer base revision`);
			const writes = item.writes === undefined ? undefined : stringList(item.writes);
			if (item.writes !== undefined && writes === null)
				return err(`revise writes for '${String(item.task)}' must be a string array`);
			const dependsOn = item.depends_on === undefined ? undefined : stringList(item.depends_on);
			if (item.depends_on !== undefined && dependsOn === null)
				return err(`revise depends_on for '${String(item.task)}' must be a string array`);
			revise.push({
				stepId: trimmed(item.task),
				baseRev: base,
				onRunning,
				...(typeof item.prompt === "string" ? { task: item.prompt } : {}),
				...(writes ? { writes } : {}),
				...(dependsOn ? { dependencies: dependsOn } : {}),
			});
		}
	}
	if (Array.isArray(args.rewire)) {
		const parsed = parseRewires(args.rewire);
		if (!Array.isArray(parsed)) return parsed;
		rewire = parsed;
	}
	if (Array.isArray(args.cancel)) {
		const parsed = parseCancels(args.cancel);
		if (!Array.isArray(parsed)) return parsed;
		cancels = parsed;
	}
	if (revise.length === 0 && rewire.length === 0 && cancels.length === 0) {
		const task = trimmed(args.task);
		if (!task)
			return err(
				`action=${action} requires task + base (or ${action === "rewire" ? "rewire" : "revise/rewire/cancel"} arrays)`,
			);
		const base = positiveInt(args.base);
		if (base === null) return err(`action=${action} for '${task}' requires a positive integer base revision`);
		const prompt = trimmed(args.message) || undefined;
		const writes = args.writes === undefined ? undefined : stringList(args.writes);
		if (args.writes !== undefined && writes === null) return err("writes must be a string array");
		const dependsOn = args.depends_on === undefined ? undefined : stringList(args.depends_on);
		if (args.depends_on !== undefined && dependsOn === null) return err("depends_on must be a string array");
		if (action === "rewire") {
			if (dependsOn === null || dependsOn === undefined) return err("action=rewire requires a depends_on string array");
			rewire.push({ stepId: task, baseRev: base, dependencies: dependsOn });
		} else if (
			onRunning === "refuse" &&
			prompt === undefined &&
			writes === undefined &&
			dependsOn !== undefined &&
			dependsOn !== null
		) {
			rewire.push({ stepId: task, baseRev: base, dependencies: dependsOn });
		} else if (prompt !== undefined || writes !== undefined || dependsOn !== undefined) {
			revise.push({
				stepId: task,
				baseRev: base,
				onRunning,
				...(prompt === undefined ? {} : { task: prompt }),
				...(writes ? { writes } : {}),
				...(dependsOn ? { dependencies: dependsOn } : {}),
			});
		} else {
			return err("action=revise requires at least one of message, writes, or depends_on");
		}
	}
	const result = await handle.applyEdit({
		approval: editApproval(deps, options, true),
		revise,
		rewire,
		cancel: cancels,
	});
	if (!result.ok) return err(result.reason);
	const revisedSteps = result.revised.map((entry) => entry.stepId);
	const rewiredSteps = result.rewired.map((entry) => entry.stepId);
	const cancelledSteps = result.cancelled.map((entry) => entry.stepId);
	return {
		kind: "ok",
		output: `updated collective ${handle.collectiveId} (entry ${result.entryId}): revised=[${revisedSteps.join(", ")}] rewired=[${rewiredSteps.join(", ")}] cancelled=[${cancelledSteps.join(", ")}].`,
		details: {
			action,
			collective: handle.collectiveId,
			ledger: handle.ledgerId,
			entryId: result.entryId,
			revisedSteps,
			rewiredSteps,
			cancelledSteps,
			restartedSteps: result.revised.filter((entry) => entry.restarted).map((entry) => entry.stepId),
			revised: result.revised,
			rewired: result.rewired,
			cancelled: result.cancelled,
		},
	};
}

function selectProposalAgent(
	specs: ReadonlyArray<AgentSpec>,
	overrideAgent: string | undefined,
	writes: ReadonlyArray<string>,
): { agentId: string; authority: AgentAutomationAuthority; contract: AgentSpec["resultContract"]["kind"] } {
	const valid = (spec: AgentSpec | undefined): AgentAutomationAuthority | null =>
		spec !== undefined && (AGENT_AUTOMATION_AUTHORITIES as ReadonlyArray<string>).includes(spec.capabilityClass)
			? (spec.capabilityClass as AgentAutomationAuthority)
			: null;
	const picked =
		(overrideAgent ? specs.find((s) => s.id === overrideAgent) : undefined) ??
		(writes.length === 0
			? (specs.find((s) => s.id === "scout") ?? specs.find((s) => s.capabilityClass === "read-only"))
			: (specs.find((s) => s.id === "coder") ?? specs.find((s) => s.capabilityClass === "workspace-edit")));
	const authority = valid(picked);
	if (picked !== undefined && authority !== null)
		return { agentId: picked.id, authority, contract: picked.resultContract.kind };
	return writes.length === 0
		? { agentId: overrideAgent ?? "scout", authority: "read-only", contract: "scout-report" }
		: { agentId: overrideAgent ?? "coder", authority: "workspace-edit", contract: "code-report" };
}

async function admitProposal(
	deps: GraphToolDeps,
	args: Record<string, unknown>,
	handle: LiveCollectiveHandle,
	options: ToolInvokeOptions | undefined,
): Promise<ToolResult> {
	const proposalId = trimmed(args.proposal_id);
	if (!proposalId) return err("action=admit_proposal requires proposal_id");
	const view = heldLedger(handle.ledgerId)?.collective(handle.collectiveId);
	if (view === undefined) return err(`collective '${handle.collectiveId}' ledger state is unavailable`);
	const proposal = view.board.proposals.find((candidate) => candidate.id === proposalId);
	if (proposal === undefined) return err(`proposal '${proposalId}' does not exist in ${handle.collectiveId}`);
	if (proposal.status !== "pending") return err(`proposal '${proposalId}' is already ${proposal.status}`);
	const specs = deps.getAgentSpecs?.() ?? [];
	const overrideAgent = trimmed(args.agent) || undefined;
	const additions: LiveGraphAddTask[] = [];
	for (const task of proposal.tasks) {
		const picked = selectProposalAgent(specs, overrideAgent, task.writes);
		const isReadOnly =
			(picked.authority === "read-only" || picked.authority === "verification") && task.writes.length === 0;
		const executionRole = isReadOnly ? ("explorer" as const) : ("builder" as const);
		let intent: DispatchRequest["intent"];
		if (task.writes.length > 0) {
			const normalized = normalizeDispatchIntent({ write_roots: [...task.writes] }, new Map());
			if (!normalized.ok)
				return err(`proposal '${proposalId}' task '${task.key}' has invalid writes: ${normalized.message}`);
			intent = normalized.intent;
		}
		additions.push({
			step: {
				id: task.key,
				kind: "agent",
				agentId: picked.agentId,
				executionRole,
				scope: isReadOnly ? "readonly" : "workspace",
				expectedResultContract: picked.contract,
				requestedAuthority: picked.authority,
				approvedAuthority: picked.authority,
				dependencies: [...task.dependsOn],
				task: task.title,
				...(task.writes.length > 0 ? { writes: [...task.writes] } : {}),
			},
			request: {
				agentId: picked.agentId,
				executionRole,
				task: task.title,
				...(intent === undefined ? {} : { intent }),
			},
		});
	}
	const allReadOnly = additions.every(({ step }) => step.scope === "readonly" && (step.writes?.length ?? 0) === 0);
	const approval = editApproval(deps, options, allReadOnly);
	const result = await handle.applyEdit({ ...(approval ? { approval } : {}), add: additions, refs: [proposalId] });
	if (!result.ok) return err(result.reason);
	const addedSteps = result.added.map((entry) => entry.stepId);
	return {
		kind: "ok",
		output: `admitted proposal ${proposalId} into collective ${handle.collectiveId} (entry ${result.entryId}): added [${addedSteps.join(", ")}].`,
		details: {
			action: "admit_proposal",
			collective: handle.collectiveId,
			ledger: handle.ledgerId,
			proposalId,
			entryId: result.entryId,
			addedSteps,
			added: result.added,
		},
	};
}

async function refuseProposal(args: Record<string, unknown>, handle: LiveCollectiveHandle): Promise<ToolResult> {
	const proposalId = trimmed(args.proposal_id);
	if (!proposalId) return err("action=refuse_proposal requires proposal_id");
	const reason = trimmed(args.reason) || trimmed(args.message);
	if (!reason) return err("action=refuse_proposal requires a non-empty reason");
	const result = await handle.refuseProposal(proposalId, reason);
	if (!result.ok) return err(result.reason);
	return {
		kind: "ok",
		output: `refused proposal ${proposalId} in collective ${handle.collectiveId} (entry ${result.entryId}): ${reason}.`,
		details: {
			action: "refuse_proposal",
			collective: handle.collectiveId,
			ledger: handle.ledgerId,
			proposalId,
			entryId: result.entryId,
			reason,
		},
	};
}

export function createGraphTool(deps: GraphToolDeps): BuiltinToolSurface {
	return {
		...graphToolSurface,
		async run(args, options): Promise<ToolResult> {
			const action = trimmed(args.action);
			if (
				action !== "revise" &&
				action !== "rewire" &&
				action !== "cancel" &&
				action !== "admit_proposal" &&
				action !== "refuse_proposal"
			) {
				return err(`action must be revise, rewire, cancel, admit_proposal, or refuse_proposal; got '${action}'`);
			}
			const resolved = resolveHandle(deps, trimmed(args.target), options);
			if (!resolved.ok) return resolved.result;
			if (action === "cancel") return cancelTasks(deps, args, resolved.handle, options);
			if (action === "admit_proposal") return admitProposal(deps, args, resolved.handle, options);
			if (action === "refuse_proposal") return refuseProposal(args, resolved.handle);
			return reviseOrRewire(deps, action, args, resolved.handle, options);
		},
	};
}
