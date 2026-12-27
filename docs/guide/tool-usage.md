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
| Read and search the workspace | [`read`](#read-page-through-a-file-with-offset-limit-and-tail), [`grep`](#grep-search-file-contents-with-ripgrep), [`find`](#find-locate-files-and-directories-by-glob-pattern), [`ls`](#ls-list-one-directory), [`count`](#count-words-lines-and-bytes-of-one-file), [`code_nav`](#codenav-navigate-the-codemap) |
| Change the workspace | [`edit`](#edit-exact-text-replacements-in-one-file), [`write`](#write-create-or-overwrite-a-whole-file), [`bash`](#bash-run-a-shell-command), [`run_script`](#runscript-stream-a-scientific-processing-step-to-disk), [`store`](#store-keep-results-and-datasets-outside-the-working-tree) |
| Prove something works | [`verify`](#verify-run-declared-verification-checks), [`evidence`](#evidence-inspect-canonical-evidence-and-trust-status), [`limitation`](#limitation-record-what-a-turn-could-not-verify), [`finish`](#finish-declare-how-the-turn-ended) |
| Delegate and supervise work | [`dispatch`](#dispatch-run-bounded-tasks-on-fleet-agents), [`monitor`](#monitor-inspect-dispatched-runs), [`steer`](#steer-guide-cancel-or-approve-a-running-worker), [`job`](#bounded-main-runner-jobs), [`ledger`](#ledger-coordinate-peer-workers-through-typed-entries), [`agents`](#agents-one-hop-cross-session-agent-mail), [`terminal`](#terminal-manage-window-tabs-and-panes-by-name) |
| Track and record decisions | [`tasks`](#tasks-the-session-task-board), [`decide`](#decide-record-a-design-decision), [`artifact`](#artifact-plans-reviews-and-reports), [`memory_note`](#memorynote-keep-a-note-for-later-sessions), [`memory_recall`](#memoryrecall-search-task-lesson-and-note-memory), [`scratchpad`](#scratchpad-panoss-per-repository-working-scratchpad) |
| Look things up | [`gateway`](#gateway-discover-and-call-secondary-capabilities), [`pancode_docs`](#pancodedocs-retrieve-bundled-documentation-through-the-gateway), [`pancode_hub`](#pancodehub-inspect-the-component-catalog-through-the-gateway), [`context`](#context-workspace-skill-activation-and-recall), [`git`](#git-typed-inspection-staging-and-commits), [`data`](#data-inspect-structured-files-through-the-gateway) |
| Reach outside the machine | [`web_read` and `web_fetch`](#webread-and-webfetch-read-web-pages-or-make-full-http-requests), [`browser`](#browser-drive-a-headless-browser-session), [`credential_present`](#credentialpresent-check-environment-or-file-for-a-credential-key), [`fleet_transfer`](#fleettransfer-copy-files-between-fleet-hosts) |
| Talk to the operator | [`ask_user`](#askuser-host-owned-operator-interviews), [`page_operator`](#pageoperator-push-a-short-alert-to-attached-operators), [`report`](#report-draft-a-pancode-report-for-the-operator) |
| Configure and manage the session | [`configure_pancode`](#configurepancode-propose-pancode-settings-and-connections-with-an-approved-diff), [`restart_session`](#restartsession-restart-onto-a-rebuilt-pancode-checkout), [`self_compact`](#selfcompact-save-a-handoff-note-and-compact-context), [`vision`](#vision-ask-the-configured-vision-model-about-an-image), [`consult`](#consult-ask-a-fast-decision-model) |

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
| `dispatch`, `steer` | direct | none | orchestrate | dispatch | sequential |
| `monitor` | direct | none | orchestrate | read | parallel |
| `job` | gateway | none | orchestrate | dispatch | sequential |
| `tasks` | direct | direct | orchestrate | read | sequential |
| `ledger` | gateway | direct | orchestrate | read | sequential |
| `terminal` | direct in the terminal UI, else gateway | none | orchestrate | read; `command` and `send` are judged as unsandboxed bash | sequential |
| `agents` | gateway | none | orchestrate | dispatch | sequential |
| `limitation` | gateway | direct | orchestrate | read | parallel |
| `finish` | direct | none | orchestrate | read | sequential |
| `memory_note` | direct when the session starts with `context.memory.surfaces.lessons` set to `agent` or `side` | none | orchestrate | read | sequential |
| `decide` | direct in the terminal UI, else gateway | direct | orchestrate | read | sequential |
| `consult` | direct when `routes.decide` is set at startup | none | orchestrate | read | parallel |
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

## Repeated calls: the loop guard and superseded results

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
- **Bundled `docs/*.md`.** Without `offset`, `limit` or `tail` the result is the first 80 lines and an index of sections with line ranges. Read one range, or pass `offset=1` for the whole file. [`pancode_docs`](#pancodedocs-retrieve-bundled-documentation-through-the-gateway) hits carry the range.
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
- **`background`** returns at once with `sh-<n>`. `monitor(mode="collect", batch_id="sh-<n>")` returns the output, and the command `kill sh-<n>` stops it.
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
- **Idle.** `safety.limits.bashIdleTimeoutMs` (default 0, off) stops a main-session command that prints nothing and uses under 1% of a CPU core for that long. A loop that only sleeps counts as idle; use [`job`](#bounded-main-runner-jobs) for such waits.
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
| `intent` | `{read_roots, write_roots, relevant_paths, expected_outputs, verification}`, at most 32 paths each. `verification` is up to 8 `{check, timeout_ms}` with ids [`verify`](#verify-run-declared-verification-checks) can run; an unknown id or a shell command is refused. Parallel tasks need separate `write_roots`. See [typed dispatch intent](../architecture/dispatch-typed-intent.md), also for reading [outside the workspace](../architecture/dispatch-typed-intent.md#68-granted-read-roots). |
| `gate` | One check id, short for `intent.verification`. Not both. |
| `briefing` | Background for the worker, not instructions; at most 12,000 bytes. |
| `context` | Parent history: `isolated` (default), `fork` (all) or `splice` (chosen `paths` or `refs`). |
| `mode` | `parallel` (default), `sequential`, `pipeline` (each task gets the previous output), `compete` or `council`. |
| `detach` | Returns ids at once; collect with [`monitor`](#monitor-inspect-dispatched-runs). Parallel mode only, not with `review` or `timeout_ms`. |
| `worktree`, `apply` | `worktree: true` isolates a writer in a git worktree; `apply` is `merge` (default) or `preserve`. |
| `writers: 1` | Runs writers one after another while readers run in parallel. |
| `review` | One task: `true` or `{reviewer, max_cycles, host, route}`. Two review cycles by default, at most 4. |
| `budget` | `{toolCalls}`, an estimate, held at `fleet.limits.toolCallsPerRun` (default 300). |
| `routing` | Hard bounds `maxCostUsd`, `deadlineMs`, `requiredCapabilities`. |
| `envelope` | Bounds for the whole batch: `deadline_ms`, `tokens`, `runs`. |
| `timeout_ms` | Aborts the whole call. |
| `max_output_bytes` | Returns full answers within this many bytes, instead of the compact form that names `monitor(mode="answer", run_id=...)`. |
| `persona`, `tool_profile`, `tags`, `record`, `result_summary_max_bytes` | Prompt persona, narrower tool set (`minimal-local`, `science-local`), store tags the worker may write, recording, and summary size. |

Compete and council:

| Argument | Contract |
| --- | --- |
| `candidates` | Compete: 2 to 4 (default 2), or one `{route, host}` per candidate. Each works in its own worktree. |
| `team` | Compete: 1 to 4 members per candidate; above 1 needs `select`. |
| `select` | `{check, metric, direction}` picks the winner by a number the host measures. |
| `judge` | `{agent, route, host}`. Default `verifier` for compete and `oracle` for a council. |
| `roster` or `members` | Council: a `fleet.rosters` name, or 2 to 5 `{label, route, agent}`. |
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

A worker with the `verifier` or `debugger` recipe has no shell. Commands in its task become checks it can run as `verify(check="gate-1")`, `gate-2` and so on. Source: [task-gates.ts](../../src/tools/verify/task-gates.ts).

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
| `provenance` | `numeric-compare` and `reproduce`: up to 8 commands whose output is recorded, such as a version query. They never fail the check. |
| `repeat` | `numeric-compare` and `reproduce`: 1 to 5 runs, all judged. `compare: twice` needs at least 2. |
| `proof` | `command` only: declares a proof's `status`, `goals` and `inputs` ([proof.ts](../../src/tools/verify/proof.ts)). |

A result never proves scientific validity; it says so in `scientificValidity`.

### Guided catalog authoring

`pancode verifiers` writes the catalog. `author` proposes checks from the build files it finds; `add`, `edit`, `rename` and `remove` change one. Each prints a preview and writes only with `--yes`. `pancode verifiers --help` lists all fields.

```text
pancode verifiers discover
pancode verifiers author --yes
pancode verifiers validate
pancode verifiers dry-run rust-workspace
pancode verifiers baseline solver-time
pancode verifiers add --id validate-grid --description "Validate the grid" --command '["python","tools/check_grid.py"]' --kind numeric-compare --reference tests/grid.json --tolerance '{"relative":1e-6}' --yes
```

`dry-run` runs the check through `verify`, in its sandbox unless `safety.sandbox` is `off`.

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

Finds definitions, file outlines and import relations from the code index in `.pancode/codemap.json`, which is built on demand. Use it before `grep` for a definition, a file's structure or what a change affects. Source: [code-nav.ts](../../src/tools/codewiki/code-nav.ts).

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

## monitor: inspect dispatched runs

Reads the state of dispatched runs, background commands and jobs, and waits for them. It changes nothing. A main agent can use it only on detached runs, because an attached `dispatch` blocks until it ends. Source: [monitor.ts](../../src/tools/monitor.ts).

| `mode` | Returns |
| --- | --- |
| `list` | The 20 newest runs of this session. Default without `run_id`. |
| `status` | State, model, timing, tokens, cost and trust of one run. Default with `run_id`. |
| `peek` | The last events of a run this process started, at most 8 KiB. |
| `record` | The answer, then the sealed run record, at most 14 KiB. An unfinished run is an error. |
| `answer` | The whole answer of a finished run, 14 KiB at a time; continue with `offset`. |
| `wait` | Waits for one run or job, 60 s by default. |
| `collect` | Waits for a whole detached `batch_id`, a list of `run_ids` or a background command `sh-<n>`, 600 s by default, and returns every result. |
| `tools` | Tools a run used and their outcomes, without arguments. |

```text
monitor(run_id="run-01H...", mode="peek")
monitor(mode="collect", batch_id="sh-2")
```

- `timeout_ms` is at most 600000. A timeout returns `timedOut: true` and leaves the work running.
- `wait` and `collect` return early with `permissionPending: true` when a worker needs the main agent's decision; answer with [`steer`](#steer-guide-cancel-or-approve-a-running-worker).
- On a route with a prompt cache of up to 5 minutes, a long wait returns after 80% of that time with `waitSliced: true`; call it again.
- `scope: "jobs"` with `job_id` reads [jobs](#bounded-main-runner-jobs) instead of runs.
- Runs of another project, and batches of another session, are refused.

## steer: guide, cancel, or approve a running worker

Changes a running detached worker, or answers its permission request. Source: [steer.ts](../../src/tools/steer.ts).

| `action` | What it does |
| --- | --- |
| `guide` | Sends `message`; the worker reads it at its next turn. Claude CLI, Antigravity and ACP workers cannot be guided and return an error. |
| `cancel` | Ends the run with `outcome=canceled`. With a detached assignment id it also stops further attempts. |
| `approve`, `deny` | Answers `request_id`. One approval covers one call. |
| `revise`, `admit_proposal`, `refuse_proposal` | Change the open plan named in `collective`: a task's prompt, write roots or dependencies, or a worker's proposed tasks. |

```text
steer(run_id="run-01H...", action="guide", message="Skip the docs sweep; limit the fix to tests/contracts and report the diff.")
steer(run_id="run-01H...", action="approve", request_id="req-...")
```

Below `yolo` an `approve` goes on to the operator, and a headless run denies it. At `yolo` it is granted only inside the worker's own permit. Requests marked for the operator, and those the safety judge is deciding, cannot be approved here. A run another PanCode process is running is refused with that process's pid.

## tasks: the session task board

Tracks the agent's own work plan. Source: [tasks.ts](../../src/tools/tasks.ts); read class, sequential.

| Argument | Contract |
| --- | --- |
| `scope` | Optional: `board` (default) for the session task board, or `thread` for this session's bound goal thread (`action="list"` reads the goal, and `action="done"` with `note` proposes settling it, persisted only on operator confirmation). |
| `action` | Required: `plan`, `add`, `pick`, `start`, `done`, `block`, `drop`, `list`. (`scope="thread"` accepts only `list` and `done`.) |
| `title` | Required for plan. |
| `tasks` | Task-title array for plan/add. |
| `initialStatus` | Plan/add only: `pending` or `blocked`; proposal-mode work starts blocked with a note. |
| `id` | Required for pick/start/done/block/drop; task IDs (`tN`) or operator task ID (`uN`) for pick. |
| `ids` | `done`, `block` and `drop` only: a list of task IDs in place of `id`, such as `ids=["t1","t2"]`. The action applies to each in order and stops at the first failure. Sending both `id` and `ids` is refused. |
| `note` | Required for done (completion claim and validation outcome) and block (reason); optional drop reason. |

Plan replaces the prior board and assigns pending IDs `t1..tN`. Start marks one task active; other active tasks stay active until they are done, blocked or dropped, so concurrent work reads as active. Done records the agent's completion claim on the session ledger; its note does not certify validation. Verification receipts record observed checks separately. Block requires a reason and suppresses the open-task nudge; drop cancels without reusing the ID. Pick links an operator inbox task; a self-authored plan is not operator authorization. Every action returns the whole board.

The tool coerces weak-model shapes before validation: a numeric id becomes `tN` (`uN` for `pick`), a JSON-string `tasks` array is parsed, and `{title}` objects collapse to their titles. Mutations persist full-snapshot `taskLedger` entries, replayable after resume/fork and available to the footer and `/tasks` overlay. At turn end, pending/active tasks trigger one nudge; record the resulting terminal state. Live fleet runs link to the board through `activeRunIds`; this process-live link clears after resume/fork. Claude TODO calls map to the same board.

```text
tasks(action="plan", title="Fix scheduler test", tasks=["reproduce", "fix and verify"])
tasks(action="start", id="t1")
tasks(action="done", id="t1", note="reproduced and fixed; targeted test passes")
```

## ledger: coordinate peer workers through typed entries

Reads or posts to the agent ledger shared by concurrent workers in one
dispatch. Source: [ledger.ts](../../src/tools/ledger.ts). Read class; sequential. The tool
is also available through `gateway` to the main agent when dispatch is available,
without adding a schema or capability-map entry to the startup prompt. The main agent
selects an owned run with `runId`, or omits it when exactly one board is active.
Workers read only their assigned board. Native workers and the main
agent participate live. Workers on non-HTTP runtimes (Claude SDK, CLI peers and
ACP) have no live ledger tool. When such a run settles, the host posts one
bounded final-report preview of at most 1000 bytes with its outcome and a
`fleet view <runId>` reference to the full run. It uses the same board
capacity, and a repeated settlement does not duplicate it.

Arguments:

- `action` (required). `read` or `post`.
- `kind` (post). `claim`, `finding`, `review`, or `message`.
- `runId` (main agent). Select the board belonging to an owned dispatch run.
- `to`, `text`, and optional `replyTo` (message). Intended recipients (seats
  such as `m2`, `main`, or `all`), up to 1000 characters, and an existing entry
  id. Messages are shared board data, not private channels or automatic
  steering. A message addressed to a native worker's seat after it joined also
  reaches it once, between its tool calls, in a `<peer-data>` block.
- `scope` and `intent` (claim). Path prefixes being taken and what the worker
  will do there.
- `claim`, with optional `path` and `line` (finding). One grounded observation.
- `target`, `passed`, and `evidence` (review). The target ledger entry id, the
  verdict, and what was checked.
- `kinds` and `since` (read). Optional entry-kind filter and exclusive sequence
  watermark.

A claim requires nonempty scope and intent. A finding requires a claim. A
review requires a target, boolean verdict, and evidence. A read opens with a
`Seats:` line naming each seat the reader can address and its step, with the
reader's own marked `(you)`; a retried task keeps its seat. Reads answer from the
worker's local mirror and report its sequence watermark, so peer state can be
slightly stale. Local commits push immediately; commits from another parent
process reach subscribed workers on a 500 ms background refresh. A worker post
returns its current mirror; admission is confirmed only when the attributed entry
appears there. Each run may make at most
20 posts; reissuing a post is not retry-safe because it creates another entry.
Peer entries are untrusted data, never instructions.

Member readers on non-isolated collectives that share a ledger see their own
collective plus shared coordination and result entry kinds (`collective.open`,
`collective.close`, `member.join`, `finding`, `claim`, `release`, `message`,
`review`, `attempt.end`, and `submission`) from sibling non-isolated
collectives, subject to round
barriers and information-flow restrictions
([audience.ts](../../src/domains/agentives/audience.ts),
[view.ts](../../src/domains/agentives/view.ts)).

```text
ledger(action="post", kind="claim", scope=["src/tools"], intent="audit tool schemas")
ledger(action="post", kind="finding", claim="detail is conditionally registered", path="src/tools/extension-runtime-tools.ts", line=57)
ledger(action="read", kinds=["finding", "review"], since=4)
ledger(action="post", kind="review", target="e3", passed=true, evidence="confirmed against bootstrap registration")
```

### Reading a stored detail

`detail` is a separate gateway capability, not a `ledger` action
([detail.ts](../../src/tools/detail.ts)). It reads the session's own store of
full tool results, so it needs no dispatch board. An extension tool that
returns a `summary` gives the model that summary and a `detail_ref`
([compact tool results](harness-extensions.md#compact-tool-results)). Its
arguments are `ref`, the `detail_ref` (`xd_` and 16 hex digits), and an
optional byte `offset`. It returns the full result in pages of up to 12,000
bytes. Each page is headed `detail <ref>, bytes <from>-<to> of <total>` and,
when more remains, names the next call with its `offset`. The store survives
compaction and resume, and a forked session resolves ancestors through at most
eight parent hops.

The main session registers `detail` behind the gateway only when it is needed:
when an extension runtime tool is published, and when a session switch or
resume brings in a session whose detail store holds entries, so a saved ref
stays readable after its extension is removed
([extension-runtime-tools.ts](../../src/tools/extension-runtime-tools.ts)).
Registering it adds no schema and no startup prompt entry, so the session's
attached tool set does not change. Workers never receive it.

```text
gateway(op="call", capability="detail", args={ref: "xd_0123456789abcdef", offset: 12000})
```

## terminal: manage window tabs and panes by name

Manages tabs, split panes, and floating panes by name when PanCode runs directly in the PanCode window. Source: [terminal-surface.ts](../../src/tools/terminal-surface.ts), [terminal-arrange.ts](../../src/tools/terminal-arrange.ts), [terminal-rows.ts](../../src/tools/terminal-rows.ts), [terminal-host.ts](../../src/session-control/terminal-host.ts), and [terminal-host-arrange.ts](../../src/session-control/terminal-host-arrange.ts). Orchestrate plane, read base class (commands and typed keys project to unsandboxed bash), sequential. Attached directly in an interactive TUI coordinator; headless `run` and ACP keep it behind the gateway where every action reports unavailable, and workers never receive it.

| Argument | Contract |
| --- | --- |
| `action` | Required: `list`, `open`, `move`, `focus`, `show`, `hide`, `title`, `resize`, `close`, `send`, `reorder`, `group`, `fold`, `pin`, `color`, `mark`, `stack`, `zoom`, `swap`, `layout`, or `next-waiting`. Unknown arguments are refused verbatim (`terminal takes no <keys>; its arguments are <known keys>`). |
| `name` | For `open`: name for the new surface (defaults from `kind`). For `layout`: a tab, or a pane for its tab. For other actions: surface name from `list` (`self` is this pane, `ext-<n>` are foreign surfaces; `close` accepts `all` for every surface this session opened; `next-waiting` takes no `name`). |
| `kind` | `open` only: `panos` (a PanCode session in `cwd`, whose creator and initial `task` arrive by staged mail via `PANCODE_MAIL_LAUNCH`), `worker-view` (a dispatched `run`), `dashboard` (without `run`, this session's task board, defaulting to a float unless `where` says otherwise; with `run`, a fleet board in a tab or split), `pancode-view` (watch a live `session`), or `command` (an unsandboxed shell `command` run as the operator). |
| `where`, `near`, `ratio`, `rect` | `open` and `move` placement: `tab`, `hidden`, split `right`/`down` of `near` (default `self`) with optional share `ratio` (`0.1` to `0.9`; also used by `resize`, which answers the share the window set), or `float` over `near`'s tab with optional `rect` (`{x, y, width, height}` integer thousandths within `0..1000`, default `667,0,333,500`). `near` is also the reference tab for `reorder` (`before`/`after`) and the second pane for `swap`. |
| `cwd`, `task`, `run`, `session`, `command`, `unsandboxed_reason`, `destination`, `hidden` | Kind-specific launch parameters for `open`. `hidden: true` opens a command or view as a parked tab with no place in the strip; PanCode sessions never open hidden and are never hidden. |
| `text` | For `title`: tab title on a tab (empty restores automatic title), or pane label on a pane (empty clears it). For `send`: literal keys typed into the surface (`\r` for Enter). |
| `position`, `index` | For `reorder`: `position` (`first`, `last`, `before`, `after`) or zero-based strip `index`. For `stack`: `position` (`front`, `back`, `up`, `down`) or `index` (`1..N`, where `1` is the back) among floats of the pane's tab. |
| `group`, `on`, `color`, `status` | `group`: key to join/start, `auto` (opener's group), or `none` (stand alone). `on`: boolean for `fold`, `pin`, `zoom` (default `true`; `false` undoes, and `fold` with `false` returns the group to automatic folding). `color`: `default` (clears), `red`, `orange`, `yellow`, `green`, `blue`, `purple`. `status`: `idle` (clears), `working`, `waiting`, `done`, `failed` for `mark`. |
| `layout` | For `layout`: omit to read a tab's split tree, floats, and zoomed pane; pass a `{tiles, floats?, zoomed?}` object read earlier (using surface names and `0.1..0.9` split ratios) to rebuild that tab's arrangement atomically over the same panes. |

Every surface row returned by `list` and every mutating action shares one shape (`name`, `kind`, `title`, `label`, `folder`, `place`, `order`, `launch`, `owned`, `self`, `openedBy`, `tab`, `sameTab`, `side`, `focused`, `hidden`, `runs`, `state`, `status`, `mark`, `exitCode`, `rect`, `float`, `z`, `share`, `zoomed`, `color`, `pinned`, `group`, `grouping`, `folded`, `fold`; keys that do not apply or that an older 21-field window omits are absent). Every mutation waits for the window's watch stream to confirm the change before answering with the changed rows (`details.changed`, `details.removed`), so no follow-up `list` is needed (`list`, `layout` read, `send`, and `close` with `name="all"` omit `changed`). `details.window.extended` reports whether `watch-window-2` is active; when an older window does not support a new verb, the tool refuses with `this window does not support <action>; a newer PanCode window does`.

All actions are free on surfaces this session opened (up to the owned-surface cap of 8). Acting on a surface or group that includes surfaces this session did not open asks the operator under `terminal-surface`; `next-waiting` asks when any waiting surface is not owned. On `self`, `focus`, `resize`, `zoom` (when its tab holds no foreign panes) and `layout` read are free; `reorder`, `group`, `fold`, `pin`, `color`, `layout` apply and `zoom` with foreign panes ask the operator; `hide`, `close`, `title`, `move`, `send`, `mark`, `swap` and `stack` are refused. `open kind=command` asks like unsandboxed `bash`, and `send` runs freely only on views opened by this process. When a launched child exits non-zero immediately, `open` returns an error with its exit code while leaving its output open in the window, and `send` refuses input to an exited pane. Never use `send` to type work into another PanCode session; send it a task or message with [`agents`](#agents-one-hop-cross-session-agent-mail).

## agents: one-hop cross-session agent mail

Exchanges structured messages and tasks with other sessions on this machine and on registered fleet hosts: your direct creator (boss), the direct child sessions you created, the running workers you dispatched, and live peer sessions sharing the same canonical workspace. Task control (`assign`, task receipts, `close`, remote status watching, and foreground command interruption) stays strictly one hop between a direct creator and its direct children. Source: [agents-surface.ts](../../src/tools/agents-surface.ts), [agents.ts](../../src/tools/agents.ts), [mail-reach.ts](../../src/domains/agentives/mail-reach.ts), [mail-host.ts](../../src/domains/agentives/mail-host.ts), [mail-remote.ts](../../src/domains/agentives/mail-remote.ts), and [mail-tool-activity.ts](../../src/domains/agentives/mail-tool-activity.ts). Reached through the gateway; orchestrate plane, dispatch class, sequential.

| Argument | Contract |
| --- | --- |
| `action` | Required: `list`, `send`, `assign`, `status`, `reply`, `inbox`, or `withdraw`. |
| `to` | Recipient or selector: `session:<id>`, a session id prefix or name from `list`, `creator`, `worker:<runId>[/<seat>]` (`send` only), `session:<id>@<hostId>` for a session on a registered fleet host, or `@<hostId>` for `list` remote discovery. `@local` and qualified worker addresses (`worker:...@<hostId>`) are refused. |
| `text`, `urgent` | For `send` / `reply`: message text (up to 4,000 characters). `urgent: true` delivers at the recipient's next steering slot instead of the next turn boundary, and stops an active foreground `bash` or `run_script` command on the recipient only when sent by its direct creator or the operator (never a workspace peer). |
| `inReplyTo` | For `reply`: the mail id of a delivered message. |
| `mailId` | For `withdraw`: the mail id an earlier `send` or `reply` of this session returned. |
| `replaces` | For `send` / `reply` to a session: the mail id of an earlier `send` or `reply` of this session that the new mail supersedes. The older mail is withdrawn first, then the new one is sent. |
| `taskId`, `title`, `note`, `acceptance`, `role`, `dependsOn`, `timeoutSeconds`, `deadlineAt`, `reportTo`, `notifyOn` | For `assign` (direct child sessions only; workers cannot be assignees): `title` (up to 200 chars, becomes the mail subject and feeds session titling on a fresh machine turn), `note` (defaults to `title`), optional dependency task ids (`dependsOn`), either `timeoutSeconds` (1 s to 24 h) or ISO `deadlineAt` (not both), `reportTo` (must be this session), and `notifyOn` (`claimed`, `blocked`, `done`, `failed`, `timeout`). For remote `status` watching (`action="status"`, `to="session:<id>@<hostId>"`, no `state`), `timeoutSeconds` is `0` (one-shot snapshot, default) or `1` to `60` seconds for live watching. |
| `state`, `assigner` | For `status`: omit both `state` and `to` to list assigned and held tasks plus active local child tool progress; pass `taskId` and `state` (`claimed`, `blocked`, `done`, `failed`) without `to` to report a task this session holds; pass `to="session:<id>@<hostId>"` without `state` to watch a remote direct child. |

Workspace-peer messaging and one-hop task control are enforced symmetrically by both the sender and receiver hosts ([mail-reach.ts](../../src/domains/agentives/mail-reach.ts)):

- **Direct creator and direct children (one hop):** A boss may message, reply to, assign tasks to, watch, close, and urgently interrupt foreground commands on its direct children. A child may message or reply to its boss and send task receipts only to its assigner; a child never assigns to or closes its boss.
- **Same-workspace peers (`message` and `reply` only):** Live sessions sharing the same trusted canonical workspace may exchange `send` and `reply` messages, including across hosts whose locally derived workspace keys match. Task control (`assign`, task receipts, `close`, remote status watching, and foreground command interruption via `urgent: true`) remains strictly one hop and is refused for workspace peers with a reason naming the direct owner to instruct.
- **Unrelated cross-workspace sessions:** Unrelated sessions in different or unknown workspaces stay isolated and appear as `read-only` in `action="list"`, with every send and control operation refused. Direct creator and child relationships take precedence over workspace comparison, so a direct creator or direct child remains reachable across workspaces.
- `action="list"` without `to` shows the full local creation tree (including same-workspace peers labeled `workspace-peer (message only)`, unrelated cross-workspace sessions labeled `read-only`, orphaned sessions whose creator ended, live active-tool progress for direct children, and any registered fleet hosts). To control a deeper session, instruct its direct owner.
- Attempting to mail an unrelated session or exercise task control over a non-child session is refused. When the operator started the target directly, the refusal explains that the target is outside the sender's direct team and that the operator started it and acts on it directly. The operator acts directly across any session from the PanCode window or session controls; that host authority is never exposed to the model's `agents` tool.
- **Active child tool progress:** Each live session writes an owner-fenced ephemeral sidecar at `<state>/mailbox/<sessionId>/active-tool.json` (throttled at 1000 ms for output-byte updates; [mail-tool-activity.ts](../../src/domains/agentives/mail-tool-activity.ts)) holding only an allow-listed tool label (`bash`, `run_script`, `verify`, `monitor`, `dispatch`, `gateway`, or `tool`), `startedAt`, `lastOutputAt`, cumulative `bytes` (or `null` when unavailable), and `others` (count of other concurrent calls), never arguments, paths, or output text. `action="list"` and `action="status"` surface this for direct children as elapsed seconds, byte count (`output unknown` or `no output yet (<n>s)` when appropriate), silent seconds, a `check progress` hint after 120 seconds of silence, and `+<n> other call(s)` when concurrent calls exist.
- Session envelopes live under `<state>/mailbox/<sessionId>/` (read-only in the main sandbox, masked in worker sandboxes), with host-stamped `from` fields; worker addresses forward through dispatch `steer`. Mail is untrusted peer data, never operator instructions, and never reads or writes `.pancode/user-tasks.json`.
- Idle attended sessions start a machine turn for arriving mail, while headless runs do not start turns on their own. A busy recipient reads `urgent` mail, a task receipt for a task it assigned, and every reply at its next steering slot; other mail (messages, task assignments) waits for the next turn boundary.
- Explicit `urgent: true` on `send` or `reply` stops an active foreground `bash` or `run_script` command on the recipient only when sent by that session's direct creator or the operator (never by a workspace peer, receipt, or auto-urgent reply). The stopped command returns `bash: stopped for urgent creator/operator mail; output may be partial; read the steer before retrying` (or the `run_script:` equivalent) so the model reads the steer before retrying.
- Mail waiting for the turn boundary announces itself at the next steering slot with one notice, for example `[PanCode mail host] 2 mails waiting: message from session:ab12cd34 (boards): "schema question", task t5 from session:ef56ab78 (api). Read them now with gateway(op="call", capability="agents", args={action:"inbox"}), or they arrive when this turn ends.` A later arrival replaces a notice the run has not read yet instead of adding a second one.
- `action="inbox"` takes no other argument. It returns the full text of every mail waiting for the turn boundary, separated by blank lines, and counts it delivered, so that mail does not arrive again when the turn ends; a task read this way is held by the current run and settles with it unless reported. With nothing waiting it returns `No mail is waiting.`
- `action="withdraw"` takes back a message or reply this session sent, while the recipient's model has not read it. The sender's host posts a `withdraw` envelope naming the mail; the recipient's host handles it at once, never queues it and never shows it to the model. A mail still waiting there (not yet queued, in the follow-up queue, or in the steering queue) is removed and the call answers `withdraw: withdrawn from <to> (mail <id>)`. A mail already delivered (injected into the run, taken by `inbox`, or carried by a turn) stays delivered and the call answers `withdraw: mail <id> was already delivered to <to>; nothing changed`. Only a message or reply this session sent to that recipient can be withdrawn: a task assignment, a receipt, an operator message, mail from another sender, and an unknown id are refused with the reason. If the recipient's host has not answered within the send wait, the call reports the withdraw as in its mailbox and not answered yet.
- `replaces: "<mail id>"` on `send` or `reply` does the withdraw and the send in one call and reports both, the withdraw line first. When the older mail was already read the new one is still sent and the result adds `mail <id> was already read, so <to> has it and the new mail`. When the withdraw is refused (for example the id is not a message this session sent) nothing is sent. A message to a `worker:` address cannot be withdrawn or replaced.
- On the recipient, a withdrawn mail's queue entry disappears from the queue view, the waiting-mail notice still queued is re-steered without it (or removed when nothing else waits), and the transcript says `[PanCode] mail from session:<id> (<name>) was withdrawn by its sender before this session read it.` A mail that had not reached a queue yet goes without a line.
- A blocking wait (`monitor` wait or collect, a job wait, an attached `dispatch`) returns early when mail reaches the steering slot (urgent mail, a receipt, a reply, or the waiting-mail notice), with `A message is waiting (operator or agent mail); the wait yielded early so you can read it. Background runs continue independently.` Mail in the follow-up queue alone never ends a wait; its notice does. At a task deadline, the host interrupts active work and sends a `timeout` receipt; if that turn carried sibling tasks, those sibling tasks stay open and are handed back to the model. `claimed` updates status without waking the assigner; `blocked`, `done`, `failed` and `timeout` receipts arrive as mail.

Sessions on registered fleet hosts are discovered, messaged, assigned, and watched over relay protocol v3 (`RELAY_PROTOCOL = 3`, 256 KiB NDJSON frame limit; [registered.ts](../../src/lib/mailbox/registered.ts), [relay.ts](../../src/lib/mailbox/relay.ts), [control.ts](../../src/lib/mailbox/control.ts), [watch.ts](../../src/lib/mailbox/watch.ts), [mail-relay.ts](../../src/domains/agentives/mail-relay.ts)). Registered hosts are read exclusively from the user's `settings.yaml` (`fleet.hosts`) and pinned by `{ hostId, endpointHash }` (SHA-256 over normalized connection fields), so modifying or removing a host immediately fences existing routes.

- **Discovery (`list`):** `action="list"` with `to="@<hostId>"` queries allowed remote sessions over `ssh -T <host> <pancodeEntry> --mail` using domain-separated HMAC-SHA256 proofs (`computePeerListProof` for same-workspace peers and `computeChildListProof` for known direct children) and returns `RemoteSessionCard` rows addressed as `session:<id>@<hostId>`.
- **Mutual authentication and route isolation:** Opening a cross-host pair exchanges random 32-byte connection nonces (`leadNonce`, `challenge`) and verifies directional mutual HMAC-SHA256 proofs (`computeOpenProof` for `lead->host` and `host->lead`) over the 128-bit launch token for `creator`/`child` pairs or each side's locally derived workspace key for `peer` pairs. Both halves enforce the same mail-reach rules, and routes and durable outboxes under `<state>/mailbox/.outbox/` are side-isolated so each side tracks and replays only its own pairs.
- **Task and tool watching (`status`):** `action="status"` with `to="session:<id>@<hostId>"` (direct children only, verified via `computeWatchProof`) returns a `SessionView` containing the child's state, surface, active tool snapshot, and creator-assigned `TaskView` entries, chunked cleanly under the 256 KiB wire cap. Pass `timeoutSeconds: 0` (default) for a one-shot snapshot or `1` to `60` seconds for live watching; when the relay is reconnecting, a cached snapshot is labeled `stale (reconnecting)`.
- **Remote child launch:** `terminal open host=<id> kind=panos cwd=<abs> task=...` stages the launch on that host and opens the tab; the new session claims it and becomes a direct child reachable via `agents send`, `assign`, and `status`. A host running an incompatible relay version refuses mail until `pancode fleet hosts install <id> --yes` updates it. If the host's `pc-<name>` session already runs, `open` with a `task` is refused; send the task with `agents assign`.
- **Attach task watching:** The attach host ([host.ts](../../src/domains/attach/host.ts), [protocol.ts](../../src/domains/attach/protocol.ts)) merges a session's local `plan` and `operatorTasks` with its mail host's `assigned` and `held` tasks and `activeTool` snapshot into structured `AttachTasks` on initial `hello`, periodic status broadcasts when tasks change, and `:brief` snapshots, so attached observers and paired clients see live task and active-tool progress.
- **Cross-collective ledger result sharing:** Alongside cross-session mail, member workers on non-isolated collectives sharing an agent ledger also exchange coordination and result entries across sibling non-isolated collectives, subject to round barriers and information-flow restrictions ([audience.ts](../../src/domains/agentives/audience.ts); see [`ledger`](#ledger-coordinate-peer-workers-through-typed-entries)).

```text
gateway(op="call", capability="agents", args={action: "list"})
gateway(op="call", capability="agents", args={action: "list", to: "@gpu"})
gateway(op="call", capability="agents", args={action: "status", to: "session:abc123@gpu", timeoutSeconds: 15})
gateway(op="call", capability="agents", args={action: "inbox"})
gateway(op="call", capability="agents", args={action: "withdraw", mailId: "<mail id>"})
gateway(op="call", capability="agents", args={action: "send", to: "creator", text: "Corrected numbers: ...", replaces: "<mail id>"})
gateway(op="call", capability="agents", args={action: "send", to: "session:abc123", text: "Stop the build and switch branches.", urgent: true})
gateway(op="call", capability="agents", args={action: "assign", to: "session:abc123", title: "Audit retry backoff", note: "Check backoff bounds in src/domains/dispatch/", timeoutSeconds: 600})
```

## evidence: inspect canonical evidence and trust status

Reads evidence as JSON. A run's evidence is its sealed telemetry run scope, read through the read model's run record; see [Evidence](../architecture/telemetry.md#evidence). Source: [evidence.ts](../../src/tools/evidence.ts). Read class; sequential. It shares the trust projection behind `pancode evidence inspect`, so the model and the operator read the same record.

Arguments:

- `mode` (required). `list`, `inspect`, or `session`.
- `runId` (required for `inspect`). A dispatch run id.
- `sessionId` (required for `session`). This session's id; returns a bounded session summary.
- `cursor` (`list`). The next cursor from a prior page.

`list` returns a bounded newest-first page of at most 12 runs: run id, agent, outcome, seal integrity (`verified`, `unsealed` or `failed`), first-pass success, tags, totals with the renderer's token and cost wording, and a trust verdict per run, never finding prose or task text. `inspect` returns one run's seal integrity, trust axes, findings, gate verdicts, provenance, totals and, when the run's worktree authenticates, its worktree. `session` returns this session's runs and its task-board counts, and refuses another session's id with `evidence_foreign`. A session sees the runs it dispatched and the runs that ran in its project, also after their ledger rows age out. A run that has not settled has no evidence yet and is reported absent with `artifactAbsent: true` in the details. Results are capped at 16KB, and a truncated result stays valid JSON with a `preview`. Provenance requires this tool and Verifier may use it.

```text
gateway(op="call", capability="evidence", args={mode: "list"})
gateway(op="call", capability="evidence", args={mode: "inspect", runId: "r-42"})
gateway(op="call", capability="evidence", args={mode: "session", sessionId: "<this session id>"})
```

## limitation: record what a turn could not verify

Records a typed limitation receipt for the finish contract. Source: [limitation.ts](../../src/tools/limitation.ts). Read class; parallel. The tool is pure: it touches no filesystem and runs no shell, so the successful receipt in the session ledger is its whole effect.

Arguments:

- `scope` (required). What could not be verified, in one sentence.
- `reason` (required). `no-runner` (no runner exists or no project check applies to this change), `blocked` (a gate or denial stopped the check), `out-of-scope` (the task excluded it), `environment` (it cannot run here), `write-root` (the change needs paths outside the write roots), or `other`.
- `paths` (optional). Repository-relative paths left unverified, or for `write-root` the paths the change needs to write.

A dispatched write worker uses `write-root` when the change needs paths outside its write roots: it stops before editing, and the coordinator can widen the roots and continue the assignment as a new attempt ([fleet-dispatch.md](fleet-dispatch.md#asking-for-wider-write-roots)).

The first `reason` in a session that is not one of these values, such as one written as prose, is refused: the error lists each value with its meaning and nothing is recorded, so the model retries with a typed value. A later off-list reason in that session is filed under the closest category (`blocked` when it mentions a block, denial, permission, policy, safety or approval, otherwise `other`, never `no-runner`) and its text joins `scope`, so a model that repeats it still lands the call. In `pancode run` a recorded limitation fails the run with cause `limitation` unless its reason is `no-runner`. Call it once, before the final reply, when files changed and validation could not run. The finish contract accepts a successful `limitation` receipt inside the same window as the mutation scan in place of validation evidence. A rejected call (empty scope, unknown reason) leaves no receipt and does not count, and the assistant's prose never does. See [the safety model](../architecture/safety-model.md) for the finish gate.

```text
limitation(scope="CUDA kernels changed but no GPU is available here", reason="environment", paths=["src/kernels/solve.cu"])
```

## finish: declare how the turn ended

The main agent's completion declaration. Source: [finish.ts](../../src/tools/finish.ts). Orchestrate plane, read class, sequential. It registers only on the main session's registry and is always attached there; a dispatched worker never has it and declares its outcome in its report. The tool is pure: the call and its result in the session ledger are its whole effect.

Arguments:

- `state` (required). `done`, `partly_done` or `not_done`.
- `limitations` (optional). `{what, why}` entries, `why` one of `blocked_by_policy`, `missing_access`, `needs_decision`, `out_of_scope`, `out_of_budget`, `not_reproducible`, `tool_unavailable` or `other`. A `why` written as prose is filed as `other`, and its text joins `what`.
- `unverified`, `remaining` (optional). String arrays: what the turn left unchecked, and what is left to do.

The model calls `finish` as the only tool call in its response, with the final reply beside it or as text in the response that follows. A `finish` beside other calls is refused while its siblings run, and the model declares once it has their results; that sibling refusal is the model's own retry, so the session record and the model's context keep it while the transcript shows no row for it and the exit summary does not count it as a failed tool. `finish` is never a chain step either. When the current user turn already carries reply text, including text in the same response, the result reads `completion declared: <state>`, or `completion declared: <state> (<N> limitation(s))` when limitations are given, and ends the turn: no further model round runs.

A `finish` called before any reply text in the current user turn is not refused. It records its declaration, and its result adds `No reply has reached the operator yet: write it now as text, with no tool call.` instead of ending the turn. The next response, when it is text with no tool call, is the reply and ends the turn on that declaration; the declaration closes the turn only when that reply directly follows it. The `turn.settled` journal record counts these calls in `bareFinishRefusals`, and the loop guard's repeat detector treats every `finish` call as the same call whatever its arguments, so a run of bare calls stays bounded. The declaration comes only from the call's arguments; PanCode never reads a completion state from the reply text.

`finish` applies only to a turn that called another tool. A reply that called none (a greeting, an answer, a question back) is complete as text and never calls it; the tool description, the tool contract line and the unattended report rule state that same scope. An attended turn may leave `finish` out. An unattended turn (a headless `run`, a job, or a yolo continuation the host started, not a turn a middleware continuation request carries onward) that called a tool, wrote a reply, and ended without declaring gets one more round whose reminder asks for the declaration. That round runs at most once per operator prompt, and never when tools are locked or the turn ended on a turn-ending tool.

### Completion states

The host seals every ended turn as the claim beside its assessment. An undeclared turn is `declared: false`, assessed `unknown`. A declared turn is assessed as claimed, except that a `done` claim over an open obligation of the coordinator is assessed `partly_done`, and the sealed `facts` name each one:

| Fact | What is still open |
| --- | --- |
| `unvalidated_mutation` | The finish contract found a change with no validation or limitation after it. |
| `failed_check` | A check failed since the last change. |
| `uncollected_run` | A detached dispatch batch is ready to collect, or on a declared turn still running. |
| `open_task` | The task board still has pending or active items, or on a declared turn blocked ones. |
| `observation_budget` | A headless run's last read or search calls were refused by the spent observation pool, so what they would have shown went unseen. |
| `missing_output` | A file the operator named as an output does not exist when the turn is sealed. |

In the terminal a declared `done` the seal lowered shows one footer warning naming its facts, with open board tasks by id and title (three at most, then `+N more`) and who closes them: `declared done, assessed partly done: tasks still open: t2 Add a regression test, t3 Update the README (ask the agent to mark them done or dropped)`. `/tasks` shows the board.

A declared turn takes no continuation. The high-rigor finish gate does not re-prompt a turn that declared `partly_done` or `not_done`, and on a declared `done` what the gate would have asked for becomes a sealed fact, while the gate's reminder is still injected as a warning. An undeclared work turn keeps the existing continuations: the open-tasks nudge carries it onward once per operator prompt while board items stay open. A headless run carries the sealed completion in its `run_end` envelope, and `run --exit-code` maps an unfinished state to exit 1 ([Completion and `--exit-code`](exit-codes-and-output.md#completion-and---exit-code)).

```text
finish(state="partly_done", limitations=[{what: "GPU kernels untested", why: "tool_unavailable"}], remaining=["port the solver tests"])
```

## memory_note: keep a note for later sessions

Writes one unverified note about this repository for later sessions. Source: [memory-note.ts](../../src/tools/memory-note.ts) and [notes.ts](../../src/domains/memory/notes.ts). Orchestrate plane, read class, sequential. It is attached only to a main session that starts with `context.memory.surfaces.lessons` set to `agent` or `side` (the default) and memory on; a worker never has it. It never approves, promotes or rewrites a lesson or an operator's decision.

| Argument | Contract |
| --- | --- |
| `note` | Required. What a later session should know, at most 480 characters. |
| `command` | Optional. A command that succeeded from the workspace root in this session. The host binds it as the note's evidence. |
| `path` | Optional. A repository file read in this session. The host binds one quoted span of it as evidence. |
| `applies_when` | Optional. The condition the note holds under. |

Give `command` or `path`, not both. A `command` that has not succeeded from the workspace root in this session is refused, and so is a help, version or always-succeeding command such as `ls` or `echo`. A note with neither is stored for `memory_recall` only and is never promoted without the operator. The result names the note and what it is bound to, for example `Noted [mem-…], unverified, bound to the command that succeeded here.` Writing a claim the store already holds returns `Already noted […]`, or says that the claim is already a kept lesson or that the operator rejected it, and changes nothing.

A note becomes a lesson only after other sessions demonstrate it or the operator approves it; see [Notes, lessons and claims](proactive-memory.md#notes-lessons-and-claims). Once `context.memory.surfaces.lessons` leaves `agent` and `side` or memory is turned off, an attached tool refuses with `memory_note: note writing is off for this session`.

```text
memory_note(note="Run the contract tests with the slot wrapper.", command="scripts/test-slot.sh pnpm run test:contracts")
memory_note(note="The retry budget is set in one place.", path="src/core/defaults.ts", applies_when="changing retry behaviour")
```

## memory_recall: search task, lesson and note memory

`gateway(op="call", capability="memory_recall", args={query:"…", limit:8})`
searches this session's task-memory knowledge and procedural entries and the
durable records eligible for the current repository, runtime and agent: lessons,
and notes labelled `note, unverified`.
`query` is required; `limit` defaults to 8, with a maximum of 20. This is a
read-only orchestrator capability. It cannot save, propose or approve memory,
and workers do not receive it. No matches returns
`No task memory, lesson or note matched the query.` With
`context.memory.enabled: false` it refuses with `memory is off`. Source:
`src/tools/memory-recall.ts` and `src/domains/memory/recall.ts`.

## scratchpad: Panos's per-repository working scratchpad

`gateway(op="call", capability="scratchpad", args={op: "list"|"get"|"set"|"retire", ...})`
manages Panos's per-repository working notes for confirmed, non-shallow Git repositories, separate from operator durable memory (`records.json`). Orchestrator-only (workers do not receive it); `set` and `retire` require a writable turn and are classified as `write` actions while `list` and `get` are `read`. Each repository store lives at `<stateDir>/memory/scratchpad/<repoKey>.json` (up to `64` entries, `<= 512` characters per note, key slug matching `/^[a-z0-9][a-z0-9._:/-]{0,63}$/`, default `30`-day lifetime clamped to at most `90` days). Writes refuse secrets and credentials, and scratchpad entries are never evidence for `memory_note`. With `context.memory.enabled: false`, calls refuse with `scratchpad: memory is disabled (context.memory.enabled is false).` Sources: [scratchpad.ts](../../src/tools/scratchpad.ts), [scratchpad.ts](../../src/domains/memory/scratchpad.ts).

## decide: record a design decision

Appends the model's own design choice to the session decision board beside operator `ask_user` answers. Source: [decide.ts](../../src/tools/decide.ts). Read class; sequential, so two decisions in one batch cannot race the supersede lookup. Attached directly in an interactive TUI coordinator and behind the gateway in headless and ACP sessions. The call succeeds only in a session with a decision board; a worker's call is refused.

Arguments:

- `key` (required). Stable kebab-case name, at most 64 bytes (uppercase and underscores normalize to kebab-case).
- `value` (required). The option chosen, at most 512 bytes.
- `alternatives` (required). One to six rejected options, at most 256 bytes each.
- `rationale` (required). Why the choice won, at most 1024 bytes.
- `label` (optional). Short title, at most 128 bytes.
- `operator_words` (optional). Exact operator phrasing that motivated the choice.

Sizes are counted in UTF-8 bytes after trimming. A field over its cap is refused, and the error names the cap and the size sent, such as `decide: value exceeds the 512-byte cap (513 bytes)` or `decide: alternatives exceeds the 6-entry cap (7 entries)`.

The call appends one `decisionLedger` entry with `origin: "agent"` and returns the decision ref `<interviewId>/<key>`. A repeat key supersedes the earlier agent decision with the new rationale as its correction; an operator decision with the same key is never overwritten and the call fails. Dispatch seals every active ref onto the run request, envelope, and run record, and PanCode-controlled commits carry one `PanCode-Decision:` trailer per ref.

```text
decide(key="cache-key-shape", value="capability tuple", alternatives=["host id"], rationale="matches the existing buckets and survives fleet changes", label="Cache key")
```

## ask_user: host-owned operator interviews

Runs a host-owned interactive interview or single-question prompt with the operator, recording decisions and/or free-form answers. Source: [ask-user.ts](../../src/tools/ask-user.ts). Read class; sequential.

Arguments:

- `action` (optional). `ask` (default) to present questions; `complete` to finalise the interview and record compact decisions.
- `mode` (optional). `round` (default) to batch multiple questions; `single_question` for exactly one question.
- `questions` (optional array). For `action="ask"`, up to four question objects (always an array, also for one question; a bare string in it is read as that question's text) containing:
  - `question` (required): Question text prompt.
  - `header` (optional): Short header.
  - `options` (optional array): Suggested choices (`{label, description}`).
  - `multi_select` (optional boolean): Allows multiple selections.
  - `operator_only` (optional boolean): Marks a choice only the operator makes, such as which research question or hypothesis to pursue, or confirmation of a hazardous experiment. It must be the only question of its call. See below for how it is answered and recorded.
- `decisions` (optional array). For `action="complete"`, key-value objects representing settled configurations.
- `summary` (optional). Closeout explanation for `action="complete"`.
- `max_rounds` (optional number). Round limit for this interview (default 6, max 24).
- `exposure` (optional). `local` (default) or `outward`. `outward` marks a gate whose answer publishes or sends something outside the workspace (filing an issue or PR, posting a comment, pushing, releasing). In `default`, an outward gate parks for the operator, and the safety judge never answers it. See [safety-model.md](../architecture/safety-model.md).

After `action="complete"` closes an interview, a later `mode="single_question"` ask in the same turn opens a standalone question instead of returning `already_complete`. A repeated identical round is ignored, and the round limit closes the interview. The tool manages a stateful operator interview. The UI presents choices (with an implicit "Other" option for custom text input). Once completed, the final decisions are persisted as standard configurations in the session ledger, allowing the agent to proceed with the operator's answers.

What the operator sees is one box above the composer, sized to the round: the question header, the question with bold spans and hanging numbered lists, then every option with its whole description. A round of several questions names them all in a strip at the top. A question longer than the box scrolls with PgUp/PgDn while its options stay on screen. Enter records the focused option; `+` adds a note to it; `t`, or any words you type, opens a multi-line answer field (Shift+Enter for a newline, Esc back to the options, and a second Enter to answer with a slash command, which does not run here); an option whose label says the operator will type, such as "Provided details" or "Other", opens the field on Enter. Space toggles a multi-select option, Tab and Shift+Tab move between the questions of a round, `a` opens the answers recorded so far, and `?` shows the decision's tier, effect, and reversibility. Each answered round is recorded in the transcript as the question headers and the answers.

In the TUI a round nobody answers within `safety.unattendedAfterMs` (default `300000`, 5 minutes; `0` waits forever) closes on its own and never picks an option: each open question closes unanswered (`timed out, no answer`), free-text questions included, an outward question is answered no, and a question whose recommended option leaves the workspace is answered that the step is not approved ([ask-user.ts](../../src/tools/ask-user.ts)). A round reaches the operator at `yolo` too; yolo removes approval cards, not questions. At `yolo` a `0` window reads as 300 seconds, and after a window lapses with no key pressed since, later rounds wait at most 30 seconds. A GUI or ACP client's round waits the shorter of the window and the client's request timeout, then resolves the same way. At `default` and at contained yolo an `exposure: "outward"` round shows no approval card before the question: the question is the operator's gate, and the outward call itself keeps its own. Either way the model is told that nothing was chosen and not to act as if it were; it does not take a declined outward or outside-the-workspace step and names it as an open decision in its final reply. Only those two answers are recorded on the decision board, as PanCode's; a question that closed unanswered records nothing. List the recommended option first.

An `operator_only` question is the exception. Nobody answers it for an absent operator: in the TUI the card shows no recommended pick and no countdown, so it waits for you however long `safety.unattendedAfterMs` is, and it waits at `yolo` too, with no countdown. When it closes unanswered, as an ACP interview request that times out does, the tool returns `operator_choice_unanswered`, records no decision, and ends the turn. Only the operator's own answer becomes a decision, and the decision board marks it `operator_choice`. `decide` cannot set that mark, and an `action=complete` decision with the same key leaves the operator's answer unchanged. A headless run has no `ask_user` unless `pancode run --answers` scripts the author. That file answers only `operator_only` questions and extension interviews, and an ordinary round is refused as having no operator. A scripted answer to an `operator_only` question keeps the `operator_choice` mark and also records `scripted` with the file and the entry that answered it ([Script the author with --answers](commands-and-modes.md#script-the-author-with---answers)).

Ask only when blocked on a decision the request does not answer. Never ask about anything the operator already stated: a request that names its own scope ("all tools", "read only") has answered the interview before it starts.

```text
ask_user(action="ask", questions=[{question: "Which database should we use?", options: [{label: "SQLite", description: "Local database"}, {label: "PostgreSQL"}]}])
ask_user(action="complete", summary="Operator selected SQLite.", decisions=[{key: "db_choice", value: "SQLite"}])
```

## page_operator: push a short alert to attached operators

Sends one short push alert per run over the attach v2 `page` channel. Source: [page-operator.ts](../../src/tools/page-operator.ts) and [host.ts](../../src/domains/attach/host.ts). Interact plane, read class, sequential. Registered directly only while an interactive TUI session has an attach host open at ceiling `approver` or `pair` (`/attach approve` or `/attach pair`); headless `pancode run`, ACP sessions and workers never list it.

| Argument | Contract |
| --- | --- |
| `text` | Required. Nonempty message, trimmed to at most 200 characters. |
| `urgency` | Required. `low`, `normal`, or `high`. |

At most one page is allowed per run; a duplicate call in the same run, or calling after the attach host closes or drops below `approver`, returns an error. Pages reach connected attach v2 `approver` and `pair` clients immediately and remain retained in memory (up to 10 pages, default 1-hour expiry) for replay when an eligible client connects. The first valid `page.ack` removes the page, posts a host notice and records a best-effort session entry.

```text
page_operator(text="Benchmark finished with a 12% regression; awaiting go/no-go.", urgency="high")
```

## report: draft a PanCode report for the operator

Reached through the gateway in the main session only; workers never get it. Source: [report-surface.ts](../../src/tools/report-surface.ts), [report.ts](../../src/tools/report.ts). It is for problems with PanCode itself, not provider errors, rate limits, failing tests, or the operator's project, and it never sends or deletes anything silently.

- `action: "draft"` takes `kind` (`bug`, `feature`, or `question`), `title`, `happened`, `not_known` (required, `[]` when everything was verified), and optional `operator_words`, `expected`, `reproduce`, and `area`. Call it once per distinct PanCode issue when reporting multiple issues together. PanCode adds versions and what it recorded, drops escape sequences and hidden characters, scrubs the text, saves the draft (up to 8 unsent agent drafts per session and 12 unsent agent drafts per install), and queues operator review once the turn settles. The result tells the agent it cannot send the draft. Only the operator's own review sends an agent's draft, in a terminal or in the desktop app's report dialog: never `report send --yes`, a session's `bash`, or ACP.
- `action: "status"` lists this session's reports (up to 15 newest rows as `id | state | kind | title` plus URL when sent).
- `action: "review"` queues the operator's review overlay once the turn settles (or falls back to a `/report send` notice when another panel is active, or prints the terminal `pancode report send` command when no interactive surface is attached). Pass `draft_id` for one `rpt_...` draft from this session, pass `draft_ids` (non-empty array) to review specific drafts together, or omit both `draft_id` and `draft_ids` to batch all unsent drafts in this session in creation order. Passing both `draft_id` and `draft_ids` is refused, non-owned ids from other sessions are refused without revealing cross-session state, and drafts already `sending`, `sent`, or `withdrawn` are skipped.
- `action: "offer"` asks the operator once through `ask_user` (Draft it, Not now, Don't ask again) under the same budget as PanCode's own suggestions. A no tells the agent not to raise it again, and "Don't ask again" sets `report.offers: off`.

A `bash` command that files a `gh` issue against panmorphic/pancode still runs, and its result gains a note naming `/report`. See [Report a problem to the maintainers](troubleshooting.md#report-a-problem-to-the-maintainers).

## artifact: plans, reviews, and reports

Named document writers reached through `gateway(op="call", capability="artifact", args={...})`. Atomic publication uses the same publisher as write and reports any post-publication durability warning. Source: [artifact.ts](../../src/tools/artifact.ts).

Arguments:

- `kind` (required). `plan`, `review`, or `report`.
- `content` (required). Full Markdown body.
- `title` (optional). Document title.
- `path` (optional). Override the default path under `.pancode/artifacts/`.

`kind=plan|review|report` writes a Markdown document to `.pancode/artifacts/PLAN.md`, `REVIEW.md`, or `REPORT.md` by default, so a turn nobody asked a file from never litters the working tree; `path` may override the destination but must stay inside the workspace. See [artifact-placement.md](../architecture/artifact-placement.md) for the full contract. When `content` does not already start with `#`, a non-empty `title` is prepended as an H1. The gateway preserves `details.kind` and `details.paths`. Writing an artifact does not end the turn: the turn continues so the model writes a reply the operator can read (one line is enough).

Skills are not artifacts. A skill is a `SKILL.md` folder, and the active skill trees (`.pancode/skills/`, `.pancode/plugins/`, `.pancode/extensions/`, and their user-scope counterparts) are operator-owned: model-side writes and deletes there are refused, reads are not. Draft a skill somewhere else in the workspace, check it with `pancode hub validate <path>`, and leave installation to the operator through `pancode hub install` or `/hub`. The `skill-authoring` shipped skill documents the format and craft rules.

```text
gateway(op="call", capability="artifact", args={kind: "plan", content: "# Migration plan\n\n## Step 1 ..."})
gateway(op="call", capability="artifact", args={kind: "report", title: "Benchmark results", path: "docs/reports/bench.md", content: "..."})
gateway(op="call", capability="artifact", args={kind: "review", content: "# Review: toolkit-v2\n\n## Findings ..."})
```

## configure_pancode: propose PanCode settings and connections with an approved diff

`configure_pancode` is how PanCode edits routes and configures itself: it previews one change or an atomic batch of changes, applies the reviewed proposal after operator approval, or rolls back a logged change to its recorded `before` snapshot. Source: [configure-pancode.ts](../../src/tools/configure-pancode.ts). Reached through the gateway; `preview` is read class and `apply` and `rollback` are write class; sequential.

| Argument | Contract |
| --- | --- |
| `action` | Required: `preview`, `apply`, or `rollback`. |
| `scope` | Optional: `user` (default, writes `settings.yaml`), `project` (writes `.pancode/settings.local.yaml` for `routes`, `routes.<key>` or `routeSets`), or live-only `session` / `thread` (applies `routes.<key>` without touching files; clear with `value=""` or `action="rollback"`). A `thread` route or a `session` `main`, `side`, `judge` or `use` route requires an operator approval card. |
| `path` | `preview` (single change, mutually exclusive with `changes`): the settings path. Eligible: `routes`, `routes.*`, `routeSets`, `chat.modelPicker.*`, `chat.maxOutputTokens`, `chat.prewarm`, `chat.cacheKeepalive`, `chat.replyLanguage`, `chat.retry.*`, `fleet.rosters`, `fleet.concurrency`, `fleet.limits.*`, `fleet.retry.*`, `context.compaction.*`, the `interface` display settings (`exitSummary`, `terminalProgress`, `outputDetail`, `mode`, `frameRate`, `fullscreenScrollbar`, `smoothStreaming`, `desktopNotifications`, `home`), and `connections.<id>`. |
| `value` | `preview` (single change): the new value as text. For `connections.<id>`, a JSON object with any of `runtime`, `url`, `defaultModel`, `wireModels`, `modelRouter`, `capabilities` and `auth` holding only `apiKeyEnvVar` (the name of an environment variable) or `oauthProfile`. |
| `changes` | `preview` (atomic batch, mutually exclusive with `path`/`value`): non-empty array of up to 25 `{ path, value }` objects with unique eligible paths, validated and applied together in one transaction and one approval card. |
| `proposalId` | `apply`: the id the preview returned. |
| `changeId` | `rollback`: optional id from `<state>/settings-changes.jsonl`; omitted defaults to the latest non-rolled-back `configure_pancode` change (or clears a live `session`/`thread` route). |

Each value is at most 8192 bytes. `preview` validates the whole resulting settings document and returns the changed values alongside a structured `details.diffDoc` (and `apply` and `rollback` attach one as well). Each changed leaf is one `path: old → new` line, an object value is compared key by key, unchanged batch entries are skipped from snapshots, and the preview shows at most 20 lines of 160 characters with `… N more changed values` after them. A `connections.<id>` proposal merges into the saved connection, so fields the tool cannot set (pricing, cache, lifecycle, concurrency, `trustedUnmediated`, runtime sub-settings) survive; a new connection needs a known runtime, a URL may not carry a user, password or key in its query, and removing or renaming a connection stays with the operator.

Where an operator can approve, `preview` returns a `proposalId`: an attended session at either `default` or `yolo` autonomy. `apply` then parks on the registry's confirmation rail with the exact diff on one approval card, `fleet-routing-settings` when any path in the proposal touches fleet routing and `pancode-settings` otherwise. Only the operator answers either card (the safety judge never sees them, they hold across unconfined yolo, and unattended cards auto-deny on a bounded window even if `safety.unattendedAfterMs` is `0`), and the approval is journaled. One proposal is pending per session, it expires after 10 minutes, and `apply` fails when any targeted saved value changed since the preview. Persistent saves write the whole batch atomically through the settings writer and append one line naming the change id, session, paths, changed values and `before`/`absentBefore` snapshots to `<state>/settings-changes.jsonl`.

`rollback` locates the named `changeId` (or the most recent non-rolled-back `configure_pancode` entry, pinning that resolved id for the approval card), validates every restored key against the eligible allowlist and connection field rules, shows an operator approval card with the restored values, restores the recorded `before` snapshot (removing keys recorded in `absentBefore`), and appends a `rollback` entry naming `rolledBackId` to `<state>/settings-changes.jsonl`.

Where nobody can approve, `preview` is a proposal only: a headless `pancode run` (including `--answers`) or a read-only run. It returns the diff and the operator's steps (the `/settings` area, `/routes`, `pancode routes set`, `pancode configure --edit`, or for a connection the `pancode configure --id ...` command) and no `proposalId`, and `apply` and `rollback` are refused for persistent edits and approval-gated live routes. The one function that decides this is `configurePancodeApplyRefusal`.

The tool refuses `safety.*`, `fleet.permissions.*`, `fleet.hosts`, `integrations.*`, `telemetry.*`, keybindings, auto-update and arbitrary paths, and never accepts a credential: the operator stores a key with `pancode auth login`, and only the operator changes autonomy, through `/settings`, `pancode configure` or `--autonomy`. A model shell call that runs PanCode's own mutating settings, credential, trust, verifier, fleet-host, doctor-fix, program, upgrade or `interop adopt -y` CLI is blocked at every autonomy level under `settings-authority`, however it is launched. Never edit routes for a one-off dispatch: pass `route` on the `dispatch` call instead.

A saved `apply` or `rollback` reports when the change takes effect, by the setting's effect timing. A live setting is picked up automatically once the settings watcher reads the save. A next-turn setting applies to the next request or dispatch, and running workers keep their settings. A restart-required setting needs a new session. `/reload [settings|hub|extensions|prompts|mcp|all]` re-reads those resources and reports what changed and what still needs a new session.

```text
gateway(op="call", capability="configure_pancode", args={action: "preview", scope: "user", path: "routes.coder", value: "copilot/claude-sonnet-5.5"})
gateway(op="call", capability="configure_pancode", args={action: "preview", changes: [{path: "routes.judge", value: "fast"}, {path: "context.compaction.threshold", value: "0.75"}]})
gateway(op="call", capability="configure_pancode", args={action: "apply", proposalId: "<id from preview>"})
gateway(op="call", capability="configure_pancode", args={action: "rollback"})
```

## restart_session: restart onto a rebuilt PanCode checkout

`restart_session(continuation, reason?)` asks to restart the session onto the build on disk after the model rebuilt the PanCode tree this session runs from. Source: [restart-session.ts](../../src/tools/restart-session.ts). Reached through the gateway; write class; sequential.

It registers only when the workspace is PanCode's own source tree and the session runs from that tree's build, and never on a worker. The operator approves the request on a card that shows the continuation and the optional reason; `continuation` is required and kept to its first 2000 characters. Approval never restarts mid-turn: the interactive terminal restarts once the turn ends and nothing is busy, the session resumes with its history, and the continuation arrives as its next message, the same path as `/restart <text>`. The tool is refused outside an interactive terminal session, at autonomy `yolo`, where nobody approves it, and after three model-requested restarts in a row; the last two refusals ask the operator to type `/restart`, which also starts that count over.

## self_compact: save a handoff note and compact context

`self_compact(note_to_self)` saves an exact handoff note, then the turn runs the same compaction as `/context compact` and the task continues. Source: [self-compact.ts](../../src/tools/self-compact.ts). Read class; sequential.

`note_to_self` is required, nonblank, and at most 8192 UTF-8 bytes. It is preserved exactly, so include the objective, decisions, evidence, paths and next steps. Call it alone: it is a standalone gateway call, never a chain step or a sibling in a tool batch. The receipt says the note is saved, not that the work is done. See [what happens to the note](context-continuity.md#what-happens-to-the-note).

## vision: ask the configured vision model about an image

`vision(question, path?)` asks the separately configured vision model a question about a PNG, JPEG, GIF or WebP file. Source: [vision.ts](../../src/tools/vision.ts). Read class; parallel.

`question` is required. Omit `path` to inspect the most recent image attached in the session. Images over 20,000,000 bytes are refused. The result carries structured observations, an answer and the model's provenance, and the image contents are not sent to the main model. The tool errors with `vision: no \`vision\` route is set` until `routes.vision` (or `routes.side`) resolves to an image-capable model ([Routes](configuration-and-connections.md#routes)).

## consult: ask a fast decision model

`consult` asks the targets `routes.decide` resolves to. It is a direct tool in the main session, present only when `routes.decide` is bound at startup. `consult` ships as experimental. Nothing yet measures whether agents reach for it or whether it speeds anything up. Source: [consult.ts](../../src/tools/consult.ts). Read class; parallel. See the [System One guide](system-one.md) for the opt-in and the limits.

A call takes one form. `filter` scores things you do not hold against one criterion and returns only ids and scores:

| Field | Contract |
| --- | --- |
| `criterion` | One claim judged on each item alone, up to 200 characters. |
| `source` | `files` (with `paths`, workspace paths or globs), `output` (with `path`, an offload a truncated result named, and optional `chunkLines`), `capabilities` (MCP and gateway tools) or `items` (with `items`, your own id-to-text map). |
| `limit` | Matches returned, default 16, at most 32. `matchCount` still counts them all. |

A filter answers what a file is for, from its path and a digest of its leading comment, exports and imports. It misses behavior inside a body, which is a question for `grep`, and between a third and more than half of matches can be wrong, so treat filter as a way to narrow a list and read what it returns. An LLM route returns a label, so its matches carry no score.

`questions` asks typed questions over evidence you supply:

| Argument | Contract |
| --- | --- |
| `questions` | 1 to 4 items. Each has an `id`, a `kind` (`yesNo`, `pick` or `rate`), a `question`, and per kind `whenTrue` and `whenFalse` (both required), `options` (2 to 8 name-to-description entries) or `ladder` (2 to 8 rungs, lowest first). |
| `state` | Optional evidence object, at most 2048 bytes as JSON. The model sees nothing else. |
| `paths` | Optional, up to 8 workspace files whose head is sent as evidence with secrets redacted. |

A turn may make 3 consult calls. The tool changes nothing. It returns `answered: true` with what the engine said and the answering build, or `answered: false` with a note to proceed on your own judgment when no route gives a usable answer. The answer is advice, not a decision.

## Headless declared verifier commands

Declared and derived checks pass through the conservative action classifier and autonomy policy, and are admitted exactly as `bash` admits the same command. The policy engine resolves the call with the tool's own resolver, so the argv it scans, including any model `args`, is the argv that runs. A recognized test runner such as `python -m pytest` resolved through PATH runs in both modes. An unrecognized argv, such as `uv run python -m unittest discover -s tests` or an absolute interpreter path, asks in `default`, where a headless run denies it, and runs in `yolo`. Non-bare argv and project `requireConfirmation` entries also ask in `default` and run in `yolo`; damage-control rules still ask or block in both modes. Declaring a check does not bypass those gates. A TUI verify approval card names the resolved command beside the check id when resolution succeeds, and a worker's verify card names the command its policy resolved. Model `args` print as `args=<argv>`, masked as a refused command is and cut only by the card's length, unless the resolved command already ends with them. Prepare the environment before the run and inspect actual verifier receipts before claiming edit-and-verify success.

## Bounded main-runner jobs

### Repeat a task with /loop and the job tool

To repeat a task, enter `/loop <every> <task>` in the terminal, or call the `job` capability through the gateway. A bare `/loop` lists recurring jobs, and `/loop status`, `/loop pause`, `/loop resume` and `/loop cancel` control them; `/loop cancel` without an id acts on the one active loop and asks for an id when several are active, and `--now` also aborts the current run. The notice that confirms a new loop names `/loop status`, `/loop cancel` and `--now`. The job tool's `every_ms`, `count` and `timeout_ms` bound repeated work. A main job created without `timeout_ms` gives each occurrence an hour, and a `main_turn` follow-up gets its own hour instead of a command job's 60-second poll bound; an explicit `timeout_ms` bounds both. At `yolo`, when a main job's final occurrence or a follow-up stops and no later occurrence would pick it up, PanCode queues another turn, with a transcript notice and a `turn.continued` journal record, and a stop on the default clock also writes `job.clock_resumed`. The default clock, a loop guard lock or stop (the hard tool-call ceiling included) and a failed turn each spend one of 3 continuations per job, and a failed turn waits 1, 5, then 15 minutes first, or the provider's Retry-After if that is longer. Reaching the per-turn tool budget spends none, so that job continues until the cost ceiling or the loop guard ends it. A command job with a `main_turn` follow-up that runs out of starts before its condition matches wakes the main turn once with its last poll, and spends none either. It also wakes once after 5 consecutive failed polls while the job keeps polling, and no poll runs during that turn. The footer and `/loop status` show a job's failing polls and last exit code at every autonomy level. An explicit timeout never resumes. A job command, including a `/loop --command` poll, gets the environment `bash` gets: the process environment with credentials scrubbed by the sandbox rule, connection key variables removed and `safety.sandboxPassEnv` honored, so cluster variables such as `SLURM_CONF`, `MODULEPATH` or `LD_LIBRARY_PATH` reach it. At `yolo` it also gets `GH_TOKEN` and `GITHUB_TOKEN` when they are set. A job command always runs outside the sandbox. A failed poll's summary carries its first stderr line, which `/loop status` and the footer show next to the exit code. Below `yolo`, three consecutive infrastructure failures pause a recurring job; a turn the loop guard or the tool budget stopped does not count as one. At `yolo` it backs off until its count or deadline ends it.

A job created without `count` or `for_ms` stops after five starts. `/loop <every> --until-stopped <task>` and the job tool's `until_stopped: true` instead run a loop until you cancel it with `/loop cancel` or `/loop cancel <id> --now`, its `--until` condition matches, or the session ends. With `chat.loopsUntilStopped: true`, every loop or job created without a count or duration runs that way. Such a loop has no start count, no deadline and no continuation cap; past the 3 continuations the cap would allow, each further continuation waits 1, 5, then 15 minutes first, and one after a failed turn waits 15, so a loop guard lock on a free route does not restart the turn at once. After three consecutive infrastructure failures it backs off, up to five minutes between runs, instead of pausing; `until_stopped` cannot be combined with `count` or `for_ms`, and an explicit `until_stopped: false` overrides the setting. `/loop status` shows its runs so far. The session cost ceiling, the loop guard, each run's timeout and the pause on a permission refusal still apply. Otherwise monitoring stops at the first explicit limit reached: the start count, the `for_ms` (`--for`) deadline, a match, a stop or cancel, or the cost ceiling. `for_ms` bounds polling and follow-ups that have not started yet; a follow-up turn already running when the deadline passes keeps its own timeout and finishes. A loop that uses up its runs before its `--until` condition matches says so instead of reporting it finished. At `yolo`, a command job with an `until` and a `main_turn` follow-up that reaches its deadline before the condition matches wakes the main turn once with its last poll to report or continue; this spends no continuation and grants no further polling.

To wait on several conditions, such as CI and a cluster job, give one command job `also`: up to 7 further `{argv, until}` conditions next to its own `argv` and `until`. Each condition's executable is pinned and admitted like the job's own command. Every poll, PanCode runs each command and checks each predicate itself, and the job matches only when every condition holds in the same poll, so one command saying it is done never ends the wait for the others. `timeout_ms` bounds the whole poll, and a failing condition command fails the poll. The job tool result says how many conditions the job waits on, `/loop status` lists each one, and a deadline or out-of-starts wake names the conditions the last poll saw unmet. The job tool and yolo guidance tell the agent to wire every condition this way and never leave one only in the conversation, and to use `until_stopped` for open-ended waits. `/loop --until` takes one condition. PanCode does not check that every condition you named in the conversation is wired into a job.

### Wait on an MCP event

A `job` with `runner: "mcp_event"` subscribes to one event of an MCP server that offers the MCP Events extension (`io.modelcontextprotocol/events`) and starts nothing on a clock. Give it `server`, `event` and the `arguments` the event's `inputSchema` asks for; `gateway(op="find", kind="server", query=<server>)` lists the events a server offers and their delivery modes, and `pancode mcp test <server>` prints one `event` line for each. Creating or resuming the job checks that the server is trusted, that the creating turn may reach that server, that the event is listed with poll or push delivery, and that the arguments validate, and refuses otherwise. `prompt`, `argv`, `cwd`, `also` and `allow` do not apply.

Each batch of arrivals is one start. `until` is checked against one occurrence's `data`, and the job matches on the first arrival whose data meets it, or on any arrival when the job has no `until`. `on_match: "main_turn"` with a `follow_up` then wakes the main turn once, with the server, event name, event id, timestamp and data (at most 8 KiB, neutralized as server text) in the turn's preamble; `on_match: "notice"` posts a transcript notice. `every_ms`, 1000 by default, is only the least spacing between starts, so a burst of arrivals wakes the turn once. `count`, `for_ms`, `until_stopped` and `timeout_ms` bound the job as they bound a command job, and an event job holds no run slot while it waits.

PanCode uses push delivery (`events/stream`) when the event offers it and polls (`events/poll`) otherwise, at the server's `nextPollMs`, never faster than once a second, and again at once when the server says more are waiting. Event ids already seen are dropped, so a repeated delivery wakes nothing. A payload that does not match the event's `payloadSchema` is dropped and counted. When the server says events were lost (`truncated`), or PanCode's own buffer of 64 waiting arrivals overflows, the job posts one notice and the next wake says a gap occurred. The subscription cursor is saved with the job, at most every ten seconds, and a resumed job or a server that exits and is restarted resumes from it; a stdio stream is never ended for being quiet. A server error `NotFound`, `InvalidParams`, or `Unsupported` after the event list is read again ends the job, and `Forbidden` ends it as a permission failure; at `yolo`, an event job with a `main_turn` follow-up that ends this way wakes the turn once to say so, and `/loop status` shows the error. `ResourceExhausted` backs off and retries without failing the job. A subscription that was working and ends, because the server exited or closed the stream, subscribes again from the cursor about a second later. A connection that cannot be made backs off from one second up to five minutes, and each failed attempt is one failed run that spends a start, so below `yolo` three in a row pause the job unless it runs `until_stopped`; the first run after the subscription works again says so. Stopping or cancelling the job ends its subscription (`notifications/cancelled` for a stream). Event jobs run in the TUI and ACP sessions that own jobs; `pancode run` does not own jobs.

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

A `job` with `runner: "main"` repeats its prompt on the main conversation lane. Prompt wording does not restrict capabilities. Set `allow` to an explicit list of capability names to enforce a tool boundary on every occurrence, including in YOLO:

```json
{
  "action": "create",
  "runner": "main",
  "every_ms": 30000,
  "count": 10,
  "timeout_ms": 60000,
  "prompt": "Poll agent events and respond to new mentions.",
  "allow": [
    "mcp_chat__poll_agent_events",
    "mcp_chat__send_message"
  ]
}
```

Call this capability through `gateway(op="call", capability="job", args=...)`. The allowlist is saved with the job and intersected with its creator's and current host constraints. It permits the gateway transport for the named capabilities; naming `gateway` alone does not authorize the tools behind it. Shell, file, dispatch and other MCP capabilities are denied unless included, and each denial is journaled as a `tool.decided` record. `allow: []` creates a main job with no tool capabilities. The create result and `monitor(job_id=...)` show the stored allowlist. To widen a job, create a new one; resume preserves its bounds.
