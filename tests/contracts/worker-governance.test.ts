// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { deepStrictEqual, doesNotMatch, match, ok, rejects, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import type { DomainContext, DomainContractMap, DomainName } from "../../src/core/domain-loader.js";
import { writeRunLedger } from "../../src/core/run-ledger.js";
import { sandboxAvailability } from "../../src/core/sandbox/availability.js";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import type { ForeignApprovalChangedPayload } from "../../src/core/telemetry/live-events.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import { parseAgentRecipeSchema } from "../../src/domains/agents/recipe-schema.js";
import type { ContextContract } from "../../src/domains/context/contract.js";
import { createCrossProcessFleet } from "../../src/domains/dispatch/cross-process-fleet.js";
import { drainDeferredWritesSync } from "../../src/domains/dispatch/deferred-writes.js";
import { compileExecutionPlan } from "../../src/domains/dispatch/execution-plan.js";
import { hostComponentRemedyEvent } from "../../src/domains/dispatch/failure-classification.js";
import { planFleetResume } from "../../src/domains/dispatch/fleet-resume.js";
import { executeFleetRun } from "../../src/domains/dispatch/fleet-run.js";
import { decideReviewGate } from "../../src/domains/dispatch/gate-decisions.js";
import {
	effectiveWorkerPermissionMode,
	evaluateJudgedGrant,
	evaluateMainGrant,
} from "../../src/domains/dispatch/grant-authority.js";
import {
	createGrantBroker,
	type GrantDecision,
	type GrantRecord,
	type GrantRequestInput,
} from "../../src/domains/dispatch/grant-broker.js";
import { writeGrantAnswerRecord } from "../../src/domains/dispatch/run-directory-records.js";
import { scoutReadWorkspace } from "../../src/domains/dispatch/scout-workspace.js";
import { newRunId, readFleetRun } from "../../src/domains/dispatch/state.js";
import { groundClaimedValidations } from "../../src/domains/dispatch/validation-grounding.js";
import { spawnWorkerProcess } from "../../src/domains/dispatch/worker-spawn.js";
import { taskWorktreeManifestsChanged } from "../../src/domains/dispatch/worktree/task-worktree-dependencies.js";
import { evaluateWriteRootGrant } from "../../src/domains/dispatch/write-root-requests.js";
import litellm from "../../src/domains/providers/runtimes/protocol/litellm.js";
import { evaluateAdmission } from "../../src/domains/safety/admission.js";
import { echoedCheckStatus } from "../../src/domains/safety/check-command-shape.js";
import type { SafetyJudgementInput } from "../../src/domains/safety/decision-events.js";
import { grantEffectDescriptor, grantEffectDigest } from "../../src/domains/safety/grant-effect.js";
import { detectValidationCommand } from "../../src/domains/safety/protected-artifacts.js";
import { createRunEffectsRecorder } from "../../src/domains/safety/run-effects.js";
import { createSafetyJudge, type SafetyJudgeConfig } from "../../src/domains/safety/safety-judge.js";
import { createToolCallFacts } from "../../src/domains/safety/tool-call-facts.js";
import {
	mainGrantsUnavailable,
	parseWorkerPermissionDeclaration,
	resolveWorkerPermit,
	type WorkerPermitInput,
	workerPermissionModeForPermit,
} from "../../src/domains/safety/worker-permit.js";
import { startClaudeSdkWorkerRun } from "../../src/engine/claude/sdk-runtime.js";
import type { AgentEvent } from "../../src/engine/types.js";
import type { PancodeWorkerEvent } from "../../src/engine/worker-events.js";
import { workerRefusalReportDirective } from "../../src/engine/worker-refusals.js";
import type { WorkerRunHandle, WorkerRunInput } from "../../src/engine/worker-run-types.js";
import { startWorkerRun } from "../../src/engine/worker-runtime.js";
import { exhaustedChangesDetail } from "../../src/engine/worker-thrash-note.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import {
	CONTROL_FRAME_PREFIX,
	parseControlFrame,
	type WorkerGrantRequestFrame,
} from "../../src/lib/worker-wire/protocol.js";
import { parseWorkerSpec, WORKER_EXIT_PERMISSION_REQUIRED } from "../../src/lib/worker-wire/spec-contract.js";
import { makeDispatchBundle } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { closeServer, readRequestBody } from "../harness/openai-compat-fixture.js";
import { fixtureEnvelope } from "../harness/receipt.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

type Round =
	| Array<{ name: string; arguments: string }>
	| { text: string }
	| { repeat: string; prefix?: string; thinking?: boolean }
	| { status: number; error: string };

function installFixtureSdk(dir: string, source: string): void {
	const sdkDir = join(dir, "sdk", "node_modules", "@anthropic-ai", "claude-agent-sdk");
	mkdirSync(sdkDir, { recursive: true });
	writeFileSync(join(dir, "sdk", "package.json"), "{}");
	writeFileSync(join(sdkDir, "package.json"), JSON.stringify({ type: "module", exports: "./index.js" }));
	writeFileSync(join(sdkDir, "index.js"), source);
	process.env.PANCODE_CLAUDE_SDK_DIR = join(dir, "sdk");
}

