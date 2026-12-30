# Coding agent interoperability

PanCode works with other installed coding agents in three separate ways: it can give them tasks, it can copy skills, agents, hooks and MCP servers from their folders, and Claude Code and Codex can load PanCode's hub packs. Nothing here happens without your choice, and looking around costs no model call.

| To | Run |
| --- | --- |
| see which agents are installed and connected | `pancode interop inspect`, or `/hub interop` |
| connect an agent for tasks | `pancode configure --interop` |
| copy resources from an agent's folders | `pancode interop adopt <host> --dry-run` |
| turn a repository's `CLAUDE.md` or `AGENTS.md` into project rules | `pancode context init --adopt` ([context engine](../architecture/context-engine.md)) |

## Delegate work to an installed coding agent

Connect the agent once, then name it in `/run`. It runs as a fleet worker with its own run record; PanCode stays the main conversation. Install the agent's own CLI and sign in there first.

```text
/run acp:opencode Review the proposed parser change and its edge cases.
/run --route opencode-local --worktree coder Fix the parser test and report the checks.
```

The first line uses an ACP agent, an entry of `integrations.externalAgents.entries`. `acp:` may be left out unless a fleet agent has the same id. The second gives PanCode's `coder` recipe to a connection that starts the CLI headless.

| Agent | ACP recipe | Headless runtime |
| --- | --- | --- |
| Claude Code | `npx -y @agentclientprotocol/claude-agent-acp@0.86.0` | `claude-code` |
| Codex | `npx -y @agentclientprotocol/codex-acp@2.1.1` | `codex-cli` |
| OpenCode | `opencode acp --cwd .` | `opencode-cli` |
| GitHub Copilot CLI | `copilot --acp` | none |
| Antigravity CLI | `agy acp --gemini-dir ~/.gemini --app-data-dir antigravity-cli` | none; see [below](#antigravity-cli-over-acp) |
| Pi CLI | none | `pi-cli` |

`pancode configure --interop` writes the ACP entry with the agent's id, the recipe, both timeouts and `toolGovernance: pancode-policy`. Without a terminal it prints the entries and writes nothing. An agent whose recipe uses `npx` is not offered while `npx` is missing. A declined agent is offered again when its binary, version or recipe changes; the answers are in `<stateDir>/interop.json`. Any other ACP agent works through an entry you write yourself.

```yaml
connections:
  - id: opencode-local
    runtime: opencode-cli
    defaultModel: opencode-cli-default   # the model OpenCode itself has selected
    trustedUnmediated: true
integrations:
  externalAgents:
    entries:
      - id: opencode
        command: opencode
        args: [acp]
        toolGovernance: pancode-policy
        env: { LAB_GATEWAY_KEY: "{env:LAB_GATEWAY_KEY}" }
routes:
  coder: acp:opencode/<model-id>:high    # the coder recipe now runs on OpenCode
```

- **Secrets.** An ACP agent's process does not inherit API keys from your environment. Name one in the entry's `env` as `{env:NAME}`; PanCode reads it at launch and stores only the reference. OpenCode headless also gets the variables its own `opencode.json` or `opencode.jsonc` names as `"apiKey": "{env:NAME}"`.
- **Project context.** An ACP agent gets the task but none of the project's rules. `projectContext: bounded` on its entry adds the handbook rules.
- **Flags.** `/run` with an ACP agent takes `--read-only` and `--share`, which gives the result to the main agent. It refuses `--route`, `--host`, `--runtime`, `--tool-profile`, `--require` and `--worktree`.
- **Worktree.** With a headless agent, `--worktree` keeps the work on a task branch for you to review. Without it, edits appear in your checkout at once. A worktree separates Git changes; it does not confine the agent's own tools.
- **Refused recipes.** `dispatch: shadow or internal agent '<id>' cannot run on external ACP agent '<agent>'`: such helpers stay on PanCode's own workers, except the read-only ones on Antigravity.
- **Restricted sessions.** A session that holds restricted data cannot delegate to an external agent ([information flow](information-flow.md)).

All fields of an entry are in the [configuration guide](configuration-and-connections.md), who answers an ACP agent's permission requests in [toolGovernance](../architecture/acp.md#permission-asks-of-an-external-agent-toolgovernance). For PanCode as the agent inside another program, see [ACP](../architecture/acp.md).

### May an external agent edit files: trustedUnmediated and read-only runs

A headless agent runs its own tools, and PanCode cannot check the single calls. Whether it may write is decided once, at dispatch:

| Runtime | Work that writes | Read-only work |
| --- | --- | --- |
| `claude-code` | allowed; `trustedUnmediated: false` on the connection forbids it | refused |
| `codex-cli` | same | allowed, under Codex's `--sandbox read-only` |
| `opencode-cli`, `pi-cli` | only with `trustedUnmediated: true` | refused |
| `claude-sdk` | allowed, each call is checked | allowed |
| ACP agent under `pancode-policy` or `deny-all` | allowed; only the calls it asks about are checked | refused, except `agy acp` |
| ACP agent under `agent-managed` | only with `trustedUnmediated: true` on its entry | refused |

The opt-in counts only in your own `settings.yaml`: a connection a project declares never gets it, so such a connection cannot write through a CLI runtime. The refusal reads `runtime '<id>' runs its own tool loop and PanCode cannot mediate its individual calls, ...` and names the setting. `trustedUnmediated` never opens read-only work. CLI runtimes work only while `fleet.permissions.mode` is `judge` or `deny` ([how a worker's ask is answered](../architecture/safety-model.md#how-a-workers-ask-is-answered)), and external agents run at `default` autonomy even in a yolo session.

### Peer modes and their status

`pancode interop inspect` shows one `acp` and one `headless` line per agent, each with a status, the reason and the next step. `unavailable` means the CLI is missing, or no entry or connection uses it. `experimental` is the best status there is: sign-in, permissions and model prove themselves only in a real run. For a recipe through `npx`, the adapter stays `unknown` unless the project's `node_modules` holds the pinned version; `npx` then downloads it at the first launch.

### Repository instructions on a headless peer

A headless agent would read its own `CLAUDE.md` or `AGENTS.md` besides PanCode's rules, so PanCode merges both into one set where it can. It takes your handbook's rules for the worker's role plus the rules of the agent's files that still hold in the repository, and replaces a stale command, such as the test command, with the current one. This happens for recipes with project-context tier `bounded` and a handbook with sections.

| Runtime | Files it reads, per directory from the repository root down | Delivery |
| --- | --- | --- |
| `claude-code` | `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md`; `AGENTS.md` when none | `coexist`: it reads its files and the merged rules |
| `codex-cli` | `AGENTS.override.md`, else `AGENTS.md` | `single-source`: only the merged rules, through `-c project_doc_max_bytes=0` |
| `pi-cli` | `AGENTS.md`, else `CLAUDE.md` | `single-source`, through `--no-context-files` |
| `opencode-cli` | the first of `AGENTS.md`, `CLAUDE.md`, `CONTEXT.md` that exists | `coexist` |

To make `codex-cli` or `pi-cli` read their files unchanged beside the rules, list the runtime in `fleet.keepPeerInstructionFiles`. The run record holds the result in `projectContext.peerInstructions`: `delivery`, `files`, `stale` (rules the repository no longer supports), `notCarried` (rules that did not fit) and `reason`, which is `setting`, `over-bound` (the agent's rules did not all fit, so it reads its files) or `switch-unsupported` (Pi before 0.67.4).

The notice `peer_instructions_stale`, such as `AGENTS.md has 1 rule that no longer matches the repository; Codex read it in this run.`, asks you to correct that file.

### Continue an ACP agent's session and read its failures

The `continue_run` argument of `dispatch`, or `pancode run --agent <agent> --continue <runId>`, continues a finished run in the agent's own session. The earlier run must be an ACP run of the same agent, started by the same PanCode session. When the agent marked its session as unusable, a fresh one opens and the run says why.

| Outcome code | Shown as | Retry |
| --- | --- | --- |
| `acp_auth_required` | `agent needs sign-in` | another connection |
| `acp_account_verification_required` | `agent's account needs verification` | another connection |
| `acp_model_unavailable` | `agent does not offer that model` | none |
| `acp_thinking_unavailable` | `agent does not offer that thinking level` | none |
| `acp_transport_error` | `lost the connection to the agent` | as any worker failure |

When an agent answers while it still reports running work, PanCode keeps the session open until it is idle, at most 120 s.

## Antigravity CLI over ACP

The Antigravity CLI (`agy`, 1.5.1 or later) runs under your own Google sign-in, as an ACP agent or as a connection. Sign in once in a terminal, then connect it:

```bash
agy acp --login
pancode configure --interop
```

```text
/run antigravity Review the proposed parser change and its edge cases.
```

### Sign in to agy: profile, own key and refusals

- **Profile.** The recipe uses the login and conversations in `~/.gemini/antigravity-cli`. Other values of `--gemini-dir` and `--app-data-dir` in the entry's `args` select another profile. PanCode reads neither the login nor any credential, and keeps `agy` from updating itself during a run.
- **Whose login.** An Antigravity login serves only its owner, so PanCode refuses to start `agy` when the profile folders or their sign-in files belong to another account or are writable for others. The message names the entry; for write permission the fix is `chmod go-w`. Windows has no such check.
- **Not signed in.** The run ends with `acp_auth_required` and `Antigravity CLI answered <reason> for this profile; sign in once in a terminal with: <command>`. Run that command; it names the right profile.
- **Own API key.** With `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS` or `GOOGLE_GENAI_USE_VERTEXAI` in the entry's `env`, PanCode leaves the sign-in to `agy`. A key in your shell alone does not reach it.
- **Certificates on Linux.** PanCode passes your `SSL_CERT_FILE` or `SSL_CERT_DIR`, else the first system CA bundle it finds. The entry's `env` wins.

### Antigravity as a connection

As a connection, `agy` can serve fleet agents through `routes`. Add it with `pancode configure`, **Add a connection**, **A subscription**, **Antigravity CLI**, or write it:

```yaml
connections:
  - id: antigravity
    runtime: antigravity
routes:
  coder: antigravity
  scout: antigravity/gemini-3.8-flash-high
```

- **Which agents.** Recipes of class `workspace-edit` and `read-only`: `coder`, `tester`, `documenter`, `wiki-planner`, `wiki-writer`, `wiki-repair`, `git-master`, `scout`, `beta-scout`, `oracle`, `researcher`, `provenance`, `world-knowledge` and your own of these classes. Not Panos chat, memory, `reviewer`, `verifier`, `debugger`, `architect` or `implementer`.
- **Route each agent by name**, for example `pancode routes set coder antigravity`. It cannot be `routes.agents`, the default for all: `Connection antigravity runs its own agent over ACP and serves only workspace-edit and read-only workers, so it cannot be the fleet default`.
- **Launch settings.** An `integrations.externalAgents` entry with the connection's id sets profile, `env` and governance. Without one the recipe above runs, with the profile of `ANTIGRAVITY_HOME` when that is set. `/run antigravity <task>` needs the entry.
- **Models.** The fleet model picker asks `agy` for the models of your account and keeps the list for 24 hours; one listing starts `agy`, which unpacks about 1 GB.
- **`pancode doctor`** checks the profile, the sign-in file and the kept model list without starting `agy`.

### Antigravity models, questions, steering and quota

| Topic | Behavior |
| --- | --- |
| Model and thinking | `antigravity/<model>[:<thinking>]` in a route. An id that ends in a level, such as `gemini-3.8-flash-high`, selects both. A value `agy` does not offer ends the run and lists the offered ones. Without a route, `agy`'s current model answers. |
| Permissions | Under `pancode-policy`, `agy` stays in its default mode, where it asks before writes and commands, and PanCode judges each: a command as a shell command, an edit by its path. An unknown tool is denied as `agy:<name>`. A read-only run stops when `agy` leaves that mode. |
| Questions | A choice `agy` asks for appears as a card `Delegated agent` with `<agent> asks: <question>`. It is answered as cancelled with nobody attached, at contained yolo, and when `fleet.permissions.mode` is `deny` or `fail`. |
| Steering | A steer goes into the running turn. Other ACP agents take none. |
| Plan limits | `/usage` and `pancode telemetry quota` show the `5h` and `Weekly` windows from `agy usage --json`, which needs `agy` 1.5.22 and a profile folder `.gemini/antigravity-cli`. |
| Quota used up | The run fails with `Antigravity quota exhausted for <model>; resets at <time>`, and a retry takes another connection. |
| Account check | `Antigravity refused the request until this Google account is verified (403 VALIDATION_REQUIRED); verify it at <url>`: open the page, then run the task again. |

## Claude Agent SDK runtime

A `claude-sdk` connection runs Claude workers through the Claude Agent SDK, and PanCode checks every tool call, which it cannot do on `claude-code`. It serves workers only, not Panos chat. The SDK is a separate component: `pancode programs install claude-sdk` ([lean install](installation-and-lifecycle.md#lean-install-the-claude-agent-sdk)).

The run reads none of your Claude settings and saves no Claude session. A call cannot wait for an answer, so dispatch refuses `fleet.permissions.mode` `escalate` and `main` here, and `judge` works as `deny`: a refused call goes back to the model, and the third refused execute call ends the run with exit 3. Source: `src/engine/claude/sdk-runtime.ts`.

## Inbound: Review and adopt foreign resources

`pancode interop adopt <host>` copies resources of another agent into PanCode after you have seen the plan. Source files stay unchanged, the copies are snapshots, and the other program need not be installed any more.

```bash
pancode interop adopt claude-code --dry-run           # show the plan, write nothing
pancode interop adopt codex --kind skill --project    # into this project's .pancode/
pancode interop adopt claude-code --kind hook         # hooks one by one
```

- `--kind` is `skill`, `agent`, `prompt`, `plugin`, `mcp`, `hook` or `instructions`. `--user` (default) or `--project` is where skills, agents, prompts and plugins go. MCP servers and hooks go where they came from: yours to your config directory, a project's to its `.pancode/`.
- `--yes` accepts the plan, but without `--kind` it skips hooks, MCP servers, instruction files and everything from the repository. With `--kind hook --yes` it accepts every hook it can port, the project's too.
- The plan shows source, destination, SHA-256, each hook command in full and the names, not the values, of environment keys and headers. A source that changes after the plan is refused.
- `--verbose` lists every skipped item, `--json` prints the plan as data. Exit 1 means something was not installed, exit 2 a wrong host, kind or option.

### What adoption copies and what it leaves out

| Resource | What you get |
| --- | --- |
| Skill | Its text files. A skill with a script, a binary or a symbolic link is skipped; it needs a name and a description. |
| Prompt or command | The text with description and argument hint, from Markdown or Gemini's TOML. |
| Agent | A read-only PanCode agent (`read`, `grep`, `find`, `ls`) with the same instructions. Its `model` only picks the latency class `fast`, `balanced` or `deep`; tools, permissions and hooks are dropped. |
| Plugin | Its skills, prompts and agents as one package. Hooks, servers, scripts and playbooks are dropped, and a part that depends on them is not converted. A package it requires must be installed first. |
| MCP server | An entry in `mcp.yaml`. Header values go into PanCode's credential store. Skipped: HTTP+SSE servers, `${VAR}` in values, and credentials taken from environment variables. Run `pancode configure` once before adopting personal servers. |
| Hook | Only from Claude Code and Codex: `PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `SessionStart` and `Stop` commands become entries in [`hooks.yaml`](hooks.md#run-a-claude-code-or-codex-hook-script-dialect), cut to 5 s. Skipped: matchers that are patterns or name MCP tools, prompt hooks, other events and hooks of plugins. |
| Instruction file | Your personal one, such as `~/.claude/CLAUDE.md`, becomes a marked section of `PANCODE.md` in the config directory, which every session loads. Adopting again replaces only that section. A project's file goes through `pancode context init --adopt`. |
| Output style, executable module | Not adoptable. |

PanCode does not replace what you have: the same content is skipped as already installed, and an equal name is kept. When a source changes later, `/hub interop` compares both and `y` replaces your copy, unless you edited it.

### When an adopted resource does not load: trust

What came from your own home (`~/.claude`, `~/.codex` and so on) is trusted by the approval of the plan. What came from a repository is `foreign`, also when you copied it to user scope, and needs `integrations.hub.trustProjectImports: true`. A package in `.pancode/` also needs [`pancode config trust plugins`](panhub.md#workspace-trust-for-project-packages), a project's hook `pancode config trust hooks`, a project's server `pancode mcp trust <id>`.

### Import one plugin or skill folder

`pancode hub import <folder or GitHub tree URL>` does the same for a package you name, without looking for installed agents ([hub](panhub.md)). It is always `foreign`. `plugin.json` in the root wins; otherwise `.claude-plugin/plugin.json` or `.codex-plugin/plugin.json` is converted, and with both present you add `--format claude` or `--format codex`. A folder with only a `SKILL.md` becomes a package with one skill. When that skill needs its scripts, import refuses it: use `pancode hub package <folder>`, then `pancode hub install <folder>`.

## Inspect installed hosts

`pancode interop inspect [--json]` lists each agent's folders, resources and connections. It reads files and `PATH` only and starts no agent. These are the source ids and the folders it reads:

| Source id | User folder (variable that moves it) | In the project |
| --- | --- | --- |
| `claude-code` | `~/.claude` (`CLAUDE_CONFIG_DIR`), `~/.claude.json` | `.claude`, `.mcp.json` |
| `codex` | `~/.codex` (`CODEX_HOME`) | `.codex` |
| `agents` | `~/.agents`, only `skills/` and `AGENTS.md` | `.agents` |
| `copilot` | `~/.copilot` (`COPILOT_HOME`) | `.github`, `.copilot`, `.mcp.json` |
| `gemini` | `.gemini` in the home folder or in `GEMINI_CLI_HOME` | `.gemini` |
| `cursor` | `~/.cursor` | `.cursor` |
| `opencode` | `~/.config/opencode` (`OPENCODE_CONFIG_DIR`, `XDG_CONFIG_HOME`) | `.opencode`, `opencode.json` |
| `antigravity` | `~/.gemini/antigravity-cli` (`ANTIGRAVITY_HOME`) | `.agents` |
| `pi` | `~/.pi/agent` | `.pi` |
| `windsurf` | `~/.codeium/windsurf` | `.windsurf` |
| `cline` | `~/.cline` (`CLINE_DIR`), `~/Documents/Cline` | `.cline`, `.clinerules` |

`PANCODE_INTEROP_HOME=<dir>` looks in another home; `none` reads no agent's user folder at all. PanCode never writes into any of these folders.

`Inventory unknown` means part of a folder was not read; `interop adopt` names it under `Not inventoried:`. Usual causes are a symbolic link, which is never followed (replace it with a copy), a file that does not parse, such as `opencode.jsonc` with comments, a file over 2 MiB, or more than 4,096 entries.

### Review imports in /hub interop

Pick an agent and press `Enter` to see everything importable, grouped across agents. `Enter` imports the recommended set or one text item; a hook, server, instruction file or changed source opens its own review, where `y` accepts. `b` goes back, `s` switches between user and project, `c` changes the kind, `a` connects a proposed agent and `x` declines it.

Recommended are complete personal texts that need nothing of the other agent: the newest of several versions, most used first, up to 5% of the model's window and at most 2,048 tokens of names and descriptions. The first start offers the same set once a model is connected; skip it with `Esc` and return here at any time.

## Outbound: Use hub packs from Claude Code

PanCode's repository is a Claude Code marketplace with all hub skills and plugins:

```bash
claude plugin marketplace add panmorphic/pancode
claude plugin install tdd@pancode
claude plugin install hpc@pancode
```

The npm package works offline: `claude plugin marketplace add "$(npm root -g)/@panmorphic/pancode"`. `hpc` and `science-data` also bring their MCP servers. Trigger phrases and `pancode-requires` work only in PanCode; `disable-model-invocation` works in Claude Code too.

`pnpm run hub:pin` generates `.claude-plugin/marketplace.json` from `hub/index.yaml`. It leaves out a pack with `agents/`, `commands/`, `hooks/`, `output-styles/`, `.claude-plugin/` or its own `.mcp.json` in the root, because Claude Code would load those as its own, and prints the reason. To publish such a pack anyway, name another folder in its manifest, for example `"agents": "native/agents"`, and keep a `skills/` folder.

## Outbound: Use hub packs from Codex

Link the hub's skills into the folder where Codex looks for them:

```bash
mkdir -p ~/.agents/skills
ln -s /path/to/pancode/hub/packs/skills ~/.agents/skills/pancode
ln -s /path/to/pancode/hub/packs/plugins/hpc/skills ~/.agents/skills/hpc
codex mcp add hpc -- node /path/to/pancode/hub/packs/plugins/hpc/server.mjs
```

For a single skill, use Codex's installer: `$skill-installer install tdd from panmorphic/pancode/hub/packs/skills/coding/tdd`. There is no Codex plugin marketplace.
