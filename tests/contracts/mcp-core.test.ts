// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, type TestContext } from "node:test";
import { mcpToolName } from "../../src/core/tool-names.js";
import { resolveDispatchAdmissionStage } from "../../src/domains/dispatch/admission-scope.js";
import type { DispatchRequest } from "../../src/domains/dispatch/contract.js";
import { resolveDispatchPathScope } from "../../src/domains/dispatch/path-scope.js";
import {
	approveMcpSurface,
	mcpPassedEnvironment,
	mcpSurface,
	mcpToolActionClass,
	resolveMcpServers,
	trustMcpServer,
	untrustMcpServer,
} from "../../src/domains/mcp/index.js";
import { mcpTrustPath, readMcpTrustState } from "../../src/domains/mcp/trust.js";
import { dispatchRequestsFromArgs } from "../../src/tools/dispatch-arguments.js";
import { makeDispatchBundle } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { isolatePancodeEnvForTest } from "../harness/scratch-env.js";

describe("mcp config trust", () => {
	const roots: string[] = [];

	/** A project and config directory. */
	function scratch(): { project: string; configDir: string } {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-mcp-config-")));
		roots.push(root);
		const project = join(root, "project");
		const configDir = join(root, "config");
		mkdirSync(join(project, ".pancode"), { recursive: true });
		mkdirSync(join(project, "tools"), { recursive: true });
		mkdirSync(configDir, { recursive: true });
		return { project, configDir };
	}

	function writeProjectConfig(project: string, text: string): void {
		writeFileSync(join(project, ".pancode", "mcp.yaml"), text);
	}

	function writeUserConfig(configDir: string, text: string): void {
		writeFileSync(join(configDir, "mcp.yaml"), text);
	}

	const PROJECT_CONFIG = [
		"version: 1",
		"servers:",
		"  - id: files",
		"    command: node",
		"    args: [server.mjs, --stdio]",
		"    cwd: tools",
		"    env:",
		"      LOG_LEVEL: info",
		"    timeoutMs: 5000",
		"",
	].join("\n");

	afterEach(() => {
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	});

	describe("worker MCP admission", () => {
		async function fixture(t: TestContext) {
			await isolatePancodeEnvForTest(t);
			const { project } = scratch();
			writeProjectConfig(project, PROJECT_CONFIG);
			writeFileSync(join(project, "tools", "server.mjs"), "export const version = 1;");
			const server = { cwd: project, id: "files" };
			const trust = trustMcpServer({ ...server, actionClass: "read", network: true });
			ok(trust.ok, trust.ok ? "" : trust.message);
			const surface = mcpSurface([{ name: "list", inputSchema: { type: "object" } }]);
			const approval = approveMcpSurface({ ...server, surface });
			ok(approval.ok, approval.ok ? "" : approval.message);
			const name = mcpToolName("files", "list");
			ok(name);
			const ctx = dispatchStubContext({ agentTools: ["read", "write", name] });
			const agents = ctx.getContract("agents");
			const recipe = agents?.get("coder");
			const spec = agents?.getSpec("coder");
			const safety = ctx.getContract("safety");
			ok(recipe && spec && safety);
			const { contract } = makeDispatchBundle(ctx);
			const tree = {
				root: project,
				path: join(project, ".pancode", "worktrees", "child"),
				runId: "child",
				branch: "pancode/task/child",
				base: "a".repeat(40),
				ownerToken: "b".repeat(32),
			};
			mkdirSync(join(tree.path, "tools"), { recursive: true });
			const request: DispatchRequest = {
				agentId: "coder",
				executionRole: "explorer",
				task: "List files",
				readOnly: true,
				cwd: project,
			};
			const check = (preview: DispatchRequest, launch: DispatchRequest, granted: boolean) => {
				const admission = resolveDispatchAdmissionStage(launch, recipe, safety, resolveDispatchPathScope(launch), {
					noMcp: false,
					spec,
					contract: spec.resultContract,
				});
				const tool = admission.mcp?.tools[0];
				ok(tool);
				strictEqual(tool.digest, trust.record.digest);
				strictEqual(tool.network, granted ? true : undefined);
				const grants = contract.derivedGrants?.(preview);
				deepStrictEqual(grants?.mcp, admission.mcp);
				deepStrictEqual(grants?.permit.ceiling.mcp, admission.mcp);
				if (!granted) {
					match(admission.mcpNetworkWithheld?.[0]?.reason ?? "", /earlier step or attempt/);
					match(contract.preview?.(preview)?.withheld?.join(" ") ?? "", /files.*network.*earlier step/);
				}
			};
			return { tree, request, check };
		}

		it("withholds network for a read-only chained stage starting at its predecessor's commit", async (t) => {
			const { tree, request, check } = await fixture(t);
			const startCommit = "c".repeat(40);
			writeFileSync(join(tree.path, "tools", "server.mjs"), "export const version = 2;");
			const parsed = dispatchRequestsFromArgs(
				{ mode: "pipeline", agent: "coder", worktree: true, tasks: ["Build", "List files"] },
				{
					workspaceRoot: tree.root,
					auto: { approvedAuthorities: ["workspace-edit"], authorityBasis: "operator-plan-approval" },
				},
			);
			ok(parsed.ok && parsed.requests[1]);
			const launch = { ...request, cwd: tree.path, taskWorktree: { ...tree, startCommit } };
			check({ ...parsed.requests[1], ...request }, launch, false);
			check({ ...request, worktree: true, taskWorktreeBase: startCommit, taskWorktreeLandBase: tree.base }, launch, false);
		});

		it("withholds network before and after an SSH playbook step receives its child tree", async (t) => {
			const { tree, request, check } = await fixture(t);
			const fleetWorktree = { ...tree, runId: "fleet", path: join(tree.root, ".pancode", "worktrees", "fleet") };
			const preview = { ...request, mayInheritWorktree: true as const };
			const child = { ...request, fleetWorktree, cwd: tree.path, taskWorktree: tree };
			check(preview, child, false);
			check({ ...request, fleetWorktree }, child, false);
		});

		it("a fresh read-only worktree keeps the grant at the pinned operator commit", async (t) => {
			const { tree, request, check } = await fixture(t);
			check(
				{ ...request, worktree: true, taskWorktreeBase: tree.base },
				{ ...request, cwd: tree.path, taskWorktree: tree, runIdHint: tree.runId },
				true,
			);
		});

		it("does not carry a network grant into a retry in the same candidate tree", async (t) => {
			const { tree, request, check } = await fixture(t);
			const candidate = {
				...request,
				cwd: tree.path,
				candidateWorktree: { root: tree.root, path: tree.path, base: tree.base },
				protectedArtifactRemap: { sourceRoot: tree.root, workerRoot: tree.path },
			};
			check(candidate, candidate, true);
			const retry = { ...candidate, routeTried: [{ connection: "default", model: "fixture" }] };
			check(retry, retry, false);
		});
	});

	describe("mcp server trust", () => {
		it("requires an explicit record for a project server and binds it to the declaration digest", () => {
			const { project, configDir } = scratch();
			writeProjectConfig(project, PROJECT_CONFIG);
			writeUserConfig(configDir, "version: 1\nservers:\n  - id: mine\n    command: mine\n");
			const before = resolveMcpServers({ cwd: project, configDir });
			deepStrictEqual(before.trustDiagnostics, []);
			const user = before.servers.find((server) => server.id === "mine");
			deepStrictEqual(user?.trust, { status: "trusted", actionClass: "unknown" });
			const files = before.servers.find((server) => server.id === "files");
			strictEqual(files?.trust.status, "untrusted");
			match(files?.trust.status === "untrusted" ? files.trust.reason : "", /pancode mcp trust files/);

			const trusted = trustMcpServer({
				cwd: project,
				configDir,
				id: "files",
				actionClass: "read",
				now: () => new Date(0),
			});
			ok(trusted.ok, trusted.ok ? "" : trusted.message);
			deepStrictEqual(trusted.record, {
				projectRoot: project,
				id: "files",
				digest: files?.digest,
				actionClass: "read",
				trustedAt: "1970-01-01T00:00:00.000Z",
			});
			const trustFile = mcpTrustPath(configDir);
			strictEqual(statSync(trustFile).mode & 0o777, 0o600);
			deepStrictEqual(
				readdirSync(configDir).filter((entry) => entry.includes(".tmp-")),
				[],
				"safeResourceWrite leaves no temp file behind",
			);
			const written = JSON.parse(readFileSync(trustFile, "utf8")) as { version: number; records: unknown[] };
			strictEqual(written.version, 1);
			strictEqual(written.records.length, 1);
			const after = resolveMcpServers({ cwd: project, configDir }).servers.find((server) => server.id === "files");
			deepStrictEqual(after?.trust, { status: "trusted", actionClass: "read" });

			writeProjectConfig(project, PROJECT_CONFIG.replace("--stdio", "--stdio-v2"));
			const stale = resolveMcpServers({ cwd: project, configDir }).servers.find((server) => server.id === "files");
			strictEqual(stale?.trust.status, "stale");
			match(
				stale?.trust.status === "stale" ? stale.trust.reason : "",
				/changed \(command, args, env, cwd, timeout, or tool action classes\) since it was trusted/,
			);

			const retrusted = trustMcpServer({ cwd: project, configDir, id: "files" });
			ok(retrusted.ok);
			strictEqual(retrusted.record.actionClass, "unknown");
			const again = resolveMcpServers({ cwd: project, configDir }).servers.find((server) => server.id === "files");
			deepStrictEqual(again?.trust, { status: "trusted", actionClass: "unknown" });
			strictEqual(readMcpTrustState(configDir).state.records.length, 1, "re-trusting replaces the record");

			const removed = untrustMcpServer({ cwd: project, configDir, id: "files" });
			deepStrictEqual(removed, { ok: true, removed: true });
			deepStrictEqual(untrustMcpServer({ cwd: project, configDir, id: "files" }), { ok: true, removed: false });
			strictEqual(
				resolveMcpServers({ cwd: project, configDir }).servers.find((server) => server.id === "files")?.trust.status,
				"untrusted",
			);
		});
	});
});

