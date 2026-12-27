# Working set

The working set is what the model receives on the next request. When a request reaches the compaction trigger, PanCode first evicts old tool results and thinking from it: a one-line marker takes the place of each result, and the session file keeps every byte. The model or the operator can recall an evicted result by its ref. When the trigger fires, and what follows when eviction frees too little, is in [Context engine](context-engine.md#threshold-and-ceiling-compaction).

The code is `src/domains/context/working-set/`; the live stage is `src/session-control/context-fold.ts`.

## Recall an evicted or summarized result

| Who | Call | Where the text goes |
| --- | --- | --- |
| Model | `context(scope="recall", ref="r12")` | Back into context as a tool result, within the usual output limits |
| Model | `context(scope="recall", path="src/x.ts")` | The same, for the newest evicted read of that file. A summarized read is recalled by ref only. |
| Model | `context(scope="recall", query="...", limit=8, offset=0)` without `ref` | A list of what can be recalled, `limit` at most 12. Any word matches ref, tool or path; rows matching more words come first. `nextOffset` gives the next page. |
| Operator | `/context recall <ref>` | The transcript only, never the model |

- A ref is the marker's alias (`r12`) or the entry's `turnId`. Evicted and summarized tool results can be recalled, and so can assistant replies a summary hid. Thinking cannot.
- A recall returns the text as it was then; reading the file again returns it as it is now. For an offloaded result it returns the excerpt with its `full: <path>` pointer, never the file.
- A recall that would push the request past the window returns `not recalled: no room in the context window now; recall one ref at a time after using this one`. Recalls in one parallel batch share the room.
- The marker stays in place after a recall, so the prompt cache is kept and the text appears at the end of the conversation.
- A `read` that returns exactly the text of an evicted read of the same file is recorded as a recall with trigger `reread`.

Errors name the cause (`ref ... is not on the active path of this session`, `ref ... is visible; its content is already in context`, `no evicted read of ...`) and list up to eight refs that work.

## Eviction marker format

```text
[evicted ref=r12 reason=stale_after_mutation by=<turnId> tool=read path=src/app.ts size=41 lines/3.8KB recall=context(scope="recall", ref="r12") preview="export function plan..."]
```

Fields keep this order, and one that does not apply is left out. `by` names the later entry that made the result redundant. The tail is a `preview` of the first 120 characters. For `failure_resolved` it is `first_line` instead, and an offloaded result has `offload=<path>` in place of a tail. Evicted thinking leaves no marker.

## What the structural policies evict, in order

`structural-v2` (default) tries these reasons in order, newest candidate first. An entry leaves for the first reason that applies (`policies/rungs.ts`).

| Reason | Applies when |
| --- | --- |
| `stale_after_mutation` | The file of a `read`, `grep`, `find`, `ls` or `code_nav` was written or edited afterwards |
| `superseded_read` | A later read covers the same lines. A full read covers every earlier one; a `tail` read covers none. |
| `failure_resolved` | The same call succeeded later, or for `read`, `grep` and `find` any later one on the same path |
| `superseded_call` | The same `bash`, `git`, `verify`, `grep`, `find`, `ls` or `code_nav` call ran again, even if it failed again |
| `listing_consumed` | Every file a listing or command output named was read afterwards |
| `offloaded_body` | The full text is already in an offload file. Not in `structural-v1`. |
| `thinking_turn_closed` | The assistant message carries thinking and other content |
| `age_horizon` | The request is still over the trigger. Stops at `target`. |

- `structural-v2` also keeps a result that was recalled twice; `structural-v1` does not.
- `age-horizon` is the third policy: everything older than the protected window leaves at once, whatever `target` says. Of the protections below it keeps only that window and `minEvictableTokens`.
- When the trigger fires below `context.compaction.threshold`, `target` is scaled down with it.
- On a route that caches prompts, the oldest candidates stay when rewriting the cache after them would cost more than ten further cached reads of their text (`policies/cache-price.ts`). This is skipped when the request must shrink to fit.
- An entry whose marker would save nothing is never evicted.

A `gateway` chain result leaves only as a whole, once every step in it has a reason to go.

## Before the background summary

At 70% of the trigger, where the [background summary](context-engine.md#background-summary-before-the-trigger) would start, a smaller eviction gets the first turn. It takes the reasons of `structural-v2` without `offloaded_body` and `age_horizon`: a marker carries no facts, so a result that is only old leaves here through the summary that keeps them. It protects the last four steps, or `protectLastSteps` when that is smaller. It commits only when the request ends at least `rearmFraction` of the window below that 70% line, and the summary then waits. Otherwise nothing is evicted and the summary starts. With `enabled: false`, or the policy `age-horizon`, the summary starts at once.

## What is never evicted

The structural policies keep these whatever the pressure (`protect.ts`):

- Everything that is not a tool result or thinking: your messages, replies, summaries, skill activations, task ledgers.
- The recent window: the last `protectLastTurns` turns or the last `protectLastSteps` assistant steps, whichever is shorter.
- Results smaller than `minEvictableTokens`.
- Calls the safety rules refused.
- A failure that no later call resolved or repeated.
- A write or edit from the current turn.
- The newest load of each active skill.
- What the profile pins.

One exception shortens the window: when an overflow summary fails, or a summary does not fit its model, PanCode evicts with only the last step protected.

## Protection profiles for the main agent

| `context.workingSet.profile` | Adds |
| --- | --- |
| `default` | Nothing |
| `data-analysis` | Keeps the three newest command outputs that contain a line with two or more numbers |
| `web-design` | Keeps the newest read of each edited `.css`, `.scss`, `.tsx`, `.jsx`, `.html`, `.vue` or `.svelte` file, and evicts command output first |

Profiles have no effect under `age-horizon`. Dispatched workers use their own guard and no profile ([Worker context](worker-context.md)).

## When the next eviction may run (rearm band)

After an eviction, automatic reduction waits until the request has grown by `rearmFraction` of the window, or of `context.compaction.maxTokens` when that is smaller. The wait covers the summary too, unless waiting would leave no room for a summary inside the cached prefix. It ends at once when the request no longer fits the window, and a summary resets it.

On `copilot-sdk` an eviction resends the whole request, so PanCode skips one that saves too little and lets the summary run.

`context.compaction.auto: false` stops automatic eviction as well, except when the request no longer fits. `/compact`, `/context compact` and `self_compact` go straight to the summary.

## Working-set settings

Under `context.workingSet` in `settings.yaml`; changes apply from the next turn.

| Key | Default | Accepted | Meaning |
| --- | --- | --- | --- |
| `enabled` | `true` | boolean | `false` skips eviction and goes straight to the summary |
| `policy` | `structural-v2` | `structural-v2`, `structural-v1`, `age-horizon` | What may leave |
| `profile` | `default` | `default`, `data-analysis`, `web-design` | Extra protection for the main agent |
| `target` | `0.6` | above 0, below 1 | Share of the window at which `age_horizon` stops |
| `protectLastTurns` | `6` | integer from 1 | Turns in the recent window |
| `protectLastSteps` | `8` | integer from 1 | Assistant steps in the recent window |
| `minEvictableTokens` | `200` | integer from 0 | Smaller results stay |
| `rearmFraction` | `0.1` | from 0, below 1 | Growth before the next automatic reduction; `0` turns the wait off |

## See what was evicted

- `/context` with `interface.outputDetail: detailed` shows the policy, evicted items and tokens, events, recalls, and churn (recalls per evicted item). High churn means the policy evicts what is still needed: try another policy or a larger recent window.
- The transcript keeps the full text and tags the row `evicted` with the reason.
- `[context engine] working set: N items evicted by <policy>; ~X -> ~Y tokens, recall by ref with context(scope="recall")` appears after each eviction.
- `[context engine] working set: nothing evictable, ...; llm_summary runs instead` names the protected window; `saving ~X tokens would not yield enough relief` means the gain was too small.
- `pancode context working-set --session <id|path>` prints a session's evictions, and `--verify <id|path>` compares what each request sent with its receipt. It exits 1 on a mismatch.

## Session records for evictions and recalls

Both are appended to `current.jsonl` and apply only on the branch they were written on (`src/domains/session/entries.ts`).

| Kind | Fields |
| --- | --- |
| `contextEviction` | `policyId`, `trigger` (`pressure` or `superseded`), `evicted[]` with `ref`, `alias`, `reason`, `by`, `tokensFreed`, `marker`, `contentHash`, then `tokensBefore`, `tokensAfter`, `pressureBefore` |
| `contextRecall` | `ref`, `trigger` (`tool`, `operator` or `reread`), `tokensReadmitted`, `toolCallId` |

`superseded` is the separate stage for routes without a prompt cache ([Superseded stage](context-engine.md#superseded-stage-s0)).
