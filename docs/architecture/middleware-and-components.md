# Middleware: built-in reminders, nudges and guards of a turn

PanCode runs built-in rules at fixed points of a turn: before and after a tool call, at the turn's start and end, and at compaction. A rule can remind the model, continue the turn once, or refuse a call. None can allow what the [safety rules](safety-model.md) refuse. Each rule has an id, such as `nudge.open-tasks`, which the telemetry event `middleware.fired` and the `[middleware]` notices name.

Your own rules go in [hooks.yaml](../guide/hooks.md). Rules in extension code are [runtime hooks](../guide/harness-extensions.md#runtime-hooks-gates-in-extension-code).

## Why the turn went on by itself: nudged the model to continue

A nudge continues a turn that stopped too early. The footer shows `nudged the model to continue: <what was open>`. Each prompt gets one, plus one kept for a missing check in contained yolo; when a second rule asks, the footer says `turn still has open work; this turn's nudge is spent` and the turn ends. A turn that declared its end with `finish` is not continued, and neither is one you stopped.

| Id | Continues a turn that |
| --- | --- |
| `nudge.stalled-turn` | announced an action ("Next I will inspect the parser") and called no tool. A question, an offer or a wait for you does not count. |
| `nudge.open-tasks` | used tools and left pending or active tasks on the task board. Blocked tasks do not count. |
| `nudge.detached-dispatch` | ended while finished background runs were not collected; PanCode collects them first. A headless run is also asked once to wait for runs still going. |
| `nudge.plan-close` | wrote a plan you asked for and changed nothing, without the card `Carry out this plan?`. Terminal only. With 128,000 tokens or more in context, the request waits for a short follow-up such as `continue` within 5 minutes. |
| `observer.skills-reminder` | stopped at a skill suggestion. |
| `assessor.citation-grounding` | cites a line number no tool printed, in a file it read without line numbers. |
| `assessor.finish-contract` | changed files without validation, at high rigor; see [Quality policy](../guide/quality-policy.md). |

## Reminders the model gets: clock, tasks, skills, rules

Reminders are visible request text in a `<system-reminder>` block or a note on a tool result, never part of the system prompt. They change no tool policy, except where the table says so.

| Id | When | What the model reads |
| --- | --- | --- |
| `observer.local-clock` | Every turn start; when the date changes during a turn | `[Clock]` with your local date, time and zone |
| `observer.task-board-digest` | Turn start; after 20 tool calls that left the board unchanged; when you edit the board or the task inbox | `[Tasks]` with the board's state and what waits in the inbox |
| `observer.task-board-reminder` | Once per session, when your request lists three or more steps | To plan them on the [task board](../guide/tool-usage.md#tasks-the-session-task-board) |
| `nudge.turn-plan` | Your request lists two or more independent parts; once per session before the first edit | To dispatch the parts in parallel; which map calls to make first |
| `observer.skills-reminder` | The ranking for your task changed | `[Skills]` with up to three matching skills and three gateway capabilities. Off with `--no-skills`. |
| `observer.marketplace-offer` | A skill of the hub that is not installed fits the task | To [offer you the install](../guide/panhub.md) |
| `observer.scoped-rules` | A `read`, `edit` or `write` touches a file a `.pancode/rules/` rule names | The rule when it is one or two lines, else where to read it. Workers get it too. |
| `observer.sister-repository-rules` | First file call in another repository whose handbook is compiled | That repository's invariants |
| `observer.claims-delivery`, `observer.claims-delivery-verify` | The task, a file call or a `verify` call touches a check with contested or superseded results | `[Claims]` with both sides, at most two checks at a time |
| `observer.memory-intervention` | Repeated failures, long work, after compaction | Task memory; see [Proactive memory](../guide/proactive-memory.md) |
| `nudge.read-streak`, `nudge.scout-survey` | [Long read runs](../guide/tool-usage.md#host-notes-on-long-read-runs) | To act, or to dispatch a scout. Also refuses reads in an unattended turn. |
| `nudge.read-only-exploration` | `continue` within 5 minutes of a turn with nine or more reads of the workspace, no change and no scout | To dispatch a scout |
| `nudge.worker-route` | The route of a worker role has a concurrency or quota limit now | The limit |
| `observer.run-deadline` | Once, on the first tool result in the last minute of a `pancode run --timeout`, or in its last quarter when that is shorter | To report now what is done and what is not |
| `nudge.sign-off` | Your message is only a thanks or goodbye | To answer in a few words; tools are locked for that turn |
| `observer.rewind-context-note` | You restored files with `/rewind` | That the files changed |
| `observer.folder-move-reminder` | First turn after the conversation moved to another folder | The old and the new folder |
| `observer.stale-build-reminder` | Once, when PanCode works on its own source and its build was replaced | `[Build]`: ask you to `/restart` |

## Guards that block a tool call

| Id | Blocks |
| --- | --- |
| `guard.loop` | The same call repeated, and calls past the turn's tool limit; see [the loop guard](../guide/tool-usage.md#the-loop-guard-repeated-identical-calls-are-blocked) |
| `guard.dispatch-dedup` | `dispatch duplicate blocked: ...`: the same dispatch again in one user turn after it succeeded, or after it failed with `permission_required` |
| `guard.stale-file-edit` | `re-read <file> before editing it: ...`: an `edit` after a [compaction](../guide/context-continuity.md) that removed the file's content from context |
| `guard.protected-artifacts` | Writes to a file a hook protected; see [Protected artifact blocked](safety-model.md#protected-artifact-blocked-files-a-hook-has-protected) |

## Warnings about an answer

- **`safety.untrusted-instructions`** puts a warning on a tool result that contains text shaped like an instruction. Workers apply it too.
- **`rail.unbacked-worker-claim`** warns `No dispatch ran this turn; worker results named above are not backed by a run record.` when an answer reports a worker's result and nothing was dispatched.
- **`assessor.tool-prose-loop`** stops a turn of a local model that writes tool calls as text: `[PanCode] Aborted local model turn: ...`.

## Review every change with a worker: safety.review

With `safety.review.enabled: true` (default `false`), a read-only `verifier` worker reviews the diff of each turn that changed files, and `observer.watchdog` shows its failed checks as one notice. A pass shows nothing. It runs in the terminal only, one review at a time; a turn that ends during a review is not reviewed. `safety.review.cadenceToolCalls: N` also reviews every N tool calls inside a turn. When dispatch refuses it, the notice is `This turn's review did not run: dispatch refused it (<reason>). Nothing was changed or queued.`

## Which rules a dispatched worker runs

A native worker runs `guard.loop`, `guard.protected-artifacts`, `safety.untrusted-instructions`, `observer.scoped-rules` and, when it may write, `nudge.read-streak`. Tool hooks of extensions run for it in the host process that dispatched it. It runs no `hooks.yaml` hooks and no turn-start or turn-end rules. Source: [gating.ts](../../src/engine/worker-run/gating.ts).

## [middleware] notices: a hook failed, stalled or is slow

| Notice | Meaning |
| --- | --- |
| `[middleware] Hook '<id>' failed on <event>: ... Its effects were skipped; the turn continued.` | The rule or hook threw. |
| `[middleware] hook '<id>' stalled on <event> for ...` | One run took ten times its time budget or more. |
| `[middleware] hook '<id>' consistently exceeds its soft budget on <event> ...` | At least 3 of its last 5 runs were over budget. |
| `[middleware] user-hooks registration '<id>' ... dropped` or `evicted` | A hook of yours has the id of a built-in rule. Rename it. |

A budget only reports; it stops no hook. The budgets and the `PANCODE_HOOK_BUDGET_*` variables are in [Environment variables](../guide/environment-variables.md). A run without the terminal writes these lines to stderr with the prefix `[pancode:middleware]`.

## Order in which rules run

At each point the declarative rules of [rules.ts](../../src/domains/middleware/rules.ts) run first, then the coded ones in registration order: first the loop guard, dispatch dedup and stale-edit guard, then your hooks and extension hooks, then the protected-artifacts guard, so that it takes up a `protect_path` your hook returns, then the nudges and turn-end checks. All matching rules run and their effects add up; the first `block_tool` decides. A rule that throws contributes nothing and the next one runs.

Source: [src/domains/middleware/](../../src/domains/middleware/index.ts); registered in [guards.ts](../../src/entry/boot/guards.ts), [autonomy.ts](../../src/entry/boot/autonomy.ts), [memory.ts](../../src/entry/boot/memory.ts) and [turn-hooks.ts](../../src/entry/boot/turn-hooks.ts).
