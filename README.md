<div align="center">

<a href="https://pancode.dev">
  <img src="https://raw.githubusercontent.com/panmorphic/pancode/main/assets/banner.webp" alt="PanCode: systems software for coding agents" width="100%" />
</a>

# PanCode

**Systems software for coding agents across local and cloud models.**

PanCode is a coding agent for your terminal, and its installer adds a window made for it. Tell **Panos**, its lead agent, what you need. Panos works on the models you choose, local or cloud, and you can switch models in the middle of a task. It gives parts of the work to workers on this machine or on SSH hosts you set up, alongside Claude Code, Codex, and OpenCode. It verifies the work against the checks you declare, and says so when a change was left unverified.

In the PanCode window a sidebar holds your projects, threads and files, sessions sit in tabs and split panes, and one search covers everything you and Panos said. The same PanCode runs in any terminal, in a browser, and headless in CI.

PanCode is [source-available](LICENSE) from Panmorphic.

<p>
  <a href="https://www.npmjs.com/package/@panmorphic/pancode"><img alt="npm version" src="https://img.shields.io/npm/v/%40panmorphic%2Fpancode?color=07e4b4&amp;label=npm&amp;labelColor=0e1113&amp;style=flat-square" /></a>
  <a href="LICENSE"><img alt="Panmorphic License 1.0" src="https://img.shields.io/badge/license-Panmorphic%201.0-07e4b4?labelColor=0e1113&amp;style=flat-square" /></a>
  <img alt="Node.js requirement" src="https://img.shields.io/badge/node-%3E%3D24.7%20%3C26%20%7C%20%3E%3D26.15.1-4aa8ff?labelColor=0e1113&amp;style=flat-square" />
  <img alt="Platforms" src="https://img.shields.io/badge/platforms-Linux%20%C2%B7%20macOS%20%C2%B7%20Windows%20%2F%20WSL%202-28c6da?labelColor=0e1113&amp;style=flat-square" />
  <img alt="Protocols" src="https://img.shields.io/badge/protocols-ACP%20%C2%B7%20MCP-ffa24d?labelColor=0e1113&amp;style=flat-square" />
  <a href="https://pancode.dev/docs.html"><img alt="Documentation on pancode.dev" src="https://img.shields.io/badge/docs-pancode.dev-4aa8ff?labelColor=0e1113&amp;style=flat-square" /></a>
</p>

<p>
  <a href="#see-it-in-action">See it in action</a> · <a href="#get-started"><strong>Get started</strong></a> · <a href="#the-pancode-window">The window</a> · <a href="#how-pancode-works">How it works</a> · <a href="#capabilities">Capabilities</a> · <a href="#arena-and-climb">Arena &amp; Climb</a> · <a href="#panhub">PanHub</a> · <a href="#documentation">Docs</a> · <a href="https://pancode.dev">Website</a>
</p>

</div>

## See it in action

<table>
  <tr>
    <td width="50%" valign="top"><img src="https://raw.githubusercontent.com/panmorphic/pancode/main/assets/screenshots/tui-boot.webp" alt="The PanCode window at home: a sidebar with Projects, Threads and Files beside the Ask Panos prompt" width="100%" /><br />
      <strong>The PanCode window.</strong> The sidebar (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>B</kbd>) lists your tabs under <strong>Projects</strong> or <strong>Threads</strong> and shows the <strong>Files</strong> of the tab you are in. <kbd>Alt</kbd>+<kbd>U</kbd> opens the footer with the tasks, what runs, the model and the context.</td>
    <td width="50%" valign="top"><img src="https://raw.githubusercontent.com/panmorphic/pancode/main/site/assets/guides/tui-verify-result.webp" alt="The PanCode window after a fix: the diff of the edit and the declared test check that passed, with the project and its tab in the sidebar" width="100%" /><br />
      <strong>Diffs and verified checks.</strong> Review structured edits beside the declared checks PanCode ran through <code>verify</code> and <code>.pancode/quality.yaml</code>.</td>
  </tr>
  <tr>
    <td width="50%" valign="top"><img src="https://raw.githubusercontent.com/panmorphic/pancode/main/site/assets/guides/panterm-routes.webp" alt="The /routes table Who does what in the PanCode window: main chat, agent groups and memory, each with its model" width="100%" /><br />
      <strong>Who does what.</strong> Open <code>/routes</code> to map chat, workers, memory, compaction, and the safety judge to local servers, routers, APIs, or subscriptions.</td>
    <td width="50%" valign="top"><img src="https://raw.githubusercontent.com/panmorphic/pancode/main/site/assets/guides/tui-worker-list.webp" alt="The Agents panel in the PanCode window: a running coder and a message typed to steer it" width="100%" /><br />
      <strong>Live worker steering.</strong> Follow running workers in the Agents panel (<kbd>Alt</kbd>+<kbd>2</kbd> or <code>/fleet</code>), open a worker tab, or steer and cancel live.</td>
  </tr>
