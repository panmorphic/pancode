// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { deepStrictEqual, doesNotMatch, match, ok, rejects, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { runFleetHosts } from "../../src/cli/fleet-hosts.js";
import { readSettings, updateSettings } from "../../src/core/config.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { sha256Hex } from "../../src/core/hash.js";
import { readPancodeVersion } from "../../src/core/package-root.js";
import { installedBuildId } from "../../src/core/running-build.js";
import { sandboxAvailability } from "../../src/core/sandbox/availability.js";
import { taskWorktreeClaimParent } from "../../src/core/task-worktree-claim.js";
import { withTelemetryContext } from "../../src/core/telemetry/context.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import {
	assignSeat,
	hostLedger,
	joinSeat,
	openPeerCollective,
	releaseHostLedger,
} from "../../src/domains/agentives/index.js";
import { endAttemptSeat, joinAttemptSeat, seatRequest } from "../../src/domains/dispatch/attempt-ledger.js";
import type { DispatchRequest } from "../../src/domains/dispatch/contract.js";
import { returnStagedWork } from "../../src/domains/dispatch/delivery-return.js";
import { type HomeDeliveryRecord, homeDeliveryPaths } from "../../src/domains/dispatch/delivery-state.js";
import { freeHostNotice, remoteJobsByHost } from "../../src/domains/dispatch/delivery-status.js";
import { compileExecutionPlan } from "../../src/domains/dispatch/execution-plan.js";
import { prepareFleetChangeReturn } from "../../src/domains/dispatch/fleet-change-return.js";
import { executeFleetHostSync, prepareFleetHostSync } from "../../src/domains/dispatch/fleet-host-checkout.js";
import { hostUnavailableReason, lostHostReason } from "../../src/domains/dispatch/fleet-host-failure.js";
import { addFleetHost, inspectFleetHosts } from "../../src/domains/dispatch/fleet-hosts.js";
import { readFleetPreflightRecords, runFleetHostPreflight } from "../../src/domains/dispatch/fleet-preflight.js";
import {
	assertFleetProjectAuthority,
	REMOTE_CHECKOUT_GUARD,
	verifyFleetProject,
} from "../../src/domains/dispatch/fleet-project-verification.js";
import { executeFleetRun } from "../../src/domains/dispatch/fleet-run.js";
import { fleetRouteResolver } from "../../src/domains/dispatch/fleet-run-preview.js";
import {
	createFleetPlacementPreviewResolver,
	createFleetPlacementResolver,
} from "../../src/domains/dispatch/placement.js";
import { newRunId } from "../../src/domains/dispatch/state.js";
import type { WorkerTransport } from "../../src/domains/dispatch/transport.js";
import { buildWorkReturnPolicy, worktreeWriteRoots } from "../../src/domains/dispatch/worker-spec.js";
import {
	applyTaskWorktree,
	createTaskWorktree,
	recordTaskWorktreeRemote,
	settleTaskWorktree,
	taskWorktreeRemote,
} from "../../src/domains/dispatch/worktree/task-worktree.js";
import {
	loadKeptTaskWorktree,
	pruneMergedTaskWorktrees,
	recoverTaskWorktrees,
} from "../../src/domains/dispatch/worktree/task-worktree-claims.js";
import { claimPathFor } from "../../src/domains/dispatch/worktree/task-worktree-ownership.js";
import { COPILOT_SDK_VERSION } from "../../src/domains/install/copilot-sdk-install.js";
import { runDoctorFleetChecks } from "../../src/domains/install/doctor/fleet.js";
import { createFleetRegistry } from "../../src/domains/scheduling/cluster.js";
import { readVerifiedRun } from "../../src/domains/telemetry/index.js";
import { generateReceiptKeyPair } from "../../src/lib/worker-wire/delivery-codec.js";
import { parseWorkerSpec } from "../../src/lib/worker-wire/spec-contract.js";
import { createDispatchTool } from "../../src/tools/dispatch.js";
import { createDispatchAdmissionController } from "../../src/tools/dispatch-admission.js";
import { recoverGate } from "../../src/tools/dispatch-gate-runs.js";
import type { DispatchToolDeps } from "../../src/tools/dispatch-types.js";
import { makeDispatchBundle, observedReadEvents } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { fixtureEnvelope, fixtureReceiptDraft } from "../harness/receipt.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

test("a confirmed spool receipt does not release the host of a held worktree", async () => {
	const stateDir = mkdtempSync(join(tmpdir(), "fleet-held-"));
	const runId = "held-worktree";
	const paths = homeDeliveryPaths(stateDir, runId);
	mkdirSync(paths.runDir, { recursive: true, mode: 0o700 });
	const rootDigest = "a".repeat(64);
	const delivery: HomeDeliveryRecord = {
		version: 1,
		runId,
		deliveryId: "b".repeat(32),
		attempt: 0,
		sessionId: null,
		project: { id: runId, root: stateDir, kind: "git-worktree", baseline: null },
		host: {
			id: "mini",
			address: "mini.invalid",
			port: null,
			user: null,
			identityFile: null,
			pancodeEntry: "pancode worker",
			hostKeyFingerprint: null,
			machineFingerprint: null,
			workerCommandId: "pancode worker",
		},
		attestation: null,
		specDigest: "c".repeat(64),
		limits: {
			version: 1,
			context: { workShare: 0.75, noteShare: 0.65 },
			time: { wallMs: 0, deadlineAt: 0, handbackAt: 0, responseMs: 0 },
			tools: { ceiling: 0 },
			retries: { max: 0 },
			refusals: 0,
			depth: 1,
		},
		deadlineMs: null,
		cancelRequested: false,
		tokenRef: "token.enc",
		keyRef: "receipt-key.pem",
		receiptPublicKey: generateReceiptKeyPair().publicKeyBase64,
		stageDir: "stage",
		bulkSeq: 1,
		controlSeq: 0,
		inboxSeq: 0,
		workSeq: 1,
		seedRef: "stage/seed.enc",
		finalMetaRef: "stage/meta.json",
		rootDigest,
		work: {
			policyRef: "stage/return.enc",
			intentRef: "apply-intent.json",
			state: "held",
			unaccountedWork: false,
			unreturnedCount: 0,
		},
		phase: "confirmed",
		settlementDigest: "d".repeat(64),
		sealDigest: "e".repeat(64),
		receipt: { state: "confirmed", root: rootDigest, confirmedAtMs: 1000 },
		reasonCode: null,
		revision: 7,
	};
	const save = () => writeFileSync(paths.deliveryPath, JSON.stringify(delivery), { mode: 0o600 });
	save();
	strictEqual(freeHostNotice(runId, stateDir), null);
	const job = (await remoteJobsByHost(stateDir)).jobs.get("mini")?.[0];
	strictEqual(job?.safeToStop, false);
	match(job?.status ?? "", /keep the remote checkout for recovery/);
	delivery.work.state = "applied";
	save();
	strictEqual(freeHostNotice(runId, stateDir), "This job no longer needs mini");
	strictEqual((await remoteJobsByHost(stateDir)).jobs.get("mini")?.[0]?.safeToStop, true);
});

