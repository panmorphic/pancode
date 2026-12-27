# PanCode documentation map

Find your question on the left and read the page on the right. When a page and `src/` disagree, `src/` is right.

| Question | Page |
| --- | --- |
| How do I install, update, roll back or remove PanCode? | [Installation and lifecycle](guide/installation-and-lifecycle.md) |
| How do I install on a cluster without root or internet? | [HPC clusters](guide/hpc-clusters.md) |
| How do I connect a model, sign in, or route models to workers? What does each setting mean? | [Configuration and connections](guide/configuration-and-connections.md) |
| Which files hold configuration, which layer wins, what may a project set? | [Configuration reference](guide/configuration-reference.md) |
| Which environment variables does PanCode read? | [Environment variables](guide/environment-variables.md) |
| What does this message mean and how do I fix it? | [Troubleshooting](guide/troubleshooting.md) |
| What does `pancode doctor` check and repair? | [Doctor](guide/doctor.md) |
| Which `pancode` command, `pancode run` flag, slash command or key does this? | [Commands and modes](guide/commands-and-modes.md) |
| Why does a shortcut not reach PanCode in my terminal? | [Keyboard and terminals](guide/keyboard-and-terminals.md) |
| How do windows, panes, attach, the file viewer and the Board work? | [Panes and files](guide/panes-and-files.md) |
| How does the desktop app work? | [Desktop app](guide/gui.md) |
| How does PanCode show somebody around? | [Show me around](guide/show-me-around.md) |
| What does this PanCode word mean? | [Glossary](guide/glossary.md) |
| What do exit codes, stdout and JSON lines guarantee to a script? | [Exit codes and output](guide/exit-codes-and-output.md) |
| What does each built-in tool take and return? | [Tool usage](guide/tool-usage.md) |
| What may PanCode read, change or run, and when does it ask? | [Sandbox and safety](guide/sandbox-and-safety.md), details in [Safety model](architecture/safety-model.md) |
| Which data may go to which destination? | [Information flow](guide/information-flow.md) |
| Which checks must pass before work counts as done? | [Quality policy](guide/quality-policy.md) |
| How do I hand work to agents, playbooks or other hosts? | [Fleet dispatch](guide/fleet-dispatch.md), agents in [Built-in agents](guide/built-in-agents.md) |
| How do several models compete on one task, or improve one number? | [Arena and climb](guide/arena-and-climb.md) |
| How do I make a subscription quota last? | [Seat stretch](guide/seat-stretch.md) |
| How do Claude Code, Codex and OpenCode work with PanCode? | [Interoperability](guide/interop.md) |
| How does an editor drive PanCode over ACP? | [ACP](architecture/acp.md) |
| What does PanCode remember, and how do I change it? | [Proactive memory](guide/proactive-memory.md), storage in [Evidence and memory](architecture/evidence-and-memory.md) |
| How do I resume, compact or hand off a session? | [Context continuity](guide/context-continuity.md), files in [Session lifecycle](architecture/session-lifecycle.md) |
| How do I search code and documents by meaning? | [Semantic context](guide/semantic-context.md) |
| How do I set up a decision model, the judge or triage? | [System One](guide/system-one.md), contract in [System One architecture](architecture/system-one.md) |
| How do I write prompts and skills, or move them to another machine? | [Extensions and sharing](guide/extensions-and-sharing.md) |
| How do I find, install or publish a package? | [Hub](guide/panhub.md), design in [Hub architecture](architecture/panhub.md) |
| Plugin or extension, and how do I write one? | [Plugins](guide/plugins.md), [Authoring plugins](guide/authoring-plugins.md), [Extensions](guide/harness-extensions.md), [Extension API](guide/sdk.md) |
| How do I analyse tables? | [Analytics](guide/analytics.md) |
| How do I keep datasets and results with their origin? | [PanStore](guide/panstore.md) |
| How is the source laid out, and what may import what? | [Architecture](architecture/architecture.md), [Components](architecture/components.md), [Pi boundary](architecture/pi-boundary.md) |
| Where does PanCode write each file, and in which format? | [Artifact placement](architecture/artifact-placement.md), [Artifact versions](architecture/artifact-versions.md) |
| How is the context window filled, folded and compacted? | [Context engine](architecture/context-engine.md), [Working set](architecture/context-working-set.md) |
| How does PanCode learn a project: codemap, wiki, handbook? | [Project context](architecture/project-context.md) |
| How are the system prompt and the tool list built? | [Prompt compilation](architecture/prompt-compilation.md), [Prompt envelope and tools](architecture/prompt-envelope-and-tools.md) |
| When does a provider's prompt cache hit? | [Provider cache matrix](architecture/provider-cache-matrix.md) |
| What does PanCode know about a model, and how do I add a provider? | [Model catalog](architecture/model-catalog.md), [Provider adapter cookbook](architecture/provider-adapter-cookbook.md) |
| How does dispatch admit, start, watch and retry a worker? | [Worker dispatch mechanics](architecture/worker-dispatch-mechanics.md), [Worker context](architecture/worker-context.md), [Typed intent](architecture/dispatch-typed-intent.md), [Domain boundaries](architecture/dispatch-architecture-rationale.md), [Capacity and scheduling](architecture/capacity-and-scheduling.md) |
| What is recorded about runs and cost, and where can I see it? | [Telemetry](architecture/telemetry.md), `/views` in [Observability](architecture/observability.md) |
| Which hooks run around turns and tools? | [Middleware and components](architecture/middleware-and-components.md) |
| How is the terminal screen drawn and started? | [TUI design](architecture/tui-design.md), [Boot](architecture/tui-boot-performance.md), [Board views](architecture/board-views.md) |
| Which clock and timestamp format does code use? | [Time conventions](architecture/time-conventions.md) |

## How pancode_docs finds these pages

`pancode_docs` ([docs-engine.ts](../src/tools/context/docs-engine.ts)) searches every `.md` file under `docs/`, plus `README.md` and `CHANGELOG.md`, in the installed package, never in the project you work in. It returns sections with a `file` path and `read.args`; pass `read.args` to `read` unchanged. A hand-made path starts at the package root: `docs/guide/doctor.md` is not a path in the workspace. A new page is searchable without registration; add its row to the table above.