</table>

<details>
<summary><strong>More views: split panes, desktop web workspace, evidence, and memory</strong></summary>

<table>
  <tr>
    <td width="50%" valign="top"><img src="https://raw.githubusercontent.com/panmorphic/pancode/main/site/assets/guides/panterm-tabs-panes.webp" alt="Two panes side by side in one tab of the PanCode window, with the tabs of two projects in the sidebar" width="100%" /><br />
      <strong>Tabs, panes, and quick shell.</strong> Organize tabs and splits with <kbd>Alt</kbd>+<kbd>I</kbd> or toggle a quick shell beside your session with <kbd>Alt</kbd>+<kbd>~</kbd>.</td>
    <td width="50%" valign="top"><img src="https://raw.githubusercontent.com/panmorphic/pancode/main/site/assets/gui-task.webp" alt="PanCode desktop web workspace showing sessions, diffs, and sidebar controls" width="100%" /><br />
      <strong>Desktop web workspace.</strong> Launch <code>pancode gui</code> or <code>/web</code> to run the same sessions, approvals, Board, and SSH machine switcher in a browser.</td>
  </tr>
  <tr>
    <td width="50%" valign="top"><img src="https://raw.githubusercontent.com/panmorphic/pancode/main/site/assets/guides/tui-view-result.webp" alt="The Views panel in the PanCode window: a test check selected, with its command, the approval and the test output in the preview" width="100%" /><br />
      <strong>Checks, output, and evidence.</strong> Open <code>/views</code> (<kbd>Alt</kbd>+<kbd>5</kbd>) to inspect check output, redacted transcripts, stored tool output, and sealed worker run records.</td>
    <td width="50%" valign="top"><img src="https://raw.githubusercontent.com/panmorphic/pancode/main/site/assets/guides/panterm-memory.webp" alt="The Memory panel in the PanCode window with one saved lesson for the repository, below the framed request that asked for it" width="100%" /><br />
      <strong>Repository lessons.</strong> Open <code>/memory</code> to review saved repository lessons and their scope, or forget ones that no longer apply.</td>
  </tr>
</table>

</details>

## Get started

You need a model that supports tool calling. The installer downloads one SHA-256 verified archive containing PanCode and its own Node.js runtime, and requires no root.

**Linux, WSL 2, and Apple Silicon macOS:**

```bash
curl -fsSL https://pancode.dev/install.sh | sh
```

**Windows PowerShell:**

```powershell
irm https://pancode.dev/install.ps1 | iex
```

On an interactive desktop Windows x64 fresh install, the installer recommends **Linux (WSL 2)** for the Linux toolchain, bubblewrap OS sandbox, native workers, and the native PanCode window on WSL x64. Pass `-PlainWindows` to install directly on native Windows without administrator rights, or run `install.sh` inside an existing WSL 2 distribution.

- **Launcher and `PATH`:** Installs `~/.local/bin/pancode` and adds it to `PATH` on interactive installs (`--no-modify-path` or `-NoModifyPath` skips it). If your shell cannot find `pancode`, open a new shell or follow the installer's `PATH` line, then check with `command -v pancode`.
- **Desktop app and background service:** On interactive desktop sessions, the installer attempts to add a PanCode entry to your app launcher, Start Menu on Windows and WSL, or `~/Applications/PanCode.app` on macOS, and attempts to configure the background web service (Linux and WSL need a running systemd user session; pass `--no-gui` or `-NoGui` to skip both).
- **Supported bundles:** Linux x64 with glibc 2.28 or newer (WSL x64 included), Apple Silicon Macs, and Windows x64. On any other system, install with npm below.

