# Configuration, Connections, Runtimes, and Auth

A connection is saved access to a model: a provider API, a subscription sign-in, a model server or a gateway, with its
address, credential and default model. `routes` decides which connection and model does which job. This page covers both,
and lists every setting with its default. What each setting means is in the
[configuration reference](configuration-reference.md).

| Task | Command |
| --- | --- |
| Connect a model | `pancode configure`, or `/config` in a session |
| Apply a lab's setup file | `pancode configure --import <path-or-https-url>` |
| See or change which model does what | `/routes`, `pancode routes` |
| Edit settings | `/settings`, `pancode configure --settings` |
| Test connections | `pancode connections --probe`, `pancode doctor` |
| List models | `pancode models --connection <id>` |

## Use a local model server

Start the server with a model that can call tools, then run `pancode`. A new home finds a server on its default port and
offers it: LM Studio 1234, Ollama 11434, llama.cpp 8080, vLLM 8000, SGLang 30000, LiteLLM 4000. For another address run
`pancode configure`, choose **A model server or gateway** and give the address. `pancode doctor` should then show
`endpoint reachable` on its `chat` row, and `pancode connections --probe --tools --connection <id>` tests whether the model
really calls tools. PanCode works only through tools, so a model without them cannot read a file.

## Where does settings.yaml live?

Your settings are `<configDir>/settings.yaml`; `pancode paths --json` prints the directory. `PANCODE_HOME` or
`PANCODE_CONFIG_DIR` moves it ([environment variables](environment-variables.md)).

A project adds `.pancode/settings.yaml` (shared) and `.pancode/settings.local.yaml` (this machine). Later wins: built-in
defaults, user file, project file, local file, command-line flags. In a Git repository the files are found from any
subdirectory. Outside one, the nearest folder with `.pancode/` or `PANCODE.md` counts, below the home directory.

## First-run flow

`pancode` in a new home, or `pancode configure`, asks **What do you have?**: **An API key**, **A subscription**, **A
model server or gateway**, or **A setup file from my lab or team**. When it already found a route (a provider key in the
environment, a login, a local server, an installed vendor CLI), it lists those first.

1. Give the key, sign in, or enter the address. A key's prefix names its provider when it is unique.
2. PanCode picks the recommended model, or you choose from the server's list.
3. PanCode sends one short test request and saves when the model answers. On a failure: **Try again**, **Change the key
   or address**, **Save anyway**, or **Connection and machine details**. `--no-verify` skips the test.
