# Plugins, extensions and share archives: which one to use

PanCode grows through three kinds of package from the [hub](panhub.md) and through your own files:

| | Plugin or skill | Extension | Your own files | Share archive |
| --- | --- | --- | --- | --- |
| Holds | Skills, prompts, agents, playbooks, scripts, MCP servers | Code: hooks, tools, commands, workspaces, interviews | One skill, prompt, agent or playbook | Copies of your own files, extensions and some settings |
| Install | `pancode hub install plugin:<name>` | `pancode hub install extension:<name>` | Write the file | `pancode archive import` |
| Manifest | `plugin.json` | `pancode-extension.yaml` | None | One JSON file |
| Runs code by itself | No | Yes, in its own process, after you approve what it may do | No | No |
| Loads after | `/reload hub` | `/reload extensions` | `/reload hub` | As the file it brings |

An extension cannot carry skills, prompts, agents or playbooks, and a plugin cannot carry hooks or tools. A plugin's scripts run only when a skill, a playbook or you start them.

## Which page to read

| I want to | Read |
| --- | --- |
| Find, install, update or repair a package | [Hub](panhub.md) |
| Write a prompt or a skill, or move my setup to another machine | [Prompts, skills, and share archives](extensions-and-sharing.md) |
| Pack skills, prompts and agents for others | [Authoring plugins](authoring-plugins.md) |
| Add code: hooks, tools, commands | [Extensions](harness-extensions.md), and the [extension API](sdk.md) to write and test it |
| Use the skills of Claude Code, Codex or OpenCode, or give them a task | [Interoperability](interop.md) |

## What loads from an installed plugin

- **Skills** and **prompts** with rank 10, below your own files of the same name ([ranks](extensions-and-sharing.md#where-prompts-and-skills-are-found-and-which-one-wins)). `prompts/lab/start.md` is `/lab:start`.
- **Agents** under their file name, **playbooks** under the name written in them.
- A plugin that is disabled, removed or changed on disk stops loading at once. A changed one shows as `damaged` ([repair](panhub.md#update-disable-remove-and-repair-a-package)).
- A plugin in a project loads after `pancode config trust plugins` ([workspace trust](panhub.md#workspace-trust-for-project-packages)).
- An imported plugin from another agent loads only with `integrations.hub.trustProjectImports: true`. In a project it needs both.

## MCP servers of a plugin

A plugin's `mcp.json` declares servers. `pancode mcp list` shows them with the plugin's name, and each needs your approval once:

```bash
pancode mcp trust <id>             # start it and use its tools
pancode mcp trust <id> --network   # and let sandboxed workers reach it
```

Then `/reload mcp`. No approval is needed for a server of a plugin that ships with PanCode when it starts a file of that plugin with `node` and the files match their checksum. Servers started with `uvx`, `npx`, another program or a URL always need it.

- After an update or reinstall, approve again and use `/reload mcp`.
- Disabling, removing or editing the plugin stops its servers before the next call.
- A server of the same id in your own or the project's `mcp.yaml` wins.
- Which of its tools ask first is set by the plugin ([action classes](authoring-plugins.md#per-tool-action-classes-in-mcpjson)) and by `--action-class`.
- Removing a plugin deletes the folder its servers wrote to.

## A plugin and its extension

When a package needs content and code, it comes as two packages. The extension names its plugin with `plugin: <name>` and may answer one of the plugin's commands itself while the plugin is on ([Pairing](harness-extensions.md#pairing-with-a-plugin)). Without the extension the plugin's prompts still work. Installing the plugin never installs the extension; the hub shows whether the partner is there.