<details>
<summary><strong>npm, building from source, and HPC login nodes</strong></summary>

With Node.js `>=24.7.0 <26 || >=26.15.1` (Node 24.7 or newer, excluding Node 26.0.0 through 26.15.0) already installed:

```bash
npm install -g @panmorphic/pancode
```

After updating an npm installation, run `pancode upgrade --post-install` to refresh installed components and extension permissions.

From source, build the v0.9.21 release:

```bash
git clone --branch v0.9.21 https://github.com/panmorphic/pancode.git
cd pancode
corepack enable pnpm
pnpm run install:local
export PATH="$HOME/.local/bin:$PATH"
hash -r
"$HOME/.local/bin/pancode" --version
command -v pancode
```

The installer supports x64 Linux with glibc 2.28 or newer, including HPC login nodes. [HPC clusters](docs/guide/hpc-clusters.md) covers proxies, mirrors, and air-gapped sites, and [Installation and lifecycle](docs/guide/installation-and-lifecycle.md) covers upgrade, rollback, reset, and uninstall.

</details>

> [!IMPORTANT]
> **Pre-1.0 and platform limits.** Commands and settings can change between minor releases. Native Windows has no local OS sandbox, so local native workers stay off unless you opt in. Apple Silicon macOS builds ship in each release, but this version was not live-verified on a Mac before release; use `/report` if something breaks there.

## Your first task

Start PanCode in a repository. On first launch it detects local model servers, environment API keys, stored logins, subscriptions, and installed vendor CLIs on this machine, or you can import a lab setup file with `pancode configure --import <path-or-https-url>`.

```bash
cd /path/to/your/project
pancode
```

Start with a read-only question:

> Explain how this repository builds and runs its tests. Do not change files.

Then ask for one bounded change with an explicit finish line:

> The test in tests/test_solver.py fails. Make the smallest fix, run the tests, show me the diff, and tell me anything you could not verify.

After the turn completes, inspect every claim directly:

- `/views` (<kbd>Alt</kbd>+<kbd>5</kbd>) inspects stored tool outputs, diffs, and sealed run records; <kbd>Alt</kbd>+<kbd>H</kbd> shows the full `TurnEnd` record and <kbd>Alt</kbd>+<kbd>F</kbd> opens any unanswered questions and autonomous decisions.
- `/usage` shows session spend, token counts, and subscription quota windows.
- `/rewind` previews and restores workspace files from the snapshot taken before the turn.

The same workflow runs headless in scripts and CI with `pancode run`:

```bash
pancode run --read-only "Summarize this repository and how to run its tests."
pancode run --verify "pytest tests/test_solver.py" --fail-on-verify --output-format json \
  "Fix the failing test in tests/test_solver.py with the smallest change."
```

> [!TIP]
> Type `/tour` for a four-card walkthrough, or ask `Show me around PanCode` inside any session to explore features interactively ([Show me around](docs/guide/show-me-around.md)).

## The PanCode window

The window is a terminal made for PanCode. Open **PanCode** from your app launcher, the Start Menu, or `~/Applications/PanCode.app`. It starts Panos in your home folder, and <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>T</kbd> opens a tab in the project you choose. PanCode runs in it as in any other terminal, and the window adds what a terminal does not have:

