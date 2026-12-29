// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Live collective graph edits (`graph`, behind the gateway). Calls the plan engine's `LiveCollectiveHandle`. */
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
	type LiveGraphReviseTask,
	type LiveGraphRewireTask,
	liveEditApproval,
} from "../domains/dispatch/live-collectives.js";
import { runPlacement } from "../domains/dispatch/report-words.js";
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

const err = (msg: string): ToolResult => ({ kind: "error", message: `graph: ${msg}` });
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const posInt = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : null);
const strList = (v: unknown) =>
	Array.isArray(v) && v.every((x) => typeof x === "string") ? v.map((x) => x.trim()).filter(Boolean) : null;

function parseEntries<T>(
	raw: unknown,
	label: string,
	build: (item: Record<string, unknown>, id: string, base: number) => T | ToolResult,
): T[] | ToolResult {
	if (!Array.isArray(raw)) return [];
	const out: T[] = [];
	for (const item of raw) {
		const id = isRecord(item) ? str(item.task) : "";
		const base = isRecord(item) ? posInt(item.base) : null;
		if (!id) return err(`each ${label} entry requires a non-empty task id`);
		if (base === null) return err(`${label} for '${id}' requires a positive integer base revision`);
		const built = build(item as Record<string, unknown>, id, base);
		if (isRecord(built) && "kind" in built) return built as ToolResult;
		out.push(built as T);
	}
	return out;
}

function pickAgent(specs: ReadonlyArray<AgentSpec>, override: string | undefined, writes: ReadonlyArray<string>) {
	const ro = writes.length === 0;
	const found =
		(override ? specs.find((s) => s.id === override) : undefined) ??
		specs.find((s) => s.id === (ro ? "scout" : "coder")) ??
		specs.find((s) => s.capabilityClass === (ro ? "read-only" : "workspace-edit"));
	if (found && (AGENT_AUTOMATION_AUTHORITIES as ReadonlyArray<string>).includes(found.capabilityClass))
		return {
			agentId: found.id,
			authority: found.capabilityClass as AgentAutomationAuthority,
			contract: found.resultContract.kind,
		};
	return ro
		? { agentId: override ?? "scout", authority: "read-only" as const, contract: "scout-report" as const }
		: { agentId: override ?? "coder", authority: "workspace-edit" as const, contract: "code-report" as const };
}

