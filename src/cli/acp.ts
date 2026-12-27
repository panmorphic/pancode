// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { realpathSync } from "node:fs";
import path from "node:path";
import { createStdioServerTransport } from "../acp/transport.js";
import type { SessionToolLimits } from "../core/tool-limit-flags.js";
import { parseToolLimitList, toolLimitConflict, toolLimitConstraints } from "../core/tool-limit-flags.js";
import { printError } from "./argv.js";
import { type CommandFlags, readCommand } from "./lib/flags.js";
import { leafSpec } from "./lib/help.js";
import { restoreStdout, takeOverStdout, writeRawStdout } from "./output-guard.js";
import { leaves as acpLeaves, spec as acpSpec } from "./specs/acp.js";

const HELP = `pancode ${acpSpec.usage}
${acpLeaves.map((leaf) => `pancode ${leaf.usage}`).join("\n")}

Serve PanCode as an Agent Client Protocol v1 agent over stdio.

  --cwd PATH                       Pin this workspace: every session must name it. Without
                                   it, the first workspace request selects the root.
  --permission-timeout <duration>  How long a mediated permission request may wait for the
                                   client before the prompt expires, e.g. 30s, 5m, 10000ms
                                   (bare number: milliseconds). Defaults to the configured
                                   integrations.externalAgents.defaults.permissionTimeoutMs.
                                   A client's negotiated timeoutMs never overrides this flag.
  --attach observe|approve|pair  Admit local attach clients when a session opens (Unix only).
  --autonomy LEVEL         The most autonomy any session may run at: default or yolo.
                           It lowers the configured level, never raises it; with
                           default, a client's attempt to choose yolo is refused.
  --allow-tools NAMES      Limit the session's tools to these comma-separated
                           capabilities, as pancode run does; none disables all.
  --delegate-tools NAMES   Limit the tools the session's dispatched workers may hold.
  --deny-tools NAMES       Remove these capabilities from the session's tools, also
                           from an --allow-tools list; denying all of it is refused.
                           In these three lists a * glob names every matching tool,
                           e.g. mcp_radius__*.
  --read-only              Hold every session to the read-only ceiling: no file
                           outside the PanCode home changes.
  --guardian               Serve a read-only observer instead of an agent: the states of
                           the sessions and runs in the --cwd repository, linked
                           worktrees included. Takes --cwd and --grant-file only.
  --grant-file PATH        The grant --guardian needs: {"repository": "<absolute path>"}
                           in a file only you can open. Delete it to end that observer.
  auth login               Open interactive Quick Connect for terminal ACP authentication.

ACP frontends spawn this command; it is not meant to be run by hand. In the
terminal, delegation runs through /hub agents, /run and the dispatch board.
`;

/** The session's tool limits from the three `--*-tools` flags, or why they do not work. */
function acpToolLimits(flags: CommandFlags<typeof acpSpec>): SessionToolLimits | string | undefined {
	let limits: SessionToolLimits | undefined;
	for (const name of ["allow-tools", "delegate-tools", "deny-tools"] as const) {
		const value = flags[name];
		if (value === undefined) continue;
		const names = parseToolLimitList(`--${name}`, value);
		if ("error" in names) return names.error;
		limits = { ...limits, ...toolLimitConstraints(`--${name}`, names) };
	}
	return limits === undefined ? undefined : (toolLimitConflict(limits) ?? limits);
}

/**
 * The workspace root the server is pinned to, resolved and then canonicalized
 * through the filesystem. A symlinked launch path is the reason: `process.cwd()`
 * reports the physical path after chdir, so a session request carrying the same
 * string the process was launched with used to be refused as a different
 * workspace. One canonical form on both sides removes that class of mismatch.
 * False when the path cannot be entered, which is already reported.
 */
function enterAcpCwd(value: string): boolean {
	try {
		process.chdir(realpathSync(path.resolve(value)));
		return true;
	} catch {
		printError(`--cwd is not a directory this process can enter: ${path.resolve(value)}`);
		return false;
	}
}

