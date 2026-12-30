# Configuration, Connections, Runtimes, and Auth

A connection is saved access to a model: a provider API, a subscription sign-in, a model server or a gateway, with its
address, credential and default model. `routes` decides which connection and model does which job. This page covers both,
and lists every setting with its default, values and meaning.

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

vLLM needs parser flags for tools. For gpt-oss start it with `--reasoning-parser openai_gptoss --tool-call-parser openai
--enable-auto-tool-choice`; the probe names the ones that are missing. llama.cpp divides `--ctx-size` by `--parallel`
unless it runs with `--kv-unified`, so each request gets only its share of the window.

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
settings** first. `/` filters by name or key. `pancode configure --edit` opens the whole file in your editor and checks it
before saving. `pancode configure --section <area>` opens `models`, `chat`, `workers`,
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

Every setting with its default, what it does and when a change applies: immediately, from the next turn or dispatch, or
after a restart. A default of `true` or `false` means the setting is a switch; keys ending in `Ms` are milliseconds. What a
project file may change is in
[What a project file may set](configuration-reference.md#what-a-project-file-may-set). Source:
`src/core/settings-schema.ts`.

### General

| Key | Default | Values and meaning | Applies |
| --- | --- | --- | --- |
| `version` | `2` | Schema version. Any other value is an error: move the file aside and start again. | restart |
| `connections` | `[]` | List of saved model endpoints; see [connection fields](#connection-fields). | next turn |
| `funding` | `{}` | Map of pool id to payer, fee, grant and energy facts for reports. Caps nothing; see [funding facts](#funding-facts). | next turn |
| `routes` | `{}` | Which model does which job; see [Routes](#routes). | next turn |
| `routeSets` | `{}` | Named route tables; see [named route sets](#named-route-sets-routesets). | next turn |
| `models` | `{}` | Map of model id to `{ tier: small\|standard\|frontier }`; see [model tiers](#model-tiers). | restart |
| `store.projectId` | unset | Name of this project's store, so several checkouts share it: 1 to 64 of `a-z`, `0-9`, `.`, `_`, `-`. Only in `.pancode/settings.yaml`. | restart |
| `store.backend` | `local` | Where [the store](panstore.md) keeps its data: `local` (directories on this host), `shared` (a folder several hosts mount) or `s3` (a bucket). | restart |
| `store.shared` | `null` | `{ root }`, the shared folder's absolute path here. Needed for `backend: shared`. | restart |
| `store.s3` | `null` | `endpoint`, `region` (`us-east-1`), `bucket`, `prefix` (empty, else ending in `/`), `accessKeyId`, `pathStyle` (`false`). Needed for `backend: s3`; `pancode store login` keeps the secret key. | restart |
| `store.roots` | `[]` | Local directories: `name`, absolute `path`, `durable` (`true`), `purge`. The first holds the records and must be durable. Empty uses the data directory. | restart |
| `store.placement.byTag` | `{}` | Tag name to root name, for tags not yet created. A tag never moves. | restart |
| `store.placement.byClass` | `{}` | Tag class (`input`, `output`, `cache`, `archive`) to root name, for new tags. | restart |
| `session.attach` | `off` | `off`, `observe`, `approve` or `pair`: open the local attach socket at each interactive start with that as its highest role (Unix). `--attach` and `/attach off` win. | restart |
| `window.restoreOnLaunch` | `false` | A new PanCode window reopens the last one's tabs and sessions. | restart |
| `report.offers` | `ask` | `ask` lets PanCode suggest `/report` after its own failure, at most once a session and once a week. `off` never. Nothing is sent without you. | immediately |
| `prompts.profile` | `v2` | Main system prompt: `v2`, or `v1`, the longer text before it. Workers follow it. | next turn |

### Chat

| Key | Default | Values and meaning | Applies |
| --- | --- | --- | --- |
| `chat.modelPicker.cycleSet` | `[]` | `connection/model` entries the quick-switch key cycles. | immediately |
| `chat.modelPicker.favorites` | `[]` | `connection/model` entries pinned in `/model`. | immediately |
| `chat.modelPicker.recentLimit` | `12` | How many recently used models `/model` keeps, from 1. | immediately |
| `chat.maxOutputTokens` | `0` | Output tokens per answer, lowered to the model's cap and the free window. `0` uses the model's own limit; see [model profiles](#model-profiles). | next turn |
| `chat.prewarm` | `false` | Prefill the prompt prefix on a local server before the first turn and after resume or compaction; see [prewarm](../architecture/provider-cache-matrix.md#prewarm-fill-the-cache-before-the-first-message). | next turn |
| `chat.cacheKeepalive` | `true` | Refresh a hosted prompt cache while a turn waits on its own tools; see [keepalive](../architecture/provider-cache-matrix.md#cache-keepalive-while-a-turn-waits-on-tools). | immediately |
| `chat.loopsUntilStopped` | `false` | A `/loop` or job created without a count or deadline runs until you stop it. | immediately |
| `chat.replyLanguage` | `null` | Language tag for replies, such as `el`, `en` or `pt-BR`. `null` follows your language. Code and commands stay as they are. | next turn |
| `chat.retry.enabled` | `true` | Retry a turn after a temporary provider error. | next turn |
| `chat.retry.maxRetries` | `3` | Retries after the first failure. A wait the provider asked for does not count. | next turn |
| `chat.retry.baseDelayMs` | `2000` | First retry delay; it grows with each attempt. | next turn |
| `chat.retry.maxDelayMs` | `60000` | Longest delay of PanCode's own. A wait the provider states is kept in full, up to one hour per request. | next turn |
| `chat.retry.streamStallMs` | `180000` | Silence in the middle of an answer after which the call is stopped and retried. `0` never. | next turn |
| `chat.retry.firstTokenStallMs` | `600000` | Wait for the first token on a local or self-hosted server, which may have to load the model. Hosted routes use `streamStallMs` or less. `0` waits forever on every route. | next turn |
| `chat.steering.triage.enabled` | `false` | Experimental: a model sorts the messages you queue during a run; see [steering triage](system-one.md#steering-triage). | next turn |
| `chat.steering.triage.minQueued` | `2` | Queued messages that start a round on a chat model; a decision model starts at one. | next turn |
| `chat.steering.triage.timeoutMs` | `8000` | Limit of one round; after it the queue stays as it was. | next turn |
| `chat.steering.triage.autoInterrupt` | `true` | Let a confident "stop" interrupt the run. | next turn |

### Fleet

| Key | Default | Values and meaning | Applies |
| --- | --- | --- | --- |
| `fleet.rosters` | `{}` | Map of name to `members`, two to five of `{ label, route, host?, color?, agent? }`; see [council](fleet-dispatch.md#council). | next turn |
| `fleet.hosts` | `[]` | SSH hosts: `id`, `host`, `user`, `port`, `identityFile`, `pancodeEntry`, `pancodeVersionCommand`, `labels`, `maxWorkers` (2), `residency` (`observe` or `manage`), `allowUnsandboxed`. Better set with `pancode fleet hosts setup`. | next turn |
| `fleet.permissions.mode` | `judge` | What happens when a worker needs permission: `judge` (the safety judge answers at `default`, else as `deny`), `deny` (refused, the run goes on), `fail` (the run ends), `escalate` (asks you), `main` (the main agent decides). | next turn |
| `fleet.permissions.escalation.timeoutMs` | `120000` | How long an `escalate` question waits for you. A key on the card holds it up to 15 minutes. | next turn |
| `fleet.permissions.escalation.fallback` | `deny` | `deny` or `fail` when nobody answers in time. | next turn |
| `fleet.concurrency` | `auto` | Most workers at once: a number, or `auto` from CPU and memory, at most 16 on this machine; SSH hosts add their `maxWorkers`. | restart |
| `fleet.staggerSharedPrefix` | `true` | Parallel workers with the same prompt start wait for the first one to answer, at most 15 s, to use its cache. | next turn |
| `fleet.keepPeerInstructionFiles` | `[]` | Runtime ids (`codex-cli`, `pi-cli`, `opencode-cli`) whose runs read their own repository instruction files beside PanCode's rules instead of only the rules. | next turn |
| `fleet.worktrees.root` | `disk` | Where a task's worktree goes: `disk`, `tmpfs` (memory), `auto` (memory when it has room) or an absolute path. | next turn |
| `fleet.retry.maxRetries` | `2` | Automatic retries of a worker failure that can be retried. | next turn |
| `fleet.retry.routeCooldownMs` | `15000` | How long a failing route is skipped. `0` never. | next turn |
| `fleet.retry.breakerThreshold` | `1` | Failures in a row that make a route skipped. | next turn |
| `fleet.limits.toolCallsPerRun` | `300` | Most tool calls of one native worker. A request never raises it. CLI and ACP workers have no such cap. | next turn |
| `fleet.limits.runTimeoutMs` | `1800000` | Longest time of one worker run, from the moment it gets a slot. At 85% it must report, at the end it is `timed_out`. A recipe or `timeout_ms` only lowers it. | next turn |
| `fleet.limits.internalRunTimeoutMs` | `2700000` | The same for PanCode's own runs, such as the wiki writer. | next turn |
| `fleet.history.maxRuns` | `1000` | Finished runs kept in the run list; the oldest goes first. | next turn |
| `fleet.history.journal` | `true` | Keep each run's activity so you can look at it later. | next turn |

### Context

| Key | Default | Values and meaning | Applies |
| --- | --- | --- | --- |
| `context.toolResultMaxBytes` | `65536` | Most bytes of one tool result, from 4096. The rest goes to a scratch file when the tool can do that. Some tools have a lower limit. | next turn |
| `context.workingSet.enabled` | `true` | Set old tool output aside before the conversation is summarized. Off goes straight to the summary. | next turn |
| `context.workingSet.policy` | `structural-v2` | How old output is chosen: `structural-v2`, `structural-v1` (older rule) or `age-horizon` (age only). | next turn |
| `context.workingSet.profile` | `default` | `data-analysis` keeps numeric command output, `web-design` keeps stylesheets and components, `default` nothing extra. Main agent only. | next turn |
| `context.workingSet.target` | `0.6` | How full the window may be after a cleanup, between 0 and 1. Keep it below `context.compaction.threshold`. | next turn |
| `context.workingSet.protectLastTurns` | `6` | Your last turns whose tool output stays. | next turn |
| `context.workingSet.protectLastSteps` | `8` | The last model steps whose output stays, inside those turns. | next turn |
| `context.workingSet.minEvictableTokens` | `200` | Smaller results stay. | next turn |
| `context.workingSet.rearmFraction` | `0.1` | Growth, as a share of the window, before the next cleanup. `0` allows it at once. | next turn |
| `context.compaction.auto` | `true` | Summarize before the window is full. Off still allows `/context compact` and recovery from an overflow. | next turn |
| `context.compaction.threshold` | `0.8` | Share of the window, 0 to 1, at which cleanup and summary start. | next turn |
| `context.compaction.maxTokens` | `400000` | Most input tokens per request whatever the window is, for chat and workers. A model that costs more above a size lowers it to 98% of that size. | immediately |
| `context.compaction.systemPrompt` | unset | File with your own summary instructions, relative to the project, at most 65,536 bytes. Unset uses the built-in ones. | next turn |
| `context.compaction.provider` | `off` | `native` keeps the provider's own checkpoints on `openai-codex` routes; `off` writes portable summaries. | immediately |
| `context.memory.enabled` | `true` | Task memory and its model calls; see [proactive memory](proactive-memory.md). | next turn |
| `context.memory.sideShare` | `0.15` | On pay-per-token routes, after three automatic memory calls, skip more while memory output exceeds this share of the main output. `0` is no limit. | next turn |
| `context.memory.surfaces.observe` | `off` | `on` shortens repeated identical tool results in a compaction and lets `memory_recall` search this session's tool output. | next turn |
| `context.memory.surfaces.delivery` | `decision` | How lessons reach the model: `off`, `section` (the Memory section), `decision` (also reminders when they matter) or `broadcast` (also all pending ones at the first file change). | next turn |
| `context.memory.surfaces.lessons` | `side` | Who writes lessons: `off`, `rules` (fix pairs only), `agent` (the `memory_note` tool, from the next session) or `side` (both, and a step while idle). | next turn |
| `context.memory.surfaces.correct` | `model` | `model` asks the memory model after two tool errors in a row or a loop; `rules` only warns. | next turn |
| `context.memory.surfaces.bank` | `model` | `model` lets the memory model keep the task notes once the context nears its limit; `rules` makes no call. | next turn |
| `context.memory.surfaces.history` | `off` | `on` looks back, while idle, over closed conversations you agreed to at close. | next turn |
| `context.memory.cadenceToolCalls` | `10` | Tool calls between two updates under `bank: model`, from 2. | next turn |
| `context.memory.trajectorySteps` | `8` | Recent steps a memory update reads. | next turn |
| `context.memory.maxOutputTokens` | `2000` | Output limit of one memory call. | next turn |
| `context.memory.timeoutMs` | `60000` | Wait for the memory model. | next turn |
| `context.semantic.enabled` | `false` | Offer [semantic search](semantic-context.md). Needs `routes.embed` and `assetIdentity`. | next turn |
| `context.semantic.assetIdentity` | `null` | SHA-256 of the embedding GGUF, or a label you choose. | next turn |
| `context.semantic.projectorIdentity` | `null` | SHA-256 or label of the projector for image and audio. | next turn |
| `context.semantic.canaryFingerprint` | `null` | Written by `semantic configure --qualify`; another value starts a new index. | next turn |
| `context.semantic.modalities` | `["text"]` | Any of `text`, `image`, `audio`, `mixed`. | next turn |
| `context.semantic.background` | `false` | Refresh the index at session start and after code changes. | next turn |
| `context.semantic.inboxes` | `[]` | Folders added with `semantic inbox add`. | next turn |
| `context.wiki.autoUpdate` | `false` | Update outdated project wiki pages while the session is idle. | next turn |
| `context.homeMap.enabled` | `false` | Keep a map of the folders in your home for the prompt, the start screen and `/cwd`. | next turn |
| `context.homeMap.ignore` | `[]` | Folder names or paths left out of the map. | next turn |
| `context.homeMap.extraRoots` | `[]` | More folders to map, such as a data disk. | next turn |

### System One

| Key | Default | Values and meaning | Applies |
| --- | --- | --- | --- |
| `systemOne.engines` | `{}` | Decision engines by name; see [System One](system-one.md#systemoneengines-kind-model-and-capability-profile). | next turn |

### Safety

| Key | Default | Values and meaning | Applies |
| --- | --- | --- | --- |
| `safety.autonomy` | `default` | `default` asks when needed, `yolo` never waits for you; see [autonomy](commands-and-modes.md#choosing-an-autonomy-level). | immediately |
| `safety.meteredCalls` | `ask` | Pay-per-token connections: `ask` you before a call (once, or for the session), `allow` or `deny`. Runs with nobody attached are refused under `ask`; see [metered calls](sandbox-and-safety.md#metered-api-calls). | immediately |
| `safety.limits.sessionCostUsd` | `5` | Spending limit of a session in USD on pay-per-token routes. `0` is no limit. Raising it frees a waiting request. | immediately |
| `safety.limits.chatToolCallsPerTurn` | `60` | Tool calls per turn; then PanCode sums up. At `yolo` it goes on with a new budget. | next turn |
| `safety.limits.readBytesPerCall` | `51200` | Most text of one file read, at least 1 KB. | next turn |
| `safety.limits.observationBytesPerTurn` | `196608` | Most tool output the model reads in a turn. At the default it grows with the window, 1.5 bytes per token up to 1 MiB; any other value is fixed. Workers have their own pool. | next turn |
| `safety.limits.templateToolCallsPerTurnMax` | `null` | How far a [prompt template](extensions-and-sharing.md#prompt-template-turn-budget) may raise `chatToolCallsPerTurn`. `null`: only lower it. | next turn |
| `safety.limits.templateObservationBytesPerTurnMax` | `null` | The same for `observationBytesPerTurn`. | next turn |
| `safety.limits.workerResponseTimeoutMs` | `600000` | Longest single model answer of a native worker. | next turn |
| `safety.limits.autonomousToolCalls` | `600` | Tool calls at `yolo` since you last wrote before the run pauses; Enter or a message goes on. A headless run exits 4 (`autonomous_cap`), `run --continue` resumes. `0` is off. | next turn |
| `safety.limits.autonomousMinutes` | `120` | The same in minutes of working time. `0` is off. | next turn |
| `safety.limits.autonomousTokens` | `5000000` | The same in tokens; cache reads count a tenth. `0` is off. | next turn |
| `safety.limits.bashIdleTimeoutMs` | `0` | Stop a `bash` command of the main session with no output and under 1% CPU for this long. `0` is off. | immediately |
| `safety.review.enabled` | `false` | After a turn that changed files, a read-only worker reviews them. Interactive sessions only. | immediately |
| `safety.review.cadenceToolCalls` | unset | Also review after this many tool calls inside a turn. Unset reviews only at the end. | immediately |
| `safety.sandbox` | `auto` | OS sandbox for commands: `auto` (where the host has one), `required` (else refuse) or `off`; see [sandbox and safety](sandbox-and-safety.md). | next turn |
| `safety.egress.main.mode` | `proxied` | Network of the main session's sandboxed commands: `proxied` (a new `host:port` asks once, or is refused without you), `off`, or `open`. | next turn |
| `safety.egress.main.allow` | `[]` | Exact `host:port` entries reached without asking, no wildcards. | next turn |
| `safety.egress.main.presets` | `[]` | Host lists reached without asking: `npm`, `pypi`, `github`, `crates`, `go`. | next turn |
| `safety.egress.workers.mode` | `off` | The same for workers' commands. `proxied` never asks and reaches only the two lists below. | next turn |
| `safety.egress.workers.allow` | `[]` | Exact `host:port` entries for workers. | next turn |
| `safety.egress.workers.presets` | `[]` | Host lists for workers, same names. | next turn |
| `safety.egress.upstreamProxy` | `null` | `http://` or `https://` proxy the egress proxy goes through. `HTTP_PROXY` is not read. | next turn |
| `safety.resources.main.memoryMiB` | `null` | Memory limit of each main-session command, in MiB. Linux with systemd; a host that cannot enforce it refuses the command. | immediately |
| `safety.resources.main.tasks` | `null` | Processes and threads of each such command. | immediately |
| `safety.resources.main.cpuPercent` | `null` | CPU of each such command; `100` is one core. | immediately |
| `safety.resources.workers.memoryMiB` | `null` | Memory limit of each worker command, in MiB, under the same conditions. | immediately |
| `safety.resources.workers.tasks` | `null` | Processes and threads of each worker command. | immediately |
| `safety.resources.workers.cpuPercent` | `null` | CPU of each worker command. | immediately |
| `safety.scratchRoots` | `[]` | Absolute folders outside the project that commands and edits may write without asking. `$TMPDIR`, `/tmp` and `/var/tmp` always count; `/`, your home and system folders are refused. | immediately |
| `safety.sandboxPassEnv` | `[]` | Names of variables sandboxed commands keep although they look like credentials. | immediately |
| `safety.liveCheckConnections` | `[]` | Ids of `copilot-sdk` connections whose login sandboxed commands may read, for a live check of a build. | immediately |
| `safety.sandboxUnixSockets` | `block` | Unix sockets in the sandbox: `block` (none), `owned` (hides your own, such as tmux) or `allow`. | immediately |
| `safety.sandboxUnconfinedLocalWorkers` | `false` | `true` runs worker commands without a sandbox when this host has none; `false` refuses such a worker. Ignored under `sandbox: required`. | immediately |
| `safety.workerIsolation` | `children` | `children` sandboxes a worker's commands. `process` also keeps the provider credential out of the worker and refuses CLI, SDK, ACP and SSH workers. | immediately |
| `safety.sandboxCacheMaxGiB` | `4` | Size of the sandbox's package cache, trimmed once a day and by `doctor --fix`. `0` is no limit. | immediately |
| `safety.confine` | `[]` | Integrations that also run in the sandbox: `hooks`, `git`, `jobs`, `mcp:<id>`, `extension:<id>`. | immediately |
| `safety.homeReads.main` | `open` | What sandboxed commands may read in your home: `open` (all but credentials) or `listed` (only the two lists below, the workspace and PanCode's paths). | next turn |
| `safety.homeReads.workers` | `open` | The same for workers' commands. | next turn |
| `safety.homeReads.roots` | `[]` | Paths, absolute or `~/`, still readable under `listed`. | next turn |
| `safety.homeReads.toolchains` | `[]` | Tool folders still readable under `listed`: `nvm`, `pyenv`, `rustup`, `cargo`, `go`, `uv`. | next turn |
| `safety.snapshots` | `auto` | `auto` saves the work tree before the first change of a turn and before destructive commands, for `/rewind`. `off` saves nothing and asks before deletes at `default`. | immediately |
| `safety.validationWrappers` | `[]` | Launcher scripts that run the check named after them, so the command counts as that check. A name matches any path, a path only itself. | immediately |
| `safety.unattendedAfterMs` | `300000` | How long an approval or question in the terminal waits for you; then the call is denied or the question closed. `0` waits forever, except questions at `yolo` (300 s). | immediately |
| `safety.yoloAccepted` | `false` | Set when you accept the `yolo` card. `false` shows it again. | immediately |
| `safety.yoloConfinement` | `contained` | `contained` keeps sandbox, snapshots and judge and refuses what would need you. `unconfined` skips them and needs the next key. | immediately |
| `safety.yoloUnconfinedAccepted` | `false` | Set when you accept the card for unconfined `yolo`; needed for headless runs too. | immediately |
| `safety.judge.enabled` | `true` | A model reviews each call that would ask you and runs or refuses it. It asks you when it cannot decide, and after 3 refusals in a row or 20 in a session. `false` asks you every time. | immediately |
| `safety.judge.environment` | `[]` | Facts for the judge in your words, such as `/scratch/$USER is mine`. | immediately |
| `safety.judge.allow` | `[]` | Kinds of calls the judge may allow, added to its rules. | immediately |
| `safety.judge.deny` | `[]` | Kinds of calls the judge must refuse, added to its rules. | immediately |

### Interface

| Key | Default | Values and meaning | Applies |
| --- | --- | --- | --- |
| `interface.exitSummary` | `on` | `on` prints a session summary at exit, `off` only how to resume. | immediately |
| `interface.whatsNew` | `true` | Open What's new once after an upgrade. | restart |
| `interface.terminalProgress` | `false` | Progress in the terminal's tab or taskbar, where supported. | next turn |
| `interface.outputDetail` | `standard` | `compact`, `standard` or `detailed`: how much of each step the terminal shows. | immediately |
| `interface.nextPromptSuggestions` | `true` | A dimmed idea for your next prompt, written by the `suggest` model. | immediately |
| `interface.mode` | `regular` | `regular` keeps terminal scrollback, `fullscreen` keeps composer and footer in place. The PanCode window uses `fullscreen` when unset. | restart |
| `interface.frameRate` | `60` | Screen updates per second, 1 to 1000. The PanCode window follows the monitor when unset. | immediately |
| `interface.smoothText` | `true` | Pace streamed replies and thinking between bursts in the PanCode window. | immediately |
| `interface.smoothScroll` | `true` | Glide between rows when scrolling or following new lines in the PanCode window's fullscreen transcript. | immediately |
| `interface.fullscreenScrollbar` | `auto` | `hidden`, `auto` or `always`. | restart |
| `interface.desktopNotifications` | `false` | Alert when a turn ends or needs approval, without content. | next turn |
| `interface.autoUpdate` | `true` | Install new versions in the background; a user-writable npm, pnpm, Bun or Volta install updates after you quit. `false` only offers `/upgrade`. | immediately |
| `interface.guiTurnCapacity` | `4` | Tasks the desktop app runs at once, 1 to 16; others wait. | next turn |
| `interface.home` | `auto` | `auto` shows the Home screen when you start in your home or a system folder; `off` never. | restart |
| `interface.keybindings` | `{}` | Map of action id to a key or list of keys; `[]` turns an action off. See [key bindings](commands-and-modes.md#keybindings). | immediately |
| `interface.optionAsAlt` | `auto` | Which macOS Option key is Alt in the PanCode window: `auto`, `both` or `left`. | restart |
| `interface.linkedFolders` | `[]` | Absolute folders shown as workspace roots in the side rail and Start menu. | immediately |
| `interface.launchTarget` | `home` | First tab of a new window: `home` or `last-project`. | next turn |
| `interface.windowStartState` | `remembered` | New window: `remembered` size or `maximized`. | next turn |
| `interface.openAtLogin` | `false` | Open the PanCode window when you sign in to the computer. | immediately |
| `interface.theme` | `auto` | `auto`, `pancode-dark`, `pancode-light`, `pancode-dark-soft`, `pancode-light-soft`, `high-contrast-dark` or `high-contrast-light`. | immediately |
| `interface.contrast` | `normal` | `normal` or `high`. | immediately |
| `interface.fontFamily` | `""` | Font of the PanCode window. Empty uses the built-in JetBrainsMono Nerd Font Mono. | restart |
| `interface.fontSize` | `15` | Font size of the PanCode window, 8 to 36. | restart |

### Integrations

| Key | Default | Values and meaning | Applies |
| --- | --- | --- | --- |
| `integrations.externalAgents.entries` | `[]` | ACP agents: `id`, `command`, `args`, `cwd`, `env`, `connectTimeoutMs`, `turnTimeoutMs`, `stallTimeoutMs` (300000), `toolGovernance`, `trustedUnmediated`, `projectContext` (`none` or `bounded`). Route to one with `acp:<id>`; see [interop](interop.md). | next turn |
| `integrations.externalAgents.defaults.connectTimeoutMs` | `30000` | Wait for an ACP agent to connect. | next turn |
| `integrations.externalAgents.defaults.turnTimeoutMs` | `0` | Longest turn of an ACP agent. `0` is no limit. | next turn |
| `integrations.externalAgents.defaults.permissionTimeoutMs` | `120000` | How long `pancode acp` waits for the client's answer to a permission request. | next turn |
| `integrations.externalAgents.defaults.toolGovernance` | `pancode-policy` | Who decides an ACP agent's tool requests: `pancode-policy`, `agent-managed` (the agent) or `deny-all`. | next turn |
| `integrations.providerPackages` | `[]` | npm packages with model runtimes loaded at start; see the [cookbook](../architecture/provider-adapter-cookbook.md). | restart |
| `integrations.hub.catalog` | `null` | Absolute path of your [PanHub](panhub.md) catalog. `null` uses the config directory. | next turn |
| `integrations.hub.remote` | `null` | Git address the catalog syncs with. `null` keeps it local. | next turn |
| `integrations.hub.confirmedRemote` | `null` | The address you approved; PanCode writes it. | next turn |
| `integrations.hub.sync` | `false` | Allow `pancode hub sync` and `push` to contact the remote. | next turn |
| `integrations.hub.index` | `https://pancode.dev/hub-index/` | Address of the signed PanHub index. Empty uses only the bundled one. | next turn |
| `integrations.hub.trustProjectImports` | `false` | Allow skills and prompts you imported from other tools to run. | next turn |
| `integrations.git.commitAttribution` | `true` | Add PanCode's trailers to commits; see [commit attribution](#commit-attribution-author-and-co-authored-by). | immediately |
| `integrations.git.commitAuthor` | `auto` | `auto` makes PanCode the author of commits it makes alone; `human` always you. | immediately |

### Telemetry

| Key | Default | Values and meaning | Applies |
| --- | --- | --- | --- |
| `telemetry.mode` | `standard` | `standard` records calls and operations without content; `research` adds the three keys below. See [analytics](analytics.md). | next turn |
| `telemetry.research.content` | `false` | In research mode with workspace consent, keep prompts, request bodies and memory texts, secrets removed. | next turn |
| `telemetry.research.deltas` | `true` | In research mode, keep the timing of streamed answers. | next turn |
| `telemetry.research.providerHeaders` | `true` | In research mode, keep allow-listed response headers, such as rate limits. | next turn |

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

### Commit attribution: author and Co-authored-by

PanCode adds trailers to commits it helps make, and with `integrations.git.commitAuthor: auto` it is the author of
commits it makes with nobody attending. To keep every message as written, set
`integrations.git.commitAttribution: false`; then you are always the author too.

| Commit made by | Author | Trailers |
| --- | --- | --- |
| you with PanCode in the terminal, the app or ACP, at any autonomy level | you | `Assisted-by: PanCode <...>`, `Co-authored-by: PanCode <...>` |
| a worker, `pancode run`, a playbook run from the command line, a scheduled job | `PanCode`; you are the committer | `Co-authored-by: <you>` |
| the same with `commitAuthor: human` | you | as in the first row |

PanCode's identity is `PanCode <361236557+pancode-agent[bot]@users.noreply.github.com>`. `Tested-by`, `Reviewed-by`,
`PanCode-Evidence`, `PanCode-Decision` and `PanCode-Agent` are added when PanCode has the evidence for them.

You also stay the author when:

- `--author`, `GIT_AUTHOR_NAME` or `GIT_AUTHOR_EMAIL` names someone;
- Git has no `user.name` and `user.email`;
- the repository uses its own `core.hooksPath`; PanCode then adds no trailers either;
- the commit opens an editor, uses a template, or comes from a cherry-pick or rebase, which keep the original author.

PanCode does this through its own Git hook in the environment of the commands it starts. It never writes your Git
configuration, and the repository's own hooks still run. Source: `src/core/git-commit-attribution.ts`.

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
| `data` | `yours` (*Yours*), `no-retention` (*Hosted, nothing kept*), `hosted` (*Hosted*), or a map of model id to one of them. Undeclared: `yours` only for a local server on loopback, else `hosted`. |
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