| You want to | In the window |
| --- | --- |
| See every session you have open | The sidebar (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>B</kbd>) lists your tabs by folder under **Projects**. **Needs you** at its top names the sessions that wait for you or failed. |
| Keep one topic together across projects | Switch the sidebar to **Threads**. A thread is a topic you name, such as "Rate limiting". Drag a tab onto it, or start a session in it with `+`. |
| Look at a file while you write | **Files** at the bottom of the sidebar follows the tab you are in. Click a file to read it beside the chat. Right-click it for **Mention in the prompt** or **Open in my editor**. |
| Find something that was said | <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F</kbd> searches this conversation, open tabs, threads, past conversations and the file names of the project. `/find` does the same in any terminal, without the open tabs. |
| Start somewhere else | <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>T</kbd>, `+ Tab` at the top or `+ New` in the sidebar offers the folder of this tab, home, a recent project, a path you type, or another computer you have set up. |
| Work side by side | <kbd>Alt</kbd>+<kbd>~</kbd> opens a quick shell beside the session, and <kbd>Alt</kbd>+<kbd>I</kbd> manages tabs and panes. |
| Reuse or take back a request | Each of your messages sits in a frame with its number and time. Click `copy`, `rewind` or `fork` on the frame. |
| Read a long reply | Replies appear at an even pace instead of in bursts, and scrolling glides. |

The installer brings the window to Linux x64 with glibc 2.28 or newer, Windows x64, WSL x64, and Apple Silicon Macs. On a Mac, 0.9.21 keeps the window of 0.9.20. Its sidebar has **Projects** but no **Threads** and no **Files**, it has no window search and no gliding scroll, and <kbd>Cmd</kbd>+<kbd>T</kbd> opens a tab in your home folder at once. `/find`, the frames and the even pace work there.

