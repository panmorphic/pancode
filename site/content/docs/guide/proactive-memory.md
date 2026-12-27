# Memory and lessons

Teach PanCode your project: the handbook, what you tell it, and what it learns by itself.

## Three places for what should last

| Where | What belongs there | Who writes it |
| --- | --- | --- |
| `PANCODE.md` in the project | How to build and test, rules, decisions that hold for everyone | You. It is read at the start of every session |
| What you tell PanCode with `/remember` | A preference, a fact about your machine, a command | You, in one line |
| Lessons | What PanCode found out while it worked, such as a flag a command needs | PanCode, with proof |

When a rule must always apply, write it into `PANCODE.md`. Memory is offered to the model when it seems to fit; it is no guarantee.

## The project handbook

```text
/init
```

PanCode reads the repository and writes a first `PANCODE.md`. Correct it like any other file and commit it. Short is better: every session pays for each line. If the file exists already, it is kept, and `pancode context init --propose` writes a draft next to it. When the project has changed, this command finds rules that no longer fit the files, without a model:

```sh
pancode context init --verify
```

## Tell it something

```text
/remember Use uv, not pip, in this project.
/forget <entry>
/forget undo
```

`/remember` says what it stored and for how wide a circle. `--for <duration>` makes it end by itself. `/forget` removes an entry that `/memory` shows, `/forget undo` brings back the last one, and `/forget --purge` deletes it for good.

## What it learns by itself

Suppose a test command fails, Panos adds a missing option, and the command works. PanCode keeps that as a note, tied to the command that succeeded. A note alone is not trusted yet. It becomes a lesson when two other sessions confirm it, or when you approve it.

Before a lesson is used, PanCode checks once per session whether its command still exists and whether the text it quotes is still in the file. If not, it stays silent. A lesson appears when it matters, for example right after the same command has failed.

## See and correct it

`/memory` shows what the current task remembers, the lessons this session can reach, and those that wait for you. In the **Review** tab, `a` approves one and `x`, pressed twice, rejects it. From a shell:

```sh
pancode memory list
pancode memory approve <memoryId>
pancode memory reject <memoryId>
```

Look at this list when Panos keeps doing something odd. An old lesson may be the reason.

## Choose the model, or turn it off

Memory is on by default. Some of its work asks a model in the background: by default your chat model. It is simple work, so a small or a local model is enough:

```sh
pancode routes set memory <connection>/<model>
```

| You want | Set |
| --- | --- |
| No memory at all | `context.memory.enabled: false` |
| Lessons, but no model calls in the background | `surfaces.lessons`, `surfaces.correct` and `surfaces.bank` to `rules` |
| Notes only from the working agent | `surfaces.lessons: agent` |
| Lessons from sessions you have closed | `surfaces.history: on` |
| A different share for background work | `sideShare` |

The keys stand under `context.memory`, and `/settings` has them under **Context and memory**. On a connection that bills per token, automatic memory work is held to a share of the main work. `/usage` shows it as `memory steps`.

`surfaces.history` is off by default. When it is on, PanCode reads sessions you close from then on, while it is idle. It never reads older ones, runs from scripts, or sessions under an [information-flow rule](/docs/guide/information-flow.html).

## Limits

- Memory stays on this machine. The handbook is the part you can share, through Git.
- What the memory model reads goes to that model's provider. Choose a local one if that matters.
- PanCode can hold a wrong lesson.
- For one session without memory's influence, turn it off and start with `/new`.

To find something in old sessions, code and notes by meaning, see [Semantic context](/docs/guide/semantic-context.html).
