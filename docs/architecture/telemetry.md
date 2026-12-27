# Telemetry

PanCode writes what each session and each worker run did to local journals under `<stateDir>/telemetry/`. Every token, cost and decision the terminal, the GUI, ACP and the CLI show is computed from them. Nothing leaves the machine by itself. `pancode telemetry --help` lists every command and flag.

Code: `src/core/telemetry/` (events, envelope, rendering) and `src/domains/telemetry/` (journals, seals, read model, sharing).

## Session model usage, tokens, cost and health: which command

| Question | Command |
| --- | --- |
| What did this session or run do and cost? | `pancode telemetry inspect <session>`, or `--run <run-id>` |
| Which model calls were made? | `pancode telemetry calls <session>`, with `--role`, `--disposition`, `--turn` |
| What did it cost, by role, model or turn? | `pancode telemetry cost <session> --by role\|model\|turn` |
| Tokens, cost, models and workers of the running session? | `/usage session`, `/usage models`, `/usage workers` |
| What did all sessions use in the last 30 days? | `pancode usage report --days 30` (`pancode usage` is the same), with `--repo <path>` for one repository |
| How much of my subscription is left? | `/usage accounts`, or `pancode telemetry quota` for the last readings on this machine |
| Why was the prompt cache lost? | `pancode telemetry cache <session>` |
| Why did it stop? | `pancode telemetry why-stopped <session>` |
| Where did the prompt tokens go? | `pancode telemetry tokens <session> --by-source` (the split is estimated) |
| What did memory, compaction, the judge and the other side calls do? | `pancode telemetry surfaces` |
| What happened, in order? | `pancode telemetry timeline <session>` |
| Where does a figure come from? | `pancode telemetry explain <ref>` |
| What kind of work was it? | `pancode telemetry insights` ([Research insights](../guide/commands-and-modes.md#research-insights)) |
| Which worker runs did a session start? | `pancode telemetry runs <session>` |
| Is recording healthy? | `pancode telemetry doctor` |
| How is the machine doing? | `/usage health`. `pancode telemetry health` shows only its own short process |

`<session>` is an id or a session directory. `--json` prints the same data ACP and the GUI serve. A session's cost includes the worker runs it started.

## Turn on research capture: telemetry.mode

`telemetry.mode` is `standard` (default) or `research`. Accounting and operational records are always written; there is no off switch. Research mode adds:

| Setting | Default | Adds |
| --- | --- | --- |
| `telemetry.research.content` | `false` | Prompt text, request bodies, memory traces. Needs `pancode telemetry consent` in the project as well. |
| `telemetry.research.deltas` | `true` | Timing between streamed pieces |
| `telemetry.research.providerHeaders` | `true` | Selected provider response headers, such as rate limits and request ids |

Hashes of the prompt prefix are always part of research mode. A session records at most 256 MiB of research data. A project's settings can lower capture, never raise it. `pancode telemetry consent --revoke` ends consent; what was captured stays.

## Layout

```text
<stateDir>/telemetry/
  sessions/<sessionId>/journal.jsonl   and objects/
  runs/<runId>/journal.jsonl           and objects/
  <scope>/journal.<10 digits>.jsonl    older segments, cut at 32 MiB
  <scope>/bundle.json                  only while the scope is sealed
  machine-<host>.jsonl                 quota readings and fleet host states
  consent.json, install.json           research consent; random id for shares
  imported/<installId>/telemetry/      scopes from telemetry import
```

The conversation is not here: it is in the session ledger ([Session lifecycle](session-lifecycle.md)). `<stateDir>/runs.json` is the live run list, not a journal.

## Journals

A journal holds one session or one run, called its scope. Each line is JSON, a tab, `#` and a CRC32. Lines form a SHA-256 hash chain that continues across segments.

- The first line of a segment is `segment.open` with the mode, host, process and PanCode version. Every other line has `k` (event name), `kv` (its version), `id`, `t` (UTC), `mono` (monotonic clock), `ctx` (session, run, turn, call and agent), `tier`, `cc` (content class) and `data`.
- Large or structured content is a file `objects/obj_<sha256>.json`, with secrets redacted before hashing.
- One process writes a journal at a time. After a crash the next writer cuts the torn last line. A segment damaged further up is set aside unchanged, and its session can no longer be sealed.
- What could not be recorded is written as `journal.gap` with a reason: `torn-tail`, `writer-drop`, `writer-error`, `unknown-kind`, `unknown-version`, `invalid-record`, `rotation`, `mode-filtered`, `research-cap` or `interior-corruption`. Except for `mode-filtered` and `research-cap`, a gap makes totals incomplete.
- A reader skips and counts lines it does not know.

Calls made outside any session stay in the memory of their process and are in no report.

## Seals and bundles

Closing a session or finishing a run seals its journal: a last record `session.sealed` or `run.sealed` with the chain head, and `bundle.json` with the hash of every segment and object. Writing to a sealed session again, for example on resume, removes `bundle.json` until the next close. A sealed directory can be verified on any machine from its own files.

The chain has no key. It shows damage and careless edits; it does not stop someone who rewrites the journal and computes every hash again.

## Verify

`pancode telemetry verify <session | scope-dir | archive>` or `--run <run-id>` checks files, hashes, chain and seal.

| Result | Meaning | Exit |
| --- | --- | --- |
| `verified` | Everything matches | 0 |
| `unsealed` | No `bundle.json`: still open, never sealed, or no journal | 1 |
| `failed` | The first mismatch is named | 1 |

A usage error exits 2. `pancode fleet verify <runId>` gives the verdict for a worker run, `/views verify` the same in the terminal. `pancode telemetry doctor` checks all scopes and exits 1 when a seal fails, consent cannot be read or the newest session journal is damaged.

## Share and import

`pancode telemetry share` packs sealed sessions and runs into a `.tar.gz` in the current directory. It uploads nothing; `--send` prints `Report sharing is turned off in this build.` and exits 2. Choose with `--session`, `--run`, `--repo` or a time range with `--since` and `--until`. `--dry-run` shows what would go in. A scope still open is skipped unless you name it with `--live`.

| `--profile` | Keeps |
| --- | --- |
| `content-free` (default) | Accounting and operational records, no objects |
| `structural` | Also objects with structure, such as prompt and tool-schema manifests |
| `report` | As `structural`, with connection ids replaced and an id of its own, for a public issue |
| `research` | Also research records and content |

Below `research`, free text becomes `[withheld]`, and hosts, users, paths, endpoints and names you chose become `anon_` ids. Model names and built-in tool names stay readable. Every profile redacts secrets again and leaves out your `funding` settings. Settings fingerprints differ between two shares, so they cannot be linked by them.

`pancode telemetry import <archive>` verifies an archive and stores it under `imported/`. Read it with `--imported <install-id>`; it never enters your totals.

## Retention

Once a day, and with `pancode telemetry prune --apply`, PanCode removes scopes older than 90 days, then the oldest while all telemetry is over 1 GiB: first runs no kept session refers to, then sessions with their runs. No setting changes this; `--days`, `--max-gib`, `--research-days` and `--research-max-gib` apply to one manual prune. Without `--apply`, `prune` only lists.

In sessions never sealed it also removes research content older than 30 days or over 4 GiB, and objects nothing refers to. Kept in any case: open or locked scopes, parents of a kept fork, runs a kept journal refers to, and sessions whose `meta.json` cannot be read.

`fleet.history.maxRuns` shortens the run list, not the journals.

## Read model

`src/domains/telemetry/read-model.ts` is the only place that adds up journals. `/usage`, `/context`, `/views`, the footer, the exit summary, the dispatch board, ACP's `_pancode/telemetry/*` methods, the GUI and the CLI show its results, so a figure is the same everywhere.

- `pancode usage` covers the sessions and runs of the last 30 days. Task worktrees under `.pancode/worktrees/` count for their project; worktrees elsewhere count as their own directory.
- `why-stopped` reports `turn-completed`, `turn-failed`, `turn-cancelled`, `no-turns` or `closed`. A turn that ended normally without an answer is `turn-failed`.
- Measured route ordering reads the newest 2,000 runs of the last 30 days.
- Prompt tokens are `input + cacheRead + cacheWrite`. Output includes reasoning when the provider bundles it. Cache breaks are explained in [Context engine](context-engine.md).

## Honest values

A figure PanCode does not know is shown as unknown, never as 0.

| You see | It means |
| --- | --- |
| `≥1.9M +?`, `$1.20 +?` | At least this; some calls reported nothing |
| `~$0.40 est` | Estimated |
| `unknown`, `?`, `not measured` | Nobody reported it |
| `n/a`, `not captured (standard mode)` | Does not apply; only research mode records it |
| `$0.00 free (<rule>)` | Free because of `local-native`, `declared` or `zero-rates` |

How a call ended decides what counts: `never_sent` costs nothing; `sent_unsettled` (dropped, killed, timed out) and `settled_no_usage` leave usage unknown or a lower bound; `settled` has measured usage.

**Where a price comes from**, first match wins (`resolveEffectivePricing`, `src/domains/providers/catalog.ts`):

1. The connection's `pricing` rates. Without `cacheRead`, cached tokens cost the `input` rate; without `cacheWrite`, writes cost 0. All zeros is free.
2. `pricing: free` on the connection.
3. A local runtime (llama.cpp, LM Studio, Ollama, vLLM, SGLang) is free.
4. The connection's own price list, as OpenRouter gives for your key, then the model catalog. A row with only zeros does not count, except an OpenRouter `:free` model.
5. Otherwise the cost is not measured.

LiteLLM and other compatible gateways stay unpriced until the connection declares `pricing`. `safety.limits.sessionCostUsd` (default 5, 0 for no limit) compares the priced spend.

Quota is separate: it is what the provider says about your account, shared by all sessions, and is never computed from tokens.

### Economics facts

Beside the cost, a call can carry what the provider charged, the extra charge to you, seat credits, energy, and the public API price of the same usage. `pancode telemetry cost`, `pancode usage` and `/usage` print the known ones on an `economy:` line, else `economy: not measured`. They need funding, plan or power facts declared under `funding` in the settings, never limit spending, and are left out of shares.

## Evidence

When a run settles, its assessment (trust status, findings, failure cause, gate verdicts) is written into the run's own journal as `evidence.assessed`, before the seal. There is no separate evidence store. `pancode evidence list` and `pancode evidence inspect <runId>` read it ([Evidence and memory](evidence-and-memory.md)).

## Catalog

The events in a journal. `src/core/telemetry/events.ts` has the schema, tier and content class of each.

| Subject | Events |
| --- | --- |
| Model calls | `call.started`, `call.settled`, `call.linked`, `cache.lane_fell_back`, `auth.refreshed` |
| Turns and messages | `turn.settled`, `turn.aborted`, `turn.continued`, `message.stepped`, `step_pipeline.settled`, `job.clock_resumed` |
| Session | `session.opened`, `session.resumed`, `session.forked`, `session.parked`, `session.closed` |
| Runs and fleet | `run.enqueued`, `run.started`, `run.settled`, `run.aborted`, `run.linked`, `run.usage_reported`, `run.feed_appended`, `route.decided`, `gate.decided`, `code_step.settled`, `fleet_step.settled`, `process.started`, `process.exited`, `worker.channel_failed`, `evidence.assessed` |
| Tools and safety | `tool.settled`, `tool.decided`, `approval.requested`, `approval.resolved`, `safety.judged`, `safety.loop_blocked`, `safety.tool_budget_exceeded`, `completion.evaluated`, `agent.status_changed`, `sandbox.launched`, `sandbox.uncontained` |
| Autonomy and budget | `autonomy.entered`, `autonomy.open_decision`, `autonomy.cap_reached`, `autonomy.resumed`, `autonomy.ended`, `budget.crossed`, `budget.held` |
| Context and memory | `prompt.compiled`, `context.snapshotted`, `context.fold`, `context.pruned`, `context.recalled`, `context.resumed`, `context.warning_raised`, `context.briefing_clipped`, `compaction.settled`, `memory.step_decided`, `memory.step_completed`, `memory.observation_recorded` |
| Settings, hooks, extensions | `config.snapshotted`, `config.changed`, `middleware.fired`, `middleware.hook_failed`, `surface.settled`, `hook.ran`, `system_one.decided`, `extension.binary_ran`, `skill.offer` |
| Journal | `journal.gap`, `journal.segment_closed`, `session.sealed`, `run.sealed`, `share.sealed` |
| Machine file or memory only | `quota.read`, `host.state_changed`; `health.sampled` |
| Research mode | `prompt.text_captured`, `request.captured`, `memory.traced`, `memory.observed`, `prompt.prefix_captured`, `call.timing_captured`, `provider.headers_captured` |

There is no separate audit log: decisions and approvals are these records, and `/views` lists them.
