// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, rejects, strictEqual, throws } from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import type { DomainContext, DomainName } from "../../src/core/domain-loader.js";
import { setAutonomousCommitProcess } from "../../src/core/git-commit-attribution.js";
import { HEADLESS_PERMISSION_DENIED_REASON } from "../../src/core/headless-permission.js";
import { presentationTier, setPresentationTier } from "../../src/core/presentation-tier.js";
import { processBirthToken } from "../../src/core/process-identity.js";
import { validateSettings } from "../../src/core/settings-validate.js";
import { storeGrantBoundaries } from "../../src/core/store-paths.js";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { closeCollective, hostLedger, openPeerCollective } from "../../src/domains/agentives/index.js";
import type { Playbook } from "../../src/domains/agents/playbook.js";
import type { AgentSpec } from "../../src/domains/agents/spec.js";
import { captureWorkerContext } from "../../src/domains/context/worker/snapshot.js";
import {
	admit,
	createCapacityAdmissionController,
	foregroundEndpointBlock,
} from "../../src/domains/dispatch/admission.js";
import { AdmissionCanceledError, AdmissionTimedOutError } from "../../src/domains/dispatch/admission-error.js";
import type { AdmissionQueueRequest } from "../../src/domains/dispatch/admission-queue.js";
import { createAdmissionQueue } from "../../src/domains/dispatch/admission-queue.js";
import { admissionWriteBoundaries } from "../../src/domains/dispatch/admission-scope.js";
import { routeValidationProjection } from "../../src/domains/dispatch/attempt-admit.js";
import { failAttemptSeat, seatAttempt } from "../../src/domains/dispatch/attempt-ledger.js";
import { assessCapabilityMismatch } from "../../src/domains/dispatch/capability-match.js";
import type { CapacityLease } from "../../src/domains/dispatch/capacity-lease.js";
import {
	acquireCapacityLeaseUnsafe,
	capacityLeaseUsage,
	capacityStateLockPath,
	claimLeaseCacheLane,
	claimMainCacheLane,
	endpointCapacityHolders,
	endpointCapacityUsage,
	observeCapacityUse,
	readCapacityStateUnsafe,
	releaseMainCacheLanes,
	withAdmissionLockSync,
	writeCapacityStateUnsafe,
} from "../../src/domains/dispatch/capacity-lease.js";
import type { DispatchRequest } from "../../src/domains/dispatch/contract.js";
import { type AgentRoleFacts, agentRoleFactsResolver } from "../../src/domains/dispatch/execution-role.js";
import { NEVER_STARTED_WORDS, workerFailureHeadline } from "../../src/domains/dispatch/failure-headline.js";
import type { FleetRunLauncher, FleetRunLaunchInput } from "../../src/domains/dispatch/fleet-run-launcher.js";
import { compileFleetRunPreview, fleetRouteResolver } from "../../src/domains/dispatch/fleet-run-preview.js";
import {
	isBoundedGateRolePrompt,
	REVIEWER_GATE_PROMPT,
	reviewerGatePrompt,
} from "../../src/domains/dispatch/gate-role-prompts.js";
import { normalizeDispatchIntent } from "../../src/domains/dispatch/intent.js";
import {
	architectPlanOutsideWriteRoots,
	classifyDispatchIntentCompatibility,
} from "../../src/domains/dispatch/intent-compatibility.js";
import {
	declaredScopeReplacementDiagnostic,
	inferredScopeParentTokenNotice,
	resolveDispatchPathScope,
} from "../../src/domains/dispatch/path-scope.js";
import { createFleetPlacementPreviewResolver } from "../../src/domains/dispatch/placement.js";
import {
	createDispatchReservation,
	planQueueSlot,
	rebindDispatchReservationMember,
	releaseDispatchReservation,
	releaseDispatchReservationMemberAsync,
	sweepDispatchReservationsAtStartup,
} from "../../src/domains/dispatch/reservation-store.js";
import { flushRunFeed, readRunFeed } from "../../src/domains/dispatch/run-feed.js";
import {
	DISPATCH_BRIEFING_MAX_BYTES,
	INTERNAL_DISPATCH_BRIEFING_MAX_BYTES,
	validateJobSpec,
} from "../../src/domains/dispatch/validation.js";
import type { SpawnedWorker } from "../../src/domains/dispatch/worker-spawn.js";
import { joinWriterSet, WriterSetBusyError, writerSetConflict } from "../../src/domains/dispatch/writer-set.js";
import { openAuthStorage } from "../../src/domains/providers/auth/index.js";
import { endpointCapacityFor } from "../../src/domains/providers/endpoint-capacity.js";
import {
	EMPTY_CAPABILITIES,
	type ProvidersContract,
	type RuntimeDescriptor,
} from "../../src/domains/providers/index.js";
import { quotaSharedStatePath } from "../../src/domains/providers/quota/shared-state.js";
import { credentialFingerprint } from "../../src/domains/providers/quota/types.js";
import claudeCodeRuntime from "../../src/domains/providers/runtimes/claude/claude-code.js";
import anthropic from "../../src/domains/providers/runtimes/cloud/anthropic.js";
import copilotSdkRuntime from "../../src/domains/providers/runtimes/copilot/copilot-sdk.js";
import { isSubset, READONLY_SCOPE, WORKSPACE_SCOPE } from "../../src/domains/safety/scope.js";
import { createFleetRegistry } from "../../src/domains/scheduling/cluster.js";
import { createSchedulingBundle } from "../../src/domains/scheduling/extension.js";
import { validateEngineToolArguments } from "../../src/engine/ai.js";
import { stripTerminalSequences } from "../../src/engine/tui.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { planLimits, planRouteSources, readDispatchPlan } from "../../src/interactive/dispatch-plan-summary.js";
import { islandParts } from "../../src/interactive/permission-card-rows.js";
import type { AutonomyLevel } from "../../src/lib/autonomy/autonomy.js";
import type { WorkerSpec } from "../../src/lib/worker-wire/spec-contract.js";
import { wireParameterSchema } from "../../src/tools/agent-tools.js";
import { builtin } from "../../src/tools/builtin-tool-catalog.js";
import { createDispatchTool } from "../../src/tools/dispatch.js";
import {
	competeSettingsFromArgs,
	councilSettingsFromArgs,
	reviewSettingsFromArgs,
} from "../../src/tools/dispatch-admission/settings.js";
import { createDispatchAdmissionController } from "../../src/tools/dispatch-admission.js";
import { dispatchRequestsFromArgs, taskForbidsWritesRefusal } from "../../src/tools/dispatch-arguments.js";
import { normalizeDispatchAdmission } from "../../src/tools/dispatch-normalize.js";
import { describeDispatchPlan } from "../../src/tools/dispatch-plan.js";
import type { DispatchPlaybookPort } from "../../src/tools/dispatch-playbook.js";
import {
	buildDispatchParameters,
	COORDINATOR_DISPATCH_ARGUMENTS,
	coordinatorDispatchParameters,
} from "../../src/tools/dispatch-schema.js";
import type { DispatchToolDeps } from "../../src/tools/dispatch-types.js";
import { createGatewayTool } from "../../src/tools/gateway/index.js";
import { createRegistry } from "../../src/tools/registry.js";
import {
	isolateDispatchState,
	makeDispatchBundle,
	observedReadEvents,
	restoreDispatchState,
} from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";

const CAPTURED_HEARTBEAT_MS = 3_600_000;
const queued = (id: string, priority = 0): AdmissionQueueRequest<string> => ({
	requestId: id,
	assignmentId: id,
	priority,
	queuedAt: 10,
	deadlineAt: 1_000,
	planId: null,
	planOrder: null,
	value: id,
});
const agent = (id: string, capabilityClass: AgentSpec["capabilityClass"]): AgentSpec =>
	({ id, capabilityClass }) as AgentSpec;
const localLimits = (n: number) => ({ global: n, hosts: { local: n }, endpoints: {} });
const storedLeaseIds = (): string[] => readCapacityStateUnsafe().leases.map((lease) => lease.leaseId);
const capacityLimit = (capacity: ReturnType<typeof endpointCapacityFor>): number => {
	if (capacity === null) throw new TypeError("expected endpoint capacity");
	return capacity.limit;
};
const settingsWith = (mutate?: (s: typeof DEFAULT_SETTINGS) => void): typeof DEFAULT_SETTINGS => {
	const settings = structuredClone(DEFAULT_SETTINGS);
	mutate?.(settings);
	return settings;
};
const isDomainContext = (v: DomainContext | Parameters<typeof dispatchStubContext>[0]): v is DomainContext =>
	v !== undefined && "getContract" in v && typeof v.getContract === "function";
async function withBundle<T>(
	ctxOrOpts: DomainContext | Parameters<typeof dispatchStubContext>[0],
	bundleOpts: Parameters<typeof makeDispatchBundle>[1],
	fn: (bundle: ReturnType<typeof makeDispatchBundle>, ctx: DomainContext) => T | Promise<T>,
): Promise<T> {
	const ctx = isDomainContext(ctxOrOpts) ? ctxOrOpts : dispatchStubContext(ctxOrOpts);
	const bundle = makeDispatchBundle(ctx, bundleOpts);
	await bundle.extension.start();
	try {
		return await fn(bundle, ctx);
	} finally {
		await bundle.extension.stop?.();
	}
}
const dispatchTool = (
	bundle: ReturnType<typeof makeDispatchBundle>,
	ctx: DomainContext,
	autonomy: AutonomyLevel = "yolo",
	extra: Partial<DispatchToolDeps> = {},
) =>
	builtin(
		createDispatchTool({
			dispatch: bundle.contract,
			getAgentSpecs: () => ctx.getContract("agents")?.listSpecs() ?? [],
			getAutonomy: () => autonomy,
			...extra,
		}),
		{ path: "src/tools/dispatch.ts", scope: "core" },
	);
const admissionCtrl = (bundle: ReturnType<typeof makeDispatchBundle>, ctx: DomainContext, autonomy?: AutonomyLevel) =>
	createDispatchAdmissionController({
		dispatch: bundle.contract,
		getAgentSpecs: () => ctx.getContract("agents")?.listSpecs() ?? [],
		...(autonomy !== undefined ? { getAutonomy: () => autonomy } : {}),
	} as DispatchToolDeps);
const refusalOf = ({ state }: ReturnType<typeof admissionCtrl>, args: Record<string, unknown>): string | undefined => {
	const snapshot = state.trustedExecutionSnapshots.get(args);
	return snapshot?.kind === "refused" ? snapshot.message : undefined;
};
const fgBlock = (endpointKey: string, limit: number, leases: number, reservations: number, foregroundStreams: number) =>
	foregroundEndpointBlock({
		endpointKey,
		limits: { global: 4, hosts: {}, endpoints: { [endpointKey]: limit } },
		usage: {
			endpoints: { [endpointKey]: limit },
			endpointHolders: { [endpointKey]: { leases, reservations, foregroundStreams } },
		},
	});
