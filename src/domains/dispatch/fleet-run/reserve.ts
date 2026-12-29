// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { DispatchPlanTaskResolution, DispatchRequest } from "../contract.js";
import { type ExecutionPlan, type ExecutionPlanAgentStep, executionPlanWaves } from "../execution-plan.js";
import { withRunRole } from "../execution-role.js";
import { fleetStepIntent } from "../fleet-step-run.js";
import { type FleetRunScope, stepRequestOrigin } from "./scope.js";

export function withFleetProposals(
	fleet: Pick<
		FleetRunScope,
		| "workspaceRoot"
		| "fleetWorktree"
		| "input"
		| "decisionRefs"
		| "fleetRootId"
		| "agents"
		| "dispatch"
		| "proposalMembers"
	>,
	reservedPlan: ExecutionPlan,
	steps: ReadonlyArray<ExecutionPlanAgentStep>,
	workers: ReadonlyArray<{ memberId: string; resolution: DispatchPlanTaskResolution }>,
) {
	if (!steps.some((step) => step.plan?.proposals)) return { members: workers, waves: reservedPlan.waves };
	const { workspaceRoot, input, decisionRefs, fleetRootId, agents, dispatch, proposalMembers } = fleet;
	const tasks: Array<{ memberId: string; resolution: DispatchPlanTaskResolution }> = [];
	const memberIds = new Set(reservedPlan.steps.map((step) => step.id));
	const byId = new Map(steps.map((step) => [step.id, step]));
	for (const worker of workers) {
		const step = byId.get(worker.memberId);
		if (!step) throw new Error(`fleet has no step '${worker.memberId}'`);
		const members: Array<{ memberId: string; request: DispatchRequest }> = [];
		if (step.plan?.proposals === true) {
			for (const [index, agentId] of step.plan.roster.entries()) {
				let memberId = `proposal:${step.id}:${index}`;
				while (memberIds.has(memberId)) memberId = `proposal:${memberId}`;
				memberIds.add(memberId);
				const request: DispatchRequest = withRunRole(
					{
						agentId,
						task: step.task,
						cwd: workspaceRoot,
						...(fleet.fleetWorktree ? { fleetWorktree: fleet.fleetWorktree } : {}),
						...stepRequestOrigin(input),
						...fleetStepIntent(step.writes, input.intent),
						...(decisionRefs.length > 0 ? { decisionRefs } : {}),
						readOnly: true,
						lineage: { parentRunId: fleetRootId, rootRunId: fleetRootId, attempt: 0, depth: 1 },
						// A proposal is an explorer's prose, not a builder report.
						resultContractOverride: { kind: "text-report" },
						...(input.turnConstraints !== undefined ? { turnConstraints: input.turnConstraints } : {}),
						...(step.route !== undefined ? { route: step.route } : {}),
					},
					(id) => agents.getSpec(id),
				);
				const resolution = dispatch.preview?.(request);
				if (!resolution) throw new Error(`fleet preflight cannot resolve proposal '${memberId}'`);
				members.push({ memberId, request });
				tasks.push({ memberId, resolution });
			}
		}
		proposalMembers.set(step.id, members);
		tasks.push(worker);
	}
	const resolutions = new Map(tasks.map((task) => [task.memberId, task.resolution]));
	const concurrency = Math.min(reservedPlan.maxWorkers, dispatch.maxWorkers?.() ?? reservedPlan.maxWorkers);
	const waves = reservedPlan.waves.flatMap((wave) => {
		const members = wave.flatMap((stepId) => proposalMembers.get(stepId) ?? []);
		const proposalWaves =
			members.length === 0
				? []
				: executionPlanWaves(
						members.map(({ memberId }) => {
							const endpoint = resolutions.get(memberId)?.endpoint;
							return { id: memberId, dependencies: [], ...(endpoint ? { endpoint } : {}) };
						}),
						concurrency,
					);
		return [...proposalWaves, wave];
	});
	return { members: tasks, waves };
}
