# Memory and lessons

PanCode remembers three things: what you tell it to remember, what happens in the current task (the task bank), and lessons from earlier sessions of the same repository. Memory is on by default. `/memory` shows it, `pancode memory` manages the stored records, and `context.memory.enabled: false` turns all of it off. Record format, identity and selection rules are in [Evidence and memory](../architecture/evidence-and-memory.md); the code is in `src/domains/memory/`.

## Which memory command to use

| Task | Use |
| --- | --- |
| See lessons, this task's bank, review candidates, forgotten records and diagnostics | `/memory` (tabs Lessons, This task, Review, Forgotten, Diagnostics) |
| Remember or forget something | `/remember <text>`, `/forget <text>`, or say it (below) |
| Propose a bank entry as a lasting lesson | `/memory`, select a row, then `p` for this repository or `g` for all projects |
| List, approve, reject or forget records | `pancode memory list`, `pancode memory approve <id>`, `pancode memory reject <id>`, `pancode memory forget <id>` with `--reason <text>` |
| Undo a forget, or see past decisions | `pancode memory undo <decisionId>`, `pancode memory log` |
| Tidy the store | `pancode memory consolidate` |
| Take over the task memory of the newest handoff | `/memory seed` |
| Choose the memory model, or stop its calls | `pancode routes set memory <connection/model>` or `routes.memory: off` |
| See what memory cost | `/usage`, `pancode usage report` |