function withTmpDir<T>(prefix: string, fn: (dir: string) => T): T {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	try {
		return fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
async function withTmpDirAsync<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	try {
		return await fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
const resolveScope = (req: Record<string, unknown>) =>
	resolveDispatchPathScope(req as unknown as Parameters<typeof resolveDispatchPathScope>[0]);
const CAP_SPECS: ReadonlyArray<AgentSpec> = [
	agent("verifier", "verification"),
	agent("debugger", "verification"),
	agent("scout", "read-only"),
	agent("coder", "workspace-edit"),
];
const CAP_CONTRACTS = {
	verifier: "verifier-report",
	debugger: "debugger-report",
	scout: "scout-report",
	coder: "mutation-report",
} as const;
const CAP_CLASS: Record<keyof typeof CAP_CONTRACTS, AgentSpec["capabilityClass"]> = {
	verifier: "verification",
	debugger: "verification",
	scout: "read-only",
	coder: "workspace-edit",
};
const checkMismatch = (
	agentId: keyof typeof CAP_CONTRACTS,
	task: string,
	extra: Partial<Parameters<typeof assessCapabilityMismatch>[0]> = {},
) =>
	assessCapabilityMismatch({
		agentId,
		capabilityClass: CAP_CLASS[agentId],
		task,
		autoSelected: false,
		resultContractKind: CAP_CONTRACTS[agentId],
		specs: CAP_SPECS,
		...extra,
	});
function makeSurveyPlaybook(
	root: string,
	body: string,
	scope: "readonly" | "workspace" | "worktree" = "readonly",
): Playbook {
	return {
		bounded: false,
		name: "survey",
		description: "Survey fixture",
		path: join(root, "survey.md"),
		body,
		maxWorkers: 1,
		budgetUsd: null,
		onFailure: "stop",
		steps: [{ kind: "agent", id: "survey", agent: "scout", scope, dependencies: [] }],
	} as unknown as Playbook;
}
function holdCapacityLockAsPeer(): () => void {
	const lockPath = `${capacityStateLockPath()}.lock`;
	mkdirSync(dirname(lockPath), { recursive: true });
	writeFileSync(lockPath, `${JSON.stringify({ host: hostname(), pid: process.ppid, at: new Date().toISOString() })}\n`);
	return () => rmSync(lockPath, { force: true });
}
function captureHeartbeat(t: TestContext): () => void {
	const beats: Array<() => void> = [];
	const realSetInterval = globalThis.setInterval;
	t.mock.method(globalThis, "setInterval", (cb: (...args: unknown[]) => void, delay: number, ...args: unknown[]) => {
		if (delay === CAPTURED_HEARTBEAT_MS) beats.push(() => cb(...args));
		return realSetInterval(cb, delay, ...args);
	});
	return () => {
		strictEqual(beats.length, 1, "one controller heartbeat was captured");
		beats[0]?.();
	};
}
function gateNextCapacityStoreWrite(): { reached: Promise<void>; open: () => void; restore: () => void } {
	const realOpen = fsPromises.open;
	const storeDir = dirname(capacityStateLockPath());
	let reach = (): void => {};
	const reached = new Promise<void>((r) => {
		reach = r;
	});
	let open = (): void => {};
	const opened = new Promise<void>((r) => {
		open = r;
	});
	let armed = true;
	fsPromises.open = (async (...args: Parameters<typeof fsPromises.open>) => {
		if (armed && dirname(String(args[0])) === storeDir) {
			armed = false;
			reach();
			await opened;
		}
		return realOpen(...args);
	}) as typeof fsPromises.open;
	syncBuiltinESMExports();
	return {
		reached,
		open,
		restore: () => {
			open();
			fsPromises.open = realOpen;
			syncBuiltinESMExports();
		},
	};
}
function failNextCapacityStoreRename(): { arm: () => void; restore: () => void } {
	const realRename = fs.renameSync;
	const statePath = capacityStateLockPath();
	let armed = false;
	fs.renameSync = (from: fs.PathLike, to: fs.PathLike): void => {
		if (armed && String(to) === statePath) {
			armed = false;
			throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
		}
		realRename(from, to);
	};
	syncBuiltinESMExports();
	return {
		arm: () => {
			armed = true;
		},
		restore: () => {
			fs.renameSync = realRename;
			syncBuiltinESMExports();
		},
	};
}
async function settledWithin<T>(promise: Promise<T>, turns: number): Promise<boolean> {
	let settled = false;
	void promise.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);
	for (let turn = 0; turn < turns && !settled; turn += 1) await sleep(5);
	return settled;
}

describe("dispatch admission boundary", () => {
	it("fills the s6 hosts batch by path before preview and seals the same host and model on the card", () => {
		const seen: DispatchRequest[] = [];
		const admission = createDispatchAdmissionController({
			dispatch: {
				preview(request: DispatchRequest) {
					seen.push(request);
					return {
						agentId: request.agentId,
						host: { id: request.host, kind: "ssh" },
						connectionId: "litellm",
						wireModelId: String(request.route).slice("litellm/".length),
					};
				},
				costCeilingUsd: () => 1,
			} as unknown as DispatchToolDeps["dispatch"],
			getAgentSpecs: () => CAP_SPECS,
		});
		const hosts = ["blade", "mini", "dragon", "dynamo"];
		const routes = ["mini", "dynamo"].map((host) => `litellm/${host}/qwen4-35b-a3b`);
		const files = ["parse", "total", "format", "median"].map((name) => `src/${name}.mjs`);
		const text = `Dispatch one batch of four coders, one per file, each on another host: ${files.map((file, i) => `${file} on host ${hosts[i]} with model ${routes[Math.floor(i / 2)]}`).join(", ")}. Each works in its own task worktree and its result comes back here merged.`;
		const operator = {
			message: { text },
			knownHost: (id: string) => hosts.includes(id),
			knownRoute: (connection: string, model: string) => routes.includes(`${connection}/${model}`),
		};
		const tasks = files.map((file) => ({
			agent: "coder",
			task: `Fix the single bug in ${file} in this repo`,
			intent: { write_roots: [file] },
		}));
		const args = { mode: "parallel", worktree: true, apply: "merge", tasks: [...tasks].reverse() };
		const prepared = admission.prepareAdmissionArguments(args, operator);
		const snapshot = admission.state.trustedExecutionSnapshots.get(prepared);
		ok(snapshot?.kind === "dispatch", refusalOf(admission, prepared));
		const expected = hosts.map((host, i) => [host, routes[Math.floor(i / 2)]]).reverse();
		for (const requests of [seen, snapshot.requests])
			deepStrictEqual(
				requests.map(({ host, route }) => [host, route]),
				expected,
			);
		deepStrictEqual(
			snapshot.planView.tasks.map((task) => [task.host, `${task.connection}/${task.model}`]),
			expected,
		);
		strictEqual(snapshot.notices?.length, 4);
		match(
			snapshot.notices?.[0] ?? "",
			/tasks\[0\] host dynamo, route litellm\/dynamo\/qwen4-35b-a3b: from the operator's message/u,
		);
		ok(args.tasks.every((task) => !("host" in task) && !("route" in task)));
		const explicit = admission.prepareAdmissionArguments(prepared, { ...operator, message: { text } });
		const ready = admission.state.trustedExecutionSnapshots.get(explicit);
		ok(ready?.kind === "dispatch");
		strictEqual(ready.notices, undefined);
	});

	it("matches detach, team and numbered German assignments, including intent-only paths", () => {
		const admission = createDispatchAdmissionController({
			dispatch: {} as DispatchToolDeps["dispatch"],
			getAgentSpecs: () => CAP_SPECS,
		});
		const m = "litellm/dynamo/qwen4-35b-a3b";
		const n = "litellm/mini/qwen4-35b-a3b";
		const prepare = (text: string, args: Record<string, unknown>) => {
			const prepared = admission.prepareAdmissionArguments(args, {
				message: { text },
				knownHost: (id) => id === "mini",
				knownRoute: (connection, model) => [m, n].includes(`${connection}/${model}`),
			});
			const snapshot = admission.state.trustedExecutionSnapshots.get(prepared);
			ok(snapshot?.kind === "dispatch", refusalOf(admission, prepared));
			return snapshot;
		};
		const tasks = ["total", "format", "parse", "median"].map((name) => ({
			agent: "coder",
			task: `Fix ${name}`,
			intent: { write_roots: [`src/${name}.mjs`] },
		}));
		const detached = prepare(
			`Dispatch a detached batch of two coders, one here for src/total.mjs with model ${m} and one on host mini for src/format.mjs with model ${n}, each in its own task worktree, merged.`,
			{ detach: true, tasks: tasks.slice(0, 2) },
		);
		deepStrictEqual(
			detached.requests.map((r) => [r.host, r.route, r.worktree]),
			[
				["local", m, true],
				["mini", n, true],
			],
		);
		strictEqual(detached.detach, true);
		const team = prepare(
			"Dispatch four coders side by side, one per file (src/parse.mjs, src/total.mjs, src/format.mjs, src/median.mjs), each in its own task worktree, results merged.",
			{ tasks },
		);
		ok(team.requests.every((r) => r.worktree === true));
		match(team.notices?.join(" ") ?? "", /worktree: true/u);
		const numbered = prepare(
			`(1) auf Host mini mit Modell ${n}: wie funktioniert src/x.ts? (2) hier mit Modell ${m}: lies src/y.ts.`,
			{ agent: "scout", tasks: ["Read src/y.ts", "Inspect src/x.ts"] },
		);
		deepStrictEqual(
			numbered.requests.map((r) => [r.host, r.route]),
			[
				["local", m],
				["mini", n],
			],
		);
		const english = prepare(
			`Read only: (1) on host mini with model ${n}: how does src/x.ts work; (2) on this machine with model ${m}: read src/y.ts.`,
			{ agent: "scout", tasks: ["Read src/y.ts", "Inspect src/x.ts"] },
		);
		deepStrictEqual(english.requests, numbered.requests);
	});

	it("leaves the whole batch untouched on contradiction, ambiguity or a path shared by two tasks", () => {
		const admission = createDispatchAdmissionController({
			dispatch: {} as DispatchToolDeps["dispatch"],
			getAgentSpecs: () => CAP_SPECS,
		});
		const text = "src/a.ts on host blade, src/b.ts on host mini, each in its own task worktree.";
		for (const [message, tasks] of [
			[text, [{ task: "Edit src/a.ts", host: "mini" }, { task: "Edit src/b.ts" }]],
			["Edit src/a.ts or src/b.ts on host blade", ["Edit src/a.ts", "Edit src/b.ts"]],
			["Edit src/a.ts on host blade; (2) on host blade: check it.", ["Edit src/a.ts", "Check it"]],
			[text, ["Edit src/a.ts", "Check src/a.ts and src/b.ts"]],
		] as const) {
			const operator = {
				message: { text: message },
				knownHost: (id: string) => ["blade", "mini"].includes(id),
				knownRoute: () => false,
			};
			const args = { agent: "coder", tasks };
			const first = admission.prepareAdmissionArguments(args, operator);
			deepStrictEqual(first, args);
			const messageText = refusalOf(admission, first) ?? "";
			match(messageText, /tasks\[0\].*"host":.*tasks\[1\]/u);
			if (typeof tasks[0] === "string") match(messageText, /"host":"\?"/u);
			const again = admission.prepareAdmissionArguments(args, operator);
			deepStrictEqual(again, args);
			strictEqual(refusalOf(admission, again), undefined);
		}
	});

	it("never replaces an explicit worktree choice or adds a worktree outside Git", () => {
		withTmpDir("dispatch-no-git-", (dir) => {
			for (const [workspace, extra] of [
				[dir, {}],
				[process.cwd(), { worktree: false }],
			] as const) {
				const admission = createDispatchAdmissionController({
					dispatch: {} as DispatchToolDeps["dispatch"],
					getWorkspaceRoot: () => workspace,
					getAgentSpecs: () => CAP_SPECS,
				});
				const args = { agent: "coder", tasks: ["Edit src/a.ts"], ...extra };
				const prepared = admission.prepareAdmissionArguments(args, {
					message: { text: "Edit src/a.ts in a task worktree." },
					knownHost: () => false,
					knownRoute: () => false,
				});
				deepStrictEqual(prepared, args);
				match(refusalOf(admission, prepared) ?? "", /"worktree":true/u);
			}
		});
	});

	it("uses only operator target positions and positive worktree requests, including on graph additions", () => {
		const admission = createDispatchAdmissionController({
			dispatch: {} as DispatchToolDeps["dispatch"],
			getAgentSpecs: () => CAP_SPECS,
		});
		const prepare = (text: string, extra: Record<string, unknown> = {}) =>
			refusalOf(
				admission,
				admission.prepareAdmissionArguments(
					{ task: "Fix a mini issue on dragon in an isolated worktree", agent: "coder", ...extra },
					{
						message: { text },
						knownHost: (host) => ["mini", "blade", "dragon"].includes(host),
						knownRoute: (connection, model) => connection === "lab" && model === "mini/qwen",
					},
				),
			);
		for (const text of [
			"Make a mini fix in src/mini/x.mjs. Work on mini.js and on mini/file.",
			"Run git worktree list. Do not use an isolated worktree.",
			"Read src/worktree/x.mjs without using a task worktree.",
			"Use lab/mini/unknown on missing.",
		])
			strictEqual(prepare(text), undefined, text);
		match(prepare("Use hosts blade, mini and dragon.", { collective: "c1" }) ?? "", /blade, mini, dragon/u);
		match(prepare("Run auf mini in a task worktree.") ?? "", /mini.*worktree: true/u);
		strictEqual(prepare("Use an isolated worktree."), undefined);
		match(prepare("Model lab/mini/qwen.") ?? "", /tasks\[i\]\.route.*lab\/mini\/qwen/u);
		strictEqual(prepare("On mini using lab/mini/qwen", { host: "mini", route: "lab/mini/qwen:high" }), undefined);
	});

	it("seals the operator's checks and fork from one turn and never drops a check above the cap", () => {
		withTmpDir("dispatch-checks-", (cwd) => {
			const verification = Array.from({ length: 8 }, (_, i) => ({ check: `test:${i}` }));
			const scripts = Object.fromEntries(verification.map(({ check }) => [check, "node test.js"]));
			writeFileSync(join(cwd, "package.json"), JSON.stringify({ scripts: { ...scripts, lint: "eslint ." } }));
			let captures = 0;
			const admission = createDispatchAdmissionController({
				dispatch: {} as DispatchToolDeps["dispatch"],
				getWorkspaceRoot: () => cwd,
				getAgentSpecs: () => CAP_SPECS,
				captureWorkerContext: () =>
					captureWorkerContext({ sessionId: "parent", leafTurnId: "leaf", cwd }, [
						{ role: "user", content: `Turn ${++captures}: run npm run lint`, timestamp: 1 },
					]),
			});
			const args = { agent: "coder", task: "Edit the module.", context: { mode: "fork" } };
			const refused = admission.prepareAdmissionArguments({ ...args, intent: { verification } });
			match(refusalOf(admission, refused) ?? "", /intent\.verification exceeds the 8-entry cap.*operator/u);
			const prepared = admission.prepareAdmissionArguments({ ...args, intent: { verification: verification.slice(1) } });
			const snapshot = admission.state.trustedExecutionSnapshots.get(prepared);
			ok(snapshot?.kind === "dispatch", refusalOf(admission, prepared));
			const request = snapshot.requests[0];
			deepStrictEqual(
				request?.resolvedVerification?.map(({ check }) => check),
				[...verification.slice(1).map(({ check }) => check), "lint"],
			);
			strictEqual(request?.contextSeed?.messages[0]?.content, "Turn 2: run npm run lint");
			strictEqual(captures, 2);
		});
	});

	it("validates harness origin only with an explicit read-only request and the internal briefing ceiling", () => {
		const req = { agentId: "scout", task: "Inspect the source", requestOrigin: "harness" };
		for (const candidate of [req, { ...req, readOnly: false }])
			deepStrictEqual(validateJobSpec(candidate), { ok: false, errors: ["requestOrigin harness requires readOnly true"] });
		const validated = validateJobSpec({ ...req, readOnly: true });
		ok(validated.ok);
		deepStrictEqual([validated.spec.requestOrigin, validated.spec.readOnly], ["harness", true]);
		ok(validateJobSpec({ ...req, readOnly: true, briefing: "x".repeat(DISPATCH_BRIEFING_MAX_BYTES + 1) }).ok);
		deepStrictEqual(
			validateJobSpec({ ...req, readOnly: true, briefing: "x".repeat(INTERNAL_DISPATCH_BRIEFING_MAX_BYTES + 1) }),
			{ ok: false, errors: [`briefing must be ${INTERNAL_DISPATCH_BRIEFING_MAX_BYTES} UTF-8 bytes or fewer`] },
		);
		deepStrictEqual(validateJobSpec({ ...req, requestOrigin: "unknown" }), {
			ok: false,
			errors: ["requestOrigin must be one of: user|agent|internal|harness"],
		});
	});

	it("pins the connection and the failover envelope under the connection key only", () => {
		const req = { agentId: "scout", task: "Inspect the source" };
		const candidate = { agentId: "scout", connection: "node-a", model: "gemma", host: "local" };
		const validated = validateJobSpec({
			...req,
			connection: "node-a",
			failover: "approved",
			allowedCandidates: [candidate],
		});
		ok(validated.ok);
		strictEqual(validated.spec.connection, "node-a");
		deepStrictEqual(validated.spec.allowedCandidates, [candidate]);
		deepStrictEqual(validateJobSpec({ ...req, target: "node-a" }), { ok: false, errors: ["unknown key: target"] });
		const { connection, ...oldCandidate } = candidate;
		deepStrictEqual(
			validateJobSpec({ ...req, failover: "approved", allowedCandidates: [{ ...oldCandidate, target: connection }] }),
			{
				ok: false,
				errors: ["allowedCandidates must be a non-empty array of exact {agentId, connection, model, host} tuples"],
			},
		);
	});

	it("accepts string tasks and ordered host and route lists beside free-form wire items", () => {
		const wire = wireParameterSchema(coordinatorDispatchParameters());
		const canonical = buildDispatchParameters();
		strictEqual(wire.properties.host.type, "string");
		strictEqual(wire.properties.route.type, "string");
		const args = {
			host: ["mini", "local"],
			route: ["main", "backup"],
			tasks: [
				"Inspect the parser",
				{ task: "Inspect the tests", host: ["dynamo", "mini"], route: ["fast", "slow"] },
				{ task: "Inspect the docs", host: "local", route: "main" },
			],
		};
		const call = { type: "toolCall" as const, id: "pins", name: "dispatch" };
		const validate = (parameters: typeof wire | typeof canonical, input: Record<string, unknown>) =>
			validateEngineToolArguments(
				{ name: call.name, description: "", parameters },
				{ ...call, arguments: input },
			) as Record<string, unknown>;
		const prepared = COORDINATOR_DISPATCH_ARGUMENTS.prepare(structuredClone(args));
		const restored = COORDINATOR_DISPATCH_ARGUMENTS.restore(validate(wire, prepared));
		deepStrictEqual(validate(canonical, restored), {
			...args,
			tasks: [{ task: "Inspect the parser" }, ...args.tasks.slice(1)],
		});
	});

	it("preserves per-task worktrees and lifts only a unanimous apply before sealing the batch", () => {
		const admission = createDispatchAdmissionController({
			dispatch: {} as DispatchToolDeps["dispatch"],
			getAgentSpecs: () => CAP_SPECS,
		});
		const first = { agent: "coder", task: "Edit a.ts", host: "blade", route: "lab/fast", worktree: true };
		const second = { task: "Edit b.ts", agent: "coder", host: "mini", route: "lab/other", worktree: true };
		const tasks = [first, second].map((item) => ({ ...item, apply: "preserve" }));
		const prepared = admission.prepareAdmissionArguments({ tasks });
		const snapshot = admission.state.trustedExecutionSnapshots.get(prepared);
		ok(snapshot?.kind === "dispatch", refusalOf(admission, prepared));
		strictEqual(prepared.apply, "preserve");
		deepStrictEqual(prepared.tasks, [first, second]);
		deepStrictEqual(
			snapshot.requests.map((r) => [r.host, r.route, r.worktree, r.apply]),
			[
				["blade", "lab/fast", true, "preserve"],
				["mini", "lab/other", true, "preserve"],
			],
		);
		const mixed = admission.prepareAdmissionArguments({
			tasks: [first, { agent: "scout", task: "Read b.ts", worktree: false }],
		});
		const admitted = admission.state.trustedExecutionSnapshots.get(mixed);
		ok(admitted?.kind === "dispatch", refusalOf(admission, mixed));
		deepStrictEqual(
			admitted.requests.map((r) => r.worktree === true),
			[true, false],
		);
		for (const input of [
			{ tasks: [tasks[0], second] },
			{ tasks: [tasks[0], { ...second, apply: "merge" }] },
			{ tasks, apply: "merge" },
		])
			match(refusalOf(admission, admission.prepareAdmissionArguments(input)) ?? "", /tasks\[.+\]\.apply.*on the call/u);
	});

	it("describes live council rosters only on demand without changing the attached dispatch schema", async () => {
		let reads = 0;
		let rosters: ReturnType<NonNullable<DispatchToolDeps["getWorkerRosters"]>> = {};
		const registry = createRegistry({ safety: createWorkerSafety({ cwd: process.cwd() }) });
		const tool = builtin(
			createDispatchTool({
				dispatch: {} as DispatchToolDeps["dispatch"],
				getAgentSpecs: () => CAP_SPECS,
				getWorkerRosters() {
					reads++;
					return rosters;
				},
			}),
			{ path: "src/tools/dispatch.ts", scope: "core" },
		);
		const modelParameters = coordinatorDispatchParameters();
		registry.register({ ...tool, modelParameters, modelArguments: COORDINATOR_DISPATCH_ARGUMENTS });
		const gateway = createGatewayTool({ registry });
		const attached = () =>
			JSON.stringify([tool.description, wireParameterSchema(modelParameters), tool.metadata?.promptHint]);
		const before = attached();
		strictEqual(reads, 0);
		const describe = async () => {
			const result = await gateway.run({ op: "describe", capability: "dispatch" });
			ok(result.kind === "ok");
			return JSON.parse(result.output) as { rosters?: string[] };
		};
		strictEqual(Object.hasOwn(await describe(), "rosters"), false);
		rosters = {
			remote: {
				members: [
					{ label: "east", agent: "oracle", host: "mini", route: ["lab/small", "lab/backup"] },
					{ label: "west", route: "cloud/main" },
				],
			},
			local: {
				members: [
					{ label: "one", route: "dev/a" },
					{ label: "two", route: "dev/b" },
				],
			},
		};
		deepStrictEqual((await describe()).rosters, [
			"remote: east=oracle@mini via lab/small -> lab/backup; west=scout via cloud/main",
			"local: one=scout via dev/a; two=scout via dev/b",
		]);
		strictEqual(reads, 2);
		strictEqual(attached(), before);
	});

	it("carries council, review and compete routes under the route key from the call and the settings roster", () => {
		const deps = {
			getAgentSpecs: () => [],
			getWorkerRosters: () => ({
				pair: {
					members: [
						{ label: "east", route: "node-a/gemma:low" },
						{ label: "west", route: "cloud" },
					],
				},
			}),
		} as unknown as DispatchToolDeps;
		const judge = { agent: "verifier", route: "cloud/opus" };
		const rostered = councilSettingsFromArgs({ roster: "pair", synthesis: "judge", judge }, deps);
		ok(rostered.ok);
		deepStrictEqual(rostered.council.members, [
			{ label: "east", route: "node-a/gemma:low" },
			{ label: "west", route: "cloud" },
		]);
		deepStrictEqual(rostered.council.judge, judge);
		const pair = [
			{ label: "north", route: "cloud" },
			{ label: "south", route: "node-a/gemma" },
		];
		const named = councilSettingsFromArgs({ members: pair }, deps);
		ok(named.ok);
		deepStrictEqual(named.council.members, pair);
		const review = reviewSettingsFromArgs({ review: { route: "cloud" } });
		ok(review.ok);
		strictEqual(review.review?.route, "cloud");
		const compete = competeSettingsFromArgs({ candidates: [{ route: "node-a" }, { route: "cloud/opus" }], judge });
		ok(compete.ok);
		deepStrictEqual(compete.compete.candidateRoutes, [{ route: "node-a" }, { route: "cloud/opus" }]);
		deepStrictEqual(compete.compete.judge, judge);
		ok(!JSON.stringify([rostered, named, review, compete]).includes("target"));
	});

	it("places gate seats by roster, call or agent route, keeping the council judge local unless pinned", () => {
		const { settings } = validateSettings({
			version: 2,
			fleet: {
				rosters: {
					pair: {
						members: [
							{ label: "first", route: "main", host: "mini" },
							{ label: "second", route: "main" },
						],
					},
				},
			},
		});
		settings.fleet.hosts = ["mini", "blade"].map((id) => ({ id, host: `${id}.invalid`, maxWorkers: 2 }));
		settings.routes = { scout: { to: "stub/model", host: ["blade"] }, oracle: { to: "stub/model", host: ["mini"] } };
		const place = createFleetPlacementPreviewResolver({
			getSettings: () => settings,
			fleet: createFleetRegistry(() => settings.fleet.hosts),
			preflightVerdict: () => ({ ok: true, current: true, reason: null }),
			hostSandbox: () => null,
		});
		const seen: DispatchRequest[] = [];
		const deps = {
			dispatch: {
				preview(request: DispatchRequest) {
					seen.push(request);
					return {
						agentId: request.agentId,
						host: place(request).host,
						connectionId: "stub",
						wireModelId: "stub",
					};
				},
				costCeilingUsd: () => 1,
			} as unknown as DispatchToolDeps["dispatch"],
			getAgentSpecs: () => CAP_SPECS,
			getWorkerRosters: () => settings.fleet.rosters,
		};
		const admission = createDispatchAdmissionController(deps);
		const operator = {
			message: { text: "Council, roster pair: compare the options." },
			knownHost: () => false,
			knownRoute: () => false,
		};
		const question = { mode: "council", task: "Compare the two options." };
		for (const fields of [{}, { members: [] }, { roster: "missing" }, { roster: "constructor" }]) {
			const prepared = admission.prepareAdmissionArguments({ ...question, ...fields }, operator);
			match(refusalOf(admission, prepared) ?? "", /roster.*pair/u);
		}
		const explicit = admission.prepareAdmissionArguments(
			{
				...question,
				rounds: 2,
				members: [
					{ label: "north", agent: "verifier", host: "mini" },
					{ label: "south", agent: "scout" },
				],
			},
			operator,
		);
		strictEqual(refusalOf(admission, explicit), undefined);
		const header = admission.describeDispatchPlan(explicit).text.split("\n")[0];
		strictEqual(
			header,
			"dispatch plan: topology=council tasks=4 seats: north=verifier@mini via stub/stub; south=scout@blade via stub/stub",
		);
		const plan = (args: Record<string, unknown>) => {
			const prepared = admission.prepareAdmissionArguments(args);
			strictEqual(refusalOf(admission, prepared), undefined);
			return admission.state.trustedResolvedPlans.get(prepared)?.tasks.map((task) => task.host);
		};
		const council = { mode: "council", task: "Compare the two options.", rounds: 2, synthesis: "judge" };
		deepStrictEqual(plan({ ...council, roster: "pair" }), ["mini", "blade", "mini", "blade", "local"]);
		const members = [
			{ label: "first", agent: "scout" },
			{ label: "second", agent: "scout", host: ["absent", "blade"] },
		];
		deepStrictEqual(
			plan(
				COORDINATOR_DISPATCH_ARGUMENTS.restore({
					...council,
					host: "mini",
					members: JSON.stringify(members),
					judge: { host: "blade" },
				}),
			),
			["mini", "blade", "mini", "blade", "blade"],
		);
		ok(seen.every((request) => request.readOnly && request.toolProfile === "council-read-only"));
		const refused = admission.prepareAdmissionArguments({ ...council, members, host: "missing" });
		match(refusalOf(admission, refused) ?? "", /unknown fleet host 'missing'/);
		const task = { agent: "coder", task: "Implement a parser.", host: "mini" };
		deepStrictEqual(plan({ ...task, review: { host: "blade", max_cycles: 1 } }), ["mini", "blade"]);
		deepStrictEqual(
			plan({ ...task, mode: "compete", candidates: [{ host: "blade", route: "stub" }, "stub"], judge: { host: "local" } }),
			["blade", "mini", "local"],
		);
	});

	it("refuses a harness-origin coder in dispatch and preview and admits shadow Scout to worker creation", async () => {
		let starts = 0;
		await withBundle(
			undefined,
			{
				spawnWorker: () => {
					starts += 1;
					throw new Error("fixture: Scout passed harness admission");
				},
			},
			async (bundle) => {
				const req = {
					task: "Inspect the source without editing files",
					executionRole: "builder" as const,
					requestOrigin: "harness" as const,
					readOnly: true,
				};
				const msg = "dispatch: harness-origin runs require a read-only recipe; 'coder' is workspace-edit";
				await rejects(bundle.contract.dispatch({ ...req, agentId: "coder" }), { message: msg });
				throws(() => bundle.contract.preview?.({ ...req, agentId: "coder" }), { message: msg });
				strictEqual(starts, 0);
				await rejects(bundle.contract.dispatch({ ...req, agentId: "scout" }), {
					message: "fixture: Scout passed harness admission",
				});
				strictEqual(starts, 1);
			},
		);
	});

	it("admits a harness Scout task mentioning test only when empty typed intent is declared", async () => {
		let starts = 0;
		await withBundle(
			undefined,
			{
				spawnWorker: () => {
					starts += 1;
					throw new Error("fixture: typed harness Scout passed admission");
				},
			},
			async (bundle) => {
				const req = {
					agentId: "scout",
					task: "Add a test that runs this repository's build commands.",
					executionRole: "explorer" as const,
					requestOrigin: "harness" as const,
					readOnly: true,
				};
				await rejects(bundle.contract.dispatch(req), /read-only recipe.*task classifies as test/u);
				throws(() => bundle.contract.preview?.(req), /read-only recipe.*task classifies as test/u);
				strictEqual(starts, 0);
				const declared = normalizeDispatchIntent(
					{ read_roots: [], write_roots: [], relevant_paths: [], expected_outputs: [], verification: [] },
					new Map(),
				);
				ok(declared.ok);
				await rejects(bundle.contract.dispatch({ ...req, intent: declared.intent }), {
					message: "fixture: typed harness Scout passed admission",
				});
				strictEqual(starts, 1);
			},
		);
	});

	it("refuses foreground endpoint deadlocks while keeping worker saturation and shared slots queueable", () => {
		const deadlock = /cannot release its slot.*deadlock/u;
		const rows: ReadonlyArray<[string, number, number, number, number, RegExp | null]> = [
			["http://127.0.0.1:1234/v1", 1, 0, 0, 1, deadlock],
			["endpoint", 1, 1, 0, 0, null],
			["endpoint", 2, 1, 0, 1, null],
			["endpoint", 2, 0, 0, 2, deadlock],
		];
		for (const [key, limit, leases, res, fg, expected] of rows) {
			const detail = fgBlock(key, limit, leases, res, fg);
			if (expected === null) strictEqual(detail, null);
			else match(detail ?? "", expected);
		}
	});

	beforeEach(async () => isolateDispatchState());
	afterEach(() => restoreDispatchState());

	it("publishes all lanes of a prefix release before the first follower can start", async () => {
		const limits = localLimits(4);
		const leases = withAdmissionLockSync(() =>
			["one", "two", "three", "four"].map((assignmentId) =>
				acquireCapacityLeaseUnsafe({ assignmentId, hostId: "local", limits }),
			),
		);
		strictEqual(claimMainCacheLane({ key: "shared", conversation: "main" }), 0);
		const claims = leases.map((lease, i) => claimLeaseCacheLane(lease.leaseId, i === 2 ? "other" : "shared"));
		const missing = claimLeaseCacheLane("no-longer-held", "shared");
		await Promise.race(claims);
		deepStrictEqual(
			readCapacityStateUnsafe().leases.map((lease) => lease.cacheLane?.lane),
			[1, 2, 0, 3],
		);
		deepStrictEqual(await Promise.all(claims), [1, 2, 0, 3]);
		strictEqual(await missing, null);
	});

	it("hands out prompt cache lanes across processes: workers on their lease, main sessions beside it, both freed with their owner (M-11)", async (t) => {
		const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
		t.after(() => child.kill("SIGKILL"));
		const token = processBirthToken(child.pid);
		ok(child.pid !== undefined && token !== null);
		const peer = { ownerPid: child.pid, processBirthToken: token };
		const handToPeer = (record: "leases" | "cacheLanes") =>
			withAdmissionLockSync(() => {
				const state = readCapacityStateUnsafe();
				Object.assign(state[record]?.at(-1) ?? {}, peer);
				writeCapacityStateUnsafe(state);
			});
		const limits = localLimits(4);
		strictEqual(claimMainCacheLane({ key: "head", conversation: "peer-session" }), 0);
		handToPeer("cacheLanes");
		strictEqual(claimMainCacheLane({ key: "head", conversation: "ours" }), 1);
		strictEqual(claimMainCacheLane({ key: "head", conversation: "ours" }), 1, "a held lane is kept");
		strictEqual(claimMainCacheLane({ key: "other head", conversation: "elsewhere" }), 0);
		const peerLease = withAdmissionLockSync(() =>
			acquireCapacityLeaseUnsafe({ assignmentId: "peer-worker", hostId: "local", limits }),
		);
		handToPeer("leases");
		const ownLease = withAdmissionLockSync(() =>
			acquireCapacityLeaseUnsafe({ assignmentId: "own-worker", hostId: "local", limits }),
		);
		strictEqual(await claimLeaseCacheLane(peerLease.leaseId, "worker head"), 0);
		strictEqual(await claimLeaseCacheLane(ownLease.leaseId, "worker head"), 1);
		deepStrictEqual(readCapacityStateUnsafe().leases.find((l) => l.leaseId === ownLease.leaseId)?.cacheLane, {
			key: "worker head",
			lane: 1,
		});
		strictEqual(capacityLeaseUsage().global, 2);
		child.kill("SIGKILL");
		await once(child, "exit");
		strictEqual(claimMainCacheLane({ key: "head", conversation: "next" }), 0);
		const later = withAdmissionLockSync(() =>
			acquireCapacityLeaseUnsafe({ assignmentId: "later-worker", hostId: "local", limits }),
		);
		strictEqual(await claimLeaseCacheLane(later.leaseId, "worker head"), 0);
		releaseMainCacheLanes(undefined);
		strictEqual(claimMainCacheLane({ key: "head", conversation: "ours" }), 1);
		strictEqual(claimMainCacheLane({ key: "head", conversation: "fresh" }), 0);
	});

	it("refuses a pinned route only on a fresh, explicit provider quota denial, naming window, reset and evidence age (R3)", async () => {
		const codexSettings = (auth?: { oauthProfile: string }) =>
			settingsWith((s) => {
				s.connections = [{ id: "codex", runtime: "openai-codex", defaultModel: "gpt-6-luna", ...(auth ? { auth } : {}) }];
				s.routes.agents = "codex/gpt-6-luna";
			});
		let starts = 0;
		const opts = {
			spawnWorker: (): never => {
				starts += 1;
				throw new Error("fixture: route admitted");
			},
		};
		const bundle = makeDispatchBundle(dispatchStubContext({ settings: codexSettings() }), opts);
		const unmetered = makeDispatchBundle(dispatchStubContext(), opts);
		const ownLogin = makeDispatchBundle(
			dispatchStubContext({ settings: codexSettings({ oauthProfile: "codex-work" }) }),
			opts,
		);
		await Promise.all([bundle.extension.start(), unmetered.extension.start(), ownLogin.extension.start()]);
		const nowMs = Date.now();
		const resetsAt = new Date(nowMs + 3_600_000).toISOString();
		const login = (access: string) => ({
			type: "oauth" as const,
			access,
			refresh: "r",
			expires: nowMs + 3_600_000,
			updatedAt: new Date(nowMs).toISOString(),
		});
		openAuthStorage().set("openai-codex", login("codex-login"));
		openAuthStorage().set("codex-work", login("codex-work-login"));
		const routeScope = credentialFingerprint("codex", "codex-login");
		const writeReading = (snapshot: Record<string, unknown>, scope: string | null = routeScope) => {
			const reading = {
				providerId: "codex",
				displayName: "Codex",
				status: "ok",
				fetchedAt: new Date(nowMs - 30_000).toISOString(),
				access: "denied",
				overage: "refused",
				windows: [
					{ key: "session", label: "5h", usedPct: 100, resetsAt },
					{ key: "weekly", label: "Weekly", usedPct: 40, resetsAt },
				],
				...snapshot,
			};
			const path = quotaSharedStatePath();
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(
				path,
				`${JSON.stringify({ version: 2, entries: { codex: { snapshot: reading, storedAtMs: nowMs - 30_000, scope } }, misses: {} })}\n`,
			);
		};
		const task = "Inspect the source without editing files";
		const pinned = (through = bundle) =>
			through.contract.dispatch({
				agentId: "scout",
				task,
				executionRole: "explorer",
				connection: "codex",
				model: "gpt-6-luna",
			});
		try {
			writeReading({});
			await rejects(pinned(), (error: Error) => {
				match(
					error.message,
					/^dispatch: admission denied: provider-quota-denied: Codex denies further use on its 5h window at 100% used/u,
				);
				ok(error.message.includes(`resets ${resetsAt}`), error.message);
				match(error.message, /evidence 3\ds old.*Route codex\/gpt-6-luna was not moved/u);
				return true;
			});
			strictEqual(starts, 0, "a denied route is neither spawned nor moved");
			const admitted: Array<[Record<string, unknown>, string | null]> = [
				[{ access: "allowed", overage: "permitted", credits: { display: "120", usedPct: null } }, routeScope],
				[{ access: "unknown", overage: "unknown" }, routeScope],
				[{ access: undefined, overage: undefined }, routeScope],
				[{ stale: true }, routeScope],
				[{ fetchedAt: new Date(nowMs - 6 * 60_000).toISOString() }, routeScope],
				[
					{ windows: [{ key: "session", label: "5h", usedPct: 100, resetsAt: new Date(nowMs - 1_000).toISOString() }] },
					routeScope,
				],
				[{ windows: [{ key: "session", label: "5h", usedPct: 100, resetsAt: "2020-01-01T00:00:00Z" }] }, routeScope],
				[{ status: "error" }, routeScope],
				[{}, "another-login"],
				[{}, null],
			];
			for (const [snapshot, scope] of admitted) {
				writeReading(snapshot, scope);
				await rejects(pinned(), { message: "fixture: route admitted" });
			}
			writeReading({});
			await rejects(unmetered.contract.dispatch({ agentId: "scout", task, executionRole: "explorer" }), {
				message: "fixture: route admitted",
			});
			await rejects(pinned(ownLogin), { message: "fixture: route admitted" });
			strictEqual(starts, admitted.length + 2);
		} finally {
			await Promise.all([bundle.extension.stop?.(), unmetered.extension.stop?.(), ownLogin.extension.stop?.()]);
		}
	});

	it("states each run's bounds on the plan card: a priced estimate at the output bound, else only the timers and tool ceiling it has (M6)", async () => {
		const planText = (
			runtime: RuntimeDescriptor,
			model: string,
			maxOutputTokens = 0,
			extra: Record<string, unknown> = {},
		) =>
			withBundle(
				{
					runtime,
					settings: settingsWith((s) => {
						s.connections = [
							{
								id: "api",
								runtime: runtime.id,
								defaultModel: model,
								...(runtime.kind === "subprocess" ? { trustedUnmediated: true } : {}),
							},
						];
						s.routes.agents = `api/${model}`;
						s.chat.maxOutputTokens = maxOutputTokens;
					}),
				},
				undefined,
				(bundle, ctx) => {
					const tool = dispatchTool(bundle, ctx);
					const prepared = tool.prepareAdmissionArguments?.({
						agent: "coder",
						mode: "sequential",
						budget: { toolCalls: 1000 },
						tasks: [{ task: "Rename the helper." }, { task: "Update its callers." }],
						...extra,
					});
					ok(prepared);
					ok(tool.describeHookLanding?.(prepared));
					const text = tool.describeDispatchPlan?.(prepared).text ?? "";
					tool.disposeAdmissionArguments?.(prepared);
					return text;
				},
			);
		const unpriced = await planText(copilotSdkRuntime, "gpt-6-luna");
		match(
			unpriced,
			/limits: unpriced route: each response stops at 10m, and the run stops at its 30m wall clock; PanCode stops it at 300 tool calls/u,
		);
		const card = readDispatchPlan(unpriced);
		ok(card);
		const planCardRows = (text: string): string[] =>
			islandParts(
				{
					requestId: "plan-unpriced",
					tool: ToolNames.Dispatch,
					actionClass: "dispatch",
					axis: { kind: "autonomy", level: "default" },
					origin: { kind: "main" },
					reason: "dispatch",
					artifact: { kind: "dispatch-plan", text },
				},
				400,
				"",
				true,
				true,
				false,
			).body.map(stripTerminalSequences);
		const cardLimits = planCardRows(unpriced).flatMap((row) => /^limits\s+(.+)$/u.exec(row)?.[1] ?? []);
		strictEqual(cardLimits.length, 1, unpriced);
		strictEqual(cardLimits[0], planLimits(card).shared, unpriced);
		match(cardLimits[0] ?? "", /300 tool calls/u);
		ok(
			unpriced.split("\n").some((line) => /^\s+route: coder -> .+ \[user: agents\]$/u.test(line)),
			unpriced,
		);
		match(
			planRouteSources(card).shared ?? "",
			/^coder -> .+ \[user: agents\]; workers follow fleet routing, not the session's \/model/u,
		);
		match(unpriced, /^advisory session cost baseline: \$/mu);
		strictEqual(card.cost, null);
		const signedForecasts = unpriced.split("\n").flatMap((line) => /^\s+forecast: (.+)$/u.exec(line)?.[1] ?? []);
		ok(signedForecasts.length > 0, unpriced);
		const previousTier = presentationTier();
		try {
			setPresentationTier("detailed");
			deepStrictEqual(
				planCardRows(unpriced).flatMap((row) => /^forecast \d+\s+(.+)$/u.exec(row)?.[1] ?? []),
				signedForecasts,
			);
		} finally {
			setPresentationTier(previousTier);
		}
		match(
			await planText(copilotSdkRuntime, "gpt-6-luna", 0, { timeout_ms: 120000 }),
			/limits: unpriced route: each response stops at 10m, and the call's time limit stops the run within 2m; PanCode stops it at 300 tool calls/u,
		);
		const external = await planText(claudeCodeRuntime, "claude-haiku-5-5");
		match(external, /limits: .*one launch whose tool calls PanCode cannot count, so no tool ceiling applies/u);
		ok(!/PanCode stops it at/u.test(external), external);
		const priced = (maxOutputTokens: number) => planText(anthropic, "claude-haiku-5-5", maxOutputTokens);
		const estimate = (text: string) => /limits: cost (~\S+ est) per model call at a (\d+)-token output bound/u.exec(text);
		const [small, large] = [estimate(await priced(100)), estimate(await priced(4000))];
		deepStrictEqual([small?.[2], large?.[2]], ["100", "4000"]);
		ok(small?.[1] !== large?.[1], `${small?.[1]} moves with the output bound to ${large?.[1]}`);
		match(readDispatchPlan(await priced(100))?.cost ?? "", /^counts against this session's \$\S+ limit$/u);
	});

	it("runs a 6-task plan on a 4-slot endpoint as two waves with a notice, not a refusal (M8)", async () => {
		const settings = settingsWith((s) => {
			s.connections = [
				{ id: "local", runtime: "openai", defaultModel: "gpt-4o", url: "http://127.0.0.1:9/v1", maxConcurrentRequests: 4 },
			];
			s.routes.agents = "local/gpt-4o";
		});
		await withBundle({ settings }, undefined, (bundle, ctx) => {
			const admission = admissionCtrl(bundle, ctx, "yolo");
			const prepared = admission.prepareAdmissionArguments({
				agent: "scout",
				mode: "parallel",
				tasks: [1, 2, 3, 4, 5, 6].map((n) => ({ task: `Inspect module ${n} of the fixture.` })),
			});
			ok(prepared);
			const snapshot = admission.state.trustedExecutionSnapshots.get(prepared);
			const notices = snapshot?.kind === "dispatch" ? (snapshot.notices ?? []) : [];
			match(notices.join("\n"), /^dispatch waves: the 6 tasks run as 2 waves of at most 4,/mu, JSON.stringify(notices));
			admission.disposeAdmissionArguments(prepared);
		});
	});

	it("seals a batch whose tasks name id and depends_on as one dependency plan, and refuses a shape it cannot run", async () => {
		await withBundle(undefined, undefined, (bundle, ctx) => {
			const admission = admissionCtrl(bundle, ctx, "default");
			const tasks = [
				{ id: "map", task: "Map the parser module." },
				{ id: "tests", task: "Read the parser tests.", depends_on: ["map"] },
				{ id: "docs", task: "Read the parser docs.", depends_on: ["map"] },
			];
			const prepared = admission.prepareAdmissionArguments({ agent: "scout", tasks });
			deepStrictEqual(admission.state.trustedExecutionPlans.get(prepared)?.waves, [["map"], ["tests", "docs"]]);
			const plan = admission.describeDispatchPlan(prepared);
			deepStrictEqual([plan.topology, plan.taskCount, plan.planScale, plan.readOnlyPlan], ["fleet", 3, true, undefined]);
			match(plan.text, /^source: dependency-plan execution-plan=[0-9a-f]{64} /mu);
			admission.disposeAdmissionArguments(prepared);
			const refusals: ReadonlyArray<[Record<string, unknown>, unknown[], RegExp]> = [
				[
					{},
					[
						{ id: "a", task: "Read a.", depends_on: ["b"] },
						{ id: "b", task: "Read b.", depends_on: ["a"] },
					],
					/depends_on forms a cycle \(a -> b -> a\)/u,
				],
				[{}, [{ id: "a", task: "Read a.", depends_on: ["ghost"] }], /depends on 'ghost', which no task/u],
				[{ mode: "sequential" }, tasks, /drop mode=sequential/u],
				[{ detach: true }, tasks, /runs attached.*drop detach/u],
				[{ advanced: { review: { max_cycles: 2 } } }, tasks, /^dispatch: unknown field advanced; nothing/u],
			];
			for (const [extra, planTasks, pattern] of refusals) {
				const refused = admission.prepareAdmissionArguments({ agent: "scout", tasks: planTasks, ...extra });
				admission.disposeAdmissionArguments(refused);
				match(refusalOf(admission, refused) ?? "", pattern);
			}
		});
	});

	it("previews dependency writers once in their wave and seals the store-only roots that resolved the conflict", () => {
		const seen: DispatchRequest[] = [];
		const preview = (request: DispatchRequest) => {
			seen.push(request);
			return { agentId: request.agentId, host: { id: "local", kind: "local" }, connectionId: "stub", wireModelId: "stub" };
		};
		const admission = createDispatchAdmissionController({
			dispatch: {
				preview,
				beginPreviewWave: () => ({ preview, placed() {} }),
				costCeilingUsd: () => 1,
			} as unknown as DispatchToolDeps["dispatch"],
			getAgentSpecs: () => [{ ...agent("coder", "workspace-edit"), resultContract: { kind: "mutation-report" } }],
		});
		const prepared = admission.prepareAdmissionArguments({
			agent: "coder",
			tasks: ["first", "second"].map((id) => ({ id, task: `Write ${id} record`, tags: [id] })),
		});
		const snapshot = admission.state.trustedExecutionSnapshots.get(prepared);
		ok(snapshot?.kind === "dispatch", refusalOf(admission, prepared));
		strictEqual(seen.length, 2);
		const expected = ["first", "second"].map((tag) => storeGrantBoundaries(process.cwd(), [tag]).sort());
		ok(expected.every((roots) => roots.length > 0));
		for (const tasks of [seen, snapshot.requests, snapshot.planView.tasks])
			deepStrictEqual(
				tasks.map((task) => task.intent?.writeRoots),
				expected,
			);
	});

	it("refuses envelope.runs smaller than the parallel task count at admission and admits equal or larger counts", async () => {
		await withBundle(undefined, undefined, (bundle, ctx) => {
			const admission = admissionCtrl(bundle, ctx);
			const tasks = [
				{ task: "Read README.md and summarize it." },
				{ task: "Read package.json and summarize it." },
				{ task: "Read tsconfig.json and summarize it." },
			];
			const refused = admission.prepareAdmissionArguments({
				agent: "scout",
				mode: "parallel",
				tasks,
				envelope: { runs: 2 },
			});
			match(refusalOf(admission, refused) ?? "", /envelope\.runs \(2\) must be at least the task count \(3\)/u);
			admission.disposeAdmissionArguments(refused);
			const exact = admission.prepareAdmissionArguments({
				agent: "scout",
				mode: "parallel",
				tasks,
				envelope: { runs: 3 },
			});
			strictEqual(refusalOf(admission, exact), undefined);
			admission.disposeAdmissionArguments(exact);
		});
	});

	it("runs a dependency plan's first step before the steps that depend on it", async () => {
		const started: string[] = [];
		await withBundle(
			undefined,
			{
				journalRunEvents: false,
				spawnWorker: (spec) => {
					started.push(spec.task.split(" ")[0] ?? "");
					return {
						pid: null,
						heartbeatAt: { current: Date.now(), monotonic: performance.now() },
						abort() {},
						promise: Promise.resolve({ exitCode: 0, signal: null }),
						events: (async function* () {
							const content = JSON.stringify({
								findings: [{ claim: "the package names itself", path: "package.json", line: 1 }],
								needsSplit: false,
								proposedSubtasks: [],
							});
							yield { type: "pancode_tool_finish", payload: { tool: "read", outcome: "ok" } };
							yield { type: "message_end", message: { role: "assistant", stopReason: "stop", content } };
							yield { type: "agent_end" };
						})(),
					};
				},
			},
			async (bundle, ctx) => {
				const tool = dispatchTool(bundle, ctx);
				const prepared = tool.prepareAdmissionArguments?.({
					agent: "scout",
					tasks: [
						{ id: "map", task: "map the parser module." },
						{ id: "tests", task: "tests: read the parser tests.", depends_on: ["map"] },
						{ id: "docs", task: "docs: read the parser docs.", depends_on: ["map"] },
					],
				});
				ok(prepared);
				const result = await tool.run(prepared);
				strictEqual(result.kind, "ok", JSON.stringify(result));
				strictEqual(started[0], "map");
				deepStrictEqual(started.slice(1).sort(), ["docs:", "tests:"]);
			},
		);
	});

	it("starts a playbook from dispatch: a preview answers with the card, a run parks once on it and launches the sealed plan (F1)", async () => {
		await withBundle(undefined, undefined, async (bundle, ctx) => {
			const agents = ctx.getContract("agents");
			ok(agents);
			await withTmpDirAsync("dispatch-playbook-", async (root) => {
				const book = makeSurveyPlaybook(root, "Survey {{task}} and report.");
				const launched: FleetRunLaunchInput[] = [];
				const previewed: DispatchRequest[] = [];
				const port: DispatchPlaybookPort = {
					launcher: {
						launch: (input: FleetRunLaunchInput) => {
							launched.push(input);
							return { status: "refused", reason: "fixture: the launcher took the run" };
						},
					} as unknown as FleetRunLauncher,
					workspaceRoot: () => root,
					detachable: true,
					preview: (name, vars, intent) =>
						compileFleetRunPreview({
							workspaceRoot: root,
							name,
							vars,
							...(intent !== undefined ? { intent } : {}),
							getAgentSpec: (id) => agents.getSpec(id),
							roleFacts: agentRoleFactsResolver((id) => agents.getSpec(id)),
							resolveRoute: fleetRouteResolver((request) => {
								previewed.push(request);
								return null as never;
							}),
							load: () => ({ playbook: book, commands: null }),
						}),
				};
				let autonomy: AutonomyLevel = "default";
				const registry = createRegistry({ safety: createWorkerSafety({ cwd: root }), autonomy: () => autonomy });
				registry.register(dispatchTool(bundle, ctx, autonomy, { getAutonomy: () => autonomy, playbooks: port }));
				const asks: string[] = [];
				let answer: "approve" | "deny" | "headless" = "approve";
				registry.onPermissionRequired((_call, decision, meta) => {
					asks.push(decision.kind === "ask" ? decision.rejection.short : decision.kind);
					if (answer === "approve")
						void registry.resumeParkedCalls({ actionClass: "dispatch", requestId: meta.requestId, requestedBy: "test" });
					else if (answer === "deny") registry.cancelParkedCalls("Operator denied this action.", { denied: true });
					else registry.cancelParkedCalls(HEADLESS_PERMISSION_DENIED_REASON);
				});
				const call = (playbook: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
					registry.invoke({
						tool: "dispatch",
						args: { playbook: { name: "survey", vars: { task: "the parser" }, ...playbook }, ...extra },
					});

				const preview = await call({ preview: true });
				ok(preview.kind === "ok" && preview.result.kind === "ok", JSON.stringify(preview));
				match(preview.result.output, /survey/u);
				strictEqual(previewed[0]?.cwd, root);
				deepStrictEqual([asks.length, launched.length], [0, 0]);
				for (const blankTask of ["", "   "]) {
					const withBlank = await call({ preview: true }, { task: blankTask });
					ok(withBlank.kind === "ok" && withBlank.result.kind === "ok", JSON.stringify(withBlank));
				}
				match(JSON.stringify(await call({ preview: true }, { task: "extra work" })), /cannot combine with task/u);
				deepStrictEqual([asks.length, launched.length], [0, 0]);

				answer = "deny";
				strictEqual((await call({})).kind, "blocked");
				answer = "headless";
				const headless = await call({});
				ok(headless.kind === "blocked");
				match(JSON.stringify(headless.decision), /pancode fleet run survey \\"<task>\\"/u);
				strictEqual(launched.length, 0);

				answer = "approve";
				const approved = await call({});
				ok(approved.kind === "ok" && approved.result.kind === "error", JSON.stringify(approved));
				match(approved.result.message, /fixture: the launcher took the run/u);
				deepStrictEqual(asks, Array(3).fill("playbook survey needs approval (1 step) at autonomy default"));
				deepStrictEqual([launched.length, launched[0]?.origin], [1, "model"]);
				const compiled = port.preview("survey", { task: "the parser" });
				ok(compiled.ok);
				strictEqual(launched[0]?.preview.planHash, compiled.preview.planHash);

				autonomy = "yolo";
				ok((await call({})).kind === "ok");
				deepStrictEqual([asks.length, launched.length], [3, 2]);

				strictEqual(previewed.at(-1)?.intent, undefined);
				ok(
					(await call({}, { intent: { read_roots: ["docs"], write_roots: ["src"], relevant_paths: ["src/parser"] } }))
						.kind === "ok",
				);
				deepStrictEqual(launched[2]?.preview.intent?.writeRoots, ["src"]);
				const sent = previewed.at(-1)?.intent;
				deepStrictEqual([sent?.readRoots, sent?.writeRoots, sent?.relevantPaths], [["docs"], [], ["src", "src/parser"]]);
				match(JSON.stringify(await call({}, { intent: { verification: [{ check: "test" }] } })), /so omit verification/u);
				strictEqual(launched.length, 3);
				ok((await call({}, { intent: { verification: [] } })).kind === "ok");
				strictEqual(previewed.at(-1)?.intent, undefined);
				const shown = await call({ preview: true }, { intent: { read_roots: ["docs"] } });
				ok(shown.kind === "ok" && shown.result.kind === "ok");
				match(shown.result.output, /\) and this call's intent;/u);
			});
		});
	});

	it("refuses a playbook when its file or route drifts between approval card and launch, and enforces a read-only ceiling", async () => {
		await withBundle(undefined, undefined, async (bundle, ctx) => {
			const agents = ctx.getContract("agents");
			ok(agents);
			await withTmpDirAsync("dispatch-playbook-drift-", async (root) => {
				let body = "Survey {{task}} carefully.";
				let scope: "readonly" | "workspace" | "worktree" = "readonly";
				let currentUsd = 0.0011;
				let budgetVerdict: "under" | "at" | "over" = "under";
				const launched: FleetRunLaunchInput[] = [];
				const port: DispatchPlaybookPort = {
					launcher: {
						launch: (input: FleetRunLaunchInput) => {
							launched.push(input);
							return { status: "refused", reason: "fixture: launcher reached" };
						},
					} as unknown as FleetRunLauncher,
					workspaceRoot: () => root,
					detachable: true,
					preview: (name, vars) =>
						compileFleetRunPreview({
							workspaceRoot: root,
							name,
							vars,
							budget: { verdict: budgetVerdict, currentUsd, ceilingUsd: 5 },
							getAgentSpec: (id) => agents.getSpec(id),
							roleFacts: agentRoleFactsResolver((id) => agents.getSpec(id)),
							load: () => ({ playbook: makeSurveyPlaybook(root, body, scope), commands: null }),
						}),
				};
				let driftMode: "spend-under" | "spend-over" | "body" = "spend-under";
				const registry = createRegistry({ safety: createWorkerSafety({ cwd: root }), autonomy: () => "default" });
				registry.register(dispatchTool(bundle, ctx, "default", { playbooks: port }));
				registry.onPermissionRequired((_call, _decision, meta) => {
					if (driftMode === "spend-under") currentUsd = 0.0016;
					else if (driftMode === "spend-over") {
						currentUsd = 5.01;
						budgetVerdict = "over";
					} else body = "Survey {{task}} and rewrite the repo.";
					void registry.resumeParkedCalls({ actionClass: "dispatch", requestId: meta.requestId, requestedBy: "test" });
				});
				const surveyArgs = (preview?: boolean) => ({
					tool: "dispatch",
					args: { playbook: { name: "survey", vars: { task: "the parser" }, ...(preview ? { preview: true } : {}) } },
				});
				const expectErr = async (
					reg: ReturnType<typeof createRegistry>,
					pattern: RegExp,
					expectedLaunches: number,
					note?: string,
					invokeOpts?: Parameters<ReturnType<typeof createRegistry>["invoke"]>[1],
				) => {
					const res = await reg.invoke(surveyArgs(), invokeOpts);
					ok(res.kind === "ok" && res.result.kind === "error", JSON.stringify(res));
					match(res.result.message, pattern);
					strictEqual(launched.length, expectedLaunches, note);
				};

				await expectErr(
					registry,
					/fixture: launcher reached/u,
					1,
					"routine session spend ticking under the ceiling preserves the approval",
				);
				driftMode = "spend-over";
				await expectErr(
					registry,
					/budget ceiling crossed/u,
					1,
					"crossing the budget ceiling while waiting on the card refuses launch",
				);
				currentUsd = 0.0016;
				budgetVerdict = "under";
				driftMode = "body";
				await expectErr(
					registry,
					/changed since the approved card/u,
					1,
					"a drifted playbook must never reach the launcher",
				);
				launched.length = 0;

				body = "Survey {{task}} carefully.";
				const roRegistry = createRegistry({
					safety: createWorkerSafety({ cwd: root }),
					autonomy: () => "yolo",
					readOnly: true,
				});
				roRegistry.register(dispatchTool(bundle, ctx, "yolo", { playbooks: port }));
				scope = "workspace";
				const roPreview = await roRegistry.invoke(surveyArgs(true));
				ok(roPreview.kind === "ok" && roPreview.result.kind === "ok", JSON.stringify(roPreview));
				await expectErr(
					roRegistry,
					/cannot run under a read-only ceiling/u,
					0,
					"workspace-writing playbook refused under read-only",
				);
				scope = "worktree";
				await expectErr(
					roRegistry,
					/worktree isolation and cannot run under a read-only ceiling/u,
					0,
					"worktree playbook refused under read-only",
				);
				scope = "readonly";
				await expectErr(roRegistry, /fixture: launcher reached/u, 1);
				strictEqual(launched[0]?.turnConstraints?.readOnly, true);

				scope = "worktree";
				launched.length = 0;
				await expectErr(registry, /--delegate-tools including write, or --allow-tools/u, 0, undefined, {
					turnConstraints: { allowedTools: ["dispatch", "finish"], delegatedTools: ["read"] },
				});
				await expectErr(registry, /fixture: launcher reached/u, 1, undefined, {
					turnConstraints: { allowedTools: ["dispatch", "finish"], delegatedTools: ["write"] },
				});
			});
		});
	});

	it("preserves declared intent through admission when briefing quotes an absolute workspace", async () => {
		await withBundle(
			undefined,
			{
				spawnWorker: () => {
					throw new Error("preparation must not spawn a worker");
				},
			},
			async (bundle, ctx) => {
				const tool = dispatchTool(bundle, ctx);
				ok(tool.prepareAdmissionArguments);
				for (const workspace of ["/tmp/source-repository.", "C:\\work\\source-repository."]) {
					for (const count of [1, 2]) {
						const prepared: Record<string, unknown> = tool.prepareAdmissionArguments({
							agent: "coder",
							mode: "pipeline",
							briefing: `The inspected workspace is ${workspace}`,
							intent: { read_roots: ["slugify/slugify.py", "test.py"], expected_outputs: [] },
							tasks: Array.from({ length: count }, () => ({
								task: "Explain smart_truncate from the declared source; do not edit files.",
							})),
						});
						const plan = tool.describeDispatchPlan?.(prepared);
						ok(plan);
						deepStrictEqual([plan.topology, plan.taskCount], ["pipeline", count]);
						for (const task of plan.tasks) {
							deepStrictEqual([task.intent?.readRoots, task.intent?.writeRoots], [["slugify/slugify.py", "test.py"], []]);
						}
						ok(!plan.text.includes("scope mode=inferred"));
						tool.disposeAdmissionArguments?.(prepared);
					}
				}
				const intentless = tool.prepareAdmissionArguments({
					task: "Explain the source",
					briefing: "Workspace /tmp/source-repository.",
					agent: "coder",
				});
				match(JSON.stringify(await tool.run(intentless)), /scope_path_absolute/u);
				const home = tool.prepareAdmissionArguments({
					task: "Explain the source",
					briefing: "My notes are in ~/notes/plan.md.",
					agent: "coder",
				});
				ok(tool.describeHookLanding?.(home));
				tool.disposeAdmissionArguments?.(home);
				const invalid = tool.prepareAdmissionArguments({
					task: "Explain the source",
					agent: "coder",
					intent: { read_roots: ["../outside"] },
				});
				strictEqual(tool.describeHookLanding?.(invalid), null);
				strictEqual(bundle.contract.listRuns().length, 0);
			},
		);
	});

	it("matches recipe capabilities against mutation, investigation, verification, prohibition, and typed no-write intents", () => {
		const mismatch = checkMismatch("verifier", "Fix the off-by-one bug in src/sum.ts");
		deepStrictEqual([mismatch?.verdict, mismatch?.suggestedAgentId], ["refuse", "coder"]);
		strictEqual(checkMismatch("coder", "Fix the off-by-one bug in src/sum.ts"), null);

		for (const task of [
			'Find where pancode captures or could capture environment awareness (machine name, user name) during init/configure/context bootstrap. Look at: src/domains/context/bootstrap.ts, src/cli/configure.ts, src/cli/context.ts, and any settings/state files that store environment info. Report the relevant code paths, existing patterns for storing config, and where a new "environment" field would fit naturally.',
			"Find where to add environment awareness",
			"Find where the config loader stores settings",
			"Look at the config loader and identify extension points",
		]) {
			const res = checkMismatch("scout", task);
			ok(res === null || res.verdict === "flag", task);
		}
		for (const task of [
			"Add environment awareness to the config loader",
			"Write the report to disk",
			"Find and fix the bug",
		]) {
			const res = checkMismatch("scout", task);
			strictEqual(res?.verdict, "refuse", task);
			ok(!res.detail.includes("dispatch 'scout' to check"), res.detail);
		}

		const batch = [
			'Without editing any file, verify m.add(1,1)==2 by running python3 -c "import m; assert m.add(1,1)==2" and report',
			"Add a function sub(a, b) returning a - b to m.py",
		] as const;
		const pairs: ReadonlyArray<[keyof typeof CAP_CONTRACTS, string, "refuse" | null]> = [
			["verifier", "Check whether the retry tests pass", null],
			["verifier", "Verify that npm test succeeds", null],
			["scout", "Inspect tests/retry.test.ts and report what it covers", null],
			["scout", "Read src/retry.test.ts and summarize it", null],
			["verifier", "Write new retry tests", "refuse"],
			["debugger", batch[0], null],
			["coder", batch[1], null],
			["debugger", "Fix the bug in m.py", "refuse"],
		];
		for (const [id, task, expected] of pairs) strictEqual(checkMismatch(id, task)?.verdict ?? null, expected, task);

		const roots = (task: string, intent?: ReturnType<typeof normalizeDispatchIntent>) =>
			resolveScope({ cwd: tmpdir(), task, ...(intent?.ok === true ? { intent: intent.intent } : {}) });
		deepStrictEqual(roots(batch[0]).workingContextPaths, []);
		deepStrictEqual(roots(`${batch[0]} from m.py; x.name() too`).workingContextPaths, ["m.py"]);
		deepStrictEqual(roots(batch[0], normalizeDispatchIntent({ version: 2 }, new Map())).inferredOnlyPaths, []);

		const prohibitions: ReadonlyArray<[string, "refuse" | "flag" | null]> = [
			[
				"Run `python3 bench/heat_check.py --plain` against ref/heat-reference.json and `python3 -m pytest -q tests`, and report each gate as pass or fail. Change nothing.",
				null,
			],
			["Run bench/heat_check.py and pytest, and report each gate as pass or fail. Change nothing.", null],
			["Run the test suite and report each gate as pass or fail. Edit nothing, modify no files.", null],
			["Run the tests and report the result; write nothing to disk.", null],
			["Run the tests and report failures. Leave the source tree unchanged.", null],
			["Run the tests and report failures, then change nothing else.", null],
			["Run the tests and report; do not change anything.", null],
			["Run the tests. Change the retry limit to 5.", "refuse"],
			["Run the tests. Change anything that fails.", "refuse"],
			["Run the tests, fix the failures and change nothing else.", "refuse"],
			["Leave the docs untouched. Run the tests and update the failing snapshot tests.", "refuse"],
			["Run the tests. Change nothing, then write new retry tests.", "refuse"],
			["Run the tests. Change nothing except the retry limit to 5.", "refuse"],
			["Run the tests. Edit nothing else but the retry limit.", "refuse"],
			["Run the tests. Change nothing in src/config.ts except the retry limit to 5.", "refuse"],
			["Run the tests. Leave docs untouched but also update tests to keep rows intact.", "refuse"],
		];
		for (const [task, expected] of prohibitions)
			strictEqual(checkMismatch("verifier", task)?.verdict ?? null, expected, task);

		const recon = "Reconnaissance question: find every caller of shouldCompact; then write the failing test first.";
		strictEqual(checkMismatch("scout", recon)?.verdict, "refuse");
		strictEqual(checkMismatch("scout", recon, { intent: { writeRoots: [], expectedOutputs: [] } }), null);
		strictEqual(
			checkMismatch("scout", recon, { intent: { writeRoots: ["src/"], expectedOutputs: [] } })?.verdict,
			"refuse",
		);
	});

	it("treats a typed readOnly request as no-write intent for capability matching without disabling path inference", async () => {
		const playbookTask =
			"Fix the off-by-one bug in src/stats.js.\n\nDiagnose. Find the cause with file and line.\n\nFix. Fix the cause and add a reproduction test.";
		strictEqual(checkMismatch("debugger", playbookTask)?.verdict, "refuse");
		strictEqual(checkMismatch("debugger", playbookTask, { readOnly: true }), null);
		strictEqual(
			checkMismatch("debugger", playbookTask, { readOnly: true, intent: { writeRoots: ["src/"], expectedOutputs: [] } })
				?.verdict,
			"refuse",
		);
		await withBundle(undefined, undefined, (bundle) => {
			const preview = bundle.contract.preview;
			ok(preview);
			const base = { agentId: "debugger", executionRole: "explorer" as const, task: playbookTask, cwd: tmpdir() };
			throws(() => preview(base), /cannot write to the workspace/u);
			strictEqual(preview({ ...base, readOnly: true }).agentId, "debugger");
			const constrained = { ...base, turnConstraints: { readOnly: true as const } };
			strictEqual(preview(constrained).agentId, "debugger");
			throws(() => preview({ ...constrained, worktree: true }), /read-only.*without worktree: true/u);
			const scope = resolveDispatchPathScope({ ...base, readOnly: true });
			strictEqual(scope.source, "inferred");
			deepStrictEqual(scope.workingContextPaths, ["src/stats.js"]);
		});
	});

	it("strips host-only expect before validateJobSpec and restores it on projection", () => {
		const req = {
			agentId: "coder",
			executionRole: "builder" as const,
			task: "Write a failing test first",
			cwd: tmpdir(),
			expect: "red" as const,
		};
		const rejected = validateJobSpec(req);
		strictEqual(rejected.ok, false);
		match(rejected.errors.join("; "), /unknown key: expect/u);
		const projection = routeValidationProjection(req, false);
		const validated = validateJobSpec(projection.jobSpec);
		strictEqual(validated.ok, true);
		strictEqual(projection.restore(validated.spec).expect, "red");
	});

	it("orders capacity requests deterministically and fails closed at the queue bound", async () => {
		const ordered = createAdmissionQueue<string>({ maxSize: 8, now: () => 10 });
		const orderedPending = [queued("b"), queued("a"), queued("urgent", 1)].map((request) => ordered.enqueue(request));
		deepStrictEqual(
			ordered.admitAvailable().map((request) => request.requestId),
			["urgent", "b", "a"],
		);
		await Promise.all(orderedPending);
		const queue = createAdmissionQueue<string>({ maxSize: 1, now: () => 10 });
		const first = queue.enqueue(queued("first"));
		await rejects(queue.enqueue(queued("second")), /queue full/u);
		queue.cancel("first");
		strictEqual((await first).state, "canceled");

		const fifo = createAdmissionQueue<string>({ maxSize: 32, now: () => 10 });
		const ids = Array.from({ length: 25 }, (_, i) => `req-${String(24 - i).padStart(2, "0")}`);
		const pending = ids.map((id) => fifo.enqueue(queued(id)));
		deepStrictEqual(
			fifo.admitAvailable().map((request) => request.requestId),
			ids,
		);
		await Promise.all(pending);
	});

	it("keeps queue spans monotonic while admission timestamps and deadlines remain epoch", async (t) => {
		let wallClock = Date.now();
		let elapsed = 0;
		t.mock.method(performance, "now", () => elapsed);
		const queue = createAdmissionQueue<string>({ maxSize: 1, now: () => wallClock });
		for (const jump of [-60_000, 120_000]) {
			const request = { ...queued("first"), queuedAt: wallClock, deadlineAt: wallClock + 300_000 };
			const pending = queue.enqueue(request);
			wallClock += jump;
			elapsed += 25;
			strictEqual(queue.admitAvailable()[0]?.requestId, request.requestId);
			const admitted = await pending;
			ok(admitted.state === "admitted");
			deepStrictEqual([admitted.queueWaitMs, admitted.admittedAt, admitted.request], [25, wallClock, request]);
		}
		const canceled = queue.enqueue({ ...queued("first"), queuedAt: wallClock, deadlineAt: wallClock + 1000 });
		elapsed += 10;
		queue.cancel("first");
		strictEqual((await canceled).state, "canceled");
		const retry = queue.enqueue({ ...queued("first"), queuedAt: wallClock, deadlineAt: wallClock + 1000 });
		elapsed += 5;
		queue.admitAvailable();
		const admitted = await retry;
		ok(admitted.state === "admitted");
		strictEqual(admitted.queueWaitMs, 5);
		const expired = queue.enqueue({ ...queued("expired"), queuedAt: wallClock, deadlineAt: wallClock - 1 });
		deepStrictEqual(queue.admitAvailable(), []);
		strictEqual((await expired).state, "timed_out");
	});

	it("uses operator capacity, then discovered capacity, then the conservative local default", () => {
		const conn = { id: "local", runtime: "llamacpp", url: "http://localhost:8080/v1" };
		const runtime = { id: "llamacpp", tier: "local-native" as const };
		const cases: ReadonlyArray<[typeof conn & { maxConcurrentRequests?: number }, number | undefined, number]> = [
			[{ ...conn, maxConcurrentRequests: 3 }, 2, 3],
			[conn, 2, 2],
			[conn, undefined, 1],
		];
		for (const [connection, discoveredSlots, expected] of cases)
			strictEqual(
				capacityLimit(
					endpointCapacityFor({ connection, runtime, ...(discoveredSlots !== undefined ? { discoveredSlots } : {}) }, {}),
				),
				expected,
			);
	});

	it("names the root or action that exceeds the orchestrator scope in a subset denial and maps worktree boundaries", () => {
		const verdict = admit(
			{
				requestedScope: { ...WORKSPACE_SCOPE, allowedWriteRoots: ["/elsewhere/src/a.js"] },
				orchestratorScope: WORKSPACE_SCOPE,
				requestedActions: [],
				agentId: "git-master",
			},
			isSubset,
		);
		strictEqual(verdict.admitted, false);
		match(
			verdict.reason,
			/^scope git-master is not a subset of the orchestrator scope: write root \/elsewhere\/src\/a\.js lies outside/,
		);
		match(verdict.reason, /leave write_roots empty/);
		const actions = admit(
			{ requestedScope: WORKSPACE_SCOPE, orchestratorScope: READONLY_SCOPE, requestedActions: [], agentId: "coder" },
			isSubset,
		);
		match(actions.reason, /needs action class dispatch, execute, write/);

		const root = process.cwd();
		const mapped = admissionWriteBoundaries(
			{ taskWorktree: { root, path: "/dev/shm/pancode-test-worktrees/run1" } as never },
			[
				"/dev/shm/pancode-test-worktrees/run1/src/a.js",
				"/dev/shm/pancode-test-worktrees/run1/test/",
				"/unrelated/place.js",
			],
		);
		deepStrictEqual(mapped, [join(root, "src/a.js"), `${join(root, "test")}/`, "/unrelated/place.js"]);
		strictEqual(
			admit(
				{
					requestedScope: { ...WORKSPACE_SCOPE, allowedWriteRoots: mapped.slice(0, 2) },
					orchestratorScope: WORKSPACE_SCOPE,
					requestedActions: [],
					agentId: "git-master",
				},
				isSubset,
			).admitted,
			true,
		);
		deepStrictEqual(admissionWriteBoundaries({}, ["/x/y.js"]), ["/x/y.js"]);
	});

	it("reads a dot scope entry as the repository root instead of refusing the declaration", () => {
		const scoped = normalizeDispatchIntent({ version: 2, read_roots: [".", "src/"], write_roots: ["./"] }, new Map());
		ok(scoped.ok);
		deepStrictEqual([scoped.intent.readRoots, scoped.intent.writeRoots], [["src/"], []]);
		const output = normalizeDispatchIntent({ version: 2, expected_outputs: ["."] }, new Map());
		strictEqual(output.ok, false);
		if (!output.ok) {
			match(output.message, /repository-relative file paths/);
			match(output.message, /host commits worktree tasks/);
		}
		const commit = normalizeDispatchIntent(
			{ version: 2, write_roots: ["src/duration.js"], expected_outputs: ["commit"] },
			new Map(),
		);
		ok(commit.ok);
		const refusal = classifyDispatchIntentCompatibility({ intent: commit.intent }).find(
			(f) => f.code === "intent_outputs_outside_write_roots",
		);
		ok(refusal);
		match(refusal.message, /actual file paths within the authorized write_roots/);
		match(refusal.message, /host commits worktree tasks/);
	});

	it("refuses a network-off native worker on an SSH host whose sandbox lacks network isolation, and admits when network or opt-in allows it", async () => {
		type PreviewReq = Parameters<NonNullable<ReturnType<typeof makeDispatchBundle>["contract"]["preview"]>>[0];
		type Sandbox = { available: boolean; backend: "bwrap"; reason: null; network: string | null; degraded?: string };
		const netBroken: Sandbox = {
			available: true,
			backend: "bwrap",
			reason: null,
			network: "bubblewrap cannot isolate the network here: Operation not permitted",
		};
		const partial: Sandbox = { ...netBroken, network: null, degraded: "bubblewrap did not load the seccomp filter" };
		const host = { id: "netbox", kind: "ssh" as const, host: "netbox.invalid" };
		const checker: PreviewReq = {
			agentId: "verifier",
			executionRole: "checker",
			task: "Verify tests pass.",
			cwd: tmpdir(),
		};
		const builder: PreviewReq = { agentId: "coder", executionRole: "builder", task: "Inspect files.", cwd: tmpdir() };
		const previewWith = (mutate: (s: typeof DEFAULT_SETTINGS) => void, req: PreviewReq, sandbox: Sandbox = netBroken) =>
			withBundle(
				{
					settings: settingsWith((s) => {
						s.fleet.hosts = [{ id: "netbox", host: "netbox.invalid", maxWorkers: 1 }];
						mutate(s);
					}),
				},
				{ previewHost: () => ({ host, sandbox }) },
				(bundle) => {
					ok(bundle.contract.preview);
					return bundle.contract.preview(req);
				},
			);
		const allowUnsandboxed = (s: typeof DEFAULT_SETTINGS) => {
			if (s.fleet.hosts[0]) s.fleet.hosts[0].allowUnsandboxed = true;
		};
		const cases: ReadonlyArray<[(s: typeof DEFAULT_SETTINGS) => void, PreviewReq, Sandbox, RegExp | "netbox"]> = [
			[() => {}, checker, netBroken, /host 'netbox'.*bubblewrap cannot isolate the network here/u],
			[allowUnsandboxed, checker, netBroken, "netbox"],
			[
				(s) => {
					s.safety.sandbox = "required";
					allowUnsandboxed(s);
				},
				checker,
				netBroken,
				/host 'netbox'.*safety\.sandbox is required/u,
			],
			[
				(s) => {
					s.safety.sandbox = "required";
					s.safety.egress.workers.mode = "open";
				},
				checker,
				netBroken,
				"netbox",
			],
			[
				(s) => {
					s.safety.egress.workers.mode = "open";
					allowUnsandboxed(s);
				},
				{ ...checker, resultContractOverride: { kind: "verifier-report", assurance: "mechanized" } },
				netBroken,
				/host 'netbox'.*assurance level needs one/u,
			],
			[
				(s) => {
					s.safety.sandbox = "required";
					s.safety.egress.workers.mode = "off";
					allowUnsandboxed(s);
				},
				builder,
				netBroken,
				/host 'netbox'/u,
			],
			[
				(s) => {
					s.safety.sandbox = "required";
					s.safety.egress.workers.mode = "proxied";
					allowUnsandboxed(s);
				},
				builder,
				netBroken,
				/host 'netbox'/u,
			],
			[() => {}, checker, partial, "netbox"],
			[
				(s) => {
					s.safety.sandbox = "required";
					allowUnsandboxed(s);
				},
				checker,
				partial,
				/host 'netbox'.*its OS sandbox is partial: bubblewrap did not load the seccomp filter\) and safety\.sandbox is required/u,
			],
		];
		for (const [mutate, req, sandbox, expected] of cases) {
			if (expected === "netbox") strictEqual((await previewWith(mutate, req, sandbox)).host.id, "netbox");
			else await rejects(() => previewWith(mutate, req, sandbox), expected);
		}
	});

	it("refuses an architect whose write_roots exclude its plan's contract path before any worker runs", () => {
		const contract = { kind: "architect-plan", path: ".pancode/artifacts/PLAN.md" };
		match(
			architectPlanOutsideWriteRoots("architect", contract, { writeRoots: ["PLAN.md"] }) ?? "",
			/writes its plan only to \.pancode\/artifacts\/PLAN\.md, which intent\.write_roots \[PLAN\.md\] exclude/,
		);
		strictEqual(
			architectPlanOutsideWriteRoots("architect", contract, { writeRoots: ["PLAN.md", ".pancode/artifacts"] }),
			null,
		);
		strictEqual(architectPlanOutsideWriteRoots("architect", contract, { writeRoots: [] }), null);
		strictEqual(architectPlanOutsideWriteRoots("coder", { kind: "mutation-report" }, { writeRoots: ["src"] }), null);
	});

	it("bounds admission errors and escapes control characters from declared paths", () => {
		const normalized = normalizeDispatchIntent(
			{ version: 2, write_roots: ["src"], expected_outputs: ["bad\u001b[2Jname\u009b31m"] },
			new Map(),
		);
		ok(normalized.ok);
		const findings = classifyDispatchIntentCompatibility({
			intent: normalized.intent,
		});
		for (const finding of findings) {
			ok(!finding.message.includes("\u001b") && !finding.message.includes("\u009b"));
			ok(Buffer.byteLength(finding.message, "utf8") <= 4096);
		}
		const outside = findings.find((finding) => finding.code === "intent_outputs_outside_write_roots");
		ok(outside?.message.includes("\\u{1b}"));
		const malformed = normalizeDispatchIntent({ [`\u001b[2J${"x".repeat(20_000)}`]: true }, new Map());
		ok(!malformed.ok && !malformed.message.includes("\u001b") && Buffer.byteLength(malformed.message, "utf8") <= 4096);
	});

	it("infers, anchors, deduplicates, drops, and refuses relative ./ and ../ tokens in prose", () => {
		const rel = resolveScope({
			task: "Make parseLine trim trailing whitespace",
			briefing: "tests/round-trip.test.ts imports ./parser.js and index.ts re-exports it",
		});
		strictEqual(rel.source, "inferred");
		ok(rel.workingContextPaths.includes("parser.js"));

		withTmpDir("pancode-path-scope-", (root) => {
			mkdirSync(join(root, "src"), { recursive: true });
			writeFileSync(join(root, "src", "store.js"), "export const store = 1;\n", "utf8");
			const scope = resolveScope({
				cwd: root,
				task: "Make the store durable",
				briefing: 'test/store.test.ts has import { Store } from "../src/store.js" and ../src/absent.js',
			});
			strictEqual(scope.source, "inferred");
			ok(scope.workingContextPaths.includes("src/store.js"), scope.workingContextPaths.join(","));
			ok(!scope.workingContextPaths.includes("../src/absent.js"), scope.workingContextPaths.join(","));
			deepStrictEqual(scope.parentTokens, [
				{ token: "../src/store.js", resolved: "src/store.js", source: "briefing" },
				{ token: "../src/absent.js", resolved: null, source: "briefing" },
			]);
			const notice = inferredScopeParentTokenNotice(scope);
			ok(notice);
			ok(notice.message.startsWith("[dispatch scope] "), notice.message);
			strictEqual(
				notice.message,
				"[dispatch scope] Paths outside the workspace were not granted: ../src/absent.js. Read from the workspace root: ../src/store.js as src/store.js.",
			);

			const deduped = resolveScope({
				cwd: root,
				task: "check ../src/absent.js now",
				briefing: "also ../src/absent.js here",
			});
			deepStrictEqual(deduped.parentTokens, [{ token: "../src/absent.js", resolved: null, source: "task" }]);
			const dedupNotice = inferredScopeParentTokenNotice(deduped);
			ok(dedupNotice, "the token is still named once");
			strictEqual(dedupNotice.message.split("../src/absent.js").length - 1, 1, dedupNotice.message);

			const leaves = resolveScope({ cwd: root, task: "read ../../../etc/passwd now" });
			deepStrictEqual(
				[leaves.workingContextPaths, leaves.writeBoundaries, leaves.parentTokens],
				[[], [], [{ token: "../../../etc/passwd", resolved: null, source: "task" }]],
			);
			mkdirSync(join(root, "etc"), { recursive: true });
			writeFileSync(join(root, "etc", "passwd"), "root:x:0:0\n", "utf8");
			const collides = resolveScope({ cwd: root, task: "read ../../../etc/passwd now" });
			deepStrictEqual(
				[collides.workingContextPaths, collides.writeBoundaries, collides.parentTokens],
				[["etc/passwd"], [], [{ token: "../../../etc/passwd", resolved: "etc/passwd", source: "task" }]],
			);
			ok(
				inferredScopeParentTokenNotice(collides)?.message.includes("../../../etc/passwd as etc/passwd"),
				"the rewrite the operator would otherwise never see is named",
			);

			for (const task of [
				"read ../src/../../etc/passwd now",
				"read ../src/./store.js now",
				"read ../.. now",
				"read src/../../etc/passwd now",
			]) {
				throws(() => resolveScope({ cwd: root, task }), /scope_path_malformed/u, task);
			}
		});
	});

	it("normalizes absolute workspace paths before inference and leaves one outside the workspace to refuse (XR-60, M2)", () => {
		withTmpDir("pancode-path-scope-", (root) => {
			type Request = Parameters<typeof resolveDispatchPathScope>[0];
			const normalized = (task: string) => {
				const requests = [{ agentId: "scout", cwd: root, task }] as unknown as Request[];
				const notices = normalizeDispatchAdmission({
					args: { tasks: [{ agent: "scout", task }] },
					requests,
					positions: [1],
					mode: "parallel",
					specs: [],
				});
				return { request: requests[0] as Request, notices };
			};
			mkdirSync(join(root, "paper", "background"), { recursive: true });
			mkdirSync(`${root}.`);
			try {
				for (const [task, paths, checkNotice] of [
					[`audit ${root} for leaks`, [], true],
					[`audit the tree at ${root}.`, [], true],
					[`read ${root}/paper/method.md and report`, ["paper/method.md"], true],
					["summarize /paper/background now", ["paper/background"], true],
					[`Read \`${root}/paper/method.md\` and report`, ["paper/method.md"], false],
					[`Read "${root}/paper/method.md" and report`, ["paper/method.md"], false],
					[`List "${root}/paper/background/" and report`, ["paper/background"], false],
				] as const) {
					const { request, notices } = normalized(task);
					strictEqual(notices.length, 1, task);
					if (checkNotice)
						match(
							notices[0] ?? "",
							/^\[dispatch normalize\] task 1 \(scout\): read absolute workspace paths as workspace-relative/u,
						);
					deepStrictEqual(resolveDispatchPathScope(request).workingContextPaths, paths, task);
					if (checkNotice) deepStrictEqual(resolveDispatchPathScope(request).writeBoundaries, [], task);
				}
				for (const task of [
					"read /etc/passwd now",
					`read ${dirname(root)}/elsewhere/a.md now`,
					`Read "${root} archive/paper/method.md" now`,
					`Read \`${root} archive/paper/method.md\` now`,
					`List "${root}."`,
				]) {
					const { request, notices } = normalized(task);
					deepStrictEqual(notices, [], task);
					throws(() => resolveDispatchPathScope(request), /scope_path_absolute/u);
				}
				for (const task of [
					"fix paper/method.md. Never write /tmp, never push",
					"Do not touch `/etc/passwd`; fix paper/method.md",
					"fix paper/method.md; never at a literal `/tmp/...` path, don’t write C:\\Temp",
				]) {
					deepStrictEqual(resolveDispatchPathScope(normalized(task).request).workingContextPaths, ["paper/method.md"], task);
				}
				for (const [task, token] of [
					["Never write /tmp; write scratch under /var/scratch", "/var/scratch"],
					["do not stop: read /etc/x", "/etc/x"],
					["never push\n/etc/x is the target", "/etc/x"],
					["not only /etc/a but /etc/b", "/etc/a"],
					["not only C:\\a but D:\\b", "C:\\a"],
					["Never write outside /var/out", "/var/out"],
					["Don't forget to read /etc/x", "/etc/x"],
					["never land without reading /etc/x", "/etc/x"],
					["never read ~/.x and write /etc/y", "/etc/y"],
				] as const) {
					throws(() => resolveDispatchPathScope(normalized(task).request), { code: "scope_path_absolute", token }, task);
				}
			} finally {
				rmSync(`${root}.`, { recursive: true, force: true });
			}
		});
	});

	it("exempts prohibition prose forms while refusing outside-root bypasses in task and briefing (347)", () => {
		withTmpDir("pancode-path-scope-347-", (root) => {
			const resolveTask = (task: string, briefing?: string) =>
				resolveScope({ agentId: "scout", cwd: root, task, ...(briefing !== undefined ? { briefing } : {}) });
			for (const task of [
				"Never write /tmp/",
				'Do not touch "/etc/passwd"',
				"Do not touch '/etc/passwd'",
				"Do not touch `/etc/passwd`",
				"Do not touch “/etc/passwd”",
				"Do not touch ‘/etc/passwd’",
				"Never write [/tmp/out]",
				"Never write </tmp/out>",
				"Never set TMPDIR=/tmp/work",
				"Never write path:/var/scratch",
				'Never set TMPDIR="/tmp/work"',
				"Never set `TMPDIR=/tmp/work`",
				"Never write temporary files to /tmp",
				"Do not write any files in /tmp",
				"Never read or write /etc/passwd",
				"Never write or read /etc/passwd",
				"Do not touch, edit, or read /etc/passwd",
				"Tests never touch the operator's real home or the host's /tmp",
				"Never touch host-local or system-wide config_v2 files in /etc/app",
				"Never write: /tmp/scratch",
				"Never write (say /tmp/scratch)",
				"Never write `TMPDIR` files to /tmp/scratch",
				'Never write "temp" logs to /var/log/app',
				"Never write /tmp/a or /var/tmp/b",
				"Never write /tmp/a, /var/tmp/b, or /etc/hosts",
				"Never write /tmp/a, /var/tmp/b",
				"Never write /tmp/a and never write /var/tmp/b",
				"Neither /tmp/a nor /var/tmp/b",
				"Never write /tmp/a, never write: /var/tmp/b",
				"Never read file:///etc/passwd or file:///var/log/syslog",
				"No writes to /tmp/scratch",
				"Forbidden: /etc/passwd",
				"Prohibited: writing to /var/secret",
				"Forbid writing to /tmp/a; forbids reading /etc/a; forbidding /var/a",
				"Prohibit writing to /tmp/a; prohibits reading /etc/a; prohibiting /var/a",
				"Disallow writes to /tmp/a; disallows /var/a",
				"Refrain from writing to /tmp/a",
				"Ban writing to /tmp/a; banned from /var/a",
				"Never write failure logs to /tmp/failures",
				"Never write missing files to /tmp/missing",
				"Never write omitted paths to /tmp/omitted",
				"Never write button state to /tmp/button",
				"Never write stopped jobs to /tmp/stopped",
				"Never write read-only snapshots to /tmp/ro",
				"Don't write `C:\\Temp`",
				"Never write (C:\\Temp)",
				"Never write C:\\Temp, D:\\Other",
			]) {
				deepStrictEqual(resolveTask(task).workingContextPaths, [], task);
			}
			for (const task of ["Never write (e.g. /tmp/scratch)", "Never write (i.e. /var/scratch)"])
				strictEqual(
					resolveTask(task).workingContextPaths.some((p) => p.startsWith("/")),
					false,
					task,
				);
			deepStrictEqual(
				resolveTask(
					"Inspect paper/method.md",
					"Never write temporary files to /tmp/scratch or set TMPDIR=/var/tmp; forbidden: /etc/passwd",
				).workingContextPaths,
				["paper/method.md"],
			);
			for (const [task, token] of [
				["Never write /tmp/a and write /var/scratch", "/var/scratch"],
				["Never write /tmp/a, and read /etc/passwd", "/etc/passwd"],
				["Never write /tmp/a, read /etc/passwd", "/etc/passwd"],
				["Never write /tmp/a. Write /var/scratch", "/var/scratch"],
				["Never write /tmp/a: read /etc/x", "/etc/x"],
				["Never push: read /etc/x", "/etc/x"],
				["Never write C:\\Temp; write D:\\Scratch", "D:\\Scratch"],
				["Never write C:\\Temp. Write D:\\Scratch", "D:\\Scratch"],
				["Never read https://example.com/a/b and write /etc/y", "/etc/y"],
				["Read file:///etc/passwd", "/etc/passwd"],
				["Never write /tmp/a and read file:///etc/passwd", "/etc/passwd"],
				["Never write /tmp/a instead write /var/scratch", "/var/scratch"],
				["Never write /tmp/a rather read /etc/x", "/etc/x"],
				["Never write /tmp/a otherwise read /etc/x", "/etc/x"],
				["No path except /etc/x", "/etc/x"],
				["No path other than /etc/x", "/etc/x"],
				["Do not skip /etc/x", "/etc/x"],
				["Do not ignore /etc/x", "/etc/x"],
				["Do not omit /etc/x", "/etc/x"],
				["Do not overlook /etc/x", "/etc/x"],
				["Do not fail to read /etc/x", "/etc/x"],
				["No, read /etc/x", "/etc/x"],
				["no=/etc/x", "/etc/x"],
				["Handle no-op in /etc/x", "/etc/x"],
				["Fix not-found in /etc/x", "/etc/x"],
				["Never push && cat /etc/passwd", "/etc/passwd"],
				["Never push and read /etc/passwd", "/etc/passwd"],
				["Never push, then read /etc/passwd", "/etc/passwd"],
				["Never push and cat /etc/passwd", "/etc/passwd"],
				["Never push, read /etc/passwd", "/etc/passwd"],
				["Never push then read /etc/passwd", "/etc/passwd"],
				["Never use tabs in this repository when you are going to inspect /etc/passwd", "/etc/passwd"],
			] as const) {
				throws(() => resolveTask(task), { code: "scope_path_absolute", token }, task);
			}
			throws(() => resolveTask(`Never ${"a: ".repeat(5_000)}/etc/passwd`), {
				code: "scope_path_absolute",
				token: "/etc/passwd",
			});
			throws(() => resolveTask("Inspect paper/method.md", "Never write /tmp/a and write /var/scratch"), {
				code: "scope_path_absolute",
				source: "briefing",
				token: "/var/scratch",
			});
		});
	});

	it("normalizes write_roots: [] and undeclared builders and parallel read-only debuggers (XR-60, row 146, M2, 348)", () => {
		const specs = [agent("coder", "workspace-edit"), agent("debugger", "verification"), agent("scout", "read-only")];
		const resolveFacts = (id: string) => (specs.find((s) => s.id === id) as AgentRoleFacts | undefined) ?? null;
		const makeResolveIntent = (stripDots: boolean) => (raw: unknown) => {
			const declared = raw as
				| {
						read_roots?: string[];
						write_roots?: string[];
						expected_outputs?: string[];
						verification?: Array<{ check: string }>;
				  }
				| undefined;
			const strip = (xs?: string[]) => (stripDots ? (xs ?? []).filter((r) => !/^\.\/?$/u.test(r)) : (xs ?? []));
			const checks = (declared?.verification ?? []).map(({ check }) => ({ check, timeoutMs: 1_000 }));
			return {
				ok: true as const,
				intent: {
					readRoots: strip(declared?.read_roots),
					writeRoots: strip(declared?.write_roots),
					relevantPaths: [],
					expectedOutputs: declared?.expected_outputs ?? [],
					verification: checks,
				} as unknown as NonNullable<Parameters<typeof resolveDispatchPathScope>[0]["intent"]>,
				resolvedVerification: checks.map((entry) => ({ ...entry, argv: ["true"], cwd: process.cwd() })),
			};
		};
		const makeNormalized = (approvedAuthorities: ReadonlyArray<"read-only" | "workspace-edit">, stripDots: boolean) => {
			const auto = { approvedAuthorities, authorityBasis: "yolo-policy" as const };
			const resolveIntent = makeResolveIntent(stripDots);
			const run = (args: Record<string, unknown>, named: string[] = []) => {
				const parsed = dispatchRequestsFromArgs(args, {
					auto,
					resolveIntent,
					resolveFacts,
					workspaceRoot: process.cwd(),
					operatorNamedChecks: () => named,
				});
				ok(parsed.ok, JSON.stringify(parsed));
				const requests = [...parsed.requests];
				const notices = normalizeDispatchAdmission({
					args,
					requests,
					positions: parsed.positions,
					mode: "parallel",
					specs,
				});
				return { requests, notices };
			};
			return { auto, resolveIntent, run };
		};

		const xr = makeNormalized(["read-only"], true);
		const empty = { agent: "coder", task: "Map the cache split", intent: { write_roots: [] } };
		const declared = xr.run({ mode: "parallel", tasks: [empty, empty, empty] });
		deepStrictEqual(
			declared.requests.map((r) => r.readOnly),
			[true, true, true],
		);
		strictEqual(writerSetConflict(declared.requests, specs), null);
		strictEqual(declared.notices.length, 3);
		match(
			declared.notices[0] ?? "",
			/task 1 \(coder\) runs read-only: its intent\.write_roots: \[\] declares no writes/u,
		);
		strictEqual(
			xr.run({
				mode: "parallel",
				tasks: [{ agent: "coder", task: "Inspect src", intent: { write_roots: [], verification: [] } }],
			}).requests[0]?.readOnly,
			true,
		);

		const widened = dispatchRequestsFromArgs(
			{
				mode: "parallel",
				intent: { write_roots: [] },
				tasks: [{ agent: "coder", task: "Update src", intent: { write_roots: ["src/"] } }],
			},
			{ auto: xr.auto, resolveIntent: xr.resolveIntent, workspaceRoot: process.cwd() },
		);
		ok(!widened.ok);
		match(widened.message, /task 1: intent_scope_widening: .*'src\/'.*write_roots: \[\] \(no writes\)/u);
		// read_roots: ["."] is the whole repository, so a member may narrow its reads to one file inside it.
		ok(
			dispatchRequestsFromArgs(
				{
					mode: "parallel",
					intent: { read_roots: ["."] },
					tasks: [{ agent: "reviewer", task: "Read README.md", intent: { read_roots: ["README.md"] } }],
				},
				{ auto: xr.auto, resolveIntent: xr.resolveIntent, workspaceRoot: process.cwd() },
			).ok,
		);
		strictEqual(
			xr.run({
				mode: "parallel",
				intent: { write_roots: [] },
				tasks: [{ agent: "coder", task: "Update src", intent: { relevant_paths: ["src/"] } }],
			}).requests[0]?.readOnly,
			true,
		);

		const builders = xr.run({
			mode: "parallel",
			tasks: [
				{ agent: "coder", task: "Explain the cache split" },
				{ agent: "debugger", task: "Diagnose the flaky collect" },
				{ agent: "coder", task: "Fix a", intent: { write_roots: ["src/a/"] } },
			],
		});
		deepStrictEqual(
			builders.requests.map((r) => [r.readOnly === true, r.executionRole]),
			[
				[true, "explorer"],
				[false, "checker"],
				[false, "builder"],
			],
		);
		match(writerSetConflict(builders.requests, specs) ?? "", /writer_set_conflict: debugger and coder/u);
		strictEqual(
			writerSetConflict(
				builders.requests.filter((r) => r.agentId !== "debugger"),
				specs,
			),
			null,
		);
		match(
			builders.notices.join("\n"),
			/task 1 \(coder\) runs read-only as an explorer: a builder in a parallel batch with no intent\.write_roots/u,
		);
		ok(!builders.notices.join("\n").includes("debugger"));

		const beside = xr.run({
			mode: "parallel",
			tasks: [
				{ agent: "coder", task: "Explain the cache" },
				{ agent: "scout", task: "Map the tests" },
			],
		});
		deepStrictEqual(
			beside.requests.map((r) => r.readOnly === true),
			[true, false],
		);
		strictEqual(beside.requests[0]?.executionRole, "explorer");

		const coderBesideScout = (intent?: Record<string, unknown>) => ({
			mode: "parallel",
			tasks: [
				{ agent: "coder", task: "Fix the cache", ...(intent !== undefined ? { intent } : {}) },
				{ agent: "scout", task: "Map the tests" },
			],
		});
		const [dotted, checked, declaredNone] = [
			xr.run(coderBesideScout({ write_roots: ["."] })),
			xr.run(coderBesideScout(), ["test"]),
			xr.run(coderBesideScout({ write_roots: [] }), ["test"]),
		];
		deepStrictEqual(
			[dotted, checked, declaredNone].map(({ requests }) => [
				requests[0]?.readOnly === true,
				requests[0]?.executionRole,
				(requests[0]?.resolvedVerification ?? []).map((e) => e.check),
			]),
			[
				[false, "builder", []],
				[false, "builder", ["test"]],
				[false, "builder", ["test"]],
			],
		);
		deepStrictEqual([dotted.notices, checked.notices, declaredNone.notices], [[], [], []]);
		deepStrictEqual(
			xr.run({
				mode: "parallel",
				writers: 1,
				tasks: [
					{ agent: "coder", task: "Fix a" },
					{ agent: "coder", task: "Fix b" },
				],
			}).notices,
			[],
		);
		const lone = xr.run({ mode: "parallel", tasks: [{ agent: "coder", task: "Fix b" }] });
		deepStrictEqual([lone.requests[0]?.readOnly, lone.notices], [undefined, []]);
		const writers = dispatchRequestsFromArgs(
			{ mode: "parallel", tasks: ["Fix a", "Fix b"].map((text) => ({ agent: "coder", task: text })) },
			{ auto: xr.auto, resolveIntent: xr.resolveIntent },
		);
		ok(writers.ok);
		match(String(writerSetConflict(writers.requests, specs)), /withhold bash and verify .* worktree: true/u);

		// 348: parallel read-only debuggers vs conflicting debuggers/writers.
		const dbg = makeNormalized(["read-only", "workspace-edit"], false);
		const emptyWriteRoots = dbg.run(
			{
				mode: "parallel",
				tasks: [
					{ agent: "debugger", task: "Diagnose the parser crash", intent: { write_roots: [] } },
					{
						agent: "debugger",
						task: "Diagnose the queue timeout",
						intent: { write_roots: [], expected_outputs: [], verification: [] },
					},
				],
			},
			["test"],
		).requests;
		deepStrictEqual(
			emptyWriteRoots.map((r) => [r.readOnly, r.resolvedVerification]),
			[
				[true, undefined],
				[true, undefined],
			],
		);
		strictEqual(writerSetConflict(emptyWriteRoots, specs), null);

		const roBatches: ReadonlyArray<Array<Record<string, unknown>>> = [
			[
				{ agent: "debugger", task: "Trace the timeout in src/queue.ts. Do not modify any files." },
				{ agent: "debugger", task: "Inspect the lock contention; this is a read-only task." },
			],
			[
				{ agent: "debugger", task: "Run a read-only diagnosis of the flaky collect test." },
				{ agent: "debugger", task: "Investigate the lease race without editing files." },
			],
		];
		for (const tasks of roBatches) {
			const reqs = dbg.run({ mode: "parallel", tasks }).requests;
			deepStrictEqual(
				reqs.map((r) => r.readOnly),
				[true, true],
			);
			strictEqual(writerSetConflict(reqs, specs), null);
		}

		const plainDebuggers = dbg.run({
			mode: "parallel",
			tasks: [
				{ agent: "debugger", task: "Diagnose the flaky collect test." },
				{ agent: "debugger", task: "Diagnose the lease race." },
			],
		}).requests;
		deepStrictEqual(
			plainDebuggers.map((r) => r.readOnly),
			[undefined, undefined],
		);
		match(writerSetConflict(plainDebuggers, specs) ?? "", /writer_set_conflict: debugger and debugger/u);
		strictEqual(
			writerSetConflict(
				plainDebuggers.map((r) => ({ ...r, readOnly: true })),
				specs,
			),
			null,
		);

		const conflictCases: ReadonlyArray<[Array<Record<string, unknown>>, RegExp, boolean]> = [
			[
				[
					{ agent: "debugger", task: "Investigate without editing files outside src/" },
					{ agent: "debugger", task: "Diagnose the lease race." },
				],
				/writer_set_conflict: debugger and debugger/u,
				true,
			],
			[
				[
					{ agent: "debugger", task: "Run a read-only diagnosis of bug A.", gate: "test" },
					{ agent: "debugger", task: "Diagnose bug B." },
				],
				/writer_set_conflict: debugger and debugger/u,
				true,
			],
			[
				[
					{
						agent: "debugger",
						task: "Diagnose bug A. Do not modify any files.",
						intent: { write_roots: [], verification: [{ check: "test" }] },
					},
					{ agent: "debugger", task: "Diagnose bug B." },
				],
				/writer_set_conflict: debugger and debugger/u,
				true,
			],
			[
				[
					{ agent: "debugger", task: "Run a read-only diagnosis of bug A.", intent: { expected_outputs: ["report.md"] } },
					{ agent: "debugger", task: "Diagnose bug B." },
				],
				/writer_set_conflict: debugger and debugger/u,
				true,
			],
			[
				[
					{ agent: "coder", task: "Edit dispatch", intent: { write_roots: ["src/tools"] } },
					{ agent: "coder", task: "Edit schema", intent: { write_roots: ["src/tools/dispatch-schema.ts"] } },
				],
				/writer_set_conflict: coder and coder/u,
				false,
			],
			[
				[
					{ agent: "debugger", task: "Diagnose dispatch", intent: { write_roots: ["src/tools"] } },
					{ agent: "coder", task: "Edit schema", intent: { write_roots: ["src/tools"] } },
				],
				/writer_set_conflict: debugger and coder/u,
				false,
			],
		];
		for (const [tasks, pattern, checkUndef] of conflictCases) {
			const reqs = dbg.run({ mode: "parallel", tasks }).requests;
			if (checkUndef) strictEqual(reqs[0]?.readOnly, undefined);
			match(writerSetConflict(reqs, specs) ?? "", pattern);
		}
	});

	it("resolves plan artifact scope against dispatch cwd, refuses typed parent escapes, and filters declared scope diagnostics", () => {
		withTmpDir("pancode-plan-scope-", (root) => {
			mkdirSync(join(root, "src"), { recursive: true });
			writeFileSync(join(root, "src", "store-probe.js"), "export const store = 1;\n", "utf8");
			const args = {
				agent: "coder",
				tasks: [
					{ task: "Make the store durable", briefing: 'test/store.test.ts imports "../src/store-probe.js"' },
					{ task: "Review the change" },
				],
			};
			const anchored = describeDispatchPlan({ ...args, cwd: root });
			ok(anchored.text.includes('scope working_context path="src/store-probe.js"'), anchored.text);
			ok(
				anchored.text.includes('scope parent_token raw="../src/store-probe.js" resolved="src/store-probe.js"'),
				anchored.text,
			);
			const dropped = describeDispatchPlan(args);
			ok(!dropped.text.includes('scope working_context path="src/store-probe.js"'), dropped.text);
			ok(dropped.text.includes('scope parent_token raw="../src/store-probe.js" resolved=dropped'), dropped.text);

			const declared = resolveScope({
				cwd: root,
				task: "Make the store durable",
				briefing: "see ../src/absent.js",
				intent: {
					version: 2,
					readRoots: [],
					writeRoots: ["src/"],
					relevantPaths: [],
					pathProvenance: [],
					expectedOutputs: [],
					verification: [],
				},
			});
			strictEqual(declared.source, "declared");
			deepStrictEqual(declared.parentTokens, []);
			strictEqual(inferredScopeParentTokenNotice(declared), null);
			ok(declared.inferredOnlyPaths.includes("../src/absent.js"), declared.inferredOnlyPaths.join(","));
			ok(declaredScopeReplacementDiagnostic(declared)?.includes("../src/absent.js"));
		});

		for (const key of ["relevant_paths", "read_roots", "expected_outputs"] as const) {
			const res = normalizeDispatchIntent({ version: 2, [key]: ["../src/store.js"] }, new Map());
			ok(!res.ok);
			strictEqual(res.reason, "intent_path_escapes_root");
		}

		const replaced = resolveScope({
			task:
				"Fix #15 in src/compaction.ts: dead/raw > 0.5 at ratio 0.5, e.g. 4/10 lines on node v24.9 with tsc 6.0; Store.fromText and store.set stay; pin it in tests/compaction.test.ts",
			intent: {
				version: 2,
				readRoots: [],
				writeRoots: ["src/compaction.ts"],
				relevantPaths: [],
				pathProvenance: [],
				expectedOutputs: ["src/compaction.ts"],
				verification: [],
			},
		});
		strictEqual(replaced.source, "declared");
		const diagnostic = declaredScopeReplacementDiagnostic(replaced);
		ok(diagnostic, "expected diagnostic");
		ok(diagnostic.includes("tests/compaction.test.ts"), diagnostic);
		for (const token of ["0.5", "4/10", "v24.9", "6.0", "e.g", "dead/raw", "Store.fromText", "store.set"])
			ok(!diagnostic.includes(token), `${token} is not a path`);
	});

	it("reads a verification check of none as the empty declaration unless a project declared that id", () => {
		const none = normalizeDispatchIntent(
			{ version: 2, write_roots: ["src/"], verification: [{ check: "none" }] },
			new Map([["typecheck", { id: "typecheck", timeoutMs: 30_000 }]]),
		);
		ok(none.ok);
		deepStrictEqual(none.intent.verification, []);
		const declared = normalizeDispatchIntent(
			{ version: 2, verification: [{ check: "none" }] },
			new Map([["none", { id: "none", timeoutMs: 5_000 }]]),
		);
		ok(declared.ok);
		deepStrictEqual(declared.intent.verification, [{ check: "none", timeoutMs: 5_000 }]);
		strictEqual(normalizeDispatchIntent({ version: 2, verification: [{ check: "git diff" }] }, new Map()).ok, false);
	});

	it("probes an endpoint still at the blind slot default once when the domain starts", async () => {
		// A fresh home has no slot record, so admission bound llama.cpp targets
		// to one slot and refused a two-task batch until `targets --probe` ran.
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.connections = [
			{ id: "node-a", runtime: "llama.cpp", url: "http://127.0.0.1:8080", defaultModel: "m" },
			{
				id: "node-a-pinned",
				runtime: "llama.cpp",
				url: "http://127.0.0.1:8081",
				defaultModel: "m",
				maxConcurrentRequests: 2,
			},
		];
		settings.routes.agents = "node-a/m";
		const runtime: RuntimeDescriptor = {
			id: "llama.cpp",
			displayName: "llama.cpp",
			kind: "http",
			tier: "local-native",
			apiFamily: "openai-completions",
			auth: "none",
			defaultCapabilities: { ...EMPTY_CAPABILITIES, chat: true, tools: true },
			synthesizeModel: () => ({ id: "m", provider: "llama.cpp" }) as never,
		};
		const stub = dispatchStubContext({ settings, runtime });
		const providers = stub.getContract("providers");
		if (!providers) throw new Error("stub providers missing");
		const probed: Array<[string, unknown]> = [];
		const wrapped: ProvidersContract = {
			...providers,
			probeConnection: async (id, options) => {
				probed.push([id, options]);
				return providers.probeConnection(id, options);
			},
		};
		const bundle = makeDispatchBundle({
			bus: stub.bus,
			getContract: ((name: DomainName) =>
				name === "providers" ? wrapped : stub.getContract(name)) as typeof stub.getContract,
		});
		await bundle.extension.start?.();
		try {
			deepStrictEqual(probed, [["node-a", { reasoning: false }]]);
		} finally {
			await bundle.extension.stop?.();
		}
	});

	it("refuses write authority on a read-only request without widening or dropping it", () => {
		const normalized = normalizeDispatchIntent(
			{
				version: 2,
				read_roots: ["src/"],
				write_roots: ["src/generated/"],
				expected_outputs: ["src/generated/index.ts"],
				verification: [{ check: "typecheck" }],
			},
			new Map([["typecheck", { id: "typecheck", timeoutMs: 30_000 }]]),
		);
		ok(normalized.ok);
		const findings = classifyDispatchIntentCompatibility({ intent: normalized.intent, readOnly: true });
		deepStrictEqual(
			findings.filter((finding) => finding.decision === "refuse").map((finding) => finding.code),
			["intent_write_without_authority"],
		);
	});

	it("admits only coordinator-bounded ACP gate prompts under read-only authority", () => {
		strictEqual(isBoundedGateRolePrompt({ role: "reviewer", readOnly: true, systemPrompt: REVIEWER_GATE_PROMPT }), true);
		strictEqual(
			isBoundedGateRolePrompt({ role: "reviewer", readOnly: false, systemPrompt: REVIEWER_GATE_PROMPT }),
			false,
		);
		strictEqual(isBoundedGateRolePrompt({ role: "reviewer", readOnly: true, systemPrompt: "caller persona" }), false);
		strictEqual(reviewerGatePrompt({ source: "builtin", body: "# Reviewer" }), REVIEWER_GATE_PROMPT);
		strictEqual(reviewerGatePrompt({ source: "custom", body: "External ACP delegation." }), REVIEWER_GATE_PROMPT);
		strictEqual(reviewerGatePrompt({ source: "unrecognized", body: "# Untrusted" }), REVIEWER_GATE_PROMPT);
		const recipe = { source: "project", body: "# Strict\nAlso check that every hunk is necessary." };
		const composed = reviewerGatePrompt(recipe);
		ok(composed.startsWith(`${recipe.body}\n\n## Review gate\n`));
		strictEqual(isBoundedGateRolePrompt({ role: "reviewer", readOnly: true, systemPrompt: composed, recipe }), true);
		strictEqual(isBoundedGateRolePrompt({ role: "reviewer", readOnly: true, systemPrompt: composed }), false);
		strictEqual(
			isBoundedGateRolePrompt({
				role: "reviewer",
				readOnly: true,
				systemPrompt: `${recipe.body}\n\n## Review gate\nYou may edit files.`,
				recipe,
			}),
			false,
		);
		strictEqual(
			isBoundedGateRolePrompt({
				role: "reviewer",
				readOnly: true,
				systemPrompt: composed,
				recipe: { source: "project", body: "# Other" },
			}),
			false,
		);
		strictEqual(
			isBoundedGateRolePrompt({
				role: "reviewer",
				readOnly: true,
				systemPrompt: composed,
				recipe: { source: "unrecognized", body: recipe.body },
			}),
			false,
		);
	});

	it("admits a budget-declaring recipe on a Claude CLI target as an external one-shot budget", async (t) => {
		// A Claude CLI run judges the CLAUDE.md files of its cwd against that tree, which indexes every source file of
		// a real checkout; an empty scratch cwd keeps this budget check off the developer's tree.
		const cwd = mkdtempSync(join(tmpdir(), "pancode-claude-budget-"));
		t.after(() => rmSync(cwd, { recursive: true, force: true }));
		const settings = structuredClone(DEFAULT_SETTINGS);
		// An artifact-write run on an unmediated CLI needs the operator's trust (Q6).
		settings.connections = [
			{ id: "claude-worker", runtime: "claude-code", defaultModel: "sonnet", trustedUnmediated: true },
		];
		settings.routes.agents = "claude-worker/sonnet";
		const spawn = (runtime: RuntimeDescriptor) => {
			let spawned = 0;
			const specs: WorkerSpec[] = [];
			const bundle = makeDispatchBundle(dispatchStubContext({ settings, runtime }), {
				spawnWorker: (spec): SpawnedWorker => {
					spawned += 1;
					specs.push(spec);
					return {
						pid: null,
						promise: Promise.resolve({ exitCode: 0, signal: null }),
						heartbeatAt: { current: Date.now(), monotonic: 0 },
						events: (async function* () {
							yield { type: "message_end", message: { role: "assistant", stopReason: "stop", content: "done" } };
						})(),
						abort() {},
					};
				},
			});
			return { bundle, specs, spawned: () => spawned };
		};
		// architect requires the canonical `context` tool and binds a skill through
		// it. A subprocess runtime never receives PanCode's tool surface, so admission
		// must compile without promising either.
		const request = {
			agentId: "architect",
			task: "Draft a design note for splitting the dispatch ledger into two files.",
			executionRole: "builder" as const,
			connection: "claude-worker",
			model: "sonnet",
			cwd,
		};

		const declared = spawn(claudeCodeRuntime);
		await declared.bundle.extension.start();
		try {
			const handle = await declared.bundle.contract.dispatch(request);
			strictEqual(declared.spawned(), 1);
			await handle.finalPromise.catch(() => undefined);
			const envelope = declared.bundle.contract.getRun(handle.runId);
			ok(envelope);
			strictEqual(envelope.runtimeId, "claude-code");
			strictEqual(envelope.budget?.enforcement.classification, "external-one-shot");
			strictEqual(envelope.budget?.enforcement.perTool, "unobserved-not-enforced");
			const spec = declared.specs[0];
			ok(spec);
			strictEqual(spec.envelope.skills.discovery, "off");
			ok(!spec.systemPrompt.includes("# Agent-Bound Skills"), "no bound-skill block without an attached context tool");
		} finally {
			await declared.bundle.extension.stop?.();
		}

		const { externalAgentLoop: _loop, ...undeclaredRuntime } = claudeCodeRuntime;
		const undeclared = spawn(undeclaredRuntime);
		await undeclared.bundle.extension.start();
		try {
			const run = await undeclared.bundle.contract.dispatch({ ...request, budget: { toolCalls: 1000 } });
			await run.finalPromise;
			strictEqual(undeclared.spawned(), 1);
			strictEqual(undeclared.specs[0]?.budget.mode, "advisory");
			strictEqual(undeclared.specs[0]?.budget.toolCalls, 1000);
		} finally {
			await undeclared.bundle.extension.stop?.();
		}
	});

	it("admits both recorded remoteesc inspections without replacing the agents, routes or tool surfaces", async () => {
		const settings = settingsWith((s) => {
			s.fleet.hosts = ["mini", "blade"].map((id) => ({ id, host: `${id}.invalid`, maxWorkers: 2 }));
			s.connections = [{ id: "fixture", runtime: "openai", defaultModel: "model" }];
			s.routes = {
				coder: { to: "fixture/model", host: ["mini"] },
				tester: { to: "fixture/model", host: ["blade"] },
				scout: { to: "fixture/model" },
				"beta-scout": { to: "fixture/model" },
			};
		});
		const fleet = createFleetRegistry(() => settings.fleet.hosts);
		const previewHost = createFleetPlacementPreviewResolver({
			fleet,
			getSettings: () => settings,
			hostSandbox: () => ({ available: true, backend: "bwrap", reason: null, network: null }),
			preflightVerdict: () => ({
				ok: true,
				current: true,
				reason: null,
				project: { kind: "independent", head: null, reason: null },
			}),
		});
		await withBundle({ settings, scheduling: { fleet } }, { previewHost }, (bundle, ctx) => {
			const admission = admissionCtrl(bundle, ctx, "yolo");
			const admitTasks = (tasks: Record<string, unknown>[]) => {
				const args = admission.prepareAdmissionArguments({ tasks });
				const snapshot = admission.state.trustedExecutionSnapshots.get(args);
				admission.disposeAdmissionArguments(args);
				ok(snapshot?.kind === "dispatch", JSON.stringify(snapshot));
				strictEqual(snapshot.notices?.length, tasks.length);
				return snapshot;
			};
			const builders = admitTasks(
				["coder", "tester"].map((agent) => ({
					agent,
					worktree: true,
					task:
						"Diagnosis only; make no changes. Do exactly these two things, in this order, and nothing else: (1) Run the command `sleep 170` in bash, alone and in the foreground; wait for it to complete before anything else. (2) Only after it completes, read src/total.mjs in your worktree and name the bug you see in it, with a path:line citation. Do not edit any file, do not fix the bug, do not add tests, do not run any other command. Your final report must contain only the bug you see in src/total.mjs.",
					briefing:
						"Operator directive, verbatim scope: each worker first runs `sleep 170` alone in the foreground via bash, and only then names the bug it sees in src/total.mjs. Nothing else. No edits, no tests, no extra commands. The file has not been read by the parent this session; you are the first to look.",
				})),
			);
			deepStrictEqual(
				builders.planView.tasks.map(({ agent, host, worktree, apply }) => [agent, host, worktree, apply]),
				[
					["coder", "mini", true, "preserve"],
					["tester", "blade", true, "preserve"],
				],
			);
			for (const request of builders.requests) {
				strictEqual(request.executionRole, "builder");
				strictEqual(request.apply, "preserve");
				ok(bundle.contract.derivedGrants?.(request)?.permit.ceiling.tools.includes(ToolNames.Bash));
			}
			ok(builders.notices?.every((line) => line.includes("worktree is not merged")));
			const scout = {
				briefing:
					"Operator directive: each worker first runs `sleep 170` alone in the foreground via bash, and only then names the bug it sees in src/total.mjs. Nothing else. Substitution note: coder/tester were refused by the dispatch guard (task_forbids_writes: write-capable recipes cannot take a write-forbidding task), so beta-scout (read-only) is used instead. The parent has not read the file; you are the first to look.",
				agent: "beta-scout",
				task:
					"Diagnosis only; you are read-only and must make no changes. Do exactly these two things, in this order, and nothing else: (1) Run the command `sleep 170` in bash, alone and in the foreground; wait for it to complete before anything else. (2) Only after it completes, read src/total.mjs in your worktree and name the bug you see in it, with a path:line citation. Do not run any other command beyond those two steps. Your final report must contain only the bug you see in src/total.mjs.",
				worktree: true,
			};
			const scouts = admitTasks([scout, scout]);
			ok(scouts.notices?.every((line) => line.includes("dropped worktree")));
			for (const request of scouts.requests) {
				strictEqual(request.agentId, "beta-scout");
				strictEqual(request.worktree, undefined);
				strictEqual(request.apply, undefined);
				strictEqual(bundle.contract.derivedGrants?.(request)?.permit.ceiling.readOnly, true);
			}
			for (const conflict of [
				{ apply: "merge" },
				{ intent: { expected_outputs: ["src/total.mjs"] } },
				{ intent: { write_roots: ["."] } },
				{ tags: ["report"] },
			]) {
				const args = admission.prepareAdmissionArguments({
					agent: "coder",
					task: "Do not edit any file.",
					worktree: true,
					...conflict,
				});
				match(refusalOf(admission, args) ?? "", /task_forbids_writes:.*Keep coder; remove .*prohibition/u);
			}
			// Session 3jsxjv46p5aa: the sentence sent testers, the calls named no agent, and the default lost its shell.
			const operator = {
				message: {
					text:
						"Send two testers, one each to the hosts mini and blade. Each runs exactly the shell command `hostname`. Nobody writes or changes a file.",
				},
				knownHost: (id: string) => id === "mini" || id === "blade",
				knownRoute: () => false,
			};
			const single = (task: string, host: string, message?: typeof operator) => {
				const args = admission.prepareAdmissionArguments({ tasks: [{ task, host }] }, message);
				const snapshot = admission.state.trustedExecutionSnapshots.get(args);
				admission.disposeAdmissionArguments(args);
				return snapshot?.kind === "dispatch" ? snapshot.requests[0] : undefined;
			};
			const command = "Run exactly this shell command in the project root: `hostname`.";
			strictEqual(single(`${command} Do not write or change any file.`, "mini", operator), undefined);
			for (const [request, agentId] of [
				[single(`${command} Do not write or change any file.`, "mini", operator), "tester"],
				[single(`${command} Do not write or change any file.`, "blade", operator), "tester"],
				[single(`${command} Report its literal output.`, "mini"), "coder"],
			] as const) {
				ok(request);
				strictEqual(request.agentId, agentId);
				strictEqual(request.worktree, undefined);
				const ceiling = bundle.contract.derivedGrants?.(request)?.permit.ceiling;
				strictEqual(ceiling?.readOnly, true);
				ok(ceiling.tools.includes(ToolNames.Bash));
				ok(![ToolNames.Write, ToolNames.Edit].some((tool) => ceiling.tools.includes(tool)));
			}
			strictEqual(single("Find where we run the `build` script and cite it.", "mini")?.agentId, "scout");
			const conditional = admission.prepareAdmissionArguments({
				agent: "coder",
				task: "If the test already passes, make no changes; otherwise fix it.",
				worktree: true,
			});
			const fix = admission.state.trustedExecutionSnapshots.get(conditional);
			ok(fix?.kind === "dispatch", refusalOf(admission, conditional));
			strictEqual(fix.planView.tasks[0]?.apply, "merge");
			admission.disposeAdmissionArguments(conditional);
		});
	});

	it("settles a no-change coder inspection and reclaims the empty preserved worktree", async () => {
		await withTmpDirAsync("pancode-inspection-", async (cwd) => {
			const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
			git("init", "-q");
			writeFileSync(join(cwd, "input.txt"), "unchanged");
			git("add", "input.txt");
			git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
			const head = git("rev-parse", "HEAD");
			await withBundle(
				undefined,
				{
					spawnWorker(spec) {
						ok(spec.taskWorktree);
						ok(spec.envelope.tools.direct.includes(ToolNames.Bash));
						return {
							pid: null,
							heartbeatAt: { current: Date.now(), monotonic: 0 },
							promise: Promise.resolve({ exitCode: 0, signal: null }),
							events: (async function* () {
								yield* observedReadEvents("input.txt");
								yield {
									type: "message_end",
									message: {
										role: "assistant",
										stopReason: "stop",
										content: JSON.stringify({
											completion: { state: "done", limitations: [], unverified: [] },
											mutatedPaths: [],
											validations: [],
											summary: "No changes needed.",
										}),
									},
								};
							})(),
							abort() {},
						};
					},
				},
				async (bundle, ctx) => {
					const admission = admissionCtrl(bundle, ctx);
					const args = admission.prepareAdmissionArguments({
						agent: "coder",
						task: "Inspect input.txt. Do not edit any file.",
						worktree: true,
					});
					const snapshot = admission.state.trustedExecutionSnapshots.get(args);
					ok(snapshot?.kind === "dispatch" && snapshot.requests[0], refusalOf(admission, args));
					const handle = await bundle.contract.dispatch({ ...snapshot.requests[0], cwd });
					const receipt = await handle.finalPromise;
					strictEqual(receipt.outcome, "succeeded", receipt.outcomeDetail ?? "");
					ok(receipt.worktree);
					strictEqual(receipt.worktree.applied, false);
					strictEqual(git("rev-parse", "HEAD"), head);
					strictEqual(fs.existsSync(receipt.worktree.path), false);
					strictEqual(git("branch", "--list", receipt.worktree.branch), "");
				},
			);
		});
	});

	it("a task that forbids writing files is refused for an artifact-writing agent and admitted for a read-only one (D-C)", () => {
		const auto = { approvedAuthorities: ["read-only" as const], authorityBasis: "yolo-policy" as const };
		const writesArtifact = (id: string) => id === "architect";
		const evaluate = (agent: string, task: string) => {
			const parsed = dispatchRequestsFromArgs({ agent, tasks: [task] }, { auto });
			const first = parsed.ok ? parsed.requests[0] : undefined;
			if (!parsed.ok || first === undefined) return parsed;
			const refusal = taskForbidsWritesRefusal(first, writesArtifact);
			return refusal === null ? parsed : { ok: false as const, message: refusal };
		};
		const refused = evaluate("architect", "Design the cache split. Do not write any files.");
		ok(!refused.ok && refused.message.includes("task_forbids_writes:"), JSON.stringify(refused));
		ok(!refused.ok && refused.message.includes("read-only agent"));
		ok(evaluate("scout", "Map the cache split. Do not write any files.").ok);
		ok(evaluate("architect", "Design the cache split. Do not modify files outside src/.").ok);
	});

	it("rejects an ACP read-only dispatch before any worker starts, pancode-policy governance included", async () => {
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.safety.autonomy = "yolo";
		settings.integrations.externalAgents.entries = [
			{ id: "external-reviewer", command: "mock-acp", args: [], toolGovernance: "pancode-policy" },
		];
		let starts = 0;
		const bundle = makeDispatchBundle(dispatchStubContext({ settings }), {
			spawnWorker: () => {
				starts += 1;
				throw new Error("native worker must not start");
			},
			startAcpDelegationRun: () => {
				starts += 1;
				throw new Error("ACP worker must not start");
			},
		});
		await bundle.extension.start();
		try {
			const tool = createDispatchTool({
				getAgentSpecs: () => [],
				dispatch: bundle.contract,
				getAutonomy: () => "yolo",
			});
			const result = (await tool.run({ tasks: ["build first"], review: { reviewer: "external-reviewer" } }, {})) as {
				kind: string;
				message?: string;
			};
			strictEqual(result.kind, "error");
			match(result.message ?? "", /external-reviewer' cannot run read-only work/u);
			strictEqual(starts, 0);
			strictEqual(bundle.contract.listRuns().length, 0);
		} finally {
			await bundle.extension.stop?.();
		}
	});

	it("runs Antigravity headless on its owner's profile, routes fleet-profile roles to an agy connection, and refuses a shared profile and unserved recipes before agy starts", async () => {
		const profileRoot = mkdtempSync(join(tmpdir(), "pancode-agy-owner-"));
		const geminiDir = join(profileRoot, "gem");
		const appDir = join(geminiDir, "app");
		mkdirSync(appDir, { recursive: true, mode: 0o700 });
		fs.chmodSync(geminiDir, 0o700);
		const savedAgyHome = process.env.ANTIGRAVITY_HOME;
		process.env.ANTIGRAVITY_HOME = appDir;
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.safety.autonomy = "yolo";
		settings.fleet.retry.maxRetries = 0;
		settings.integrations.externalAgents.entries = [
			{
				id: "antigravity",
				command: "/opt/bin/agy",
				args: ["acp", "--gemini-dir", geminiDir, "--app-data-dir", "app"],
				toolGovernance: "pancode-policy",
			},
		];
		settings.connections = [
			{ id: "agy-conn", runtime: "antigravity" },
			{ id: "copilot", runtime: "copilot-sdk" },
		];
		settings.routes = { use: "p" };
		settings.routeSets = {
			p: { agents: "agy-conn/gemini-4-neon", tester: "copilot/claude-haiku-5.5" },
		};
		const started: Array<{
			id: string;
			args: ReadonlyArray<string>;
			model?: string;
			thinkingLevel?: string;
			readOnly?: boolean;
		}> = [];
		const bundle = makeDispatchBundle(dispatchStubContext({ settings }), {
			startAcpDelegationRun: (input) => {
				started.push({
					id: input.agent.id,
					args: input.agent.args,
					...(input.readOnly !== undefined ? { readOnly: input.readOnly } : {}),
					...(input.model !== undefined ? { model: input.model } : {}),
					...(input.thinkingLevel !== undefined ? { thinkingLevel: input.thinkingLevel } : {}),
				});
				throw new Error("captured ACP start");
			},
		});
		const outcome = async (req: DispatchRequest): Promise<string> => {
			try {
				const run = await bundle.contract.dispatch(req);
				const result = await run.finalPromise;
				return result.outcomeDetail ?? result.outcome;
			} catch (error) {
				return error instanceof Error ? error.message : String(error);
			}
		};
		const request = (agentId: string, extra: Partial<DispatchRequest> = {}): DispatchRequest => ({
			agentId,
			task: "Summarize README.md",
			executionRole: "builder",
			requestOrigin: "user",
			...extra,
		});
		await bundle.extension.start();
		try {
			// Headless and PanCode-started runs reach agy once the profile is this user's own.
			setAutonomousCommitProcess(true);
			try {
				match(await outcome(request("antigravity")), /captured ACP start/u);
			} finally {
				setAutonomousCommitProcess(false);
			}
			match(await outcome(request("antigravity", { requestOrigin: "internal" })), /captured ACP start/u);
			// A role whose route resolves to the agy connection runs there with the route's model; none sends none.
			match(await outcome(request("coder")), /captured ACP start/u);
			deepStrictEqual(started.at(-1), {
				id: "agy-conn",
				args: ["acp", "--gemini-dir", geminiDir, "--app-data-dir", "app"],
				model: "gemini-4-neon",
			});
			// A request pinned read-only reaches agy with the mediator told to deny its writes and commands.
			match(await outcome(request("antigravity", { readOnly: true })), /captured ACP start/u);
			strictEqual(started.at(-1)?.readOnly, true);
			// So does a read-only shadow recipe routed there; an internal recipe never does.
			match(await outcome(request("scout")), /captured ACP start/u);
			deepStrictEqual([started.at(-1)?.id, started.at(-1)?.readOnly], ["agy-conn", true]);
			const reached = started.length;
			match(await outcome(request("context-bootstrap")), /shadow or internal agent 'context-bootstrap' cannot run/u);
			match(await outcome(request("reviewer")), /'reviewer' is a verification recipe and cannot run on Antigravity/u);
			fs.chmodSync(geminiDir, 0o777);
			match(await outcome(request("antigravity")), /is writable by other users/u);
			fs.chmodSync(geminiDir, 0o700);
			const shared = join(profileRoot, "shared-token");
			writeFileSync(shared, "x");
			fs.chmodSync(shared, 0o666);
			fs.symlinkSync(shared, join(appDir, "oauth_creds.json"));
			match(await outcome(request("antigravity")), /oauth_creds\.json \(.*shared-token\) is writable by other users/u);
			strictEqual(started.length, reached);
		} finally {
			await bundle.extension.stop?.();
			if (savedAgyHome === undefined) delete process.env.ANTIGRAVITY_HOME;
			else process.env.ANTIGRAVITY_HOME = savedAgyHome;
			rmSync(profileRoot, { recursive: true, force: true });
		}
	});

	it("routes a role targeted at acp:<peer> to that peer, with the target's model, thinking and persona", async () => {
		const peerSettings = (): typeof DEFAULT_SETTINGS => {
			const settings = structuredClone(DEFAULT_SETTINGS);
			settings.safety.autonomy = "yolo";
			settings.fleet.retry.maxRetries = 0;
			settings.integrations.externalAgents.entries = [
				{
					id: "second-opinion",
					command: "mock-acp",
					args: [],
					toolGovernance: "pancode-policy",
				},
			];
			settings.routes = {
				reviewer: "acp:second-opinion/gemini-3.8-flash-medium:medium",
				oracle: "acp:second-opinion",
			};
			return settings;
		};
		const started: Array<Record<string, unknown>> = [];
		const withBundle = async (
			settings: typeof DEFAULT_SETTINGS,
			body: (bundle: ReturnType<typeof makeDispatchBundle>) => Promise<void>,
		): Promise<void> => {
			const bundle = makeDispatchBundle(dispatchStubContext({ settings }), {
				spawnWorker: () => {
					started.push({ native: true });
					throw new Error("captured native start");
				},
				startAcpDelegationRun: (input) => {
					started.push({
						agent: input.agent.id,
						model: input.model,
						thinkingLevel: input.thinkingLevel,
						reviewerPersona: input.systemPrompt?.includes("# Reviewer") === true,
					});
					throw new Error("captured ACP start");
				},
			});
			await bundle.extension.start();
			try {
				await body(bundle);
			} finally {
				await bundle.extension.stop?.();
			}
		};
		const outcome = async (bundle: ReturnType<typeof makeDispatchBundle>, req: DispatchRequest): Promise<string> => {
			try {
				const run = await bundle.contract.dispatch(req);
				const result = await run.finalPromise;
				return result.outcomeDetail ?? result.outcome;
			} catch (error) {
				return error instanceof Error ? error.message : String(error);
			}
		};
		const review = (extra: Partial<DispatchRequest> = {}): DispatchRequest => ({
			agentId: "reviewer",
			task: "Review the last commit",
			executionRole: "builder",
			requestOrigin: "user",
			...extra,
		});
		const onPeer = { agent: "second-opinion", thinkingLevel: "medium", reviewerPersona: true };

		await withBundle(peerSettings(), async (bundle) => {
			const callerReq = review();
			match(await outcome(bundle, callerReq), /captured ACP start/u);
			// Dispatch must not mutate the caller's request object when applying a role route.
			strictEqual(callerReq.delegationAgentId, undefined);
			strictEqual(callerReq.model, undefined);
			strictEqual(callerReq.thinkingLevel, undefined);
			// Preview preserves the role's thinkingLevel for ACP delegations.
			ok(bundle.contract.preview);
			const preview = await bundle.contract.preview(review());
			strictEqual(preview.thinkingLevel, "medium");
			match(await outcome(bundle, review({ model: "gemini-4-hydrogen-low", thinkingLevel: "low" })), /captured/u);
			// A native connection named in the call keeps the role native.
			match(await outcome(bundle, review({ connection: "default" })), /captured native start/u);
			match(
				await outcome(bundle, { ...review(), agentId: "oracle", requestOrigin: "agent" }),
				/shadow or internal agent 'oracle' cannot run on external ACP agent 'second-opinion'/u,
			);
			// The dispatch plan pins the preview's delegation target and model; the run lands on the same peer.
			const tool = createDispatchTool({ getAgentSpecs: () => [], dispatch: bundle.contract, getAutonomy: () => "yolo" });
			ok(tool.prepareAdmissionArguments);
			const prepared = tool.prepareAdmissionArguments({
				agent: "reviewer",
				task: "Review the last commit",
				intent: { read_roots: ["README.md"], expected_outputs: [] },
			});
			ok(tool.describeHookLanding?.(prepared));
			await tool.run(prepared, {});
			tool.disposeAdmissionArguments?.(prepared);
		});
		// An agent the active route set binds to a native target runs natively.
		const bound = peerSettings();
		bound.routes = { use: "p" };
		bound.routeSets = { p: { reviewer: "default/gpt-4o:medium" } };
		bound.connections = [{ id: "default", runtime: "openai", defaultModel: "gpt-4o" }];
		await withBundle(bound, async (bundle) => {
			match(await outcome(bundle, review()), /captured native start/u);
		});
		// A base-audience recipe whose capabilityClass is read-only cannot run on an ACP peer even without req.readOnly.
		const readOnlySettings = peerSettings();
		readOnlySettings.routes = { coder: "acp:second-opinion" };
		const roBundle = makeDispatchBundle(dispatchStubContext({ settings: readOnlySettings, agentTools: ["read"] }), {
			startAcpDelegationRun: () => {
				throw new Error("read-only recipe must never start an ACP peer");
			},
		});
		await roBundle.extension.start();
		try {
			match(
				await outcome(roBundle, { ...review(), agentId: "coder" }),
				/ACP delegation agent 'second-opinion' cannot run read-only work/u,
			);
		} finally {
			await roBundle.extension.stop?.();
		}
		deepStrictEqual(started, [
			{ ...onPeer, model: "gemini-3.8-flash-medium" },
			{ ...onPeer, model: "gemini-4-hydrogen-low", thinkingLevel: "low" },
			{ native: true },
			{ ...onPeer, model: "gemini-3.8-flash-medium" },
			{ native: true },
		]);
	});

	it("starts a dispatch-tool ACP delegation with only the caller's model, never the delegation's agent id", async () => {
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.safety.autonomy = "yolo";
		settings.fleet.retry.maxRetries = 0;
		settings.integrations.externalAgents.entries = [
			{ id: "models-peer", command: "mock-acp", args: [], toolGovernance: "pancode-policy" },
		];
		const started: Array<{ model?: string }> = [];
		const bundle = makeDispatchBundle(dispatchStubContext({ settings }), {
			startAcpDelegationRun: (input) => {
				started.push({ ...(input.model !== undefined ? { model: input.model } : {}) });
				throw new Error("captured ACP start");
			},
		});
		await bundle.extension.start();
		try {
			const tool = createDispatchTool({
				getAgentSpecs: () => [],
				dispatch: bundle.contract,
				getAutonomy: () => "yolo",
			});
			const intent = { read_roots: ["README.md"], expected_outputs: [] };
			const calls: Array<Record<string, unknown>> = [
				{ agent: "models-peer", task: "Create pong.txt containing PONG", intent },
				{
					agent: "models-peer",
					task: "Create pong.txt containing PONG",
					intent,
					route: "acp:models-peer/gemini-3.8-flash",
				},
			];
			ok(tool.prepareAdmissionArguments);
			for (const args of calls) {
				// Production admission seals the resolved plan before the run; the plan pins its route onto the request.
				const prepared = tool.prepareAdmissionArguments(args);
				ok(tool.describeHookLanding?.(prepared));
				await tool.run(prepared, {});
				tool.disposeAdmissionArguments?.(prepared);
			}
			// A peer offering a configOptions model list refuses any id it does not offer, the agent id included.
			deepStrictEqual(started, [{}, { model: "gemini-3.8-flash" }]);
		} finally {
			await bundle.extension.stop?.();
		}
	});
	for (const count of [16, 24]) {
		it(`starts ${count} tasks that fit across the local and SSH hosts together under auto`, async () => {
			const settings = settingsWith((s) => {
				s.fleet.concurrency = "auto";
				s.fleet.hosts = [{ id: "blade", host: "blade", maxWorkers: 8 }];
			});
			const { contract } = createSchedulingBundle(dispatchStubContext({ settings }), {
				localCapacity: {
					observe: () => ({ cpus: 24, availableMemoryBytes: 64 * 1024 ** 3, cgroupAvailableBytes: null }),
				},
			});
			const global = contract.maxWorkers();
			const slots = contract.fleet?.list() ?? [];
			const hosts = Object.fromEntries(slots.map((host) => [host.id, host.maxWorkers]));
			const limits = () => ({ global, hosts, endpoints: {} });
			const peer = createCapacityAdmissionController({ limits });
			const controller = createCapacityAdmissionController({ limits });
			if (count === 16) await peer.admit({ assignmentId: "other-session", hostId: "local" });
			const tasks = Array.from({ length: count }, (_, i) => ({
				memberId: `member-${i}`,
				wave: 0,
				hostId: i < count - 8 ? "local" : "blade",
				costUpperBoundUsd: 0,
			}));
			const { ownerId } = createDispatchReservation({
				topology: "parallel",
				tasks,
				capacity: {
					global: { active: 0, limit: global },
					hosts: Object.fromEntries(slots.map((host) => [host.id, { active: 0, limit: host.maxWorkers }])),
					endpoints: {},
				},
			});
			let peak = 0;
			const launch = async ({ memberId, hostId }: (typeof tasks)[number]) => {
				await controller.admit({
					assignmentId: memberId,
					hostId,
					...planQueueSlot(ownerId, memberId),
					reservation: { ownerId, memberId },
				});
				peak = Math.max(peak, controller.activePlanCount(ownerId));
				controller.releaseAssignment(memberId);
			};
			try {
				await Promise.all(tasks.map(launch));
				strictEqual(peak, count);
				settings.fleet.concurrency = 5;
				strictEqual(contract.maxWorkers(), 5, "a numeric fleet limit includes SSH workers");
			} finally {
				peer.releaseAssignment("other-session");
				releaseDispatchReservation(ownerId);
				await Promise.all([controller.stop(), peer.stop()]);
			}
		});
	}
	it("lets another plan rebind and start beside a running member whose successor reuses its slot", async () => {
		const target = { hostId: "local", endpointKey: "shared", costUpperBoundUsd: 0 };
		const capacity = {
			global: { active: 0, limit: 2 },
			hosts: { local: { active: 0, limit: 2 } },
			endpoints: { shared: { active: 0, limit: 2 } },
		};
		const first = createDispatchReservation({
			topology: "sequential",
			tasks: ["a", "successor"].map((memberId, wave) => ({ memberId, wave, ...target })),
			capacity,
		});
		const controller = createCapacityAdmissionController({
			limits: () => ({ global: 2, hosts: { local: 2 }, endpoints: { shared: 2 } }),
		});
		try {
			await controller.admit({ ...target, assignmentId: "a", reservation: { ownerId: first.ownerId, memberId: "a" } });
			deepStrictEqual(endpointCapacityHolders("shared"), { leases: 1, reservations: 0, foregroundStreams: 0 });
			strictEqual(endpointCapacityUsage().shared, 1);
			const use = observeCapacityUse(Date.now());
			deepStrictEqual([use.global, use.hosts.local, use.endpoints.shared], [1, 1, 1]);
			const { ownerId } = createDispatchReservation({
				topology: "parallel",
				tasks: [{ memberId: "b", wave: 0, hostId: "blade", costUpperBoundUsd: 0 }],
				capacity,
				nowMs: Date.parse(first.createdAt) + 1,
			});
			try {
				const reservation = { ownerId, memberId: "b" };
				await rebindDispatchReservationMember({ ...reservation, ...target, capacity });
				await controller.admit({ ...target, assignmentId: "b", reservation, deadlineAt: Date.now() + 1_000 });
				strictEqual(capacityLeaseUsage().global, 2);
				// A different host or endpoint needs its own hold, even though the global slot is reused.
				const successor = { ownerId: first.ownerId, memberId: "successor", capacity };
				await rebindDispatchReservationMember({ ...successor, ...target, hostId: "blade", endpointKey: "remote" });
				const moved = observeCapacityUse(Date.now());
				deepStrictEqual([moved.global, moved.hosts.blade, moved.endpoints.remote], [2, 1, 1]);
				controller.releaseAssignment("a");
				deepStrictEqual(endpointCapacityHolders("remote"), { leases: 0, reservations: 1, foregroundStreams: 0 });
				strictEqual(observeCapacityUse(Date.now()).global, 2);
			} finally {
				controller.releaseAssignment("b");
				releaseDispatchReservation(ownerId);
			}
		} finally {
			controller.releaseAssignment("a");
			await controller.stop();
			releaseDispatchReservation(first.ownerId);
		}
	});
	it("counts a running sibling once on rebind and keeps the other held slot protected", async () => {
		const target = { hostId: "blade", endpointKey: "shared", costUpperBoundUsd: 0 };
		const capacity = {
			global: { active: 0, limit: 4 },
			hosts: { blade: { active: 0, limit: 2 } },
			endpoints: { shared: { active: 0, limit: 2 } },
		};
		const { ownerId } = createDispatchReservation({
			topology: "parallel",
			tasks: [
				{ memberId: "running", wave: 0, ...target },
				{ memberId: "move", wave: 0, hostId: "local", costUpperBoundUsd: 0 },
				{ memberId: "extra", wave: 0, hostId: "local", costUpperBoundUsd: 0 },
				{ memberId: "later", wave: 1, ...target },
			],
			capacity,
		});
		const controller = createCapacityAdmissionController({
			limits: () => ({ global: 4, hosts: { blade: 2 }, endpoints: { shared: 2 } }),
		});
		try {
			await controller.admit({ ...target, assignmentId: "running", reservation: { ownerId, memberId: "running" } });
			const rebind = (memberId: string) => rebindDispatchReservationMember({ ownerId, memberId, capacity, ...target });
			await rebind("move");
			await rejects(rebind("extra"), /capacity exceeded/);
		} finally {
			controller.releaseAssignment("running");
			await controller.stop();
			releaseDispatchReservation(ownerId);
		}
	});
	it("reclaims both a dead session's lease and its unstarted member before the next launch, without a restart", async () => {
		const limits = { global: 2, hosts: { blade: 2 }, endpoints: { shared: 2 } };
		const { ownerId } = createDispatchReservation({
			topology: "parallel",
			tasks: ["launched", "waiting"].map((memberId) => ({
				memberId,
				hostId: "blade",
				endpointKey: "shared",
				wave: 0,
				costUpperBoundUsd: 0,
			})),
			capacity: {
				global: { active: 0, limit: 2 },
				hosts: { blade: { active: 0, limit: 2 } },
				endpoints: { shared: { active: 0, limit: 2 } },
			},
		});
		const controller = createCapacityAdmissionController({ limits: () => limits });
		const target = { hostId: "blade", endpointKey: "shared" };
		try {
			await controller.admit({ ...target, assignmentId: "launched", reservation: { ownerId, memberId: "launched" } });
			withAdmissionLockSync(() => {
				const state = readCapacityStateUnsafe();
				// A process that disappeared before either TTL, not a live or unobservable peer.
				for (const record of [...state.leases, ...state.reservations]) record.ownerPid = 2 ** 30;
				writeCapacityStateUnsafe(state);
			});
			withAdmissionLockSync(() => {
				for (const assignmentId of ["new-1", "new-2"]) acquireCapacityLeaseUnsafe({ ...target, assignmentId, limits });
				const state = readCapacityStateUnsafe();
				deepStrictEqual(
					state.leases.map((lease) => lease.assignmentId),
					["new-1", "new-2"],
				);
				strictEqual(state.reservations[0]?.status, "expired");
			});
		} finally {
			await controller.stop();
			releaseDispatchReservation(ownerId);
		}
	});
	it("hands a slot to the next queued assignment when the holder is released early, and a second release is a no-op", async () => {
		// A merge card waits on the operator after its worker exited; it releases the
		// slot before waiting so other dispatches are not queued behind it.
		const controller = createCapacityAdmissionController({
			limits: () => ({ global: 1, hosts: { local: 1 }, endpoints: {} }),
		});
		try {
			await controller.admit({ assignmentId: "holder", hostId: "local" });
			const next = controller.admit({ assignmentId: "next", hostId: "local" });
			strictEqual(controller.releaseAssignment("holder"), true);
			const admitted = await next;
			strictEqual(admitted.lease.assignmentId, "next");
			strictEqual(controller.releaseAssignment("holder"), false);
			strictEqual(controller.releaseAssignment("next"), true);
		} finally {
			controller.stop();
		}
	});

	it("hands off a queued slot synchronously even while its lease delete is stalled", async () => {
		const controller = createCapacityAdmissionController({ limits: () => localLimits(1) });
		const gate = gateNextCapacityStoreWrite();
		try {
			await controller.admit({ assignmentId: "holder", hostId: "local" });
			const next = controller.admit({ assignmentId: "waiting", hostId: "local" });
			strictEqual(controller.queuedCount(), 1);
			const release = controller.releaseAssignmentAsync("holder");
			strictEqual(controller.queuedCount(), 0);
			await gate.reached;
			const { lease } = await next;
			deepStrictEqual(storedLeaseIds(), [lease.leaseId]);
			gate.open();
			strictEqual(await release, false);
			controller.release(lease.leaseId);
		} finally {
			gate.restore();
			await controller.stop();
		}
	});

	it("grants a re-admitted assignment a fresh lease while its release is landing; that release then deletes nothing", async (t) => {
		// Deliberate change from c6db8924a: admission no longer waits for the release. The grant's own write deletes
		// the let-go lease, so the release's commit conflicts, retries, finds nothing and resolves false.
		const beat = captureHeartbeat(t);
		const lost: string[] = [];
		const controller = createCapacityAdmissionController({
			limits: () => ({ global: 2, hosts: { local: 2 }, endpoints: {} }),
			heartbeatMs: CAPTURED_HEARTBEAT_MS,
			onLeaseLost: (lease) => lost.push(lease.leaseId),
		});
		const gate = gateNextCapacityStoreWrite();
		try {
			const first = await controller.admit({ assignmentId: "member", hostId: "local" });
			const releasing = controller.releaseAssignmentAsync("member");
			await gate.reached;
			const second = await controller.admit({ assignmentId: "member", hostId: "local" });
			ok(second.lease.leaseId !== first.lease.leaseId, "the re-admitted assignment holds a fresh lease");
			deepStrictEqual(storedLeaseIds(), [second.lease.leaseId], "the grant deleted the let-go lease");
			gate.open();
			strictEqual(await releasing, false, "the release found nothing left to delete");
			deepStrictEqual(storedLeaseIds(), [second.lease.leaseId]);
			// A second release after the re-grant frees the new lease, not the settled one.
			strictEqual(await controller.releaseAssignmentAsync("member"), true);
			deepStrictEqual(storedLeaseIds(), []);
			const third = await controller.admit({ assignmentId: "member", hostId: "local" });
			beat();
			await controller.stop();
			deepStrictEqual(lost, [], "no heartbeat loses the live lease");
			deepStrictEqual(storedLeaseIds(), [third.lease.leaseId]);
		} finally {
			gate.restore();
			await controller.stop();
		}
	});

	it("deletes a lease whose durable release failed in the next grant's write, so a full host admits at once", async (t) => {
		const beat = captureHeartbeat(t);
		const lost: string[] = [];
		const releaseErrors: string[] = [];
		const controller = createCapacityAdmissionController({
			limits: () => ({ global: 1, hosts: { local: 1 }, endpoints: {} }),
			heartbeatMs: CAPTURED_HEARTBEAT_MS,
			onLeaseLost: (lease) => lost.push(lease.leaseId),
			onReleaseError: (leaseId) => releaseErrors.push(leaseId),
		});
		const failRename = failNextCapacityStoreRename();
		try {
			const a = await controller.admit({ assignmentId: "a", hostId: "local" });
			failRename.arm();
			strictEqual(await controller.releaseAssignmentAsync("a"), false, "the durable release failed");
			deepStrictEqual(releaseErrors, [a.lease.leaseId]);
			deepStrictEqual(storedLeaseIds(), [a.lease.leaseId], "the dead lease still fills the only slot");
			const b = await controller.admit({ assignmentId: "b", hostId: "local" });
			deepStrictEqual(storedLeaseIds(), [b.lease.leaseId], "the grant deleted the dead lease");
			beat();
			await controller.stop();
			deepStrictEqual(storedLeaseIds(), [b.lease.leaseId], "the heartbeat's retry deleted nothing");
			deepStrictEqual(lost, []);
			deepStrictEqual(releaseErrors, [a.lease.leaseId]);
		} finally {
			failRename.restore();
			await controller.stop();
		}
	});

	it("never re-adopts a lease whose durable release failed when its assignment is admitted again", async (t) => {
		const beat = captureHeartbeat(t);
		const lost: string[] = [];
		const controller = createCapacityAdmissionController({
			limits: () => ({ global: 2, hosts: { local: 2 }, endpoints: {} }),
			heartbeatMs: CAPTURED_HEARTBEAT_MS,
			onLeaseLost: (lease) => lost.push(lease.leaseId),
		});
		const failRename = failNextCapacityStoreRename();
		try {
			const first = await controller.admit({ assignmentId: "member", hostId: "local" });
			failRename.arm();
			strictEqual(await controller.releaseAssignmentAsync("member"), false);
			const second = await controller.admit({ assignmentId: "member", hostId: "local" });
			ok(second.lease.leaseId !== first.lease.leaseId, "the stored dead lease is not renewed for the new attempt");
			deepStrictEqual(storedLeaseIds(), [second.lease.leaseId]);
			beat();
			await controller.stop();
			deepStrictEqual(storedLeaseIds(), [second.lease.leaseId], "the heartbeat's retry deleted nothing");
			deepStrictEqual(lost, []);
		} finally {
			failRename.restore();
			await controller.stop();
		}
	});

	it("cancels only the queued member whose held slot the plan rolled back", async (t) => {
		const settings = structuredClone(DEFAULT_SETTINGS);
		// The fixture has no worker process. Its admission must not depend on the machine's sandbox probe.
		settings.safety.sandbox = "off";
		const bus = createTelemetryHub();
		const settledAt = Date.now();
		const stub = dispatchStubContext({ settings });
		const scheduling = { ...stub.getContract("scheduling"), maxWorkers: () => 1 };
		const bundle = makeDispatchBundle(
			{
				bus,
				getContract: ((name: DomainName) =>
					name === "scheduling" ? scheduling : stub.getContract(name)) as typeof stub.getContract,
			},
			{
				now: () => settledAt,
				journalRunEvents: true,
				spawnWorker: (): never => {
					throw new Error("a rolled-back sibling must not spawn");
				},
			},
		);
		await bundle.extension.start();
		const controller = createCapacityAdmissionController({ limits: () => ({ global: 1, hosts: {}, endpoints: {} }) });
		try {
			const capacity = {
				global: { active: 0, limit: 1 },
				hosts: {},
				endpoints: {},
			};
			const { ownerId } = createDispatchReservation({
				topology: "parallel",
				capacity,
				tasks: ["running", "queued", "origin", "released"].map((memberId) => ({
					memberId,
					wave: 0,
					hostId: "local",
					costUpperBoundUsd: 0,
				})),
			});
			const reservation = (memberId: string) => ({ ownerId, memberId });
			const rebind = (memberId: string, plan = ownerId) =>
				rebindDispatchReservationMember({ ownerId: plan, memberId, hostId: "local", costUpperBoundUsd: 0, capacity });
			await controller.admit({ assignmentId: "running", hostId: "local", reservation: reservation("running") });
			await releaseDispatchReservationMemberAsync(ownerId, "released", settledAt);
			const enqueued = new Promise<string>((resolve) => bus.subscribe("run.enqueued", ({ runId }) => resolve(runId)));
			const req: DispatchRequest = {
				agentId: "scout",
				task: "Inspect the fixture.",
				executionRole: "explorer",
				readOnly: true,
			};
			const peers = await openPeerCollective({
				ledger: "rollback",
				origin: "dispatch",
				tasks: [{ title: "queued", brief: req.task }],
			});
			t.after(() => closeCollective(peers.ledger, peers.collective));
			const task = peers.tasks[0];
			ok(task);
			const queued = bundle.contract.dispatch({
				...req,
				reservation: reservation("queued"),
				seat: { id: peers.ledger, collective: peers.collective, task },
			});
			const runId = await Promise.race([
				enqueued,
				queued.then((): never => {
					throw new Error("sibling ran before rollback");
				}),
			]);
			// This origin is refused on its own merits. Its rollback returns the sibling's slot, not its own failure.
			await rejects(
				bundle.contract.dispatch({ ...req, agentId: "missing-agent", reservation: reservation("origin") }),
				/unknown agent recipe: missing-agent/u,
			);
			controller.releaseAssignment("running");
			const collateral = (error: unknown) => {
				ok(error instanceof AdmissionCanceledError, String(error));
				ok(error.message.includes(ownerId));
				match(error.message, /rolled back/u);
				strictEqual(workerFailureHeadline(error.message), NEVER_STARTED_WORDS);
				return true;
			};
			await rejects(queued, collateral);
			const ledger = await hostLedger(peers.ledger);
			strictEqual(ledger.collective(peers.collective)?.attempts[0]?.end?.outcome, "canceled");
			await flushRunFeed(runId);
			const terminal = readRunFeed(runId).terminal;
			strictEqual(terminal?.outcome, "canceled");
			strictEqual(workerFailureHeadline(terminal.detail), NEVER_STARTED_WORDS);
			strictEqual(workerFailureHeadline(terminal.detail?.replace(/^dispatch:\s*/u, "")), NEVER_STARTED_WORDS);
			const queueAbort = await seatAttempt({ id: peers.ledger, collective: peers.collective, task });
			ok(queueAbort);
			failAttemptSeat(queueAbort, new AdmissionCanceledError(), false);
			strictEqual(ledger.collective(peers.collective)?.attempts.at(-1)?.end?.outcome, "failed");
			await rejects(rebind("queued"), collateral);
			const notCollateral = (error: unknown) => {
				ok(error instanceof Error && !(error instanceof AdmissionCanceledError));
				ok(workerFailureHeadline(error.message) !== NEVER_STARTED_WORDS);
				return true;
			};
			for (const memberId of ["running", "released", "unknown"]) await rejects(rebind(memberId), notCollateral);
			await rejects(rebind("queued", "missing-plan"), notCollateral);
			const expired = createDispatchReservation({
				topology: "parallel",
				capacity,
				tasks: [{ memberId: "queued", wave: 0, hostId: "local", costUpperBoundUsd: 0 }],
			});
			strictEqual(sweepDispatchReservationsAtStartup(), "swept");
			await rejects(rebind("queued", expired.ownerId), notCollateral);
			deepStrictEqual(storedLeaseIds(), []);
		} finally {
			controller.releaseAssignment("running");
			await controller.stop();
			await bundle.extension.stop?.();
		}
	});

	it("retains the plan slot while a provisional lease becomes a named assignment", async () => {
		const controller = createCapacityAdmissionController({ limits: () => localLimits(2), reservedPlanPeak: () => 1 });
		try {
			const plan = { hostId: "local", planId: "plan" };
			const { lease } = await controller.admit({ ...plan, assignmentId: "pending" });
			controller.rename(lease.leaseId, "final");
			const sibling = controller.admit({ ...plan, assignmentId: "other" });
			strictEqual(controller.queuedCount(), 1);
			controller.releaseAssignment("final");
			controller.release((await sibling).lease.leaseId);
			strictEqual(controller.activePlanCount("plan"), 0);
		} finally {
			await controller.stop();
		}
	});

	it("keeps a re-granted assignment's plan slot when its earlier release lands late", async () => {
		const releaseErrors: string[] = [];
		const controller = createCapacityAdmissionController({
			limits: () => ({ global: 4, hosts: { local: 4 }, endpoints: {} }),
			reservedPlanPeak: () => 1,
			onReleaseError: (leaseId) => releaseErrors.push(leaseId),
		});
		const gate = gateNextCapacityStoreWrite();
		try {
			await controller.admit({ assignmentId: "member", hostId: "local", planId: "plan" });
			const releasing = controller.releaseAssignmentAsync("member");
			await gate.reached;
			const second = await controller.admit({ assignmentId: "member", hostId: "local", planId: "plan" });
			const sibling = controller.admit({ assignmentId: "sibling", hostId: "local", planId: "plan" });
			gate.open();
			strictEqual(await releasing, false);
			strictEqual(await settledWithin(sibling, 4), false, "the plan's one slot stays with the re-granted member");
			strictEqual(controller.activePlanCount("plan"), 1);
			deepStrictEqual(storedLeaseIds(), [second.lease.leaseId]);
			// Sibling takes the plan slot and deletes the old lease in its grant, before the async delete lands.
			await controller.releaseAssignmentAsync("member");
			const granted = await sibling;
			strictEqual(granted.lease.assignmentId, "sibling");
			deepStrictEqual(storedLeaseIds(), [granted.lease.leaseId]);
			deepStrictEqual(releaseErrors, []);
			strictEqual(controller.releaseAssignment("sibling"), true);
		} finally {
			gate.restore();
			await controller.stop();
		}
	});

	it("ends a wait at its epoch deadline and reports monotonic elapsed time across wall-clock jumps", async (t) => {
		let wallClock = Date.now();
		let elapsed = 0;
		t.mock.method(performance, "now", () => elapsed);
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const controller = createCapacityAdmissionController({
			limits: () => ({ global: 1, hosts: { local: 1 }, endpoints: {} }),
			now: () => wallClock,
		});
		try {
			const holder = await controller.admit({ assignmentId: "holder", hostId: "local" });
			strictEqual(holder.queuedAt, wallClock);
			strictEqual(holder.admittedAt, wallClock);
			for (const jump of [-60_000, 120_000]) {
				const deadlineAt = wallClock + 1000;
				const pending = controller.admit({ assignmentId: "late", hostId: "local", deadlineAt });
				const rejected = rejects(pending, (error: unknown) => {
					ok(error instanceof AdmissionTimedOutError);
					strictEqual(error.code, "admission_timed_out");
					match(error.message, /after 75ms waiting for a worker slot/u);
					return true;
				});
				wallClock += jump;
				elapsed += 25;
				if (jump < 0) {
					t.mock.timers.tick(20);
					wallClock = deadlineAt;
				}
				elapsed += 50;
				t.mock.timers.tick(1000);
				await rejected;
			}
			await rejects(
				controller.admit({ assignmentId: "overdue", hostId: "local", deadlineAt: wallClock - 1000 }),
				(error: unknown) => error instanceof AdmissionTimedOutError && error.code === "admission_timed_out",
			);
		} finally {
			controller.stop();
		}
	});
	it("keeps the event loop running while admission and lease renewal wait on a peer's capacity lock", async () => {
		const controller = createCapacityAdmissionController({
			limits: () => ({ global: 1, hosts: { local: 1 }, endpoints: {} }),
			heartbeatMs: 5,
		});
		const releasePeer = holdCapacityLockAsPeer();
		try {
			// A synchronous wait would hold this loop until the 20 s acquisition
			// budget expired; these timers could not fire and the peer could not let go.
			const waiting = controller.admit({ assignmentId: "behind-peer", hostId: "local" });
			let turns = 0;
			for (; turns < 10; turns += 1) await sleep(5);
			strictEqual(turns, 10);
			strictEqual(await settledWithin(waiting, 1), false, "nothing is granted while the peer holds the lock");
			releasePeer();
			const { lease } = await waiting;
			strictEqual(lease.assignmentId, "behind-peer");

			const releaseAgain = holdCapacityLockAsPeer();
			for (turns = 0; turns < 10; turns += 1) await sleep(5);
			strictEqual(turns, 10, "the heartbeat waits for the peer without stalling timers");
			releaseAgain();
			let renewed: CapacityLease | undefined;
			for (let attempt = 0; attempt < 400 && renewed === undefined; attempt += 1) {
				await sleep(5);
				renewed = readCapacityStateUnsafe().leases.find(
					(entry) => entry.leaseId === lease.leaseId && entry.heartbeatAt !== lease.heartbeatAt,
				);
			}
			ok(renewed, "the waiting heartbeat renews once the peer lets go");
			strictEqual(controller.release(lease.leaseId), true);
		} finally {
			releasePeer();
			await controller.stop();
		}
	});

	it("never grants or leaks a lease for requests canceled, signaled or drained behind a peer's lock", async () => {
		const controller = createCapacityAdmissionController({
			limits: () => ({ global: 4, hosts: { local: 4 }, endpoints: {} }),
		});
		const releasePeer = holdCapacityLockAsPeer();
		try {
			const canceled = controller.admit({ assignmentId: "cancel-me", hostId: "local" });
			const abort = new AbortController();
			// Fleet members share their root's assignment and wait together.
			const signaled = controller.admit({ assignmentId: "shared", hostId: "local", signal: abort.signal });
			const siblings = [
				controller.admit({ assignmentId: "shared", hostId: "local" }),
				controller.admit({ assignmentId: "shared", hostId: "local" }),
			];
			strictEqual(controller.cancel("cancel-me"), true);
			await rejects(canceled, AdmissionCanceledError);
			abort.abort();
			await rejects(signaled, AdmissionCanceledError);
			for (const sibling of siblings)
				strictEqual(await settledWithin(sibling, 2), false, "one member's signal leaves its siblings waiting");

			// The peer lets go: the owned pump wakes and grants only what is still queued.
			releasePeer();
			const granted = await Promise.all(siblings);
			strictEqual(granted[0]?.lease.leaseId, granted[1]?.lease.leaseId, "siblings share the assignment's lease");
			strictEqual(capacityLeaseUsage().global, 1, "the canceled and signaled requests hold nothing");
			strictEqual(controller.releaseAssignment("shared"), true);

			const releaseAgain = holdCapacityLockAsPeer();
			const drained = [
				controller.admit({ assignmentId: "drained", hostId: "local" }),
				controller.admit({ assignmentId: "drained", hostId: "local" }),
				controller.admit({ assignmentId: "other", hostId: "local" }),
			];
			// Stop settles every queued request, repeated assignments included, and
			// joins the pump's lock wait before it resolves.
			await controller.stop();
			for (const request of drained) await rejects(request, AdmissionCanceledError);
			releaseAgain();
			strictEqual(capacityLeaseUsage().global, 0);
		} finally {
			releasePeer();
			await controller.stop();
		}
	});

	it("renews every owned lease in one committed write per heartbeat", async (context) => {
		// A period no test waits out, so the only heartbeat is the one fired below.
		const HEARTBEAT_MS = 60_000;
		const beats: Array<() => void> = [];
		const realSetInterval = globalThis.setInterval;
		context.mock.method(
			globalThis,
			"setInterval",
			(callback: (...args: unknown[]) => void, delay: number, ...args: unknown[]) => {
				if (delay === HEARTBEAT_MS) beats.push(() => callback(...args));
				return realSetInterval(callback, delay, ...args);
			},
		);
		// Every clock read is distinct, so leases renewed in separate transactions
		// could never share a heartbeat timestamp.
		let clock = Date.now();
		const controller = createCapacityAdmissionController({
			limits: () => ({ global: 3, hosts: { local: 3 }, endpoints: {} }),
			now: () => {
				clock += 1;
				return clock;
			},
			heartbeatMs: HEARTBEAT_MS,
		});
		const statePath = capacityStateLockPath();
		const realRename = fs.renameSync;
		try {
			const held: CapacityLease[] = [];
			for (const assignmentId of ["a", "b", "c"])
				held.push((await controller.admit({ assignmentId, hostId: "local" })).lease);
			strictEqual(new Set(held.map((lease) => lease.heartbeatAt)).size, 3);
			strictEqual(beats.length, 1);
			// safeResourceWrite commits the state file with one rename onto its path;
			// count those commits while exactly one heartbeat runs.
			let commits = 0;
			let renewed: CapacityLease[] = [];
			fs.renameSync = (from: fs.PathLike, to: fs.PathLike): void => {
				if (String(to) === statePath) commits += 1;
				realRename(from, to);
			};
			syncBuiltinESMExports();
			try {
				beats[0]?.();
				for (let attempt = 0; attempt < 400; attempt += 1) {
					renewed = readCapacityStateUnsafe().leases;
					if (renewed.every((lease) => !held.some((before) => before.heartbeatAt === lease.heartbeatAt))) break;
					await sleep(5);
				}
			} finally {
				fs.renameSync = realRename;
				syncBuiltinESMExports();
			}
			strictEqual(commits, 1, "one committed write renews all three leases");
			strictEqual(renewed.length, 3);
			strictEqual(new Set(renewed.map((lease) => lease.heartbeatAt)).size, 1, "one timestamp, one transaction");
			strictEqual(new Set(renewed.map((lease) => lease.expiresAt)).size, 1);
			ok(renewed.every((lease) => !held.some((before) => before.heartbeatAt === lease.heartbeatAt)));
			for (const lease of held) controller.release(lease.leaseId);
		} finally {
			fs.renameSync = realRename;
			syncBuiltinESMExports();
			await controller.stop();
		}
	});

	it("serializes concurrent conflicting joinWriterSet calls on a cold checkout so only one joins and others time out busy (265d)", async () => {
		const checkout = mkdtempSync(join(tmpdir(), "pancode-writer-set-race-"));
		const rootFile = join(checkout, "a.ts");
		try {
			const deadlineAt = Date.now() + 120;
			const settled = await Promise.allSettled(
				["g1", "g2", "g3"].map((group) =>
					joinWriterSet({
						checkout,
						member: { group, roots: [rootFile], isolated: false, agentId: "coder", runId: group },
						deadlineAt,
						pollMs: 15,
					}),
				),
			);
			const joined = settled.filter(
				(entry): entry is PromiseFulfilledResult<Awaited<ReturnType<typeof joinWriterSet>>> => entry.status === "fulfilled",
			);
			const rejected = settled.filter((entry): entry is PromiseRejectedResult => entry.status === "rejected");
			try {
				strictEqual(joined.length, 1, "exactly one conflicting writer may join a cold checkout");
				strictEqual(rejected.length, 2);
				for (const failure of rejected) ok(failure.reason instanceof WriterSetBusyError, String(failure.reason));
			} finally {
				for (const entry of joined) entry.value.release();
			}
		} finally {
			rmSync(checkout, { recursive: true, force: true });
		}
	});

	it("withholds turn-denied optional and synthesized tools while keeping allow-list and required-tool refusals", async () => {
		const captured: WorkerSpec[] = [];
		const bundle = makeDispatchBundle(dispatchStubContext(), {
			spawnWorker: (spec): never => {
				captured.push(spec);
				throw new Error("fixture: coder passed turn deny-tools admission");
			},
		});
		await bundle.extension.start();
		try {
			await rejects(
				bundle.contract.dispatch({
					agentId: "coder",
					task: "Edit src/a.ts",
					executionRole: "builder",
					turnConstraints: { deniedTools: ["web_fetch"] },
				}),
				/fixture: coder passed turn deny-tools admission/u,
			);
			const launched = captured[0];
			ok(launched);
			const surface = [...launched.envelope.tools.direct, ...launched.envelope.tools.gateway];
			strictEqual(surface.includes("web_fetch"), false);
			ok(
				launched.envelope.withheld.some((entry) => entry.capability === "web_fetch" && entry.reason === "denied"),
				"withheld web_fetch should record reason denied",
			);
			await rejects(
				bundle.contract.dispatch({
					agentId: "coder",
					task: "Edit src/a.ts",
					executionRole: "builder",
					turnConstraints: { deniedTools: ["gateway"] },
				}),
				/fixture: coder passed turn deny-tools admission/u,
			);
			const noGateway = captured[1];
			ok(noGateway);
			strictEqual(noGateway.envelope.tools.direct.includes("gateway"), false);
			strictEqual(noGateway.envelope.tools.gateway.length, 0);
			ok(noGateway.envelope.withheld.some((entry) => entry.capability === "gateway" && entry.reason === "denied"));
			await rejects(
				bundle.contract.dispatch({
					agentId: "coder",
					task: "Edit src/a.ts",
					executionRole: "builder",
					turnConstraints: { allowedTools: ["dispatch", "read"], deniedTools: ["web_fetch"] },
				}),
				/worker tool surface exceeds.*web_fetch/u,
			);
			await rejects(
				bundle.contract.dispatch({
					agentId: "coder",
					task: "Edit src/a.ts",
					executionRole: "builder",
					turnConstraints: {
						allowedTools: ["dispatch", "read", "edit", "write", "context", "grep", "verify", "code_nav", "bash", "gateway"],
						deniedTools: ["gateway"],
					},
				}),
				/worker tool surface exceeds.*web_fetch/u,
			);
			await rejects(
				bundle.contract.dispatch({
					agentId: "coder",
					task: "Edit src/a.ts",
					executionRole: "builder",
					turnConstraints: { deniedTools: ["read"] },
				}),
				/missing required tools: read/u,
			);
			strictEqual(captured.length, 2);
		} finally {
			await bundle.extension.stop?.();
		}
	});
});
