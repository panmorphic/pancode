# Architecture: source layout and runtime flow

This page says which directory of PanCode's source owns what, how a process starts, and which path a turn takes. The package ships the source, so open the named file for detail. Rules for contributors, such as which layer may import which, are in the header comments of `tests/boundaries/check-boundaries.ts` in the repository; `pnpm run lint` enforces them.

## Source layout

| Path | Holds |
| --- | --- |
| `src/entry/` | `bootOrchestrator` and its boot stages in `entry/boot/`: the one start path of the terminal, `pancode run` and ACP |
| `src/cli/` | One file per `pancode` subcommand, listed in `COMMAND_HANDLERS` in `cli/index.ts`; headless modes in `cli/modes/` |
| `src/session-control/` | The chat loop, turns, slash commands: what the terminal, `run` and ACP share |
| `src/interactive/` | The terminal UI only |
| `src/acp/` | The ACP server, which the GUI and editors talk to |
| `src/engine/` | The agent loop, provider wire adapters (`apis/`, `claude/`, `codex/`, `copilot/`), session files, and the only imports of the Pi libraries |
| `src/tools/` | Built-in tools, the registry every call passes, and the `gateway` tool |
| `src/worker/` | The worker process (`dist/worker/entry.js`) |
| `src/domains/` | Feature logic, one directory each; see below |
| `src/core/` | Settings, routes, paths, tool names, the telemetry hub: leaves everything else uses |
| `src/lib/` | Shared libraries without domain knowledge: mailbox, heartbeat, herdr, PanTerm control, secrets, turn control |
| `apps/pancode-gui/`, `apps/panterm/` | The graphical app and the terminal window |
| `packages/` | `@pancode/sdk` (extensions), `@pancode/store` (project store), `@pancode/scidata` (data files) |

## Domains: which directory owns a feature

| Domain | Owns |
| --- | --- |
| `agentives` | Mail between sessions, and the ledger of who assigned what to whom |
| `agents` | Agent recipes, playbooks, result contracts |
| `attach` | The attach socket, its protocol, spoken check-ins |
| `board-facts`, `claims` | Facts on the Board panel; the project's log of checked and refuted claims |
| `config` | The live settings and when a change applies |
| `context` | Handbooks, codemap, wiki, home map, working set, context budget |
| `dispatch` | Worker runs: admission, placement, process start, recovery |
| `evidence` | Trust verdicts and evidence bundles of runs |
| `extensions`, `plugins`, `hub` | Extension packages (run code), plugin packages (content only), and PanHub with the skill and prompt loaders |
| `install` | First start, `pancode doctor`, updates, optional components, uninstall |
| `interop` | Finding other coding agents and asking before one is used |
| `mcp` | MCP servers and their trust |
| `memory` | Approved memories, the task bank, proactive help, summaries |
| `middleware` | Hooks around turns and tool calls |
| `prompts` | [The system prompt](prompt-compilation.md) |
| `providers` | Connections, model discovery, credentials, prices, default routes |
| `quota`, `scheduling` | Subscription limits; budgets, host capacity |
| `report` | Reports to the maintainers |
| `safety` | What is allowed, asked or refused, and the paths no tool may touch |
| `semantic` | [Semantic search](../guide/semantic-context.md) |
| `session` | [Session records](session-lifecycle.md), branches, handoff, task and decision boards |
| `share` | Export and import of settings, skills and other customization |
| `store` | [The project store](../guide/panstore.md) |
| `system-one` | [Typed decisions by a small model](system-one.md), off until routed |
| `telemetry` | [Journals, usage and cost](telemetry.md) |
| `user-tasks`, `workspace-snapshots` | Your own task list; the Git snapshots behind `/rewind` |

A domain with a `module.ts`, and memory, is started at boot. The others are libraries that callers import. Between domains only a contract is shared, from `contract.ts` through `index.ts`.

## Start order and shutdown

1. `src/cli/index.ts` picks the subcommand. An interactive start, `run` and `acp` reach `runPancodeCommand` in `src/cli/pancode.ts`, then `bootOrchestrator`.
2. The boot pipeline (`src/entry/boot/pipeline.ts`) creates the config, data, state and cache directories and reports what the project has not been trusted for.
3. `loadDomains` (`src/core/domain-loader.ts`) starts the domains in this order: config, safety, extensions, plugins, agents, hub, providers, telemetry, session, context, middleware, interop, prompts, scheduling, dispatch, memory. If one fails, those already started are stopped and the start fails.
4. Tools, safety wiring and the chat loop are built, and one surface takes over: the terminal (`src/interactive/index.ts`), headless (`src/cli/modes/print.ts`) or ACP (`src/acp/server.ts`).

Shutdown stops the domains in reverse. Each gets 500 ms, more when it asks for it, and a failure is logged as `[pancode:domain-loader]` without holding up the rest.

`pancode run --agent` and commands that need only a few domains start their own shorter list.

### Cold-start work

- The terminal draws an input box first and starts the domains behind it. What you type meanwhile is kept and sent when they are ready.
- Runs of a coordinator that died are settled at start: from their journal when it holds a result, otherwise as `stalled` (`src/domains/dispatch/orphan-recovery.ts`).
- Git facts about the workspace are read once and shared for five seconds.

## The path of one turn

1. The chat loop resolves the model for `main` through the route layers `call`, `session`, `team`, `thread`, `project.local`, `project`, `user` and `default`, narrowest first (`src/core/routes.ts`). How to set them is in [Configuration and connections](../guide/configuration-and-connections.md).
2. The prompt compiler builds or reuses the system prompt. What changes from turn to turn goes into the message.
3. The context engine makes room when the request is too large ([Context engine](context-engine.md)).
4. The engine sends the request through the adapter for the connection's API.
5. Every tool call goes through `src/tools/registry.ts`: safety policy, autonomy, hooks and protected paths first, then the tool, then size limits on its result. A call through `gateway` passes the same checks.
6. `dispatch` starts a worker as its own process, locally or as `pancode worker` over SSH. It receives a `WorkerSpec` on stdin and answers in JSON lines on stdout ([Worker dispatch](worker-dispatch-mechanics.md)).
7. The session file gets the messages, and the telemetry journal the usage, cost and safety decisions.

Events only report. What a call may do is decided in the registry and in `src/domains/safety/policy-engine.ts`; what a command can reach is limited by the [sandbox](safety-model.md).

## The graphical app is a separate process

`pancode gui` starts `dist/gui/server.js`, a web server on `127.0.0.1`, or also on the address `--listen` names. It serves only clients that hold a credential. For each open session it runs PanCode as an ACP process, reads telemetry and settings through read-only adapters in `apps/pancode-gui/server/pancode/`, and changes other things only through a fixed list of `pancode` commands in `server/cli-commands.ts`. Use of the app is in [GUI](../guide/gui.md).

## Trace slow drawing in the terminal

`PANCODE_RENDER_TRACE=<file>` writes one JSON line per input and drawn frame with its timings and no text (`src/interactive/render-trace.ts`).
