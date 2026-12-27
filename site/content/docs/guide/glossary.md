# Glossary

Plain-language meanings of the words PanCode uses, from target to worktree.

## The words in one story

You open a **session** in your project and talk to **Panos**. Panos thinks with the model on your **main route**, reached over a **connection**. A command Panos runs stays in the **sandbox**; the **safety judge** looks at one that must leave it.

For a separate piece of work Panos starts a **worker**, which changes files in its own **worktree**. You read the result, take the change over, and the **run record** keeps what happened.

## Sessions and models

| Term | What it means |
| --- | --- |
| Panos | The agent you talk to in PanCode. Workers do separate tasks for it. |
| Session | One conversation with PanCode in a project. It is saved, so you can resume it later. See [Commands and shortcuts](/docs/guide/commands-and-modes.html). |
| Connection | A place PanCode sends prompts to: a provider account or a local model server, with its default model. See [Connect a model](/docs/guide/configuration-and-connections.html). |
| Route | Which connection and model does one job, such as `main` for your conversation or `judge` for safety checks. `pancode routes` lists them all. |
| Route set, or Setup | A saved table of routes under a name, such as one for work and one for your own servers. `/routes use <name>` changes to it. See [Switch model setups during a session](/tutorials/switch-models-with-route-sets.html). |
| Compaction | Shortening a long conversation into a summary so it fits the model's context window. See [Save and resume work](/docs/guide/context-continuity.html). |
| Handoff | A new session that starts with a brief of the old one, made with `/handoff <goal>`. |
| Handbook | `PANCODE.md` at the repository root: the project's name, conventions and rules, written by you and kept in Git. |
| Memory | What PanCode keeps from your work, such as your requirements and what failed, so that it can remind the agent later. A lesson is one such note for later sessions. See [Memory and lessons](/docs/guide/proactive-memory.html). |
| Doctor | `pancode doctor`, a read-only check of your install, connections and sandbox. See [Check your installation](/docs/guide/doctor.html). |

## Safety

| Term | What it means |
| --- | --- |
| Autonomy level | How much PanCode may do without you. `default` asks you when the safety judge cannot decide. `yolo` does not stop for approval, and refuses such a call instead. See [Sandbox and safety](/docs/guide/sandbox-and-safety.html). |
| Sandbox | A wall around shell commands: they write only to the project and scratch folders, and known credentials are hidden. `pancode doctor` warns when your machine has none. See [Sandbox and safety](/docs/guide/sandbox-and-safety.html). |
| Contained | Running inside the sandbox. At `default` most contained work runs without asking. |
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
| Playbook | A fixed order of steps for several workers, such as build and then review. `pancode playbook list` shows them. |
| Poll, council | Ways to ask several models one question. In a poll each answers once and PanCode counts; a council also discusses. See [Ask several agents with a poll or council](/tutorials/ask-several-agents-at-once.html). |
| Arena | One task given to several models, each in its own copy of the project. You vote without knowing who did what. See [Arena and climb](/docs/guide/arena-and-climb.html). |
| Climb | Rounds that improve one measured number and keep a change only when the gain is real. |
| Peer | Another coding agent, such as Claude Code, Codex or OpenCode, that PanCode hands a task to. See [Other agents, editors and MCP servers](/docs/guide/interop.html). |
| MCP server | A program or web service that offers tools to Panos through the Model Context Protocol. See [Other agents, editors and MCP servers](/docs/guide/interop.html). |
| Board | The panel that shows tables, figures and checks of the session. `Alt+4` or `/board` opens it. |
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
