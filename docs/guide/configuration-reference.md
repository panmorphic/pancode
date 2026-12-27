# Configuration reference

Which file holds a setting, which layer wins, what a project may set, and how MCP servers are declared and trusted. Each setting's meaning and default is in the [settings inventory](configuration-and-connections.md#settings-inventory); `PANCODE_*` variables are in [Environment variables](environment-variables.md).

## Settings layers and precedence

A later layer wins. Maps merge key by key; a list or a single value replaces the earlier one. Source: `src/core/settings-layers.ts`.

1. PanCode's defaults (`src/core/settings-schema.ts`).
2. Your `settings.yaml` in the config directory (`pancode paths` prints it).
3. `.pancode/settings.yaml`, shared with the project. Read only after you trust it.
4. `.pancode/settings.local.yaml`, for this checkout. Read only after you trust it.
5. The current goal thread's settings, then the flags of this start.

`pancode config get <path>` prints a value and the layer it came from; `pancode config set <path> <value>` saves to your settings, with `--scope project` to `.pancode/settings.local.yaml`. `pancode configure --edit` opens your file in your editor and checks it before saving. In a session use `/settings`, or ask PanCode, which reads them with `context(scope="settings", query="...")`.

## Strict settings validation

An unknown key or an invalid value in your `settings.yaml` is an error. `pancode doctor --fix` shows unknown keys and, after you confirm, removes them or corrects a typo; a key under `safety` you repair yourself. A project file with a problem is reported and the lower layer stays in force.

## What a project file may set

A project layer sets everything except the settings below, and PanCode names each value it ignores. Source: the `project` rule in `src/core/settings-schema.ts`.

| Rule | Settings |
| --- | --- |
| Only your own settings | `funding`; `safety.meteredCalls`, `scratchRoots`, `sandboxPassEnv`, `liveCheckConnections`, `sandboxUnixSockets`, `sandboxUnconfinedLocalWorkers`, `workerIsolation`, `sandboxCacheMaxGiB`, `unattendedAfterMs`, `yoloAccepted`, `yoloConfinement`, `yoloUnconfinedAccepted`; `safety.judge.*`; the allow lists, presets and upstream proxy of `safety.egress`; `safety.homeReads.roots` and `toolchains`; `store.*` except `store.projectId`; `session.attach`; `window.restoreOnLaunch`; `integrations.providerPackages`; `integrations.hub.trustProjectImports`; `interface.theme`, `contrast`, `fontFamily`, `fontSize`, `optionAsAlt`, `linkedFolders`, `launchTarget`, `windowStartState`, `openAtLogin` |
| Only tighter than yours | `fleet.permissions.mode`, `fleet.limits.*`, `safety.autonomy`, `safety.limits.*`, `safety.review.*`, `safety.sandbox`, `safety.egress.*.mode`, `safety.resources.*`, `integrations.externalAgents.defaults.toolGovernance`, `telemetry.mode`, `telemetry.research.*` |
| Only the strictest value | `safety.homeReads.main`, `safety.homeReads.workers`, `safety.snapshots` |
| Only adds entries to yours | `integrations.externalAgents.entries` |
| Only `.pancode/settings.yaml` | `store.projectId` |

Credentials in a project file are dropped, a project cannot price a connection as free, and it can point `routes.judge` or `routes.side` only at connections from your own settings.

### Effect timing

A saved setting applies at once (`hot reload`), to the next request or dispatch (`next turn`), or to the next session (`restart required`). The settings screens show which; `settingsChangeKind` in `src/core/settings-schema.ts` decides, and a path without a kind needs a restart. A running session keeps its own model and thinking level when a saved default changes.

### Optional keys with no default

| Key | Value |
| --- | --- |
| `context.compaction.systemPrompt` | Path of a prompt file for compaction, relative to the workspace. |
| `safety.review.cadenceToolCalls` | Whole number from 1: also review after that many tool calls in a turn. |
| `store.projectId` | Name that keys the project's store, so checkouts at different paths share it. See [PanStore](panstore.md#sharing-a-store-across-hosts). |

## Project files

A project's PanCode files live in `.pancode/`.

