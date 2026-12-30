# Tool Usage Reference

What each tool takes, does and refuses. The schemas are in `src/tools/`; `gateway(op="describe", capability="<name>")` prints one.

## Quick start

You never call these tools yourself. Ask in plain words, and the agent picks the tool.

- To limit what the agent may use, start it with `pancode --allow-tools read,grep,find,ls`; `--delegate-tools` limits its workers. See [Operator tool allowlists](commands-and-modes.md#operator-tool-allowlists-in-interactive-sessions).
- `/views` shows what the tools produced: the transcript, tool output, finished runs and evidence. A result that was cut for the model stays readable there in full.
- What a call may do without asking is in [Sandbox and safety](sandbox-and-safety.md).

## The tool surface at a glance

| Purpose | Tools |
| --- | --- |
| Read and search the workspace | [`read`](#read-page-through-a-file-with-offset-limit-and-tail), [`grep`](#grep-search-file-contents-with-ripgrep), [`find`](#find-locate-files-and-directories-by-glob-pattern), [`ls`](#ls-list-one-directory), [`count`](#count-words-lines-and-bytes-of-one-file), [`code_nav`](#code_nav-navigate-the-codemap) |
| Change the workspace | [`edit`](#edit-exact-text-replacements-in-one-file), [`write`](#write-create-or-overwrite-a-whole-file), [`bash`](#bash-run-a-shell-command), [`run_script`](#run_script-stream-a-scientific-processing-step-to-disk), [`store`](#store-keep-results-and-datasets-outside-the-working-tree) |
| Prove something works | [`verify`](#verify-run-declared-verification-checks), [`evidence`](#evidence-inspect-canonical-evidence-and-trust-status), [`tasks` (op `limit`)](#tasks-op-limit-record-what-a-turn-could-not-verify), [`finish`](#finish-declare-how-the-turn-ended) |
| Delegate and supervise work | [`dispatch`](#dispatch-run-bounded-tasks-on-fleet-agents), [`monitor`](#monitor-observe-guide-cancel-or-answer-dispatched-work), [`graph`](#graph-edit-an-open-collective-plan), [`job`](#job-and-loop-repeat-a-prompt-poll-a-command-or-wait-for-an-event), [`ledger`](#ledger-coordinate-peer-workers-through-typed-entries), [`agents`](#agents-one-hop-cross-session-agent-mail), [`terminal`](#terminal-manage-window-tabs-and-panes-by-name) |
| Track and record decisions | [`tasks`](#tasks-the-session-task-board), [`decide`](#decide-record-a-design-decision), [`artifact`](#artifact-plans-reviews-and-reports), [`memory_note`](#memory_note-keep-a-note-for-later-sessions), [`memory_recall`](#memory_recall-search-task-lesson-and-note-memory), [`scratchpad`](#scratchpad-panoss-per-repository-working-scratchpad) |
| Look things up | [`gateway`](#gateway-discover-and-call-secondary-capabilities), [`pancode_docs`](#pancode_docs-retrieve-bundled-documentation-through-the-gateway), [`pancode_hub`](#pancode_hub-inspect-the-component-catalog-through-the-gateway), [`context`](#context-workspace-skill-activation-and-recall), [`git`](#git-typed-inspection-staging-and-commits), [`data`](#data-inspect-structured-files-through-the-gateway) |
| Reach outside the machine | [`web_read` and `web_fetch`](#web_read-and-web_fetch-read-web-pages-or-make-full-http-requests), [`browser`](#browser-drive-a-headless-browser-session), [`credential_present`](#credential_present-check-environment-or-file-for-a-credential-key), [`fleet_transfer`](#fleet_transfer-copy-files-between-fleet-hosts) |
| Talk to the operator | [`ask_user`](#ask_user-host-owned-operator-interviews), [`page_operator`](#page_operator-push-a-short-alert-to-attached-operators), [`report`](#report-draft-a-pancode-report-for-the-operator) |
| Configure and manage the session | [`configure_pancode`](#configure_pancode-propose-pancode-settings-and-connections-with-an-approved-diff), [`restart_session`](#restart_session-restart-onto-a-rebuilt-pancode-checkout), [`self_compact`](#self_compact-save-a-handoff-note-and-compact-context), [`vision`](#vision-ask-the-configured-vision-model-about-an-image), [`consult`](#consult-ask-a-fast-decision-model) |

## gateway: discover and call secondary capabilities

`gateway` reaches every tool that has no attached schema: the builtins marked `gateway` in [the placement table](#placement-plane-and-policy-per-tool), extension tools and MCP servers. A tool that is attached is called directly; `op="call"` on one is refused, except `dispatch`, which is forwarded. Source: [index.ts](../../src/tools/gateway/index.ts).

| Argument | Contract |
| --- | --- |
| `op` | Required: `find`, `describe`, `call` or `chain`. |
| `query` | `find`: task words or an exact capability name. |
| `limit`, `offset` | `find`: page size, default 12, maximum 300; continue with `nextOffset`. |
| `server` | `find`: only this MCP server. |
| `refresh` | `find`: connect the server named in `server` and list it live. |
| `capability` | `describe` and `call`: the capability name, at the top level. |
| `args` | `call`: the capability's own arguments. |
| `steps` | `chain`: 1 to 16 steps. |

```text
gateway(op="find", query="data")
gateway(op="describe", capability="data")
gateway(op="call", capability="data", args={op: "inspect", path: "results.csv"})
gateway(op="find", server="analysis", refresh=true)
```

`find` returns name, action class and required arguments per capability, within 32 KiB. A query that is exactly a capability name also returns its description as `described`, so no `describe` call is needed. `describe` returns the schema, examples and authority notes; for `dispatch` it returns the full schema, of which the attached one is a compact subset.

`call` adds no authority. The capability runs under its own name, action class, approvals and audit row, and `details.capability` names it.

A worker reaches a gateway capability only when its recipe admits it, MCP tools by their exact `mcp_<id>__<tool>` name.

| Capability name | What it is |
| --- | --- |
| `extension_<id>__<name>` | A tool of an installed extension. One listed in the manifest's `runtime.promote` is attached directly instead. See [Extensions](harness-extensions.md). |
| `mcp_<id>__<tool>` | A tool of an MCP server. |
| `mcp_<id>__:list_resources`, `mcp_<id>__:read_resource` | [Resources](#mcp-resources-and-prompts) of an MCP server that declares them. |

### gateway chain: several steps in one call

`gateway(op="chain", steps=[...])` runs up to 16 steps in dependency order. Each step has `capability` and `args`, and optionally `id` and `after: [ids]`. An attached tool may be a step; `gateway`, `finish` and `self_compact` may not.

- `{"$from":"inspect","path":["json","value"]}` inside `args` takes a value from step `inspect` and makes it a dependency. The path starts with `json` (decoded output), `output` (text) or `details`.
- An id is needed only on a step another step names. Ids are unique and match `[a-z][a-z0-9_-]{0,31}`; other steps get `s1`, `s2` and so on, which cannot be referenced.
- Independent read-class tools that allow parallel execution run up to four at once. Everything else runs one at a time.
- Every step passes its own admission and counts against the turn's tool-call limit, as does the chain call.
- A failure, a cancellation, a loaded skill, an interview or a terminal result stops new steps. The result starts `Chain complete`, `Chain paused` or `Chain failed`, names the pending steps, then shows each settled step under `### step <id> (<capability>): <kind>`. Do not repeat completed writes when you continue.
- All step outputs together are cut to 32 KiB; a cut step ends with `[chain output truncated]`.

For several agents use `dispatch` with `mode="parallel"` or `mode="pipeline"`, not a chain.

### MCP servers: trust, catalog and when a server starts

A server a project or a plugin declares runs only after `pancode mcp trust <id>` or `/mcp trust <id>`; a server in your own configuration needs no trust. `find` and `describe` answer from the recorded catalog, so they normally start nothing. A server starts for a `call`, for `find` with `refresh=true`, and for a `find` that names a trusted server with no catalog yet.

| Catalog state | Meaning |
| --- | --- |
| `live` | Listed by this session's connection. |
| `cached` | Recorded earlier; no process is running. |
| `missing` | No usable catalog; the result gives the command that lists it. |

A catalog is used for 24 hours and holds at most 500 tools. A server's own shorter `ttlMs` labels it `catalogStale` with the refresh command. A `tools/list_changed` notification makes the next `find` or `call` list the server again. A call is always checked against the live schema.

A run with a limited tool surface can find and refresh only servers that own one of its admitted capabilities. A server's `instructions` (at most 2 KiB) are shown as the server's words in a `find` for that server and in `describe`; they never enter the system prompt.

### MCP tool results: size limits, schemas and binaries

What reaches the model from one MCP call is at most `context.toolResultMaxBytes` (default 65,536, minimum 4,096). Longer text is saved to a scratch file, and the result shows a preview and the path. Text beyond 1 MiB is dropped and is not in that file. Audio and embedded binaries up to 10 MiB of base64 are saved to a file; larger ones are only described.

When the tool declared an `outputSchema`, a structured result that does not match it is withheld and reported as an error. A schema with outside references is not fetched, and the result is reported as uncheckable.

### MCP elicitation: a server asks the operator

An MCP server can ask you for form values or for consent to open a link, but only in the terminal UI and in an ACP client that opted in with `pancode/elicitation`. `pancode run`, workers and `pancode mcp` do not offer elicitation. Source: [elicitation.ts](../../src/domains/mcp/elicitation.ts).

- A form shows the server and its message, checks values against the server's schema and lets you review them before Accept, Decline or Cancel. A form that asks for a password, token or key, or that is not the flat shape MCP allows, is declined without asking.
- A link shows its full URL and domain, with a warning for punycode, mixed scripts or plain http. Nothing opens before you consent.
- Your answering time does not count against the call's timeout. The result tells the model when you declined or cancelled, and records server, tool, mode and action, never the values.

### MCP call failures and what to do

A failed MCP call names its cause and the next step.

| Failure | Next step |
| --- | --- |
| Server not connected | `pancode mcp test <id>` starts it outside the session and shows why it fails. |
| Sign-in needed or expired (`needs-auth`) | `pancode mcp login <id>`. No session, headless run or worker starts a sign-in itself. See [OAuth sign-in](configuration-reference.md#sign-in-to-a-remote-mcp-server-with-oauth). |
| Unknown tool or method | `gateway(op="find", server="<id>", refresh=true)`. |
| Timeout | Raise the server's `timeoutMs`. |
| Server exited during the call | The message has the exit code and the last stderr lines; the next call starts it again. |

#### MCP file arguments (experimental)

A server that offers `io.modelcontextprotocol/files` can take files from a call and return files. An argument marked `x-mcp-file` appears to the model as a path: a host path, or `store:<tag>:<blob>`. Sources: [files.ts](../../src/domains/mcp/files.ts), [mcp-files.ts](../../src/tools/gateway/mcp-files.ts).

- **Sending.** Each file is judged as a `read` of its path, the call is at least class `execute`, and the approval card adds `sends <path> (<size>) to mcp server <id> and storage it names` per file. Limits are 10 files and 100 MiB per call, plus the argument's own `maxSize` and `accept`.
- **Upload targets.** Files above the server's `maxInlineBytes` go to the targets the server names. A target must be under the server's own address, https on a public address, or listed in the server's [`fileTargets`](configuration-reference.md#add-an-mcp-server). The server's credential goes only to its own origin. A worker needs the server's network grant for these transfers.
- **Receiving.** Returned files are checked for size and digest and saved with mode `0600` under `mcp-files/` in the session's scratch directory, at most 10 files and 256 MiB per result. The result names each path.

#### MCP resources and prompts

A trusted server that declares `resources` gets two read-class capabilities: `mcp_<id>__:list_resources` (optional `query`, at most 500 entries) and `mcp_<id>__:read_resource` (`uri`).

`@<id>:<uri>` in the composer, ACP or `pancode run` puts the resource's text in the turn: at most 8 mentions per message and 64 KiB each. A read that fails is noted in the turn. In the composer `@<id>:` completes the server's resources.

A server that declares `prompts` gets one slash command per prompt, `/<id>:<prompt> [args]`, with `name=value` or positional arguments. Running it starts the server and sends the prompt's messages as one turn, at most 256 KiB. A prompt template with the same name wins.

`pancode mcp list` and `/mcp` show each server's recorded tools, resources and prompts; `pancode mcp test <id>` lists them live.

## Placement, plane and policy per tool

A `direct` tool carries its schema on every request; a `gateway` tool is reached through [`gateway`](#gateway-discover-and-call-secondary-capabilities). Rows come from `BUILTIN_TOOLS` in [builtin-tools.ts](../../src/core/builtin-tools.ts), the main-session column from `COORDINATOR_DIRECT_TOOLS` in [tool-surface.ts](../../src/core/tool-surface.ts). A worker has only the tools its recipe admits. A tool registers only when what it needs is present; the conditions are in [Prompt Envelope and Tools](../architecture/prompt-envelope-and-tools.md).

| Tool | Main session | Worker | Plane | Action class | Mode |
| --- | --- | --- | --- | --- | --- |
| `read` | direct | direct | observe | read | parallel |
| `grep` | direct | direct | observe | read | parallel |
| `find`, `ls`, `count` | gateway | direct, or gateway when it has `bash` | observe | read | parallel |
| `code_nav` | direct | direct | observe | read | parallel |
| `context` | direct | direct | observe | read | parallel |
| `evidence` | gateway | gateway | observe | read | sequential |
| `detail` | gateway | none | observe | read | parallel |
| `credential_present` | gateway | gateway | observe | read | parallel |
| `pancode_docs`, `pancode_hub` | gateway | gateway | observe | read | parallel |
| `data` | gateway | gateway | observe | read | parallel |
| `store` | gateway | gateway | observe | read; judged per op | sequential |
| `memory_recall` | gateway | none | observe | read | parallel |
| `scratchpad` | gateway | none | observe | read; `set` and `retire` are write | sequential |
| `vision` | gateway | none | observe | read | parallel |
| `write`, `edit` | direct | direct | mutate | write | sequential |
| `bash` | direct | direct | execute | execute | sequential |
| `git` | gateway | gateway | execute | read; `add` and `commit` are judged as bash | sequential |
| `verify` | direct | direct | execute | execute | sequential |
| `run_script` | gateway | direct | execute | execute | sequential |
| `browser` | gateway | none | execute | execute | sequential |
| `fleet_transfer` | gateway | none | execute | execute; judged as its `rsync` or `ssh` command | sequential |
| `dispatch` | direct | none | orchestrate | dispatch | sequential |
| `monitor` | direct | none | orchestrate | read; `guide`, `cancel`, `approve` and `deny` are judged by what they reach | parallel |
| `graph` | gateway | none | orchestrate | dispatch | sequential |
| `job` | gateway | none | orchestrate | dispatch | sequential |
| `tasks` | direct | direct | orchestrate | read | sequential |
| `ledger` | gateway | direct | orchestrate | read | sequential |
| `terminal` | direct in the terminal UI, else gateway | none | orchestrate | read; `command` and `send` are judged as unsandboxed bash | sequential |
| `agents` | gateway | none | orchestrate | dispatch | sequential |
| `arrange` | gateway | none | orchestrate | read | sequential |
| `finish` | direct | none | orchestrate | read | sequential |
| `memory_note` | direct when the session starts with `context.memory.surfaces.lessons` set to `agent` or `side` | none | orchestrate | read | sequential |
| `decide` | direct in the terminal UI, else gateway | direct | orchestrate | read | sequential |
| `consult` | gateway, when `routes.decide` is set at startup | none | orchestrate | read | parallel |
| `self_compact` | gateway | none | orchestrate | read | sequential |
| `web_read` | gateway | gateway | retrieve | read | parallel |
| `web_fetch` | gateway | gateway | retrieve | read; outward for a non-GET method or a body | parallel |
| `ask_user` | direct | none | interact | read | sequential |
| `page_operator` | direct while `/attach` admits `approver` or `pair` | none | interact | read | sequential |
| `configure_pancode` | gateway | none | interact | write; `preview` is read | sequential |
| `restart_session` | gateway | none | interact | write | sequential |
| `report` | gateway | none | interact | read | sequential |
| `artifact` | gateway | gateway | artifact | write | sequential |
| `gateway` | direct | direct | gateway | read; the inner call keeps its class | sequential |

The action class is the tool's base class. Admission judges each call by its effect, so `bash`, `run_script` and `verify` are classified by the command they run. Where this page says a call runs at `yolo`, it means unconfined yolo (`safety.yoloConfinement: unconfined`); contained yolo, the default, admits calls as `default` does and refuses one that would wait for the operator. See [the safety model](../architecture/safety-model.md).

## Observation envelope: truncation notices, offload, next hints, and the turn budget

A cut result ends with one notice line that says how much was shown and how to get the rest:

```text
[<tool>: <shown>/<total> <unit> shown (<shownSize> of <totalSize>) | full: <offloadPath> (overflow copy, read-only; not the workspace) | next: <exact-call>]
```

Repeat the same call with the `next:` argument to continue, or `read` the `full:` file with `offset` and `limit`. Parts that do not apply are left out. `N+` as the total means the search stopped at its limit and never counted the rest. A JSON result that is too large is replaced by `{"error":"result exceeded <cap>","offloadPath":"...","next":"..."}`. Source: [observation.ts](../../src/tools/observation.ts).

| Tool | Bytes per call |
| --- | --- |
| `read`, `context` skills and workspace | 50 KiB (`safety.limits.readBytesPerCall` for `read`) |
| `data`, `store`, `gateway` find | 32 KiB |
| `grep` content, `code_nav`, `pancode_docs`, `pancode_hub` | 16 KiB |
| `grep` files and count, `find`, `ls` | 8 KiB |

Offloaded text is at `<state dir>/scratch/<sessionId>/<sha256>.txt`. `read` never offloads, because the source file itself can be read on.

### Turn budgets: observation bytes and tool calls

All these tools draw on one pool per turn, `safety.limits.observationBytesPerTurn`, default 192 KiB. At the default the pool grows with the model's context window, 1.5 bytes per token up to 1 MiB; any other value is used as written. A worker has its own pool per run. The last eighth of a pool is kept for reads of workspace source and test files of at most 16 KiB.

A call that finds less than 1 KiB left does not run and returns `[observation budget exhausted for this turn before <tool> ...]`. After three refused batches in a row, or four refusals in one batch, the next refusal is an error. In a headless run the pool refills after every batch, and the notice starts `[observation budget for this turn is spent before <tool> ...]`.

`safety.limits.chatToolCallsPerTurn`, default 60, bounds the turn's tool calls; a route that makes many calls per round gets a wider limit. `finish` stays possible after the limit is reached.

A prompt template's `budget.observationBytes` and `budget.toolCalls` bound its own turn. They can raise a limit only up to `safety.limits.templateObservationBytesPerTurnMax` and `safety.limits.templateToolCallsPerTurnMax`, which are unset by default, so by default a template can only lower the limits. See [prompt template turn budget](extensions-and-sharing.md#prompt-template-turn-budget).

## Host notes on long read runs

PanCode adds a note when an agent keeps reading without acting. A workspace change, a plan update, a question, a started dispatch, a `finish` or your own message resets the count. Source: [read-streak.ts](../../src/domains/middleware/read-streak.ts).

- At 25 reads the note asks what is known and still unknown, then for an action. At 40 and 60 it asks for the smallest edit, a plan, or what blocks the work. A turn that cannot write gets one note at 40 asking for the answer.
- In an unattended turn (yolo, or a writer worker), reads are refused from 80 on until something resets the count. A second refused round ends the turn with `exploration_stalled`; `pancode run` then exits 1.
- Once per turn, 10 reads across three or more top-level directories without a dispatch suggest one parallel `scout` dispatch ([scout-nudge.ts](../../src/domains/dispatch/nudges/scout-nudge.ts)).

A reread of lines already shown in the turn is allowed and carries `These lines were already shown in this turn; reuse them unless the file changed.`

## The loop guard: repeated identical calls are blocked

The loop guard blocks the third identical call: the same tool with the same arguments, within 30 seconds or the last 48 calls of a turn. A write or edit in between starts a new count, so rerunning a check after a change is fine. A gateway call counts as the capability it runs. An extension tool counts only when its manifest declares it `readOnly` or `idempotent`. Sources: [loop-detector.ts](../../src/domains/safety/loop-detector.ts), [loop-guard.ts](../../src/engine/loop-guard.ts).

When your own message asks for a repeat ("run it again", "retry"), the third identical call is allowed and the fourth is blocked ([operator-repeat.ts](../../src/core/operator-repeat.ts)).

In the main session, tools lock for the turn after three blocks, after the same call is blocked twice, or after three identical blocks in a row. The model must then answer from what it has; two more calls end the turn with `[PanCode] loop guard stopped this turn: ...`. A worker's block limit scales with its tool-call budget.

On a route without prompt caching, an automatic context fold evicts a read result that a later identical call covers, once 32 KiB of such results are pending. The notice is `[context engine] superseded: ...; recall by ref with context(scope="recall")`.

## Search scope: read, ls, grep, and find outside the workspace

`read`, `ls`, `grep`, and `find` run without asking on any path inside the session workspace. The main session also reads outside it without asking, at both levels, on any path a zero-access entry does not cover. For a dispatched worker at `default`, a path that resolves outside the workspace, by an absolute path, a `..`, or a link at any component, is an ask that its `fleet.permissions.mode` route decides. Zero-access paths (`.env`, `~/.ssh/`, `.git/config`, any process's `/proc/<pid>/environ`, which holds your exported tokens, and the credential store) are refused at `default`. So are the home files the shell sandbox masks: tool credential files such as `~/.config/gh` and `~/.cargo/credentials`, `~/.password-store`, keyrings, other agents' logins, shell histories and browser profiles. PanCode's own `settings.yaml` is refused while a connection authenticates with `auth.headers`, `mcp.yaml` while a server declares an `env` map, and the desktop app's `<state>/gui` directory and the socket directories `<state>/mux/run` and `<cache>/run` always ([secret-paths.ts](../../src/lib/secrets/secret-paths.ts)). At `yolo` only PanCode's credential store and zero-access entries in an approved `.pancode/safety.yaml` stay refused. Before any of these checks, a call whose path or command argument holds a run of more than 4,096 path separators with no whitespace between them is refused unexamined under `oversized-path`, since no path the system can open is that long. Read-only dispatched runs deny outside reads and all non-read calls without asking. Installed skill, plugin, and extension trees, the `full:` offload files a truncation notice names, dispatch run scopes under `<stateDir>/telemetry/runs/` whose result objects a judge reads, this project's store and the read-only copies `store get` hands back (a worker in a task worktree shares its project's store), and the installed package's `docs/` and `src/` stay readable without an ask. A search that starts inside the workspace never follows a linked directory out of it. See [the safety model](../architecture/safety-model.md).

## read: page through a file with offset, limit, and tail

Reads a UTF-8 text file, an image, or a document rendered as text: a Jupyter notebook, a PDF, or a zip, tar or tar.gz archive. Sources: [read.ts](../../src/tools/read.ts), `src/tools/read-documents/`.

```text
read(path="src/tools/read.ts", offset=80, limit=60)
read(path="build.log", tail=100)
read(paths=["src/tools/read.ts", "src/tools/read-fan-out.ts"], line_numbers=true)
```

- **Arguments.** `path` or `paths` (at most 16 files, not with `pages` or `member`). `tail` overrides `offset` and `limit`. `pages` selects PDF pages (default the first 50), `member` one file of an archive.
- **Limits.** A call stops at 2,000 lines or 50 KiB, and the notice gives the next `offset`. The line total is unknown (`N+`) past 32 MiB. A single line too long for the cap returns its start.
- **Refused.** Files with NUL bytes or invalid UTF-8, with the byte offset, and directories, with a pointer to `ls`.
- **Several files.** Each path passes admission on its own. The result has one `== <path> ==` section per file under one shared byte cap; a file that was refused or did not fit shows `not read:` with the reason. Read images one at a time with `path`.
- **Images.** At most 20 MB. A model without image input gets `[Image omitted from this request: the current model does not accept image input.]`; after a switch to a vision model the same session shows it the image. CLI bridges and the Claude SDK runtime never receive images.
- **Notebooks.** Each cell is shown under a heading with its number and id, then its text outputs; image outputs become a placeholder.
- **PDFs.** Needs poppler (`pdfinfo`, `pdftotext`) on `PATH`; without it the refusal names `run_script` with pypdf. Timeout 60 s.
- **Archives.** `member` reads one UTF-8 text member up to 4 MiB in memory. Encrypted and binary members are refused, and nothing is extracted to disk.
- **Bundled `docs/*.md`.** Without `offset`, `limit` or `tail` the result is the first 80 lines and an index of sections with line ranges. Read one range, or pass `offset=1` for the whole file. [`pancode_docs`](#pancode_docs-retrieve-bundled-documentation-through-the-gateway) hits carry the range.
- **PanCode's own source.** In an installed package most `src/` files are packed in `dist/assets/source.pack`. `read` serves them at their `src/` path; `grep`, `find` and `bash` do not see them, `code_nav` with `source=pancode` does.

## edit: exact text replacements in one file

Replaces one or more exact text regions in an existing file. Prefer it to `write` for an existing file, and put several changes to one file in one call. Sources: [edit.ts](../../src/tools/edit.ts), [edit-diff.ts](../../src/tools/edit-diff.ts).

```text
edit(path="src/tools/ls.ts", edits=[{oldText: "const DEFAULT_LIMIT = 500;", newText: "const DEFAULT_LIMIT = 1000;"}])
```

- **Regions.** Each `oldText` must match exactly one region, and regions may not overlap.
- **Matching.** Up to 1 MiB, a text that does not match exactly is tried again ignoring Unicode punctuation and trailing spaces, then ignoring indentation. Above 1 MiB only an exact match counts. No match or several matches is an error and nothing changes.
- **Refused.** NUL bytes, invalid UTF-8, mixed LF and CRLF, and bare CR. A BOM and uniform line endings are kept.
- **Notebooks.** Use `edits` or `cells`. In `cells`, an insert goes after `cell` (`0` is the top), and every number means the notebook as it was before the call. `oldText` matches a cell's source as `read` shows it, inside one cell and without the `## [N] code id=...` heading. A code cell whose source changes loses its outputs until it runs again.
- **Writing.** Edits to one file are serialized and published by rename, so the file is never half written. A symlink updates its target, and the mode is kept. Ownership, ACLs and timestamps are not. Another program's concurrent write is not locked out.
- **Result.** Replacement count, file identity before and after, and `details.diffDoc` for files up to 1 MiB. Clients and the session ledger get the diff with secret values hidden. An edit inside the working directory ends with `Validate now: rerun the failing test or verify; navigation tools do not validate edits.`

## write: create or overwrite a whole file

Writes complete UTF-8 content, creates parent directories and replaces an existing file. Source: [write.ts](../../src/tools/write.ts).

```text
write(path="docs/session.md", content="# Session notes\n")
```

The result gives the bytes written and notes a dropped final newline. Rewriting a file of at least 20 lines that keeps two thirds of them adds a note to use `edit` next time. Publishing, symlinks, mode and diffs work as in [edit](#edit-exact-text-replacements-in-one-file).

## bash: run a shell command

Runs one command in a fresh shell and returns stdout and stderr; no shell state survives the call. Sources: [bash.ts](../../src/tools/bash.ts), [bash-exec.ts](../../src/core/bash-exec.ts).

- **`cwd`** must be inside the workspace, unless the call runs in the sandbox or at `yolo`.
- **`timeout_ms`** defaults to 300000 (5 minutes). Set it for long builds, also with `background: true`.
- **`background`** returns at once with `sh-<n>`. `monitor(action="collect", target="sh-<n>")` returns the output, and the command `kill sh-<n>` stops it.
- **`unsandboxed: true`** needs `unsandboxed_reason`. Use it only after the sandbox blocked the command; the safety judge or the operator decides.

```text
bash(command="npm run build", timeout_ms=600000, output_policy="summary")
bash(command="make artifact", output_policy="metadata-only")
```

What runs without asking, inside or outside the sandbox, is in [Sandbox and safety](sandbox-and-safety.md) and [Recognized commands](../architecture/safety-model.md#recognized-commands). On Windows the tool uses Git Bash, never the WSL launcher; without a usable bash it is not offered.

### bash output_policy: what the model sees

All policies share the cap `context.toolResultMaxBytes` (default 65,536 bytes), header included. Output that was left out is saved to a scratch file the result names.

| Policy | Result |
| --- | --- |
| `bounded` | Outcome header and output. Output that does not fit keeps its head and tail around `[… omitted …]`. |
| `summary` | The first 4 non-empty lines, lines that look like errors, and the last 6 lines. |
| `metadata-only` | Outcome header only. |
| `full` | All output; becomes `bounded` with a tail excerpt when it does not fit. |

The result says how the command was confined: `sandboxed: <backend>`, `unconfined` or `host`. [Credentials are masked](../architecture/evidence-and-memory.md#command-output) everywhere. More than 16 MiB of output stops the command; use `run_script` for that.

### bash timeouts, exit 141 and stopped commands

- **Timeout.** `bash: this command ran past its own <limit> timeout and was stopped.` A headless `--timeout` or worker deadline that ends sooner wins. A test command also says `Validation did not finish.`
- **Idle.** `safety.limits.bashIdleTimeoutMs` (default 0, off) stops a main-session command that prints nothing and uses under 1% of a CPU core for that long. A loop that only sleeps counts as idle; use [`job`](#job-and-loop-repeat-a-prompt-poll-a-command-or-wait-for-an-event) for such waits.
- **Exit 141.** A pipe whose reader closed early, such as `seq 1 100000 | head -1`, returns its output with a SIGPIPE note, not as a failure. It never counts as a passed check.
- **Steering.** A steer you queue is read after the call ends; `Esc` cancels the call. An urgent message from the session's direct creator stops it with `bash: stopped for urgent creator/operator mail; ...`.
- **Moved to the background.** On a route with a prompt cache of up to 5 minutes, a long foreground command is moved to the background after 80% of that time and returns `backgroundId`. It keeps its full `timeout_ms`; collect it with `monitor`.

### Exact toolchain version probes

`node --version`, `go version`, `python3 -V` and similar exact probes run without asking, also in a worker with `fleet.permissions.mode: deny`. The pairs are in `src/domains/safety/policy-command-tables.ts`.

## run_script: stream a scientific processing step to disk

Runs one workspace script and keeps its full logs and a provenance record. It is admitted like the same `bash` command, inside the same sandbox. Sources: [run-script.ts](../../src/tools/run-script.ts), [run-records.ts](../../src/core/run-records.ts).

- **`interpreter`** is a name, never a path: `python3`, `python`, `node`, `bash`, `sh`, `Rscript`, `julia`, `perl`, `ruby` or `octave`. Python uses the workspace's `.venv` first and gets `-u` unless you pass `interpreter_args: []`.
- **`script`** must be inside the workspace, unless the call runs in the sandbox or at `yolo`.
- **`timeout_ms`** defaults to 600000 (10 minutes) and is held at six hours.
- **`inputs` and `outputs`** are recorded, not enforced. An input can be a [store](#store-keep-results-and-datasets-outside-the-working-tree) blob `<tag>:<blob>`; an equal `args` entry becomes its readable path.
- **`env`** values are masked in the output only when the name or the shape marks a credential. PanCode's own variables are refused with `env.<KEY> is set by PanCode and cannot be declared`.

```text
run_script(interpreter="python3", script="scripts/analyze.py", args=["inputs.csv"], outputs=["out/stats.json"])
run_script(interpreter="python3", script="scripts/summarize.py", args=["sim:run042.h5", "results/summary.csv"], inputs=["sim:run042.h5"], outputs=["results/summary.csv"])
```

Logs go to `.pancode/runs/<runId>/stdout.log` and `stderr.log`, unlimited in size. `run.json` records the script, interpreter, arguments, timing, environment names, input identities and whether each output was `created`, `modified`, `unchanged` or `absent`. Files above 64 MiB are not hashed. The 100 newest records are kept.

The outcome is `succeeded`, `failed`, `timed-out`, `aborted`, `spawn-failed`, `cleanup-incomplete` or `pipe-drain-incomplete`. On stop, the process group gets TERM and, after 3 s, KILL; on Windows only the direct child is stopped. Exit 0 does not prove the result right; check it with `verify`.

## data: inspect structured files through the gateway

Reads structured files without a script and never changes them. Sources: [data-tool.ts](../../src/tools/gateway/data-tool.ts), `src/tools/data/`, `packages/scidata/src/`. `gateway(op="describe", capability="data")` lists every argument.

| Format | `inspect` | `select` | `stats` | `validate` |
| --- | --- | --- | --- | --- |
| CSV, TSV | yes | yes | yes | yes |
| JSON, JSONL | yes | yes | no | yes |
| `.xlsx`, Parquet | yes | yes | yes | no |
| HDF5, NetCDF, Zarr | yes | yes | yes | no |
| SQLite | yes | yes | no | no |
| ADIOS2 BP4, BP5 | yes | no | no | no |

```text
gateway(op="call", capability="data", args={op: "inspect", path: "results.csv", max_rows: null})
gateway(op="call", capability="data", args={op: "select", path: "sim.h5", variable: "fields/pressure", start: [0, 0], count: [4, 10], stride: [10, 5]})
gateway(op="call", capability="data", args={op: "stats", path: "sim.h5", variable: "fields/pressure", max_bytes: 1073741824})
```

- **Windows.** `inspect` samples 10 rows (`sample_rows`, at most 1000) and scans 100,000 (`max_rows`, `null` for all). `select` returns 50 rows (`limit`, at most 1000) from `offset`.
- **Selectors.** JSON takes `pointer` (RFC 6901). SQLite takes `table` or one read-only statement in `sql`, with a 30 s timeout. `.xlsx` takes the sheet name in `table`. HDF5, NetCDF and Zarr take `variable` with `start`, `count` and `stride` per dimension.
- **Completeness.** `view.sampled` means the scan stopped before the end of the file; `view.exact=false` alone means a value was cut to fit. A pass over a whole file stops at `max_bytes` (default 256 MiB, at most 8 GiB) or 60 s and reports `complete: false` with `stoppedBy`.
- **Precision.** Numbers JavaScript cannot hold exactly are shown as `$literal`. A valid format does not prove units or meaning.

### Tabular queries (CSV, TSV, xlsx and Parquet)

`op="stats"` answers counts, sums and group totals exactly, without a Python script. `op="select"` with `where` returns matching rows.

| Argument | Contract |
| --- | --- |
| `where` | Object keyed by column; all conditions must hold. A value is a bare value, an array (any of), `null` (empty cell), or operators `eq`, `ne`, `in`, `lt`, `lte`, `gt`, `gte`, `is_null`, `starts_with`, `contains`. |
| `group_by` | Key columns: one row per group, at most 100,000, plus `total` over all matching rows. |
| `aggregates` | `count`, `count:col`, `count_distinct:col`, `sum:col`, `mean:col`, `min:col`, `max:col`; `col` may be `A*B`. |
| `order_by` | An output column, `-` for descending; default `-count`. |
| `date_format` | Such as `D/M/YYYY H:mm`, for all date columns or per column. |

- Without `group_by` and `aggregates`, `stats` profiles every column: present, empty and missing values, distinct count (an estimate above 100,000), top 5 values, minimum, maximum, mean, sum and population `std`, and date range.
- Codes with leading zeros stay text. In a column that also holds text, values group as text and sums still read the numbers.
- A day/month date is used only when the values settle which field is the day; otherwise pass `date_format`. Times are read as UTC.
- A filtered `select` that stops at `limit` does not know the total; use `aggregates: ["count"]` for it.

### Scientific formats

`inspect` lists groups, variables, shapes, attributes and compression without reading the data. `select` returns raw stored values: `scale_factor`, `add_offset` and fill values are not applied. `stats` leaves out values equal to `_FillValue` and `missing_value`, gives `argmin` and `argmax`, and adds an `unpacked` block when a scale or offset exists.

- **Size.** `select` without `count` returns the first 200 elements. More than 2000 elements, or 24 KiB of text, is refused with `selection-too-large`. Every call ends after 120 s.
- **Readers.** HDF5 with NetCDF-4 (h5wasm) and Parquet (hyparquet) are downloaded once on first use to `<cache>/data-readers/` and checked against a pinned sha256. On an offline host the refusal names the URL and the path to copy the tarball to. NetCDF classic, Zarr and ADIOS2 readers are built in.
- **Not decoded.** Zarr with blosc, lz4, sharding or filters, Parquet with codecs such as LZ4, and ADIOS2 data. The refusal names the `run_script` route.

## store: keep results and datasets outside the working tree

`store` keeps a project's results and datasets outside the working tree, shared by the main session, its workers and linked worktrees. A tag is a container, a blob is a file in it, and `<tag>:<blob>` names one. [The store](panstore.md) describes roots, sharing, limits and the `pancode store` commands. Source: [store-tool.ts](../../src/tools/store/store-tool.ts).

| Op | Arguments | What it does |
| --- | --- | --- |
| `tags` | none | Lists the project's tags. |
| `create` | `tag`, `description`, `class` | Creates a tag. `class` is `input`, `output` (default), `cache` or `archive`. |
| `list` | `tag`, `pattern`, `offset`, `limit` | Lists blobs, 100 by default and at most 500. `pattern` is a regular expression for the whole name. |
| `stat` | `tag`, `blob` | Size, hash, origin, and drift: `none`, `changed`, `missing` or `unrecorded`. |
| `get` | `tag`, `blob` | Path of a read-only copy to pass unchanged to `data`, `read`, `run_script` or an MCP tool. |
| `put` | `tag`, `path`, `blob`, `note`, `derived_from` | Copies a workspace file in, under its basename unless `blob` is given. A file a `run_script` run made keeps the script hash, arguments and inputs. |
| `note` | `tag`, `blob`, `note`, `derived_from` | Adds a remark or the `<tag>:<blob>` refs the blob was made from. |
| `remove` | `tag`, `blob` | Removes a blob for good. |

`tags`, `list`, `stat` and `get` are reads; `create`, `put` and `note` are writes. `remove`, and a `put` over an existing blob, ask, because no earlier version is kept. A worker reads the store and may `put` and `note` only into the tags its dispatch grants.

## grep: search file contents with ripgrep

Searches a file or directory with ripgrep, or with a slower built-in search when `rg` is missing. Source: [grep.ts](../../src/tools/grep.ts).

```text
grep(pattern="finalizeObservation", path="src", mode="files")
grep(pattern="TODO|FIXME", path="src/tools", context=2, limit=50)
```

`mode` is `content` (default), `files` or `count`, and `limit` defaults to 100 matches.

Skipped by default: `.gitignore` matches and generated directories such as `node_modules`, `dist`, `build`, `coverage`, `target`, `.venv` and `.next`. `.git`, `.fallow` and `.pancode` are skipped even with `include_ignored`. A search that starts inside a skipped directory works. The built-in search does not read `.gitignore`.

Lines are cut at 500 characters, and matches in lines longer than 1 MiB are left out and counted. A search ends after 30 s with what it found; `details.search` says why it is incomplete.

## find: locate files and directories by glob pattern

Finds paths with `fd`, or with a built-in walk when `fd` is missing. Source: [find.ts](../../src/tools/find.ts).

```text
find(pattern="*.test.ts", path="tests")
find(pattern="*", path="src/tools", order="mtime", limit=10)
```

A bare file name matches at any depth; a pattern with a slash matches the path below the search directory. `limit` defaults to 500, and `include_ignored` works as in [grep](#grep-search-file-contents-with-ripgrep). Results are relative to the search directory, and directories end in `/`. Linked directories are not followed. `mtime` sorts at most `max(4 * limit, 2000)` candidates. A search ends after 30 s with partial results.

## ls: list one directory

Lists one directory, without recursion and without ignore rules. Source: [ls.ts](../../src/tools/ls.ts).

At most 500 entries unless `limit` says otherwise. Dotfiles are included, directories end in `/`, and symlinks show their target.

## count: words, lines and bytes of one file

Returns `<path>: <words> words, <lines> lines, <bytes> bytes` for `path`, without putting the file in context. Words are counted as `wc -w` does; a last line without a newline counts. Directories and globs are refused. It serves workers without `bash` that must check a length. Source: [count.ts](../../src/tools/count.ts).

## credential_present: check environment or file for a credential key

Says whether a credential is set, never its value. Source: [credential-present.ts](../../src/tools/credential-present.ts).

```text
gateway(op="call", capability="credential_present", args={name: "MY_SECRET_KEY", source: "file", file: ".env"})
```

The result has `name`, `present`, `source` (`environment`, `file`, `both` or `none`), `checked`, and `file` or `fileMissing` when a file was given.

## dispatch: run bounded tasks on fleet agents

Runs one task or a batch on fleet agents. Sources: [dispatch.ts](../../src/tools/dispatch.ts), [dispatch-schema.ts](../../src/tools/dispatch-schema.ts). How runs behave, are reviewed and recorded is in [Fleet dispatch](fleet-dispatch.md).

```text
dispatch(list=true)
dispatch(agent="debugger", task="Check the dispatch run record contract", intent={read_roots: ["src/domains/dispatch/"]})
dispatch(tasks=[{agent: "coder", task: "Fix the admission test", intent: {write_roots: ["tests/contracts/"], expected_outputs: ["tests/contracts/admission.test.ts"], verification: [{check: "test"}]}}], mode="parallel", detach=true)
```

A call does one of these things:

| Argument | What it does |
| --- | --- |
| `task` | Runs one assignment. |
| `tasks` | Runs a list of strings or task objects. With `id` and `depends_on` on every task the list becomes one dependency plan that is approved once. |
| `list` | Returns the agent catalog and starts nothing. |
| `playbook` | Starts a saved playbook: `{name, vars, preview, detach}`. |
| `from_scout` | `{run_id, run_digest}` turns a finished scout's split into a dependency plan for approval. |
| `continue_run` | With `task`: continues a settled run of an ACP agent in its own session. |
| `land`, `discard` | Lands or removes kept task branches after an operator card. |
| `apply_winner` | `{branch, cwd}` merges a preserved compete winner after approval. |

These shape the work. Most may also be set per task, where they override the batch.

| Argument | Contract |
| --- | --- |
| `agent` | Recipe id or ACP peer id. When it is left out, the [job table](fleet-dispatch.md#job-table-and-the-reviewer-recipe) picks one. |
| `route`, `host` | A target or a fallback list. Routes are `connection[/model][:thinking]`, `acp:<peerId>`, `main` or `off`. This is how a one-off model request runs, without changing settings. |
| `intent` | `{read_roots, write_roots, relevant_paths, expected_outputs, verification}`, at most 32 paths each. `verification` is up to 8 `{check, timeout_ms}` with ids [`verify`](#verify-run-declared-verification-checks) can run; an unknown id or a shell command is refused. Parallel tasks need separate `write_roots`. See [typed dispatch intent](../architecture/dispatch-typed-intent.md) and [granted read roots](../architecture/dispatch-typed-intent.md#granted-read-roots), also for reading outside the workspace. |
| `gate` | One check id, short for `intent.verification`. Not both. |
| `briefing` | Background for the worker, not instructions; at most 32,000 bytes. |
| `context` | Parent history: `isolated` (default), `fork` (all) or `splice` (chosen `paths` or `refs`). |
| `mode` | `parallel` (default), `sequential`, `pipeline` (each task gets the previous output), `compete` or `council`. |
| `detach` | Returns ids at once; collect with [`monitor`](#monitor-observe-guide-cancel-or-answer-dispatched-work). Works in every mode and with `review`; not with a dependency plan or `envelope`. |
| `worktree`, `apply` | `worktree: true` isolates a writer in a git worktree; `apply` is `merge` (default) or `preserve`. |
| `writers: 1` | Runs writers one after another while readers run in parallel. |
| `review` | One task: `true` or `{reviewer, max_cycles, host, route}`. Two review cycles by default, at most 4. |
| `budget` | `{toolCalls}`, an estimate, held at `fleet.limits.toolCallsPerRun` (default 300). |
| `routing` | Hard bounds `maxCostUsd`, `deadlineMs`, `requiredCapabilities`. |
| `envelope` | Bounds for the whole batch: `deadline_ms`, `tokens`, `runs`. |
| `timeout_ms` | Aborts the whole call. |
| `max_output_bytes` | Returns full answers within this many bytes, instead of the compact form that names `monitor(action="answer", target=...)`. |
| `persona`, `tool_profile`, `tags`, `record`, `result_summary_max_bytes` | Prompt persona, narrower tool set (`minimal-local`, `science-local`), store tags the worker may write, recording, and summary size. |

Compete and council:

| Argument | Contract |
| --- | --- |
| `candidates` | Compete: 2 to 4 (default 2), or one `{route, host}` per candidate. Each works in its own worktree. |
| `team` | Compete: 1 to 4 members per candidate; above 1 needs `select`. |
| `select` | `{check, metric, direction}` picks the winner by a number the host measures. |
| `judge` | `{agent, route, host}`. Default `verifier` for compete and `oracle` for a council. |
| `roster` or `members` | Council: a `fleet.rosters` name, or 2 to 5 `{label, route, host, agent}`. |
| `synthesis`, `rounds`, `member_deadline_ms` | Council: `none` (default), `judge` or `vote`; 1 to 3 rounds; a limit per member. |

The result is a batch even for one task: `details.assignmentIds` and `details.runs[]`, each with its `runId` and verification status. A failed final attempt makes the call fail. Exit 0 is not a deliverable; check a worker's claim against its run record or with `verify`.

A `[dispatch normalize]` line at the top says PanCode rewrote an argument into its standard form ([the normalize stage](fleet-dispatch.md#the-normalize-stage)).

### Compact schema in the main session

The main session's attached schema shows only `host`, `route`, `list`, `agent`, `task`, `tasks`, `intent`, `briefing`, `mode`, `worktree`, `apply` and `detach`. Every other argument above works too, at the top level of the call; `gateway(op="describe", capability="dispatch")` returns the full schema in `parameters`. The council arguments are listed only when `fleet.rosters` has a roster.

## verify: run declared verification checks

Lists and runs a project's declared checks. Prefer it to `bash` for a check: its typed result is the evidence [`finish`](#finish-declare-how-the-turn-ended) reads. Source: [verify/](../../src/tools/verify/index.ts).

```text
verify()
verify(check="typecheck")
verify(check="test", args=["tests/contracts/dispatch-lifecycle.test.ts"])
verify(check="frontend", path="site/index.html", browser="off")
```

Without `check` it lists everything it can run, from four places:

- `package.json` scripts named `test`, `lint`, `build`, `typecheck`, `check`, `format` or `ci`, also with a suffix such as `test:unit`. They run through the project's package manager.
- The [project verifier catalog](#project-verifier-catalog), `.pancode/verifiers.yaml`.
- [Derived checks](#derived-checks) from other build files.
- `frontend`, which checks one HTML, CSS or JavaScript file: tags, syntax, local references, and a page load when a browser is found (`browser: required` fails without one).

`args` works only for package scripts and derived test runners. `timeout_ms` defaults to 120 s, 300 s for a build; a catalog check uses its own `timeoutMs`. A check runs project code, so it is admitted and sandboxed like [`bash`](#bash-run-a-shell-command).

`judgement.validation` in the result is `passed`, `failed`, `exit-code` or `not-run`. A check that could not start is `unavailable` and `not-run`, which is not a failed check:

- A missing interpreter or a project that needs `uv sync` names the operator's command. A worker may not call that check again in the run.
- A missing tool (exit 127) or a missing declared Node package has `recoverable: true`, so a retry after installing it is allowed.
- A usage error of the test runner allows a retry with corrected arguments.

A workspace with no checks returns an error with `details.noChecksDeclared`. That is a fact about the workspace, and `finish` accepts it. Run the documented test command through `bash` then.

[Quality policies](quality-policy.md) in `.pancode/quality.yaml` can require named checks for changed paths.

### Derived checks

When checks are declared outside `package.json`, `verify` derives them from the files that exist. A package script or catalog entry with the same id wins.

| ID | Derived from | Runs |
| --- | --- | --- |
| `python-pytest` | pytest configuration, a `conftest.py`, or pytest as a dependency | `python -m pytest` |
| `python-unittest` | test modules in `tests/` or `test/` without pytest | `python -m unittest discover -s tests` |
| `python-tox`, `python-nox`, `python-<entry>` | tox or nox configuration, check-named `[project.scripts]` | the runner or entry point |
| `cargo-test`, `go-test`, `cmake-test-<preset>` | `Cargo.toml`, `go.mod`, `CMakePresets.json` | `cargo test`, `go test ./...`, `ctest --preset <name>` |
| `make-<target>`, `just-<recipe>` | targets with a check name | `make <target>`, `just <recipe>` |
| `ci-<script>` | a CI step that runs a repository script directly | the step's command |

Python runs through `uv run --no-sync` when there is a `uv.lock` and a `.venv`; with `uv.lock` alone the check needs `uv sync` first. Without `uv.lock` it uses `.venv`, then `$VIRTUAL_ENV`, then `PATH`.

A declaration file that is malformed, larger than 1 MiB, not a regular file, or resolves outside the workspace is skipped and named under `Skipped during discovery:`.

### Changed test files

A playbook's `check` step also runs the test files its earlier steps changed, each through the project's own runner; a failure fails the check. See [Fleet dispatch](fleet-dispatch.md). Source: [verify-test-files.ts](../../src/domains/dispatch/verify-test-files.ts).

- Runners recognized: `node --test`, `tsx --test`, `jest`, `vitest`, `pytest`, `unittest`, `go test` and `cargo test`. For any other the result says `Changed test <path>: no recognizable project runner; retained the declared check only for this file.`
- A test script that filters its tests fails the check, because the changed file might not run. Give the project a plain test script or the step a gate.
- A known runner that cannot start fails the check and names the setup command.

### Task gates in a checker worker

A worker with the `verifier` or `debugger` recipe has no shell. Commands in its task become checks it can run as `verify(check="gate-1")`, `gate-2` and so on. Source: [task-gates.ts](../../src/domains/safety/checks/task-gates.ts).

- A line `check: <command>` always declares a gate. An inline code span counts when it reads as one plain command. Fenced blocks are not read. At most 8 gates.
- Not accepted: a leading environment assignment, and programs that change files or Git, reach the network or wrap another command, such as `git`, `rm`, `curl`, `env` or `bash`.
- A gate runs from the workspace root for at most 600 s. One `bash` would have to ask for does not run, and the worker reports it unverified.

### Project verifier catalog

`.pancode/verifiers.yaml` declares checks by exact argv. The file needs `version: 2`; an unknown field, a duplicate id or an id that is also a package script stops listing and running every check.

```yaml
version: 2
checks:
  - id: rust-workspace
    description: Run Rust workspace tests
    command: [cargo, test, --workspace]
    cwd: .
    timeoutMs: 600000
    tags: [rust, test]
  - id: grid-metadata
    description: Compare regional grid statistics
    kind: numeric-compare
    command: [python, tools/grid_stats.py, out/region_west.nc]
    reference: tests/reference/region_west.json
    tolerance: {relative: 1.0e-6, ulp: 4}
    cwd: .
    timeoutMs: 120000
    tags: [scientific, netcdf]
  - id: solver-time
    description: Bound solver wall time
    kind: perf-budget
    command: [python, tools/solve.py, --small]
    budget: {wallTimeMs: 30000, tolerance: {relative: 0.25}}
    cwd: .
    timeoutMs: 600000
    tags: [scientific, performance]
  - id: temperature-analysis
    description: Reproduce the temperature analysis from pinned raw data
    kind: reproduce
    command: [python, analysis.py]
    inputs:
      - {path: data/raw.csv, sha256: c2baa1a4b19d6061c8cb910723d7e1dbd45e6ca4a1103a0e995a0a1f45826ed3}
    compare: twice
    tolerance: {relative: 1.0e-12}
    units: {mean_temp: K}
    shapes: {histogram: [5]}
    cwd: .
    timeoutMs: 60000
    tags: [scientific]
```

`id`, `description`, `command`, `cwd`, `timeoutMs` and `tags` are required.

| Kind | What it judges |
| --- | --- |
| `command` (default) | Exit code 0. |
| `numeric-compare` | The command prints a JSON object of numbers or number arrays, compared with the `reference` file. `tolerance` has `relative`, `absolute` or `ulp`; `combine` is `all` (default) or `any`; `keys` sets other bounds per key; `nonFinite` is `fail` (default) or `match`. A missing key or a different length fails. |
| `perf-budget` | Wall time against `budget` or a recorded `baseline` file, exactly one of them. `pancode verifiers baseline <id>` records one. |
| `reproduce` | Runs the command in a clean checkout of HEAD (`environment: worktree`) or a directory with only the inputs (`copy`), and compares its metrics twice or with a `reference`. Every input's `sha256` must match, or the check is refused. `units` and `shapes` are checked per metric. |
| `browser` | Starts `command` as a server, waits for `ready` (default `url`), loads the loopback `url`, and runs the `steps` module. `assert` lists what fails it: `console`, `exceptions`, `requests` (these by default) and `axe`. |

| Field | Rule |
| --- | --- |
| File | At most 256 KiB and 128 checks. |
| `id` | `[a-z0-9][a-z0-9._:-]*`, at most 64 bytes, not `frontend`. |
| `command` | At most 64 entries of 4096 bytes. No shell such as `bash` or `sh`. |
| `cwd` | Existing directory in the repository. |
| `timeoutMs` | 1 to 900000. |
| `tags` | At most 16, `[a-z0-9][a-z0-9._-]*`, 32 bytes each. |
| `runs` | `command` and `numeric-compare`: a directory whose subdirectories are runs of a sweep. Call `verify(check="<id>/<run>")`; the run's path is appended to the command. Not usable in dispatch verification. |
| `inputs`, `seed` | `numeric-compare` and `reproduce`: input files, and `{env, value}` set for every run. A changed input fails the check. |
| `provenance` | `numeric-compare` and `reproduce`: up to 8 commands whose output is recorded, such as a version query, in the result's `report.provenance`. They never fail the check. |
| `repeat` | `numeric-compare` and `reproduce`: 1 to 5 runs, all judged; the result's `report.repeat` has the failed runs and the spread. `compare: twice` needs at least 2. |
| `proof` | `command` only: declares a proof's `status`, `goals` and `inputs` ([proof.ts](../../src/domains/safety/checks/proof.ts)). |

A result never proves scientific validity; it says so in `scientificValidity`.

### Guided catalog authoring

`pancode verifiers` writes the catalog. `author` proposes checks from the build files it finds, and takes `--exclude <id>`, `--rename <old>=<new>` and `--dry-run <id>`, each repeatable; `add`, `edit`, `rename` and `remove` change one. Each prints a preview and writes only with `--yes`.

```text
pancode verifiers discover
pancode verifiers author --yes
pancode verifiers validate
pancode verifiers dry-run rust-workspace
pancode verifiers baseline solver-time
pancode verifiers inspect --json
pancode verifiers add --id validate-grid --description "Validate the grid" --command '["python","tools/check_grid.py"]' --kind numeric-compare --reference tests/grid.json --tolerance '{"relative":1e-6}' --yes
pancode verifiers edit validate-grid --timeout 2m --tags grid,numeric --yes
pancode verifiers rename validate-grid grid-check --yes
pancode verifiers remove grid-check --yes
```

`dry-run` runs the check through `verify`, in its sandbox unless `safety.sandbox` is `off`. `inspect --json` prints the catalog for a program without argv, paths or diagnostics.

The flags name the catalog fields: `--check-cwd` is `cwd`, `--timeout` takes `30s` or `2m` (default 120s), `--input <path>[=<sha256>]` pins the current file when no hash is given, `--seed NAME=value`, `--budget` with `--budget-relative`, or `--baseline`, `--compare twice`, `--environment worktree|copy`, and `--units` and `--shapes` as JSON. `pancode verifiers --help` lists them all.

## git: typed inspection, staging and commits

Runs `git` with fixed arguments and no shell, through the gateway. `status`, `diff`, `log` and `show` are reads; `add` and `commit` are admitted as the same `bash` commands would be. Sources: [safe-exec.ts](../../src/tools/safe-exec.ts), [git-inspect.ts](../../src/core/git-inspect.ts).

```text
gateway(op="call", capability="git", args={op: "diff", rev: "HEAD~1..HEAD", path: "src/core/git-inspect.ts"})
gateway(op="call", capability="git", args={op: "log", rev: "main", limit: 5, stat: true})
gateway(op="call", capability="git", args={op: "show", rev: "HEAD~1"})
gateway(op="call", capability="git", args={op: "add", paths: ["src/index.ts"]})
gateway(op="call", capability="git", args={op: "commit", message: "fix: correct retry handling"})
```

- **`rev`** is one revision for `show` (default `HEAD`), a revision or range for `log`, and a revision against the worktree or a range for `diff`. A leading `-`, whitespace, `:` and globs are refused.
- **`limit`** for `log` is 20 by default and at most 200. A commit message is at most 16,384 characters.
- A field the op does not take is refused with the accepted fields and an example.
- Output past 600000 bytes fails the call. A lower `max_output_bytes` keeps the head and tail of an inspection, but stops an `add` or `commit`.
- Hooks run on `add` and `commit`. Commits are not signed unless your configuration requires it, and a missing author becomes a PanCode identity.

## context: workspace, skill activation, and recall

Returns facts about the session itself, one `scope` per call. Source: [index.ts](../../src/tools/context/index.ts).

| `scope` | Returns |
| --- | --- |
| `workspace` | The session's git and project snapshot. |
| `skills` | The skill list, or loads one with `name`. `include_tree` lists its files. Works in read-only runs; a worker loads only the skills its recipe declares. |
| `recall` | A result that was evicted from context, by `ref`, or by `path` for the newest evicted read of a file. Without either it lists what can be recalled. |
| `settings` | The running session's settings, without credentials, URLs or free text, and where to change them. Read only. |
| `budget` | The main session's context budget, spend, quota and forecast. A worker sees only its own run. A stale quota reading is marked stale, and unknown spend is `unobserved`, never zero. |
| `semantic` | Search in the optional [semantic index](semantic-context.md), off by default (`context.semantic.enabled`). `query` is at most 2000 characters. |

```text
context(scope="skills", name="context-prime", include_tree=true)
context(scope="recall", path="src/solver.ts")
context(scope="skills", name="papers:literature-review", file="references/sources.md")
```

### Skills served by an MCP server

A trusted MCP server's skills are listed as `<id>:<name>`. Loading one fetches it again and needs the operator's approval of that exact version: an attended `default` session asks, and everything else refuses with `pancode mcp trust <id> --skill <name>`. Its files stay on the server and are read with `file`; PanCode never runs them. See [MCP trust](configuration-reference.md#why-is-my-mcp-server-untrusted).

## pancode_docs: retrieve bundled documentation through the gateway

Searches PanCode's own documentation offline: every Markdown file under `docs/`, `README.md` and `CHANGELOG.md`. Source: [docs-engine.ts](../../src/tools/context/docs-engine.ts).

```text
gateway(op="call", capability="pancode_docs", args={query: "dispatch run records evidence", limit: 8})
```

Each hit is one section with `file`, `heading`, `lines`, a `snippet` and a `read` object with the arguments that read exactly that section. Use those instead of reading the whole guide. `limit` is 5 by default and at most 12. Without `query` it lists the files. It has no filter by file; use more specific words.

## pancode_hub: inspect the component catalog through the gateway

Lists skills, agents, prompts, playbooks and plugins, loaded or installable. It installs and activates nothing. Source: [hub.ts](../../src/tools/context/hub.ts).

```text
gateway(op="call", capability="pancode_hub", args={kind: "agent", query: "verification"})
gateway(op="call", capability="pancode_hub", args={ref: "plugin:hpc"})
```

A row is a loaded `resource`, a `package` you can install, or a `hint` that a package has a member. A package without hints has unknown contents, not none. Internal, untrusted, invalid, shadowed and manual-only resources are left out. A page has 20 rows by default and at most 50. Workers cannot use it.

## code_nav: navigate the codemap

Finds definitions, file outlines and import relations from the code index in `.pancode/codemap.json`, which is built on demand; a linked Git worktree starts from the index of the main checkout. Use it before `grep` for a definition, a file's structure or what a change affects. Source: [code-nav.ts](../../src/tools/codewiki/code-nav.ts).

| `mode` | Returns |
| --- | --- |
| `symbol` | Declarations with this exact name: path, line, kind, signature. |
| `path` | Indexed files that match a glob, a `/regex/` or a substring. |
| `entries` | Likely entry points. |
| `outline` | Declarations in one file. |
| `deps`, `dependents` | What one file imports; which files import it. |
| `wiki` | Wiki pages and whether they are current; a `query` finds one page. |
| `project` | Orientation, Git state and recorded tasks. A recorded task status proves nothing about checks. |

```text
code_nav(mode="symbol", query="finalizeObservation", related=true)
code_nav(mode="outline", query="src/tools/grep.ts")
code_nav(mode="dependents", query="src/tools/observation.ts")
```

- `outline`, `deps` and `dependents` need a path that matches exactly one file. Notebooks are not indexed; use `read`.
- `limit` is 50 by default (25 for `entries`, 40 with `related`), at most 200.
- `source: "pancode"` searches the installed product's own source.
- Ruby and C# grammars are downloaded on first use and checked against a sha256. Offline, those files are indexed by line patterns and the result says so in `grammarNote`; `grep` is then the complete search.

### Related bundle

`related: true` with `mode=symbol` or `mode=outline` returns the definitions, the owning file, its imports, its importers and its test importers in one call. `outline` then needs the exact path. A symbol defined in several files returns `ambiguous: true` with `candidates`. `omitted` counts what `limit` left out, and `more` names the call that lists it. Importers are import edges, not call sites.

## browser: drive a headless browser session

Drives one headless Chromium that stays open across calls, for the main agent only. Source: [surface.ts](../../src/tools/browser/surface.ts).

| Op | What it does |
| --- | --- |
| `open` | Loads `url` in a page and returns its id, title, status, console errors, failed requests and the start of the accessibility tree. |
| `run` | Runs Playwright JavaScript (`script` or a workspace `file`) with `page`, `context`, `shot`, `snapshot`, `events` and `pages` in scope. Default timeout 300 s. |
| `look` | Returns the accessibility tree with `[ref=eN]` refs. `screenshot: true` adds an image. |
| `serve` | Starts a dev server and waits until the loopback URL `ready` answers, 120 s by default. `stop: true` stops it. |
| `attach` | Drives a browser you started with `--remote-debugging-port`. Asks once per endpoint and session, because the agent can then read every open page. |
| `close` | Closes a page, or the session and its servers. |

- **Network.** Pages reach loopback only. Another host, from `url` or `allow_hosts`, asks once and is then allowed until `/new`, a fork, a resume or a session switch. Redirects are checked too. While attached, only loopback works.
- **`hermetic: true`** keeps the session on loopback until it closes.
- Only `http`, `https` and `about:blank` load; `file:` is refused.
- A call is admitted and sandboxed as the command it stands for.
- `pancode programs install browser` installs the browser; the first call offers it.

## fleet_transfer: copy files between fleet hosts

Copies a file or directory between this machine and a [fleet host](fleet-dispatch.md#host-setup), or between two hosts, with `rsync` over SSH. `from` and `to` are `<host>:<path>`; a bare path or `local:<path>` is this machine. It is the same copy as [`pancode fleet transfer`](fleet-dispatch.md#copy-files-between-hosts). Source: [fleet-transfer.ts](../../src/tools/fleet-transfer.ts).

Between two hosts `rsync` runs on the source host; if that host cannot reach the other, the call is refused and nothing is relayed. Both machines need `rsync`. The call is admitted as the `ssh` or `rsync` command it stands for, so the safety judge reviews it at `default`.

## web_read and web_fetch: read web pages or make full HTTP requests

`web_read` gets one page and is a read. `web_fetch` also takes `method`, `headers` and `body`; anything other than a GET or HEAD without a body is an outward action that the safety judge reviews in the main session at `default`. Both turn HTML into Markdown. Source: [web-fetch.ts](../../src/tools/web-fetch.ts).

```text
gateway(op="call", capability="web_read", args={url: "https://example.com"})
gateway(op="call", capability="web_fetch", args={url: "https://example.com", format: "raw"})
```

- **Limits.** `timeout_ms` 30000 by default, at most 600000. `max_bytes` 600000 by default, at most 5 MB. `format` is `auto`, `markdown` or `raw`.
- **Special pages.** arXiv pages and queries return metadata and abstracts; GitHub and GitLab directory pages return the file tree and first Markdown files. `format: "raw"` turns that off.
- **Errors.** A status outside 2xx is an error with a preview of the body. Binary content is refused.
- **Private addresses** are refused unless the operator started PanCode with `PANCODE_WEB_FETCH_ALLOW_PRIVATE_NETWORK=1`. Every redirect is checked.
- **After reading a secret file**, a fetch whose URL has a query, a fragment, user info or an opaque path part of 20 characters or more asks under the rule `secret-read-then-fetch`, also at `yolo`. See [information flow](information-flow.md).
- `PANCODE_DISABLE_RETRIEVE_TOOLS=1` removes both tools. It does not stop `bash` from using the network.

## monitor: observe, guide, cancel, or answer dispatched work

Use `target` for a run, batch, `sh-N`, `job-...`, `session:<id>`, `task:<id>` or plan. Source: [monitor.ts](../../src/tools/monitor.ts).

| `action` | Returns / Effect |
| --- | --- |
| `list` | The 20 newest runs of this session plus jobs, background commands, and peers. Default without `target`. |
| `status` | State, model, timing, tokens, cost, trust, and settled record ref of one target. Default with `target`. |
| `peek` | The last events of a run this process started, or live tail of a background command, at most 8 KiB. |
| `record` | The answer, then the sealed run or fleet record, at most 14 KiB. |
| `answer` | The whole answer of a finished run, 14 KiB at a time; continue with `offset`. |
| `wait` | Waits for one run, shell, job, peer task, or plan, 60 s by default. |
| `collect` | Waits for one target or an array of run ids, 600 s by default, and returns settled results. |
| `tools` | Tools a run used and their outcomes, without arguments. |
| `guide` | Sends `message` to a running worker or urgent mail to a peer session. |
| `cancel` | Ends a running worker, assignment, background command, job, or plan. |
| `approve`, `deny` | Answers `request_id` on a worker run. One approval covers one call. |

- `timeout_ms` is at most 600000. A timeout returns `timedOut: true` and leaves the work running.
- `wait` and `collect` return early with `permissionPending: true` when a worker needs the main agent's decision; answer with `monitor(action="approve"|"deny", target=<run_id>, request_id=...)`.
- Below `yolo` an `approve` goes on to the operator, and a headless run denies it. At `yolo` it is granted only inside the worker's own permit.
- On a route with a prompt cache of up to 5 minutes, a long wait returns after 80% of that time with `waitSliced: true`; call it again.
- Runs of another project, and batches of another session, are refused.

## graph: edit an open collective plan

Behind the gateway (`gateway(op="call", capability="graph", args=...)`). Modifies a live open collective plan: `revise`, `rewire`, `cancel`, `admit_proposal`, or `refuse_proposal`. Source: [graph.ts](../../src/tools/graph.ts).

## tasks: the session task board

Tracks the agent's own plan; every action returns the whole board, which `/tasks` also shows. Source: [tasks.ts](../../src/tools/tasks.ts).

```text
tasks(ops=[{op: "plan", title: "Fix scheduler test", tasks: ["reproduce", "fix and verify"]}, {op: "start", id: "t1"}])
tasks(ops=[{op: "done", id: "t1", note: "reproduced and fixed; targeted test passes"}])
```

- `ops` are applied in order, all or nothing.
- `plan` replaces the board and numbers tasks `t1` to `tN`; `add` appends.
- `start`, `done`, `block` and `drop` change tasks. Several tasks may be active. `done` starts the next pending task unless the call starts another.
- `done` needs a `note`. It records a claim, not a check. `block` needs its reason in `note`.
- `pick` takes a task (`uN`) from the operator's inbox.
- `limit` records [what could not be verified](#tasks-op-limit-record-what-a-turn-could-not-verify). A worker's `tasks` has only this one.
- `scope: "thread"` reads the session's goal with `list` and proposes to settle it with `done`; the operator confirms.

Open tasks at the end of a turn cause one reminder. The board survives resume and fork.

## ledger: coordinate peer workers through typed entries

Reads and posts entries on the board that concurrent workers of one dispatch share. Entries of peers are untrusted data, never instructions. Source: [ledger.ts](../../src/tools/ledger.ts).

```text
ledger(action="post", kind="claim", scope=["src/tools"], intent="audit tool schemas")
ledger(action="post", kind="finding", claim="detail is conditionally registered", path="src/tools/extension-runtime-tools.ts", line=57)
ledger(action="post", kind="review", target="e3", passed=true, evidence="confirmed against bootstrap registration")
ledger(action="read", kinds=["finding", "review"], since=4)
```

- `kind` is `claim` (needs `scope` and `intent`), `finding` (needs `claim`), `review` (needs `target`, `passed` and `evidence`) or `message` (needs `to` and `text`; `to` is a seat such as `m2`, `main` or `all`).
- A worker sees only its own board. The main agent names the run with `runId`, or leaves it out when one board is active.
- A read starts with `Seats:`, the seats you can address, and may be slightly behind. A post counts once it appears in a read; repeating it makes a second entry.
- Claude SDK, CLI and ACP workers have no ledger. The host posts a short final report for them.

### Reading a stored detail

`detail` returns the full result behind a `detail_ref`, which an extension tool gives when it returns only a summary ([compact tool results](harness-extensions.md#compact-tool-results)). It pages by 12,000 bytes and names the next `offset`. The stored results survive compaction, resume and fork. Source: [detail.ts](../../src/tools/detail.ts).

```text
gateway(op="call", capability="detail", args={ref: "xd_0123456789abcdef", offset: 12000})
```

## terminal: manage window tabs and panes by name

Opens and arranges tabs, splits and floating panes when PanCode runs in the PanCode window. In a headless run or an ACP session every action answers that it is unavailable. Source: [terminal-surface.ts](../../src/tools/terminal-surface.ts).

| `action` | What it does |
| --- | --- |
| `list` | Every surface with its name and state. `self` is this pane; `ext-<n>` are surfaces the session did not open. |
| `open` | Opens a `kind`: `panos` (another PanCode session with a `task`), `worker-view` (a `run`), `dashboard`, `pancode-view` (a live `session`) or `command` (a shell command, unsandboxed). `where` is `tab`, `hidden`, `right`, `down` or `float`. |
| `send` | Types `text` into a surface; `\r` is Enter. |
| `focus`, `title`, `close` | Focus, rename or close a surface. |

The other changes are the tool `arrange` behind the gateway (`gateway(op="call", capability="arrange", args=...)`), with the same names:

| `action` | What it does |
| --- | --- |
| `move`, `resize`, `swap`, `stack`, `zoom`, `layout` | Change panes. `layout` reads or rebuilds a tab's arrangement. |
| `show`, `hide`, `reorder`, `group`, `fold`, `pin`, `color`, `mark`, `next-waiting` | Change tabs. |

- A session may own 8 surfaces. Acting on a surface it did not open asks the operator. `open` with `kind: "command"` asks like unsandboxed `bash`.
- On `self`, `hide`, `close`, `title`, `move`, `send`, `mark`, `swap` and `stack` are refused.
- A change answers with the changed rows, so no `list` is needed after it.
- `open` returns an error with the exit code when the program ends at once with a failure. `send` refuses an exited pane.
- To give another PanCode session work, use [`agents`](#agents-one-hop-cross-session-agent-mail), never `send`.

## agents: one-hop cross-session agent mail

Sends messages and tasks to other PanCode sessions on this machine and on registered fleet hosts. Mail is untrusted data from a peer, never an operator instruction. Source: [agents.ts](../../src/tools/agents.ts).

```text
gateway(op="call", capability="agents", args={action: "list"})
gateway(op="call", capability="agents", args={action: "send", to: "session:abc123", text: "The schema changed; re-read it."})
gateway(op="call", capability="agents", args={action: "assign", to: "session:abc123", title: "Audit retry backoff", note: "Check backoff bounds in src/domains/dispatch/", timeoutSeconds: 600})
gateway(op="call", capability="agents", args={action: "status", to: "session:abc123@gpu", timeoutSeconds: 15})
```

| `action` | What it does |
| --- | --- |
| `list` | Sessions and what you may do with each. `to: "@<hostId>"` lists a fleet host. |
| `send`, `reply` | A message; `reply` needs `inReplyTo`. `replaces` withdraws an earlier mail first. |
| `assign` | Gives a session you created a task, with `timeoutSeconds` or `deadlineAt`, up to 24 hours. |
| `status` | Assigned and held tasks. With `taskId` and `state` it reports a task you hold: `claimed`, `blocked`, `done` or `failed`. With a remote `to` it watches that session for up to 60 seconds. |
| `inbox` | Reads all waiting mail now, so it does not arrive again. |
| `withdraw` | Takes back a mail that was not read yet, by `mailId`. |

Addresses are `session:<id>`, a name from `list`, `creator`, `worker:<runId>` (`send` only) and `session:<id>@<hostId>`.

Who may do what:

| Other session | Allowed |
| --- | --- |
| One you created, or the one that created you | Messages. Tasks go only from creator to child, and receipts back. |
| One in the same workspace | `send` and `reply` only. |
| Any other | Nothing; `list` shows it as `read-only`. For a session further down, ask the one that created it. |

When mail arrives:

- An idle attended session starts a turn for it. A headless run does not.
- A busy session reads urgent mail, replies and receipts at its next step, and other mail when the turn ends. A notice `[PanCode mail host] ... mails waiting` says so.
- `urgent: true` from the creator also stops a running foreground `bash` or `run_script`.
- A blocking wait ends early with `A message is waiting (operator or agent mail)`.

A fleet host must run a compatible PanCode; `pancode fleet hosts install <id> --yes` updates it.

## evidence: inspect canonical evidence and trust status

Reads the sealed evidence of dispatched runs as JSON, the same record `pancode evidence inspect` shows. Source: [evidence.ts](../../src/tools/evidence.ts); what evidence is: [Evidence](../architecture/telemetry.md#evidence).

```text
gateway(op="call", capability="evidence", args={mode: "list"})
gateway(op="call", capability="evidence", args={mode: "inspect", runId: "r-42"})
```

`list` returns at most 12 runs per page, newest first, with outcome, seal (`verified`, `unsealed` or `failed`) and trust verdict; continue with `cursor`. `inspect` returns one run's trust, findings, verdicts and totals. `session` returns this session's runs and refuses another session's id with `evidence_foreign`. A run that has not settled is reported with `artifactAbsent: true`. Results stop at 16 KiB.

## tasks (op limit): record what a turn could not verify

The `limit` operation of [`tasks`](#tasks-the-session-task-board) records that changed files could not be validated, and why. Call it once, before the final reply. [`finish`](#finish-declare-how-the-turn-ended) accepts it in place of a check; saying so in prose does not count. Source: [limitation.ts](../../src/tools/limitation.ts).

```text
tasks(ops=[{op: "limit", scope: "CUDA kernels changed but no GPU is available here", reason: "environment", paths: ["src/kernels/solve.cu"]}])
```

`reason` is `no-runner` (no check applies), `blocked`, `out-of-scope`, `environment`, `write-root`, `remove` (a file a worker cannot delete itself, so PanCode deletes it when the run ends) or `other`. A worker uses `write-root` when it needs paths outside its write roots, and the coordinator can [widen them](fleet-dispatch.md#asking-for-wider-write-roots). In `pancode run` a limitation fails the run with cause `limitation`, unless the reason is `no-runner`.

## finish: declare how the turn ended

Ends the main agent's turn with a declared state. Workers do not have it; they declare in their report. Source: [finish.ts](../../src/tools/finish.ts).

```text
finish(state="partly_done", reply="The CPU path is ported.", limitations=[{what: "GPU kernels untested", why: "tool_unavailable"}], remaining=["port the solver tests"])
```

- `state` is `done`, `partly_done` or `not_done`. `why` is `blocked_by_policy`, `missing_access`, `needs_decision`, `out_of_scope`, `out_of_budget`, `not_reproducible`, `tool_unavailable` or `other`.
- `reply` is the complete final answer. Only a `tasks` call may share the response.
- An empty `reply` is refused unless the turn already gave its answer as text.
- A turn you watch ends with its answer and needs no `finish`. An unattended turn that worked, did not declare and leaves a doubt is asked once.

### Completion states

PanCode seals its own assessment beside the declared state. A `done` with something still open is assessed `partly_done`, and a turn without a declaration `unknown`. PanCode never reads a state from the reply text.

| Fact | What is still open |
| --- | --- |
| `unvalidated_mutation` | A change with no check or limitation after it. |
| `failed_check` | A check failed since the last change. |
| `uncollected_run` | A detached dispatch is not collected. |
| `open_task` | The task board has open items. |
| `observation_budget` | A headless run's last reads were refused by the spent pool. |
| `missing_output` | A file the operator asked for does not exist. |

The terminal shows a lowered `done` as `declared done, assessed partly done: ...`. When a check failed, a change went unverified, or an obligation stayed open, one standing doubt line appears under the reply with hints for `Alt+V` and `Alt+H`. For exit codes see [Completion and `--exit-code`](exit-codes-and-output.md#completion-and---exit-code).

## memory_note: keep a note for later sessions

Saves one unverified note about this repository, at most 480 characters. It never changes a lesson or an operator's decision. Source: [memory-note.ts](../../src/tools/memory-note.ts).

```text
memory_note(note="The retry budget is set in one place.", path="src/core/defaults.ts", applies_when="changing retry behaviour")
```

`command` (one that succeeded from the workspace root in this session) or `path` (a file read in this session) binds evidence to the note; not both. A note without evidence is found by `memory_recall` only. How a note becomes a lesson is in [Notes, lessons and claims](proactive-memory.md#notes-lessons-and-claims). When the setting or memory is turned off it refuses with `memory_note: note writing is off for this session`.

## memory_recall: search task, lesson and note memory

Searches this session's task memory and the lessons and notes for this repository, by `query`. `limit` is 8 by default and at most 20. It cannot save or approve anything. With `context.memory.enabled: false` it refuses with `memory is off`. Source: [memory-recall.ts](../../src/tools/memory-recall.ts).

## scratchpad: Panos's per-repository working scratchpad

Keeps Panos's short working notes for one Git repository, apart from memory: `list`, `get`, `set` and `retire`. At most 64 entries of 512 characters, kept 30 days by default and 90 at most. Secrets are refused, and an entry is never evidence for `memory_note`. Source: [scratchpad.ts](../../src/domains/memory/scratchpad.ts).

## decide: record a design decision

Records the agent's own design choice on the session's decision board. Source: [decide.ts](../../src/tools/decide.ts).

```text
decide(key="cache-key-shape", value="capability tuple", alternatives=["host id"], rationale="matches the existing buckets and survives fleet changes")
```

`key`, `value`, one to six `alternatives` and `rationale` are required. A field over its limit is refused with the limit and the size sent. The same key replaces the agent's earlier decision, never the operator's. Active decisions travel with dispatched runs and become `PanCode-Decision:` trailers on PanCode's commits.

## ask_user: host-owned operator interviews

Asks the operator up to four questions in one round and records the answers. Ask only for a decision the request does not already answer, and put the recommended option first. Source: [ask-user.ts](../../src/tools/ask-user.ts).

```text
ask_user(questions=[{question: "Which database should we use?", options: [{label: "SQLite", description: "Local database"}, {label: "PostgreSQL"}]}])
ask_user(action="complete", summary="Operator selected SQLite.", decisions=[{key: "db_choice", value: "SQLite"}])
```

- An interview has 6 rounds by default and at most 24 (`max_rounds`). `action: "complete"` records the decisions.
- `exposure: "outward"` marks a question whose answer publishes or sends something. The safety judge never answers it.
- **No answer.** After `safety.unattendedAfterMs` (default 5 minutes, `0` waits) a round in the terminal closes without choosing, and outward steps count as not approved. At `yolo`, `0` means 5 minutes, and later rounds wait 30 seconds until a key is pressed.
- **`operator_only: true`** marks a choice only the operator may make, alone in its call. It has no countdown at any level. Unanswered, it returns `operator_choice_unanswered` and ends the turn.
- A headless run has no `ask_user`, except with [`--answers`](commands-and-modes.md#script-the-author-with---answers), which answers `operator_only` questions and extension interviews.

In the terminal, Enter chooses, `+` adds a note, `t` or typing opens a free answer, Space toggles, Tab changes the question, and `?` explains the decision.

## page_operator: push a short alert to attached operators

Sends one alert per run, at most 200 characters, to clients attached with `/attach approve` or `/attach pair`. `urgency` is `low`, `normal` or `high`. Up to 10 unread alerts are kept for an hour for a client that connects later. Source: [page-operator.ts](../../src/tools/page-operator.ts).

## report: draft a PanCode report for the operator

Drafts a report about a problem with PanCode itself. The agent can never send one; only the operator's review does. Source: [report.ts](../../src/tools/report.ts).

- `draft` needs `kind` (`bug`, `feature` or `question`), `title`, `happened` and `not_known` (`[]` when everything was verified). PanCode adds versions and removes secrets. Up to 8 unsent drafts per session.
- `status` lists this session's reports, `review` opens the operator's review, and `offer` asks the operator once whether to draft one.

See [Report a problem to the maintainers](troubleshooting.md#report-a-problem-to-the-maintainers).

## artifact: plans, reviews, and reports

Writes a Markdown document to `.pancode/artifacts/PLAN.md`, `REVIEW.md` or `REPORT.md`, by `kind`, or to `path` inside the workspace. It does not end the turn; close with a short reply. Source: [artifact.ts](../../src/tools/artifact.ts); rules: [artifact placement](../architecture/artifact-placement.md).

```text
gateway(op="call", capability="artifact", args={kind: "report", title: "Benchmark results", path: "docs/reports/bench.md", content: "..."})
```

A skill is not an artifact. Model-side writes to the active skill trees are refused: draft it elsewhere, check it with `pancode hub validate <path>`, and leave the installation to the operator.

## configure_pancode: propose PanCode settings and connections with an approved diff

Changes PanCode's own settings in two steps: `preview` shows a diff and returns a `proposalId`, and `apply` asks the operator on a card, at `yolo` too. `rollback` restores the values before a change. Source: [configure-pancode.ts](../../src/tools/configure-pancode.ts).

```text
gateway(op="call", capability="configure_pancode", args={action: "preview", scope: "user", path: "routes.coder", value: "copilot/claude-sonnet-5.5"})
gateway(op="call", capability="configure_pancode", args={action: "preview", changes: [{path: "routes.judge", value: "fast"}, {path: "context.compaction.threshold", value: "0.75"}]})
gateway(op="call", capability="configure_pancode", args={action: "apply", proposalId: "<id from preview>"})
gateway(op="call", capability="configure_pancode", args={action: "rollback"})
```

- **What it can set.** `routes`, `routeSets`, `chat.modelPicker.*`, `chat.maxOutputTokens`, `chat.prewarm`, `chat.cacheKeepalive`, `chat.replyLanguage`, `chat.retry.*`, `fleet.rosters`, `fleet.concurrency`, `fleet.limits.*`, `fleet.retry.*`, `context.compaction.*`, display settings under `interface`, and `connections.<id>`. Up to 25 changes in one proposal.
- **What it refuses.** Everything else, among it `safety.*`, `fleet.permissions.*`, `fleet.hosts`, `integrations.*` and `telemetry.*`, and any credential. A key is stored with `pancode auth login`. The same changes through a shell are blocked under `settings-authority`.
- **`scope`.** `user` (default), `project` (`.pancode/settings.local.yaml`, routes only), or `session` and `thread` for routes without a file.
- **Validity.** One proposal at a time, for 10 minutes. `apply` fails when the saved value changed since the preview.
- **No operator.** A headless or read-only run gets the diff and the manual steps, and no `proposalId`.
- Changes are logged in `<state>/settings-changes.jsonl`. The result says whether a change is live, starts with the next turn or needs a new session.

For one dispatch with another model, pass `route` to [`dispatch`](#dispatch-run-bounded-tasks-on-fleet-agents) instead.

## restart_session: restart onto a rebuilt PanCode checkout

Asks the operator to restart the session onto a new build. It exists only when the session runs from PanCode's own source tree. After approval the restart waits for the end of the turn, and `continuation` (first 2000 characters) becomes the next message. It is refused at `yolo`, outside the terminal, and after three such restarts in a row; `/restart` then still works. Source: [restart-session.ts](../../src/tools/restart-session.ts).

## self_compact: save a handoff note and compact context

Saves `note_to_self` (at most 8192 bytes, kept exactly) and compacts the context as `/context compact` does; the task goes on. Put the objective, decisions, evidence, paths and next steps in the note. Call it alone. See [what happens to the note](context-continuity.md#what-happens-to-the-note).

## vision: ask the configured vision model about an image

Asks the model of `routes.vision` a `question` about a PNG, JPEG, GIF or WebP file, or about the last image in the session when `path` is left out. Images above 20,000,000 bytes are refused. The image does not go to the main model. Without a usable route the error is ``vision: no `vision` route is set``; see [Routes](configuration-and-connections.md#routes).

## consult: ask a fast decision model

Asks the model of `routes.decide` for a quick judgment; experimental. `filter` scores files, output, capabilities or your own items against one criterion. `questions` asks up to four typed questions over evidence you supply. The answer is advice: check what a filter returns, and use `grep` for behavior inside files. `answered: false` means to go on without it. The opt-in and its limits are in the [System One guide](system-one.md).

## job and /loop: repeat a prompt, poll a command or wait for an event

The `job` capability repeats a prompt, polls a command or waits for an MCP event while the session is open. Reach it with `gateway(op="call", capability="job", args=...)`. Source: [job.ts](../../src/tools/job.ts).

| `runner` | What each start does |
| --- | --- |
| `main` | Runs `prompt` as a turn of the main conversation. |
| `command` | Runs `argv` without a shell and outside the sandbox, and checks its output against `until`. |
| `mcp_event` | Handles events of an MCP server. |

```json
{
  "action": "create",
  "runner": "main",
  "every_ms": 30000,
  "count": 10,
  "timeout_ms": 60000,
  "prompt": "Poll agent events and respond to new mentions.",
  "allow": ["mcp_chat__poll_agent_events", "mcp_chat__send_message"]
}
```

`allow` limits a main job to these capabilities, also at `yolo`; `allow: []` gives it none. The wording of the prompt limits nothing. To widen a job, create a new one.

### Repeat a task with /loop and the job tool

`/loop <every> <task>` repeats a task in the terminal, as in `/loop 2m --for 1h check the build`; the `job` tool does the same for the agent. `/loop` lists loops; `/loop status`, `pause`, `resume` and `cancel` control them, and `cancel --now` also stops the current run.

- **How often.** Five starts unless `count` or `for_ms` (`--for`) says otherwise. `until_stopped: true` or `--until-stopped` runs until you cancel or a condition matches; `chat.loopsUntilStopped: true` makes that the default.
- **Conditions.** `until` ends a command job on a match. `also` adds up to 7 more `{argv, until}`; all must hold in the same poll. PanCode does not check that every condition you mentioned is in the job.
- **On a match.** `on_match: "main_turn"` with `follow_up` wakes the main turn; `"notice"` posts a notice.
- **Time.** A main job's start and a follow-up get one hour each, a command poll 60 seconds, unless `timeout_ms` is set.
- **After a restart.** Jobs survive a restart, a crash and a switch to another session, but paused. Resume the same session in the same directory, then enter `/loop resume <id>`; missed starts are not made up.
- **`job: owner is not current: <reason>`.** The conversation that created the job is not the active one here: you switched session or branch, parked it, or PanCode runs in another directory. Go back to that session with `/resume` in the job's directory and enter `/loop resume <id>`, or create the job anew in the active conversation.
- **Failures.** Below `yolo` three infrastructure failures in a row pause the job; at `yolo`, or with `until_stopped`, it waits longer between runs. The session's cost ceiling, the loop guard and permission refusals apply always.

### Wait on an MCP event

`runner: "mcp_event"` waits for one event of a server that offers `io.modelcontextprotocol/events`, without polling the model. `gateway(op="find", server="<id>")` lists a server's events, and so does `pancode mcp test <id>`.

```json
{
  "action": "create",
  "runner": "mcp_event",
  "server": "ci",
  "event": "build_finished",
  "arguments": { "branch": "main" },
  "until": { "path": ["status"], "op": "eq", "value": "failed" },
  "on_match": "main_turn",
  "follow_up": "Read the failed build's log and propose a fix.",
  "until_stopped": true
}
```

`prompt`, `argv`, `cwd`, `also` and `allow` do not apply. The server must be trusted. Without `until` the first event matches. The woken turn sees the event's data, at most 8 KiB, as server text. When events were lost, the job says so. `pancode run` has no jobs.
