# Other agents, editors and MCP servers

Send work to Claude Code or Codex, use PanCode inside an editor, and add tools with an MCP server.

## Three directions

This page covers how PanCode works together with other programs:

- You give work to a coding agent you already have, such as Claude Code or Codex.
- You use PanCode inside an editor that speaks the Agent Client Protocol (ACP).
- You give Panos more tools through an MCP server.

## Give work to an agent you already have

Install and sign in to the other agent's own program first. Then let PanCode look for it:

```sh
pancode interop inspect
pancode configure --interop
```

The first lists what it found and changes nothing. The second lets you add an agent as a peer. After that, send it a task from a session:

```text
/run codex Find out why the login test fails on every second run. Do not change files.
```

Claude Code, Codex, OpenCode, GitHub Copilot and the Antigravity CLI connect through ACP. For others, and for a second way to use some of these, add the program as a connection and name it: `/run --route <connection> coder <task>`.

The peer runs under your login and spends that subscription. PanCode records what it was asked, what it answered and which files changed. With `--worktree` its edits land on a branch of their own.

### What it may do

An outside agent runs its own tools, so PanCode's sandbox does not hold it. A worktree separates its edits from yours; it does not limit its files or its network. PanCode trusts the `claude-code` and `codex-cli` connections in your user settings with that. Set `trustedUnmediated: false` on a connection to refuse work that writes. `opencode-cli` and `pi-cli` need `trustedUnmediated: true` before they may write. A project's settings cannot grant it.

The Antigravity CLI (`agy`) can also be added as an ordinary connection for workers. It answers neither the main chat nor work on a remote host.

## Bring over skills and settings

Skills and prompts in the home folders of Claude Code, Codex and OpenCode are found without copying. To take over more, such as plugins, look at the plan first:

```sh
pancode interop adopt claude-code --dry-run
pancode interop adopt claude-code
```

Hooks, MCP servers and handbooks are never taken along silently; each needs its own yes. Add `--project` to put the result into the current project.

<div id="connect-an-acp-frontend"></div>

## Use PanCode in an editor

An editor with ACP support starts PanCode by itself and talks to it. In the editor's settings for external agents, enter the command `pancode` with the argument `acp`. Connect a model first with `pancode configure` in a terminal; the editor uses the same settings and sessions.

You can narrow what the editor's sessions may do. The editor cannot widen it:

| Option after `acp` | Effect |
| --- | --- |
| `--cwd <path>` | Accept this project only |
| `--read-only` | Change no file |
| `--autonomy default` | Never run as yolo, whatever the editor asks for |
| `--allow-tools <names>`, `--deny-tools <names>` | Choose the tools |
| `--permission-timeout 5m` | How long a question may wait for you |

If nothing happens, run `pancode acp` in a terminal. It should wait silently. An error there names what is missing.

## Add tools with an MCP server

An MCP server is a small program or web service that offers tools, such as a database or an issue tracker. Add it, look at what it offers, and approve that:

```sh
pancode mcp add notes -- node /home/me/notes/server.mjs
pancode mcp test notes
pancode mcp trust notes --surface
```

`test` starts the server and lists its tools. `trust --surface` prints the same list with a fingerprint and the exact command that approves it. When the server later offers other tools, it needs a new approval. Then ask in plain words, "look up my notes about the parser", and Panos finds the tool.

For a server on the web, use `pancode mcp add tracker --url https://mcp.example.org`. If it uses a sign-in, `pancode mcp login tracker` opens the browser. If it needs a key instead, name the header with `--header` when you add it; the same `login` command then stores its value.

In a session, `/mcp` lists the servers. `--scope project` writes the server into the project, for everyone who works there. Such a server starts only after `pancode mcp trust <id>` on each machine.

Servers run on your machine as you. To put one into PanCode's sandbox, add `mcp:<id>` to `safety.confine`.

A worker gets a server's tool only when its agent file names it, such as `mcp_notes__find`, and you have approved the server's list. For a server on the web it also needs network access: put `network: true` on your own entry in `mcp.yaml`, or run `pancode mcp trust <id> --network` for a server the project brings.

## Limits

- PanCode cannot see inside an outside agent. It records the result and the files, not each thought and call.
- An outside agent that ends without an answer may have changed files. Look at the branch.
- A server says itself whether a tool only reads. In a read-only session PanCode does not take its word for it.

[Delegate to the coding agents you already use](/tutorials/coordinate-your-coding-agents.html) gives one task to such an agent and checks the answer.

<div id="pi-libraries-and-the-optional-cli"></div>

PanCode is built on the libraries `@earendil-works/pi-ai` and `@earendil-works/pi-tui`. They do not bring the separate `pi` program. To use `pi` as a worker, install it, sign in, and add a `pi-cli` connection.