4. The first chat connection becomes `routes.main`. Other roles follow [computed defaults](#default-route-plan).

`pancode configure --quick` takes a URL directly. For scripts, `pancode configure --id <id> --runtime <runtimeId> --url
<url> --model <model> --api-key-env <VAR>`; add `--verify` to test before saving. `pancode gui` runs the same setup as
**Guided setup**.

## Setup files

A setup file is a YAML file a lab or team publishes to connect PanCode to its models.
`pancode configure --import <path-or-https-url>` shows what it would change, asks once and saves.

```yaml
notes: "Lab gateway. Export your key as LAB_API_KEY."
connections:
  - id: lab
    runtime: openai-compat
    url: https://llm.lab.example.org/v1
    defaultModel: qwen3-coder-480b
    capabilities: { contextWindow: 131072 }
    auth: { apiKeyEnvVar: LAB_API_KEY }
chat: { connection: lab }
fleet: { connection: lab, model: qwen3-coder-480b }
```

- Only `connections`, `chat`, `fleet` and `notes` are allowed. A connection may hold `id`, `runtime`, `url`,
  `defaultModel`, `wireModels`, `capabilities`, `pricing` and `auth` with `apiKeyEnvVar` or `oauthProfile`. Any other key,
  such as `auth.apiKey`, refuses the whole file.
- `chat` sets `routes.main` and `fleet` sets `routes.agents`. Nothing else changes.
- `--yes` applies without asking. Without a terminal and without `--yes` it prints the preview and exits 2.
- A connection with the same id and other settings is refused unless `--replace` is given.
- A URL must be `https`; the file may hold at most 64 KiB.

## Chat route detection

`pancode` in a terminal checks the saved chat route before it opens, without network access. Headless `run` and ACP never
detect or configure.

| Saved route | What the start does |
| --- | --- |
| usable | Opens. |
| new home, no route | Runs `pancode configure`. |
| existing home, no route or its connection is gone | Uses the first detected route that has a model; a local server only after you say yes. Finds none: runs configure. |
| credential missing | Opens and prints `Chat: <connection> / <model> is unavailable. ... Your saved chat route is kept.` |
| no model, or a runtime that cannot chat | Says what is wrong and exits 2. |
| SDK component missing | Prints `Run: pancode programs install <component>` and exits 2. |

Detection order: configured connections, provider keys in the environment, stored logins, a GitHub Copilot login, local
servers. A saved `routes.main` is never overwritten; when it cannot be used because its connection is gone, the detected
route serves this session only. Source: `src/cli/detect-chat-routes.ts`.

## Live routing vs saved defaults

A session keeps its own route choices; saved defaults do not redirect it. `/model`, `/thinking` and `/routes` change this
session, this folder (`.pancode/settings.local.yaml`) or your user settings, as you choose. A write from another process
changes the saved default for later sessions. When a setting other than a route changes, it applies as the
[inventory](#settings-inventory) says. PanCode edits the YAML in place and keeps your comments.

## Routes

`routes` maps each job to an ordered chain of targets; `routeSets` names whole tables you can switch between.

```yaml
routes:
  use: copilot                  # active route set
  memory: local-qwen/qwen4-35b-a3b
  reviewer:
    to: [anthropic/claude-sonnet-5.5, openai/gpt-6-sol]
    order: measured
  coder:
    to: copilot/claude-sonnet-5.5
    host: [gpu-01, local]

routeSets:
  copilot:
    description: Copilot for everything, a larger model for deep work.
    main: copilot/claude-opus-5.5:medium
    side: copilot/claude-haiku-5.5
    agents: copilot/claude-sonnet-5.5
    agents.deep: copilot/claude-opus-5.5
```

### Roles, groups and lookup order

| Key | Job | Falls back to |
| --- | --- | --- |
| `main` | the main session, Panos | |
| `memory` | background memory | `side` |
| `compaction` | context summaries | `side`, then `main` |
| `judge` | the safety judge | `side`, then `main` |
| `triage` | steering triage | `side` |
| `title` | session names | `side` |
| `suggest` | next-prompt ideas | `side` |
| `vision` | reads images for a text-only chat model | `side` |
| `comms` | answers for an attached session | `side` |
| `decide` | [System One](system-one.md) decisions | nothing |
| `embed` | semantic search index | nothing |
| `<agentId>` | one agent, such as `coder` | `agents.<latencyClass>`, then `agents` |
| `task.<job>` | which agent does a [job](fleet-dispatch.md#job-table-and-the-reviewer-recipe) | |

Scopes are searched narrowest first: `call` (`--route`, `--routes`, `--model`), `session`, `team`, `thread`,
`project.local`, `project`, `user`, `default` (computed). Inside a scope the most specific key wins, and a direct entry
beats the route set.

### Route entry syntax, chains and fallbacks

- A target is `connection[/model][:thinking]`, `main`, `off` or `acp:<peerId>`. Thinking is `off`, `minimal`, `low`,
  `medium`, `high`, `xhigh` or `max`; any other colon belongs to the model id.
- A list is tried in order. A target that cannot serve the job is skipped with a reason.
- A map takes `to`, `host` (fleet host or list) and `order` (`listed` or `measured`; agents only). See
  [measured ordering](fleet-dispatch.md#measured-route-ordering).
- `off` stands alone and turns the job off.
- `judge` and `compaction` end at `main` when their own chain fails, without its thinking level. Other side jobs stop
  when their chain is used up.

### Named route sets (`routeSets`)

A route set holds the same keys as `routes` plus an optional `description`, and no `use`. `/routes` calls it a
**Setup**; `u` lists them. Activate one with `routes: {use: <name>}`, `pancode routes use <set>`, `/routes use <set>` for the
session, or `pancode --routes <set>` for one launch.

### Routes for a team

A session that started others can set one route table for all of them: ask Panos to change a route with
`configure_pancode` and `scope: "team"`, and approve the card. Started sessions follow it from their next turn. A route
you changed inside one of them wins. The lead's own `main` never moves.

### Who does what (`/routes`)

`/routes` lists every job with its model. Press Tab to choose where a change applies (**This session**, **This folder**,
**Everywhere**), Enter on a job to choose a model, then Space to tick the other jobs it should do, and Enter to save.
`c` clears a job, `w` explains it, `p` shows PanCode's suggestion. A save for this folder needs trusted project settings.
The web app has the same list under **Settings → Models → Who does what**, without **This session**.

### Route commands

| Command | Effect |
| --- | --- |
| `pancode routes [--json]` | the resolved table |
| `pancode routes --why <role> [--json]` | why a role runs where it does |
| `pancode routes set <role> <target>... [--host <h>] [--order listed\|measured] [--scope user\|project\|local]` | save a route; `user` is the default scope |
| `pancode routes clear <role> [--scope ...]` | remove it at that scope |
| `pancode routes use <set> [--scope ...]` | activate a route set |
| `pancode routes plan [--apply] [--scope ...]` | show or save the computed defaults |

A project cannot turn `judge` off or send `judge` or `side` to a connection your user settings do not declare; such an
entry is ignored with a diagnostic.

### Default route plan

PanCode computes a route for every role you did not set, from your flat-rate and local connections: a small model for
`agents.fast`, a standard one for `agents.balanced`, a frontier one for `agents.deep`. It does not put two models on a
local server that holds one. A metered connection from another provider is only suggested, once per role. Source:
`src/domains/providers/route-defaults.ts`.

## Settings Center

`/settings`, `pancode configure --settings` and the desktop app share seven areas: **Models**, **Chat and display**,
**Workers**, **Context and memory**, **Safety and limits**, **Workspace** and **Advanced**; `/settings` puts **Everyday
settings** first. `/` filters by name or key. `pancode configure --section <area>` opens `models`, `chat`, `workers`,
`context`, `safety`, `workspace` or `advanced`.

A change offers this session, this project or global where the setting allows it. **Advanced → Edit settings file** opens the
YAML in `$VISUAL` or `$EDITOR` and saves only a valid file. Settings without a row there can still be set in the file or with
`pancode config set <path> <value>`; `pancode config inspect` shows what each layer sets.

## Strict validation and repair

An unknown key or invalid value stops startup and names the path. Maps merge by key across layers; lists and scalars
replace the lower layer. `pancode doctor --fix` offers to remove unknown keys or fix a misspelled one, except under
`safety`, which it only names.

Project settings apply only after `pancode config trust settings` approved their exact content. A project may make
`safety.autonomy`, `safety.sandbox`, `safety.egress`, `safety.snapshots`, `fleet.permissions.mode` and the limits stricter,
never looser. Secrets in a project file are dropped; `auth.apiKeyEnvVar`, which names a variable, is kept.

## Settings inventory

Every setting with its default and when a change applies: immediately, from the next turn or dispatch, or after a restart.
Meanings and accepted values are in the [configuration reference](configuration-reference.md#settings-keys).

### General

| Key | Default | When it applies |
| --- | --- | --- |
| `version` | `2` | restart |
| `connections` | `[]` | next turn |
| `funding` | `{}` | next turn |
| `routes` | `{}` | next turn |
| `routeSets` | `{}` | next turn |
| `models` | `{}` | restart |
| `store.backend` | `local` | restart |
| `store.shared` | `null` | restart |
| `store.s3` | `null` | restart |
| `store.roots` | `[]` | restart |
| `store.placement.byTag` | `{}` | restart |
| `store.placement.byClass` | `{}` | restart |
| `session.attach` | `off` | restart |
| `window.restoreOnLaunch` | `false` | restart |
| `report.offers` | `ask` | immediately |
| `prompts.profile` | `v2` | next turn |

### Chat

| Key | Default | When it applies |
| --- | --- | --- |
| `chat.modelPicker.cycleSet` | `[]` | immediately |
| `chat.modelPicker.favorites` | `[]` | immediately |
| `chat.modelPicker.recentLimit` | `12` | immediately |
| `chat.maxOutputTokens` | `0` | next turn |
| `chat.prewarm` | `false` | next turn |
| `chat.cacheKeepalive` | `true` | immediately |
| `chat.loopsUntilStopped` | `false` | immediately |
| `chat.replyLanguage` | `null` | next turn |
| `chat.retry.enabled` | `true` | next turn |
| `chat.retry.maxRetries` | `3` | next turn |
| `chat.retry.baseDelayMs` | `2000` | next turn |
| `chat.retry.maxDelayMs` | `60000` | next turn |
| `chat.retry.streamStallMs` | `180000` | next turn |
| `chat.retry.firstTokenStallMs` | `600000` | next turn |
| `chat.steering.triage.enabled` | `false` | next turn |
| `chat.steering.triage.minQueued` | `2` | next turn |
| `chat.steering.triage.timeoutMs` | `8000` | next turn |
| `chat.steering.triage.autoInterrupt` | `true` | next turn |

### Fleet

| Key | Default | When it applies |
| --- | --- | --- |
| `fleet.rosters` | `{}` | next turn |
| `fleet.hosts` | `[]` | next turn |
| `fleet.permissions.mode` | `judge` | next turn |
| `fleet.permissions.escalation.timeoutMs` | `120000` | next turn |
| `fleet.permissions.escalation.fallback` | `deny` | next turn |
| `fleet.concurrency` | `auto` | restart |
| `fleet.staggerSharedPrefix` | `true` | next turn |
| `fleet.keepPeerInstructionFiles` | `[]` | next turn |
| `fleet.worktrees.root` | `disk` | next turn |
| `fleet.retry.maxRetries` | `2` | next turn |
| `fleet.retry.routeCooldownMs` | `15000` | next turn |
| `fleet.retry.breakerThreshold` | `1` | next turn |
| `fleet.limits.toolCallsPerRun` | `300` | next turn |
| `fleet.limits.runTimeoutMs` | `1800000` | next turn |
| `fleet.limits.internalRunTimeoutMs` | `2700000` | next turn |
| `fleet.history.maxRuns` | `1000` | next turn |
| `fleet.history.journal` | `true` | next turn |

### Context

| Key | Default | When it applies |
| --- | --- | --- |
| `context.toolResultMaxBytes` | `65536` | next turn |
| `context.workingSet.enabled` | `true` | next turn |
| `context.workingSet.policy` | `structural-v2` | next turn |
| `context.workingSet.profile` | `default` | next turn |
| `context.workingSet.target` | `0.6` | next turn |
| `context.workingSet.protectLastTurns` | `6` | next turn |
| `context.workingSet.protectLastSteps` | `8` | next turn |
| `context.workingSet.minEvictableTokens` | `200` | next turn |
| `context.workingSet.rearmFraction` | `0.1` | next turn |
| `context.compaction.auto` | `true` | next turn |
| `context.compaction.threshold` | `0.8` | next turn |
| `context.compaction.maxTokens` | `400000` | immediately |
| `context.compaction.provider` | `off` | immediately |
| `context.memory.enabled` | `true` | next turn |
| `context.memory.sideShare` | `0.15` | next turn |
| `context.memory.surfaces.observe` | `off` | next turn |
| `context.memory.surfaces.delivery` | `decision` | next turn |
| `context.memory.surfaces.lessons` | `side` | next turn |
| `context.memory.surfaces.correct` | `model` | next turn |
| `context.memory.surfaces.bank` | `model` | next turn |
| `context.memory.surfaces.history` | `off` | next turn |
| `context.memory.cadenceToolCalls` | `10` | next turn |
| `context.memory.trajectorySteps` | `8` | next turn |
| `context.memory.maxOutputTokens` | `2000` | next turn |
| `context.memory.timeoutMs` | `60000` | next turn |
| `context.semantic.enabled` | `false` | next turn |
| `context.semantic.assetIdentity` | `null` | next turn |
| `context.semantic.projectorIdentity` | `null` | next turn |
| `context.semantic.canaryFingerprint` | `null` | next turn |
| `context.semantic.modalities` | `["text"]` | next turn |
| `context.semantic.background` | `false` | next turn |
| `context.semantic.inboxes` | `[]` | next turn |
| `context.wiki.autoUpdate` | `false` | next turn |
| `context.homeMap.enabled` | `false` | next turn |
| `context.homeMap.ignore` | `[]` | next turn |
| `context.homeMap.extraRoots` | `[]` | next turn |

### System One

| Key | Default | When it applies |
| --- | --- | --- |
| `systemOne.engines` | `{}` | next turn |

### Safety

| Key | Default | When it applies |
| --- | --- | --- |
| `safety.autonomy` | `default` | immediately |
| `safety.meteredCalls` | `ask` | immediately |
| `safety.limits.sessionCostUsd` | `5` | immediately |
| `safety.limits.chatToolCallsPerTurn` | `60` | next turn |
| `safety.limits.readBytesPerCall` | `51200` | next turn |
| `safety.limits.observationBytesPerTurn` | `196608` | next turn |
| `safety.limits.templateToolCallsPerTurnMax` | `null` | next turn |
| `safety.limits.templateObservationBytesPerTurnMax` | `null` | next turn |
| `safety.limits.workerResponseTimeoutMs` | `600000` | next turn |
| `safety.limits.autonomousToolCalls` | `600` | next turn |
| `safety.limits.autonomousMinutes` | `120` | next turn |
| `safety.limits.autonomousTokens` | `5000000` | next turn |
| `safety.limits.bashIdleTimeoutMs` | `0` | immediately |
| `safety.review.enabled` | `false` | immediately |
| `safety.sandbox` | `auto` | next turn |
| `safety.egress.main.mode` | `proxied` | next turn |
| `safety.egress.main.allow` | `[]` | next turn |
| `safety.egress.main.presets` | `[]` | next turn |
| `safety.egress.workers.mode` | `off` | next turn |
| `safety.egress.workers.allow` | `[]` | next turn |
| `safety.egress.workers.presets` | `[]` | next turn |
| `safety.egress.upstreamProxy` | `null` | next turn |
| `safety.resources.main.memoryMiB` | `null` | immediately |
| `safety.resources.main.tasks` | `null` | immediately |
| `safety.resources.main.cpuPercent` | `null` | immediately |
| `safety.resources.workers.memoryMiB` | `null` | immediately |
| `safety.resources.workers.tasks` | `null` | immediately |
| `safety.resources.workers.cpuPercent` | `null` | immediately |
| `safety.scratchRoots` | `[]` | immediately |
| `safety.sandboxPassEnv` | `[]` | immediately |
| `safety.liveCheckConnections` | `[]` | immediately |
| `safety.sandboxUnixSockets` | `block` | immediately |
| `safety.sandboxUnconfinedLocalWorkers` | `false` | immediately |
| `safety.workerIsolation` | `children` | immediately |
| `safety.sandboxCacheMaxGiB` | `4` | immediately |
| `safety.confine` | `[]` | immediately |
| `safety.homeReads.main` | `open` | next turn |
| `safety.homeReads.workers` | `open` | next turn |
| `safety.homeReads.roots` | `[]` | next turn |
| `safety.homeReads.toolchains` | `[]` | next turn |
| `safety.snapshots` | `auto` | immediately |
| `safety.validationWrappers` | `[]` | immediately |
| `safety.unattendedAfterMs` | `300000` | immediately |
| `safety.yoloAccepted` | `false` | immediately |
| `safety.yoloConfinement` | `contained` | immediately |
| `safety.yoloUnconfinedAccepted` | `false` | immediately |
| `safety.judge.enabled` | `true` | immediately |
| `safety.judge.environment` | `[]` | immediately |
| `safety.judge.allow` | `[]` | immediately |
| `safety.judge.deny` | `[]` | immediately |

### Interface

| Key | Default | When it applies |
| --- | --- | --- |
| `interface.exitSummary` | `on` | immediately |
| `interface.whatsNew` | `true` | restart |
| `interface.terminalProgress` | `false` | next turn |
| `interface.outputDetail` | `standard` | immediately |
| `interface.nextPromptSuggestions` | `true` | immediately |
| `interface.mode` | `regular` | restart |
| `interface.frameRate` | `60` | immediately |
| `interface.fullscreenScrollbar` | `auto` | restart |
| `interface.smoothStreaming` | `auto` | immediately |
| `interface.desktopNotifications` | `false` | next turn |
| `interface.autoUpdate` | `true` | immediately |
| `interface.guiTurnCapacity` | `4` | next turn |
| `interface.home` | `auto` | restart |
| `interface.keybindings` | `{}` | immediately |
| `interface.optionAsAlt` | `auto` | restart |
| `interface.linkedFolders` | `[]` | immediately |
| `interface.launchTarget` | `home` | next turn |
| `interface.windowStartState` | `remembered` | next turn |
| `interface.openAtLogin` | `false` | immediately |
| `interface.theme` | `auto` | immediately |
| `interface.contrast` | `normal` | immediately |
| `interface.fontFamily` | `""` | restart |
| `interface.fontSize` | `15` | restart |

### Integrations

| Key | Default | When it applies |
| --- | --- | --- |
| `integrations.externalAgents.entries` | `[]` | next turn |
| `integrations.externalAgents.defaults.connectTimeoutMs` | `30000` | next turn |
| `integrations.externalAgents.defaults.turnTimeoutMs` | `0` | next turn |
| `integrations.externalAgents.defaults.permissionTimeoutMs` | `120000` | next turn |
| `integrations.externalAgents.defaults.toolGovernance` | `pancode-policy` | next turn |
| `integrations.providerPackages` | `[]` | restart |
| `integrations.hub.catalog` | `null` | next turn |
| `integrations.hub.remote` | `null` | next turn |
| `integrations.hub.confirmedRemote` | `null` | next turn |
| `integrations.hub.sync` | `false` | next turn |
| `integrations.hub.index` | `https://pancode.dev/hub-index/` | next turn |
| `integrations.hub.trustProjectImports` | `false` | next turn |
| `integrations.git.commitAttribution` | `true` | immediately |
| `integrations.git.commitAuthor` | `auto` | immediately |

### Telemetry

| Key | Default | When it applies |
| --- | --- | --- |
| `telemetry.mode` | `standard` | next turn |
| `telemetry.research.content` | `false` | next turn |
| `telemetry.research.deltas` | `true` | next turn |
| `telemetry.research.providerHeaders` | `true` | next turn |

### Model tiers

A model's tier, `small`, `standard` or `frontier`, says how much guidance prompts give it.
[Hooks](harness-extensions.md#runtime-api-2) read it as `model.tier`, and prompt templates choose a
[variant](extensions-and-sharing.md#variants-per-model-tier) by it. Set it per model id; a change applies after a restart:

```yaml
models:
  qwen3-32b:
    tier: small
```

Otherwise the first matching rule decides:

1. A context window under 32,768 tokens is `small`.
2. A parameter count in the id: under 20B is `small`, else `standard`.
3. A cloud or subscription model in the catalog with a window of at least 128,000 tokens is `frontier`, unless its name
   says `mini`, `nano`, `haiku`, `lite`, `small`, `tiny` or `helium`.
4. Anything else is `standard`.

### Configure a different model for workers

Use `/routes`, or `pancode routes set agents <connection/model>`. `agents.fast`, `agents.balanced`, `agents.deep` or an
agent id such as `coder` narrows it. The chat model does not change.

## Configure connections

A connection combines a runtime, an endpoint, a credential and a default model:

```yaml
connections:
  - id: lab
    runtime: openai-compat
    url: https://api.example.test/v1
    defaultModel: model-id
    auth:
      apiKeyEnvVar: LAB_API_KEY
routes:
  main: lab
```

Add one with `pancode configure`, `/config` → **Add a connection**, or **Connect by URL**.

A project's `connections:` list replaces your whole list, and startup names the file. A connection whose URL a project
chose never receives your stored or environment keys; only the variable it names in `auth.apiKeyEnvVar`, after trust. When
a turn is refused for that reason, remove `connections:` from the project file or set `auth.apiKeyEnvVar` there.

### Manage connections

| Command | Effect |
| --- | --- |
| `pancode connections [--connection <id>] [--json]` | status; an expired login shows `auth: expired` |
| `pancode connections --probe [--tools] [--reasoning]` | test endpoints; the last two send a real request and may load a model |
| `pancode connections use <id> --model <id>` | set its default model |
| `pancode connections remove <id>` | remove it and its own stored key |
| `pancode connections rename <old> <new>` | rename it |
| `pancode connections convert <id> --runtime <runtimeId>` | change its runtime |

### Connection fields

`id` and `runtime` are required; ids are unique and an unknown key is rejected.

| Field | Value |
| --- | --- |
| `url` | the endpoint |
| `auth` | `apiKeyEnvVar`, `apiKeyRef`, `oauthProfile`, `headers` |
| `defaultModel`, `wireModels` | default model id; declared ids. Without a default, the first `wireModels` entry is used. |
| `capabilities` | `chat`, `tools`, `reasoning`, `vision`, `audio`, `embeddings`, `rerank`, `fim`, `toolCallFormat`, `thinkingFormat`, `structuredOutputs`, `contextWindow`, `maxTokens` |
| `lifecycle` | `user-managed` keeps PanCode from loading or unloading models; `pancode-managed` allows it |
| `modelRouter` | `true` for one URL with a backend per model |
| `pricing` | `free` or a rate map ([pricing](#pricing-and-cost-provenance)) |
| `data` | `yours`, `no-retention`, `hosted`, or a map of model id to one of them. Undeclared: `yours` only for a local server on loopback, else `hosted`. |
| `funding` | `{pool: <id>}` ([funding](#funding-facts)) |
| `maxConcurrentRequests` | request slots, overriding discovery |
| `cache` | `retention` (`none`, `short`, `long`), `deployment`, `warm` ([prompt cache](../architecture/provider-cache-matrix.md#cache-retention-short-or-long)) |
| `trustedUnmediated` | whether a CLI runtime that runs its own tools may edit: default yes for `claude-code` and `codex-cli` in user settings, no for `opencode-cli` and `pi-cli`, never from a project file |
| `lmstudio`, `litellm`, `ollama` | [server options](#local-model-settings) |
| `contextTier` | `copilot-sdk` only: `long_context` (default) or `default` |

### Built-in runtimes

`pancode configure --list` prints them; `--list --all` adds hidden ones. Only HTTP runtimes and `copilot-sdk` can be
`routes.main`; the other subscription runtimes run workers only.

| Tier | Runtimes |
| --- | --- |
| cloud | `openai`, `anthropic`, `google`, `mistral`, `groq`, `deepseek`, `openrouter`, `inception` (API key); `openai-codex`, `anthropic-max` (sign-in) |
| local-native | `lmstudio`, `ollama`, `llamacpp`, `vllm`, `sglang` |
| protocol | `openai-compat`, `anthropic-compat`, `litellm` |
| subscription | `copilot-sdk` (chat and workers); `claude-code`, `claude-sdk`, `codex-cli`, `opencode-cli`, `pi-cli`, `antigravity` (workers) |

A new runtime is added as the [provider adapter cookbook](../architecture/provider-adapter-cookbook.md) describes.

## Context-window provenance

The serving window is what the server reports for the loaded model, and it bounds a session; a model's advertised maximum
does not. `/context` names the source:

| Label | Meaning |
| --- | --- |
| `loaded window` | the loaded model's window |
| `probed window` | a limit the endpoint reports |
| `configured window` | `capabilities.contextWindow`, `ollama.numCtx` or `--max-context-tokens`; lowers a reported limit, never raises it |
| `catalog estimate window` | a cloud model without a reported window |
| `context window unknown` | nothing answered; compaction then fires at `context.compaction.maxTokens` |

To fix an unknown window, load the model, run `pancode connections --probe`, or set `capabilities.contextWindow`. When a
server rejects a request as too long, PanCode compacts and retries once.

## Model profiles

`models/profiles.yaml` in the package says what each known model can do: capabilities, thinking control, output budget and
sampling. A live server report outranks it, and a connection's `capabilities` may lower a reported flag, never raise it.
A profile cannot set a serving window. `match.exactIds` compares the full id; `match.familyPrefixes` compares the name after
the last `/`. Source: `src/domains/providers/model-profiles.ts`.

### User override file

`<configDir>/model-profiles.yaml` changes a packaged profile by its `id`, or adds one with its own `match`:

```yaml
version: 1
models:
  - id: qwen3.8-27b
    claims:
      capabilities:
        vision: false
  - id: lab-coder
    match:
      familyPrefixes: [lab-coder]
    claims:
      capabilities:
        tools: true
        toolCallFormat: openai
```

A wrong field or entry is dropped and reported as `[providers:profiles]`; a file that does not parse is ignored. The
file is read at start; restart PanCode after an edit.

## Pricing and cost provenance

A connection costs what its `pricing` says: `free`, or USD per million tokens.

```yaml
connections:
  - id: gateway
    runtime: litellm
    url: http://gateway.example:4000
    pricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }
```

`input` and `output` are required. An omitted `cacheRead` costs `input`; an omitted `cacheWrite` costs 0. Without
`pricing`, the first match decides: a local-native runtime is free; then OpenRouter's price for your key; then the built-in
catalog, shown as an estimate (`~$<amount> est`); else the cost is unknown (`$<amount> +?`). LiteLLM and other protocol
runtimes are never assumed free.

`safety.limits.sessionCostUsd` (default 5, `0` for none) stops new requests on priced routes when the session has spent that
much; `pancode run` then exits 4. Work on an unpriced connection is not counted until it declares `pricing`.
`safety.meteredCalls` also asks before the first call on a pay-per-token connection
([Metered API calls](sandbox-and-safety.md#metered-api-calls)).

### Funding facts

`funding` in user settings records who pays, for reports only. It prices and limits nothing.

```yaml
funding:
  lab-grant:
    scheme: declared            # detected, declared or unknown
    payer: sponsor              # personal, sponsor, employer or none
    nativeUnit: compute-hours
    grant: { amount: 5000, expiresAt: "2027-06-30T00:00:00Z" }
connections:
  - id: campus
    funding: { pool: lab-grant }
```

A pool may also hold `fee` (`amount`, `currency`, `period`) and `local` (`activeWatts`, `idleWatts`, `tariff`). A connection
that names an unknown pool is a validation error.

## Local model settings

`ollama.numCtx` is sent with each request and is the window PanCode plans for. `lmstudio.request` takes `ttlSeconds`,
`draftModel` and `reasoning`. `litellm.request` takes `tags`, `sendSessionId` (default true), `timeoutSeconds`,
`streamTimeoutSeconds` and `numRetries`.

### LM Studio load profile

`lmstudio.load` says how PanCode loads a model on LM Studio, instead of the server's own defaults;
`lmstudio.models.<model id>.load` overrides it for one model.

```yaml
connections:
  - id: lab-gateway
    runtime: litellm
    url: http://gateway.example:4000
    lmstudio:
      load:
        contextLength: 131072
        parallel: 4
      models:
        lab/qwen3.8-27b:
          load: { contextLength: 65536 }
```

Fields: `contextLength`, `parallel`, `flashAttention`, `speculativeDraftMaxTokens`, `evalBatchSize`, `numExperts`,
`offloadKvCacheToGpu`. A loaded model that differs is reloaded with a `reloading '<model>' ... to match its load profile`
line. PanCode unloads only models it loaded itself, and never one in use. `lifecycle: user-managed` disables all of it.

It works on an `lmstudio` connection, and on `litellm` for a route with one deployment that declares
`model_info.runtime: lm-studio`. While another model is loaded, a context length without a per-model setting is limited by
`PANCODE_LMSTUDIO_CORESIDENT_CONTEXT`. Source: `src/engine/apis/lmstudio.ts`.

## Model listing and refresh

`pancode models [search] [--connection <id>] [--json] [--offline]` asks each provider for its current models. A list
marked cached or catalog was not confirmed live. In a terminal it also shows local servers it found under `Detected, not
configured` and saves nothing. With a key, `openrouter` lists only what the key may use.

## Auth

| Command | Effect |
| --- | --- |
| `pancode auth list` | runtimes that can sign in |
| `pancode auth status [connection-or-runtime]` | which credential is used, and whether it works |
| `pancode auth login [connection-or-runtime] [--method browser\|device]` | sign in, or store an API key |
| `pancode auth logout [connection-or-runtime]` | remove a stored credential; `runtime:<id>` names a runtime that shares its id with a connection |

Pipe a key to keep it out of the shell history: `printf %s "$KEY" | pancode auth login openai`. Better, name a variable
with `pancode configure --api-key-env <VAR>`; PanCode then stores no key. Stored credentials are in
`<configDir>/credentials.yaml`, mode 0600, not encrypted.

For a request PanCode takes the first of: `--api-key`; the variable in `auth.apiKeyEnvVar`; the stored credential; the
runtime's own variable, such as `OPENAI_API_KEY`. A sign-in runtime ignores the variable. Over SSH or without a display the
sign-in prints a link and a code. `claude-code`, `claude-sdk` and the CLI runtimes use the login of the installed tool.

## GitHub Copilot

A `copilot-sdk` connection uses your GitHub Copilot plan through GitHub's official SDK. Run `copilot login`, then
`pancode auth login copilot-sdk` or `pancode configure`, which installs the SDK component on one confirmation.
`pancode programs install copilot-sdk` installs it directly.

```yaml
connections:
  - id: copilot
    runtime: copilot-sdk
    defaultModel: <a model id from `pancode models --connection copilot`>
```

- **Login.** PanCode stores no Copilot token and ignores `GH_TOKEN`, `GITHUB_TOKEN` and `COPILOT_GITHUB_TOKEN`. Headless runs
  and workers cannot use a login kept in the system keychain: run `gh auth login`, or set `"storeTokenPlaintext": true` in
  the Copilot home's `settings.json` and sign in again. `pancode auth login github-copilot` is not a command.
- **Models.** Only models your organization enabled are listed. To use one the list leaves out, name it with its
  connection, such as `--model copilot/<model>`, or add it to `wireModels`.
- **Tools.** PanCode runs every tool under its own permissions; Copilot's tools are off.
- **Context.** The long-context tier and its prices are used where a model has one; `contextTier: default` opts out.
- **Cost.** No dollar price; premium requests are recorded per call, or as unknown.
- **Limits.** Sixteen requests at once unless `maxConcurrentRequests` says otherwise. A quota or policy refusal is shown as
  it is and never moved to another account.

## Troubleshooting checklist

For a 401, run `pancode auth status <connection>`, then `pancode auth login <connection>` or fix the variable it names.
For a missing model or an unreachable server:

```sh
pancode doctor
pancode connections --probe
pancode models --connection <id>
```

How a worker's provider error retries is in [Fleet dispatch](fleet-dispatch.md#failure-classification-and-retries).
