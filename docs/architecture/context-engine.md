# Context engine

The context engine decides what the model sees on each call: it resolves the window, counts the request, reduces it when it grows too large, and records what the prompt cache reused. Run `/context` to see the current figures. The operator's side (which command to use, handoffs, failure notices) is in [Context continuity](../guide/context-continuity.md); handbooks, the codemap and the wiki are in [Project context](project-context.md).

## Which context command to use

| Task | Use |
| --- | --- |
| See the window, occupancy, pressure phase and cache reuse | `/context`; the model uses `context(scope="budget")` |
| Summarize older history now | `/context compact [instructions]` or `/compact [instructions]`. It goes straight to the summary, without eviction. |
| Let the assistant leave itself a note and compact | the `self_compact` tool |
| Evict old tool output | Automatic. No command evicts. |
| Read an evicted result again | `/context recall <ref>` shows it to the operator only; the model uses `context(scope="recall", ref="r12")` or a file path |
| Inspect a session's evictions, or verify what each attempt sent | `pancode context working-set --session <id\|path>` or `--verify <id\|path>` |
| See the active settings, routes with their sources and thresholds | `context(scope="settings")` |

The `context` tool takes the scopes `workspace`, `settings`, `plan`, `review`, `keys`, `skills`, `recall`, `budget` and, when it is configured, [`semantic`](../guide/semantic-context.md).

## Context window resolution

The effective window is what PanCode budgets against, and it can be smaller than the model's advertised maximum. `resolveContextWindowDetails` in `src/domains/providers/runtime-resolution.ts` takes the first source that applies and records it as `contextWindowSource`:

1. **Requested window** (Ollama `num_ctx`): the window PanCode asks for on each request, capped by a smaller connection override or probed window. Source `connection-override` or `probe`.
2. **Loaded window** (`loaded`): what the server says the model is open at, unless the connection override is smaller. A larger override never enlarges it.
3. **Connection override** (`connection-override`): `connections[].capabilities.contextWindow`, capped by a smaller probed window.
4. **Probed window** (`probe`): what the connection's model listing or props endpoint reports, capped by the runtime's cold cap where it has one (Ollama).
5. **Catalog** (`catalog`): an estimate, used only for a cloud or subscription runtime that has no window endpoint. A cloud route takes the maximum the server reported, then the model profile, then the connection's own listing row, then Pi's catalog. A subscription route needs a catalog row.
6. **Unknown** (`unknown`): the window is 0. Compaction then fires at `context.compaction.maxTokens`, and the `context-window-unverified` warning says so.

`pancode run --max-context-tokens <n>` lowers the result for one run, or supplies it when it is unknown. To read a server's real window run `pancode connections --probe`; to set one use `pancode configure`.

## Output reserve and request fit

A request is sent only when its input plus its output reserve fits the window (`requestFits` in `src/domains/context/budget/request-fit.ts`). `src/session-control/output-reserve.ts` and `src/engine/apis/output-budget.ts` compute the reserve:

- **Configured** `chat.maxOutputTokens` is held in full, up to the model's cap. When the window cannot hold it, the refusal names the setting.
- **Unset**: the model profile's recommendation or 32,768, at most half the window.
- **`openai-completions`, `ollama-native`, `openai-responses` and `openai-codex-responses`** shrink the wire's output to the room left, so the reserve follows that room. Its floor is at most an eighth of the window plus Pi's clamp margin.
- **Other transports**, unset, on a window of 52,428 tokens or more: at most a quarter of the window, never under 16,384.
- **Windows below 52,428 tokens**, unset: the fit check counts a smaller reserve than the trigger does. It is a reply of an eighth of the window (1,024 to 4,096 tokens) plus Pi's clamp margin, so a window from 32,768 up reserves 8,192. `copilot-sdk` has no margin.

A run capped by `--max-context-tokens` below what its fixed prompt and a minimum reply need is refused with the lowest value that works.

In `/context`, the `reserve` category is the headroom above the compaction threshold, not this output reserve. The `Next request` section is labelled `normal`, `notice` (from 81.25% of the trigger), `prepare` (90%), `reduce` (at the trigger) or `recover` (the request does not fit).

## Token accounting & ledger snapshots

PanCode estimates a request at four characters per token, then replaces the total with the provider's prompt count when the call settles (`src/domains/session/context-accounting.ts`).