| File | Holds |
| --- | --- |
| `settings.yaml`, `settings.local.yaml` | Settings, shared and for this checkout |
| `safety.yaml` | Command and path policy ([Safety model](../architecture/safety-model.md)) |
| `mcp.yaml` | MCP servers, below |
| `verifiers.yaml`, `quality.yaml` | Checks and when they are required ([Quality policy](quality-policy.md)) |
| `hooks.yaml`, `hooks.local.yaml` | Hooks ([Middleware](../architecture/middleware-and-components.md)) |
| `profile.yaml` | How you want PanCode to work here; advice, not enforced |
| `agents/`, `playbooks/`, `prompts/`, `skills/`, `rules/` | Agents, playbooks, prompt templates, skills and path-scoped rules |
| `model-catalog.d/` | Sampling presets and notes per model ([Model catalog](../architecture/model-catalog.md#local-catalog-overlays)) |

## MCP configuration and trust

MCP servers are declared in `mcp.yaml` in the config directory for you, or in `.pancode/mcp.yaml` for a project. Yours start without a question; a project's or a plugin's server starts only after you trust it. `pancode mcp --help` holds the complete command and JSON contract.

### Add an MCP server

```bash
pancode mcp add <id> -- <command> [args...]      # local; --scope project writes .pancode/mcp.yaml
pancode mcp add <id> --url https://host/mcp      # remote
pancode mcp test <id>                            # start it and list its tools
```

Fields of an entry under `servers:` in a `version: 1` file (`src/domains/mcp/config.ts`):

| Field | Meaning |
| --- | --- |
| `id`, `command`, `args`, `cwd`, `env` | A local server and how it starts |
| `url`, `headers` or `oauth` | A remote server instead |
| `timeoutMs` | Limit of one call |
| `toolActionClasses` | Tool name to `read`, `execute`, `destructive` or `unknown` |
| `toolPathArguments` | Tool name to its path arguments, each `read` or `write`, judged by the path policy |
| `actionClass`, `network`, `allow`, `fileTargets` | Only in your own file: class of all tools, network for workers, `host:port` list for a server in `safety.confine`, storage origins for file arguments |
| `enabled: false` | Leaves the server out. A project entry with only `id` and this switches your server off there |

### Add a remote MCP server

`url` is `https`, or `http` on this machine, over Streamable HTTP; the older SSE transport is refused. `headers` maps a header to the name of a stored credential, never to its value:

```bash
pancode mcp add docs --url https://mcp.example.com/mcp --header Authorization=docs-token
pancode mcp login docs       # asks for the header's full value, such as "Bearer <token>"
```

A stored value goes only to the origin it was entered for. A server that refuses the credentials shows `needs-auth` in `pancode mcp list --refresh` and `/mcp`. `pancode mcp logout <id>` deletes the values; `pancode mcp remove <id>` keeps them.

### Sign in to a remote MCP server with OAuth

For a server without `headers` that shows `needs-auth`, run `pancode mcp login <id>` or `/mcp login <id>`. PanCode opens the sign-in in your browser, or prints the URL. If the browser is on another machine, paste the address it ended on into the terminal. The browser returns to `http://127.0.0.1:33418/callback`. PanCode renews the token itself and asks you to sign in again when it cannot.

Only a client you registered yourself needs an `oauth` block, which excludes `headers`:

```yaml
version: 1
servers:
  - id: tracker
    url: https://mcp.example.com/mcp
    oauth:
      issuer: https://auth.example.com
      clientId: pancode-local
      scopes: [read, write]
      redirectPort: 33418
```

`pancode mcp login <id> --client-secret` stores the client's secret. `authServerMetadataUrl` corrects a server that names a wrong authorization server, and `clientRegistration` (`auto`, `cimd`, `dcr`) forces a way to register.

### Why is my MCP server untrusted?

A project or plugin server is untrusted until you approve it, and again after its declaration or a project file it runs changes. Review it, then approve in two steps:

1. `pancode mcp trust <id>` allows it to start. At a terminal it also shows and approves the tools.
2. `pancode mcp trust <id> --surface` approves the tools it serves. Until then, and after a tool, its schema or its annotations change, every call is refused. Without a terminal add `--hash <sha256>`.

- `--action-class read|execute|destructive|unknown` sets how its calls are judged; `toolActionClasses` wins for a single tool. A headless `--read-only` run admits only tools classed `read` by you or by PanCode, not by the server's own hint.
- `--network` lets workers use a remote server, or a local server's process reach the network. `--allow <host:port>` gives a confined server that origin.
- `--skill <name>` approves one skill the server offers, in exactly that version.
- `pancode mcp untrust <id>` withdraws everything for this project.
- Trust binds the project files named in the command, not files those import or `npx` and `uvx` packages. It allows a start; it is not a sandbox.
- A plugin from PanCode's own index at tier `core` needs no approval while its files are unchanged.

Records are in `mcp-trust.json` in the config directory (`src/domains/mcp/trust.ts`). A running session takes up a change at `/reload mcp`, a worker at its next dispatch.

## Portable settings export, import and presets

`pancode config export [--out <file>]` writes the settings that make sense on another machine, without connections, credentials, paths, hosts, proxies or trust. `pancode config import <file>` shows the difference and asks before it writes; without a terminal it changes nothing. `minimal`, `everyday` and `fleet` name the bundled files in `hub/settings/`. To carry connections use [Setup files](configuration-and-connections.md#setup-files).

## Let PanCode propose settings changes

Ask PanCode in a session to add a connection, change a route or adjust the display. It shows the exact difference on a card that only you can approve, at `yolo` too, and can take back a change it saved. It cannot change safety, permissions, trust, telemetry, keys or credentials. A headless or read-only run only proposes. The paths it may change are in [`configure_pancode`](tool-usage.md#configure_pancode-propose-pancode-settings-and-connections-with-an-approved-diff); the log is `settings-changes.jsonl` in the state directory.
