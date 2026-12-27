# Save and resume work

Resume conversations, manage context, and prepare a handoff.

## Come back tomorrow

PanCode saves every session while you work. There is nothing to save by hand.

```sh
cd my-project
pancode --continue
```

That opens the last session of this folder. `pancode --resume` shows a list to choose from, and inside PanCode `/resume` does the same. When you leave, PanCode prints the exact line that brings this session back.

Give a session a name before you leave it, so that you find it among the others:

```text
/rename parser two-digit years
```

`/resume parser two-digit years` then opens it. A half-typed message is still in the input box.

## Go back, or try a second way

| You want to | Use | What it changes |
| --- | --- | --- |
| Take back edits | `/rewind` | Files. The conversation stays |
| Continue from an earlier message | `/tree` | The conversation. Files stay |
| Keep this session and try something else | `/fork` | Makes a new session from the answer you pick |
| Start clean on the same project | `/new` | Opens an empty session. The old one stays in `/resume` |

`/rewind` and `/tree` do not move together. When you go back to before an edit in the conversation, use `/rewind` too if you also want the old files.

## When the conversation gets long

A model can hold only so much text. The footer shows how full it is, and `/context` shows what takes the space. When it gets near the limit, PanCode makes room by itself: first it sets old tool results aside, which Panos can fetch again, and if that is not enough it replaces older messages with a summary. Your saved session keeps the full text.

A summary can lose a detail. When something must survive, say so before the limit is near:

```text
/context compact Keep the objective, the decisions, the changed files, the test results and the remaining work.
```

| Setting | Default | Meaning |
| --- | --- | --- |
| `context.compaction.auto` | `true` | Make room automatically |
| `context.compaction.threshold` | `0.8` | How full the model may get first |
| `context.compaction.maxTokens` | `400000` | An upper limit for models with a very large window |

A lower `maxTokens` keeps each request smaller, which costs less on a connection that bills per token. `pancode --max-context-tokens <N>` sets a limit for one session.

Decisions that must hold for weeks belong in the project's handbook, `PANCODE.md`, or in [memory](/docs/guide/proactive-memory.html), not in a conversation.

## Move the work to a fresh session

A long session can carry old mistakes along. `/handoff` starts a new one with the state of the work and a goal you name:

```text
/handoff Finish the parser: only the error messages are left.
```

Read what it carries over. It is written by a model, so correct a wrong statement before you let the new session work from it.

## From the shell

| Command | Use it to |
| --- | --- |
| `pancode session list` | See the sessions that are open now |
| `pancode session history` | See the saved sessions of this folder |
| `pancode session show <id> --transcript` | Read one without opening it |
| `pancode session export <id> --format md` | Write one to a file |
| `pancode session remove <id>` | Delete one. It asks first |

A session can be open in one process at a time. If a terminal died with a session open, `pancode session list --stale` shows it.

## Keep a session running after you disconnect

On Linux with [herdr](/docs/guide/panes-and-files.html) installed, start PanCode with `pancode --persist`. When your connection drops, the work goes on. `pancode session reattach <id>` brings the full terminal back.

## Limits

- Resuming restores the conversation. It does not restart commands and workers that ended with the last visit; the next start names what was lost.
- Sessions live on this machine, in PanCode's state directory. They are not synchronized anywhere.
- An export contains what you and the tools wrote. Read it before you share it.

[Keep a long coding task on track](/tutorials/keep-long-coding-tasks-on-track.html) applies this to a task of several days.
