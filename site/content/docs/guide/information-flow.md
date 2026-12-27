# Information flow

Keep named files away from destinations you did not choose.

## The problem it solves

You chat with a cloud model, but one folder must never reach it: patient data, a partner's code, an unpublished paper. A sentence in `PANCODE.md` asks a model to be careful. An information-flow rule makes PanCode check instead.

You name the folder and the models that may see it. Once a session has read from the folder, PanCode refuses every request to any other model, before anything is sent. Without a rule PanCode checks nothing of the kind.

## Write a rule

First set up the connection that may see the content, for example a model on your own machine; [Connect a model](/docs/guide/configuration-and-connections.html) shows how. Then write this file in your project:

```yaml title=.pancode/safety.yaml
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

- `connections` repeats the id, the runtime and the address from your settings. All three must match, so nobody can point the name `local` at another server.
- `recipients` gives a group of allowed places a name.
- `sources` says what is protected and who may receive it. An empty `recipients: []` means nobody.

## Approve it

A project file cannot grant itself anything, so you approve its exact content:

```sh
pancode config trust safety
```

This changes nothing. It prints the file and, as its last line, the command that approves it. Read the file, run that command, and restart PanCode. After any edit you approve again; until then an edit can only forbid more.

## See it work

Start a session on the `local` connection and ask Panos to read `secrets/notes.txt`. The session goes on as before. Now switch to a cloud model with `/model` and write anything. PanCode refuses the request and names the rule, the file, the place it would have gone to, and who may receive it.

The mark belongs to the whole session. It survives a restart, a summary, a handoff and the way back from a worker, and no change of model or permission level removes it. For work without it, start a new session.

## Other places a rule can name

| Recipient | Allows |
| --- | --- |
| `connection:<id>` | One model connection |
| `mcp:<server>` | One MCP server, with its command or address repeated under `informationFlow.mcp` |
| `origin:https://example.org` | Web requests to that site |
| `endpoint:<url>` | Web requests to that exact address |

A source can also be a tool instead of a path. `tools: ["mcp:records"]` protects everything the MCP server `records` returns.

## When a request is refused

| What the refusal says | What to do |
| --- | --- |
| The destination is not a recipient | Switch to an allowed model, or start a new session |
| The rule was not approved when the file was read | Approve the file and restart |
| The rule names no recipient | Start a new session for work that must leave |
| The program makes its own model requests | Use a worker on an ordinary connection |

The last case is Claude Code, Codex and similar agents. PanCode cannot check each of their requests, so it does not start one unless every rule allows its connection.

## Limits

- PanCode sees a file that a tool or a command names. A read hidden inside a script or a variable is not reliably seen.
- A file that Panos writes carries no mark. Text copied out of `secrets/` into another file is free again.
- At `yolo` with `safety.yoloConfinement: unconfined`, web and MCP calls are not checked. Model requests always are.
- A rule says where content may go, not who may read the file. [Sandbox and safety](/docs/guide/sandbox-and-safety.html) covers reading.
- `pancode config trust safety --revoke` takes the approval back. The rules then still forbid, and allow nobody.

[Keep named files on approved model routes](/tutorials/information-flow-rules.html) goes through one policy step by step.