- Categories: `system`, `tools`, `toolResults`, `agents`, `skills`, `memory`, `project`, `messages`, plus `reserve`, `free` and `streaming`. Providers do not report categories, so those stay estimates and the difference lands in `messages`.
- Each figure is labelled `estimated`, `exact`, `reconciled` or `streaming`. `divergenceRatio` above 1 means the estimate was too low.
- Each snapshot is journaled as `context.snapshotted` without any prompt or conversation text ([Telemetry](telemetry.md#catalog)).

### Tool output accounting

Two byte limits bound tool output, apart from the token budget:

| Setting | Default | Meaning |
| --- | --- | --- |
| `context.toolResultMaxBytes` | `65536` | Largest single tool result kept in context; the rest is offloaded. Minimum 4096. |
| `safety.limits.observationBytesPerTurn` | `196608` | Bytes all observation tools (`read`, `grep`, `find`, `code_nav`, `context` and the like) may return in one turn. |

At its default, the per-turn pool grows with the window: 1.5 bytes per window token, between 192 KiB and 1 MiB. Any other value applies exactly, with a floor of 1,024 bytes. A prompt template's `budget.observationBytes` can lower the pool, and raises it only up to `safety.limits.templateObservationBytesPerTurnMax`. The code is `src/tools/observation.ts`; per-tool caps are in [Tool usage](../guide/tool-usage.md).

## Threshold and ceiling compaction

Automatic reduction starts when the request reaches the trigger. The trigger is the smallest of three figures, and `/context` prints it on its autocompact line:

- `context.compaction.threshold` (default 0.8) times the window. A threshold of 0 never triggers on a known window.
- The ceiling, `context.compaction.maxTokens` (default 400,000). For a model whose input price rises above a token count, the ceiling drops to 98% of the lowest such boundary, from its catalog price tiers or the shipped reference tariff (`compactionBudget` in `src/domains/providers/catalog.ts`). With an unknown window the ceiling stands in for the window.
- The window minus the room the next step needs: the larger of the summary's own output (at most half the window) and the turn's output reserve (`foldTriggerReserve` in `src/domains/context/fold/pressure.ts`). Below 52,428 tokens the trigger also stays a tenth of the window under the fit line.

PanCode checks before an operator turn and between tool batches. Two conditions reduce regardless of `context.compaction.auto`: the request does not fit the window, or the server rejected it as too long.

After a summary, the next automatic summary waits until the context has grown by the larger of 8% of the window and twice the summary's size. That hold ends early when the request no longer fits, when an eviction commits, or when growing further would leave no room for a summary inside the cached prefix. Three automatic failures in a row pause automatic summaries; eviction keeps working. Changing `main` or `routes.compaction`, or the session, clears the pause ([what the operator sees](../guide/context-continuity.md#automatic-compaction-and-its-failure-pause)).

## Fold checkpoints and stages

One reduction is called a fold. It runs at a checkpoint named `submit`, `tool_batch`, `overflow`, `operator` (`/compact`, `self_compact`) or `step`, and tries these stages in order until enough room is free (`src/session-control/context-fold.ts`, `src/session-control/turn-context/auto-compact.ts`):

| Stage | What it does | When |
| --- | --- | --- |
| `superseded` | Evicts results a later identical read replaced | Routes that do not cache prompts |
| `working_set` | Reversible eviction | Automatic and fit checkpoints |
| `batch_cut` | Shortens the latest tool batch | Overflow, when that batch alone exceeds the room |
| `step_checkpoint` | Replaces history with a host-written checkpoint | Step templates on small or uncached routes |
| `llm_summary` | Writes a summary with a model | When the earlier stages leave too little room, and for `/compact` |

Each fold journals one `context.fold` event with every stage's outcome (`committed`, `held`, `none`, `failed`), a reason such as `below_floor`, `rearm_band`, `paused`, `disabled`, `no_gain` or `nothing_to_summarize`, and the tokens before and after.

### 1. Working-set eviction (reversible)

Eviction replaces old tool-result bodies with short `[evicted ref=... reason=...]` markers and leaves the full text in the session file. After one, the next automatic eviction waits until the request has grown by `context.workingSet.rearmFraction` (default 0.1) of the window, unless the request no longer fits. Policies, protection, cache pricing and settings are in [Working set](context-working-set.md).

### 2. Overflow batch cut

When the latest tool batch alone is larger than the room beside the system prompt, tools and reserve, a summary cannot help, so PanCode shortens the batch. The largest results come down to a common size and keep their start and end. The note in a cut `read` result names the missing lines and asks for them with `offset` and a smaller `limit`. The session file keeps every result whole (`boundBatchToFit` in `src/session-control/turn-context/fit.ts`).

### 3. LLM summary handoff (last resort)

A summary replaces the older conversation in the model's context; the session file and `/views transcript` keep it all. It is saved as a `compactionSummary` entry with its trigger (`auto`, `force`, `overflow` or `step`), the tokens before and after, and the first turn kept.

- **Route**: `routes.compaction`, then `side`, falling back once to `main`. `context.compaction.systemPrompt` names a file that replaces the built-in instructions.
- **Inside the cached prefix**: when the summary model is the chat model and the last request's cache is still alive, PanCode may append the summary instruction to that request instead of sending the history again. It does so only when that is cheaper and fits, on `anthropic-messages`, `openai-responses`, `openai-codex-responses`, `openai-completions` and `copilot-sdk`. A failed attempt falls back to a separate request (`src/engine/in-prefix-summary.ts`).
- **Too large for the summarizer**: PanCode summarizes the longest oldest part that fits and keeps the rest live, or clips a single oversized message to its head and tail for the summarizer only.
- **No gain**: a summary that would not shrink the context is discarded; its usage stays recorded.
- **Native Codex checkpoints**: with `context.compaction.provider: native` on the `openai-codex` runtime, Codex writes an opaque checkpoint, kept in `<stateDir>/provider-checkpoints/<digest>.json`. It is replayed only for the same provider, model and account. Otherwise PanCode writes a normal summary and says `Native compaction used PanCode's portable path: <reason>.`

### Background summary before the trigger

At 70% of the trigger, PanCode first evicts what a later result replaced or a closed step no longer needs, never what is only old ([Working set](context-working-set.md#before-the-background-summary)). When that leaves enough room, the summary waits. Otherwise nothing is evicted, and PanCode starts the summary in the background and commits it at the next request after it is ready. It needs `context.compaction.auto`, a window of at least 32,768 tokens and at least 12,000 tokens of context, and it does not run with native Codex compaction. Turns added meanwhile are kept. Switching route or session, or running `/compact`, discards it; so does a branch change or another summary in between (`createBackgroundCompactionManager` in `src/session-control/turn-context/auto-compact.ts`).

## Superseded stage (S0)

On a route with `promptCaching: false`, PanCode evicts a tool result once a later identical call has replaced it (`src/domains/context/working-set/superseded.ts`). A cached route never does this. It runs below the trigger too, and with automatic compaction off.

- Only calls that read count: read-class tools, `bash` commands that only read, git inspection, and extension tools declared `readOnly` or `idempotent`. The later call must have the same tool and arguments and must have succeeded; if its output was truncated, it must show at least as many bytes.
- Nothing is evicted until 32 KiB of superseded output is waiting.
- The eviction is an ordinary `contextEviction` record with policy `superseded-v1`, stays in force on resume and fork, and can be recalled. The notice starts `[context engine] superseded:`.

## Step checkpoints

Under a prompt template with `turnPolicy: step`, on a small-tier route or one that does not cache prompts, each step after the first starts from a checkpoint instead of the whole conversation (`src/session-control/step-start.ts`). The host writes it without a model call: the previous step's final text, the template body and the active skills. A step that failed, was cancelled or was stopped by a guard is followed by a full-history turn. The state is stored as `pancode.step-chain` records, so a reopened session continues the chain; a fork, or moving elsewhere in the session tree, does not.

## Prompt cache: what PanCode keeps stable

PanCode orders the request from least to most changeable, so a provider that caches prefixes can reuse it: system identity and safety, tool schemas, project handbook, runtime block and memories, then the conversation. Memory is frozen into the prompt until a compaction or a session switch; later approvals arrive as a `# Memory update` block in the turn. The section order is in [Prompt compilation](prompt-compilation.md).

While a turn waits for its own tools, `chat.cacheKeepalive` (on by default) repeats the last request shortly before a hosted cache entry expires.

### Cache-aware waiting in bash and monitor

When a route's cache lives five minutes or less, a long `bash` command or `monitor` wait returns after 80% of that lifetime so the model can take a turn before the cache expires. The command moves to the background and keeps running, and the result names the shell id to pass to `monitor`. `bash` does this only when `monitor` is available (`cacheWaitSliceMs` in `src/tools/registry/contract.ts`).

## What each call records

Every main call's prompt-cache facts are in its `call.settled` record: how much of the previous request the provider had to read again. A stable prefix never guarantees a hit, so PanCode records what was reported and leaves the rest unknown. `src/domains/telemetry/cache-physics.ts` computes these facts:

| Fact | Meaning |
| --- | --- |
| `verdict` | `hot`: the earlier prefix was read back. `partial`: some of it. `cold`: no cache read and 2,000 or more tokens prefilled. `small`: no cache read and fewer. `unknown`: no cache read was reported. |
| `uncachedPrefillTokens` | Prompt tokens prefilled rather than read from cache. |
| `rePrefilledTokens` | Tokens the previous request had already sent and this one prefilled again. An upper bound; unknown when the provider omits the figures. |
| `firstDivergentSection`, `firstChangedElement` | Where this request first differs from the previous one on the same connection, API and model. |
| `bill` | The re-prefilled tokens priced at the input rate less the cache-read rate. |
| `expectedColdReasons` | Events since the previous call that may explain a cold cache. |
| `structure`, `receipt` | Digests of the request as sent, which `pancode context working-set --verify` checks. |

The comparison baseline is in memory, so a restart or a session switch starts a new one. On llama.cpp the server's own timings are kept as `promptCache.backend`, and they decide the verdict when its usage omits the cache read. External workers (`claude-sdk`, external CLIs) always report `unknown`.

### Expected cold reasons

| Reason | Recorded when |
| --- | --- |
| `working_set_evict`, `observation_aging`, `compaction`, `step_checkpoint` | A pressure eviction, a superseded eviction, a summary or a step checkpoint changed the history |
| `prompt_recompiled`, `system_prompt_changed` | The compiled system prompt changed |
| `thinking_change`, `tool_surface_change` | The thinking level or tool list changed on a route that cannot take that change mid-conversation |
| `model_changed`, `tool_choice_change` | The connection, model or tool choice differs from the previous request |
| `transport_reset` | A Codex connection was closed and its continuation rebuilt |
| `dispatch`, `residency`, `background_memory` | Local servers only: a worker, a model load or eviction, or a memory step used the same server |

`/context` shows them after a cold call as `prompt read again after <reasons> (reuse measured separately)`.

### Breaks and the cache report

A cache break is a call that prefilled again more than 1,024 tokens and more than a tenth of the previous request (`src/core/telemetry/cache-break.ts`). `pancode telemetry cache <session>` lists each break with its section and reasons (`--json` for data); `/usage` and `pancode usage` show the totals. A break nothing explains is `unattributed`; `replay_mismatch` means a resumed session replayed a different prefix.

`≥` marks a share that is a lower bound because some reads were not reported, and `~` a share taken from server timings.

### Reading the prompt cache line in /context

The line reads `prompt cache: shell reused` or `shell recompiled`, then `backend reused`, `backend partly reused`, `backend cold` or `backend small` with the tokens read and prefilled. `server does not report cache reads` means unknown, not a miss. A reused shell with a cold backend and no known reason is shown as a warning: PanCode sent the same bytes and the provider still prefilled them.

For a local server, reuse depends on slots, memory and model architecture, and a gateway may send successive requests to different backends. Check the server's own documentation for its flags.

## Context settings

Compaction settings live under `context.compaction.*` in `settings.yaml`. `maxTokens` and `provider` apply at once, the others from the next turn.

| Setting | Default | Purpose |
| --- | --- | --- |
| `context.compaction.auto` | `true` | Reduce automatically at the trigger. |
| `context.compaction.threshold` | `0.8` | Share of the window, 0 to 1. |
| `context.compaction.maxTokens` | `400000` | Token ceiling, whatever the window is. |
| `context.compaction.provider` | `off` | `native` uses Codex checkpoints on `openai-codex`. |
| `context.compaction.systemPrompt` | unset | File (UTF-8, at most 64 KiB) that replaces the summarizer's prompt; relative to the workspace. |

`context.workingSet.*` is in [Working set](context-working-set.md#working-set-settings), `context.memory.*` in [Proactive memory](../guide/proactive-memory.md), `context.homeMap.*` and `context.wiki.autoUpdate` in [Project context](project-context.md).

## Project handbooks & preload hierarchy

`PANCODE.md` is loaded into the prompt from the repository root down to the working directory; `PANCODE.override.md` replaces what stands above it. The walk, limits, generation with `pancode context init` and worker selection are in [Project context](project-context.md#project-handbooks-pancodemd).

## Codemap and architecture wiki

`pancode context index` builds the model-free code index `.pancode/codemap.json`, `pancode context map` renders it as HTML, and `pancode context wiki` has a model write pages under `.pancode/wiki/`. See [Project context](project-context.md#codemap).
