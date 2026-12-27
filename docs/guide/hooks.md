# Hooks in hooks.yaml

A `hooks.yaml` file runs a command, injects a reminder or applies an effect at a fixed point of a turn: before a tool call, after it, when a turn starts or ends, or at compaction. A hook can refuse a call or add to what the model reads. It cannot allow what the safety rules deny. A decision that needs state or an interface belongs in an [extension runtime hook](harness-extensions.md#runtime-hooks-gates-in-extension-code).

## Add a hook: refuse a write before it runs

Put this in `.pancode/hooks.yaml`. The file is a list of hooks, or a map with a `hooks` list and `version: 1`. Without `version` it is version 1; a file with another version is refused whole, because it needs a newer PanCode.

```yaml
- id: raw-data-is-read-only
  on: before_tool
  tools: [write, edit]
  kind: command
  argv: [python3, scripts/guard_raw.py]
- id: units
  on: turn_start
  kind: prompt
  message: State units for every measurement.
```

The script `guard_raw.py` in the folder `scripts` reads the event on stdin and exits 2 to refuse the call; its stderr is the reason the model reads:

```python
import json, os, sys

event = json.load(sys.stdin)
path = os.path.realpath(os.path.join(event["cwd"], event["tool_input"].get("path", "")))
if path.startswith(os.path.realpath("data/raw") + os.sep):
    print("data/raw is measured data; write to data/derived instead", file=sys.stderr)
    sys.exit(2)
```

Approve the file with `pancode config trust hooks`, start PanCode or run `/reload extensions`, and check with `pancode config inspect`.

## Where hooks.yaml lives and who trusts it

| File | Origin | Trust |
| --- | --- | --- |
| `<extension root>/hooks.yaml` | `extension` | Approved with the extension's install; the bytes verified then are the ones used. |
| `<configDir>/hooks.yaml` (`~/.config/pancode/hooks.yaml`) | `user` | Yours, so no approval. |
| `.pancode/hooks.yaml` | `project` | `pancode config trust hooks`, or `/trust` in the terminal. |
| `.pancode/hooks.local.yaml` | `project.local` | The same approval. |

- When two hooks have the same `id`, the lower row in this table wins and PanCode reports the other as overridden.
- `pancode config trust hooks` prints both project files, the scripts they name and a hash. `--hash <sha256>` approves exactly those bytes. A script is covered when the file names it by a relative path with a `/`, not by a bare file name; an edit to it asks again.
- An unapproved file is skipped with `... is untrusted; project hooks ignored. Review with pancode config trust hooks.` When an approved file changes during a session, its hooks stop running until you approve it again and run `/reload extensions`.
- Hooks load at start and at `/reload extensions`.
- To bring over hooks of Claude Code or Codex, see [Interop](interop.md#inbound-review-and-adopt-foreign-resources).

## Hook events and the effects each can apply

| `on` | When | `prompt` | `command` output | `effect` kinds |
| --- | --- | --- | --- | --- |
| `before_tool` | Before a tool call runs | no | `annotate` | `block_tool`, `annotate_tool_result`, `require_tool`, `lock_tools`, `protect_path`, `request_approval` |
| `after_tool` | After it ran, before the model reads the result | no | `annotate` | `annotate_tool_result`, `require_tool`, `lock_tools`, `protect_path` |
| `turn_start` | Before the turn's first request | yes | `reminder` | `inject_reminder`, `notify_operator`, `require_tool`, `lock_tools` |
| `turn_end` | Once per `turn_start`, when nothing carries the turn on | yes | `reminder` | `inject_reminder`, `request_continuation`, `notify_operator` |
| `on_compaction` | At compaction, in the background | no | `none` only | none |

A hook that asks for an effect its event cannot apply is refused at load, and the message names the events that can. A `turn_end` hook that continues the turn runs again at the new end. A turn the agent declared finished is not continued.

Dispatched workers never run `hooks.yaml` hooks. Only an extension's runtime tool hooks reach them.

## Hook fields: command, prompt and effect

| Field | Kind | Rule |
| --- | --- | --- |
| `id` | all | Optional; the default is `<extension id or origin>.<kind>.<hash>`. |
| `on`, `kind` | all | Required. `kind` is `command`, `prompt` or `effect`. |
| `tools` | all | Exact tool names, for the tool events. Without it the hook runs for every tool. No wildcards. |
| `enabled` | all | Default `true`. |
| `once: session` | all | `turn_start` only: runs on the first turn of each session. |
| `message`, `severity` | `prompt` | The message is cut to 2,000 characters. `severity` is `info` (default), `advisory`, `warn` or `hard-block`. |
| `effect` | `effect` | `{ kind, ... }`: `message` and optional `severity` for `inject_reminder` and `annotate_tool_result`; `reason` and `severity: hard-block` for `block_tool`; `path` and `reason` for `protect_path`; `toolName` for `require_tool`; `message` for `request_continuation`; `message` and `key` for `notify_operator`; `reason` for `request_approval`; nothing for `lock_tools`. |
| `argv` | `command` | Program and arguments, run without a shell. |
| `cwd` | `command` | Default the workspace; must lie under it. |
| `timeoutMs` | `command` | Default 2000, clamped to 100 through 5000. |
| `as` | `command` | `annotate`, `reminder` or `none`: what becomes of the output. The default is in the table above. |
| `eventName` | `command` | Another name for the event in `hook_event_name`. |
| `dialect` | `command` | `claude-code` or `codex`; see [below](#run-a-claude-code-or-codex-hook-script-dialect). |

`request_approval` asks you before the call runs, on the same card and with the same refusals as any ask: contained `yolo` sends it to the safety judge, and a headless run refuses it.

## What a hook command reads on stdin

One JSON object:

| Field | Present |
| --- | --- |
| `version` | always, 1 |
| `hook_event_name`, `cwd` | always |
| `session_id`, `turn_id`, `run_id` | when known |
| `tool_name`, `tool_input` | at the tool events |
| `tool_response` | at `after_tool`: the result's details. Left out, with `tool_response_omitted: true`, when the object would pass 256 KiB. |
| `prompt` | at `turn_start` |
| `last_assistant_message` | at `turn_end` |

## Hook exit codes, output and timeouts

| Result | `before_tool` | `after_tool` | `turn_start` | `turn_end` |
| --- | --- | --- | --- | --- |
| Exit 2 | refuses the call | warns on the result | refuses the turn | continues the turn |
| Any other exit | output goes where `as` says | same | same | same |
| Timeout | refuses the call: `hook <id> timed out after <n>ms` | nothing | nothing | nothing |
| Cannot start | refuses the call: `hook <id> failed to launch` | nothing blocks | nothing blocks | nothing blocks |

The reason for exit 2 is stderr, else stdout, else `blocked by hook <id>`. Otherwise the output is stdout, else stderr. Both are cut to 4,000 characters.

The tool result or the turn waits for its hooks, one after another; the terminal stays responsive. Esc cancels the turn and not a hook command already running.

## Run hooks in the sandbox

Hook commands run on the host by default. With `hooks` in [`safety.confine`](sandbox-and-safety.md), commands of project and extension hooks run in the main-session sandbox without network, and are refused when the host has no sandbox backend. Commands of your own `<configDir>/hooks.yaml` always run on the host.

## Run a Claude Code or Codex hook script: dialect

`dialect: claude-code` or `dialect: codex` gives the script that agent's tool names and `tool_input` shapes, and reads its JSON answer. Tools the agent has no name for keep PanCode's name and arguments.

| PanCode tool | `claude-code` | `codex` |
| --- | --- | --- |
| `bash` | `Bash` | `Bash` |
| `read` | `Read` | |
| `write` | `Write` | `apply_patch`, the patch text in `command` |
| `edit` | `Edit`, `MultiEdit`, or `NotebookEdit` for notebook cells | `apply_patch` |
| `find` | `Glob` | |
| `grep` | `Grep` | |
| `ls` | `LS` | |
| `web_fetch` | `WebFetch` | |
| `dispatch` | `Task` | |

A JSON object on stdout at exit 0 decides:

| Answer | Effect |
| --- | --- |
| `continue: false` with `stopReason` | Refuses the call or the turn; a warning at `after_tool` |
| `hookSpecificOutput.permissionDecision: deny` | Refuses the call |
| `permissionDecision: ask` | Asks you, as `request_approval` does |
| `permissionDecision: allow` | Grants nothing beyond PanCode's own rules |
| `decision: "block"` with `reason` | What exit 2 does |
| `updatedInput` | Refuses the call, because PanCode does not apply the rewrite |
| `additionalContext` | An annotation, or a reminder at `turn_start` |

## See whether a hook ran

`pancode config inspect` lists every loaded hook with its file and the overridden and refused ones with the reason. Its `hook-runs` entry counts the workspace's runs of the last seven days by outcome. Each run is journaled as `hook.ran` with the hook id, origin, event and outcome: `emitted`, `command-ok`, `command-failed`, `command-timeout`, `skipped` (no longer trusted) or `failed`. A command's record also has its duration, limit, exit code and whether it ran confined.

Source: [hooks.ts](../../src/domains/middleware/hooks.ts), [hooks-io.ts](../../src/domains/middleware/hooks-io.ts), [hook-dialect.ts](../../src/domains/middleware/hook-dialect.ts).