The full command list is in [Memory CLI](../architecture/evidence-and-memory.md#memory-cli).

## Turn memory off

Set `context.memory.enabled: false`, or use `/settings`, **Context and memory**, **Proactive memory**. This stops observation, model calls, reminders, the `# Memory` prompt section and handoff offers, also for workers. `memory_note` then answers `memory_note: note writing is off for this session` and `memory_recall` answers `memory_recall: memory is off`. The session is marked, so later history reviews read nothing past that point.

`routes.memory: off` stops only the model calls; rules, reminders and stored lessons keep working. Background memory stays on your session's active connection, or a connection marked `yours` or `no-retention`, until you route `routes.memory` elsewhere.

## Tell PanCode what to remember

Type the statement, and it is stored as approved. Only text you type is read, never tool output, model text or inlined files.

| You type | Effect |
| --- | --- |
| `# <statement>` alone on one line | Remember |
| `remember that ...`, `remember: ...`, or `remember <a statement>` | Remember |
| `don't forget ...`, `from now on ...` | Remember |
| `forget that ...`, `forget about ...` | Forget |

The phrase must start a sentence that is not a question. When it is the whole message, no model turn starts, and `pancode run` exits 0 when it was stored and 1 when it was refused. A statement that asks for a reply in the same sentence, as in `remember the port is 8080 and answer only: noted`, is stored and then answered.

The words in the statement pick its scope:

| Scope | Words | Where it is kept |
| --- | --- | --- |
| Session | `for now`, `in this session`, `temporarily`, `for this task` | In the session file, until the session ends |
| Project | `in this repo`, `in this project`, or no scope words | `<dataDir>/memory/records.json`, for this repository. Outside a repository it is refused; say `everywhere`. |
| Global | `everywhere`, `globally`, `in all my projects`, `for all my projects`, `across my projects` | The same file, for every project |

A memory model may move a statement without scope words to another scope and tells you when it does. It never moves a scope you named.

| Command | Effect |
| --- | --- |
| `/remember [--for <duration>] <text>` | Remember, optionally only for a time |
| `/remember scope session\|project\|global [capture-id]` | Move the latest statement to another scope |
| `/remember undo [capture-id]` | Undo the latest statement |
| `/forget [--purge] <text>` | Forget the best match. Undo within 30 days; `--purge` deletes at once. |
| `/forget undo [decisionId]` | Undo the last forget |

Statements over 400 characters and statements that look like they hold a credential are refused. Store a provider key with `pancode auth login <connection>`, and tell PanCode only the name of the variable for other secrets.

## Notes, lessons and claims

A **note** is unverified: `memory_recall` finds it, but it does not enter the prompt. A **lesson** is a note that was promoted, and lessons reach the prompt and the reminders. Both are stored as claims, so two sessions that find the same thing share one record.

| Claim | Evidence |
| --- | --- |
| Command | That command succeeded in the session, run from the workspace root |
| Fix | A command failed, then the same command with a bare option added or removed succeeded, and nothing in the workspace changed in between |
| Source | A quoted piece of a repository file the session read |

Notes come from three writers:

- **`memory_note`**, a tool of the main agent: `note` (at most 480 characters) with optional `command` or `path` (not both) and `applies_when`. With `path`, the note must quote text from the read in backticks. A note without either is only found by `memory_recall`. Workers do not have the tool.
- **Rule capture** of fix pairs, without a model.
- **The idle lesson step** (below).

A session under [information-flow](information-flow.md) restrictions writes no notes. Notes with secrets are refused.

### Lessons from completed tasks

With `context.memory.surfaces.lessons: side` (the default), PanCode reviews a task once the session is idle, after a fix pair or after the agent declared the work done with a passed check. It runs at most once per operator turn. The host keeps commands that receipts prove, whatever the model says: one simple invocation that runs a repository file, and which either failed first and then worked, or passes only options the session read in that file. `echo`, `ls` and other commands that cannot fail prove nothing, nor do pipes, `;` or `||`.

A task whose review did not happen, for example in a headless run, waits in `<stateDir>/memory/history-review.json` for the next attended session in that repository. At most 256 wait.

### Memory promotion: when a note becomes a lesson

PanCode promotes a note by itself when sessions prove it, and you promote one with `pancode memory approve <id>`. A command or fix note becomes a lesson of its repository after two other sessions demonstrated its current wording and none contradicted it. For a plain command note, a session that had already been shown the note does not count. Everything else waits for `pancode memory approve <id>`:

- global, runtime and agent scope, and procedural entries;
- notes with only a source quote or no evidence;
- a note about a command for which another approved or rejected lesson exists;
- a note that was both confirmed and contradicted.

PanCode never reverses your approval or rejection. A lesson it approved itself returns to the notes when a session contradicts it or when five sessions in a row were shown it without using it, and is removed 180 days after it was last verified.

### Consolidate the store

PanCode tidies the store while an attended session is idle, and `pancode memory consolidate` does it at once, without a model. It:

- merges records of the same claim;
- drops notes nobody decided on 30 days after they were last seen, records past their own expiry, and automatic notes without evidence;
- checks each lesson of this repository and returns dead ones to the notes ([delivery checks](#delivery-checks)).

Records you approved or rejected are left alone unless you gave them an expiry, and every removal can be undone for 30 days. `--distill` also asks a model to propose shorter combined lessons for review. The store holds at most 500 records; when it is full, notes make room, never lessons or records you decided on.

## What reaches the model and when

| Channel | When | Content |
| --- | --- | --- |
| `# Memory` section of the system prompt | Chosen for the turn, then kept until a compaction or a session switch | At most 5 approved records within 400 tokens; what you stated comes first |
| `# Memory update` in the turn | A record was approved, changed or withdrawn meanwhile | The change |
| Lesson beside an action | A command fails, a file the lesson names is touched, verification finds no check, or the task concerns it | One `Memory: [id] (...)` line, at most once per session |
| Repeated-failure note | The same call fails a second time | One line on that tool result |
| Task reminder | At a tool-batch boundary or the next prompt | A `Memory:` block from the memory model |
| Restoration | After a compaction | The task bank, marked unverified |
| `memory_recall` | The model asks | Notes, lessons and task entries; 8 results by default, at most 20 |

All of it is advice and never grants permission.

## Offer a lesson beside the action it concerns

`context.memory.surfaces.delivery` picks the channels for lessons:

| Value | Delivers |
| --- | --- |
| `off` | Nothing; `memory_recall` still works |
| `section` | The `# Memory` section |
| `decision` (default) | The section, and a lesson beside a failed command, a touched file, a missing check or the turn's task |
| `broadcast` | Also every pending lesson at the session's first workspace change |

A lesson is left out once its recommended command has already succeeded in the session.

### Delivery checks

When a session first loads a lesson, PanCode checks that it can still be true. It holds a lesson back when its program no longer exists, a file it quotes is gone, the quoted text is no longer in the file, or it names a path outside the repository.

- A lesson you approved keeps its approval: `Memory: withheld an operator-approved lesson for this session (<id>); it <reason>.`
- Any other returns to the notes: `Memory: returned a repository lesson to the notes (<id>); it <reason>.`

## The task bank: memory of the current task

The task bank holds this session's facts and failed attempts: up to 20 knowledge entries (requirements, paths, environment) and 30 procedural entries (attempts and outcomes), each at most 1,200 characters, plus one private status text. Ids look like `tm-k-1`, `tm-p-1` and `tm-s-1`. When a class is full, the entry untouched longest goes. When a session is parked or a headless run ends, its bank is saved in `<stateDir>/memory/banks/<sessionId>.json` (the newest 64), and only resuming that session brings it back. An entry that a memory-model reminder cited is proposed as an unapproved note.

Failures are recorded by rules, without a model. A model step runs in the background and never delays a turn:

| Trigger | Condition | Switch |
| --- | --- | --- |
| Interval | `context.memory.cadenceToolCalls` tools since the last step (10), once context may soon be reduced | `surfaces.bank: model` |
| Error streak | Two tool errors in a row, unless you asked for repeats | `surfaces.correct: model` |
| Loop | The loop guard reports a loop | `surfaces.correct: model` |

Only one step runs at a time. Its reminder comes at the next tool batch or prompt. It is dropped when it is malformed, over 500 characters or three lines, repeats an earlier one, names a file that does not exist, or, for an interval step, cites no bank entry. After two timeouts in a row the model steps stop until the session changes. `pancode run` starts no such step, because no later turn would read it.

### Post-compaction restoration

After a compaction, PanCode puts the task bank back into the context once, without a model. The message starts `Memory: remembered execution context (unverified; current instructions take precedence).` Entries the summary already states are left out, and it takes at most `context.memory.maxOutputTokens`.

### Handoff continuity

The `context-handoff` skill from [PanHub](panhub.md) writes `.pancode/handoffs/handoff-YYYY-MM-DD[-slug].md` with a redacted snapshot of the bank's knowledge and procedural entries. When you resume another session, PanCode offers `/memory seed` if the newest handoff file holds such a snapshot. `pancode memory promote --from-handoff <path>` turns entries into proposals.

## Look back: lessons from closed sessions

With `context.memory.surfaces.history: on` (default `off`), PanCode reviews closed sessions of the same repository while you are idle and proposes lessons. It reads only sessions that you started in the terminal or over ACP while Look back was on, that you closed, and that had no information-flow restriction and no memory-off marker. Headless, agent-launched and older sessions are skipped from their `meta.json`, without opening the transcript.

## Reuse repeated tool results and search them

With `context.memory.surfaces.observe: on` (default `off`), a compaction request replaces repeated identical `read`, `grep`, `find`, `bash` and `verify` results with one-line stubs, and `memory_recall` also searches tool calls since the last checkpoint. Neither calls a model.

## Repository working scratchpad

The `scratchpad` tool gives Panos a per-repository notebook that is not durable memory and never counts as evidence. It works only in a Git repository that is not a shallow clone, and is stored in `<stateDir>/memory/scratchpad/<repoKey>.json`: at most 64 entries of 512 characters, kept 30 days by default and 90 at most. Secrets are refused. Manage it with `pancode memory scratchpad list|export|clear`; clearing everything needs `--yes`.

## Claims and hypotheses that reach memory

When the task or a touched file concerns a check whose recorded result is contested or superseded, the agent gets a short note with both sides, once per session. `pancode memory propose --from-claim <prefix>` turns a claim into an unapproved lesson. When a later run of the same check disagrees, memory records citing the claim leave the prompt until you approve them again. See the [claims ledger](../architecture/evidence-and-memory.md#claims-ledger).

## Settings

All keys are under `context.memory` and apply from the next turn. A change of `lessons` that adds `memory_note` needs a new session.

| Key | Default | Effect |
| --- | --- | --- |
| `enabled` | `true` | All of memory |
| `sideShare` | `0.15` | On pay-per-token routes, the share of the main output that automatic memory calls may use, after three free calls. `0`: no limit. |
| `cadenceToolCalls` | `10` | Tools between interval steps; at least 2 |
| `trajectorySteps` | `8` | Recent tool steps the memory model sees |
| `maxOutputTokens` | `2000` | Output of a step and size of a reminder or restoration |
| `timeoutMs` | `60000` | Time limit of a step |

### Memory surfaces

| Key under `surfaces` | Default | Values |
| --- | --- | --- |
| `lessons` | `side` | `off`; `rules`: fix pairs only; `agent`: also `memory_note`; `side`: also the idle lesson step |
| `delivery` | `decision` | `off`, `section`, `decision`, `broadcast` ([above](#offer-a-lesson-beside-the-action-it-concerns)) |
| `correct` | `model` | `rules`: repeated-failure note only; `model`: also a step after an error streak or loop |
| `bank` | `model` | `rules`: failures and your statements only; `model`: also interval steps |
| `history` | `off` | `on`: [Look back](#look-back-lessons-from-closed-sessions) |
| `observe` | `off` | `on`: [stub and search tool results](#reuse-repeated-tool-results-and-search-them) |

## Choose the memory model and its cost

Memory calls use `routes.memory`, then `routes.side`, then the computed default. They never use `main` unless the list names it. A small local model is enough. Check the choice with `pancode routes --why memory`.

```yaml
routes:
  memory:
    - local-small/qwen3.5-4b
    - main
```

A step is skipped before any request leaves when its route has no room, and the next trigger decides again. `/memory` shows the newest skip with its reason:

| Reason | Meaning |
| --- | --- |
| `endpoint_busy` | The server has no free slot |
| `cost_ceiling` | The step would pass `safety.limits.sessionCostUsd` |
| `metered_approval` | The connection is metered and `safety.meteredCalls` has not allowed it |
| `side_share` | Over `context.memory.sideShare` |
| `quota_window`, `quota_retry`, `quota_unknown` | The subscription is near its limit, asked to retry later, or has no current reading |
| `time_budget` | The measured speed does not fit `timeoutMs` |
| `information_flow_blocked` | Restricted context may not go to that model |
| `llm_timeout_backoff` | Two steps in a row timed out |

Each decision is journaled as `memory.step_decided` without any text ([Telemetry](../architecture/telemetry.md#journals)). If most steps read `timeout`, raise `timeoutMs` or pick a faster model.

## Memory in workers

Dispatched workers do not keep a task bank and do not see the parent's. They may receive approved lessons in their prompt; see [prompt injection rules](../architecture/evidence-and-memory.md#prompt-injection-rules).