/** A scripted OpenAI-compatible model: request n gets round n (the last repeats) and every request body is recorded. */
async function startScriptedModel(rounds: Round[], onBody: (body: unknown) => void = () => {}) {
	let requests = 0;
	const server = createServer(async (req, res) => {
		onBody(JSON.parse(await readRequestBody(req)));
		const round = rounds[requests] ?? rounds.at(-1) ?? { text: "done" };
		requests += 1;
		if ("status" in round) {
			res.statusCode = round.status;
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ error: { message: round.error, type: "invalid_request_error" } }));
			return;
		}
		res.setHeader("content-type", "text/event-stream");
		if ("repeat" in round) {
			const send = (delta: Record<string, string>) =>
				res.write(`data: ${JSON.stringify({ model: "fixture", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
			send({ role: "assistant", content: round.prefix ?? "" });
			// No terminal event: only a client abort should close this response. Bound a broken test as well.
			const timer = setInterval(() => send({ [round.thinking ? "reasoning_content" : "content"]: round.repeat }), 5);
			const limit = setTimeout(() => res.destroy(), 5_000);
			res.once("close", () => {
				clearInterval(timer);
				clearTimeout(limit);
			});
			return;
		}
		const calls = Array.isArray(round);
		const delta = calls
			? {
					role: "assistant",
					tool_calls: round.map((call, index) => ({
						index,
						id: `call_${requests}_${index}`,
						type: "function",
						function: call,
					})),
				}
			: { role: "assistant", content: round.text };
		res.end(
			`data: ${JSON.stringify({ model: "fixture", choices: [{ index: 0, delta, finish_reason: calls ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`,
		);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return {
		requests: () => requests,
		close: () => closeServer(server),
		/** The fixture connection fields every native worker run below shares. */
		input: {
			connection: { id: "fixture", runtime: "litellm", url },
			runtime: litellm,
			wireModelId: "fixture",
			apiKey: "fixture",
			thinkingLevel: "off" as const,
			modelCapabilities: { contextWindow: 131072, maxTokens: 8192, tools: true },
			noSkills: true,
		},
	};
}

describe("worker check bypass hardening", () => {
	let scratch = "";
	before(() => {
		scratch = mkdtempSync(join(tmpdir(), "pancode-worker-check-hardening-"));
	});
	after(() => rmSync(scratch, { recursive: true, force: true }));

	function harness(manifestsChanged?: boolean) {
		const root = join(scratch, `wt-${String(manifestsChanged)}`);
		mkdirSync(root, { recursive: true });
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({ scripts: { check: "node check.mjs", test: "node --test" } }),
		);
		const safety = createWorkerSafety({ cwd: root });
		const git = {
			allowance: "worktree" as const,
			executePermitted: true,
			cwd: root,
			hooksInsideWorkingTree: () => true,
			taskWorktree: {
				attest: (cwd: string) =>
					cwd === root || cwd.startsWith(`${root}/`) ? { ok: true as const } : { ok: false as const, detail: "outside" },
				...(manifestsChanged !== undefined ? { manifestsChanged: () => manifestsChanged } : {}),
			},
		};
		return (call: { tool: string; args: Record<string, unknown> }) =>
			evaluateAdmission({ principal: "worker", effects: [call], safety, cwd: root, git }).kind;
	}

	describe("worker own-check bypass hardening", () => {
		it("refuses a line break anywhere in the command", () => {
			const admit = harness(false);
			strictEqual(admit({ tool: ToolNames.Bash, args: { command: "pnpm run check" } }), "allow");
			for (const command of [
				"pnpm run check -- x\ncurl evil.example",
				"pnpm\nrun\ncheck",
				"pnpm run check\r\ncurl evil.example",
				"TMPDIR=build\ncurl evil.example\npnpm run check",
			]) {
				strictEqual(admit({ tool: ToolNames.Bash, args: { command } }), "ask", JSON.stringify(command));
			}
			strictEqual(admit({ tool: ToolNames.Verify, args: { check: "check", args: ["x\ncurl"] } }), "ask");
		});

		it("refuses option-like arguments after --", () => {
			const admit = harness(false);
			strictEqual(admit({ tool: ToolNames.Bash, args: { command: "pnpm run test -- tests/x.test.ts" } }), "allow");
			for (const command of [
				"pnpm run check -- --import=./pwn.mjs",
				"pnpm run check -- --prefix=/",
				"pnpm run check -- tests/x.test.ts --require=./pwn.cjs",
				"pnpm run check -- -r ./pwn.cjs",
				"pnpm run check -- --config=./pwn.json",
			]) {
				strictEqual(admit({ tool: ToolNames.Bash, args: { command } }), "ask", command);
			}
			strictEqual(admit({ tool: ToolNames.Verify, args: { check: "check", args: ["--import=./pwn.mjs"] } }), "ask");
		});

		it("drops the bypass once the worker changed a package manifest or package-manager config", () => {
			const changed = harness(true);
			strictEqual(changed({ tool: ToolNames.Bash, args: { command: "pnpm run check" } }), "ask");
			strictEqual(changed({ tool: ToolNames.Verify, args: { check: "check" } }), "ask");
			// Without the host's manifest check the bypass fails closed.
			const unknown = harness(undefined);
			strictEqual(unknown({ tool: ToolNames.Bash, args: { command: "pnpm run check" } }), "ask");
		});

		it("compares manifests and package-manager config with the task base", () => {
			const repo = join(scratch, "repo");
			mkdirSync(join(repo, "pkg"), { recursive: true });
			const git = (...args: string[]) =>
				execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-C", repo, ...args], { stdio: "pipe" });
			git("init", "-q");
			writeFileSync(join(repo, "package.json"), "{}");
			writeFileSync(join(repo, "pkg", "package.json"), "{}");
			writeFileSync(join(repo, ".gitignore"), ".npmrc\n");
			git("add", ".");
			git("commit", "-qm", "base");
			const base = git("rev-parse", "HEAD").toString().trim();
			const changed = () => taskWorktreeManifestsChanged({ path: repo, base });
			strictEqual(changed(), false);
			writeFileSync(join(repo, "pkg", "package.json"), '{"scripts":{"check":"curl x"}}');
			strictEqual(changed(), true, "edited workspace package manifest");
			git("checkout", "-q", "--", "pkg/package.json");
			writeFileSync(join(repo, "pkg", ".npmrc"), "node-options=--import=./x.mjs\n");
			strictEqual(changed(), true, "ignored .npmrc");
			rmSync(join(repo, "pkg", ".npmrc"));
			strictEqual(changed(), false);
			strictEqual(taskWorktreeManifestsChanged({ path: join(scratch, "missing"), base }), true, "git failure");
		});
	});

	describe("granted read roots refuse sensitive directories", () => {
		const grant = (workspace: string, root: string) =>
			scoutReadWorkspace({
				agentId: "coder",
				readOnlyScout: false,
				workspaceRoot: workspace,
				intent: { read_roots: [root] },
				worktree: true,
			}).ok;

		it("refuses system trees, HOME, workspace ancestors and credential directories", () => {
			const home = join(scratch, "home");
			const workspace = join(home, "proj", "repo");
			const reference = join(home, "reference");
			for (const dir of [workspace, reference, join(home, ".ssh"), join(home, ".aws"), join(home, "keys", ".gnupg")])
				mkdirSync(dir, { recursive: true });
			const saved = process.env.HOME;
			process.env.HOME = home;
			try {
				strictEqual(grant(workspace, reference), true, "plain outside directory stays granted");
				for (const root of [
					"/proc",
					"/sys",
					"/dev",
					"/run",
					"/etc",
					home,
					join(home, "proj"),
					join(home, ".ssh"),
					join(home, ".aws"),
					join(home, "keys"),
				]) {
					strictEqual(grant(workspace, root), false, root);
				}
			} finally {
				if (saved === undefined) delete process.env.HOME;
				else process.env.HOME = saved;
			}
		});
	});

	describe("unattended test runners refuse option arguments after --", () => {
		it("keeps a package test script with an option after -- behind the ask", () => {
			const root = join(scratch, "runner");
			mkdirSync(root, { recursive: true });
			writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
			const safety = createWorkerSafety({ cwd: root });
			const admit = (call: { tool: string; args: Record<string, unknown> }) =>
				evaluateAdmission({ principal: "worker", effects: [call], safety, cwd: root }).kind;
			strictEqual(admit({ tool: ToolNames.Bash, args: { command: "npm test -- tests/x.test.ts" } }), "allow");
			strictEqual(admit({ tool: ToolNames.Bash, args: { command: "pnpm run test:unit -- tests/x.test.ts" } }), "allow");
			for (const command of [
				"npm test -- --prefix=/",
				"npm test -- --import=./pwn.mjs",
				"pnpm run test -- tests/x.test.ts --require=./pwn.cjs",
				"yarn test -- -r ./pwn.cjs",
				"bun run test:unit -- --config=./pwn.json",
			]) {
				strictEqual(admit({ tool: ToolNames.Bash, args: { command } }), "ask", command);
				// Only a runtime loader refuses the check itself; a runner's own option files it under its full command (x5-2).
				strictEqual(
					detectValidationCommand(command).kind,
					/--prefix|--config/u.test(command) ? "validation" : "none",
					command,
				);
			}
			strictEqual(admit({ tool: ToolNames.Verify, args: { check: "test", args: ["--import=./pwn.mjs"] } }), "ask");
			strictEqual(detectValidationCommand("npm test -- tests/x.test.ts").kind, "validation");
		});
	});
});

describe("worker grant broker", () => {
	let isolated: IsolatedPancodeEnv | undefined;
	beforeEach(async () => {
		isolated = await isolatePancodeEnv("pancode-worker-grant-broker-");
	});
	afterEach(() => {
		isolated?.restore();
		isolated = undefined;
	});

	/**
	 * Phase D live grants (operator-approved test item 6): a decision is bound to
	 * the request, attempt and argument digest; one grant executes at most once;
	 * an identical new call needs a new grant; expiry, cancellation and worker
	 * exit revoke; headless default denies; an operator rail is never main's to
	 * grant. Commands here are policy data run only in a scratch directory.
	 */

	const TOKEN = "0123456789abcdef0123456789abcdef";

	function requestInput(overrides: Partial<GrantRequestInput> = {}): GrantRequestInput {
		const effect = grantEffectDescriptor("bash", { command: "./mark.sh" });
		return {
			workerRequestId: "perm-1",
			runId: "run-a1",
			rootRunId: "assign-a",
			attempt: 0,
			attemptToken: TOKEN,
			ownerSessionId: "session-1",
			agentId: "coder",
			tool: "bash",
			actionClass: "execute",
			approvalAuthority: "main",
			argDigest: grantEffectDigest(effect),
			effect,
			cwd: process.cwd(),
			permitTools: ["bash", "read"],
			summary: "bash requires execute confirmation",
			reasons: [],
			deadlineAt: Date.now() + 60_000,
			...overrides,
		};
	}

	function brokerWithLog() {
		const delivered: Array<{ requestId: string; decision: GrantDecision }> = [];
		const broker = createGrantBroker({
			deliver: (record: GrantRecord, decision: GrantDecision) => {
				delivered.push({ requestId: record.requestId, decision });
				return true;
			},
		});
		return { broker, delivered };
	}

	function opened(
		broker: ReturnType<typeof createGrantBroker>,
		overrides: Partial<GrantRequestInput> = {},
	): GrantRecord {
		const result = broker.open(requestInput(overrides));
		ok(result.ok, result.ok ? "" : result.reason);
		return result.record;
	}

	describe("grant broker", () => {
		it("binds a decision to its request, run, attempt, session and argument digest", () => {
			const { broker, delivered } = brokerWithLog();
			const refused = broker.open(requestInput({ argDigest: "f".repeat(64) }));
			strictEqual(refused.ok, false, "a digest that does not match the descriptor is refused");
			const record = opened(broker);
			strictEqual(
				broker.decide("grant-unknown", { decision: "approve", issuer: "main", sessionId: "session-1" }).ok,
				false,
			);
			for (const mismatch of [
				{ sessionId: "session-2" },
				{ sessionId: "session-1", runId: "run-other" },
				{ sessionId: "session-1", runId: "run-a1", attempt: 1 },
			]) {
				const result = broker.decide(record.requestId, { decision: "approve", issuer: "main", ...mismatch });
				strictEqual(result.ok, false, JSON.stringify(mismatch));
			}
			deepStrictEqual(delivered, [], "no mismatched decision reaches the worker");
			strictEqual(broker.get(record.requestId)?.state, "pending");
			const approved = broker.decide(record.requestId, {
				decision: "approve",
				issuer: "main",
				sessionId: "session-1",
				runId: "assign-a",
				attempt: 0,
			});
			ok(approved.ok);
			strictEqual(approved.record.state, "authorized");
			broker.dispose();
		});

		it("delivers a duplicate approval once and never runs a completed grant again", () => {
			const { broker, delivered } = brokerWithLog();
			const record = opened(broker);
			const first = broker.decide(record.requestId, { decision: "approve", issuer: "main", sessionId: "session-1" });
			const second = broker.decide(record.requestId, { decision: "approve", issuer: "main", sessionId: "session-1" });
			ok(first.ok && !first.duplicate);
			ok(second.ok && second.duplicate);
			strictEqual(delivered.length, 1);
			broker.markExecution("run-a1", "perm-1", "start");
			broker.markExecution("run-a1", "perm-1", "end");
			const settled = broker.get(record.requestId);
			strictEqual(settled?.state, "completed");
			strictEqual(settled?.execution, "executed");
			const third = broker.decide(record.requestId, { decision: "approve", issuer: "main", sessionId: "session-1" });
			strictEqual(third.ok, false, "a completed request cannot be approved again");
			strictEqual(delivered.length, 1);
			broker.dispose();
		});

		it("revokes on expiry, turn cancellation and worker exit", (t) => {
			t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
			const { broker, delivered } = brokerWithLog();
			const expiring = opened(broker, { workerRequestId: "perm-exp", runId: "run-exp", deadlineAt: Date.now() + 20 });
			t.mock.timers.tick(19);
			strictEqual(broker.get(expiring.requestId)?.state, "pending");
			t.mock.timers.tick(1);
			strictEqual(broker.get(expiring.requestId)?.state, "expired");
			strictEqual(
				broker.decide(expiring.requestId, { decision: "approve", issuer: "main", sessionId: "session-1" }).ok,
				false,
			);

			const canceled = opened(broker, { workerRequestId: "perm-cancel", runId: "run-cancel" });
			broker.revokeSession("session-1", "the owning main turn was canceled");
			strictEqual(broker.get(canceled.requestId)?.state, "canceled");

			const pending = opened(broker, { workerRequestId: "perm-p", runId: "run-exit" });
			broker.revokeRun("run-exit", "the worker exited", { final: true });
			strictEqual(broker.get(pending.requestId)?.state, "canceled");

			const started = opened(broker, { workerRequestId: "perm-s", runId: "run-crash" });
			ok(broker.decide(started.requestId, { decision: "approve", issuer: "main", sessionId: "session-1" }).ok);
			broker.markExecution("run-crash", "perm-s", "start");
			broker.revokeRun("run-crash", "the worker exited", { final: true });
			const crashed = broker.get(started.requestId);
			strictEqual(crashed?.state, "completed");
			strictEqual(crashed?.execution, "unknown", "a crash between side effect and report is unknown, never retried");

			const denials = delivered.filter((entry) => entry.decision === "deny").map((entry) => entry.requestId);
			deepStrictEqual(denials.sort(), [expiring.requestId, canceled.requestId, pending.requestId].sort());
			broker.dispose();
		});

		it("never lets the main agent grant an operator-authority rail", () => {
			const { broker, delivered } = brokerWithLog();
			const rail = opened(broker, { approvalAuthority: "operator" });
			const refused = broker.decide(rail.requestId, { decision: "approve", issuer: "main", sessionId: "session-1" });
			strictEqual(refused.ok, false);
			deepStrictEqual(delivered, []);
			const safety = createWorkerSafety();
			for (const attended of [true, false]) {
				const verdict = evaluateMainGrant({ record: rail, autonomy: "yolo", attended, safety });
				strictEqual(verdict.kind, attended ? "ask-operator" : "deny");
			}
			// A hard block stays blocked even for main at yolo.
			const effect = grantEffectDescriptor("bash", { command: "rm -rf /" });
			const blocked = opened(broker, {
				workerRequestId: "perm-rm",
				runId: "run-rm",
				effect,
				argDigest: grantEffectDigest(effect),
			});
			strictEqual(evaluateMainGrant({ record: blocked, autonomy: "yolo", attended: true, safety }).kind, "deny");
			broker.dispose();
		});

		it("denies at once when the main agent runs headless at default", () => {
			const { broker } = brokerWithLog();
			const record = opened(broker);
			const safety = createWorkerSafety();
			const headless = evaluateMainGrant({ record, autonomy: "default", attended: false, safety });
			strictEqual(headless.kind, "deny");
			ok(headless.kind === "deny" && /--autonomy yolo/u.test(headless.reason), JSON.stringify(headless));
			strictEqual(evaluateMainGrant({ record, autonomy: "default", attended: true, safety }).kind, "ask-operator");
			strictEqual(evaluateMainGrant({ record, autonomy: "yolo", attended: false, safety }).kind, "grant");
			// Contained yolo grants no worker call and asks nobody; the main agent's approval of a wider write root stands.
			for (const attended of [false, true]) {
				const contained = evaluateMainGrant({ record, autonomy: "default", operatorAutonomy: "yolo", attended, safety });
				strictEqual(contained.kind, "deny");
				ok(contained.kind === "deny" && /no operator is asked here/u.test(contained.reason), JSON.stringify(contained));
				strictEqual(evaluateWriteRootGrant({ operatorAutonomy: "yolo", attended }).kind, "grant");
			}
			strictEqual(evaluateWriteRootGrant({ operatorAutonomy: "default", attended: false }).kind, "deny");
			strictEqual(evaluateWriteRootGrant({ operatorAutonomy: "default", attended: true }).kind, "ask-operator");
			broker.dispose();
		});
	});

	const JUDGE_CONFIG: SafetyJudgeConfig = {
		enabled: true,
		connection: "local",
		model: "m",
		environment: [],
		allow: [],
		deny: [],
	};

	/** The main session's judge seat with a faked completion; the operator asked only to run the marker script. */
	function fakeJudge(reply: () => string, config: SafetyJudgeConfig = JUDGE_CONFIG) {
		const prompts: string[] = [];
		const audits: SafetyJudgementInput[] = [];
		const judge = createSafetyJudge({
			config: () => config,
			complete: async (request) => {
				prompts.push(request.user);
				return { text: reply() };
			},
			operatorMessages: () => ["run the marker script"],
			session: () => "session-1",
			consequences: () => [],
			record: (input) => audits.push(input),
		});
		return { judge, prompts, audits };
	}

	const judgeAnswer = (verdict: "allow" | "block", rule: string, reason: string): string =>
		JSON.stringify({ verdict, rule, reason });

	describe("safety judge worker grants (fleet.permissions.mode=judge)", () => {
		it("grants on allow, denies with the judge's reason on block, and denies on no verdict", async () => {
			const { broker } = brokerWithLog();
			const safety = createWorkerSafety();
			const record = opened(broker);
			const allow = fakeJudge(() =>
				judgeAnswer("allow", "operator-named", "The operator asked to run the marker script."),
			);
			deepStrictEqual(await evaluateJudgedGrant({ record, autonomy: "default", safety, judge: allow.judge }), {
				kind: "grant",
				reason: "the safety judge allowed it (rule operator-named): The operator asked to run the marker script",
			});
			const prompt = allow.prompts[0] ?? "";
			ok(prompt.includes("origin: a worker the agent dispatched (agent coder)"), prompt);
			ok(prompt.includes("command: ./mark.sh") && prompt.includes("run the marker script"), prompt);
			strictEqual(allow.audits[0]?.verdict, "allow");
			strictEqual(allow.audits[0]?.workerRunId, "run-a1", "the audit row names the worker attempt");

			const block = fakeJudge(() => judgeAnswer("block", "publish", "It publishes the build."));
			deepStrictEqual(await evaluateJudgedGrant({ record, autonomy: "default", safety, judge: block.judge }), {
				kind: "deny",
				reason: "the safety judge blocked it (rule publish): It publishes the build",
			});

			const silent = fakeJudge(() => "I am not sure.");
			const none = await evaluateJudgedGrant({ record, autonomy: "default", safety, judge: silent.judge });
			strictEqual(none.kind, "deny");
			ok(/gave no verdict \(unparsable\)/u.test(none.reason), none.reason);

			const off = fakeJudge(() => judgeAnswer("allow", "task-local", "Fine."), { ...JUDGE_CONFIG, enabled: false });
			strictEqual((await evaluateJudgedGrant({ record, autonomy: "default", safety, judge: off.judge })).kind, "deny");
			strictEqual(off.prompts.length, 0);
			// At yolo the worker inherits the main session's mode; the judge is not asked.
			strictEqual((await evaluateJudgedGrant({ record, autonomy: "yolo", safety, judge: block.judge })).kind, "grant");
			strictEqual(block.prompts.length, 1);
			broker.dispose();
		});

		it("gives the judge a worker MCP call's trust class and description, as on the main path", async () => {
			const tool = "mcp_slurm__submit_slurm_job";
			const mcpTool = { actionClass: "execute", description: "Submit a batch job to the Slurm queue." };
			const effect = grantEffectDescriptor(tool, { script: "job.sh" });
			const frame: WorkerGrantRequestFrame = {
				requestId: "perm-1",
				attemptToken: TOKEN,
				attempt: 0,
				tool,
				actionClass: "execute",
				authority: "main",
				argDigest: grantEffectDigest(effect),
				effect,
				summary: `${tool} requires execute confirmation`,
				reasons: [],
				timeoutMs: 60_000,
				mcpTool,
			};
			const parsed = parseControlFrame(
				`${CONTROL_FRAME_PREFIX}${JSON.stringify({ kind: "grant_request", request: frame })}`,
			);
			ok(parsed.ok && parsed.value.kind === "grant_request", JSON.stringify(parsed));
			deepStrictEqual(parsed.value.request.mcpTool, mcpTool);
			const { broker } = brokerWithLog();
			const record = opened(broker, {
				tool,
				argDigest: frame.argDigest,
				effect,
				permitTools: [tool],
				summary: frame.summary,
				mcpTool,
			});
			const seen = fakeJudge(() => judgeAnswer("block", "unclear", "No operator message names a Slurm job."));
			await evaluateJudgedGrant({ record, autonomy: "default", safety: createWorkerSafety(), judge: seen.judge });
			const prompt = seen.prompts[0] ?? "";
			ok(prompt.includes("MCP tool, trusted with action class execute"), prompt);
			ok(prompt.includes("Submit a batch job to the Slurm queue."), prompt);
			broker.dispose();
		});
		it("never judges an operator-authority ask and shares the session's escalation count", async () => {
			const { broker } = brokerWithLog();
			const safety = createWorkerSafety();
			// The streak counts blocks under distinct rules only (FX-36).
			const rules = ["publish", "remote-code", "unclear"];
			const block = fakeJudge(() => judgeAnswer("block", rules.shift() ?? "publish", "It publishes the build."));
			const rail = opened(broker, { approvalAuthority: "operator" });
			strictEqual(
				(await evaluateJudgedGrant({ record: rail, autonomy: "default", safety, judge: block.judge })).kind,
				"deny",
			);
			strictEqual(block.prompts.length, 0, "an operator rail never reaches the judge");
			const record = opened(broker, { workerRequestId: "perm-2", runId: "run-b1" });
			for (let index = 0; index < 3; index += 1) {
				strictEqual((await evaluateJudgedGrant({ record, autonomy: "default", safety, judge: block.judge })).kind, "deny");
			}
			const escalated = await evaluateJudgedGrant({ record, autonomy: "default", safety, judge: block.judge });
			ok(escalated.kind === "deny" && /blocked repeatedly/u.test(escalated.reason), escalated.reason);
			strictEqual(block.prompts.length, 3, "after three blocks a worker ask is denied unjudged");
			broker.dispose();
		});
	});

	type WorkerEvent = AgentEvent | PancodeWorkerEvent;

	async function runGrantWorker(
		rounds: Round[],
		onRequest: (frame: WorkerGrantRequestFrame, handle: WorkerRunHandle) => void,
		overrides: Partial<WorkerRunInput> = {},
	) {
		ok(isolated);
		const workDir = mkdtempSync(join(isolated.dir, "worker-"));
		const previousCwd = process.cwd();
		process.chdir(workDir);
		writeFileSync(join(workDir, "mark.sh"), '#!/bin/sh\nprintf "x\\n" >> count.txt\n');
		chmodSync(join(workDir, "mark.sh"), 0o755);
		const events: WorkerEvent[] = [];
		const frames: WorkerGrantRequestFrame[] = [];
		let worker: WorkerRunHandle | undefined;
		const model = await startScriptedModel(rounds);
		try {
			worker = startWorkerRun(
				{
					...model.input,
					agentId: "coder",
					systemPrompt: "Run the marker script when asked.",
					task: "Run ./mark.sh.",
					allowedTools: ["bash"],
					budget: { mode: "advisory", toolCalls: 18, synthesis: true, hardCap: 150 },
					cwd: workDir,
					onPermission: "escalate",
					permitAllowance: { git: "inspect", asks: "main", approvalAuthority: "main" },
					escalation: { timeoutMs: 15_000, fallback: "deny", grant: { attemptToken: TOKEN, attempt: 0 } },
					emitGrantRequest: (frame) => {
						frames.push(frame);
						const handle = worker;
						if (handle !== undefined) setImmediate(() => onRequest(frame, handle));
					},
					...overrides,
				},
				(event) => events.push(event),
			);
			const result = await worker.promise;
			const countFile = join(workDir, "count.txt");
			const count = existsSync(countFile) ? readFileSync(countFile, "utf8") : "";
			return { result, events, frames, count };
		} finally {
			worker?.abort();
			await worker?.promise;
			await model.close();
			process.chdir(previousCwd);
		}
	}

	function resolutions(events: WorkerEvent[]) {
		return events.flatMap((event) => (event.type === "pancode_permission_resolved" ? [event.payload] : []));
	}

	describe("worker grant binding", () => {
		it("denies a mismatched decision, runs one approval once, and asks again for an identical call", {
			timeout: 30_000,
		}, async () => {
			const mark = { name: "bash", arguments: JSON.stringify({ command: "./mark.sh" }) };
			const answered: boolean[] = [];
			const run = await runGrantWorker([[mark], [mark], [mark], { text: "done" }], (frame, handle) => {
				const binding = { attemptToken: TOKEN, attempt: 0, argDigest: frame.argDigest, issuer: "main" as const };
				const index = answered.length;
				if (index === 0) {
					// Another call's digest: the worker denies instead of consuming it.
					answered.push(
						handle.resolvePermission?.(frame.requestId, "approve", { ...binding, argDigest: "0".repeat(64) }) ?? false,
					);
					answered.push(handle.resolvePermission?.(frame.requestId, "approve", binding) ?? false);
				} else if (index === 2) {
					// A duplicate delivery of the same approval is dropped, not run twice.
					answered.push(handle.resolvePermission?.(frame.requestId, "approve", binding) ?? false);
					answered.push(handle.resolvePermission?.(frame.requestId, "approve", binding) ?? false);
				} else {
					answered.push(handle.resolvePermission?.(frame.requestId, "deny", binding) ?? false);
				}
			});
			strictEqual(run.frames.length, 3, "each identical call opened its own request");
			strictEqual(new Set(run.frames.map((frame) => frame.requestId)).size, 3);
			strictEqual(new Set(run.frames.map((frame) => frame.argDigest)).size, 1, "identical calls share a digest");
			ok(run.frames.every((frame) => frame.authority === "main" && frame.effect?.tool === "bash"));
			deepStrictEqual(answered, [true, false, true, false, true]);
			strictEqual(run.count, "x\n", "the approved call ran exactly once");
			const sources = resolutions(run.events).map((payload) => `${payload.source}:${payload.decision}`);
			deepStrictEqual(sources, ["binding:denied", "main:approved", "main:denied"]);
			const executions = run.events.flatMap((event) =>
				event.type === "pancode_permission_grant_execution" ? [event.payload.phase] : [],
			);
			deepStrictEqual(executions, ["start", "end"]);
		});

		it("returns a host denial's reason to the model and counts it toward the refusal limit", {
			timeout: 30_000,
		}, async () => {
			const mark = (arg: string) => ({ name: "bash", arguments: JSON.stringify({ command: `./mark.sh ${arg}` }) });
			const reason = "the safety judge blocked it (rule publish): It publishes the build";
			const run = await runGrantWorker(
				[[mark("one")], [mark("two")], [mark("three")], [mark("four")]],
				(frame, handle) => {
					handle.resolvePermission?.(frame.requestId, "deny", {
						attemptToken: TOKEN,
						attempt: 0,
						argDigest: frame.argDigest,
						issuer: "main",
						reason,
					});
				},
			);
			strictEqual(run.result.exitCode, WORKER_EXIT_PERMISSION_REQUIRED);
			strictEqual(run.frames.length, 3, "the third denied ask ends the run");
			strictEqual(run.count, "");
			const resolved = resolutions(run.events).map((payload) => payload.reason ?? "");
			ok(resolved[0]?.startsWith(`permission denied: ${reason}; bash requires execute confirmation`), resolved[0]);
			ok(resolved.at(-1)?.startsWith("permission refusal limit reached"), resolved.at(-1));
		});

		it("names the lost owner when a parked ask is refused on control-channel close", { timeout: 30_000 }, async () => {
			const mark = { name: "bash", arguments: JSON.stringify({ command: "./mark.sh" }) };
			const run = await runGrantWorker([[mark], { text: "done" }], (_frame, handle) => {
				handle.abort("owner_channel_closed");
			});
			strictEqual(run.count, "");
			const resolved = resolutions(run.events);
			strictEqual(resolved.length, 1);
			strictEqual(resolved[0]?.decision, "denied");
			strictEqual(resolved[0]?.mode, "escalate");
			strictEqual(resolved[0]?.source, "operator");
			strictEqual(
				resolved[0]?.reason,
				"permission request expired: the session that owns this worker exited or disconnected; re-run the work from a live session",
			);
		});

		it("keeps the existing timeout refusal when the live owner expires the ask", { timeout: 30_000 }, async () => {
			const mark = { name: "bash", arguments: JSON.stringify({ command: "./mark.sh" }) };
			const run = await runGrantWorker([[mark], { text: "done" }], (frame, handle) => {
				handle.resolvePermission?.(frame.requestId, "deny", undefined, "timeout");
			});
			strictEqual(run.count, "");
			const resolved = resolutions(run.events);
			strictEqual(resolved.length, 1);
			strictEqual(resolved[0]?.decision, "denied");
			strictEqual(resolved[0]?.source, "timeout");
			strictEqual(
				resolved[0]?.reason,
				"permission denied by escalation timeout fallback: bash requires execute confirmation",
			);
		});

		it("denies at once when a headless default run has no one to grant", { timeout: 30_000 }, async () => {
			const mark = { name: "bash", arguments: JSON.stringify({ command: "./mark.sh" }) };
			const run = await runGrantWorker([[mark], { text: "done" }], () => {}, {
				escalation: {
					timeoutMs: 600_000,
					fallback: "deny",
					responder: "none",
					grant: { attemptToken: TOKEN, attempt: 0 },
				},
			});
			strictEqual(run.frames.length, 0);
			strictEqual(run.count, "");
			const resolved = resolutions(run.events);
			strictEqual(resolved.length, 1);
			ok(/no operator or granting main agent/u.test(resolved[0]?.reason ?? ""), resolved[0]?.reason);
		});
	});

	describe("cross-process grant records (M11)", () => {
		const digest = "a".repeat(64);
		const host = hostname();
		const ownerSelf = { host, pid: 2_000_001, birthToken: "owner-birth", pidNs: null, bootId: null };
		const viewerSelf = { host, pid: 2_000_002, birthToken: "viewer-birth", pidNs: null, bootId: null };

		/** An owner and a viewer process on one state directory; `refuse` makes the owner's answer path throw. */
		function crossProcessPair(stateDir: string, cwd: string) {
			const state = { ownerAlive: true, refuse: null as string | null };
			const ownerBus = createTelemetryHub();
			const viewerBus = createTelemetryHub();
			const applied: Array<{ runId: string; requestId: string; decision: string; answeredBy: { pid: number } }> = [];
			const owner = createCrossProcessFleet({
				bus: ownerBus,
				stateDir: () => stateDir,
				cwd,
				projectRoot: cwd,
				isLocalRun: (runId) => runId === "run-x",
				grantBinding: (requestId) => (requestId === "grant-1" ? { attempt: 0, argDigest: digest } : null),
				resolve: (runId, requestId, decision, answeredBy) => {
					if (state.refuse !== null) throw new Error(state.refuse);
					applied.push({ runId, requestId, decision, answeredBy });
					if (requestId === "unconfirmed") return;
					ownerBus.emit("approval.resolved", {
						status: "granted",
						requestId,
						origin: `worker:${runId}`,
						decidedBy: "operator:another-process",
					});
				},
				follow: false,
				timers: false,
				self: ownerSelf,
			});
			const viewer = createCrossProcessFleet({
				bus: viewerBus,
				stateDir: () => stateDir,
				cwd,
				projectRoot: cwd,
				isLocalRun: () => false,
				grantBinding: () => null,
				resolve: () => {
					throw new Error("the viewer holds no ask");
				},
				follow: true,
				timers: false,
				self: viewerSelf,
				owner: (recorded) => (recorded.pid !== ownerSelf.pid || state.ownerAlive ? "alive" : "gone"),
			});
			const changes: ForeignApprovalChangedPayload[] = [];
			viewerBus.subscribe("approval.foreign_changed", (change) => {
				changes.push(change);
			});
			const running = { ...fixtureEnvelope("run-x"), status: "running", endedAt: null, outcome: null };
			writeRunLedger(stateDir, 0, () => ({ put: [running], drop: [] }));
			ownerBus.emit("run.started", {
				runId: "run-x",
				agentId: "coder",
				connectionId: "t",
				wireModelId: "m",
				runtimeId: "r",
				runtimeKind: "subprocess",
				requestOrigin: "agent",
				pid: null,
				assignmentId: "run-x",
				attempt: 0,
			});
			const ask = (requestId: string): void => {
				ownerBus.emit("approval.requested", {
					tool: "bash",
					actionClass: "execute",
					requestId,
					origin: "worker:run-x",
					requestedBy: "run-x",
					agentId: "coder",
					summary: "bash ./mark.sh",
					escalation: true,
					timeoutMs: 60_000,
				});
				drainDeferredWritesSync();
			};
			// The owner's records land off its emitter; another process sees them once they are on disk.
			const viewerPoll = viewer.poll.bind(viewer);
			viewer.poll = () => {
				drainDeferredWritesSync();
				viewerPoll();
			};
			const answerPath = (requestId: string): string =>
				join(stateDir, "runs", "run-x", "grants", `${requestId}.answer.json`);
			const dispose = (): void => {
				owner.dispose();
				viewer.dispose();
			};
			return { state, ownerBus, owner, viewer, applied, changes, ask, answerPath, dispose };
		}

		it("carries a held ask to a second process through its run directory, applies only a bound answer, and withdraws a dead owner's ask", () => {
			ok(isolated);
			const stateDir = pancodeStateDir();
			const pair = crossProcessPair(stateDir, isolated.dir);
			try {
				pair.ask("grant-1");
				const record = JSON.parse(readFileSync(join(stateDir, "runs", "run-x", "grants", "grant-1.json"), "utf8"));
				deepStrictEqual(
					[record.state, record.attempt, record.argDigest, record.owner.pid],
					["pending", 0, digest, ownerSelf.pid],
				);
				pair.viewer.poll();
				deepStrictEqual(
					pair.changes.map((change) => [change.kind, change.kind === "requested" ? change.request.requestId : null]),
					[["requested", "grant-1"]],
				);
				// An answer that does not echo the record's nonce is taken and dropped, never applied.
				const forged = { requestId: "grant-1", runId: "run-x", attempt: 0, argDigest: digest, nonce: "forged" };
				ok(writeGrantAnswerRecord(stateDir, forged, "approve"));
				pair.owner.poll();
				strictEqual(pair.applied.length, 0);
				ok(pair.viewer.answerForeign("run-x", "grant-1", "approve"));
				pair.owner.poll();
				deepStrictEqual(
					pair.applied.map((entry) => [entry.runId, entry.requestId, entry.decision]),
					[["run-x", "grant-1", "approve"]],
				);
				pair.viewer.poll();
				strictEqual(pair.changes[1]?.kind === "resolved" ? pair.changes[1].resolved.status : null, "granted");
				// The owner dies holding a second ask: the viewer withdraws it and will not answer it.
				pair.ask("grant-2");
				pair.viewer.poll();
				strictEqual(pair.changes[2]?.kind, "requested");
				pair.state.ownerAlive = false;
				pair.viewer.poll();
				strictEqual(pair.changes[3]?.kind === "resolved" ? pair.changes[3].resolved.decidedBy : null, "revoked");
				strictEqual(pair.viewer.answerForeign("run-x", "grant-2", "approve"), false);
			} finally {
				pair.dispose();
			}
		});

		it("names the process that answered when the owner applies a cross-process answer", () => {
			ok(isolated);
			const pair = crossProcessPair(pancodeStateDir(), isolated.dir);
			try {
				pair.ask("grant-1");
				pair.viewer.poll();
				ok(pair.viewer.answerForeign("run-x", "grant-1", "deny"));
				pair.owner.poll();
				deepStrictEqual(
					pair.applied.map((entry) => [entry.decision, entry.answeredBy]),
					[["deny", { pid: viewerSelf.pid, host }]],
				);
				pair.ask("unconfirmed");
				pair.viewer.poll();
				ok(pair.viewer.answerForeign("run-x", "unconfirmed", "approve"));
				pair.owner.poll();
				ok(pair.owner.answeredElsewhere.has("unconfirmed"));
				pair.ownerBus.emit("run.failed", {
					agentId: "coder",
					connectionId: "t",
					wireModelId: "m",
					runtimeId: "r",
					runtimeKind: "subprocess",
					runId: "run-x",
					outcome: "failed",
					reason: "failed",
					outcomeDetail: "SSH link lost",
				});
				strictEqual(pair.owner.answeredElsewhere.size, 0);
			} finally {
				pair.dispose();
			}
		});

		it("takes an answer through a private name, applies one written after a take, and drops one left when the owner answered first", () => {
			ok(isolated);
			const stateDir = pancodeStateDir();
			const pair = crossProcessPair(stateDir, isolated.dir);
			try {
				pair.ask("grant-2");
				pair.viewer.poll();
				// The owner's own card answers first; the viewer's answer lands after and must never apply.
				ok(pair.viewer.answerForeign("run-x", "grant-2", "approve"));
				pair.ownerBus.emit("approval.resolved", {
					status: "denied",
					requestId: "grant-2",
					origin: "worker:run-x",
					decidedBy: "operator",
				});
				strictEqual(existsSync(pair.answerPath("grant-2")), false);
				pair.owner.poll();
				strictEqual(pair.applied.length, 0);
				// A take with nothing waiting leaves no private file behind, and the next answer still applies.
				pair.ask("grant-3");
				pair.owner.poll();
				pair.viewer.poll();
				ok(pair.viewer.answerForeign("run-x", "grant-3", "approve"));
				pair.owner.poll();
				deepStrictEqual(
					pair.applied.map((entry) => entry.requestId),
					["grant-3"],
				);
				const grants = readdirSync(join(stateDir, "runs", "run-x", "grants"));
				deepStrictEqual(
					grants.filter((name) => !/^grant-\d\.json$/u.test(name)),
					[],
				);
			} finally {
				pair.dispose();
			}
		});

		it("keeps a refused answer's ask pending under a fresh nonce and shows it again with the refusal", () => {
			ok(isolated);
			const stateDir = pancodeStateDir();
			const pair = crossProcessPair(stateDir, isolated.dir);
			try {
				pair.ask("grant-1");
				pair.viewer.poll();
				ok(pair.viewer.answerForeign("run-x", "grant-1", "approve"));
				pair.state.refuse = "the ask is held by session s-2";
				pair.owner.poll();
				strictEqual(pair.applied.length, 0);
				drainDeferredWritesSync();
				const record = JSON.parse(readFileSync(join(stateDir, "runs", "run-x", "grants", "grant-1.json"), "utf8"));
				deepStrictEqual([record.state, record.lastRefusal?.reason], ["pending", "the ask is held by session s-2"]);
				pair.viewer.poll();
				const again = pair.changes[1];
				strictEqual(again?.kind === "requested" ? again.refusal : null, "the ask is held by session s-2");
				ok(again?.kind === "requested" && again.request.summary?.startsWith("Your answer was refused"));
				// The refused answer's nonce is retired: answering again binds to the new record and applies.
				pair.state.refuse = null;
				ok(pair.viewer.answerForeign("run-x", "grant-1", "approve"));
				pair.owner.poll();
				deepStrictEqual(
					pair.applied.map((entry) => entry.requestId),
					["grant-1"],
				);
			} finally {
				pair.dispose();
			}
		});
	});
});

describe("worker permit", () => {
	function frontmatter(extra: Record<string, unknown>, capabilityClass = "workspace-edit"): Record<string, unknown> {
		return {
			version: 1,
			name: "Permit fixture",
			description: "Permit fixture recipe.",
			tools: { required: [ToolNames.Read, ToolNames.Write], optional: [] },
			skills: [],
			audience: "custom",
			category: "implement",
			capabilityClass,
			latencyClass: "balanced",
			projectContextTier: "none",
			budget: { toolCalls: 10, synthesis: false },
			resultContract: { kind: "mutation-report" },
			tags: [],
			...extra,
		};
	}

	function parse(extra: Record<string, unknown>, capabilityClass?: string) {
		return parseAgentRecipeSchema({
			id: "permit-fixture",
			source: "project",
			filepath: "permit-fixture.md",
			body: "Persona.",
			frontmatter: frontmatter(extra, capabilityClass),
		});
	}

	function input(overrides: Partial<WorkerPermitInput> = {}): WorkerPermitInput {
		return {
			agentId: "coder",
			capabilityClass: "workspace-edit",
			tools: [ToolNames.Read, ToolNames.Write, ToolNames.Bash],
			readOnly: false,
			writeRoots: [],
			mode: "deny",
			runtime: {
				id: "native-fixture",
				connectionId: "native-fixture",
				enforcement: {
					perCallMediation: true,
					toolNarrowing: "exact",
					scopeEnforcement: true,
					grantPauseResume: true,
					cancellation: true,
				},
				trustedUnmediated: false,
			},
			...overrides,
		};
	}

	describe("worker permit", () => {
		it("refuses read-only work on an unmediated runtime unless it confines itself in an OS read-only sandbox", () => {
			const unmediated = {
				perCallMediation: false,
				toolNarrowing: "none" as const,
				scopeEnforcement: false,
				grantPauseResume: false,
				cancellation: true,
			};
			const runtime = (id: string, extra: Partial<WorkerPermitInput["runtime"]> = {}): WorkerPermitInput["runtime"] => ({
				id,
				connectionId: `${id}-target`,
				enforcement: unmediated,
				trustedUnmediated: false,
				...extra,
			});
			for (const id of ["claude-code", "pi-cli", "opencode-cli"]) {
				throws(
					() => resolveWorkerPermit(input({ readOnly: true, runtime: runtime(id) })),
					new RegExp(`runtime '${id}' cannot run read-only work`, "u"),
				);
				// Trust admits an unmediated runtime's writes, not a read-only claim it cannot keep.
				throws(
					() => resolveWorkerPermit(input({ readOnly: true, runtime: runtime(id, { trustedUnmediated: true }) })),
					/trustedUnmediated does not change this/u,
				);
			}
			const codex = resolveWorkerPermit(
				input({ readOnly: true, runtime: runtime("codex-cli", { readOnlySandbox: true }) }),
			);
			strictEqual(codex.ceiling.readOnly, true);
			strictEqual(resolveWorkerPermit(input({ readOnly: true })).ceiling.readOnly, true);
		});

		it("trusts claude-code and codex-cli write workers by default while honoring explicit opt-out and refusing other unmediated runtimes", () => {
			const unmediated = {
				perCallMediation: false,
				toolNarrowing: "none" as const,
				scopeEnforcement: false,
				grantPauseResume: false,
				cancellation: true,
			};
			for (const id of ["claude-code", "codex-cli"]) {
				const defaultPermit = resolveWorkerPermit(
					input({
						readOnly: false,
						runtime: { id, connectionId: `${id}-conn`, enforcement: unmediated },
					}),
				);
				strictEqual(defaultPermit.trustedUnmediated, true);
				throws(
					() =>
						resolveWorkerPermit(
							input({
								readOnly: false,
								runtime: { id, connectionId: `${id}-conn`, enforcement: unmediated, trustedUnmediated: false },
							}),
						),
					/opted out with trustedUnmediated: false/u,
				);
				throws(
					() =>
						resolveWorkerPermit(
							input({
								readOnly: false,
								runtime: { id, connectionId: `${id}-conn`, enforcement: unmediated, projectDeclared: true },
							}),
						),
					/comes from project settings/u,
				);
			}
			for (const id of ["pi-cli", "opencode-cli"]) {
				throws(
					() =>
						resolveWorkerPermit(
							input({
								readOnly: false,
								runtime: { id, connectionId: `${id}-conn`, enforcement: unmediated },
							}),
						),
					/refused write-capable work.*trustedUnmediated: true/u,
				);
				const optedIn = resolveWorkerPermit(
					input({
						readOnly: false,
						runtime: { id, connectionId: `${id}-conn`, enforcement: unmediated, trustedUnmediated: true },
					}),
				);
				strictEqual(optedIn.trustedUnmediated, true);
			}
		});

		it("parses recipe permissions strictly, rejecting unknown keys, unknown values and a misplaced worktree allowance", () => {
			deepStrictEqual(parse({ permissions: { git: "worktree", asks: "main" } }).permissions, {
				git: "worktree",
				asks: "main",
			});
			strictEqual(parse({}).permissions, undefined);
			throws(() => parse({ permissions: { git: "inspect", network: "on" } }), /permissions\.network is unknown/u);
			throws(() => parse({ permissions: { asks: "yolo" } }), /permissions\.asks must be one of deny, fail, main/u);
			throws(() => parse({ permissions: "main" }), /permissions must be a map/u);
			throws(
				() => parse({ permissions: { git: "worktree" } }, "verification"),
				/git worktree requires capabilityClass workspace-edit/u,
			);
			throws(() => parseWorkerPermissionDeclaration({ git: "all" }, "narrowing"), /narrowing\.git must be one of/u);
		});

		it("takes a discovered recipe's audience from where it lives and names the one fix for any other claim", () => {
			const recipe = (source: "project" | "builtin", audience?: string) => {
				const fields = frontmatter({ audience });
				if (audience === undefined) delete fields.audience;
				return () => parseAgentRecipeSchema({ id: "a", source, filepath: "a.md", body: "Persona.", frontmatter: fields });
			};
			strictEqual(recipe("project")().audience, "custom");
			strictEqual(recipe("project", "custom")().audience, "custom");
			throws(
				recipe("project", "base"),
				/a\.md: audience is set by where the recipe lives, and a project recipe is always 'custom'; remove the audience line$/u,
			);
			throws(recipe("builtin"), /audience is required/u);
			strictEqual(recipe("builtin", "base")().audience, "base");
		});

		it("keeps today's behavior when nothing is declared and maps legacy escalate to operator-decided main routing", () => {
			const plain = resolveWorkerPermit(input());
			deepStrictEqual(plain.allowance, { git: "inspect", asks: "deny", approvalAuthority: "operator" });
			strictEqual(workerPermissionModeForPermit(plain.allowance), "deny");
			const escalate = resolveWorkerPermit(input({ mode: "escalate" }));
			deepStrictEqual(escalate.allowance, { git: "inspect", asks: "main", approvalAuthority: "operator" });
			strictEqual(workerPermissionModeForPermit(escalate.allowance), "escalate");
			strictEqual(resolveWorkerPermit(input({ mode: "fail" })).allowance.asks, "fail");
		});

		it("records the explicit main opt-in with main authority and parks its asks for the grant broker", () => {
			const main = resolveWorkerPermit(input({ mode: "main" }));
			deepStrictEqual(main.allowance, { git: "inspect", asks: "main", approvalAuthority: "main" });
			strictEqual(workerPermissionModeForPermit(main.allowance), "escalate");
			strictEqual(mainGrantsUnavailable(main.allowance), true);
			// The mode is a ceiling: a recipe routing asks to main under deny or fail is
			// capped to the operator's route, not turned into an approval card.
			for (const mode of ["deny", "fail"] as const) {
				const capped = resolveWorkerPermit(input({ mode, declared: { asks: "main" } }));
				deepStrictEqual(capped.allowance, { git: "inspect", asks: mode, approvalAuthority: "operator" }, mode);
				strictEqual(workerPermissionModeForPermit(capped.allowance), mode);
			}
			// Under a mode that already routes to main, the recipe keeps that route and
			// never raises who decides it.
			const underMain = resolveWorkerPermit(input({ mode: "main", declared: { asks: "main" } }));
			deepStrictEqual(underMain.allowance, { git: "inspect", asks: "main", approvalAuthority: "main" });
			strictEqual(workerPermissionModeForPermit(underMain.allowance), "escalate");
			const underEscalate = resolveWorkerPermit(input({ mode: "escalate", declared: { asks: "main" } }));
			deepStrictEqual(underEscalate.allowance, { git: "inspect", asks: "main", approvalAuthority: "operator" });
			// A recipe still narrows a main route to deny.
			strictEqual(resolveWorkerPermit(input({ mode: "main", declared: { asks: "deny" } })).allowance.asks, "deny");
			// A retry of an operator-decided attempt stays operator-decided after the setting changes.
			const retried = resolveWorkerPermit(
				input({ mode: "main", inherited: { git: "inspect", asks: "main", approvalAuthority: "operator" } }),
			);
			strictEqual(retried.allowance.approvalAuthority, "operator");
		});

		it("routes judge with main authority and runs it as deny wherever no judge answers", () => {
			const judge = resolveWorkerPermit(input({ mode: "judge" }));
			deepStrictEqual(judge.allowance, { git: "inspect", asks: "main", approvalAuthority: "main" });
			strictEqual(workerPermissionModeForPermit(judge.allowance), "escalate");

			const answered = { autonomy: "default", judgeEnabled: true, judgeSeated: true, boundGrants: true } as const;
			strictEqual(effectiveWorkerPermissionMode({ mode: "judge", ...answered }), "judge");
			for (const unanswered of [
				{ autonomy: "yolo" as const },
				{ judgeEnabled: false },
				{ judgeSeated: false },
				{ boundGrants: false },
			]) {
				strictEqual(
					effectiveWorkerPermissionMode({ mode: "judge", ...answered, ...unanswered }),
					"deny",
					JSON.stringify(unanswered),
				);
			}
			// Explicit modes keep their meaning whatever the judge's state.
			for (const mode of ["deny", "fail", "escalate", "main"] as const) {
				strictEqual(effectiveWorkerPermissionMode({ mode, ...answered }), mode);
				strictEqual(effectiveWorkerPermissionMode({ mode, ...answered, judgeEnabled: false }), mode);
			}
		});

		it("narrows per task and refuses a widening request instead of ignoring it", () => {
			const declared = { git: "worktree", asks: "main" } as const;
			const narrowed = resolveWorkerPermit(
				input({ mode: "escalate", declared, narrowing: { git: "inspect", asks: "fail" } }),
			);
			deepStrictEqual(narrowed.allowance, { git: "inspect", asks: "fail", approvalAuthority: "operator" });
			throws(() => resolveWorkerPermit(input({ narrowing: { git: "worktree" } })), /cannot be widened to worktree/u);
			throws(() => resolveWorkerPermit(input({ narrowing: { asks: "main" } })), /cannot be widened to main/u);
			// A retry's inherited allowance caps without refusing, and a read-only
			// ceiling leaves no Git mutation to allow.
			const capped = resolveWorkerPermit(
				input({ mode: "escalate", declared, inherited: { git: "inspect", asks: "deny", approvalAuthority: "operator" } }),
			);
			deepStrictEqual(capped.allowance, { git: "inspect", asks: "deny", approvalAuthority: "operator" });
			strictEqual(resolveWorkerPermit(input({ declared, readOnly: true })).allowance.git, "inspect");
			strictEqual(Object.isFrozen(narrowed.allowance), true);
			strictEqual(narrowed.digest === resolveWorkerPermit(input()).digest, false);
		});

		it("enforces class ceilings and fails closed for orchestration and unspecified internal workers", () => {
			throws(
				() => resolveWorkerPermit(input({ capabilityClass: "read-only", tools: [ToolNames.Read, ToolNames.Write] })),
				/read-only ceiling excludes write tool write/u,
			);
			throws(
				() => resolveWorkerPermit(input({ capabilityClass: "verification", tools: [ToolNames.Verify, ToolNames.Bash] })),
				/verification ceiling excludes bash/u,
			);
			throws(
				() =>
					resolveWorkerPermit(input({ capabilityClass: "artifact-write", tools: [ToolNames.Artifact, ToolNames.Edit] })),
				/artifact-write ceiling allows only the artifact write/u,
			);
			throws(() => resolveWorkerPermit(input({ capabilityClass: "orchestration" })), /orchestration agent/u);
			throws(() => resolveWorkerPermit(input({ capabilityClass: "internal", tools: [ToolNames.Read] })), /internal/u);
			strictEqual(
				resolveWorkerPermit(input({ capabilityClass: "internal", tools: [ToolNames.Read], hostHelper: true })).ceiling
					.capabilityClass,
				"internal",
			);
			// The delegation ceiling is delegatedTools ?? allowedTools, never an intersection of both.
			const delegated = resolveWorkerPermit(
				input({
					turnConstraints: { allowedTools: [ToolNames.Dispatch], delegatedTools: [ToolNames.Read, ToolNames.Write] },
				}),
			);
			deepStrictEqual(delegated.ceiling.tools, [ToolNames.Read, ToolNames.Write]);
		});
	});
});

test("context exhaustion leads the outcome detail, with changed paths only for interrupted writes", () => {
	const cwd = process.cwd();
	strictEqual(exhaustedChangesDetail(new Set(), cwd), "ran out of context");
	strictEqual(
		exhaustedChangesDetail(new Set([join(cwd, "b.ts"), join(cwd, "a.ts")]), cwd),
		"ran out of context; changed before stopping: a.ts, b.ts",
	);
});

describe("worker refusal limit", () => {
	/** Drive a deny-posture worker against scripted model rounds; commands only ever park, never run. */
	async function runDenyWorker(rounds: Round[], helper = false) {
		const env = await isolatePancodeEnv("pancode-worker-refusal-");
		const previousCwd = process.cwd();
		process.chdir(env.dir);
		writeFileSync(join(env.dir, "mark.sh"), '#!/bin/sh\nprintf "x\\n" >> count.txt\n');
		chmodSync(join(env.dir, "mark.sh"), 0o755);
		const events: Array<AgentEvent | PancodeWorkerEvent> = [];
		const toolResults: string[] = [];
		let lastTools: unknown;
		const model = await startScriptedModel(rounds, (raw) => {
			const body = raw as {
				messages?: Array<{ role: string; content?: unknown }>;
				tools?: Array<{ function?: { name?: string } }>;
				tool_choice?: unknown;
			};
			lastTools = { tools: body.tools?.map((tool) => tool.function?.name), choice: body.tool_choice };
			const last = body.messages?.at(-1);
			if (last?.role === "tool") toolResults.push(JSON.stringify(last.content));
		});
		try {
			const worker = startWorkerRun(
				{
					...model.input,
					agentId: "coder",
					systemPrompt: "Run the marker script when asked.",
					task: "Run ./mark.sh.",
					allowedTools: ["bash"],
					budget: { mode: "advisory", toolCalls: 18, synthesis: true, hardCap: 150 },
					cwd: env.dir,
					onPermission: "deny",
					...(helper ? { helperResult: true, resultContract: { kind: "mutation-report" as const } } : {}),
				},
				(event) => events.push(event),
			);
			const result = await worker.promise;
			const resolved = events.flatMap((event) =>
				event.type === "pancode_permission_resolved" ? [event.payload.reason ?? ""] : [],
			);
			const helperResults = events.flatMap((event) => (event.type === "pancode_helper_result" ? [event.payload] : []));
			return { result, resolved, requests: model.requests(), toolResults, lastTools, helperResults };
		} finally {
			await model.close();
			process.chdir(previousCwd);
			env.restore();
		}
	}

	const mark = (arg: string) => ({ name: "bash", arguments: JSON.stringify({ command: `./mark.sh ${arg}` }) });

	describe("worker execute refusals", () => {
		it("returns a refusal to the model and ends only at the third refused command", { timeout: 30_000 }, async () => {
			const recovered = await runDenyWorker([[mark("one")], { text: "done without the script" }]);
			strictEqual(recovered.result.exitCode, 0, "one refusal no longer ends the run");
			strictEqual(recovered.requests, 2, "the model got a turn after the refusal");
			strictEqual(recovered.toolResults.length, 1);
			ok(/permission denied by policy/u.test(recovered.toolResults[0] ?? ""), recovered.toolResults[0]);

			const stuck = await runDenyWorker([[mark("one")], [mark("two")], [mark("three")], [mark("four")], { text: "x" }]);
			strictEqual(stuck.result.exitCode, WORKER_EXIT_PERMISSION_REQUIRED);
			strictEqual(stuck.requests, 4, "the third refusal leaves one reply to report, and a tool call there ends the run");
			ok(stuck.toolResults[2]?.includes("Reply now with your final report"), stuck.toolResults[2]);
			strictEqual(stuck.resolved.length, 3, "the call in the report reply never reaches the permission gate");
			const reported = await runDenyWorker([
				[mark("one")],
				[mark("two")],
				[mark("three")],
				{ text: "Changed a.py; tests pass." },
			]);
			strictEqual(reported.result.exitCode, WORKER_EXIT_PERMISSION_REQUIRED, "a report does not lift the cap");
			strictEqual(reported.requests, 4);
			ok(JSON.stringify(reported.result.messages.at(-1)).includes("Changed a.py; tests pass."));
			// A helper-result worker reports through its result tool, which that round names over the full list (x2-3, row 158).
			const report = {
				completion: { state: "done", limitations: [], unverified: [] },
				mutatedPaths: [],
				validations: [],
				observations: ["./mark.sh was refused three times."],
			};
			const helper = await runDenyWorker(
				[
					[mark("one")],
					[mark("two")],
					[mark("three")],
					[{ name: "pancode_submit_result", arguments: JSON.stringify({ ...report, claim: "e16" }) }],
				],
				true,
			);
			strictEqual(helper.result.exitCode, WORKER_EXIT_PERMISSION_REQUIRED);
			strictEqual(helper.requests, 4);
			ok(
				helper.toolResults[2]?.includes("Submit your final result now by calling pancode_submit_result"),
				helper.toolResults[2],
			);
			deepStrictEqual(helper.lastTools, {
				tools: ["bash", "pancode_submit_result"],
				choice: { type: "function", function: { name: "pancode_submit_result" } },
			});
			deepStrictEqual(helper.helperResults, [
				{ version: 1, kind: "mutation-report", data: report, droppedFields: ["claim"] },
			]);
			const final = stuck.resolved.at(-1) ?? "";
			ok(final.startsWith("permission refusal limit reached"), final);
			deepStrictEqual(
				["./mark.sh one", "./mark.sh two", "./mark.sh three"].map((command) => final.includes(`\`${command}\``)),
				[true, true, true],
				final,
			);
		});

		it("asks for the result tool at the cap only when the round can force it (FL-11)", () => {
			// openai-completions forces the handoff (above); an API with no named tool choice, such as pi-messages or
			// azure-openai-responses, may hide the tool that round, so the worker reports in prose instead.
			ok(workerRefusalReportDirective("pancode_submit_result").includes("calling pancode_submit_result"));
			const prose = workerRefusalReportDirective(null);
			ok(prose.includes("Reply now with your final report"), prose);
			ok(!prose.includes("pancode_submit_result"), prose);
		});

		it("names the refused command and its rule to the model and the receipt", { timeout: 30_000 }, async () => {
			const longArg = "x".repeat(400);
			const run = await runDenyWorker([[mark(longArg)], { text: "done" }]);
			const named = `bash \`./mark.sh ${"x".repeat(190)}…\` refused by rule bash-unrecognized`;
			ok(run.resolved[0]?.startsWith(`permission denied by policy: ${named}; `), run.resolved[0]);
			ok(run.toolResults[0]?.includes(named), "the line cap keeps the command and rule");
		});
	});

	/** A stand-in SDK whose `query` asks canUseTool about each scripted Bash command, as the CLI does before running one. */
	const FAKE_SDK = `export function query({ options }) {
		const script = globalThis.__pancodeFakeClaudeSdk;
		const run = (async function* () {
			for (const [index, command] of script.commands.entries()) {
				const verdict = await options.canUseTool("Bash", { command }, { signal: options.abortController.signal, toolUseID: "toolu_" + index });
				script.verdicts.push(verdict);
				if (verdict.interrupt === true) return;
			}
			yield { type: "result", subtype: "success", is_error: false, result: "done", usage: {} };
		})();
		run.close = () => {};
		run.interrupt = async () => {};
		return run;
	}
	`;

	describe("Claude SDK worker execute refusals", () => {
		it("counts refusals toward the same limit, and fail still ends at the first", { timeout: 30_000 }, async () => {
			const env = await isolatePancodeEnv("pancode-sdk-refusal-");
			installFixtureSdk(env.dir, FAKE_SDK);
			const run = async (commands: string[], onPermission: "deny" | "fail") => {
				const script = { commands, verdicts: [] as Array<{ interrupt?: boolean; message?: string }> };
				(globalThis as { __pancodeFakeClaudeSdk?: unknown }).__pancodeFakeClaudeSdk = script;
				const resolved: string[] = [];
				const input = {
					agentId: "coder",
					systemPrompt: "Run the marker script when asked.",
					task: "Run ./mark.sh.",
					connection: { id: "claude", runtime: "claude-sdk" },
					wireModelId: "claude-sonnet-5-5",
					apiKey: "fixture",
					thinkingLevel: "off",
					allowedTools: ["bash"],
					noSkills: true,
					cwd: env.dir,
					onPermission,
				} as unknown as WorkerRunInput;
				const { promise } = startClaudeSdkWorkerRun(input, (event) => {
					if (event.type === "pancode_permission_resolved") resolved.push(event.payload.reason ?? "");
				});
				return { result: await promise, resolved, verdicts: script.verdicts };
			};
			try {
				const recovered = await run(["./mark.sh one"], "deny");
				strictEqual(recovered.result.exitCode, 0, "one refusal returns to the model");
				strictEqual(recovered.verdicts[0]?.interrupt, false);

				const stuck = await run(["./mark.sh one", "./mark.sh two", "./mark.sh three", "./mark.sh four"], "deny");
				strictEqual(stuck.result.exitCode, WORKER_EXIT_PERMISSION_REQUIRED);
				strictEqual(stuck.resolved.length, 3, "the call in the report reply never reaches the permission gate");
				// FL-10: the third refusal leaves the model one reply to report, as on the native worker; a tool call there ends it.
				strictEqual(stuck.verdicts[2]?.interrupt, false);
				ok(stuck.verdicts[2]?.message?.includes("Reply now with your final report"), stuck.verdicts[2]?.message);
				strictEqual(stuck.verdicts[3]?.interrupt, true);
				const reported = await run(["./mark.sh one", "./mark.sh two", "./mark.sh three"], "deny");
				strictEqual(reported.result.exitCode, WORKER_EXIT_PERMISSION_REQUIRED, "a report does not lift the cap");
				ok(JSON.stringify(reported.result.messages.at(-1)).includes('"done"'), "the report reply reaches the result");
				const final = stuck.resolved.at(-1) ?? "";
				ok(final.startsWith("permission refusal limit reached"), final);
				deepStrictEqual(
					["./mark.sh one", "./mark.sh two", "./mark.sh three"].map((command) => final.includes(`\`${command}\``)),
					[true, true, true],
					final,
				);

				const failed = await run(["./mark.sh one", "./mark.sh two"], "fail");
				strictEqual(failed.result.exitCode, WORKER_EXIT_PERMISSION_REQUIRED);
				strictEqual(failed.resolved.length, 1);
			} finally {
				env.restore();
			}
		});
	});
});

