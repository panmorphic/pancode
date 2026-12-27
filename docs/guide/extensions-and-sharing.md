# Prompts, skills, and share archives

Write a prompt once as a Markdown file and call it as a slash command. Write a procedure once as a skill and the model follows it when the task fits. A share archive carries both, with agents, playbooks, extensions and some settings, to another machine.

| I want to | Do |
| --- | --- |
| Reuse a prompt as `/bugfix` | Write `.pancode/prompts/bugfix.md`, or `<configDir>/prompts/bugfix.md` for all projects |
| Teach a procedure | Write `.pancode/skills/<name>/SKILL.md`, or `<configDir>/skills/<name>/SKILL.md` |
| Use the skills and prompts of Claude Code, Codex, Copilot or OpenCode | [Adopt them](#trust-and-compatibility-roots); they are listed but do not run before that |
| Move my setup to another machine | [`pancode archive`](#share-archives) |
| Install a finished package, or publish one | [Hub](panhub.md), [Authoring plugins](authoring-plugins.md) |

`<configDir>` is shown by `pancode paths`. After you change a file in a running session, use `/reload hub`.

## Where prompts and skills are found, and which one wins

When two files have the same name, the one with the higher rank is used:

| Rank | Prompts | Skills |
| --- | --- | --- |
| 9 | | `pancode-dev` and `pancode-test`, shipped with PanCode |
| 10 | Enabled plugins | Enabled plugins |
| 20 | `~/.claude/commands`, `~/.codex/prompts`, `~/.config/opencode/command` | `skills` in `~/.claude`, `~/.codex`, `~/.config/opencode`, `~/.copilot`, `~/.agents` |
| 30 | `<configDir>/prompts` | `<configDir>/skills` |
| 40 | `.claude/commands`, `.codex/prompts`, `.opencode/command` | `skills` in `.claude`, `.codex`, `.opencode`, `.github`, `.agents` |
| 50 | `.pancode/prompts` | `.pancode/skills` |
| 60 | | `--skill <path>` |

Trust comes before rank: ranks 20 and 40 belong to other agents, are never trusted there, and so never replace a PanCode file. Variables such as `CLAUDE_CONFIG_DIR` and `CODEX_HOME` move those folders; `PANCODE_INTEROP_HOME=none` hides the ones in your home.

- A skill reached through a symlink that leaves its project or home is skipped: `a skill root may not leave its scope through a symlink`. Symlinks inside a prompt folder are ignored.
- `pancode hub inventory` lists every skill that loads with source and trust, `--all` also the others.
- Inside PanCode's own repository the first turn loads `pancode-dev` and `pancode-test` by itself. Everywhere else load them with `/skill`.

## Prompt templates: write your own slash command

To write a slash command, write a prompt file. Its path under the prompt folder without `.md` is the command, with `:` for each folder: `prompts/bugfix.md` is `/bugfix`, `prompts/lab/start.md` is `/lab:start`. A file named like a built-in command is ignored.

```md
---
description: Focused bug-fix prompt
argument-hint: "<file> <symptom>"
---

Investigate $1 for this symptom: $2
```

`/bugfix src/parser.ts "empty input crashes"` sends the filled text. `/hub prompts` lists prompts.

| Placeholder | Becomes |
| --- | --- |
| `$1`, `$2` | One argument; quotes keep words together |
| `$@` | All arguments |
| `$ARGUMENTS` | The text after the command, unchanged |
| `${1:-default}`, `${@:-default}` | The argument, or the default when it is missing |
| `${@:2}`, `${@:2:3}` | Arguments from the second on; three from the second on |

| Frontmatter field | Meaning |
| --- | --- |
| `description`, `argument-hint` | Shown in the command list. Without a description the first line is used |
| `allowed-tools`, `delegated-tools` | [Tool limits](#prompt-template-tool-ceilings) of the turn and of its workers |
| `budget` | [Tool calls and output](#prompt-template-turn-budget) the turn may use |
| `turnPolicy` | [One step per turn](#one-step-per-turn) |
| `variants` | [Another text per model size](#variants-per-model-tier) |
| `display-only: true` | [Shown to you, not sent](#display-only-templates) |

A template with a mistake in `budget` or `turnPolicy`, or with a package path that does not exist, still shows and answers `prompt template /<name> cannot run: <reason>`. A template of a plugin that changed on disk asks for `/reload hub`. When a plugin declares `resource` components, their paths are added to the prompt.

### Prompt template tool ceilings

`allowed-tools` limits the tools of the turn, `delegated-tools` those of the workers it starts. Both take a YAML list or a comma-separated text, and `*` works as in `mcp_radius__*`.

- They only narrow. `--allow-tools`, `--deny-tools` and `--delegate-tools` of the session still apply.
- Without `delegated-tools`, `allowed-tools` also limits the workers.
- `finish` stays available as long as the list names a tool.
- A worker whose recipe needs a tool outside the limit is refused; the message names the agents that fit.
- To let a worker without `bash` count its words, add `count` to `delegated-tools`.

### Prompt template turn budget

```yaml
budget:
  toolCalls: 40
  observationBytes: 131072
```

`toolCalls` replaces `safety.limits.chatToolCallsPerTurn` (default 60) and `observationBytes` replaces `safety.limits.observationBytesPerTurn` (default 196608) for the turn. A template can always lower them. It can raise them only up to `safety.limits.templateToolCallsPerTurnMax` and `safety.limits.templateObservationBytesPerTurnMax`; both are unset, so by default it cannot. A project's settings can lower these two, not raise them.

With `templateToolCallsPerTurnMax: 120`, `toolCalls: 100` gives 100 calls and `toolCalls: 200` gives 120. The refusal names the limit that applied. Use at least one key; `toolCalls` starts at 1, `observationBytes` at 1024. Workers do not inherit the budget.

### One step per turn

`turnPolicy` makes a long procedure run one step in each turn. A tool, usually from an extension, hands out the steps:

```yaml
allowed-tools: [read, write, edit, extension_desk__next_step]
turnPolicy:
  mode: step
  stepTool: extension_desk__next_step
  when: [small, uncached]
```

- After `stepTool` has succeeded once, other tools still run. A second call to it is refused, and from then on every tool until the turn ends. Write the prompt so that the model ends with a short summary of the state instead.
- At autonomy `yolo` PanCode starts the next step by itself, at most 3 times after one prompt of yours. Otherwise you start it.
- The step tool ends the procedure with `pipelineDone: true` in its result. How the procedure ended is the `stepPipeline` field of `run_end` in a headless run.
- `when` limits the policy to models of tier `small`, `standard` or `frontier`, or to connections that do not cache prompts (`uncached`). Without it the policy always applies.
- `stepTool` must be in `allowed-tools` when that list exists.

On a `small` model or without prompt caching, each step after the first starts from the last summary, the template and the loaded skills instead of the whole conversation. A step that was cancelled, failed or left no summary keeps the full history.

### Variants per model tier

```yaml
variants:
  small: { file: ../variants/advance-small.txt }
  frontier: |
    Advance the desk one step and report the new state.
```

The text for the [tier](configuration-and-connections.md#model-tiers) of the chat model is used, then `standard`, then the main text. A file path is relative to the template and must stay inside the package, or inside the prompt folder. Give the file another ending than `.md`, or it becomes a command of its own. A file that cannot be read makes the template unavailable; an unknown tier is skipped with a warning.

### Display-only templates

`display-only: true` prints the template for you and sends nothing to the model. It shows the first fenced block, or the whole text without one. `pancode run /lab:help` prints it too and needs no model.

## Skills: teach the model a procedure

A skill is a folder with a `SKILL.md`, or a single `.md` file directly in a skills folder. It needs frontmatter with a `description`:

```md
---
name: hdf5-review
description: Review HDF5 and NetCDF output checks. Use when a writer or its validation changes.
allowed-tools: read grep
---

- Identify the expected dimensions and attributes.
- Ask for validation data when there is none.
```

```text
/skill hdf5-review review the output validation path
/skill off
```

`/skill` alone opens the installed skills. `/skill <name> <task>` makes the model load the skill first; `/skill off` ends its tool limits. `pancode run "/skill hdf5-review ..."` works the same. The model also loads a trusted skill by itself when it fits, unless the skill forbids that.

| Flag | Effect |
| --- | --- |
| `--skill <path>` | Load one `SKILL.md` or folder, repeatable, also with `--no-skills`. A path without a skill stops a headless run |
| `--no-skills` | Do not look for skills |

### Skill frontmatter fields

| Field | Meaning |
| --- | --- |
| `name` | At most 64 of `a-z`, `0-9`, `-`. Default is the folder name. A `:` is refused, because it marks skills served by an MCP server |
| `description` | Required, at most 1024 characters. The model chooses by it |
| `allowed-tools` | The tools this skill needs. Other tools are refused while it is loaded, except `finish`, `ask_user`, `tasks`, `context`, `gateway` and similar ones. At `yolo` the list is only advice |
| `disable-model-invocation: true` | Only you can load it, with `/skill` |
| `metadata.pancode-disallowed-tools` | Tools refused while it is loaded, at every autonomy level |
| `metadata.pancode-triggers` | Phrases separated by `;` that make it come up |
| `metadata.pancode-requires` | `skill:<name>` entries; a missing one gives a warning |
| `metadata.pancode-verified-at` | `YYYY-MM-DD`. `pancode hub validate` warns after more than 180 days |

Write tool names in lowercase: Claude Code reads `allowed-tools` as a permission, and `Bash` would grant it there. Unknown names give a warning; a list with no known name limits nothing. A skill never grants a tool. The full list of fields is in `hub/_authoring/templates/skill/README.md`.

A skill does not load when the description is missing, the frontmatter does not parse, or the file is over 1 MiB or not UTF-8 text. Over 50 KiB it loads and the model gets the first 50 KiB. `pancode hub validate <folder>` shows the problems.

### How the model reads skills

`context(scope="skills")` lists skills, with `query`, `limit` and `offset`. With `name` it loads one, and `include_tree: true` adds up to 50 file names of its folder. Loading runs no script. Each load is written to the session with name, file, checksum and who asked for it.

The model cannot write into skill folders ([what it may install](panhub.md#what-pancode-itself-may-install)). Let it write a skill elsewhere and copy it yourself, or turn it into a package with `pancode hub package <folder>` and install that. `pancode hub install` refuses a folder without `plugin.json`.

### Trust and compatibility roots

Prompts and skills in the folders of other agents are listed and never used from there, in your home as well as in a project. To use them:

1. Take them over with `pancode interop adopt <host>`, or `pancode hub import <path>` for a package ([Interoperability](interop.md)).
2. Set `integrations.hub.trustProjectImports: true`. It covers imported packages in both scopes and never the loose folders themselves.
3. For packages in a project, also approve the project with `pancode config trust plugins`.

The same holds for skills that `npx skills add` installs for another agent.

## Change Panos's tone, language or format

Write standing wishes, such as language, length or notation, into `<configDir>/PANCODE.md`. It is read in every main session before the project's handbooks; over 32 KiB it is refused, and `--no-context-files` leaves it out. For a style you need only sometimes, write a skill or install one, for example `skill:report-writing`. Neither can replace Panos's own voice or give permissions.

## Share archives

`pancode archive` moves your prompts, skills, agents and settings to another machine, as one JSON file:

```bash
pancode archive export --out project.pancode-share.json --project
pancode archive inspect project.pancode-share.json
pancode archive import project.pancode-share.json --dry-run
pancode archive import project.pancode-share.json
```

In a session, `/archive export <path>` and `/archive import <path> [--dry-run] [--force]` do the same for the project.

### What an archive contains

`--project` (default), `--user` or `--both` chooses the scope. Without one of the following flags everything goes in; with one, only what you name:

| Flag | Content |
| --- | --- |
| `--prompts`, `--skills`, `--agents`, `--playbooks` | The files in these folders |
| `--extensions` | Extensions without `state.json` and `.env` files |
| `--context` | `PANCODE.md`, `AGENTS.md`, `CODEX.md`, `GEMINI.md`, `CLAUDE.md` of the project |
| `--settings` | From your user settings, in every scope: `chat.modelPicker.cycleSet`, `chat.retry`, `fleet.concurrency`, `context.compaction`, `safety.autonomy`, `safety.limits.sessionCostUsd`, `interface` |
| `--all` | Everything above |

Connections and credentials never go in. Plugins do not either; install them from the hub again. A secret inside a prompt or skill folder does go in, `.env` files included, so look at `--dry-run` first.

### Import an archive

- Entries go to the scope they came from. `--user` or `--project` sends prompts, skills, agents, playbooks and extensions to one scope.
- Of the context files only `PANCODE.md` is written. The others give `<file> is not written by archive import; copy it by hand if needed`.
- A file or setting that differs is a conflict, and then nothing is written. `--force` overwrites, keeps a backup of files and prints its path.
- Each extension's permissions are printed, and it is installed like any other. A project extension still needs `pancode config trust extensions`.
- A target outside its folder or behind a symlink refuses the whole import.
- An archive from another major or minor version gives a warning.

Exit codes: 0 done, 1 error or conflict, 2 wrong flags. When the model runs an import through `bash`, you are asked at every autonomy level; without a person it is refused.
