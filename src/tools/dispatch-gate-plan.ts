// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import * as agentives from "../domains/agentives/index.js";
import type { DispatchRequest } from "../domains/dispatch/contract.js";
import { type EvidencePacket, packetProvenance } from "../domains/dispatch/evidence-packet.js";
import type { GateDecisionArtifact } from "../domains/dispatch/gate-decisions.js";
import { narrowDispatchIntentToReadOnly, withDispatchIntentWriteRoots } from "../domains/dispatch/intent.js";
import type { RunGateSubjectRef } from "../domains/dispatch/types.js";
import {
	type BackgroundSwitch,
	type DispatchPlanLaunchInput,
	runDetached,
	startToolPlan,
	waitDispatchPlan,
} from "./dispatch-detach.js";
import type { VerifiedGateRun } from "./dispatch-gate-runs.js";
import type { DispatchCompeteSettings } from "./dispatch-types.js";
import type { OperatorMailChannel } from "./registry/contract.js";
import type { ToolResult, ToolResultDetails } from "./tool-spec.js";

export interface GatePlanOptions {
	background?: BackgroundSwitch | undefined;
	operatorMail?: OperatorMailChannel | undefined;
	detach?: boolean | undefined;
	onStarted?: (() => void) | undefined;
}

/** A decider inherits the caller's limits and read scope, never the builder's writes, checks or route. */
export function gateDeciderScope(
	base: DispatchRequest,
	seat: DispatchCompeteSettings["judge"],
	scope = narrowDispatchIntentToReadOnly(base.intent ?? withDispatchIntentWriteRoots(undefined, [])),
) {
	const keys = [
		"budget",
		"record",
		"cwd",
		"turnConstraints",
		"plan",
		"parentToolCallId",
		"rootRequestOrigin",
		"decisionRefs",
	] as const;
	return {
		...Object.fromEntries(keys.filter((key) => base[key] !== undefined).map((key) => [key, base[key]])),
		readOnly: true as const,
		intent: scope.verification.length ? { ...scope, verification: [] } : scope,
		...(seat?.route !== undefined ? { route: seat.route } : {}),
		...(seat?.host ? { host: seat.host } : {}),
		...(seat?.hosts ? { hosts: [...seat.hosts] } : {}),
	};
}

/** Replace only the preview stub: a live revision is still part of the decider's task. */
export function withGatePacket(
	request: DispatchRequest,
	preview: string | undefined,
	task: string,
	subjects: RunGateSubjectRef[],
	packet: EvidencePacket,
): DispatchRequest {
	if (!request.gate) throw new Error("gate decider has no gate provenance");
	return {
		...request,
		task: request.task === preview ? task : `${task}\n\n${request.task}`,
		gate: { ...request.gate, subjects, packet: packetProvenance(packet) },
	};
}

export async function runGatePlan(
	plan: DispatchPlanLaunchInput,
	options: GatePlanOptions,
	recovered?: ReadonlyMap<string, Pick<VerifiedGateRun, "record">>,
	teams: Iterable<agentives.PeerCollective> = [],
) {
	if (options.detach) return runDetached(plan, options.onStarted);
	const { deps, mode } = plan;
	const configured = deps.getSandboxIsolation?.();
	const launch = startToolPlan(plan, false);
	const result = await waitDispatchPlan(deps, launch, options);
	const runs = launch.runs();
	const role = mode === "review" ? "builder" : mode === "council" ? "member" : "candidate";
	const subjects = runs.filter(({ receipt }) => receipt.gate?.role === role);
	// A sandboxed retry cannot upgrade a subject whose sealed envelope did not confine writes.
	const open = [...(plan.resume?.replayed?.keys() ?? [])].some(
		(id) => id.startsWith(`${role}-`) && !recovered?.get(id)?.record.settled.envelope?.sandbox?.confinesWrites,
	);
	const isolation: agentives.ContestIsolation =
		open || (deps.getSandboxIsolation && configured !== "enforced")
			? "unenforced"
			: agentives.contestIsolationOf(subjects.map(({ receipt }) => ({ sandbox: receipt.safety?.sandbox })));
	const board = plan.compete?.contest ? null : agentives.renderCompetitorsBoard(launch.collective(), isolation, teams);
	return { kind: "settled" as const, runs, result, isolation, board, expired: launch.expired() };
}

export type GateDecisionEntry = { artifact: GateDecisionArtifact; path: string };

export function gateDecisionDetails(decisions: ReadonlyArray<GateDecisionEntry>, needsDecision?: string) {
	return {
		decisions: decisions.map(({ artifact: { id, outcome, integrity }, path }) => ({
			id,
			outcome,
			path,
			digest: integrity.digest,
		})),
		...(needsDecision ? { needsDecision } : {}),
	};
}

export function gateResult(input: {
	mode: "review" | "council" | "compete";
	failed: boolean;
	summary: string;
	isolation: agentives.ContestIsolation;
	notes?: string;
	body: string;
	details: ToolResultDetails;
}): ToolResult {
	const { mode, failed, summary, isolation, notes, body, details } = input;
	const head = `${failed ? "dispatch: " : ""}${mode} gate ${summary}`;
	const notice = isolation === "unenforced" ? "\nisolation: unenforced (sandbox off or unavailable)" : "";
	const text = `${head}${notice}${notes ?? ""}\n\n${body}`;
	return failed ? { kind: "error", message: text, details } : { kind: "ok", output: text, details };
}
