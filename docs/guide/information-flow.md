# Information flow

Information flow keeps content you name, such as files under `secrets/`, away from models, URLs and MCP servers you did not approve. A source rule in `.pancode/safety.yaml` labels the session when matching content is read, and PanCode refuses every later model request and outbound tool call to a destination the rule does not list. Without source rules nothing changes. The evaluator is [information-flow.ts](../../src/domains/safety/information-flow.ts). A rule never grants access to a file: the [safety model](../architecture/safety-model.md) still decides what may be read.

## Declare information flow sources and recipients

Put `informationFlow` in the project's `.pancode/safety.yaml`. This complete policy keeps `secrets/` on one local connection:

```yaml
version: 1
informationFlow:
  connections:
    local:
      runtime: llamacpp
      endpoint: http://127.0.0.1:8080/v1
  recipients:
    private-models: ["connection:local"]
  sources:
    - id: secrets-local
      paths: [secrets/]
      recipients: ["group:private-models"]
```

[Approve it](#approve-change-or-revoke-the-policy) and restart. After a read of `secrets/notes.txt` the session may use the connection `local` and no other.

Each entry of `sources` has a unique `id`, `paths` or `tools` or both, and `recipients`:

- `paths` are relative to the policy root, without `..`. A plain path covers its subtree; `*` and `**` work. A link covers [both places](../architecture/safety-model.md#protected-paths-that-are-links).
- `tools` names a registry tool, `mcp:<server>` or `mcp:<server>/<tool>`. Every result of that tool is labeled.
- `recipients: []` forbids every transfer. When several rules label a session, each one must allow the destination.

| Recipient | Allows |
| --- | --- |
| `connection:<id>` | Model requests to that connection. `informationFlow.connections.<id>` must pin its `runtime` and `endpoint`, and the live connection must match both. Use `endpoint: none` for a runtime without a URL |
| `endpoint:<url>` | Outbound tool calls to exactly this URL, path and query included |
| `origin:<scheme://host[:port]>` | Outbound tool calls to any URL on that origin |
| `mcp:<server>` | That MCP server. `informationFlow.mcp.<server>` must pin `command` and `args`, with optional `cwd` (default: the policy root) and `env`, or only `url` for a remote server. The live declaration must match |
| `group:<name>` | The recipients listed under `informationFlow.recipients.<name>` |

A changed URL behind a connection id is no longer approved. A local address counts for nothing by itself: only the pin approves. A remote MCP server is also admitted by an `endpoint:` or `origin:` recipient. An unknown key, or a recipient without its pin or group, makes the whole policy invalid.

## Approve, change or revoke the policy

Run in the workspace, then restart PanCode:

```bash
pancode config trust safety                  # print the policy and its digest
pancode config trust safety --hash <sha256>  # approve exactly these bytes
pancode config trust safety --revoke
```

- **Before approval, and after an unapproved edit,** new rules label content with no recipient, so it can go nowhere. Rules approved earlier keep working, also when the edit removed them.
- **Approving the same bytes later** opens what was read under them to the rule's recipients.
- **Any other policy change** can only narrow where content already read may go. Use a new session to leave an old restriction behind.
- **After `--revoke`** the rules in the file still label, with no recipient. Deleting the file ends labeling. Neither removes the labels a session already has.

## What labels a session

- `read`, `ls`, `grep`, `find`, `count`, `data` and `store` on a matching path. `ls`, `grep` and `find` also label when a source lies anywhere below the directory they walk.
- `bash` commands and your `!` lines that name a source path, or a directory or glob above one. `git add .` and `cat *.md` can therefore label a session although no source was printed.
- `@file` references, and `file://` resources an ACP client attaches.
- Results of a tool named in `tools`.

PanCode reads only the command text. It does not see a source reached by a script or `run_script`, by a relative path after `cd`, or by a search without a path such as `rg x`.

Labels belong to the session, not to single messages. They survive compaction, resume, branches, `/handoff` and `/memory seed`, and a worker's labels reach its parent. They are stored as `pancode_flow_restrictions` entries in the session ledger. A labeled session writes no memory from what it learned after its first label, and later sessions see only its id and time.

**Files a labeled session writes carry no label.** Another session can read them and send them anywhere. For this reason `/skill context-handoff` is refused in a labeled session: use `/handoff <goal>`.

## What information flow checks and what it does not

| Transfer | Checked |
| --- | --- |
| Every model request with session context: turns, compaction, memory, `/btw`, `/draft`, `/handoff`, prompt suggestions, System One, the safety judge | At every autonomy level |
| `web_read`, `web_fetch` with each redirect, MCP tools with the files they send, `browser` `open` and `attach` | At `default` and contained `yolo`; not at unconfined `yolo` |
| Every other tool, `bash` and `run_script` included | No. Limit their network with [`safety.egress`](sandbox-and-safety.md#shell-network) |

A refused request of the safety judge counts as no verdict. A policy that is approved but invalid, or whose approved copy cannot be read, refuses every transfer and, below unconfined `yolo`, every tool that could read a source.

## Information flow in workers and external agents

- **Native workers** get the approved rules and the labels of the context they inherit, and check each of their own model requests.
- **Claude Code, Codex and other CLI or SDK runtimes** send their own requests, which PanCode cannot check. They start only when every source rule allows their connection, even before anything was read.
- **ACP agents** are refused while any source rule exists.

A run stopped by a rule ends with `information_flow_blocked` and is not retried on another route.

## Fix an information flow refusal

The refusal names the rule, the source, the destination and the allowed recipients.

| Refusal says | Do this |
| --- | --- |
| `destination ... is not among them` | Switch to an allowed destination, or start a new session |
| `The rule was not approved when this was read` | Approve the policy as it is and restart |
| `The rule names no recipient` | Start a new session for work that must leave this one |
| `The policy has changed since this was read` | Start a new session |
| `the endpoint of ... could not be identified` | Correct the connection's or tool's URL |
| `its runtime cannot admit its own model requests` | Use a native HTTP connection, or add the connection to every rule, approve and restart |
| `provenance for session ... could not be read` | Restore the session ledger and reopen the session |
| `restriction could not be persisted` | Make the state directory writable. PanCode retries at every request |
| `approved safety policy ... cannot be read` | Correct `.pancode/safety.yaml`, approve again and restart |
| `approved information-flow snapshot ...` | Make `<config dir>/workspace-trust/` readable and writable, or approve again and restart |
