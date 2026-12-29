# Extensions

An extension is code that changes PanCode: it can observe a session, gate tool calls, serve tools to the model, keep state, draw in the terminal and run interviews. It runs in its own process and may do only what its manifest declares and you approved at install. Skills, agents, prompts and playbooks belong in a [plugin](plugins.md) instead; a package that needs both ships as two ([Pairing](#pairing-with-a-plugin)).

| I want to | Go to |
| --- | --- |
| install, update, disable or remove an extension | [The hub](panhub.md) |
| write and test one | [Authoring](#authoring), [Extension API](sdk.md) |
| refuse or change tool calls with a script, without an extension | [Hooks in hooks.yaml](hooks.md) |

## Package manifest

The manifest is `pancode-extension.yaml`, `.yml` or `.json` in the package root. An unknown key is an error unless [`ignorable`](#ignorable-fields) lists it.

| Key | Rule |
| --- | --- |
| `id` | Required. 2 to 80 characters: `a-z`, `0-9`, `.`, `_`, `-`, alphanumeric at both ends. With command tools no `.` and no `__`. |
| `version`, `description` | Required text. |
| `name` | Default `id`. |
| `license` | An SPDX expression of at most 128 characters. `extensions validate` warns `extension_license_missing` without it. |
| `compatibility.pancode` | A version range such as `>=0.9.0`. Outside it the package does not install, and an installed one stays listed but inactive. |
| `runtime` | The code and all it may do. See [Runtime api 2](#runtime-api-2). |
| `capabilities.tools` | 1 to 32 [command tools](#command-tools). |
| `plugin` | The plugin this extension serves. See [Pairing](#pairing-with-a-plugin). |
| `ignorable` | Fields an older PanCode may skip. |

`runtime` and `capabilities` are optional: a manifest beside a [`hooks.yaml`](hooks.md) is a complete extension. `skills`, `prompts`, `agents`, `playbooks` and `resources` are refused, and so is a `plugin.json` in the same root.

### Ignorable fields

`ignorable` lists up to 32 field paths a PanCode that does not know them may skip with a warning, instead of refusing the package. A path is dotted, without list indexes: `runtime.tools.readOnly`. List only fields the package is still correct without. A field PanCode knows is enforced whether or not it is listed.

## Runtime api 2

The `runtime` block declares a Node program that PanCode starts from a private, verified copy of the package. It answers events and returns data; PanCode draws and applies.

```yaml
id: lab-guard
version: 1.0.0
description: Refuse writes to protected paths.
license: Apache-2.0
compatibility: { pancode: ">=0.9.0" }
runtime:
  api: 2
  entrypoint: runtime/extension.ts
  commands:
    - { name: protect, description: Protect a path against write and edit calls. }
  hooks:
    - { on: before_tool, tools: [write, edit], timeoutMs: 250, onTimeout: block, onError: block }
  access: [tool-args]
  state: { store: true }
```

```typescript
import type { ExtensionApiV2 } from "pancode/sdk/extension";

export default function extension(api: ExtensionApiV2): void {
	api.handle("protect", async (args, ctx) => {
		const path = args.trim();
		const current = await ctx.store.get<string[]>("protected");
		const paths = [...new Set([...(current.value ?? []), path])];
		const saved = await ctx.store.set("protected", paths, { ifVersion: current.version });
		return { text: saved.ok ? `Protected ${path}` : "The store changed; retry protect." };
	});
	api.hook("before_tool", async (event, ctx) => {
		const args = event.point === "before_tool" ? event.args : undefined;
		const path = args !== null && typeof args === "object" && "path" in args ? args.path : undefined;
		const { value = [] } = await ctx.store.get<string[]>("protected");
		return typeof path === "string" && value.includes(path)
			? { effects: [{ kind: "block_tool", reason: `${path} is protected` }] }
			: {};
	});
}
```

What the code registers must equal what the manifest declares, or the runtime fails at start. PanCode never installs dependencies, so ship every file the code needs.

| `runtime` key | Rule |
| --- | --- |
| `api`, `entrypoint` | `2`, and a `.mjs`, `.ts` or `.mts` file inside the package. |
| `commands` | Up to 32 `{ name, description, timeoutMs, replaces }`, run as `/ext:<id>:<name>`. `timeoutMs` is 100 to 300000, default 30000. |
| `events` | What the code observes; see [Events](#events-an-extension-can-observe). |
| `watch` | Up to 8 workspace-relative globs. Requires the `fs_changed` event, and the event requires it. |
| `hooks` | Up to 16; see [Runtime hooks](#runtime-hooks-gates-in-extension-code). |
| `tools`, `promote` | Up to 32 tools, up to 4 of them promoted; see [Runtime tools](#runtime-tools-tools-the-model-can-call). |
| `ui` | Any of `status`, `band`, `card`, `toast`, `panel`, `interview`. |
| `workspaces` | Up to 4; see [Workspaces and skins](#workspaces-and-skins). |
| `keys` | Up to 2 `{ key: alt+<letter>, action, label }`. A key or menu letter already in use is refused, and `/extensions` names the holder. A second press within 400 ms arrives as `key: "double"`. |
| `access` | Content the code may see: `prompt`, `tool-args`, `tool-results`, `assistant-text`. Without a class the matching event field is absent. |
| `permissions` | `fs.read`: `workspace`, `home` or a path. `fs.write`: `store` or a workspace-relative directory, never the workspace root or `.pancode`. `exec`, `net`: default false. Up to 16 entries each. |
| `state` | `session` and `store`, default false. `ctx.state` belongs to the session (256 KiB), `ctx.store` to the extension on this machine (1 MiB); 256 keys each, and `set` takes `ifVersion`. |
| `services` | `embedding`, `model`, `store`; see [Services](#services-model-completions-embeddings-and-the-store). |
| `binaries` | Up to 2 programs; see [Programs](#programs-an-extension-downloads-and-runs). |
| `config` | Up to 24 `{ key, type, default, description, options }`, read as `ctx.options`. No setting overrides the defaults. |

### Events an extension can observe

`session_open`, `session_close`, `turn_start`, `turn_end`, `tool_end`, `permission_requested`, `permission_resolved`, `dispatch_started`, `dispatch_completed`, `dispatch_failed`, `compaction_end`, `budget_alert`, `safety_blocked`, `fs_changed`, `workspace_enter`, `workspace_leave`, and one `{ tick: <duration> }` of 5 seconds to one hour. An observer cannot block and has 2 seconds. The fields of each event are in [public-api-v2.ts](../../packages/sdk/src/extension/public-api-v2.ts).

## Runtime hooks: gates in extension code

A runtime hook is awaited before PanCode goes on, so it can refuse or change what happens. `runtime.hooks` entries have:

| Field | Rule |
| --- | --- |
| `on` | `prompt_submit`, `before_tool`, `after_tool`, `turn_start` or `turn_end`. |
| `tools` | Tool points only, up to 32: exact names, `mcp_*` for every MCP tool, `mcp_<server>__*` for one server's. |
| `timeoutMs` | 50 to 2000, default 250. |
| `onTimeout`, `onError` | `pass` (default) or `block`. `block` is refused at `turn_end`. |

`block` refuses the prompt, the call or the turn, and only warns at `after_tool`. A hook that misses three deadlines in a row in the session is disabled until the next `/reload extensions`; a disabled `onTimeout: block` gate stays closed.

| Point | Effects it may return, at most 8 |
| --- | --- |
| `prompt_submit` | `rewrite_prompt` (needs `access: prompt`), `block_prompt`, `notify_operator`, `pin_context` |
| `before_tool` | `block_tool`, `annotate_tool_result`, `protect_path`, `require_tool`, `lock_tools`, `rewrite_tool_input` (needs `access: tool-args`) |
| `after_tool` | `annotate_tool_result`, `protect_path`, `require_tool`, `lock_tools`, `pin_context` |
| `turn_start` | `inject_reminder`, `require_tool`, `lock_tools`, `notify_operator`, `pin_context` |
| `turn_end` | `inject_reminder`, `request_continuation`, `notify_operator` |

- An effect at another point fails with `effects[<n>] '<kind>' does not apply at <point>`, and `onError` decides.
- No effect grants what the safety rules deny. A rewritten input is checked against the tool's schema and admitted again.
- `require_tool` with the package's own tool needs the full name `extension_<id>__<tool>` and the tool under `runtime.promote`.
- With `access: tool-args`, tool events also carry `target` (the file after links) or `dispatch` (the workers a call starts and where they write).
- `origin` in the prompt and turn events is `operator`, `continuation`, `job` or `peer`. `turnId` is the same in all events of one turn. A continuation's `prompt_submit` carries `lastToolCall`.
- `model` has `id`, `connection`, `contextWindow`, `thinkingLevel`, `promptCaching` and `tier` ([model tiers](configuration-and-connections.md#model-tiers)). It can be absent.

### Runtime hooks on dispatched workers

`before_tool` and `after_tool` hooks also gate native workers: the worker holds the call and the dispatching process runs the hook, with the worker's own model in the event. Pins and required package tools do not apply to a worker.

A worker that cannot hold its calls is refused when a hook with `onError: block` or `onTimeout: block` applies:

| Worker | Refused when |
| --- | --- |
| A CLI runtime or an ACP agent | any blocking tool hook is installed |
| `claude-sdk` | a blocking hook matches one of its tools |
| Native | a blocking hook past the 64 a worker carries matches one of its tools |

The message names the extension and says to route the worker to an http connection. `pancode fleet run` checks every step before the first starts. `fleet run`, `run --agent`, `context wiki` and `context init` start their own extension host; when it fails and a blocking hook applies, no worker is dispatched, and `context init` uses its heuristic instead.

### Pinned context

`{ kind: "pin_context", text }` keeps one block of at most 8192 bytes per extension in the model's view, through compaction and resume. A new value replaces the old, and empty text clears it. The block is sent only when it changed or a compaction dropped it, so returning the same text every turn costs nothing. `/new` starts without it.

## Runtime tools: tools the model can call

A tool in `runtime.tools` is served by the running extension. The model calls it as `extension_<id>__<name>` through the [gateway](tool-usage.md).

| Field | Rule |
| --- | --- |
| `name` | `a-z`, `0-9` and single `_`, at most 40 characters. |
| `description`, `inputSchema` | At most 1000 characters; a schema of type `object`. |
| `actionClass` | `execute` (default) is judged like any command. `read` runs without an ask and is refused with `exec`, `binaries` or a workspace write root. `write` is admitted as a workspace write; it needs a workspace write root and no `exec` or `binaries`. |
| `readOnly`, `idempotent` | Such a tool counts toward repeated identical calls. After a failed change, PanCode holds the later changes of the same response: a `readOnly` tool is never held, and its own failure holds nothing. Default true and false for a `read` tool, else false. |
| `timeoutMs` | 100 to 300000, default 30000. |

The handler returns `text` (at most 200 KiB) and optionally `data`, `isError`, `card`, `interview`, `summary` and `pipelineDone`. A tool that returns an `interview` waits for the operator, and the answers become its result. `pipelineDone: true` ends a [step pipeline](extensions-and-sharing.md#one-step-per-turn).

### Promoted tools

`runtime.promote` puts up to 4 of the package's tools directly into every request, so the model calls them without the gateway and a hook can require them. Description and schema together may hold 2048 bytes. A session attaches 8 promoted tools, in package id order; the rest stay behind the gateway. Workers never get them.

### Compact tool results

With `summary` (at most 2048 bytes) the model sees the summary and a `detail_ref: xd_...` instead of `text` and `data`. It reads the full result with `gateway(op="call", capability="detail", args={ref: "xd_..."})`, in pages of 12,000 bytes; `offset` gets the next. Details stay readable after compaction, after resume, and when the extension is gone.

## Services: model completions, embeddings and the store

A service is declared under `runtime.services`, approved with the install, and reached only while a handler runs.

| Declaration | Gives | Limits |
| --- | --- | --- |
| `embedding: true` | `ctx.embed({ inputs, task, expectedProfileIdentity })` with the model of [semantic search](semantic-context.md) | 8 inputs a call |
| `model: { sessionTokens, maxOutputTokens }` | `ctx.complete({ system, messages, maxOutputTokens, temperature })`, text only | `sessionTokens` at most 2,000,000, `maxOutputTokens` at most 32,000, 2 calls at once, 64 messages |
| `store: { read: [tags], write: [tags] }` | `ctx.blobs.list`, `stat`, `get`, `put` on those tags of the [store](panstore.md) | 16 tags; `get` returns at most 192 KiB; a tag must exist; `put` is refused in a read-only session |

Worker hooks never get `complete` or `blobs`.

### Assign the model an extension uses

`ctx.complete` is refused until you assign a model; an attended session asks for it at the first call.

```bash
pancode extensions services <id>                                   # what it declares and what is assigned
pancode extensions services <id> --model <connection>/<model> [--session-tokens <n>]
pancode extensions services <id> --clear
```

A metered connection also follows the [rules for metered calls](sandbox-and-safety.md#metered-api-calls). `--session-tokens` can only lower the declared budget. The endpoint is recorded: when the connection later leads elsewhere, calls fail with `approval needed again: ...` until you assign again.

## Programs an extension downloads and runs

`runtime.binaries` pins up to 2 programs by checksum. PanCode downloads the one for the platform at install, keeps it under `<dataDir>/tools/ext/<id>/`, and runs only that copy.

```yaml
runtime:
  binaries:
    - name: player
      version: 1.4.0
      license: MIT
      homepage: https://example.org/player
      env: [PLAYER_THEME]
      downloads:
        linux-x64: { url: https://example.org/player-1.4.0-linux-x64.tar.gz, sha256: <64 hex>, archive: tar.gz, member: player }
```

- Platforms: `linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`, `win32-x64`. `archive` is `raw` (default), `zip` or `tar.gz`. Up to 4 `documents` `{ name, url, sha256 }` and 8 `env` keys, none of them a loader, shell or `PANCODE_` variable.
- `ctx.binaries.run(name, args, { env, timeoutMs })` works from a command, an action or a tool call only: 64 arguments of 4 KiB, 1 to 10000 ms (default 5000), 64 KiB of each output stream.
- The program runs outside the extension's sandbox, unless [`safety.confine`](sandbox-and-safety.md) names `extension:<id>`.
- A read-only session does not start an extension that declares `binaries`.
- When a download fails the install stands; install again to retry it.

## Interface

A handler returns views as data: trees of `box`, `text`, `markdown`, `kv`, `table`, `list`, `steps`, `board`, `tree`, `progress`, `spark`, `badge`, `actions`, `art`, `divider` and `spacer`, at most 6 levels and 400 nodes. A view past the bounds is dropped.

| Slot | Size |
| --- | --- |
| `status` | One line of 160 characters in the footer |
| `band` | 3 rows above the prompt; its actions run as `<leader> 1` to `<leader> 9` |
| `card` | 24 rows in the transcript; `/extensions card <n>` opens a longer one whole |
| `toast` | 200 characters |
| `panel` | An overlay |

Only a command or an action may open a panel, enter a workspace, start an interview, or fill or submit the prompt; a tool may start an interview. Hooks and observers may only update what is shown. `text` is always required for a command and is what a headless run prints. Nothing drawn reaches the model.

### Workspaces and skins

A workspace is a screen layout the extension takes over while you are in it: `{ id, title, regions, board, skin, keys }`, with regions `header`, `board`, `islands`, `rail` and `footer`, and up to 12 leader keys of one letter or digit. A handler enters it with `workspace: { enter: <id> }`; you leave with `/extensions leave`. A skin is a JSON file with palette colors, a brand glyph and agent labels; error, warning, approval and composer colors cannot change, and every color needs a contrast of 4.5. Both exist in the terminal only.

### Interviews

An interview is a form of steps, each with up to 4 questions of kind `single`, `multi` or `text` and up to 12 options. The handler `api.interview(id, handler)` gets the answers of a step and returns the next `{ step }` or `{ done: true, text }`.

```text
{ "id": "gate", "step": "confirm", "answers": { "choice": "revise" }, "notes": { "choice": "tighten Task 1" }, "nav": "next" }
{ "id": "gate", "step": "confirm", "answers": { "choice": "use five sources" }, "other": { "choice": true }, "nav": "next" }
```

`answers` holds option values, `notes` text typed beside an option, `other` the questions answered with free text. A cancel has `nav: "cancel"` and a `reason`: `operator`, `headless` (nobody can answer), `preempted` or `unscripted`.

#### Checkpoints and scripted answers

A question may carry `checkpoint`, an id such as `plan-introduction`, by which a headless `pancode run --answers <file>` answers it. The file may also match the question's `label` or text; its `choice` names option labels, not values ([file format](commands-and-modes.md#script-the-author-with---answers)). A scripted step arrives with `scripted: { file, rules }`. A question the file does not answer cancels the step with `reason: "unscripted"`, and the run exits with status 5.

## Command tools

A command tool in `capabilities.tools` is a script run once per call, with no process that stays. It suits a stateless calculation.

```yaml
id: local-analysis
version: 1.0.0
description: Local analysis tools.
capabilities:
  tools:
    - name: summarize
      description: Return the count and sum of supplied measurements.
      runtime: node
      entrypoint: tools/summarize.cjs
      inputSchema:
        type: object
        properties:
          values: { type: array, items: { type: number }, maxItems: 1000 }
        required: [values]
        additionalProperties: false
```

```javascript
const { values } = JSON.parse(process.argv[2]);
console.log(JSON.stringify({ count: values.length, sum: values.reduce((sum, value) => sum + value, 0) }));
```

- **Call.** `gateway(op="call", capability="extension_local-analysis__summarize", args={values:[1,2,3]})`. The full name must fit 64 characters. An agent gets the tool by that name in `tools.required` or `tools.optional`.
- **Run.** `node -- <entrypoint> <json>` or, with `runtime: python3`, `python3 -I <entrypoint> <json>` and `sys.argv[1]`, in the workspace, without a shell. The entrypoint is a plain file in the package, no link.
- **Result.** Stdout must be exactly one JSON value; diagnostics go to stderr. A non-zero exit is an error.
- **Limits.** Input 64 KiB. `timeoutMs` default 120000, at most 300000. `maxOutputBytes` default 600000, at most 1048576, stdout and stderr together.
- **Schema.** `type`, `description`, `properties`, `required`, `additionalProperties`, `items`, `enum`, `minimum`, `maximum`, `minLength`, `maxLength`, `minItems`, `maxItems`, at most 12 levels. Every object needs `properties` and `additionalProperties: false`.
- **Safety.** It is admitted as the `bash` call it stands for, in the same [sandbox](../architecture/safety-model.md#the-main-session-sandbox), with `unsandboxed: true` to ask for a run outside. Every command tool counts as an execute action.
- **Changes.** The tools of a session are fixed at its start. A new or changed command tool needs a restart; a changed or disabled package refuses its calls with `... restart after reviewing its installation`.

## Capability envelope

The capability envelope is what you approve at install: commands, prompts taken over, state, services, events and timer, watched paths, hooks, tools with their action class, promoted tools, UI slots, workspaces, keys, content access, file roots, programs, `exec` and `net`. PanCode stores its SHA-256 and checks it at every load.

- An update first lists what the new envelope reaches beyond the approved one. A changed `actionClass` counts in either direction. The same or a smaller envelope adds nothing to approve.
- When the manifest changes between review and install: `extension capability envelope differs from the one reviewed; review a fresh plan`.
- When an installed manifest no longer matches: `installed extension capability envelope differs from the one recorded at install`. The package is inactive until you reinstall it.
- `pancode extensions validate <path>` prints the envelope and its digest.

## Workspace trust for project extensions

An extension in the project's `.pancode/extensions/` loads only after you approve it for this workspace. Until then it reads `untrusted`, contributes nothing and does not hide your user copy.

```bash
pancode config trust plugins                  # show the plugins and extensions and a hash
pancode config trust plugins --hash <sha256>  # approve them
pancode config trust plugins --revoke
```

`/trust` does the same in the terminal. The approval names each package with its content and source, so a changed or new package asks again; disabling or removing one does not. It takes effect at `/reload extensions`. Your own `pancode hub install <package> --project` approves what it wrote, unless the project already held packages you had not approved. An archive import never approves. The model can never run `pancode config trust`.

## Confinement

A runtime reads its package copy, its store and the declared read roots, and writes only the declared write roots. `/extensions` shows a **Confinement** line with what holds for each running extension.

| Host | What confines the runtime |
| --- | --- |
| Linux with `bwrap`, macOS with Seatbelt | OS sandbox: write roots only, no network without `net: true`, credentials and secret files hidden, PanCode's config, `.pancode/data/` and `.pancode/worktrees/` hidden, `.pancode` and `.git` read-only, no new Unix sockets unless `safety.sandboxUnixSockets: allow` |
| No OS sandbox, Windows included | Node permission flags only, which stop mistakes and not hostile code; `net: false` is not enforced. With `safety.sandbox: required` the runtime does not start |

- A declared write directory that does not exist is created when a command, a hook or a tool that is not read-only first runs, and removed at the end when it is still empty.
- In a read-only session a runtime may write only its store. One with `exec` starts only under bubblewrap, one with `binaries` not at all.
- An extension cannot hide a file from the main agent: the agent's shell runs as the same user.

## Pairing with a plugin

An extension with `plugin: <name>` serves that plugin. A command with `replaces: prompt` then answers `/<plugin>:<name>` in place of the plugin's prompt, as long as the plugin is installed and enabled. When the extension is absent, disabled or muted, the plugin's own prompt answers. `ctx.snapshot.plugin` tells the code which plugin is in effect. Install both: `pancode hub install plugin:<name>` and `pancode hub install extension:<name>`.

## Running and managing runtimes

```bash
pancode hub install examples/extensions/lab-status --project
pancode extensions run lab-status dashboard
pancode extensions run lab-status dashboard --json -- results/local-record.json
```

`pancode extensions run <id> <command>` runs one command without a session and prints its text, or with `--json` an object with `extensionId`, `command`, `generation`, `provenance` and `output`. `extension <id> has no eligible operator command '<command>'` means it is not installed, not approved, disabled or has no such command.

| In a session | Does |
| --- | --- |
| `/ext:<id>:<command> [text]` | Runs a command; also in `pancode run` and over ACP, without a model turn. While a turn runs: `PanCode is busy; run it again once the current turn finishes` |
| `/extensions` | Lists packages with state, failures, commands and confinement |
| `/extensions mute <id>`, `unmute <id>` | Silences an extension for this session, its gates included |
| `/extensions dev [folder]` | Loads a package you are writing |
| `/reload extensions` | Loads what was installed, updated, enabled or approved since the start, restarts every runtime, and waits for the end of a turn |

- Runtimes run in the terminal, `pancode run`, ACP, `fleet run` and `run --agent`, never inside a worker. A package with only commands starts at its first command.
- At most 8 run at once: `operator runtime limit is 8; disable another runtime and reload`.
- Installing or enabling from another terminal changes nothing in a running session before `/reload extensions`. Disabling, removing or changing a package stops its runtime within about 30 seconds, and its blocking hooks stay closed until the reload.

### Limits of a runtime

| What | Limit |
| --- | --- |
| Start, activation | 5 s each |
| Observer, action, interview step | 2 s |
| Requests at once | 8 |
| Command argument | 16 KiB |
| Answer | 256 KiB, 32,768 characters of text; a command's 1.25 MiB and 1 MiB |
| Stdout and stderr | Discarded; more than 64 KiB in total stops the runtime |
| Messages | 256 a second |

A handler that throws fails only its request. A protocol error, an exit or a passed limit of the channel stops the runtime. `/extensions` shows the reason.

## Repair an extension that does not load

`pancode hub list --kind extension --all` shows each copy with its state and diagnostic. PanCode checks the whole package against the digest recorded at install.

| Diagnostic | Way out |
| --- | --- |
| `installed extension content drift detected ...` | `pancode hub install <source> --force`; the changed files move to a backup folder beside the package |
| `extension install state is corrupt: ...` or `is absent` | The same; a corrupt `state.json` is kept as a copy |
| `untrusted` | [Approve it](#workspace-trust-for-project-extensions) |
| `requires PanCode '<range>'` | Update PanCode or the extension |

Packages are in `<configDir>/extensions/<id>/` or `.pancode/extensions/<id>/`, recorded in `plugins/state.json` beside it. A valid project copy wins over the user copy, also when it is disabled.

## Authoring

```bash
pancode extensions init lab-guard --template hook   # status, hook, panel, tool or workspace
pancode extensions validate .pancode/dev/extensions/lab-guard
pancode extensions test .pancode/dev/extensions/lab-guard
pancode extensions discover <folder>                # every package in a folder; exits 1 when one is invalid
```

Types, the test host and the limits of `validate` and `test` are in the [Extension API](sdk.md).

A folder under `.pancode/dev/extensions/<id>/` is loaded by the terminal session itself when the workspace's project extensions are approved; otherwise, and for a folder elsewhere, enter `/extensions dev <folder>`. You approve its envelope once per session. Each save is loaded at the end of the turn; one that does not build keeps the last good copy, and a wider envelope asks again. A dev package needs `runtime.api: 2` and may have no `hooks.yaml` and no command tools. Install the finished package with `pancode hub install <path>`.

`extensions test`, `extensions validate` and `archive import` run or install package code, so a model's shell call to them asks you, and is denied when nobody is there.

Worked examples: [examples/extensions](../../examples/extensions/README.md).