Guide: [The PanCode window, panes and files](docs/guide/panes-and-files.md) · [Window shortcuts](docs/guide/keyboard-and-terminals.md#pancode-window-shortcuts).

## How PanCode works

```mermaid
flowchart TB
  subgraph sg_surfaces ["Surfaces"]
    S1["PanCode Window and Terminal"]
    S2["Desktop Web and Phone"]
    S3["Headless CI pancode run"]
    S4["ACP Editors"]
  end
  subgraph sg_control ["Panos and Session Control"]
    C1["Layered Routes and Route Sets"]
    C2["Context, Codemap, PanWiki, and Memory"]
  end
  subgraph sg_safety ["Safety and Containment"]
    G1["OS Sandbox and Egress Proxy"]
    G2["Safety Judge and Metered Guard"]
    G3["Strict-Only Project Trust"]
  end
  subgraph sg_exec ["Execution"]
    E1["Built-in and MCP Tools"]
    E2["Local and SSH Worker Fleets"]
    E3["Playbooks, Councils, Arena, and Climb"]
    E4["External ACP and CLI Agents"]
  end
  subgraph sg_verify ["Verification and Evidence"]
    V1["CallFact Settlement"]
    V2["Declared Checks and Second Look"]
    V3["Sealed Run Records and Doubt Line"]
  end
  sg_surfaces --> sg_control
  sg_control --> sg_safety
  sg_safety --> sg_exec
  sg_exec --> sg_verify
  sg_verify -.->|"settled state and doubt line"| sg_control
```

| Subsystem | What you can do with it | Guide |
| --- | --- | --- |
| **Route** | Map chat, worker roles, memory, compaction, and the safety judge across local servers, routers, cloud APIs, and subscriptions, and switch mid-session. | [Configuration and connections](docs/guide/configuration-and-connections.md#routes) |
| **Delegate** | Run bounded workers, review gates, councils, and playbooks on this machine or verified SSH hosts, with direct write-root edits or isolated task worktrees and crash resumption. | [Fleet dispatch](docs/guide/fleet-dispatch.md) |
| **Contain** | Keep main shell commands and native workers inside an OS sandbox with a default-deny egress proxy, safety judge, metered-call guard, and strict-only project trust. | [Sandbox and safety](docs/guide/sandbox-and-safety.md) |
| **Verify** | Settle every turn against real tool and check records, enforce `.pancode/quality.yaml`, surface standing doubts and unverified changes, and send self-written worker tests for a second look. | [Quality policy](docs/guide/quality-policy.md) |
| **Remember** | Navigate code with `code_nav`, build source-grounded PanWiki pages, carry verified repository lessons and PanStore artifacts across sessions, and transfer a session's task bank with the `context-handoff` skill and `/memory seed`. | [Proactive memory](docs/guide/proactive-memory.md) · [PanStore](docs/guide/panstore.md) |

## Capabilities

### Model routing across any provider

Use local servers, routers, cloud APIs, or subscriptions under one tool loop and safety policy.

- Switch models mid-session with `/model` (<kbd>Alt</kbd>+<kbd>M</kbd>) or swap named route sets.
- Configure ordered fallback chains and subscription quota budgeting across roles.

Guide: [Configuration and connections](docs/guide/configuration-and-connections.md#routes).

### Panos, worker fleets, and SSH hosts

Delegate multi-step work to bounded workers locally or over SSH.

- Run built-in agents, playbooks, and custom recipes in batches, pipelines, or councils.
- Isolate edits in task worktrees (`pancode fleet land`) with remote runs surviving disconnects.

Guide: [Fleet dispatch](docs/guide/fleet-dispatch.md).

### Verification and quality policy

Settle every turn against real tool and check records before calling work finished.

- Reject partial proofs so one passing test file never masks a failing suite.
- Enforce per-path rules in `.pancode/quality.yaml` alongside custom verifiers and validation checks.

Guide: [Quality policy](docs/guide/quality-policy.md).

### Sandbox, safety, and data control

Contain shell commands and native workers while keeping control of your data.

- Enforce an OS sandbox, default-deny proxy, safety judge, and strict trust (`/trust`).
- Run locally with no account and no usage data sent by default.

Guide: [Sandbox and safety](docs/guide/sandbox-and-safety.md).

### Interfaces, window, web workspace, and ACP

Work in any terminal, in [the PanCode window](#the-pancode-window), in a browser, in CI, or from an ACP editor.

- Follow a worker in a tab of its own in the window, or open a session in the alpha web workspace (`pancode gui` or `/web`).
- Run headless in CI with `pancode run`, and interoperate with external agents over ACP.

Guide: [Panes and files](docs/guide/panes-and-files.md) · [Desktop app](docs/guide/gui.md).

### Context, memory, data analytics, and PanStore

Give Panos durable project knowledge and handle data artifacts cleanly.

- Navigate code, build source-grounded wiki pages, and carry lessons across sessions with `/remember`.
- Inspect structured data files and keep versioned datasets outside Git with PanStore.

Guide: [Proactive memory](docs/guide/proactive-memory.md).

## Arena and Climb

Evaluate models, rules, and optimizations on your own repository in isolated copies without touching your checkout.

<table>
  <tr>
    <td width="50%" valign="top"><img src="https://raw.githubusercontent.com/panmorphic/pancode/main/site/assets/city/arena.webp" alt="Finished blind-vote Arena showing the winning candidate, revealed model names, and merge branch" width="100%" /><br />
      <strong>Blind-vote Arena (<code>/arena</code>).</strong> Run 2 to 4 models on one task in isolated copies, vote blind on anonymized diffs A through D, then reveal who built which and track repository standings.</td>
    <td width="50%" valign="top"><img src="https://raw.githubusercontent.com/panmorphic/pancode/main/site/assets/city/climb.webp" alt="Finished Climb showing rounds played, kept round, gate, and merge branch" width="100%" /><br />
      <strong>Gated metric Climb (<code>/climb</code>).</strong> Optimize one declared JSON metric round by round using paired repeated trials, optional <code>--gate</code> correctness checks, and an optional end-of-run <code>--holdout</code> check that reports generalization without deciding the winner.</td>
  </tr>
</table>

Commit your work and `.pancode/verifiers.yaml` checks first; for shell runs on pay-per-token models, set `safety.meteredCalls: allow` in user settings before starting.

```bash
# Blind-vote 2 models on a refactor with a mandatory correctness gate
pancode arena "Simplify summary() in stats.py without changing outputs" \
  --coder openai/gpt-5.5 --coder anthropic/claude-opus-5-6 --gate correct
pancode arena vote <id> A && pancode arena standings
# Ablation test: measure whether a handbook section, rule file, or skill helps
pancode arena "Add a --json flag to export" --without PANCODE.md#tests --gate tests --max-cost-usd 10
# Iterative metric optimization with a mandatory gate and an unseen holdout check
pancode climb "Reduce wall time of summary() in stats.py" \
  --check bench --metric wall_ms --direction min --rounds 5 \
  --gate correct --holdout bench_holdout --max-time 30m
pancode climb resume <id> --hint "Try precomputing the bucket index once per batch"
```

Winners land on reviewable branches (`pancode/arena/<id>/<round>` and `pancode/climb/<id>`). With `/arena resume` or `/climb resume`, crash continuation resumes an interrupted round without repeating finished coders, whereas resuming after a cancel, a limit, or `--hint` restarts the round from scratch. See [Arena and climb](docs/guide/arena-and-climb.md).

## PanHub

PanHub's bundled catalog lists **48 packages** (**35 skills**, **12 plugins**, and **1 extension**) across **6 domains**, none active until installed: **42 bundled packages** install offline, and **6 verified Panmorphic packages** (`plugin:keepindex`, `plugin:pancite`, `plugin:panclip`, `plugin:pantldr`, `plugin:panwrite`, `plugin:zulipchat`) fetch from GitHub on install. Index refreshes carry dual **Ed25519 + ML-DSA-65** signatures, and packages pin full-tree SHA-256 checksums.

Each install shows one review card covering package contents and only the applicable optional permission lines (`program`, `servers`, `network`, `model`, `credentials`). Bundled Node MCP servers need no extra approval, and text-only skills request no optional capabilities. Unapproved lines stay off until granted later with `pancode hub allow <ref> <lines>`.

| Domain | Packages | Highlights |
| --- | --- | --- |
| **Developer tools** | 22 (19 skills, 2 plugins, 1 extension) | `plugin:ts-simplify`, `plugin:panclip`, `extension:local-status`, plus skills including `tdd`, `code-review`, `fix-issue`, `ast-grep`, `harden`, `skill-authoring`, and `branch-closeout`. |
| **Planning, teamwork and learning** | 12 (12 skills) | `plan-interview`, `sprint-plan`, `design-council`, `context-handoff`, `architecture`, `tech-spec`, `socratic-tutor`, and `team-lead`. |
| **Science and data** | 4 (4 plugins) | `plugin:data-analytics`, `plugin:hpc` (modules, Spack, MPI-IO, Darshan MCP server), `plugin:science-data` (catalogs, HDF5/NetCDF/Parquet, PanStore), `plugin:life-science`. |
| **Documents and knowledge** | 4 (2 skills, 2 plugins) | `plugin:keepindex`, `plugin:pantldr`, `skill:deep-research`, and `skill:report-writing`. |
| **Papers, citations and writing** | 4 (1 skill, 3 plugins) | `plugin:literature`, `plugin:pancite` (bibliography and retraction verification), `plugin:panwrite`, and `skill:arxiv-literature`. |
| **Communications** | 2 (1 skill, 1 plugin) | `plugin:zulipchat` and `skill:panvoice`. |

```bash
pancode hub search tables
pancode hub install plugin:hpc --project
pancode hub install plugin:data-analytics --project
pancode hub allow plugin:data-analytics servers,network
# Use the same package sources in Claude Code or Codex (Codex command from a PanCode source checkout)
claude plugin marketplace add panmorphic/pancode && claude plugin install hpc@pancode
codex mcp add hpc -- node "$PWD/hub/packs/plugins/hpc/server.mjs"
```

See [Hub catalog](hub/README.md) and [PanHub guide](docs/guide/panhub.md).

## Documentation

| You want to | Start here |
| --- | --- |
| Get oriented across every guide | [Documentation map](docs/README.md) · [Show me around](docs/guide/show-me-around.md) · [Glossary](docs/guide/glossary.md) |
| Install, upgrade, roll back, or troubleshoot | [Installation and lifecycle](docs/guide/installation-and-lifecycle.md) · [Doctor](docs/guide/doctor.md) · [Troubleshooting](docs/guide/troubleshooting.md) |
| Connect models, sign in, and configure routes | [Configuration and connections](docs/guide/configuration-and-connections.md) · [Configuration reference](docs/guide/configuration-reference.md) · [Environment variables](docs/guide/environment-variables.md) |
| Look up commands, shortcuts, window panes, or desktop app | [Commands and modes](docs/guide/commands-and-modes.md) · [Panes and files](docs/guide/panes-and-files.md) · [Desktop app](docs/guide/gui.md) · [Keyboard and terminals](docs/guide/keyboard-and-terminals.md) |
| Dispatch workers, playbooks, councils, or SSH hosts | [Fleet dispatch](docs/guide/fleet-dispatch.md) · [Built-in agents](docs/guide/built-in-agents.md) · [Arena and climb](docs/guide/arena-and-climb.md) |
| Define quality policies and script CI runs | [Quality policy](docs/guide/quality-policy.md) · [Exit codes and output](docs/guide/exit-codes-and-output.md) · [Tool usage](docs/guide/tool-usage.md) |
| Understand sandbox, safety judge, and information flow | [Sandbox and safety](docs/guide/sandbox-and-safety.md) · [Safety model](docs/architecture/safety-model.md) · [Information flow](docs/guide/information-flow.md) |
| Work with memory, codemap, PanWiki, and semantic search | [Proactive memory](docs/guide/proactive-memory.md) · [Context engine](docs/architecture/context-engine.md#codemap-and-architecture-wiki) · [Project context](docs/architecture/project-context.md) · [Semantic context](docs/guide/semantic-context.md) |
| Run on HPC clusters, analyze tables, or manage artifacts | [HPC clusters](docs/guide/hpc-clusters.md) · [Data analytics](docs/guide/analytics.md) · [PanStore](docs/guide/panstore.md) · [Science plugins](docs/guide/panhub.md#science-plugins) |
| Install packages, author extensions, or connect ACP agents | [PanHub](docs/guide/panhub.md) · [Plugins](docs/guide/plugins.md) · [Harness extensions](docs/guide/harness-extensions.md) · [Extension API](docs/guide/sdk.md) · [Interoperability](docs/guide/interop.md) · [ACP](docs/architecture/acp.md) |
| Explore the internal architecture | [Architecture](docs/architecture/architecture.md) · [Telemetry](docs/architecture/telemetry.md) · [Worker dispatch mechanics](docs/architecture/worker-dispatch-mechanics.md) |

The same guides, with tutorials and research pages, are published on [pancode.dev](https://pancode.dev/docs.html), and PanCode searches them for you from inside a session.

## Contribute and get help

Questions are welcome as [issues](https://github.com/panmorphic/pancode/issues/new?template=question.yml). To ask a question or report a bug, run `/report` inside PanCode or `pancode report` in a shell: it fills in your version and setup, masks private details, and shows you the draft before anything is sent. Multiple issues can be drafted in one turn and reviewed or sent together with `/report send --all` or `pancode report send --all`.

[Issues](https://github.com/panmorphic/pancode/issues) · [Contributing and conduct](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [Security](CONTRIBUTING.md#reporting-a-vulnerability)

## License

PanCode is source-available under the Panmorphic License 1.0. In plain words:

- PanCode is free to use for individuals, for small organizations (fewer than 100 people and under 1,000,000 USD in yearly revenue), and for noncommercial research and teaching.
- Larger organizations need a commercial license. One person may evaluate PanCode for such an organization for up to 32 days.
- Nobody may sell PanCode or offer it as a paid hosted service. Using PanCode to produce your own work, paid work included, is not selling it.

This summary is not the license. The full terms are in [LICENSE](LICENSE).

## Author

PanCode is written and maintained by [Panmorphic](https://github.com/panmorphic). For a commercial license, write to `contact@pancode.dev`.

PanCode speaks [ACP](https://agentclientprotocol.com) and [MCP](https://modelcontextprotocol.io), and uses two [Pi libraries](https://github.com/earendil-works/pi): `pi-ai` for provider adapters and `pi-tui` for terminal rendering. See [NOTICE](NOTICE) and [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) for dependency and component notices.

Copyright 2026 Panmorphic.

<div align="center">
  <a href="https://pancode.dev">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/panmorphic/pancode/main/assets/brand/pancode-mark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/panmorphic/pancode/main/assets/brand/pancode-mark-light.svg" />
      <img alt="PanCode" src="https://raw.githubusercontent.com/panmorphic/pancode/main/assets/brand/pancode-mark.svg" width="40" />
    </picture>
  </a>
</div>