function git(root: string, ...args: string[]): string {
	return execFileSync("git", ["-C", root, "-c", "user.name=test", "-c", "user.email=t@example.invalid", ...args], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

function independentCheckouts() {
	const dir = mkdtempSync(join(tmpdir(), "fleet-waves-"));
	const root = join(dir, "project");
	git(dir, "init", "-q", "-b", "main", root);
	git(root, "commit", "--allow-empty", "-qm", "base");
	const base = git(root, "rev-parse", "HEAD");
	const ssh = join(dir, "ssh");
	// Execute the real remote command against a separate clone at the host's version of the same path.
	writeFileSync(
		ssh,
		`#!/usr/bin/env node
const fs = require("node:fs"), cp = require("node:child_process");
// The host has no system Git config of its own; GitHub's runners set the Git LFS filter there, which a host check refuses.
process.env.GIT_CONFIG_NOSYSTEM = "1";
const [host, command] = process.argv.slice(-2);
const root = ${JSON.stringify(root)}, remote = ${JSON.stringify(dir)} + "/" + host;
const mapped = command.replaceAll(root, remote);
if (command.startsWith("git-upload-pack ")) process.exit(cp.spawnSync("git", ["upload-pack", remote], {stdio:"inherit"}).status ?? 1);
let input;
if (command.startsWith("node -e ")) {
  const bytes = fs.readFileSync(0), boundary = bytes.indexOf(10);
  input = Buffer.concat([Buffer.from(bytes.subarray(0, boundary).toString().replaceAll(root, remote)), bytes.subarray(boundary)]);
}
const result = cp.spawnSync("sh", ["-c", mapped], { input, stdio: [input ? "pipe" : "inherit", "inherit", "inherit"] });
process.exit(result.status ?? 1);
`,
		{ mode: 0o700 },
	);
	const clone = (id: string) => {
		const host = { id, host: `${id}.invalid` };
		const path = join(dir, host.host);
		git(dir, "clone", "--no-local", "-q", root, path);
		return { host, path };
	};
	return { dir, root, base, ssh, clone };
}

test("setup moves a clean host checkout to a new local branch, keeps its old one and refuses one with its own commit", {
	skip: process.platform === "win32",
}, async (t) => {
	const { dir, root, base, clone } = independentCheckouts();
	const { host: endpoint, path } = clone("behind");
	const host = { ...endpoint, maxWorkers: 1 };
	const searchPath = process.env.PATH;
	t.after(() => {
		process.env.PATH = searchPath;
	});
	process.env.PATH = `${dir}:${searchPath}`;
	git(root, "switch", "-qc", "next");
	git(root, "commit", "--allow-empty", "-qm", "next");
	const plan = await prepareFleetHostSync(host, root);
	ok(plan !== null && !("refusal" in plan));
	await executeFleetHostSync(plan);
	plan.cleanup();
	strictEqual(git(path, "symbolic-ref", "--short", "HEAD"), "next");
	strictEqual(git(path, "rev-parse", "HEAD"), git(root, "rev-parse", "HEAD"));
	strictEqual(git(path, "rev-parse", "main"), base);
	git(path, "commit", "--allow-empty", "-qm", "own");
	git(path, "switch", "-q", "main");
	const refused = await prepareFleetHostSync(host, root);
	ok(refused !== null && "refusal" in refused);
	match(refused.refusal, /ssh behind\.invalid git -C \S+ branch -m next next-/);
});

test("SSH return gives existing and base directories subtree scope without widening file or missing roots", {
	skip: process.platform === "win32",
}, () => {
	const { root } = independentCheckouts();
	mkdirSync(join(root, "src"));
	writeFileSync(join(root, "src/format.mjs"), "export const format = String;\n");
	writeFileSync(join(root, "file"), "exact");
	git(root, "add", "src", "file");
	git(root, "commit", "-qm", "fixture");
	const base = git(root, "rev-parse", "HEAD");
	const taskWorktree = { root, path: root, base, branch: "pancode/task/test" };
	const policy = (rule: string, output: string, protectedPaths: string[] = []) =>
		buildWorkReturnPolicy({
			taskWorktree,
			writeRoots: worktreeWriteRoots(taskWorktree, [rule]),
			protectedPaths,
			expectedOutputs: [output],
		});
	deepStrictEqual(policy("src", "src/format.mjs"), policy("src/", "src/format.mjs"));
	deepStrictEqual(policy(join(root, "src"), "src/format.mjs").writeRoots, ["src/"]);
	throws(() => policy("src", "src-other/format.mjs"), /outside writeRoots/u);
	throws(() => policy("src", "src/format.mjs", [join(root, "src/format.mjs")]), /protectedPaths/u);
	for (const exact of ["file", "missing"]) {
		deepStrictEqual(policy(exact, exact).writeRoots, [exact]);
		throws(() => policy(exact, `${exact}/child`), /outside writeRoots/u);
	}
	renameSync(join(root, "src"), join(root, "moved"));
	deepStrictEqual(policy("src", "src/format.mjs").writeRoots, ["src/"]);
	symlinkSync("moved", join(root, "src"));
	throws(() => policy("src", "src/format.mjs"), /outside writeRoots/u);
});

test("remoteesc plans isolate only writers on independent hosts and check returned outputs before dispatch", {
	skip: process.platform === "win32",
}, async (t) => {
	const env = await isolatePancodeEnv();
	const previous = process.cwd();
	t.after(() => {
		process.chdir(previous);
		env.restore();
	});
	const { root, dir, clone } = independentCheckouts();
	process.chdir(root);
	process.env.PATH = `${dir}:${process.env.PATH}`;
	mkdirSync("src");
	const outputs = ["format", "median", "parse", "total"].map((name) => `src/${name}.mjs`);
	for (const file of outputs) writeFileSync(file, "export default 1;\n");
	mkdirSync("packages/a/src", { recursive: true });
	writeFileSync("packages/a/src/x.ts", "export default 1;\n");
	git(root, "add", "src", "packages");
	git(root, "commit", "-qm", "fixture");
	clone("mini");
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.safety.autonomy = "yolo";
	settings.fleet.hosts = ["mini", "blade", "shared"].map((id) => ({ id, host: `${id}.invalid`, maxWorkers: 4 }));
	settings.connections = [{ id: "fixture", runtime: "openai", defaultModel: "model" }];
	settings.routes = {
		coder: { to: "fixture/model", host: ["mini"] },
		debugger: { to: "fixture/model", host: ["blade"] },
		scout: { to: "fixture/model" },
	};
	const fleet = createFleetRegistry(() => settings.fleet.hosts);
	const context = dispatchStubContext({ settings, scheduling: { fleet } });
	const placement: Parameters<typeof createFleetPlacementPreviewResolver>[0] = {
		getSettings: () => settings,
		fleet,
		hostSandbox: () => ({ available: true, backend: "bwrap", reason: null, network: null }),
		preflightVerdict: (host) => ({
			ok: true,
			current: true,
			reason: null,
			project: { kind: host.id === "shared" ? "shared" : "independent", head: null, reason: null },
		}),
	};
	const bundle = makeDispatchBundle(context, {
		previewHost: createFleetPlacementPreviewResolver(placement),
		resolveHost: createFleetPlacementResolver({
			...placement,
			transportForHost: ({ id, host }) => ({
				kind: "ssh",
				host: { id, host, kind: "ssh" },
				spawn(spec, opts) {
					const workReturn = opts?.deliveryContext?.workReturn;
					ok(workReturn && spec.taskWorktree);
					const parsed = parseWorkerSpec({
						...spec,
						detach: {
							runId: spec.taskWorktree.runId,
							deliveryId: "a".repeat(32),
							token: "b".repeat(64),
							receiptPublicKey: generateReceiptKeyPair().publicKeyBase64,
							workReturn,
						},
					});
					deepStrictEqual(parsed.envelope.write.roots, [`${spec.taskWorktree.path}/packages/a/src/`]);
					deepStrictEqual(workReturn.writeRoots, ["packages/a/src/"]);
					deepStrictEqual(workReturn.declaredOutputs, ["packages/a/src/x.ts"]);
					throw new Error("fixture: worker parsed SSH return policy");
				},
			}),
		}),
	});
	await bundle.extension.start();
	t.after(() => bundle.extension.stop?.());
	const admission = createDispatchAdmissionController({
		dispatch: bundle.contract,
		getAgentSpecs: () => context.getContract("agents")?.listSpecs() ?? [],
		getWorkspaceRoot: () => root,
		getAutonomy: () => "yolo",
	});
	const prepare = (args: Record<string, unknown>, text?: string) => {
		const prepared = admission.prepareAdmissionArguments(
			args,
			text
				? {
						message: { text },
						knownHost: (id) => id === "blade",
						knownRoute: () => false,
					}
				: undefined,
		);
		const snapshot = admission.state.trustedExecutionSnapshots.get(prepared);
		admission.disposeAdmissionArguments(prepared);
		ok(snapshot);
		return snapshot;
	};
	const coder = {
		agent: "coder",
		task: "Add a doc comment to each file under src.",
		intent: { write_roots: ["src"], expected_outputs: outputs },
	};
	const debuggerTask = {
		agent: "debugger",
		task: "Run sleep 170 with bash, then name the bug in src/total.mjs.",
		intent: { read_roots: ["src"] },
	};
	const timedPair = prepare({ tasks: [{ ...debuggerTask, agent: "coder", worktree: true }, debuggerTask] });
	ok(timedPair.kind === "dispatch", JSON.stringify(timedPair));
	deepStrictEqual(
		timedPair.planView.tasks.map(({ host, worktree }) => [host, worktree]),
		[
			["mini", true],
			["blade", true],
		],
	);
	strictEqual(timedPair.notices?.filter((line) => line.includes("has its own checkout")).length, 1);
	const batch = prepare({ tasks: [coder, debuggerTask] });
	ok(batch.kind === "dispatch", JSON.stringify(batch));
	deepStrictEqual(
		batch.planView.tasks.map(({ agent, host, worktree }) => [agent, host, worktree]),
		[
			["coder", "mini", true],
			["debugger", "blade", true],
		],
	);
	strictEqual(
		batch.requests.every((r) => r.worktree),
		true,
	);
	match(batch.notices?.join("\n") ?? "", /\[dispatch normalize\].*worktree: true, because mini has its own checkout/u);
	match(batch.notices?.join("\n") ?? "", /worktree: true, because blade has its own checkout/u);
	const mixed = prepare({
		tasks: [
			{ ...coder, worktree: true },
			{ agent: "scout", host: "blade", task: "Read src/format.mjs." },
		],
	});
	ok(mixed.kind === "dispatch", JSON.stringify(mixed));
	deepStrictEqual(
		mixed.requests.map((r) => r.worktree),
		[true, undefined],
		JSON.stringify(mixed.rejectedTasks),
	);
	const explicit = prepare({ ...coder, host: "blade" });
	ok(explicit.kind === "dispatch");
	strictEqual(explicit.planView.tasks[0]?.worktree, true);
	const named = prepare({ ...coder, task: "Edit src/format.mjs." }, "Edit src/format.mjs on host blade.");
	ok(named.kind === "dispatch", JSON.stringify(named));
	strictEqual(named.planView.tasks[0]?.host, "blade");
	strictEqual(named.planView.tasks[0]?.worktree, true);
	const shared = prepare({ ...coder, host: "shared" });
	ok(shared.kind === "dispatch");
	strictEqual(shared.planView.tasks[0]?.worktree, undefined);
	const preserve = prepare({ ...coder, apply: "preserve" });
	ok(preserve.kind === "dispatch", JSON.stringify(preserve));
	strictEqual(preserve.planView.tasks[0]?.worktree, true);
	strictEqual(preserve.planView.tasks[0]?.apply, "preserve");
	strictEqual(prepare({ ...coder, host: "shared", apply: "preserve" }).kind, "refused");
	const refused = prepare({ ...coder, worktree: false });
	ok(refused.kind === "refused");
	match(refused.message, /mini.*worktree: true/u);
	doesNotMatch(refused.message, /host 'local'/u);
	for (const extra of [{}, { collective: "c1" }]) {
		const graph = prepare({ ...extra, tasks: [{ ...coder, id: "build", worktree: false }] });
		ok(graph.kind === "refused", JSON.stringify(graph));
		match(graph.message, /must share the plan checkout/u);
	}
	strictEqual(prepare({ ...coder, apply: "none" }).kind, "refused");
	strictEqual(prepare({ ...coder, mode: "pipeline", worktree: false, apply: "merge" }).kind, "refused");
	const outside = prepare({ ...coder, intent: { write_roots: ["missing"], expected_outputs: ["missing/file"] } });
	ok(outside.kind === "refused", JSON.stringify(outside));
	match(outside.message, /outside writeRoots/u);
	const step = {
		stepId: "build",
		agentId: "coder",
		executionRole: "builder" as const,
		cwd: root,
		task: coder.task,
		scope: "workspace" as const,
	};
	const resolve = fleetRouteResolver(bundle.contract.preview);
	strictEqual(resolve(step)?.independentWorktree, true);
	strictEqual(resolve({ ...step, scope: "readonly" })?.independentWorktree, undefined);
	const council = prepare({
		mode: "council",
		task: "Compare the two options.",
		members: [
			{ label: "one", agent: "coder", host: "mini" },
			{ label: "two", agent: "scout", host: "blade" },
		],
	});
	ok(council.kind === "dispatch", JSON.stringify(council));
	deepStrictEqual(
		council.planView.tasks.map((task) => task.worktree),
		[undefined, undefined],
	);
	strictEqual(bundle.contract.listRuns().length, 0);
	const nested = prepare({
		...coder,
		cwd: join(root, "packages/a"),
		intent: { write_roots: ["src"], expected_outputs: ["src/x.ts"] },
	});
	ok(nested.kind === "dispatch", JSON.stringify(nested));
	const request = nested.requests[0];
	ok(request);
	await rejects(bundle.contract.dispatch(request), /fixture: worker parsed SSH return policy/u);
});

test("only a transient host failure is a missing worker, not a wrong pin, failed preflight or SSH trust refusal", {
	skip: process.platform === "win32",
}, async (t) => {
	const env = await isolatePancodeEnv();
	t.after(() => env.restore());
	const { root, ssh } = independentCheckouts();
	const settings = structuredClone(DEFAULT_SETTINGS);
	const host = { id: "mini", host: "mini.invalid", maxWorkers: 1 };
	settings.fleet.hosts = [host];
	const fleet = createFleetRegistry(() => settings.fleet.hosts);
	const preview = createFleetPlacementPreviewResolver({ getSettings: () => settings, fleet });
	const seat = (id: string) =>
		preview({ agentId: "scout", task: "Inspect", executionRole: "explorer", cwd: root, host: id, readOnly: true });
	const refused = (error: unknown) => hostUnavailableReason(error) === null;
	const unavailable = (error: unknown) => hostUnavailableReason(error)?.includes("'mini'") === true;
	throws(() => seat("unknown"), refused);
	throws(() => seat("mini"), refused);
	for (let i = 0; i < 10; i++) fleet.recordChannelFailure("mini", "lost SSH link");
	throws(() => seat("mini"), unavailable);
	for (const [message, expected] of [
		["Host key verification failed.", refused],
		["No route to host", unavailable],
	] as const) {
		writeFileSync(ssh, `#!/bin/sh\necho '${message}' >&2\nexit 255\n`, { mode: 0o700 });
		const result = await verifyFleetProject(host, root, false, true, ssh);
		throws(() => assertFleetProjectAuthority(result, true), expected);
	}
	const failed = { runId: "seat", digest: "a".repeat(64), host, outcome: "failed" };
	match(lostHostReason({ ...failed, record: { settled: { frameType: "ssh_link" } } }) ?? "", /mini.*lost/);
	strictEqual(lostHostReason({ ...failed, record: { settled: { frameType: null } } }), null);
});

test("an offline council candidate cannot mask the first refused host", () => {
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.fleet.hosts = [{ id: "away", host: "away.invalid", maxWorkers: 1 }];
	const fleet = createFleetRegistry(() => settings.fleet.hosts);
	for (let i = 0; i < 10; i++) fleet.recordChannelFailure("away", "lost SSH link");
	const preview = createFleetPlacementPreviewResolver({ getSettings: () => settings, fleet });
	throws(
		() =>
			preview({
				agentId: "scout",
				task: "Inspect",
				executionRole: "explorer",
				readOnly: true,
				hosts: ["away", "unknown", "another"],
			}),
		/unknown fleet host 'unknown'/,
	);
});

test("a durable SSH join without a run row cannot be silently repeated on council readmission", async (t) => {
	const env = await isolatePancodeEnv();
	t.after(() => env.restore());
	const prefix = "council:crash:";
	const board = await openPeerCollective({
		ledger: "interrupted",
		origin: `${prefix}group`,
		tasks: [{ title: "member-1: scout", brief: "Compare" }],
	});
	const ledger = await hostLedger(board.ledger);
	const seat = assignSeat(ledger, { id: board.ledger, collective: board.collective, task: board.tasks[0] ?? "t1" });
	joinSeat(ledger, board.collective, {
		member: seat.member,
		attempt: seat.attempt,
		agent: "scout",
		role: "seat",
		run: "joined-remote",
		host: "mini",
		route: { connection: "fixture", model: "model" },
		capabilities: { hostFacts: true, readBoard: false, propose: false, peerData: false, directive: false, abort: true },
	});
	await ledger.flush();
	await releaseHostLedger(board.ledger);
	const deps = { dispatch: { getRun: () => null } } as unknown as DispatchToolDeps;
	throws(() => recoverGate(deps, board.ledger, prefix, "council", () => "member-1"), /joined-remote on host 'mini'/);
});

test("a council uses the admitted SSH hosts, seals each seat there and judges locally after one link is lost", {
	skip: process.platform === "win32",
}, async (t) => {
	const env = await isolatePancodeEnv();
	t.after(() => env.restore());
	const { dir, root, clone } = independentCheckouts();
	process.env.PATH = `${dir}:${process.env.PATH}`;
	writeFileSync(join(root, "target.txt"), "original");
	git(root, "add", "target.txt");
	git(root, "commit", "-qm", "fixture");
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.safety.autonomy = "yolo";
	settings.fleet.retry.maxRetries = 0;
	settings.fleet.hosts = ["mini", "blade", "away"].map((id) => ({ ...clone(id).host, maxWorkers: 1 }));
	settings.connections = [{ id: "fixture", runtime: "openai", defaultModel: "model" }];
	settings.routes = { agents: { to: "fixture/model", host: ["blade"] } };
	const fleet = createFleetRegistry(() => settings.fleet.hosts);
	const ctx = dispatchStubContext({ settings, scheduling: { fleet } });
	const starts: string[] = [];
	let offline = false;
	let rejectProject = false;
	const spawnOn =
		(host: string): WorkerTransport["spawn"] =>
		(spec) => {
			starts.push(host);
			strictEqual(spec.envelope.write.mode, "none");
			strictEqual(spec.permit.ceiling.readOnly, true);
			strictEqual(spec.toolProfile, "council-read-only");
			strictEqual(spec.envelope.network.shell, false);
			const judge = host === "local";
			const briefing = JSON.stringify(spec.dynamicPromptMessages);
			if (judge) {
				match(briefing, /answer from mini/);
				match(briefing, /answer from blade/);
				match(briefing, offline ? /fleet host 'away' is offline/ : /SSH link to host 'away' was lost/);
			} else doesNotMatch(briefing, /answer from /);
			const lost = host === "away";
			return {
				pid: null,
				heartbeatAt: { current: Date.now(), monotonic: 0 },
				promise: Promise.resolve(
					lost ? { exitCode: 1, signal: null, channelFailure: "ssh_link" } : { exitCode: 0, signal: null },
				),
				events: (async function* () {
					if (lost) return;
					yield* observedReadEvents("target.txt");
					const content = judge ? '{"verdict":"Keep","text":"Two agree."}' : `answer from ${host}`;
					yield { type: "message_end", message: { role: "assistant", stopReason: "stop", content } };
				})(),
				abort() {},
			};
		};
	const placement = {
		getSettings: () => settings,
		fleet,
		transportForHost: ({ id, host }: { id: string; host: string }): WorkerTransport => ({
			kind: "ssh",
			host: { id, host, kind: "ssh" },
			spawn: spawnOn(id),
		}),
		hostSandbox: () => ({ available: true, backend: "bwrap" as const, reason: null, network: null }),
		preflightVerdict: (_host: unknown, project: string) => ({
			ok: project === root && !rejectProject,
			current: true,
			reason: `not preflighted: ${project}`,
		}),
	};
	const bundle = makeDispatchBundle(ctx, {
		previewHost: createFleetPlacementPreviewResolver(placement),
		resolveHost: createFleetPlacementResolver(placement),
		spawnWorker: spawnOn("local"),
	});
	await bundle.extension.start();
	t.after(() => bundle.extension.stop?.());
	const tool = createDispatchTool({
		dispatch: bundle.contract,
		getWorkspaceRoot: () => root,
		getAgentSpecs: () => ctx.getContract("agents")?.listSpecs() ?? [],
		getAutonomy: () => "yolo",
	});
	const args = {
		mode: "council",
		task: "Should we keep target.txt?",
		cwd: root,
		synthesis: "judge",
		members: [
			{ label: "north", agent: "scout", host: "mini" },
			{ label: "south", agent: "scout" },
			{ label: "west", agent: "scout", host: "away" },
		],
	};
	const result = await tool.run(args);
	ok(result.kind === "ok", result.kind === "error" ? result.message : "council did not return an answer");
	match(result.output, /missing seat: SSH link to host 'away' was lost/);
	match(result.output, /Two agree\./);
	deepStrictEqual(starts.slice(0, -1).sort(), ["away", "blade", "mini"]);
	strictEqual(starts.at(-1), "local");
	const seats = bundle.contract.listRuns().filter((run) => run.gate?.role === "member");
	strictEqual(seats.length, 3);
	for (const seat of seats) {
		const sealed = readVerifiedRun(pancodeStateDir(), seat.id);
		ok(sealed);
		strictEqual(sealed.settled.host?.id, seat.host?.id);
		strictEqual(sealed.settled.envelope?.write.mode, "none");
	}

	starts.length = 0;
	ok(tool.prepareAdmissionArguments);
	const approved = tool.prepareAdmissionArguments({ ...args, task: "Compare target.txt again." });
	offline = true;
	for (let i = 0; i < 10; i++) fleet.recordChannelFailure("away", "lost SSH link");
	const reduced = await tool.run(approved);
	ok(reduced.kind === "ok", reduced.kind === "error" ? reduced.message : "no result");
	match(reduced.output, /fleet host 'away' is offline/);
	deepStrictEqual(starts.slice(0, -1).sort(), ["blade", "mini"]);
	strictEqual(starts.at(-1), "local");

	starts.length = 0;
	const stale = tool.prepareAdmissionArguments({ ...args, task: "Verify the project before starting." });
	rejectProject = true;
	const refused = await tool.run(stale);
	ok(refused.kind === "error");
	match(refused.message, /not preflighted/);
	deepStrictEqual(starts, []);
});

test("review and compete launch the host approved for each gate role, not the first worker's host", async (t) => {
	const env = await isolatePancodeEnv();
	t.after(() => env.restore());
	const { root } = independentCheckouts();
	const calls: string[] = [];
	const dispatch = {
		getRun: () => null,
		abort: () => {},
		listRuns: () => [],
		costCeilingUsd: () => 1,
		preview({ agentId, host, hosts }: DispatchRequest) {
			const id = host ?? hosts?.[0] ?? "local";
			return {
				agentId,
				connectionId: "fixture",
				wireModelId: "model",
				host: id === "local" ? { id, kind: "local" } : { id, kind: "ssh", host: `${id}.invalid` },
			};
		},
		async dispatch(req: DispatchRequest) {
			const { gate, host, plannedHost } = req;
			ok(gate && plannedHost);
			strictEqual(plannedHost.id, host);
			calls.push(`${gate.role}:${host}`);
			const runId = newRunId();
			const checks = [{ name: "answer", passed: true, evidence: "read result", cites: ["s1.handback"] }];
			const content =
				gate.role === "reviewer"
					? JSON.stringify({ verdict: "pass", checks })
					: gate.role === "judge"
						? JSON.stringify({ winner: 1, checks })
						: "candidate answer";
			const receipt = {
				...fixtureReceiptDraft(fixtureEnvelope(runId)),
				agentId: req.agentId,
				task: req.task,
				cwd: req.cwd,
				gate,
				host: plannedHost,
				digest: "0".repeat(64),
			};
			const seat = await seatRequest(req);
			if (seat) {
				joinAttemptSeat(seat, {
					run: runId,
					host: plannedHost.id,
					agent: req.agentId,
					role: gate.role,
					route: { connection: "fixture", model: "model" },
					capabilities: {
						hostFacts: true,
						readBoard: false,
						propose: false,
						peerData: false,
						directive: false,
						abort: true,
					},
				});
				endAttemptSeat(seat, receipt, true);
			}
			return {
				runId,
				finalPromise: Promise.resolve(receipt),
				events: (async function* () {
					yield { type: "message_end", message: { role: "assistant", stopReason: "stop", content } };
				})(),
			};
		},
	} as unknown as DispatchToolDeps["dispatch"];
	const tool = createDispatchTool({ dispatch, getWorkspaceRoot: () => root, getAgentSpecs: () => [] });
	const task = { agent: "coder", task: "Compare the options.", cwd: root, host: "mini" };
	const options = { approval: { requestId: "gate-test", requestedBy: "test", actionClass: "dispatch" as const } };
	await withTelemetryContext({ sessionId: "gates", agent: { role: "main", id: "gates" } }, async () => {
		const reviewed = await tool.run({ ...task, review: { host: "blade", max_cycles: 1 } }, options);
		ok(reviewed.kind === "ok", reviewed.kind === "error" ? reviewed.message : "review did not finish");
		deepStrictEqual(calls.splice(0), ["builder:mini", "reviewer:blade"]);
		const competed = await tool.run(
			{
				...task,
				mode: "compete",
				candidates: [{ route: "fixture", host: "blade" }, "fixture"],
				judge: { host: "local" },
			},
			options,
		);
		ok(competed.kind === "ok", competed.kind === "error" ? competed.message : "compete did not finish");
		deepStrictEqual(calls.slice(0, -1).sort(), ["candidate:blade", "candidate:mini"]);
		strictEqual(calls.at(-1), "judge:local");
	});
});

test("SSH playbook steps use the project preflight and carry their changes through a local code step", {
	skip: process.platform === "win32",
}, async (t) => {
	const env = await isolatePancodeEnv();
	t.after(() => env.restore());
	const { dir, root, clone } = independentCheckouts();
	process.env.PATH = `${dir}:${process.env.PATH}`;
	writeFileSync(join(root, "target.txt"), "original");
	const compareReturned = sandboxAvailability().backend === "bwrap";
	if (compareReturned) {
		writeFileSync(
			join(root, "target.test.cjs"),
			[
				"const { test } = require('node:test');",
				"const state = require('node:fs').readFileSync('target.txt', 'utf8');",
				"test('returned ' + state, () => require('node:assert/strict').notEqual(state, 'original'));",
				"test('sibling bug', () => require('node:assert/strict').fail('standing failure'));",
			].join("\n"),
		);
	}
	git(root, "add", "target.txt", ...(compareReturned ? ["target.test.cjs"] : []));
	git(root, "commit", "-qm", "fixture");
	const { host, path } = clone("mini");
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.safety.autonomy = "yolo";
	settings.safety.sandbox = "auto";
	settings.fleet.retry.maxRetries = 0;
	settings.fleet.hosts = [{ ...host, maxWorkers: 2 }];
	settings.connections = [{ id: "fixture", runtime: "openai", defaultModel: "model" }];
	settings.routes = { coder: { to: "fixture/model", host: ["mini"] } };
	const fleet = createFleetRegistry(() => settings.fleet.hosts);
	const ctx = dispatchStubContext({ settings, scheduling: { fleet } });
	const agents = ctx.getContract("agents");
	ok(agents);
	const starts: string[] = [];
	let firstRun = "";
	const transport: WorkerTransport = {
		kind: "ssh",
		host: { ...host, kind: "ssh" },
		spawn(spec) {
			const tree = spec.taskWorktree;
			ok(tree);
			strictEqual(tree.path, join(taskWorktreeClaimParent(root), tree.runId));
			strictEqual(loadKeptTaskWorktree(root, tree.runId)?.kind, "running");
			const remote = tree.path.replace(root, path);
			const file = join(remote, "target.txt");
			starts.push(readFileSync(file, "utf8"));
			if (!firstRun) firstRun = tree.runId;
			writeFileSync(file, starts.length === 1 ? "draft" : "fixed");
			return {
				pid: null,
				heartbeatAt: { current: Date.now(), monotonic: 0 },
				promise: Promise.resolve({ exitCode: 0, signal: null }),
				events: (async function* () {
					yield* observedReadEvents("target.txt");
					yield {
						type: "message_end",
						message: {
							role: "assistant",
							stopReason: "stop",
							content: JSON.stringify({
								completion: { state: "done", limitations: [], unverified: [] },
								mutatedPaths: ["target.txt"],
								validations: [],
								...(compareReturned && starts.length === 1 ? { declaredChecks: ["node --test"] } : {}),
							}),
						},
					};
				})(),
				abort() {},
			};
		},
	};
	const placement = {
		getSettings: () => settings,
		fleet,
		transportForHost: () => transport,
		hostSandbox: () => ({ available: true, backend: "bwrap" as const, reason: null, network: null }),
		preflightVerdict: (_host: unknown, project: string) => ({
			ok: project === root,
			current: true,
			reason: `not preflighted: ${project}`,
		}),
	};
	const bundle = makeDispatchBundle(ctx, {
		previewHost: createFleetPlacementPreviewResolver(placement),
		resolveHost: createFleetPlacementResolver(placement),
	});
	const agent = (id: string, dependencies: string[]) =>
		({
			id,
			task: id,
			dependencies,
			agentId: "coder",
			scope: "workspace",
			executionRole: "builder",
			expectedResultContract: "mutation-report",
			requestedAuthority: "workspace-edit",
			approvedAuthority: "workspace-edit",
		}) as const;
	const plan = compileExecutionPlan({
		topology: "fleet",
		isolation: "worktree",
		rootTask: "edit",
		maxWorkers: 1,
		onFailure: "stop",
		steps: [
			agent("build", []),
			{ kind: "code", id: "stamp", commandId: "stamp", scope: "workspace", dependencies: ["build"] },
			agent("repair", ["stamp"]),
		],
	});
	const stamp = {
		id: "stamp",
		argv: [process.execPath, "-e", `require('node:fs').appendFileSync('target.txt',' stamped')`],
		cwd: "",
		timeoutMs: 10000,
		env: [],
		description: "stamp",
	};
	let kept = "";
	const notes: string[] = [];
	await bundle.extension.start();
	try {
		const outcome = await executeFleetRun({
			plan,
			workspaceRoot: root,
			fleetRootId: newRunId(),
			playbookName: "remote",
			agents,
			settings,
			commands: { version: 1, path: join(root, "commands.yaml"), commands: new Map([["stamp", stamp]]) },
			attributionEnabled: false,
			dispatch: bundle.contract,
			onWorktreeKept: (tree) => {
				kept = tree.path;
			},
			onNotice: (text) => notes.push(text),
			onStepSettled: (step) => notes.push(step.failureReason ?? step.run?.outcomeDetail ?? step.stepId),
		});
		strictEqual(outcome.cleanRun, true, notes.join("\n"));
		if (compareReturned) {
			match(notes.join("\n"), /already failing before the change: node --test/u);
			const log = join(env.dir, "state", "artifacts", firstRun, "verification", "verification-1-worker-red-1.log");
			match(readFileSync(log, "utf8"), /returned draft/u);
		}
		strictEqual(starts.join(","), "original,draft stamped");
		strictEqual(readFileSync(join(kept, "target.txt"), "utf8"), "fixed");
		strictEqual(readFileSync(join(root, "target.txt"), "utf8"), "original");
		strictEqual(readFileSync(join(path, "target.txt"), "utf8"), "original");
		strictEqual(git(kept, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory"), "");
		git(root, "merge", "--ff-only", git(kept, "rev-parse", "HEAD"));
		await pruneMergedTaskWorktrees(root);
		strictEqual(existsSync(kept), false);
	} finally {
		await bundle.extension.stop?.();
	}
});

test("recovery finds a crashed step and its host claim even when the idle playbook tree goes first", {
	skip: process.platform === "win32",
}, async (t) => {
	const env = await isolatePancodeEnv();
	t.after(() => env.restore());
	const { root, base } = independentCheckouts();
	const fleet = await createTaskWorktree(root, "fleet-parent", base, "preserve");
	const step = await createTaskWorktree(root, "step-child", base, "merge", undefined, undefined, fleet);
	const remote = { hostId: "mini", commit: base, untracked: sha256Hex("") };
	recordTaskWorktreeRemote(step, remote);
	writeFileSync(join(step.path, "unfinished.txt"), "preserve");
	for (const tree of [fleet, step]) {
		const claim = claimPathFor(root, tree.runId);
		const marker = JSON.parse(readFileSync(claim, "utf8"));
		marker.owner.pid = 2_147_483_647;
		writeFileSync(claim, JSON.stringify(marker));
	}
	const recovered = recoverTaskWorktrees(root);
	strictEqual(recovered.removed.includes(fleet.runId), true);
	strictEqual(recovered.preserved[0]?.runId, step.runId);
	strictEqual(readFileSync(join(step.path, "unfinished.txt"), "utf8"), "preserve");
	strictEqual(taskWorktreeRemote(root, step.runId)?.hostId, "mini");
	const kept = loadKeptTaskWorktree(root, step.runId);
	ok(kept?.kind === "kept");
	strictEqual(kept.worktree.sourceBranch, fleet.branch);
});

test("three isolated hosts receive the predecessor tip and return only their own stage", {
	skip: process.platform === "win32",
}, async (t) => {
	const env = await isolatePancodeEnv();
	t.after(() => env.restore());
	const { dir, root, base, ssh, clone } = independentCheckouts();
	process.env.PATH = `${dir}:${process.env.PATH}`;
	const hosts = ["one", "two", "three"].map(clone);
	let start = base;
	for (const [index, { host, path }] of hosts.entries()) {
		const runId = `stage-${index}`;
		const worktree = await createTaskWorktree(root, runId, start, "preserve", undefined, base);
		strictEqual((await verifyFleetProject(host, root, true, false, ssh, base)).kind, "independent");
		await prepareFleetChangeReturn(host, worktree);
		const remote = worktree.path.replace(root, path);
		strictEqual(git(remote, "rev-parse", "HEAD"), start);
		strictEqual(git(path, "rev-parse", "HEAD"), base, "the host's main checkout never moves");
		for (let i = 0; i < index; i++) strictEqual(readFileSync(join(remote, `${i}.txt`), "utf8"), `stage ${i}`);
		const file = `${index}.txt`;
		const data = `stage ${index}`;
		writeFileSync(join(remote, file), data);
		git(remote, "add", file);
		git(remote, "commit", "-qm", data);
		const tip = git(remote, "rev-parse", "HEAD");
		const bundle = join(dir, `${runId}.bundle`);
		git(remote, "bundle", "create", bundle, `refs/heads/${worktree.branch}`, `^${start}`);
		const bundleBytes = readFileSync(bundle);
		const writeRoots = [join(worktree.path, file)];
		const policy = buildWorkReturnPolicy({ taskWorktree: { ...worktree, base: start }, writeRoots });
		const deliveryId = String(index + 1).repeat(32);
		const returned = await returnStagedWork({
			stateDir: join(env.dir, "state"),
			runId,
			deliveryId,
			rootDigest: sha256Hex(bundleBytes),
			worktree,
			writeRoots,
			protectedPaths: [],
			policy,
			bundleBytes,
			filePayloads: new Map(),
			manifest: {
				version: 1,
				deliveryId,
				baseCommit: start,
				branch: worktree.branch,
				tip,
				bundle: { bytes: bundleBytes.length, sha256: sha256Hex(bundleBytes) },
				entries: [{ path: file, source: "git", kind: "add", mode: 0o100644, bytes: data.length, sha256: sha256Hex(data) }],
				complete: true,
				unaccountedWork: false,
				unreturned: [],
			},
		});
		strictEqual(returned.work.state, "applied");
		strictEqual(git(worktree.path, "rev-parse", "HEAD"), tip);
		const last = index === hosts.length - 1;
		const settled = await applyTaskWorktree({ worktree, apply: last ? "merge" : "preserve", authoredPaths: null });
		strictEqual(settled.commit, tip);
		strictEqual(settled.applied, last);
		if (!last) settleTaskWorktree(worktree);
		start = tip;
	}
	strictEqual(git(root, "rev-parse", "HEAD"), start);
	for (const index of hosts.keys()) strictEqual(readFileSync(join(root, `${index}.txt`), "utf8"), `stage ${index}`);
});

test("a later independent worktree verifies at batch admission, not a sibling's new HEAD", {
	skip: process.platform === "win32",
}, async (t) => {
	const env = await isolatePancodeEnv();
	t.after(() => env.restore());
	const { root, base, ssh, clone } = independentCheckouts();
	const { host, path } = clone("late");
	const verify = () => verifyFleetProject(host, root, true, false, ssh, base);
	const first = await createTaskWorktree(root, "first", base);
	writeFileSync(join(first.path, "first.txt"), "one");
	const firstReceipt = await applyTaskWorktree({ worktree: first, apply: "merge", authoredPaths: null });
	strictEqual(firstReceipt.applied, true, firstReceipt.detail ?? firstReceipt.reason);
	strictEqual((await verifyFleetProject(host, root, true, false, ssh)).kind, "unverified");
	strictEqual((await verify()).kind, "independent");
	const later = await createTaskWorktree(root, "later", base);
	strictEqual(existsSync(join(later.path, "first.txt")), false);
	writeFileSync(join(later.path, "later.txt"), "two");
	const laterReceipt = await applyTaskWorktree({ worktree: later, apply: "merge", authoredPaths: null });
	strictEqual(laterReceipt.applied, true, laterReceipt.detail ?? laterReceipt.reason);
	strictEqual(readFileSync(join(root, "first.txt"), "utf8"), "one");
	strictEqual(readFileSync(join(root, "later.txt"), "utf8"), "two");
	writeFileSync(join(root, "dirty"), "local");
	strictEqual((await verify()).kind, "unverified");
	git(root, "add", "dirty");
	git(root, "commit", "-qm", "local");
	writeFileSync(join(path, "dirty"), "remote");
	strictEqual((await verify()).kind, "unverified");
	git(path, "add", "dirty");
	git(path, "commit", "-qm", "remote");
	strictEqual((await verify()).kind, "unverified");
});

test("one SSH preflight keeps connection credentials out of the version command, argv and record", {
	skip: process.platform === "win32",
}, async () => {
	const root = mkdtempSync(join(tmpdir(), "fleet-preflight-"));
	const sshBinary = join(root, "ssh");
	writeFileSync(
		sshBinary,
		`#!/bin/sh
export HOME=$(dirname "$0")
export XDG_STATE_HOME="$HOME"
printf 'call\\n' >> "$HOME/calls"
printf '%s\\n' "$@" >> "$HOME/argv"
for command do :; done
export NODE_OPTIONS="--require=\\"$HOME/listing.cjs\\""
exec sh -c "pancode() { :; }; $command"
`,
		{ mode: 0o700 },
	);
	writeFileSync(
		join(root, "listing.cjs"),
		`global.fetch = async (_, options) => new Response(JSON.stringify({ data: [{ id: 'm' }] }), {
			status: options.headers.authorization === 'Bearer fixture-token' ? 200 : 401,
		});`,
	);
	const record = await runFleetHostPreflight(
		{
			id: "gpu",
			host: "gpu.invalid",
			pancodeVersionCommand: `cat > "$HOME/version-stdin"; echo 0.0.1`,
		},
		root,
		{
			sshBinary,
			connections: [
				{
					id: "fixture",
					runtimeId: "openai",
					url: "https://fixture.invalid",
					wireModelId: "m",
					listing: "openai",
					headers: { authorization: "Bearer fixture-token" },
				},
			],
		},
	);
	strictEqual(record.connections[0]?.modelAvailable, "true");
	strictEqual(readFileSync(join(root, "version-stdin"), "utf8"), "");
	doesNotMatch(readFileSync(join(root, "argv"), "utf8"), /fixture-token/);
	doesNotMatch(JSON.stringify(record), /fixture-token/);
	strictEqual(readFileSync(join(root, "calls"), "utf8"), "call\n");
	strictEqual(record.ok, false);
	match(record.detail ?? "", /version mismatch .*pancode fleet hosts setup gpu --yes/);
});

async function hostSweepFixture(t: TestContext) {
	const home = await isolatePancodeEnv();
	const cwd = process.cwd();
	t.after(() => {
		process.chdir(cwd);
		home.restore();
	});
	process.chdir(mkdtempSync(join(tmpdir(), "fleet-empty-")));
	process.env.PATH = `${home.dir}:${process.env.PATH}`;
	writeFileSync(
		join(home.dir, "ssh"),
		`#!/bin/sh
dir=$(dirname "$0")
while [ "$1" != -- ]; do shift; done
if [ "$2" = away.invalid ] && [ ! -e "$dir/$2" ]; then
  tries=0
  while [ ! -f "$dir/state/fleet-preflight.json" ] && [ "$tries" -lt 200 ]; do
    sleep 0.025
    tries=$((tries+1))
  done
  [ ! -f "$dir/state/fleet-preflight.json" ] || touch "$dir/overlap"
  exit 255
fi
case "$3" in
  *pancode-preflight/*)
    printf '%s\\n' pancode-preflight/1 cwd=ok state=ok "machine=$(cat "$dir/$2")" pancode=${readPancodeVersion()} build=${installedBuildId() ?? ""}
    ;;
  *) exec sh -c "$3" ;;
esac
`,
		{ mode: 0o700 },
	);
	for (const id of ["away", "ready"]) addFleetHost({ id, host: `${id}.invalid`, maxWorkers: 1 });
	writeFileSync(join(home.dir, "ready.invalid"), "1234567890abcdef");
	return home.dir;
}

test("setup --all records a ready host while a peer is away; doctor keeps the existing machine holder", {
	skip: process.platform === "win32",
}, async (t) => {
	const dir = await hostSweepFixture(t);
	strictEqual(await runFleetHosts(["setup", "--all"]), 1);
	strictEqual(existsSync(join(dir, "overlap")), true);
	strictEqual(readFleetPreflightRecords()[0]?.hostId, "ready");
	writeFileSync(join(dir, "away.invalid"), "1234567890abcdef");
	await runDoctorFleetChecks(".", { fix: true });
	const records = readFleetPreflightRecords();
	strictEqual(records.find((r) => r.hostId === "ready")?.ok, true);
	match(records.find((r) => r.hostId === "away")?.detail ?? "", /same machine as host 'ready'/);
});

test("a host without the sign-in or component its worker routes need is not ready, and no worker goes there", {
	skip: process.platform === "win32",
}, async (t) => {
	const dir = await hostSweepFixture(t);
	updateSettings((settings) => {
		settings.connections = [
			{ id: "seat", runtime: "copilot-sdk", defaultModel: "m" },
			{ id: "http", runtime: "openai-compat", url: "http://127.0.0.1:9", defaultModel: "m" },
		];
		settings.routes = { main: "http/m", agents: "seat/m", scout: "http/m" };
	});
	const check = async (installed: boolean, state: string, source: string) => {
		const answers = [
			`*programs*) echo '${JSON.stringify({ version: COPILOT_SDK_VERSION, installed })}' ;;`,
			`*auth*) echo '${JSON.stringify({ credentials: [{ state, source }] })}' ;;`,
		];
		writeFileSync(join(dir, "pancode"), `#!/bin/sh\ncase "$*" in\n${answers.join("\n")}\nesac\n`, { mode: 0o700 });
		const exit = await runFleetHosts(["test", "ready", "--record"]);
		const settings = readSettings();
		const item = inspectFleetHosts(process.cwd(), {}).find((entry) => entry.host.id === "ready");
		const place = (connection: string) =>
			createFleetPlacementPreviewResolver({
				getSettings: () => settings,
				fleet: createFleetRegistry(() => settings.fleet.hosts),
				routeConnections: () => settings.connections.filter((entry) => entry.id === connection),
			})({ agentId: "coder", executionRole: "builder", task: "x", host: "ready" }).host.id;
		return { exit, readiness: item?.readiness, reason: item?.reason ?? "", place };
	};
	const signedOut = await check(true, "absent", "not signed in; run `copilot login`");
	strictEqual(signedOut.exit, 1);
	strictEqual(signedOut.readiness, "needs attention");
	match(
		signedOut.reason,
		/only this project's workers on http\. seat: .*'ssh -t ready\.invalid (copilot|gh auth) login'/,
	);
	throws(() => signedOut.place("seat"), /cannot run a worker on seat/);
	strictEqual(signedOut.place("http"), "ready");
	const missing = await check(false, "absent", "SDK component not installed");
	match(missing.reason, /not installed there; run 'pancode fleet hosts setup ready --yes'/);
	throws(() => missing.place("seat"), /not installed there/);
	const ready = await check(true, "present", "signed in");
	strictEqual(ready.exit, 0);
	strictEqual(ready.readiness, "ready for this project");
	strictEqual(ready.place("seat"), "ready");
});

test("a single doctor sweep admits two aliases that exchanged machines", {
	skip: process.platform === "win32",
}, async (t) => {
	const dir = await hostSweepFixture(t);
	writeFileSync(join(dir, "away.invalid"), "fedcba0987654321");
	const sweep = async () => {
		await runDoctorFleetChecks(".", { fix: true });
		const records = readFleetPreflightRecords();
		strictEqual(records.length, 2);
		for (const record of records) strictEqual(record.ok, true, record.detail ?? record.hostId);
		return new Map(records.map((record) => [record.hostId, record.machine]));
	};
	const before = await sweep();
	writeFileSync(join(dir, "away.invalid"), "1234567890abcdef");
	writeFileSync(join(dir, "ready.invalid"), "fedcba0987654321");
	const after = await sweep();
	strictEqual(after.get("away"), before.get("ready"));
	strictEqual(after.get("ready"), before.get("away"));
});

test("remote checkout admits repeated stock LFS filters but no custom commands", {
	skip: process.platform === "win32",
}, () => {
	const cwd = mkdtempSync(join(tmpdir(), "fleet-lfs-"));
	const config = join(cwd, "system");
	const env = { ...process.env, GIT_CONFIG_SYSTEM: config, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "0" };
	execFileSync("git", ["init", "-q"], { cwd, env });
	const check = () => execFileSync("sh", ["-c", REMOTE_CHECKOUT_GUARD], { cwd, env, stdio: "pipe" });
	const stock =
		'[Filter "lfs"]\nClean = git-lfs clean -- %f\nSmudge = git-lfs smudge -- %f\nProcess = git-lfs filter-process\n';
	writeFileSync(config, stock);
	execFileSync("git", ["config", "filter.lfs.clean", "git-lfs clean -- %f"], { cwd, env });
	check();
	for (const bad of [
		stock.replace("lfs", "other"),
		stock.replace("%f", "%f extra"),
		stock.replace("%f", "%f\\nfilter.lfs.process git-lfs filter-process"),
		`${stock}CLEAN = cat`,
		`${stock}smudge = cat`,
		`${stock}[lfs "Extension.custom"]\npriority = 1`,
		`${stock}[lfs "customTransfer.agent"]\npath = cat`,
		`${stock}[lfs]\nstandaloneTransferAgent = custom`,
		`${stock}[invalid`,
	]) {
		writeFileSync(config, bad);
		throws(check);
	}
});

test("project verification ignores login banners, checks filters before shared storage and removes its marker", {
	skip: process.platform === "win32",
}, async () => {
	const root = mkdtempSync(join(tmpdir(), "fleet-project-"));
	const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
	git("init", "-q");
	git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "root");
	const bin = mkdtempSync(join(tmpdir(), "fleet-login-"));
	const ssh = join(bin, "ssh");
	const host = { id: "remote", host: "remote.invalid" };
	writeFileSync(
		ssh,
		`#!/bin/sh
echo shared=yes
echo clean=yes
export GIT_CONFIG_NOSYSTEM=1
for command do :; done
exec sh -c "$command"
`,
		{ mode: 0o700 },
	);
	strictEqual((await verifyFleetProject(host, root, true, true, ssh)).kind, "independent");
	writeFileSync(join(root, "untracked"), "dirty");
	strictEqual((await verifyFleetProject(host, root, true, true, ssh)).kind, "unverified");
	strictEqual((await verifyFleetProject(host, root, true, false, ssh)).kind, "shared");
	git("config", "filter.fixture.clean", "cat");
	const refused = await verifyFleetProject(host, root, true, false, ssh);
	strictEqual(refused.kind, "unverified");
	match(refused.reason ?? "", /executable filter/);
	strictEqual(
		readdirSync(root).some((file) => file.includes("pancode-fleet-probe")),
		false,
	);
});