async function applyEditAction(
	deps: GraphToolDeps,
	action: "revise" | "rewire" | "cancel",
	args: Record<string, unknown>,
	handle: LiveCollectiveHandle,
	options: ToolInvokeOptions | undefined,
): Promise<ToolResult> {
	const onRunning = args.on_running ?? "refuse";
	if (onRunning !== "refuse" && onRunning !== "restart") return err("on_running must be 'refuse' or 'restart'");
	if (action === "cancel" && (args.revise !== undefined || args.rewire !== undefined))
		return err("cancel cannot revise or rewire tasks; use action=revise for a mixed edit");
	if (action === "rewire" && (args.revise !== undefined || args.cancel !== undefined))
		return err("rewire takes only dependency edits; use action=revise for a mixed edit");
	const hasArrays = [args.revise, args.rewire, args.cancel].some((v) => Array.isArray(v) && v.length);
	const single = hasArrays
		? null
		: {
				task: args.task,
				base: args.base,
				...(str(args.message) ? { prompt: str(args.message) } : {}),
				...(args.writes !== undefined ? { writes: args.writes } : {}),
				...(args.depends_on !== undefined ? { depends_on: args.depends_on } : {}),
			};
	const asRewire =
		single !== null &&
		(action === "rewire" ||
			(action === "revise" &&
				onRunning === "refuse" &&
				!single.prompt &&
				single.writes === undefined &&
				single.depends_on !== undefined));
	if (
		single &&
		action === "revise" &&
		!asRewire &&
		!single.prompt &&
		single.writes === undefined &&
		single.depends_on === undefined
	)
		return err(
			!str(single.task)
				? "action=revise requires task + base"
				: posInt(single.base) === null
					? `action=revise for '${str(single.task)}' requires positive integer base`
					: "action=revise requires message, writes, or depends_on",
		);
	const revise = parseEntries<LiveGraphReviseTask>(
		hasArrays ? args.revise : action === "revise" && !asRewire ? [single] : [],
		"revise",
		(item, stepId, baseRev) => {
			const writes = item.writes === undefined ? undefined : strList(item.writes);
			const depsList = item.depends_on === undefined ? undefined : strList(item.depends_on);
			if ((item.writes !== undefined && !writes) || (item.depends_on !== undefined && !depsList))
				return err(`revise for '${stepId}' requires string arrays for writes/depends_on`);
			return {
				stepId,
				baseRev,
				onRunning,
				...(typeof item.prompt === "string" ? { task: item.prompt } : {}),
				...(writes ? { writes } : {}),
				...(depsList ? { dependencies: depsList } : {}),
			};
		},
	);
	if (!Array.isArray(revise)) return revise;
	const rewire = parseEntries<LiveGraphRewireTask>(
		hasArrays ? args.rewire : asRewire ? [single] : [],
		"rewire",
		(item, stepId, baseRev) => {
			const depsList = strList(item.depends_on);
			return depsList
				? { stepId, baseRev, dependencies: depsList }
				: err(`rewire for '${stepId}' requires depends_on array`);
		},
	);
	if (!Array.isArray(rewire)) return rewire;
	const cancel = parseEntries<LiveGraphCancelTask>(
		hasArrays ? args.cancel : action === "cancel" ? [single] : [],
		"cancel",
		(_i, stepId, baseRev) => ({ stepId, baseRev }),
	);
	if (!Array.isArray(cancel)) return cancel;
	const res = await handle.applyEdit({
		approval: liveEditApproval(
			options?.approval,
			deps.getOperatorAutonomy?.() ?? deps.getAutonomy?.() ?? "default",
			true,
		),
		revise,
		rewire,
		cancel,
	});
	if (!res.ok) return err(res.reason);
	const revisedSteps = res.revised.map((e) => e.stepId);
	const rewiredSteps = res.rewired.map((e) => e.stepId);
	const cancelledSteps = res.cancelled.map((e) => e.stepId);
	return {
		kind: "ok",
		output: `updated collective ${handle.collectiveId} (entry ${res.entryId}): revised=[${revisedSteps.join(", ")}] rewired=[${rewiredSteps.join(", ")}] cancelled=[${cancelledSteps.join(", ")}].`,
		details: {
			action,
			collective: handle.collectiveId,
			ledger: handle.ledgerId,
			entryId: res.entryId,
			revisedSteps,
			rewiredSteps,
			cancelledSteps,
			restartedSteps: res.revised.filter((e) => e.restarted).map((e) => e.stepId),
			revised: res.revised,
			rewired: res.rewired,
			cancelled: res.cancelled,
		},
	};
}

