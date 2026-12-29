# Save and resume work: context and compaction

A long session outgrows the model's context window. PanCode first removes tool results that a later one replaced: an earlier read of the same lines, a read of a file edited since, a command that ran again. When that is not enough, it replaces older history with a summary. A result that is only old is removed by itself only if the context still fills up to the trigger. Removed results can be recalled, and the session file keeps everything. Room made this way also gives the running turn a fresh allowance for tool output (`safety.limits.observationBytesPerTurn`). `/context` shows how full the window is; the triggers and numbers are in [Context engine](../architecture/context-engine.md#threshold-and-ceiling-compaction).

## Resume a session or move the work

| Task | Use |
| --- | --- |
| Continue an earlier session | `/resume`, or `pancode --resume` |
| Start fresh with this session's state and a goal | `/handoff <goal>` |
| Try another direction from here | `/fork` |
| Write a handoff file for someone else | the `context-handoff` skill from [PanHub](panhub.md), which writes to `.pancode/handoffs/` |

Sessions, forks and handoffs are described in [Session lifecycle](../architecture/session-lifecycle.md).

## Choosing a reduction

| Action | When to use it |
| --- | --- |
| Automatic compaction | Nothing to do. It runs at 80% of the window, or at 400,000 tokens. |
| `/compact [instructions]`, `/context compact [instructions]` | You want a summary now, or want to say what it must keep. Not while a turn runs. |
| `self_compact({"note_to_self": "..."})` | The assistant saves a note and compacts. |
| `pancode session compact <session>` | A session that is not open. |

These run by themselves when needed: one compact-and-retry when the server rejects a request as too long, a cut of a tool batch that is larger than the window, eviction of repeated results on [routes without a prompt cache](../architecture/context-engine.md#superseded-stage-s0), and [step checkpoints](../architecture/context-engine.md#step-checkpoints).

## Tell /compact what to keep

`/compact <text>` gives the text to the summarizer as instructions that override its default scope. The same text is also kept word for word as an operator note, up to 8,000 characters, so it survives even when the summarizer ignores it.

## Automatic compaction and its failure pause

Automatic compaction runs before your message is sent and between tool batches. Background summaries pre-compact ahead of the threshold so a summary is ready before the limit is hit. Turn it off with `context.compaction.auto: false`. A request that does not fit is still reduced.

When a summary fails, the turn goes on without it: `[PanCode] auto-compaction failed: /context compact retries, /model picks another route. This turn goes on without it, ...`. After three failures in a row PanCode stops trying:

```text
automatic compaction paused after 3 consecutive failures; run /compact to retry
```

A summary request that is too large for the summary model pauses it at once; choose a larger model for `routes.compaction`.

- **Paused**: automatic summaries. Eviction, `/compact`, `self_compact` and overflow recovery still run.
- **Resumes** after any successful summary, a session change, a restart, or a change of `routes.main` or `routes.compaction`.
- A failed `/compact` or `self_compact` does not count as a failure.

PanCode also waits after each summary until the context has grown again, and does not repeat a summary request that brought no gain.

## What happens to the note

The note given to `self_compact` is kept word for word. It stays in the history as the tool call, and when a summary replaces that part, the summary carries the newest note. The same turn then continues, also after a restart.

- The note may hold at most 8,192 bytes. The assistant must call the tool alone, or that call is refused.
- When the summary fails: `[PanCode] self_compact could not compact: <reason>. The note stays in the conversation and this turn goes on.`
- Workers do not have the tool.

## What a compaction leaves behind

The transcript shows `PanCode compacted <before> → <after> tokens: <n> earlier messages now read as one summary`. The figures are the size of the whole next request. After that the model sees:

- **The summary**: Goal, Constraints & Preferences, Progress, Key Decisions, Next Steps, Critical Context.
- **The recent part**, unchanged: about 20,000 tokens, less on a small window. A tool result is never separated from its call.
- **Operator notes**: sentences in which you asked PanCode to remember something, word for word; the newest 30, up to 400 characters each.
- **Exact facts**, measured by PanCode, not the model: the files read and changed, with line counts and hashes, recall refs and recent numeric results.
- **Loaded skills, and the newest `self_compact` note.**
- **Task memory**, restored as a reminder ([Memory](proactive-memory.md#post-compaction-restoration)).

A model chosen for this session only is not lost: the prompt states the source of each route, for example `Routes: main session, side user, agents project.`

After a compaction the main agent must look at a file again before it edits it. Otherwise the edit is refused with `re-read <path> before editing it: ...`.

### Compaction notices

| Notice | Meaning |
| --- | --- |
| `[context engine] working set: N items evicted by <policy>; ...` | Old tool results were removed; recall them by ref |
| `[context engine] superseded: N results ... evicted; ...` | Repeated results were removed on an uncached route |
| `compaction would not reduce context; checkpoint discarded (usage recorded)` | The summary was not smaller and was dropped |
| `same history as the last summary without gain; no call made` | An automatic repeat was skipped |
| `nothing older than the protected recent window to summarize` | Everything is recent |
| `nothing older than the protected skill turn to summarize` | Only the part from the last skill load on is left |
| `too short to compact (...)` | The session is still inside the kept recent part |
| `Wait for the current turn to finish before compacting.` | A turn is running |
| `Server rejected this request for exceeding its context window; compacting and retrying once.` | Overflow recovery |
| `overflow summary failed (<reason>); the request was fitted by evicting older observations instead, without a summary.` | The turn continues |
| `This turn stopped: the context window is too small for it. ...` | Even shortened results do not fit; use a larger window or fewer tools |

`pancode context working-set --session <id>` shows what was removed from a session.

## Date and time the model sees

Each main turn starts with your local date, weekday, time and time zone, and a long turn gets one more note when the date changes. This text is in the turn, not in the system prompt, so a new day does not invalidate the prompt cache. Workers do not get it.

## Per-machine Home map

`context.homeMap.enabled: true` gives PanCode a short map of your project folders. It is off by default; see [Home map](../architecture/project-context.md#home-map).