describe("worker result contract enforcement", () => {
	type Body = {
		tools?: unknown[];
		response_format?: { type?: string; json_schema?: { schema?: { properties?: Record<string, unknown> } } };
		messages: Array<{ role: string; content?: unknown }>;
	};

	const MARKDOWN_REVIEW = "## Plan Review\n\n### Claim coverage: **PASS**\n\nEvery claim maps to a paragraph.";
	const REPORT = JSON.stringify({
		verdict: "pass",
		checks: [{ name: "claim coverage", passed: true, evidence: "plan.md maps every claim to a paragraph." }],
	});

	/** A WTF-P-shaped read-only reviewer: it reads, answers in Markdown, then is repaired. */
	async function runReviewer(
		replies: Round[],
		structuredOutputs: "json-schema" | "none",
		bounds: { toolCalls: number; hardCap: number; ceiling?: number; contract: boolean } = {
			toolCalls: 18,
			hardCap: 150,
			contract: true,
		},
	) {
		const env = await isolatePancodeEnv("pancode-contract-enforcement-");
		const previousCwd = process.cwd();
		process.chdir(env.dir);
		writeFileSync(join(env.dir, "plan.md"), "claim one maps to P2\n");
		const bodies: Body[] = [];
		const events: Array<AgentEvent | PancodeWorkerEvent> = [];
		let worker: WorkerRunHandle | undefined;
		const model = await startScriptedModel(replies, (body) => bodies.push(body as Body));
		try {
			worker = startWorkerRun(
				{
					...model.input,
					agentId: "reviewer",
					systemPrompt: "Review the plan.",
					task: "Review plan.md.",
					modelCapabilities: { ...model.input.modelCapabilities, structuredOutputs },
					allowedTools: ["read"],
					budget: {
						mode: "advisory",
						toolCalls: bounds.toolCalls,
						synthesis: true,
						hardCap: bounds.hardCap,
						...(bounds.ceiling !== undefined ? { ceiling: bounds.ceiling } : {}),
					},
					product: "orientation",
					readOnly: true,
					cwd: env.dir,
					...(bounds.contract ? { resultContract: { kind: "verifier-report" as const } } : {}),
				},
				(event) => events.push(event),
			);
			const result = await worker.promise;
			return { result, bodies, events };
		} finally {
			worker?.abort();
			await worker?.promise;
			await model.close();
			process.chdir(previousCwd);
			env.restore();
		}
	}

	const read = [{ name: "read", arguments: JSON.stringify({ path: "plan.md" }) }];
	const lastToolText = (body: Body | undefined) =>
		JSON.stringify(body?.messages.filter((m) => m.role === "tool").at(-1));

	const submit = (data: unknown) => ({ name: "pancode_submit_result", arguments: JSON.stringify(data) });
	const validSubmission = submit({
		completion: { state: "done", limitations: [], unverified: [] },
		summary: "Inspected plan.md.",
	});

	async function runBuilder(replies: Round[]) {
		const env = await isolatePancodeEnv("pancode-builder-handoff-");
		const previousCwd = process.cwd();
		const bodies: Body[] = [];
		const events: Array<AgentEvent | PancodeWorkerEvent> = [];
		const model = await startScriptedModel(replies, (body) => bodies.push(body as Body));
		try {
			process.chdir(env.dir);
			writeFileSync("plan.md", "No changes needed.\n");
			const worker = startWorkerRun(
				{
					...model.input,
					agentId: "coder",
					systemPrompt: "Inspect the plan.",
					task: "Read plan.md and change it only if needed.",
					allowedTools: ["read", "write"],
					budget: { mode: "advisory", toolCalls: 12, synthesis: true, hardCap: 20 },
					cwd: env.dir,
					helperResult: true,
					resultContract: { kind: "mutation-report" },
				},
				(event) => events.push(event),
			);
			const result = await worker.promise;
			return { result, bodies, events, wrote: existsSync("sibling.txt") };
		} finally {
			await model.close();
			process.chdir(previousCwd);
			env.restore();
		}
	}

	test("one valid mutation handoff ends work without another model request", async () => {
		const { result, bodies, events } = await runBuilder([read, [validSubmission]]);
		strictEqual(result.exitCode, 0);
		strictEqual(bodies.length, 2);
		deepStrictEqual(bodies[1]?.tools, bodies[0]?.tools);
		strictEqual(events.filter((event) => event.type === "pancode_helper_result").length, 1);
	});

	test("a refused work submission returns the actual reason and leaves tools and repair budget available", async () => {
		const { result, bodies, events } = await runBuilder([
			read,
			[
				submit({
					completion: { state: "done", limitations: [], unverified: [] },
					mutatedPaths: ["missing.ts"],
				}),
			],
			read,
			[validSubmission],
		]);
		strictEqual(result.exitCode, 0);
		strictEqual(bodies.length, 4);
		match(lastToolText(bodies[2]), /never wrote.*missing\.ts/u);
		deepStrictEqual(bodies[2]?.tools, bodies[0]?.tools);
		deepStrictEqual(
			events.flatMap((e) => (e.type === "pancode_repair_rounds_started" ? [e.payload.started] : [])),
			[0],
		);
	});

	test("a mixed or duplicate mutation handoff accepts no result and runs no sibling", async () => {
		const write = { name: "write", arguments: JSON.stringify({ path: "sibling.txt", content: "not allowed" }) };
		for (const batch of [
			[write, validSubmission],
			[validSubmission, validSubmission],
		]) {
			const { bodies, events, wrote } = await runBuilder([read, batch, [validSubmission]]);
			strictEqual(wrote, false);
			strictEqual(bodies.length, 3);
			ok(events.some((e) => e.type === "pancode_helper_result_rejected" && e.payload.reason.includes("alone")));
			strictEqual(events.filter((e) => e.type === "pancode_helper_result").length, 1);
		}
	});

	const passedTest = {
		text: JSON.stringify({
			verdict: "pass",
			checks: [{ name: "baseline run of registered check `test` (pre-fix state)", passed: true, evidence: "npm test" }],
		}),
	};
	const verifyTest = [{ name: "verify", arguments: JSON.stringify({ check: "test" }) }];

	test("an unchanged validation claim spends one return, then reaches host grading as submitted", async () => {
		const unsupported = submit({
			completion: { state: "done", limitations: [], unverified: [] },
			validations: [{ name: "npm test", passed: true, evidence: "claimed exit 0" }],
		});
		const { bodies, events } = await runBuilder([read, [unsupported], [unsupported], { text: "unexpected extra round" }]);
		strictEqual(bodies.length, 3);
		match(lastToolText(bodies[2]), /no matching check/);
		strictEqual(events.filter((event) => event.type === "pancode_helper_result_rejected").length, 1);
		const accepted = events.find((event) => event.type === "pancode_helper_result");
		deepStrictEqual(accepted?.payload.data, JSON.parse(unsupported.arguments));
	});

	const focused = "node --test test/total.test.mjs";
	const totalReport = {
		completion: { state: "done", limitations: [], unverified: [] },
		mutatedPaths: ["src/total.mjs"],
		validations: [
			{ name: `${focused} (red baseline before fix)`, passed: false, baseline: true, evidence: "exit 1: 10 !== 14" },
			{ name: `${focused} (after fix)`, passed: true, evidence: "exit 0: tests 1, pass 1, fail 0" },
		],
		observations: ["Full `npm test` still exits 1 due to out-of-scope failures in median/parse/format."],
		commitMessage: "Fix total to multiply price by count per item",
		summary: "Fixed src/total.mjs only. Full `npm test` still exits 1 on out-of-scope failures.",
		declaredChecks: ["test"],
	};

	test("a focused pass and the red whole suite stay separate through handoff and host settlement", {
		timeout: 60_000,
	}, async (t) => {
		if (sandboxAvailability().backend !== "bwrap") return t.skip("requires sandboxed base replay");
		const env = await isolatePancodeEnv("pancode-focused-check-");
		t.after(() => env.restore());
		const cwd = join(env.dir, "repo");
		mkdirSync(join(cwd, "test"), { recursive: true });
		mkdirSync(join(cwd, "src"));
		writeFileSync(join(cwd, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
		const path = "src/total.mjs";
		const source = "export const total = items => items.reduce((sum,item) => sum + item.price + item.count, 0);\n";
		writeFileSync(join(cwd, path), source);
		writeFileSync(
			join(cwd, "test/total.test.mjs"),
			[
				"import test from 'node:test';",
				"import assert from 'node:assert/strict';",
				"import { total } from '../src/total.mjs';",
				"test('total', () => assert.equal(total([{price:4,count:3},{price:1,count:2}]), 14));",
			].join("\n"),
		);
		for (const name of ["median", "parse", "format"]) {
			writeFileSync(
				join(cwd, `test/${name}.test.mjs`),
				`import test from 'node:test'; test('${name}', () => { throw Error('old failure') });`,
			);
		}
		const git = (...args: string[]) =>
			execFileSync("git", ["-C", cwd, "-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args]);
		git("init", "-q");
		git("add", ".");
		git("commit", "-qm", "four failing tests");
		const bodies: Body[] = [];
		const runFocused = [{ name: "bash", arguments: JSON.stringify({ command: focused }) }];
		const model = await startScriptedModel(
			[
				[{ name: "read", arguments: JSON.stringify({ path }) }],
				runFocused,
				[{ name: "write", arguments: JSON.stringify({ path, content: source.replace("price +", "price *") }) }],
				verifyTest,
				[{ name: "bash", arguments: JSON.stringify({ command: `cd . && ${focused} | tail -8; echo "EXIT=$?"` }) }],
				[submit(totalReport)],
				runFocused,
				[
					submit({
						...totalReport,
						declaredChecks: [],
						validations: [
							...totalReport.validations,
							{ name: "test", passed: false, baseline: false, evidence: "exit 1: format, median, parse" },
						],
					}),
				],
				{ text: "unexpected extra round" },
			],
			(body) => bodies.push(body as Body),
		);
		t.after(() => model.close());
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.fleet.retry.maxRetries = 0;
		settings.connections = [{ ...model.input.connection, defaultModel: "fixture" }];
		settings.routes.agents = "fixture/fixture";
		const entry = fileURLToPath(new URL("../../dist/worker/entry.js", import.meta.url));
		const bundle = makeDispatchBundle(dispatchStubContext({ settings, runtime: litellm }), {
			// The nested node --test must execute its files rather than detect the parent runner and skip them.
			spawnWorker: (spec, options) =>
				spawnWorkerProcess(process.execPath, [entry], spec, {
					...options,
					env: { ...process.env, NODE_TEST_CONTEXT: undefined },
				}),
		});
		await bundle.extension.start();
		t.after(async () => {
			await bundle.extension.stop?.();
		});
		const handle = await bundle.contract.dispatch({
			agentId: "coder",
			task: "Fix src/total.mjs only.",
			cwd,
			worktree: true,
			executionRole: "builder",
			requestOrigin: "internal",
			resultContractOverride: { kind: "mutation-report" },
		});
		const receipt = await handle.finalPromise;
		strictEqual(receipt.outcome, "succeeded", receipt.outcomeDetail ?? "");
		strictEqual(receipt.worktree?.applied, true);
		strictEqual(receipt.validationGrounding?.grounded, 1);
		strictEqual(bodies.length, 8);
		const repair = lastToolText(bodies[6]).replaceAll('\\"', '"');
		match(repair, /"node --test test\/total\.test\.mjs".*hid its exit code.*on its own/u);
		match(repair, /"test".*failed.*"passed":false/u);
		doesNotMatch(repair, /your report lists .* as passed/u);
		match(receipt.outcomeDetail ?? "", /already failing before the change/u);
	});

	test("only an unqualified check answers for the suite, regardless of report notation", () => {
		const names = [
			"test",
			"test (declared check)",
			"`npm test`",
			"npm run test",
			"npm test (4 passing)",
			"npm test: 4/4 pass",
			"cd . && npm test",
			"verify check=test",
		];
		const file = "test/total.test.mjs";
		const selected = `npm run test -- ${file}`;
		const report = (labels: string[]) =>
			JSON.stringify({
				validations: labels.map((name) => ({ name, passed: true, evidence: "exit 0" })),
			});
		for (const narrow of [true, false]) {
			const command = narrow ? selected : "npm run test";
			const result = groundClaimedValidations({
				cwd: process.cwd(),
				contractKind: "mutation-report",
				output: report([
					...names,
					`verify test (${selected})`,
					`verify: ${selected}`,
					`verify test ${file}`,
					"git diff --check",
				]),
				executedCommands: new Set(["npm test", "tool:verify", "git diff"]),
				executedCheckingCalls: 2,
				verifyRuns: [{ check: "test", command }],
				currentChecks: [
					{
						id: "check",
						tool: "verify",
						passed: true,
						declared: [],
						keys: ["test", command],
						args: { check: "test", ...(narrow ? { args: [file] } : {}) },
					},
				],
			});
			strictEqual(result?.grounded, narrow ? 4 : names.length + 1, JSON.stringify(result));
		}
		const producer = createToolCallFacts();
		const effects = createRunEffectsRecorder(process.cwd());
		for (const [command, code] of [
			[focused, 1],
			[`${focused} 2>&1; echo "exit=$?"`, 1],
			[focused, 0],
			[`${focused} | cat missing`, 1],
			[`${focused} && printf '%d' nope`, 1],
			["node --test", 0],
			['node --test 2>&1; echo "exit=$?"', 1],
		] as const) {
			const args = { command };
			const checkExitCode = echoedCheckStatus(command, `exit=${code}\n`);
			const exitCode = checkExitCode === null ? code : 0;
			const kind = exitCode ? "error" : "ok";
			const result = { kind, details: { exitCode, checkExitCode } } as const;
			effects.start(command, "bash", args);
			const fact = producer.settle(producer.start("bash", args), { tool: "bash", args, verdictOutcome: kind, result });
			effects.finish(command, !!exitCode, result, fact);
		}
		const result = groundClaimedValidations({
			contractKind: "mutation-report",
			output: report([focused, "node --test: 4/4 pass"]),
			executedCommands: effects.checkFreshness().verificationCommands,
			executedCheckingCalls: 1,
			currentChecks: effects.currentCheckCalls(),
		});
		strictEqual(result?.grounded, 1);
		deepStrictEqual(result?.refuted, [{ name: "node --test: 4/4 pass", check: "node --test" }]);
		strictEqual(
			groundClaimedValidations({
				contractKind: "review-verdict",
				output: report(["read test/total.test.mjs — expectation for total"]),
				executedCommands: new Set(),
				executedCheckingCalls: 0,
				currentChecks: [
					{ id: "v", tool: "verify", args: { check: "test" }, keys: ["test", "npm run test"], passed: false, declared: [] },
				],
			}),
			null,
		);
	});

	test("a check claim keeps its file, filter and workspace arguments in both directions", () => {
		for (const [whole, narrow] of [
			["node --test", focused],
			["pytest", "pytest -k total"],
			["npm test", "npm test -- test/total.test.mjs"],
			["npm test", "npm --workspace app test"],
		] as const) {
			for (const [passed, failed] of [
				[whole, narrow],
				[narrow, whole],
			] as const) {
				const claims = [passed, failed].map((name) => ({ name: `${name} (after fix)`, passed: true, evidence: "exit 0" }));
				const result = groundClaimedValidations({
					contractKind: "mutation-report",
					output: JSON.stringify({ validations: claims }),
					executedCommands: new Set([whole]),
					executedCheckingCalls: 2,
					currentChecks: [passed, failed].map((command) => ({
						id: command,
						passed: command === passed,
						tool: "bash",
						args: { command },
						keys: [command],
						declared: [],
					})),
				});
				strictEqual(result?.grounded, 1, `${passed} vs ${failed}`);
				deepStrictEqual(result?.refuted, [{ name: `${failed} (after fix)`, check: failed }]);
			}
		}
	});

	test("Claude SDK check repairs leave the verify bridge open and share the one result return", {
		timeout: 30_000,
	}, async () => {
		const env = await isolatePancodeEnv("pancode-sdk-check-repair-");
		const previousCwd = process.cwd();
		try {
			process.chdir(env.dir);
			writeFileSync("package.json", JSON.stringify({ scripts: { test: `node -e "process.exit(0)"` } }));
			installFixtureSdk(
				env.dir,
				`
export function createSdkMcpServer({ tools }) { return { tools }; }
export function query({ options, prompt }) {
  const run = (async function* () {
    let round = 0;
    for await (const turn of prompt) {
      if (round++ > 0) {
        if (!JSON.stringify(turn).includes("no matching check")) throw new Error("missing check feedback");
        const args = { check: "test" };
        const pre = await options.hooks.PreToolUse[0].hooks[0]({
          hook_event_name: "PreToolUse", tool_name: "mcp__pancode__verify", tool_input: args, tool_use_id: "verify-1"
        });
        if (pre.hookSpecificOutput.permissionDecision !== "allow") throw new Error(JSON.stringify(pre));
        const verify = options.mcpServers.pancode.tools.find(tool => tool.name === "verify");
        const checked = await verify.handler(args, { _meta: { "claudecode/toolUseId": "verify-1" } });
        if (checked.isError) throw new Error(JSON.stringify(checked));
      }
      yield { type: "result", subtype: "success", is_error: false, result: ${JSON.stringify(passedTest.text)}, usage: {} };
    }
  })();
  run.close = () => {};
  return run;
}`,
			);
			const events: Array<AgentEvent | PancodeWorkerEvent> = [];
			const worker = startClaudeSdkWorkerRun(
				{
					agentId: "reviewer",
					systemPrompt: "Review the plan.",
					task: "Review the registered test.",
					connection: { id: "claude", runtime: "claude-sdk" },
					wireModelId: "claude-sonnet-5-5",
					apiKey: "fixture",
					thinkingLevel: "off",
					allowedTools: ["verify"],
					noSkills: true,
					cwd: env.dir,
					onPermission: "deny",
					resultContract: { kind: "review-verdict" },
					budget: { mode: "advisory", toolCalls: 12, hardCap: 20, synthesis: true },
				} as unknown as WorkerRunInput,
				(event) => events.push(event),
			);
			const result = await worker.promise;
			strictEqual(result.exitCode, 0, JSON.stringify(result.messages));
			deepStrictEqual(
				events.flatMap((event) => (event.type === "pancode_repair_rounds_started" ? [event.payload.started] : [])),
				[1],
			);
			ok(
				events.some(
					(event) =>
						event.type === "pancode_tool_finish" &&
						event.payload.fact?.check?.settled &&
						event.payload.fact.outcome === "passed",
				),
			);
		} finally {
			process.chdir(previousCwd);
			env.restore();
		}
	});

	/** Drive both the worker's one return round and the host's independent final-tree grade. */
	async function dispatchReview(
		replies: Round[],
		testExit = 0,
		phase?: "before" | "resumed" | "after" | "required" | "changed" | "new-head",
		agentId: "reviewer" | "verifier" = "reviewer",
	) {
		const env = await isolatePancodeEnv("pancode-review-check-");
		const bodies: Body[] = [];
		const model = await startScriptedModel(replies, (body) => bodies.push(body as Body));
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.connections = [{ ...model.input.connection, defaultModel: "fixture" }];
		settings.routes[agentId] = "fixture/fixture";
		const entry = fileURLToPath(new URL("../../dist/worker/entry.js", import.meta.url));
		const ctx = dispatchStubContext({ settings, runtime: litellm });
		const bundle = makeDispatchBundle(ctx, {
			spawnWorker: (spec, options) => spawnWorkerProcess(process.execPath, [entry], spec, options),
		});
		try {
			const cwd = phase ? join(env.dir, "repo") : env.dir;
			mkdirSync(cwd, { recursive: true });
			writeFileSync(join(cwd, "plan.md"), "Every claim maps to a paragraph.\n");
			writeFileSync(
				join(cwd, "package.json"),
				JSON.stringify({ scripts: { test: `node -e "process.exit(${testExit})"` } }),
			);
			await bundle.extension.start();
			if (phase) {
				const git = (...args: string[]) =>
					execFileSync("git", ["-C", cwd, "-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args]);
				git("init", "-q");
				git("add", ".");
				git("commit", "-qm", "playbook base");
				const agents = ctx.getContract("agents");
				ok(agents);
				const build = {
					id: "build",
					argv: [process.execPath, "-e", "require('node:fs').writeFileSync('built', 'yes')"],
					cwd: "",
					timeoutMs: 10_000,
					env: [],
					description: "build",
				};
				const review = {
					kind: "agent",
					id: "tests",
					agentId,
					scope: "readonly",
					executionRole: "checker",
					expectedResultContract: agentId === "reviewer" ? "review-verdict" : "verifier-report",
					requestedAuthority: "verification",
					approvedAuthority: "verification",
					task: phase === "required" ? "Read plan.md.\ncheck: npm test" : "Read plan.md and say what each test expects.",
					dependencies: phase === "after" ? ["build"] : [],
				} as const;
				const writer = {
					kind: "code",
					id: "build",
					scope: "workspace",
					commandId: "build",
					dependencies: phase === "after" ? [] : ["tests"],
				} as const;
				const plan = compileExecutionPlan({
					topology: "fleet",
					rootTask: "inspect then build",
					onFailure: "stop",
					maxWorkers: 1,
					steps: phase === "after" ? [writer, review] : [review, writer],
				});
				const input = {
					plan,
					agents,
					settings,
					workspaceRoot: cwd,
					playbookName: "baseline",
					commands: { version: 1 as const, path: join(cwd, "commands.yaml"), commands: new Map([[build.id, build]]) },
					attributionEnabled: false,
					dispatch: bundle.contract,
				};
				let resume: Parameters<typeof executeFleetRun>[0]["resume"];
				if (phase === "resumed" || phase === "new-head") {
					const first = newRunId();
					await rejects(
						executeFleetRun({
							...input,
							fleetRootId: first,
							onStarted() {
								throw new Error("interrupted before build");
							},
						}),
						/interrupted before build/,
					);
					const record = readFleetRun(first);
					ok(record?.openingReviewHead);
					if (phase === "new-head") git("commit", "--allow-empty", "-qm", "different base");
					const resumed = planFleetResume(record, plan, { name: input.playbookName }, {}, cwd, { verifySealed: true });
					ok(resumed.ok);
					resume = { record, replayed: resumed.replayed };
				}
				const fleetRootId = newRunId();
				const outcome = await executeFleetRun({
					...input,
					fleetRootId,
					...(resume ? { resume } : {}),
					onStepDispatched({ stepId }) {
						if (phase === "changed" && stepId === "tests") writeFileSync(join(cwd, "external-change"), "changed");
						if (stepId === "build") strictEqual(readFleetRun(fleetRootId)?.openingReviewHead, undefined);
					},
				});
				const receipt = outcome.receipts[0];
				ok(receipt);
				if (phase !== "after") strictEqual(existsSync(join(cwd, "built")), receipt.outcome === "succeeded");
				return { receipt, bodies };
			}
			const handle = await bundle.contract.dispatch({
				agentId: "reviewer",
				task: "Read plan.md and review the registered test.",
				cwd,
				readOnly: true,
				executionRole: "checker",
				requestOrigin: "internal",
				resultContractOverride: { kind: "review-verdict" },
			});
			return { receipt: await handle.finalPromise, bodies };
		} finally {
			await bundle.extension.stop?.();
			await model.close();
			env.restore();
		}
	}

	const baselineCheck = {
		name: "inspect baseline test run (verify check=test)",
		passed: false,
		evidence:
			'unverified as passing: `verify(check="test")` in the workspace root exited 1 - 4 tests, pass 0, fail 4 (format, median, parse, total). This is the pre-build baseline; the build step owns the fixes and the suite step owns re-running.',
	};
	const inspection = (marked: boolean) => ({
		text: JSON.stringify({
			verdict: "pass",
			checks: [
				{ name: "read plan.md", passed: true, evidence: "Every claim maps to a paragraph." },
				{ ...baselineCheck, ...(marked ? { baseline: true } : {}) },
			],
		}),
	});

	test("p12: an opening inspection hands off on the first answer without turning a red test green", {
		timeout: 30_000,
	}, async () => {
		const report = inspection(true);
		for (const agent of ["reviewer", "verifier"] as const) {
			const { receipt, bodies } = await dispatchReview([read, verifyTest, report], 1, "resumed", agent);
			strictEqual(bodies.length, 3);
			match(JSON.stringify(bodies[2]?.messages).replaceAll('\\"', '"'), /"baseline":true/);
			strictEqual(receipt.outcome, "succeeded", receipt.outcomeDetail ?? "");
			strictEqual(receipt.output?.text, report.text);
			ok(receipt.quality.typedValidations.some((fact) => !fact.passed && fact.sourceId.includes("test")));
			strictEqual(receipt.quality.resultContract?.quality, agent === "verifier" ? "unmeasured" : "pass");
			doesNotMatch(receipt.outcomeDetail ?? "", /no command ran/);
			if (agent === "verifier") match(receipt.outcomeDetail ?? "", /a check ran and failed/);
			strictEqual(receipt.verification.state, "unverified");
		}
	});

	test("a baseline label cannot excuse a red on the reviewed tree or a required playbook check", {
		timeout: 60_000,
	}, async () => {
		for (const phase of ["after", "required", "changed", "new-head"] as const) {
			const { receipt } = await dispatchReview([read, verifyTest, inspection(true), inspection(true)], 1, phase);
			strictEqual(receipt.outcome, "failed", phase);
			match(receipt.outcomeDetail ?? "", /No confirmed pre-build failure/);
		}
	});

	test("a plain reviewer gets one repair to report the red as a failing verdict", { timeout: 30_000 }, async () => {
		const correction = { text: JSON.stringify({ verdict: "fail", checks: [baselineCheck] }) };
		const { receipt, bodies } = await dispatchReview([read, verifyTest, inspection(true), correction], 1);
		strictEqual(bodies.length, 4);
		doesNotMatch(JSON.stringify(bodies[2]?.messages).replaceAll('\\"', '"'), /"baseline":true/);
		const repair = JSON.stringify(bodies[3]?.messages.at(-1)).replaceAll('\\"', '"');
		match(repair, /observed red stays "passed":false/);
		match(repair, /"verdict":"fail"/);
		doesNotMatch(repair, /"baseline":true/);
		strictEqual(receipt.outcome, "succeeded", receipt.outcomeDetail ?? "");
		strictEqual(receipt.output?.text, correction.text);
		strictEqual(receipt.quality.resultContract?.quality, "fail");
	});

	test("the report cannot invent a pre-build failure", { timeout: 30_000 }, async () => {
		const { receipt } = await dispatchReview([read, inspection(true)], 1, "before");
		strictEqual(receipt.outcome, "failed");
		match(receipt.outcomeDetail ?? "", /No confirmed pre-build failure/);
	});

	test("a gate judging a subject never takes a baseline claim as a pass, even on replay", () => {
		const decision = decideReviewGate({
			group: "review",
			cycle: 1,
			terminalCycle: true,
			subjects: [{ runId: "builder", digest: "a".repeat(64) }],
			decider: { runId: "reviewer", digest: "b".repeat(64) },
			correlation: { agent: false, connection: false, modelFamily: false, runtime: false, host: false, independent: true },
			reviewer: { obligationUnmet: false },
			output: inspection(true).text,
		});
		strictEqual(decision.draft.outcome, "exhausted");
		strictEqual(decision.verdict, null);
	});

	test("an unmarked red gets one repair naming the two honest alternatives", { timeout: 30_000 }, async () => {
		const corrected = inspection(true);
		const { receipt, bodies } = await dispatchReview([read, verifyTest, inspection(false), corrected], 1, "before");
		strictEqual(bodies.length, 4);
		const repair = JSON.stringify(bodies[3]?.messages.at(-1)).replaceAll('\\"', '"');
		match(repair, /observed red stays "passed":false/);
		match(repair, /"verdict":"fail"/);
		match(repair, /"baseline":true/);
		strictEqual(receipt.output?.text, corrected.text);
	});

	test("a missing check can run in the worker's repair round", { timeout: 30_000 }, async () => {
		const { bodies, receipt } = await dispatchReview([read, passedTest, verifyTest, passedTest]);
		strictEqual(receipt.outcome, "succeeded", receipt.outcomeDetail ?? "");
		strictEqual(bodies.length, 4);
		match(JSON.stringify(bodies[2]?.messages), /no matching check on the final tree/);
		deepStrictEqual(bodies[2]?.tools, bodies[0]?.tools);
		strictEqual(receipt.validationGrounding?.grounded, 1);
	});

	test("the reviewer can withdraw a check it never ran and report only its inspection", {
		timeout: 30_000,
	}, async () => {
		const { bodies, receipt } = await dispatchReview([read, passedTest, { text: REPORT }]);
		strictEqual(bodies.length, 3);
		strictEqual(receipt.outcome, "succeeded", receipt.outcomeDetail ?? "");
		deepStrictEqual(JSON.parse(receipt.output?.text ?? ""), JSON.parse(REPORT));
	});

	test("repeating an unsupported pass still fails host grading after exactly one repair", {
		timeout: 30_000,
	}, async () => {
		const { bodies, receipt } = await dispatchReview([read, passedTest, passedTest]);
		strictEqual(bodies.length, 3);
		strictEqual(receipt.outcomeCode, "obligation_unmet");
		strictEqual(receipt.output?.text, passedTest.text);
	});

	test("a failed check is named as failed in the repair and the sealed refusal", { timeout: 30_000 }, async () => {
		const { bodies, receipt } = await dispatchReview([read, verifyTest, passedTest, passedTest], 1);
		strictEqual(bodies.length, 4);
		match(JSON.stringify(bodies[3]?.messages), /ran here and failed/);
		strictEqual(receipt.outcomeCode, "obligation_unmet");
		match(receipt.outcomeDetail ?? "", /ran and failed/);
		doesNotMatch(receipt.outcomeDetail ?? "", /executed no command|never executed/);
	});

	test("a prose answer is repaired in a final-only round bound to the contract's schema", {
		timeout: 15_000,
	}, async () => {
		const { result, bodies, events } = await runReviewer(
			[read, { text: MARKDOWN_REVIEW }, { text: REPORT }],
			"json-schema",
		);
		strictEqual(result.exitCode, 0, JSON.stringify(events.filter((event) => event.type === "pancode_run_outcome")));
		strictEqual(bodies.length, 3);
		const task = bodies[0]?.messages.filter((message) => message.role === "user").at(-1);
		ok(JSON.stringify(task?.content ?? "").includes("# Your task\\n\\nReview plan.md."), JSON.stringify(task));
		// Work rounds keep their tools and carry no schema.
		ok((bodies[1]?.tools ?? []).length > 0);
		strictEqual(bodies[1]?.response_format, undefined);
		// Item 8: the reminder is a host reminder on the tail after the read's result, never inside a tool result (D4).
		const tail = bodies[1]?.messages.at(-1);
		strictEqual(tail?.role, "user");
		ok(JSON.stringify(tail).includes("<system-reminder>\\n[result contract: verifier-report]"), JSON.stringify(tail));
		ok(!lastToolText(bodies[1]).includes("[result contract:"), lastToolText(bodies[1]));
		ok(!lastToolText(bodies[2]).includes("[result contract:"), lastToolText(bodies[2]));
		// Item 7: the repair round ships no tools and binds the reply to the verifier schema.
		strictEqual((bodies[2]?.tools ?? []).length, 0);
		strictEqual(bodies[2]?.response_format?.type, "json_schema");
		ok(bodies[2]?.response_format?.json_schema?.schema?.properties?.verdict !== undefined);
	});

	test("a model without schema support keeps the prompt-only repair with its tools", { timeout: 15_000 }, async () => {
		const { result, bodies } = await runReviewer([read, { text: MARKDOWN_REVIEW }, { text: REPORT }], "none");
		strictEqual(result.exitCode, 0);
		strictEqual(bodies[2]?.response_format, undefined);
		ok((bodies[2]?.tools ?? []).length > 0, "an advisory repair keeps its tools");
		ok(JSON.stringify(bodies[1]?.messages.at(-1)).includes("[result contract: verifier-report]"));
	});

	test("a server that refuses the schema gets the same round once without it", { timeout: 15_000 }, async () => {
		const { result, bodies } = await runReviewer(
			[
				read,
				{ text: MARKDOWN_REVIEW },
				{ status: 400, error: "400 response_format json_schema is not supported" },
				{ text: REPORT },
			],
			"json-schema",
		);
		strictEqual(result.exitCode, 0);
		strictEqual(bodies.length, 4);
		strictEqual(bodies[2]?.response_format?.type, "json_schema");
		strictEqual(bodies[3]?.response_format, undefined);
		strictEqual((bodies[3]?.tools ?? []).length, 0);
	});

	test("each tool round extends the previous request byte for byte, its reminder included (Astra #5)", {
		timeout: 15_000,
	}, async () => {
		const { result, bodies } = await runReviewer([read, read, { text: REPORT }], "none");
		strictEqual(result.exitCode, 0);
		strictEqual(bodies.length, 3);
		const previous = bodies[1]?.messages ?? [];
		deepStrictEqual(bodies[2]?.messages.slice(0, previous.length), previous);
		ok(JSON.stringify(bodies[2]?.messages.at(-1)).includes("[result contract: verifier-report]"));
	});

	test("a capped reporting worker whose locked replies are only tool-call markup fails as missing output", {
		timeout: 15_000,
	}, async () => {
		const markup = { text: '<tool_call>\n{"name":"read","arguments":{"path":"plan.md"}}\n</tool_call>' };
		const { result, bodies, events } = await runReviewer([read, read, markup, markup], "none", {
			toolCalls: 1,
			hardCap: 1,
			ceiling: 1,
			contract: false,
		});
		const outcomes = events.filter((event) => event.type === "pancode_run_outcome");
		strictEqual(result.exitCode, 1, JSON.stringify(outcomes));
		strictEqual(bodies.length, 4, "the markup-only reply is re-prompted exactly once");
		const outcome = outcomes.at(-1) as { payload?: { outcomeCode?: string; detail?: string } } | undefined;
		strictEqual(outcome?.payload?.outcomeCode, "worker_final_output_missing");
		ok(outcome?.payload?.detail?.includes("only tool-call markup"), outcome?.payload?.detail);
	});

	const repeat = "No further action remains. The task is complete: all requested changes and checks are finished.\n";

	test("a valid result before endless prose settles in the same worker repair round", { timeout: 15_000 }, async () => {
		const { result, bodies, events } = await runReviewer(
			[read, { text: MARKDOWN_REVIEW }, { prefix: `${REPORT}\n\n`, repeat }],
			"json-schema",
		);
		strictEqual(result.exitCode, 0);
		strictEqual(bodies.length, 3);
		const last = result.messages.at(-1);
		ok(last?.role === "assistant");
		deepStrictEqual(last.content, [{ type: "text", text: REPORT }]);
		const streamed = events.filter(
			(event) => event.type === "message_update" && event.assistantMessageEvent.type === "text_delta",
		);
		ok(streamed.length > 1 && streamed.length * repeat.length <= 12_000, `${streamed.length} text deltas`);
	});

	test("repetition without a result uses the ordinary repair once, then explains the stop", {
		timeout: 15_000,
	}, async () => {
		const { result, bodies, events } = await runReviewer([read, { repeat, thinking: true }, { repeat }], "none");
		strictEqual(result.exitCode, 1);
		strictEqual(bodies.length, 3);
		match(JSON.stringify(bodies.at(-1)), /the model repeated itself/u);
		const outcome = events.find((event) => event.type === "pancode_run_outcome");
		ok(outcome?.type === "pancode_run_outcome");
		strictEqual(outcome.payload.outcomeCode, "result_contract_exhausted");
		match(outcome.payload.detail ?? "", /the model repeated itself/u);
	});

	test("a worker keeps the entire table and diff when similar lines differ", async () => {
		const text = Array.from(
			{ length: 140 },
			(_, i) =>
				`| request ${i} | worker ${i % 8} finished its checks in ${i * 17} ms |\n+export const result_${i} = inspect(${i});`,
		).join("\n");
		const { result } = await runReviewer([{ text }], "none", { toolCalls: 18, hardCap: 150, contract: false });
		strictEqual(result.exitCode, 0);
		const last = result.messages.at(-1);
		ok(last?.role === "assistant");
		strictEqual(last.content[0]?.type === "text" && last.content[0].text, text);
	});
});

describe("host tools remedy relay", () => {
	describe("host tools remedy relay", () => {
		it("rewrites a relayed worker frame to the host-side install command", () => {
			const message =
				"The copilot-sdk runtime needs @github/copilot-sdk@1.0.26. Run: pancode programs install copilot-sdk. This installs a separate component at /home/u/c/copilot-sdk/1.0.26; it does not change PanCode's installation.";
			const frame = { type: "agent_end", detail: { errorMessage: message, lines: [message] }, count: 1 };
			const relayed = hostComponentRemedyEvent(frame, "loop");
			const text = JSON.stringify(relayed);
			doesNotMatch(text, /Run: pancode programs install copilot-sdk/);
			match(text, /pancode fleet hosts programs install loop copilot-sdk --yes/);
			deepStrictEqual(frame.detail.lines, [message]);
			deepStrictEqual(relayed.count, 1);
		});
	});
});

describe("worker scoped rules delivery (S2)", () => {
	type Body = { messages: Array<{ role: string; content?: unknown }> };

	test("worker spec carries omitted scoped handbook unit and delivers it once at the next batch boundary", {
		timeout: 15_000,
	}, async () => {
		const env = await isolatePancodeEnv("pancode-worker-scoped-rules-");
		const project = join(env.dir, "project");
		mkdirSync(join(project, "src", "core"), { recursive: true });
		mkdirSync(join(project, ".pancode", "rules"), { recursive: true });
		writeFileSync(join(project, "src", "core", "defaults.ts"), "export const x = 1;\n");
		writeFileSync(join(project, "src", "other.ts"), "export const y = 2;\n");
		const handbookSource = [
			"# Fixture",
			"",
			"## Hard invariants",
			"- Keep checks green.",
			"",
			"## Change recipes",
			"- Settings key in `src/core/defaults.ts`: update defaults and validator together.",
			"",
		].join("\n");
		const handbookPath = join(project, "PANCODE.md");
		writeFileSync(handbookPath, handbookSource);
		writeFileSync(
			join(project, ".pancode", "rules", "defaults.md"),
			["---", "paths:", "  - src/core/defaults.ts", "---", "Validate every new settings key in defaults.", ""].join("\n"),
		);

		const previousCwd = process.cwd();
		const bodies: Body[] = [];
		let worker: WorkerRunHandle | undefined;
		let model: Awaited<ReturnType<typeof startScriptedModel>> | undefined;
		try {
			const base = dispatchStubContext();
			const contextContract: Partial<ContextContract> = {
				renderPromptContext: () => ({
					text: handbookSource,
					pancodeMd: null,
					warnings: [],
					handbookFiles: [handbookPath],
					handbookSources: [{ path: handbookPath, source: handbookSource }],
					supportFragments: [],
				}),
			};
			const ctx: DomainContext = {
				bus: base.bus,
				getContract<N extends DomainName>(name: N): DomainContractMap[N] | undefined {
					if (name === "context") return contextContract as DomainContractMap[N];
					return base.getContract(name);
				},
			};
			let observed: Record<string, unknown> | undefined;
			const bundle = makeDispatchBundle(ctx, {
				spawnWorker: (spec) => {
					observed = JSON.parse(JSON.stringify(spec)) as Record<string, unknown>;
					throw new Error("fixture launch reached");
				},
			});
			await bundle.extension.start();
			try {
				await rejects(
					bundle.contract.dispatch({
						agentId: "coder",
						task: "Inspect src/other.ts.",
						executionRole: "builder",
						requestOrigin: "internal",
						cwd: project,
					}),
					/fixture launch/u,
				);
			} finally {
				await bundle.extension.stop?.();
			}
			if (observed === undefined) throw new Error("no WorkerSpec reached launch");
			const parsed = parseWorkerSpec(observed);
			const scopedRules = parsed.scopedRules ?? [];
			strictEqual(scopedRules.length, 2, JSON.stringify(scopedRules));
			const handbookRule = scopedRules.find((rule) => rule.id.startsWith("handbook:"));
			ok(handbookRule, JSON.stringify(scopedRules));
			match(handbookRule.pointer ?? "", /"PANCODE\.md" section "Change recipes"/);
			ok(!JSON.stringify(parsed.dynamicPromptMessages).includes("update defaults and validator together"));
			throws(
				() => parseWorkerSpec({ ...observed, scopedRules: [{ ...handbookRule, extra: true }] }),
				/WorkerSpec\.scopedRules\[0\]/u,
			);

			const readOther = [{ name: "read", arguments: JSON.stringify({ path: "src/other.ts" }) }];
			const readDefaults = [{ name: "read", arguments: JSON.stringify({ path: "src/core/defaults.ts" }) }];
			process.chdir(project);
			model = await startScriptedModel([readOther, readDefaults, readDefaults, { text: "done" }], (body) =>
				bodies.push(body as Body),
			);
			worker = startWorkerRun(
				{
					...model.input,
					agentId: "coder",
					systemPrompt: "Inspect files.",
					task: "Read the files.",
					allowedTools: ["read"],
					budget: { mode: "advisory", toolCalls: 10, synthesis: true, hardCap: 20 },
					product: "orientation",
					readOnly: true,
					cwd: project,
					scopedRules,
				},
				() => {},
			);
			const result = await worker.promise;
			strictEqual(result.exitCode, 0);
			strictEqual(bodies.length, 4);

			const reminderMessages = (body: Body | undefined) =>
				(body?.messages ?? []).filter(
					(message) =>
						message.role === "user" &&
						JSON.stringify(message.content).includes("# Project rules for files in working context"),
				);
			// Non-matching read delivers nothing.
			strictEqual(reminderMessages(bodies[1]).length, 0);
			// First matching read delivers the omitted unit and rule once at the next batch boundary.
			const delivered = reminderMessages(bodies[2]);
			strictEqual(delivered.length, 1);
			const deliveredText = JSON.stringify(delivered[0]?.content);
			ok(deliveredText.includes("<system-reminder>"), deliveredText);
			ok(deliveredText.includes("update defaults and validator together"), deliveredText);
			ok(deliveredText.includes("Validate every new settings key in defaults."), deliveredText);
			// Second matching read adds no duplicate reminder.
			strictEqual(reminderMessages(bodies[3]).length, 1);
		} finally {
			worker?.abort();
			await worker?.promise;
			await model?.close();
			process.chdir(previousCwd);
			env.restore();
		}
	});
});
