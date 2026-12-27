## Sessions and models

| Term | What it means |
| --- | --- |
| Session | One conversation with PanCode in a project. It is saved, so you can resume it later. See [Commands and shortcuts](/docs/guide/commands-and-modes.html). |
| Connection | A place PanCode sends prompts to: a provider account or a local model server, with its default model. See [Connect a model](/docs/guide/configuration-and-connections.html). |
| Setup | A named set of jobs and models from `routeSets` in `settings.yaml`. Open `/routes` to check which assignments it controls. |
| Chat route | The connection and model your main conversation uses right now. |
| Compaction | Shortening a long conversation into a summary so it fits the model's context window. See [Save and resume work](/docs/guide/context-continuity.html). |
| Handbook | `PANCODE.md` at the repository root: the project's name, conventions and rules, written by you and kept in Git. |
| Memory | Notes PanCode keeps while you work, such as your requirements and what failed, so it can remind the agent later. See [Memory and lessons](/docs/guide/proactive-memory.html). |
| Doctor | `pancode doctor`, a read-only check of your install, connections and sandbox. See [Check your installation](/docs/guide/doctor.html). |

## Safety

| Term | What it means |
| --- | --- |
| Autonomy level | How much PanCode may do without you: `default` can ask for approval. Contained `yolo` refuses ordinary calls that would need it. See [Sandbox and safety](/docs/guide/sandbox-and-safety.html). |
| Sandbox | On Linux and WSL 2, bubblewrap can restrict what shell commands read and write. Check `pancode doctor --verbose`. |
| Contained | A command that runs inside the sandbox. At `default` most contained work runs without asking. |
| Safety judge | A model that checks a risky call against what you asked for, before you are asked. It allows it, refuses it, or passes it to you. |
| Approval card | The question PanCode shows when a call needs your answer. One nobody answers is denied after a timeout. |
| Snapshot | A private copy of your files that PanCode takes before it changes them. `/rewind` restores one. |

## Workers and results

| Term | What it means |
| --- | --- |
| Worker | A separate agent that does one task for the main session, often on its own branch. See [Workers and fleets](/docs/guide/fleet-dispatch.html). |
| Fleet | The workers available to you and the routes they run on. |
| Dispatch | Handing a task to a worker, with `/run` in a session or `pancode run --agent` from a shell. |
| Worktree | A separate checkout of your repository on its own branch, where a worker can change files without touching yours. |
| Run record | The sealed record of a finished worker run: what it did, what it changed and which checks passed. `/views verify <runId>` checks it. |
| Check (verifier) | A test, build or benchmark the project declares, for example in `.pancode/verifiers.yaml`. |
| Peer | Another coding agent, such as Claude Code, Codex or OpenCode, that PanCode hands a task to. See [Other agents, editors and MCP servers](/docs/guide/interop.html). |
| MCP server | A program or web service that offers tools to Panos through the Model Context Protocol. See [Other agents, editors and MCP servers](/docs/guide/interop.html). |
| Store | A place outside your working tree for result files and datasets, shared by every checkout of the project. See [Keep results in PanStore](/docs/guide/panstore.html). |
| Sweep | A set of run directories for one experiment, each checked on its own. See [Require project checks](/docs/guide/quality-policy.html). |

## Packages

| Term | What it means |
| --- | --- |
| Skill | Written instructions for a procedure, in a `SKILL.md` file, that the agent loads when the task needs it. |
| Prompt template | A saved prompt you run as a slash command, such as `/release-notes`. |
| PanHub | The installable packs PanCode knows about, browsed with `pancode hub` or `/hub`. See [PanHub](/docs/guide/panhub.html). |
| Plugin | A package of skills, prompts, agents and playbooks that belong together. Installing one runs no code. See [PanHub](/docs/guide/panhub.html). |
| Extension | A package of code that changes PanCode itself. It runs in its own process, after you review what it may do. See [Write and install extensions](/docs/guide/harness-extensions.html). |
