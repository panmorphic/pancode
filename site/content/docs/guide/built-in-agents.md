# Built-in and custom agents

Which agent does what, and how to write your own in one Markdown file.

## Choose an agent

An agent is a short instruction file with a list of tools, a budget and a kind of result. The model comes from your routes, so the same agent can run on different models.

| Agent | Use it to | Edits files |
| --- | --- | --- |
| `coder` | Make a bounded change, a repair or a refactoring | Yes |
| `tester` | Add regression tests | Yes |
| `documenter` | Write documentation and examples from the source | Yes |
| `git-master` | Work with commits, branches, merges and pull requests | Yes |
| `architect` | Design a change and cut it into steps | Writes a plan |
| `reviewer` | Judge one change against what it should do | No |
| `debugger` | Find the cause of a failure | No |
| `verifier` | Run tests, lint and build, and report each | No |
| `wiki-writer`, `wiki-repair` | Write and repair pages of the project wiki | Yes |

```text
/run debugger The login test fails on every second run. Find the cause. Do not fix it.
```

From a shell, use `pancode run --agent debugger "<task>"`. `pancode agents` lists the agents of this project, yours included.

You do not have to choose. When you ask Panos for a review, a diagnosis or a test, it picks the agent. Helpers such as `scout`, `researcher` and `oracle` are for Panos alone; `pancode agents --all` shows them. `/oracle <question>` is your way to ask that one.

## Write your own

Put a Markdown file in `.pancode/agents/` for one project, or in the `agents` folder of your configuration directory for all of them. `pancode paths` prints that directory. The file name is the agent's name. This one is `.pancode/agents/api-review.md`:

```md
---
version: 1
name: API review
description: Checks a change to the public API against our rules.
tools:
  required: [read, artifact]
  optional: [grep, find, ls, git]
skills: []
audience: custom
category: quality
capabilityClass: artifact-write
latencyClass: balanced
projectContextTier: bounded
budget: {toolCalls: 20, synthesis: true}
resultContract: {kind: artifact-report}
tags: [review]
---

Check only files under src/api. Every exported function needs a doc comment,
an example and an entry in CHANGELOG.md. List what is missing with file and
line. Never edit files.
```

Every key is required. Then check the file and use it:

```sh
pancode agents validate
pancode run --agent api-review "Review the change on this branch."
```

`validate` prints each mistake with its file and field and exits 1. An agent with a mistake is not loaded.

## The fields that matter

| Field | What it decides |
| --- | --- |
| `description` | When Panos picks this agent. Say what it is for in one sentence |
| `tools` | What it can do. A tool that is not named is not there |
| `capabilityClass` | The most it may do: read, write an artifact, run checks or edit the workspace. The tools must fit into it |
| `budget.toolCalls` | How many calls it gets before it has to report |
| `resultContract` | What it must hand back |
| `latencyClass` | `fast`, `balanced` or `deep`: which group of your routes it uses |

Set the model for it in `/routes`, under its name, or for its whole group under `agents.fast`, `agents.balanced` or `agents.deep`.

## Good instructions are short

Say what to look at, what counts as a finding, and what it must not do. Leave out what the project's `PANCODE.md` says already. If the agent often runs out of calls, make the task smaller before you raise the budget.

## Limits

- An agent cannot give itself a permission. Its tools pass the same sandbox and the same judge.
- A file in your configuration directory may replace a shipped agent such as `coder`. A file in a project cannot, so a repository you clone does not change what `coder` does.
- An agent has no memory of its last run.

Ready agents also come in packs from [PanHub](/docs/guide/panhub.html). To send work to Claude Code, Codex and others, see [Other agents, editors and MCP servers](/docs/guide/interop.html).