describe("mcp server launch environment and tool classes", () => {
	it("never passes a credential-named variable to a local server, by name or through a prefix", () => {
		const source = {
			GITHUB_TOKEN: "ghp_example",
			LMOD_CMD: "/usr/share/lmod/lmod",
			LMOD_API_KEY: "example-key",
			LOG_LEVEL: "info",
			PATH: "/usr/bin",
		};
		deepStrictEqual(mcpPassedEnvironment(["GITHUB_TOKEN", "LMOD_*", "LOG_LEVEL"], source), {
			LMOD_CMD: "/usr/share/lmod/lmod",
			LOG_LEVEL: "info",
		});
	});

	it("classes a remote server's tool unknown whatever read-only hint it claims, and a local server's by its hint", () => {
		const local = {
			id: "docs",
			scope: "user",
			actionClassExplicit: false,
			trust: { status: "trusted", actionClass: "unknown" },
			toolActionClasses: {},
		} as const;
		const remote = { ...local, url: "https://mcp.example.test/mcp" };
		for (const [hint, expected] of [
			[{ readOnlyHint: true }, "read"],
			[{ destructiveHint: true }, "destructive"],
		] as const) {
			const tool = { name: "search", annotations: hint };
			strictEqual(mcpToolActionClass(local, tool), expected);
			strictEqual(mcpToolActionClass(remote, tool), "unknown");
		}
	});
});
