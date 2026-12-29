# Prompt compilation

PanCode builds each system prompt from fragment files and from facts about the session, such as its tools, autonomy level and project. This page says how to see a prompt, what it contains, what makes it change, and how to edit a fragment. Tool schemas, the tool contract and prompt templates are in [Prompt envelope and tools](prompt-envelope-and-tools.md).

The compiler is `src/domains/prompts/compiler.ts`; the project's parts come from `src/domains/prompts/extension.ts`.

## See the system prompt of a run

```bash
pancode run --dry-run "task"                        # each unit of the prompt with source, bytes and tokens
pancode run --dry-run --show-system-prompt "task"   # the whole text too
```

Neither calls a model nor starts a session. In a running session, `/reload prompts` reads the fragment files again.

## Three prompts: attended, headless and worker

| Prompt | Who gets it |
| --- | --- |
| Attended | The terminal, the GUI and ACP sessions |
| Headless | `pancode run` without `--agent` |
| Worker | Every dispatched worker, also `pancode run --agent` and playbook steps |

A fragment or a line that teaches a tool is left out when the session cannot reach that tool.

## Prompt profile v2 and v1

`prompts.profile` chooses the text: `v2` (default) or `v1`. A change applies from the next turn. The sections come in this order:

| # | `v2` section | Content |
| --- | --- | --- |
| 1 | identity | Who Panos is, how he investigates and how he writes |
| 2 | operating-contract | How to work: scope, evidence, changes, refusals. A headless run also gets its finishing rules, and the shape of the final report. |
| 3 | harness | One line per mechanism the session can reach: finding code, skills, `verify`, `tasks`, `dispatch`, `monitor`, `job`, `decide`, recall, docs |
| 4 | delegation | When `dispatch` is reachable; with SSH hosts also how to pick one |
| 5 | tool-contract | The tools attached directly and those behind the gateway |
| 6 | safety | What runs, what asks and what is refused at this autonomy level and sandbox |
| 7 | operator | Attended only: how to work with the person |
| 8 | retrieval-hints, project-context | The project's handbooks and declared check ids |
| 9 | runtime | Provider, model, route sources, context window, thinking, where PanCode's docs and settings are, [notes for the model](#notes-for-one-model), reply language |
| 10 | [dynamic sections](#dynamic-sections) | Workspace, home map, fleet, catalogs, rules, operator profile |
| 11 | memory | Approved memories |

`v1` has separate `skills` and `harness-awareness` sections instead of `harness` and `operator`, and puts safety before the tool contract.

On a context window below 48,000 tokens, `v2` drops the examples in the tool list and gives only names in the catalogs.

## Notes for one model

A short note is added to the runtime section when the model id matches, on any connection that can call tools (`src/domains/prompts/model-guidance.ts`):

| Model id | Fragment |
| --- | --- |
| `claude-opus-5-6` | `model.claude-opus-5-6` |
| `claude-fable-5-2` | `model.claude-fable-5-2` |
| Other Claude 5.5 models | `model.anthropic-5-5` |
| `qwen4...` | `model.qwen4` |
| Any Claude opus, sonnet or haiku on the `copilot-sdk` runtime | also `model.copilot-claude` |

`chat.replyLanguage` adds a line naming the language for replies. Code, commands, file names and quoted output stay as they are, and workers do not get it.

## Headless main prompt

A headless prompt leaves out everything about an operator and adds:

- the finishing rules of `operating.contract-headless`: restate the task as clauses, look for tests that cover them, and match each clause to evidence before reporting;
- the report form: the first line says done, partly done or not done;
- the statement that a call needing approval is denied, because nobody can answer.

The tool list leaves out `arrange`, `artifact`, `pancode_docs`, `pancode_hub`, `credential_present`, `evidence`, `job`, `tasks` and `terminal`, unless one is attached directly. The model can still find them with `gateway(op="find")`.

## Worker prompt

A worker's prompt has these parts in order: worker identity, operating contract with the assigned-task contract, steering (when something can steer it), its tool list, safety with its permit, the read-only rule (when it is read-only), the recipe's text with bound skills, then project rules for its paths and the operator profile. The task, the handbook and the briefing are separate messages ([Worker context](worker-context.md)).

The safety part also says what happens to a call that needs approval:

| `onPermission` | What the worker is told |
| --- | --- |
| `escalate` | The call waits for the operator, for a limited time |
| `deny` | The call is denied |
| `fail` | The call fails and ends the run |

A worker that inherited yolo gets `safety.yolo-worker` and no such line.

## Dynamic sections

These are read once per session and kept, so the prompt stays the same from turn to turn:

| Id | Content |
| --- | --- |
| `context.workspace-root` | Absolute root, OS account, host name, the project's Python |
| home map | What is in your home directory, when `context.homeMap.enabled` is on ([Project context](project-context.md)) |
| `context.fleet` | SSH hosts, when `fleet.hosts` is set and `dispatch` is attached |
| `context.pancode-repo-awareness` | In PanCode's own source tree: that it is, and which tree the running build came from |
| `context.catalogs` | Installed skills, agents and playbooks and your MCP servers, at most 60 of each |
| `context.project-rules` | Rules in `.pancode/rules` without a path condition |
| `context.operator-profile` | Your operator profile |

`--no-context-files` (`-nc`) leaves out the handbooks, and `--no-skills` the skills.

## What rides in the message instead of the system prompt

Text that changes often is added to your message as a `<system-reminder>`, so that the cached prompt stays valid:

- the local date, time and zone, at every turn, and again when the date changes during one;
- the turn's scope, such as answer only or read-only;
- path-scoped rules for files the conversation touches;
- memories approved or withdrawn since the prompt was built, as `# Memory update`;
- suggested skills and tools, and skills named with `--skill`;
- the session context below.

A change of autonomy level is appended as a policy message and does not rebuild the prompt.

### Session context

The first message of a session carries a `<session-context>` block: git branch and state, the last commit, the last recorded session in this directory, a missing bash or git, `Rigor: high`, and the project's validation contract. It is repeated only when a compaction removed it.

## When the prompt is compiled again

The same bytes are reused until one of these changes: connection or model, autonomy at a new session, attached tools or standing tool limits, `prompts.profile`, `chat.replyLanguage`, the context window, a handbook, rule, setting or plugin, or the fleet hosts. A finished compaction or a session switch renews the memories. A resumed session restores the memory text it had.

- Each distinct prompt is journaled as `prompt.compiled` with section sizes and hashes, never the text. A change also adds a `promptRecompiled` entry to the session.
- A change re-bills everything after it, conversation included. The cost is shown by `pancode telemetry cache <session>` ([Context engine](context-engine.md#breaks-and-the-cache-report)).
- On providers that take a separate cache mark, the part that is the same for all projects on this machine is cached by itself (`pinnedPrefix`).

## Write or edit a prompt fragment

Fragments are Markdown files under `src/domains/prompts/fragments/`, read at run time from the installed package, so an edit needs `/reload prompts` or a new process, not a build.

```markdown
---
id: operating.example
version: 1
description: What this fragment is for
requires: [dispatch]
surfaces: [attended, headless]
when: { autonomy: yolo }
---

- {verify} This row is kept only when `verify` is reachable.
```

- `id` has at least two parts of lower-case letters, digits and hyphens, joined by dots, and is unique. `version` is `1`. `description` is required.
- `requires` names tools, `surfaces` takes `attended`, `headless` and `worker`, and `when` takes `sandbox: active|absent` and `autonomy: default|yolo|yolo-unconfined`. All conditions must hold.
- A `{name}` marker at the start of a list item keeps or drops the item; inside text it keeps or drops the sentence. The name is a tool, a surface, `sandbox` or `terminal`.
- An unknown name, a duplicate id or bad frontmatter fails the whole load. After a failed reload the old text stays; after a failed start the chat reports `prompt compile failed; using fallback identity`.
- A new fragment appears only when the compiler picks its id.
- `PROMPT_BUDGET_CHARS` in `compiler.ts` holds the size limits a test enforces for `v2`.

Three groups never enter a system prompt: `identity.docs-routing` and `identity.settings-routing` come with tool results, `identity.voice-register` with voice messages, and `wiki.*` are the tasks of the wiki writer.

## PanCode's own repository

In PanCode's source tree the first turn loads the skills `pancode-dev` and `pancode-test`, unless skills are off or the turn is answer only.