async function decideProposal(
	deps: GraphToolDeps,
	action: "admit_proposal" | "refuse_proposal",
	args: Record<string, unknown>,
	handle: LiveCollectiveHandle,
	options: ToolInvokeOptions | undefined,
): Promise<ToolResult> {
	const proposalId = str(args.proposal_id);
	if (!proposalId) return err(`action=${action} requires proposal_id`);
	if (action === "refuse_proposal") {
		const reason = str(args.reason) || str(args.message);
		if (!reason) return err("action=refuse_proposal requires a non-empty reason");
		const res = await handle.refuseProposal(proposalId, reason);
		return res.ok
			? {
					kind: "ok",
					output: `refused proposal ${proposalId} in collective ${handle.collectiveId} (entry ${res.entryId}): ${reason}.`,
					details: {
						action,
						collective: handle.collectiveId,
						ledger: handle.ledgerId,
						proposalId,
						entryId: res.entryId,
						reason,
					},
				}
			: err(res.reason);
	}
	const proposal = heldLedger(handle.ledgerId)
		?.collective(handle.collectiveId)
		?.board.proposals.find((c) => c.id === proposalId);
	if (!proposal) return err(`proposal '${proposalId}' does not exist in ${handle.collectiveId}`);
	if (proposal.status !== "pending") return err(`proposal '${proposalId}' is already ${proposal.status}`);
	const specs = deps.getAgentSpecs?.() ?? [];
	const override = str(args.agent) || undefined;
	const add: LiveGraphAddTask[] = [];
	for (const t of proposal.tasks) {
		const p = pickAgent(specs, override, t.writes);
		const ro = (p.authority === "read-only" || p.authority === "verification") && t.writes.length === 0;
		const role = ro ? ("explorer" as const) : ("builder" as const);
		let intent: DispatchRequest["intent"];
		if (t.writes.length) {
			const norm = normalizeDispatchIntent({ write_roots: [...t.writes] }, new Map());
			if (!norm.ok) return err(`proposal '${proposalId}' task '${t.key}' has invalid writes: ${norm.message}`);
			intent = norm.intent;
		}
		add.push({
			step: {
				id: t.key,
				kind: "agent",
				agentId: p.agentId,
				executionRole: role,
				scope: ro ? "readonly" : "workspace",
				expectedResultContract: p.contract,
				requestedAuthority: p.authority,
				approvedAuthority: p.authority,
				dependencies: [...t.dependsOn],
				task: t.title,
				...(t.writes.length ? { writes: [...t.writes] } : {}),
			},
			request: { agentId: p.agentId, executionRole: role, task: t.title, ...(intent ? { intent } : {}) },
		});
	}
	const approval = liveEditApproval(
		options?.approval,
		deps.getOperatorAutonomy?.() ?? deps.getAutonomy?.() ?? "default",
		add.every(({ step }) => step.scope === "readonly" && !step.writes?.length),
	);
	const res = await handle.applyEdit({ ...(approval ? { approval } : {}), add, refs: [proposalId] });
	if (!res.ok) return err(res.reason);
	const addedSteps = res.added.map((e) => e.stepId);
	return {
		kind: "ok",
		output: `admitted proposal ${proposalId} into collective ${handle.collectiveId} (entry ${res.entryId}): added [${addedSteps.join(", ")}].`,
		details: {
			action,
			collective: handle.collectiveId,
			ledger: handle.ledgerId,
			proposalId,
			entryId: res.entryId,
			addedSteps,
			added: res.added,
		},
	};
}

export function createGraphTool(deps: GraphToolDeps): BuiltinToolSurface {
	return {
		...graphToolSurface,
		async run(args, options): Promise<ToolResult> {
			const action = args.action;
			if (
				action !== "revise" &&
				action !== "rewire" &&
				action !== "cancel" &&
				action !== "admit_proposal" &&
				action !== "refuse_proposal"
			)
				return err(`action must be revise, rewire, cancel, admit_proposal, or refuse_proposal; got '${action}'`);
			const target = str(args.target);
			if (!target) return err("missing target (collective id or member run id)");
			const caller = options?.sessionId ?? deps.dispatch.owner?.().sessionId ?? null;
			const registry = deps.dispatch.collectives;
			const collective = registry?.get(target);
			const resolved = editableCollective(registry, collective ? { collective: target } : { runId: target }, caller);
			if (!resolved.ok) return err(resolved.reason);
			const result =
				action === "admit_proposal" || action === "refuse_proposal"
					? await decideProposal(deps, action, args, resolved.handle, options)
					: await applyEditAction(deps, action, args, resolved.handle, options);
			if (collective || result.kind !== "ok") return result;
			const member = deps.dispatch.getRun(target);
			return member ? { ...result, output: `${result.output}\nTarget run ${member.id} ${runPlacement(member)}` } : result;
		},
	};
}
