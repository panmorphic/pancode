# Agent Client Protocol (ACP)

`pancode acp` serves PanCode to an editor or another client over the Agent Client Protocol, and PanCode is itself an ACP client when it delegates to an external agent. The server lives in `src/acp/server*.ts`, the wire names, bounds and result schemas in `src/acp/types*.ts`, the command in `src/cli/acp.ts`. How an operator sets up external agents is in the [interoperability guide](../guide/interop.md); the [web GUI](../guide/gui.md) is a client of this server.

## Use PanCode in an ACP editor

Configure the editor's agent entry to run `pancode acp`; the editor speaks newline-delimited JSON-RPC 2.0 with it over stdin and stdout. `initialize` always answers `protocolVersion: 1`, whatever version the client sent. Set the model up first with `pancode configure`, because a prompt without one fails with `prompt_not_admitted`.

```bash
pancode acp [--cwd PATH] [options]
pancode acp auth login [--cwd PATH]
```

| Option | Effect |
| --- | --- |
| `--cwd PATH` | Pins the workspace. Every session must name that directory. A path that cannot be entered exits 2. Without it, the first session request chooses the workspace. |
| `--permission-timeout <duration>` | How long one permission request, interview or elicitation may wait for the client: `30s`, `5m`, `10000ms`, a bare number is milliseconds. Default: `integrations.externalAgents.defaults.permissionTimeoutMs`, 120000. |
| `--autonomy default\|yolo` | The most autonomy a session may run at. It lowers the configured level and never raises it. With `default`, a client that chooses `yolo` gets `yolo_refused`. |
| `--allow-tools`, `--deny-tools`, `--delegate-tools` | Limit the session's tools, or those of its workers, as `pancode run` does. `none` allows none; `*` is a glob, such as `mcp_radius__*`. |
| `--read-only` | Holds every session to the [read-only ceiling](safety-model.md#read-only-runs). |
| `--attach observe\|approve\|pair` | Admits attach clients on this machine when a session opens. Unix only. |
| `--guardian --grant-file PATH` | Serves a [read-only observer](#watch-sessions-and-runs-with-acp---guardian) instead of an agent. |

`--api-key`, `--no-context-files`, `--no-skills`, `--skill PATH` and `--no-mcp` go before `acp`. `--autonomy` goes after it. `acp auth login` opens the same setup as `pancode configure --quick`.

## Workspace of an ACP server and its start

One process serves one workspace and one session at a time. The server answers `initialize` at once and loads PanCode only when the first session request names a workspace:

- `session/new`, `session/load` and `session/resume` choose their `cwd`, which must be an absolute existing directory. `session/list` chooses its `cwd` when it has one. Any other `session/*` or `_pancode/*` method chooses the directory `pancode acp` was started in.
- The directory is resolved through symlinks, entered, and kept until the process ends. A later request for another one fails with `session_cwd_mismatch`, whose message names the bound directory. It is the exact directory, not the Git root around it.
- Requests that arrive while PanCode loads wait in order. `session/cancel` answers a waiting prompt with `cancelled`, and it never runs.
- The answer to `initialize` decides which tools exist, so an [attended client](#attended-clients) must send its opt-ins there.

## Framing and size limits on stdin and stdout

- One JSON object per line. An input line over 1 MiB is dropped and answered with `input_line_too_large`; the connection stays open.
- Stdout carries only JSON-RPC. Diagnostics go to stderr, prefixed `[pancode:acp]`.
- When a client stops reading and more than 16 MiB wait for it, the server closes the connection.
- Closing stdin ends the server: it cancels the prompt, waits up to 5 seconds for running work, and exits 0.

## initialize: what the server announces

`initialize` comes first and only once. Standard fields: `loadSession: true`, `promptCapabilities: {image: true, embeddedContext: true, audio: false}`, `mcpCapabilities: {http: true, sse: false}`, and `sessionCapabilities` with `close`, `list`, `delete`, `resume` and `fork`. PanCode never calls `fs/*` or `terminal/*` on the client.

Everything beyond ACP stands under `agentCapabilities._meta`, one `pancode/<feature>` key per feature: `session`, `settings`, `routes`, `connections`, `trust`, `budget`, `ceiling`, `commands`, `steering`, `agent`, `readouts`, `toolProgress`, `decision`, `events`, `tools`, `board`, `snapshots`, `branches`, `extensions`, `hub`, `telemetry`, `workspace`, `aside`, `context`, `jobs`, `artifacts`, `fleet`, `attach`, `control`, `collectives`, `handoff`, `shell` and `queue`. Each has a `version` and the literal names of its methods, except `session`, `settings`, `routes` and `connections`, which hold flags, and `tools`, which is a string. `interviews`, `elicitation`, `workerPermissions` and `optIns` appear only for a client that asked. A client should test for the key before it calls a method. The shapes are in [types-capabilities.ts](../../src/acp/types-capabilities.ts), the values in [server-handshake.ts](../../src/acp/server-handshake.ts). The `_pancode/*` methods move with PanCode's own web app and may change in any release.

## Client opt-ins at initialize

A client turns these on under `initialize.params.clientCapabilities._meta`, each with `version: 1`. Another version leaves the feature off.

| Key | Effect |
| --- | --- |
| `pancode/events` with `kinds: [...]`, at most 16 | Sends [`_pancode/event`](#events-a-client-can-subscribe-to) for those kinds. A malformed list turns all of them off; unknown kinds are ignored. |
| `pancode/toolProgress` | Sends `tool_call_update` frames with a running tool's output so far. |
| `pancode/readouts` | Sends `_pancode/session/readouts`, and marks a call the safety judge holds. |
| `pancode/queue` | Sends `_pancode/session/queue_changed` when the steering queue changes. |
| `pancode/usage` | Sends usage as `{fact, display, ref}` instead of display text. |
| `pancode/interviews`, `pancode/elicitation`, `pancode/workerPermissions` | A person is there to answer. See [Attended clients](#attended-clients). |

## ACP authentication and missing credentials

`authMethods` is empty unless the client sends `clientCapabilities.auth.terminal: true` or `clientCapabilities._meta["terminal-auth"]: true`. Then it holds one method of type `terminal`, `pancode-login`, with `args: ["auth", "login"]`, which the client appends to its launch command to open `pancode acp auth login` in a terminal. `authenticate` itself always fails with `invalid_params`.

A prompt whose connection has no usable credential fails with code -32000, `prompt_not_admitted` and reason `authentication-required`. A server started by a desktop service does not see a shell's API keys; store one with `pancode auth login <connection>`.

## ACP methods

Every method but `initialize` needs a finished `initialize`. Methods that take a session carry `sessionId`. An unknown key or a value of another shape fails with `invalid_params`. A method not listed fails with `method_not_found`.

Standard methods:

| Method | What it does |
| --- | --- |
| `session/new` | Opens the one session. `cwd` and `mcpServers` (may be `[]`) are required. |
| `session/load`, `session/resume` | Reopen a closed or crashed session. `load` streams its history first, `resume` does not. |
| `session/list` | Lists this workspace's sessions, newest first, 50 per page. |
| `session/delete` | Deletes a closed session for good. |
| `session/fork` | Continues the session at its last turn as a new session, which takes the parent's place. |
| `session/close` | Cancels a running prompt, closes the session and frees the slot. Closing twice is no error. |
| `session/set_mode`, `session/set_config_option` | Set autonomy, connection, model or thinking level while no prompt runs. |
| `session/prompt` | Sends a prompt or a slash command. |
| `session/cancel` | Notification that stops the prompt. `_pancode/session/cancel` is the same as a request and answers `{}`. |
| `$/cancel_request` | Stops the request it names: a prompt answers `cancelled`, a shell line answers with `cancelled: true`, any other request fails with `request_cancelled`. |
| `session/request_permission` | Server to client: asks for approval of one call. |
| `session/update` | Server to client: the stream of a turn. |

PanCode methods. The result shapes are closed schemas in [types-session.ts](../../src/acp/types-session.ts), [types-settings.ts](../../src/acp/types-settings.ts), [types-views.ts](../../src/acp/types-views.ts) and [types-fleet.ts](../../src/acp/types-fleet.ts). "Idle" means the method fails with `prompt_active` while a prompt runs.

| Method | What it does |
| --- | --- |
| `_pancode/session/label` | Names a session (`label`, at most 256 bytes; empty clears it). |
| `_pancode/session/trust` | Lists the project files PanCode ignores until `pancode config trust <surface>` approves them. Grants nothing. |
| `_pancode/session/set_model` | Sets the model (`modelId`), as the `model` option does. |
| `_pancode/session/steer`, `queue`, `queue_clear`, `queue_edit`, `interrupt` | [Steer a running turn](#steer-queue-and-interrupt-a-running-turn). |
| `_pancode/dispatch/steer` | Guides or cancels one worker: `runId`, `action: "guide"\|"cancel"`, `message`. |
| `_pancode/session/shell` | Runs the operator's `!` line. See [Shell lines](#run-an-operator-shell-line). |
| `_pancode/session/board` | The user's tasks, the plan, decisions and memory state. Read only; tasks change through the `tasks` command. |
| `_pancode/decisions/supersede` | Marks a decision superseded (`interviewId`, `key`, `correction`). Idle. The answer's `correctionTurn` is text the client may send as a prompt. |
| `_pancode/memory/propose` | Proposes a memory entry for review (`entryId`, `scope: "repo"\|"global"`; `global` needs `acknowledgeGlobal: true`). |
| `_pancode/session/snapshots`, `snapshot_preview`, `snapshot_restore` | The `/rewind` file snapshots: list, what restoring number `n` would change, and restore. Restore needs idle and takes an undo snapshot first. |
| `_pancode/session/tree`, `switch_turn`, `fork` | The `/tree` view, moving to another turn and forking from one (`turnId`). The last two need idle and replay the branch. |
| `_pancode/session/handoff/prepare`, `commit`, `cancel` | `/handoff`: write the document for `goal`, seed a new session from the reviewed `document`, or drop it. `commit` answers `code: "stale"` when the conversation has moved on. |
| `_pancode/context/ledger`, `_pancode/context/status` | The `/context` figures, and the running and the latest finished context operation. |
| `_pancode/jobs/list` | The session's `/loop` jobs, at most 32. |
| `_pancode/aside/ask`, `draft`, `cancel` | `/btw` and `/draft` beside a running turn. One at a time. |
| `_pancode/artifacts/list`, `read` | What `/views` shows. See [Artifacts](#read-session-artifacts-over-acp). |
| `_pancode/fleet/preview`, `run` | Compiles a playbook and starts it. `run` takes the `planHash` the preview returned and answers `changed` when the plan is another one now. |
| `_pancode/collectives/snapshot`, `deltas`, `follow` | [Collectives](#read-collectives-over-acp), read only. |
| `_pancode/commands/list`, `invoke` | [Slash commands](#slash-commands-over-acp). |
| `_pancode/settings/get_safe`, `patch_safe` | Reads the selected connection, model, thinking level and autonomy; writes only `safety.autonomy`, for future sessions. |
| `_pancode/routes/get`, `set` | The [route table](../guide/configuration-and-connections.md), and one write to it. `scope` is `session`, `team`, `thread`, `project.local` or `user`; `entry: null` clears. `{jobs, entry, scope}` sets several jobs at once in `session`, `project.local` or `user`. |
| `_pancode/connections/list`, `probe` | Configured connections and their models, without network traffic or secrets; and one health check that asks the provider. At most 64 connections with 64 models each. |
| `_pancode/models/list` | The rows of the shared model picker, with price, context window and thinking levels. `{jobs: true}` adds how well each model fits each job. |
| `_pancode/telemetry/session`, `calls`, `cost`, `cache`, `timeline`, `run`, `runs`, `why_stopped`, `explain`, `quota`, `health` | The [telemetry read model](telemetry.md#read-model) for the hosted session. `calls` returns 200 rows, at most 1000. `quota` and `health` take no session. |
| `_pancode/extensions/list`, `reload`, `_pancode/hub/reload` | The session's extensions, and `/reload` for extensions or hub packages. Reloads need idle. |
| `_pancode/attach/*`, `_pancode/control/*` | [Watch or share control of a session](#watch-or-share-control-of-a-session). |

The server sends these on its own: `_pancode/telemetry/update` names the telemetry topics that changed, at most ten times a second; `_pancode/interview/*`, `_pancode/elicitation/*` and `_pancode/permission/withdraw` go to [attended clients](#attended-clients); the rest are named with their feature.

## Error envelope

Every ACP error carries a machine-readable code at `error.data._meta["pancode/error"].code`; branch on that, not on the message. The message is one line of at most 256 characters without provider text or secrets, and the original cause goes to stderr. Some codes add `reason`, `stage`, `errorClass`, `component` or `modelSelection`, and an error about an unknown session adds `data.sessionId`.

```json
{"code":-32603,"message":"PanCode could not admit this prompt: orchestrator-not-configured",
 "data":{"_meta":{"pancode/error":{"version":1,"code":"prompt_not_admitted","reason":"orchestrator-not-configured"}}}}
```

| `pancode/error` code | JSON-RPC | Meaning and way out |
| --- | --- | --- |
| `not_initialized`, `already_initialized` | -32600 | Send `initialize` first, and once. |
| `parse_error` | -32700 | The line was no JSON. |
| `invalid_request`, `invalid_request_id`, `input_line_too_large`, `notification_only` | -32600 | A malformed frame, `id: null`, a line over 1 MiB, or `session/cancel` sent with an id. |
| `method_not_found` | -32601 | Not served. |
| `invalid_params` | -32602 | A missing, unknown or malformed parameter. `modelSelection` lists the models the connection has when the chosen one is not declared; add it to `connections[].wireModels`. `commands/invoke` puts its cause in `reason`, such as `command_unavailable`. |
| `session_cwd_mismatch` | -32602 | The request names another workspace than the bound one. |
| `session_limit` | -32010 | A session is already open. Close it first; the message names it. |
| `session_open` | -32602 | The session is open here or in another process, or an open is still running. |
| `session_unknown`, `run_unknown` | -32002 | No such session in this workspace, or no such run in the session. |
| `session_replaced` | -32002 | A fork closed this session. The message names the child to use. |
| `session_not_bound` | -32002 | The session is closing, or is not the one this process hosts. |
| `session_format`, `session_unreadable` | -32602 | This version cannot read the session. The message says to upgrade PanCode or to run `pancode session remove <id>`. |
| `session_has_children` | -32602 | Delete the forks the message names first. |
| `prompt_active` | -32602 | Wait for the prompt or cancel it. `reason: "steer-instead"` marks a command that would send a message of its own. |
| `shell_active`, `aside_active` | -32602 | A shell line, or a side question or draft, is running. |
| `prompt_not_admitted` | -32603, or -32000 for `authentication-required` | The turn never started. See [Why a prompt was not admitted](#why-a-prompt-was-not-admitted). |
| `permission_expired` | -32800 | Nobody answered a permission request in time, and the turn was stopped. |
| `request_cancelled` | -32800 | `$/cancel_request` stopped it. |
| `turn_failed` | -32603 | The provider or engine failed. The message says what to do: sign in again, wait for a usage limit, or choose another model. `stage` and `errorClass` say where it failed when the model was never called. `reason: "component-missing"` names in `component` what to install with `pancode programs install`. |
| `unknown_command`, `command_unavailable` | -32602 | The prompt starts with `/` but is no command here. Start the line with `\/` to send it as text. |
| `prompt_turn_required` | -32602 | Send the command as a prompt, not through `commands/invoke`. |
| `yolo_refused` | -32602 | Yolo is not allowed here: `--autonomy default`, root outside a container, or an autonomy ceiling. |
| `invalid_ceiling`, `ceiling_unsupported`, `ceiling_refused` | -32602 | A malformed [ceiling](#limit-a-session-with-a-client-ceiling), one this server cannot enforce, or a request it forbids. |
| `turn_unknown`, `artifact_unknown` | -32602 | No such turn or artifact. |
| `queue_too_large` | -32602 | The queue holds more than `queue_clear` can return. Remove entries one by one. |
| `shell_failed` | -32603 | The shell line could not be run or recorded. |
| `settings_invalid` | -32603 | The settings file cannot be read. The message names file, line and key. Run `pancode doctor`, then restart the agent. |
| `incomplete_installation`, `dispatch_engine_failed` | -32603 | PanCode's own files are gone or could not be loaded, for example after an upgrade. Restart the agent. |
| `transport_closed` | -32000 | The connection closed while the request waited. |
| `internal_error` | -32603 | Anything else. The cause is on stderr. |

`_pancode/attach/join` adds `session_not_live`, `attach_unavailable`, `attach_limit`, `attach_timeout` and `session_already_bound`.

### Why a prompt was not admitted

`prompt_not_admitted` carries a `reason`: `orchestrator-not-configured` (no main connection), `model-not-configured`, `connection-unknown`, `connection-not-configured`, `connection-not-found`, `runtime-not-registered`, `chat-unsupported`, `streaming-unsupported`, `context-window-exceeded`, `handoff-skill-refused`, `skill-not-installed`, `authentication-required`, or `admission-failed` for everything else. Check a setup before the first prompt with `pancode connections --json --probe` and `pancode doctor --json`.

## Open, reopen, list and fork sessions over ACP

`session/new` returns `{sessionId, modes, configOptions, _meta}`; `session/load` and `session/resume` return the same without `sessionId`. `_meta` holds `pancode/session` (connection, model, autonomy, `resumed`, and `permissions`, which says which tool kinds ask), `pancode/workspace` (branch, ahead and behind, dirty, remote), `pancode/models` and `pancode/trust`, whose `ignored` list names each project file PanCode does not read until you approve it, with the command that does.

- **Reopening the open session** works while it is idle: `resume` answers its state, `load` replays it. It keeps its MCP servers and ceiling, so naming others fails with `invalid_params`.
- **A crashed session** can be reopened. One whose process still lives, or lies on another host, fails with `session_open`.
- **Replay.** `session/load` sends the history of the active branch before it answers. Each frame carries `_meta["pancode/replay"] = {turn, ...}`; live frames never do. A tool call without a recorded result ends as `failed`. Replay asks no permission.
- **MCP servers of the client.** `mcpServers` takes up to 32 `stdio` or `http` declarations. `http` needs `https`, or `http` on this machine; `sse` is refused. The tools are named `mcp_acp_<name>__<tool>`, count as an unknown action and so go to the safety judge at `default`. They live as long as the session. A read-only session or one without tools starts none of them. A stdio server runs outside the sandbox.
- **`additionalDirectories`** may only be empty.
- **`session/list`** leaves out sessions without a model turn. Each row has `title`, `updatedAt` and `_meta["pancode/session"]` with model, message count and a preview. Sessions this version cannot read stand on the first page under `_meta["pancode/unreadableSessions"]`.
- **`session/delete`** of an unknown session succeeds. An open one fails with `session_open`.
- **A fork** closes its parent, because the process hosts one session. The result says `parentClosed: true`. To go back, close the child and load the parent. `session/fork` replays nothing; `_pancode/session/fork` and `switch_turn` replay the branch.

## Set mode, model and thinking level over ACP

`configOptions` lists `autonomy`, `connection`, `model` (when one is selected) and `thinkingLevel`. Set one with `session/set_config_option {sessionId, configId, value}`, which returns the whole list, or set autonomy with `session/set_mode {sessionId, modeId: "default"|"yolo"}`. A change applies to this session only, is not saved, and is announced with `config_option_update`. Choosing `yolo` needs no further acceptance. While a prompt runs, each fails with `prompt_active`.

`thinkingLevel` offers what the model supports. When the route runs another level than the one asked for, the option says so in `_meta["pancode/notice"]`. An autonomy changed in settings does not reach an open session.

## Slash commands over ACP

A prompt that starts with an advertised command runs it instead of the model, and the answer comes back as an `agent_message_chunk`. `available_commands_update` lists them when a session opens and after each reload: `attach`, `eggs`, `reload`, `skill`, `mcp`, `doctor`, `archive`, `oracle`, `council`, `poll`, `loop`, `context` (`compact`, `recall`, `init`, `refresh`, `reset`, `wiki`), `fleet share`, `tasks`, `memory seed`, `remember`, `forget`, `routes`, `report` and `export`, then prompt templates, prompts of trusted MCP servers and extension commands. Every other terminal command is refused by name with `command_unavailable`.

- `_pancode/commands/invoke {sessionId, command, argv}` runs a command without a prompt and returns `{level, lines}`, at most 200 lines. `argv` holds at most 32 strings of 4 KiB; only the last may contain spaces, and none a quote. `run` works only here. `council` and `poll` work only as a prompt.
- While a prompt runs, a command that would start a turn is refused with `prompt_active`. `/loop status`, `pause` and `cancel` still work.
- `_pancode/commands/list` returns the same commands with their flags and arguments, for a palette.
- An operator command takes no attached files or images.
- `/report` only previews until `report send <id>`, and it sends only what this client was shown.

The allowlist is the `acp` field of each entry in the slash command registry; [commands.ts](../../src/acp/commands.ts) applies it.

## Limit a session with a client ceiling

`_meta["pancode/ceiling"]` on `session/new`, `load`, `resume`, a fork or a handoff commit limits the session, and on `session/prompt` that prompt. Fields: `allowedTools`, `delegatedTools`, `delegation: "allowed"|"forbidden"`, `readOnly: true`. It only narrows what the operator allowed at launch, and the response echoes what applies. Under `readOnly`, everything that writes or delegates is refused with `ceiling_refused`: shell lines, fleet runs, superseding decisions, memory proposals, `/reload`, `/oracle`, `/remember`, `/forget`, `/tasks` changes, and `/report send` and `forget`.

## What a prompt may contain

`session/prompt` takes `prompt`, an array of ACP content blocks. An unknown or malformed block refuses the whole prompt and names its index, so nothing is dropped silently. A prompt needs text or an embedded file.

- `text`: `@path` references and `/name` templates expand as in the terminal.
- `resource_link`: arrives as `Resource: <name> (<uri>)`.
- `resource`: a file as text, at most 8 of 256 KiB each. Its content is never read as `@path` or `/name`. Binary `blob` content is refused.
- `image`: base64 `data`, at most 4. PanCode checks the bytes, not the `mimeType`.
- `audio` is refused.

## Frames of a running turn: session/update

| `sessionUpdate` | Content |
| --- | --- |
| `agent_message_chunk`, `agent_thought_chunk` | Text, split at 16 KiB. With `_meta["pancode/notice"]` it is a notice, not the model's answer. |
| `user_message_chunk` | Replayed input, and with `_meta["pancode/selfSent"]` a message PanCode sent by itself, such as a loop task. |
| `tool_call`, `tool_call_update` | A tool call. See [Tool calls](#tool-call-frames-kinds-and-limits). |
| `usage_update` | Context tokens `used` of `size`. `cost` appears only for a charge known to be paid by the user; the estimate is in `_meta["pancode/usage"]`. `_meta["pancode/context"]` is the `/context` ledger. |
| `plan` | The task board after it changed, at most 100 entries. A blocked task shows as `pending`, a cancelled one is left out; the real status is in `_meta["pancode/plan"]`. |
| `session_info_update` | A new `title`, or in `_meta`: `pancode/workspace` after Git facts changed, `pancode/notice` for a host message with `text`, `pancode/memory`, `pancode/eggs`, or `pancode/selfTurn` around a turn no prompt asked for. |
| `available_commands_update`, `current_mode_update`, `config_option_update` | Changed controls. |

`_meta["pancode/agent"]` names who produced a frame: the main agent, and on a dispatch call the workers it started. With the readouts opt-in, `_pancode/session/readouts` carries what the terminal shows for `autonomy`, `throughput`, `skills` and `retry`.

## Stop reasons of a prompt

| Outcome | Result |
| --- | --- |
| Normal end | `end_turn` |
| Cancelled | `cancelled` |
| The model refused | `refusal` |
| Output limit | `max_tokens` |
| More than 128 tool calls in one prompt, or stopped by the loop guard | `max_turn_requests` |
| Provider failure | The request fails with `turn_failed` |
| Permission wait ran out | The request fails with `permission_expired` |

The response's `_meta["pancode/turn"]` names the model and connection that answered, the time to the first token, tokens per second, and `noAnswer` with a cause when the turn ended without an answer. `_meta["pancode/usage"]` holds the prompt's figures and the session's. By default each is display text; with the `pancode/usage` opt-in each is `{fact, display, ref}`, where an unknown value stays unknown instead of zero.

**Cost ceiling.** When `safety.limits.sessionCostUsd` stops a prompt, the prompt waits and an `agent_message_chunk` with `_meta["pancode/budget"]` tells the spend, the ceiling and a suggested new one (`raiseToUsd`). Raising the setting lets it go on; a client cannot raise it over ACP.

## Tool call frames, kinds and limits

- `kind` follows the tool's class: observing and knowledge tools are `read`, search tools `search`, file changes `edit`, commands `execute`, web tools `fetch`, everything else `other`. An MCP or extension tool follows its declared action class.
- Every call that starts gets exactly one final `tool_call_update`, also when the turn is cancelled or fails. `rawOutput.notRun` says that a call never ran: `denied`, `refused`, `output_limit` or `no_checks`.
- An id is at most 128 bytes. A longer or repeated engine id is replaced by `pancode-tool-<n>`.
- `content` text is cut at 16 KiB. A finished `edit` or `write` adds `diff` blocks. Images come along, at most 4 and 256 KiB together; screenshots are also `resource_link`s.
- In `rawInput` and `rawOutput` a string is cut at 4 KiB, a whole record at 32 KiB.
- With the progress opt-in, a running call sends its output so far, so replace the shown text instead of appending. At most 64 frames per call, 250 ms apart.
- `_meta["pancode/toolTiming"].durationMs` on the final frame leaves out time spent waiting for approval.

## Permission requests over ACP

A call that needs the operator arrives as `session/request_permission` with `{sessionId, toolCall, options}`; `toolCall.toolCallId` is a call the client already shows. At `default` the [safety judge](safety-model.md#the-safety-judge) sees the ask first, so a client is asked only when the judge passes it on or the rule is for the operator alone. One request is open at a time.

| `optionId` | Effect |
| --- | --- |
| `allow-once` | Runs the call. Its name says when it grants more than this call; so does `lifetime` in the decision facts (`once`, `session` or `kept`). |
| `reject-once` | Refuses it. The model sees the refusal and goes on. |
| `reject-and-stop` | Refuses it and every waiting one, and cancels the prompt. |
| `allow-session-scope` | Offered only for a sandbox escape: allows the scope in its name for this session. |

`outcome: "cancelled"` stops the prompt too. A reply with an option that was not offered counts as malformed: the call is refused and the prompt stops. When nobody answers in time, the turn stops and the prompt fails with `permission_expired`; it is not recorded as a refusal by a person.

`_meta["pancode/decision"]` carries what the terminal's card shows: `tier`, title, consequence, reversibility, `answers`, `target`, `consequenceLines` for a command, `mutation` for a file change, and `task` with the operator's own words. `_meta["pancode/dispatchPlan"]` lists the workers of a plan, `_meta["pancode/fleet"]` a playbook. A request PanCode cannot tie to a visible tool call is refused without asking, with the reason `permission request has no bindable tool call`.

## Attended clients

A client says that a person can answer by sending these opt-ins at `initialize`. Without them there is no `ask_user` tool, a worker's ask is refused by policy, and an MCP server's form counts as cancelled. `agentCapabilities._meta["pancode/optIns"]` says for each whether it was accepted, and why not.

| Opt-in, with `version: 1` | What the client then answers |
| --- | --- |
| `pancode/interviews` with `request: "_pancode/interview/request"` | `ask_user` questions and PanCode's own cards, such as the merge of a task worktree. |
| `pancode/elicitation` with `request: "_pancode/elicitation/request"` | Forms and links of MCP servers. |
| `pancode/workerPermissions` with `withdraw: "_pancode/permission/withdraw"` | Permission asks of workers, as `session/request_permission`. |

Each may add `timeoutMs`, how long its requests may wait; `--permission-timeout` wins over it. `pancode/workerPermissions` sets it for the main agent's asks as well.

- **Interview.** The request is `{sessionId, interviewId, questions, _meta}` with up to four questions, each with up to 16 options. `_meta["pancode/interview"]` tells whether only the operator may answer (`operatorOnly`) and which option is recommended. Answer `{answers: [{question, answer, options?, value?}]}`, one per question in order, with `question` as sent; when options were chosen, `answer` joins them and any typed `value` with `; `. `{cancelled: true}`, a malformed reply and a timeout count as cancelled. `_pancode/interview/cancel` withdraws the card.
- **Elicitation.** `mode: "form"` carries `fields`, `mode: "url"` a link with its `host` and `warnings`. Answer `{action: "accept"|"decline"|"cancel", content?}`. `_pancode/elicitation/cancel` withdraws it.
- **Worker ask.** `_meta["pancode/workerAsk"]` names the run and what happens without an answer. With `fleet.permissions.mode: judge` most worker asks go to the safety judge and never reach the client. `_pancode/permission/withdraw {sessionId, requestId}` closes a card whose ask is over.
- **Unanswered worker asks** appear once per run and tool as a warning in the turn.

## Steer, queue and interrupt a running turn

- `_pancode/session/steer {sessionId, text, mode}` adds guidance. `next-slot`, the default, delivers it before the next model call; `end-of-turn` queues it as a follow-up. The answer is `{accepted, queue, refusal?}`; without a running prompt it is refused. Text is at most 16 KiB.
- `_pancode/session/queue` reads both queues. `queue_edit {sessionId, id, op}` changes one entry: `remove`, `restore` (removes it and returns its text), `move` with `delta: -1|1`, `set_kind` with `kind`, or `send_now`. An entry already gone answers `reason: "stale-entry"`.
- `queue_clear` empties both queues and returns the texts, which the client may send again.
- `_pancode/session/interrupt` cancels the prompt unless the terminal would refuse that too, for example while a permission ask waits. `session/cancel` always cancels.
- `_pancode/dispatch/steer` answers `accepted: true` when the worker's input took the message, not when the worker has read it.

## Run an operator shell line

`_pancode/session/shell {sessionId, command, excludeFromContext?}` runs the operator's `!` line: outside tool approval, for at most 5 minutes, while no prompt runs. The result has exit code, `cancelled`, `timedOut` and the last 16 KiB of output. `excludeFromContext: true` keeps the line in the session but away from the model. A read-only ceiling, or one without `bash`, refuses it.

## Events a client can subscribe to

With the `pancode/events` opt-in the server sends `_pancode/event {workspaceInstanceId, sessionId, turnId, sequence, kind, terminal, payload}`. Task text, progress text and provider errors do not cross; the payloads are built in [server-event-frames.ts](../../src/acp/server-event-frames.ts).

| Kind | Tells |
| --- | --- |
| `run.enqueued`, `run.started`, `run.progressed` | A worker's id, agent, host and progress count, capped at 256 progress frames per run. |
| `run.completed`, `run.failed` | Outcome, duration and tokens, with `_meta["pancode/runResult"]`: contract, validation and placement of the settled run. Replayed when a session loads. |
| `run.scope_notice_raised` | A warning about a worker's scope, or that its change was merged. |
| `evidence.assessed` | Whether a run passed the first time, and how many findings. |
| `job.changed` | A `/loop` job, in the shape `_pancode/jobs/list` returns. This opt-in also lets PanCode start a turn for finished background work. |
| `context.activity_changed`, `context.warning_raised`, `compaction.ended` | Context operations and the context window warning. `warning: null` clears it. |
| `safety.loop_blocked`, `safety.tool_budget_exceeded` | The loop guard or tool budget acted in this turn. |
| `provider.health_changed` | A connection's health. |

## Read session artifacts over ACP

`_pancode/artifacts/list {sessionId, categories?}` returns what `/views` lists, newest first, at most 200 rows per category. Categories: `message-path`, `accountability`, `evidence`, `run`, `dispatch`, `task-ledger`, `workspace`, `tool-output`, `screenshots`, `protected-artifact`, `compaction`, `prompt-manifest`, `audit`.

`_pancode/artifacts/read {sessionId, id, offset?, limit?, details?}` returns a page of `lines`, 2000 by default and 512 KiB at most; go on at `nextOffset`. `details: true` reads the second view when there is one. A protected artifact returns its protection record and `refused`, never the file.

## Read collectives over ACP

`_pancode/collectives/snapshot` returns the session's collectives and a `cursor`; `deltas {cursor, maxBytes?}` returns what came after it, or `resync: true` when a new snapshot is needed; `follow` turns the notification `_pancode/collectives/updated` on or off. They never write. Only a client whose `clientInfo.name` is `pancode-gui` sees everything. Any other gets no board, verdicts, directives, grants or evidence ([server-collectives.ts](../../src/acp/server-collectives.ts)).

## Watch or share control of a session

`_pancode/attach/*` joins a session another PanCode process on this machine has open in the same workspace; that session must admit attach clients (`/attach`, or `--attach`).

- `join {sessionId, role?, label?}` with `role` `observer` (default), `approver` or `pair` returns a `watchId` and the transcript so far. `_pancode/attach/update` then streams blocks, approvals and questions. At most 4 watches per connection. `leave` ends one.
- `action {sessionId, watchId, grantId, action}` acts on it: `say`, `interrupt`, `approve`, `deny` or `reply`.

`_pancode/control/*` settles who may give input when several people or agents are connected to one session. The client on stdio holds it from the start and needs none of this. `control/state` returns the holder, the links and an `ownerToken`; `link/open` adds a person or agent with its rights; `handover`, `reclaim` and `stop` move or end control; `decision/decide`, `interview/answer` and `elicitation/answer` answer an open request for a link. A request made for a link carries `_meta["pancode/control"] = {linkId, grantId}`; one from a link that does not hold control fails with code -32002. Changes arrive as `_pancode/control/update`.

## Watch sessions and runs with acp --guardian

`pancode acp --guardian --grant-file PATH [--cwd PATH]` serves a read-only observer of one repository, its linked worktrees included. The grant file holds exactly `{"repository": "<absolute path>"}` and must belong to you with no access for others (`chmod 600`). Without a valid grant the command prints `guardian access denied` and exits 1; deleting the file ends a running observer.

`_pancode/guardian/snapshot` returns `{seq, rows}`. `_pancode/guardian/subscribe` returns the same and sends `_pancode/guardian/updated {seq, rows, removed}` on each change, checked every second. A row is `{id, parentId?, attempt?, state, since}` for one session or run, with `state` one of `queued`, `working`, `waiting`, `failed`, `canceled`, `settled`, `stale` or `unknown`. Ids are hashes; no prompt, path or tool text crosses. A worker that waits for a permission shows as `working`.

## PanCode as ACP client of an external agent

A dispatch whose target is an external agent starts that agent's ACP server and speaks to it as a client ([adapter.ts](../../src/acp/adapter.ts)). Which agents exist, how to route to them and what each needs is in the [interoperability guide](../guide/interop.md).

- PanCode sends `clientInfo.name: "pancode"`, one text block per prompt and `mcpServers: []`. It offers no `fs` or `terminal`.
- A model or thinking level is set through the peer's config options. A peer that does not offer it ends the run before the prompt with `acp_model_unavailable` or `acp_thinking_unavailable`.
- A continued run reopens the peer's session with `session/resume`, else `session/load`. A peer with neither cannot be continued.
- Limits per agent under `integrations.externalAgents`: `connectTimeoutMs` 30000 for each setup request, `turnTimeoutMs` 0 (none), `stallTimeoutMs` 300000 without any update.
- Cancelling sends `session/cancel`, waits 1 second, then ends the peer's process group.
- Only the stop reason `end_turn` counts as success.
- Other failure codes: `acp_auth_required` (the message names the sign-in command), `acp_account_verification_required`, `acp_transport_error`.
- Token counts are what the peer reported. A cost without a source stays unknown.

### Permission asks of an external agent (toolGovernance)

When an external agent asks PanCode for permission, nobody is there to answer, so PanCode decides at once ([tool-mediator.ts](../../src/acp/tool-mediator.ts)). `toolGovernance` on the agent chooses how:

| Value | Decision |
| --- | --- |
| `pancode-policy`, the default | The [safety model](safety-model.md) decides as at `default` autonomy. What would ask is denied with `permission_required`. A tool PanCode cannot recognize is denied. |
| `deny-all` | Everything the peer asks for is denied. |
| `agent-managed` | Everything is approved; the peer's own policy counts. Needs `trustedUnmediated: true` in the user settings and cannot be read-only. |

PanCode selects only `allow_once`, never `allow_always`; a peer that offers no `allow_once` gets a refusal. This covers only what the peer asks about: a peer that writes without asking is not stopped, which is why a [read-only run](safety-model.md#read-only-runs) admits few of them. The run's record lists every request and its reason.

## List PanCode in the ACP registry

`assets/acp-registry/agent.json` and `icon.svg` are the entry for `github.com/agentclientprotocol/registry`: copy both into a directory named `pancode` there and open a pull request. The release build checks that the version in `agent.json` matches `package.json`.
