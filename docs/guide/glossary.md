# Glossary

What PanCode's words mean, grouped by subject. The page linked in a row explains the thing itself.

## Session, connection, route and model words

| Term | Meaning |
| --- | --- |
| Session | One saved conversation in a project. You can resume it. Its file is the session ledger, one JSON line per entry ([Session lifecycle](../architecture/session-lifecycle.md)). |
| Turn | One message of yours and everything PanCode does until it answers. |
| Connection | Saved access to a provider account or a model server, under `connections` ([Connections](configuration-and-connections.md#configure-connections)). |
| Runtime | The adapter a connection uses. Only runtimes of kind `http` can run the main chat; `sdk`, `subprocess` and `acp` runtimes run workers ([Built-in runtimes](configuration-and-connections.md#built-in-runtimes)). |
| Runtime tier | `cloud`, `subscription`, `local-native` or `protocol`. A `local-native` runtime counts as free; a `protocol` one, such as LiteLLM, does not. |
| Route | Where a role sends its requests: `connection[/model][:thinking]`, `acp:<peer>`, `main` or `off`, or a list tried in order ([Routes](configuration-and-connections.md#routes)). |
| Chat route | `routes.main`, the model you talk to. |
| Route set, Setup | A named table of routes you switch to in one step, `pancode routes use <set>`. |
| Provenance (of a route) | The setting that won: call, session, team, thread, project, user or default. |
| Model tier | How much guidance a model needs: `small`, `standard` or `frontier`. `models.<id>.tier` sets it ([Model tiers](configuration-and-connections.md#model-tiers)). |
| Model profile | What PanCode knows about a model: abilities, window, thinking ([Model catalog](../architecture/model-catalog.md)). |
| Attach | Joining a running session from another terminal, `/attach` ([Panes and files](panes-and-files.md)). |
| Agent mail | Messages and tasks between sessions through the `agents` tool ([Agent mail](tool-usage.md#agents-one-hop-cross-session-agent-mail)). |
| Answers file | Answers to the author's questions prepared for a headless run, `pancode run --answers` ([Script the author](commands-and-modes.md#script-the-author-with---answers)). |

## Safety words: autonomy, sandbox, judge, snapshot

More in [Sandbox and safety](sandbox-and-safety.md).

| Term | Meaning |
| --- | --- |
| Autonomy level | `default` or `yolo`. `default` asks you what the judge cannot decide. `yolo` shows no approval cards and refuses such a call instead. |
| Contained, unconfined yolo | Contained yolo, the standard, keeps the sandbox and the judge. Unconfined yolo runs everything except the yolo floor and your own rules. |
| Yolo floor | The few actions no level allows, such as wiping `/`, system trees, a disk, or your home, or changing PanCode's own state. |
| Sandbox, contained | The operating system's wall around shell commands. A command in it writes only to the project, scratch folders and a cache of its own, and sees no credentials. |
| Safety judge | The model that compares a risky call with what you asked for, and allows it, refuses it or passes it to you. |
| Approval card | The question you answer for one call. |
| Snapshot | A private Git copy of your files, taken before the first change of a turn and before each destructive call. `/rewind` restores it. |
| Trust | Your approval of the exact content of a project's settings, hooks, safety rules, extensions or plugins ([Project trust](commands-and-modes.md#project-trust)). |
| `noWritePaths` | Paths that may be read and not written, such as other agents' folders. |

## Fleet words: worker, dispatch, run, playbook

More in [Fleet dispatch](fleet-dispatch.md).

| Term | Meaning |
| --- | --- |
| Fleet | The machines PanCode may place work on: this one and the SSH hosts you configured. |
| Worker | A separate agent process that does one task. |
| Agent, recipe | A role a worker plays: its instructions, tools and result format. Recipe is the word for it in code ([Built-in agents](built-in-agents.md)). |
| Capability class | The most an agent may do: `read-only`, `verification`, `artifact-write`, `workspace-edit`, `orchestration` or `internal`. |
| Dispatch | Giving a task to a worker, by the `dispatch` tool, `/run` or `pancode run --agent`. |
| Assignment, run, attempt | An assignment is the task. A run is one execution of it. A retry is a new attempt with its own run. |
| Batch | Detached runs tracked together. |
| Topology | How several workers are arranged, such as `parallel`, `sequential`, `pipeline`, `review`, `compete` or `council`. |
| Worktree | A second checkout on its own branch, where a worker changes files without touching yours. |
| Gate | A check a change must pass to be kept. |
| Playbook | A saved workflow of several steps, `pancode fleet run <playbook>`. |
| Peer, delegate | Another coding agent, such as Claude Code or Codex, that PanCode gives work to ([Interoperability](interop.md)). |
| Arena | 2 to 4 models do one task and you pick without knowing which is which ([Arena and climb](arena-and-climb.md)). |
| Climb | Rounds that improve one number and keep only real gains. |
| Sweep | Many result folders of one experiment, each checked by the same command ([Verifier catalog](tool-usage.md#project-verifier-catalog)). |
| `◇` and `◆` | Who started a run: you, or the model. |

## Evidence words: run record, sealed, grounded, reviewed

More in [Evidence and memory](../architecture/evidence-and-memory.md).

| Term | Meaning |
| --- | --- |
| Run record | What a finished run did, changed, cost and checked. |
| Sealed | The record's hash is intact, so nobody changed it afterwards. It says nothing about the quality of the work. |
| Grounded | PanCode saw a check run and pass. |
| Independently reviewed | A different agent than the author checked the result and recorded a verdict. |
| Inferred | The worker says it checked, and PanCode saw nothing run. |
| Unverified | Sealed, and no check was seen. |
| Compromised | The seal is broken, a check or review failed, or the records contradict each other. |
| Check, verifier | A command in `.pancode/verifiers.yaml` that decides whether work is right. |
| Not measured | No price is known. It never means free. |

## Ledgers and boards

| Term | Meaning |
| --- | --- |
| Session ledger | The entries of one session. |
| Run ledger | `runs.json` in the state folder, the list of dispatched runs. |
| Agent ledger | The board concurrent workers write claims, findings and messages to. |
| Task board | The goals and tasks of the session; saved as the task ledger. |
| Dispatch board | The live list of runs. |
| Board | The page with a project's views and facts ([Board views](../architecture/board-views.md)). |
| Context ledger | How the model's context window is spent, `/context`. |

## Context words: compaction, working set, eviction, recall

More in [Context continuity](context-continuity.md) and [Working set](../architecture/context-working-set.md).

| Term | Meaning |
| --- | --- |
| Compaction | Replacing an old part of the conversation with a summary. |
| Operator notes | What you asked PanCode to keep ("remember", "keep in mind"), carried through every compaction. |
| Working set | The part of the session the model gets with the next request. |
| Eviction, marker | A long tool result is replaced by a one-line marker in the working set. The session keeps the full text. |
| Recall | Bringing an evicted result back, `/context recall <ref>`. |
| Handbook | `PANCODE.md`, the project's own instructions, which you write. |
| Memory | Notes PanCode keeps between sessions ([Proactive memory](proactive-memory.md)). |

## Package words: skill, plugin, extension, hub

| Term | Meaning |
| --- | --- |
| Skill | Instructions in a `SKILL.md` that the agent loads when a task needs them ([Extensions and sharing](extensions-and-sharing.md)). |
| Prompt template | A saved prompt you start as a slash command. |
| Component | Any one skill, agent, prompt template or playbook. |
| Plugin | A package of components without code of its own ([Plugins](plugins.md)). |
| Extension | A package of code that runs in its own process after you review what it may do ([Extensions](harness-extensions.md)). |
| Pairing | An extension that serves one plugin and may answer its prompts. |
| Hub | The catalog of packages, `/hub` and `pancode hub` ([Hub](panhub.md)). |
| Extension API | What an extension imports as `pancode/sdk/...` ([Extension API](sdk.md)). |
| Store | A place outside the project folder for data and results ([PanStore](panstore.md)). |
| Source pack | `dist/assets/source.pack`, PanCode's own source inside the package. `read` and `code_nav` open the files in it; `grep`, `find` and `bash` do not. |

## System One words

More in [System One](system-one.md).

| Term | Meaning |
| --- | --- |
| System One | An optional, experimental fast model for small decisions, off until `routes.decide` is set. |
| Decision point | A place that asks it: the `consult` tool, the judge screen or steering triage. |
| Readout | What its number means. `categorical` is a label without a probability. |
| Laya | One engine that serves it on your own machine. |