export async function runAcpCommand(
	args: ReadonlyArray<string>,
	options: {
		apiKey?: string;
		noContextFiles?: boolean;
		noSkills?: boolean;
		noMcp?: boolean;
		skillPaths?: ReadonlyArray<string>;
	} = {},
): Promise<number> {
	if (args.at(-2) === "auth" && args.at(-1) === "login") {
		const login = readCommand(leafSpec(acpLeaves, "acp auth login"), args.slice(0, -2), HELP);
		if (typeof login === "number") return login;
		const { cwd } = login.flags;
		if (cwd !== undefined && !enterAcpCwd(cwd)) return 2;
		return (await import("./configure.js")).runConfigureCommand(["--quick"]);
	}
	const command = readCommand(acpSpec, args, HELP);
	if (typeof command === "number") return command;
	const { flags } = command;
	const toolLimits = acpToolLimits(flags);
	if (typeof toolLimits === "string") return command.usageError(toolLimits);
	if (flags.guardian && flags["grant-file"] === undefined) return command.usageError("--guardian needs --grant-file");
	if (flags.guardian && Object.keys(options).length > 0) {
		return command.usageError("--guardian takes only --cwd and --grant-file");
	}
	// An explicit root is entered here and pinned on the front. Without one, the
	// open transport selects the root at the first workspace request before any
	// project graph loads. The guardian does not enter its root: failing here would
	// tell a missing repository from one it was not granted (#103).
	const cwd = flags.cwd === undefined ? undefined : path.resolve(flags.cwd);
	if (cwd !== undefined && !flags.guardian && !enterAcpCwd(cwd)) return 2;
	const permissionTimeoutMs = flags["permission-timeout"];
	const readOnly = flags["read-only"] === true;
	takeOverStdout();
	try {
		// Both launch forms serve through the deferred front, so initialize is
		// answered before the orchestrator boots. What the client advertises there
		// (an attended surface, or none) decides which tools and ask routes the
		// boot builds, and an eager boot would have to guess it.
		const launchCwd = process.cwd();
		process.stdin.pause();
		const transport = createStdioServerTransport({
			writeWithCallback: writeRawStdout,
			diagnostics: (line) => process.stderr.write(`[pancode:acp] ${line}\n`),
		});
		process.stdin.pause();
		try {
			if (flags["grant-file"] !== undefined) {
				const { loadGuardianAcpServer } = await import("../acp/server-handshake.js");
				const { serveGuardianAcp } = await loadGuardianAcpServer();
				const serving = serveGuardianAcp({
					transport,
					cwd: cwd ?? launchCwd,
					grantFile: path.resolve(flags["grant-file"]),
				});
				process.stdin.resume();
				const granted = await serving;
				// A client that keeps its end open would otherwise hold a refused process alive.
				process.stdin.destroy();
				if (granted) return 0;
				printError("guardian access denied");
				return 1;
			}
			const [{ serveDeferredAcp }, { ACP_DEFAULT_COMMANDS_CAPABILITY, createAcpHandshake }, { readPancodeVersionLabel }] =
				await Promise.all([
					import("../acp/deferred-boot.js"),
					import("../acp/server-handshake.js"),
					import("../core/build-info.js"),
				]);
			const handshake = createAcpHandshake({
				version: readPancodeVersionLabel(),
				session: true,
				loadSession: true,
				settings: true,
				routes: true,
				providers: true,
				commandsCapability: ACP_DEFAULT_COMMANDS_CAPABILITY,
				steer: true,
				dispatch: true,
				toolRegistry: true,
				bus: true,
				board: true,
				boardActions: true,
				branches: true,
				handoff: true,
				fleet: true,
				collectives: true,
				contextLedger: true,
				artifacts: true,
				extensions: true,
				hubReload: true,
				aside: true,
				workspace: true,
				images: true,
				interviews: true,
				elicitation: true,
				workerPermissions: true,
				...(permissionTimeoutMs === undefined ? {} : { pinnedTimeoutMs: permissionTimeoutMs }),
				shell: true,
				queueEdit: true,
				telemetry: true,
				jobs: true,
				ceiling: true,
			});
			const serving = serveDeferredAcp({
				transport,
				handshake,
				launchCwd,
				...(cwd !== undefined ? { pinned: true } : {}),
				diagnostic: (line) => process.stderr.write(`[pancode:acp] ${line}\n`),
				boot: async (_cwd, ready) => {
					const { runPancodeCommand } = await import("./pancode.js");
					return runPancodeCommand({
						...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
						...(options.noContextFiles ? { noContextFiles: true } : {}),
						...(options.noSkills ? { noSkills: true } : {}),
						...(options.noMcp ? { noMcp: true } : {}),
						...(options.skillPaths && options.skillPaths.length > 0 ? { skillPaths: options.skillPaths } : {}),
						...(toolLimits === undefined && !readOnly
							? {}
							: { toolLimits: { ...toolLimits, ...(readOnly ? { readOnly: true as const } : {}) } }),
						...(flags.attach !== undefined ? { attach: flags.attach } : {}),
						acp: {
							transport,
							handshake,
							onReady: ready,
							deferDispatchEngine: true,
							...(permissionTimeoutMs === undefined ? {} : { permissionTimeoutMs }),
							...(flags.autonomy === undefined ? {} : { autonomyCeiling: flags.autonomy }),
						},
					});
				},
			});
			process.stdin.resume();
			return await serving;
		} catch (error) {
			transport.close();
			throw error;
		} finally {
			process.stdin.resume();
		}
	} finally {
		restoreStdout();
	}
}
