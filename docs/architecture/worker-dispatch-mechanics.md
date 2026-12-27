# Worker dispatch mechanics

How a dispatched worker process starts, reports, is watched, is refused and is retried, for whoever has to diagnose
one. How to start and steer workers is in [Fleet dispatch](../guide/fleet-dispatch.md), what a worker is told in
[worker context](worker-context.md) and [prompt compilation](prompt-compilation.md#worker-prompt), and what a run
leaves on disk in [telemetry](telemetry.md).

## Worker process start and version check

PanCode starts one Node process per run from `dist/worker/entry.js`, on an SSH host through `pancode worker`. It has no
terminal, leads its own process group and has `AI_AGENT=pancode` in its environment. The first line on its stdin is the
`WorkerSpec`. The worker answers with an attestation: versions, connection, model, tools and a digest of the spec. The
model runs only after PanCode has compared that with the approved plan and sent `admit`.

| Failure at start | Meaning |
| --- | --- |
| `WorkerSpec version <n> is not one this worker reads` | the host runs another PanCode build (class `host-version`). Upgrade the older side. |
| `worker protocol mismatch: approved <n>, worker announced <n>` | the same, one step later |
| `<field> drift: dispatched <x>, worker announced <y>` | the worker resolved another connection, model or tool set than the plan; it is killed |
| `[worker] Missing worker attestation: peer exited before announcing its route identity` | the process died while loading; the lines above it say why |

A worker that does not announce itself within 60 seconds is refused. Source: `src/worker/main.ts`,
`src/domains/dispatch/worker-spawn.ts`, `src/domains/dispatch/worker-protocol.ts`.

## Worker output lanes: stdout and stderr

| Lane | Carries | Frame limit |
| --- | --- | --- |
| stdout | the run's events, one JSON object per line | 4 MiB |
| stderr | control frames after `@pancode-control/1 ` (heartbeat, ledger, permission requests), and free diagnostics | 16 KiB |
| stdin | the spec, then steers, permission decisions, ledger pages, hook answers | 1 MiB, 4 MiB queued |

The last 4,096 bytes of diagnostics are the run's `stderrTail`. The frame types are in
`src/lib/worker-wire/protocol.ts` and `src/engine/worker-events.ts`.

### `[worker] bulk output incomplete` and `[worker] bulk evidence incomplete`

Both lines mean that part of the run's event trail is lost, so the run cannot count as clean: an exit code 0 becomes 1.
The first comes from the worker, when its stdout could not take a frame. The second comes from PanCode, when it
received a broken or oversized frame, its queue overflowed, the worker was killed by a signal, or stdout was not read to
its end within one second after exit. Display frames such as streamed text may be dropped under load; frames that carry
evidence may not.

## Heartbeats, stalled workers and model stream stalls

A native worker sends a heartbeat every second, on stderr. Any frame counts as a sign of life.

| Silence | State | Effect |
| --- | --- | --- |
| up to 5 s | alive | |
| up to 15 s | stale | one warning |
| longer | dead | the worker's process group gets SIGTERM, 500 ms later SIGKILL; the run ends `stalled` and may retry |

An ACP agent sends no heartbeat. It is stalled after `stallTimeoutMs` of its `integrations.externalAgents.entries` entry
without an event (300000 by default), never while a question of it is open. A worker that waits for an approval keeps
beating.

A heartbeat does not show that the model answers. A model call that goes silent after its first output is aborted after
`chat.retry.streamStallMs` (180000 by default, `0` waits forever) and retried as a timeout. Source:
`src/domains/dispatch/heartbeat.ts`, `src/engine/stream-idle.ts`.

If PanCode disappears, a local worker aborts its run and exits within five seconds. A worker on an SSH host continues,
see [SSH recovery files](#ssh-recovery-files).

## Worker exit codes

| Exit | Meaning |
| --- | --- |
| 0 | the worker finished. Without a final answer the run still fails as `worker_final_output_missing`. |
| 1 | provider error, crash, or a typed limit; the [outcome code](../guide/fleet-dispatch.md#outcome-codes) says which |
| 2 | the worker could not start: spec refused, or runtime unknown |
| 3 | `permission_required`, see [Worker refusal limit](#worker-refusal-limit) |
| 254 | an SSH worker lost its stdout and continued from its spool |
| 255 | `ssh` itself failed to connect or lost its link |
| none | the process never ran: outcome `spawn_failed` |

## Worker refusal limit

The third refused command of a run ends its work. The worker gets one last reply without tools for its report, then the
run fails with exit 3 and `permission_required; permission refusal limit reached: the worker ended after 3 refused
commands with no approval route: 1) ...`, naming each command. Checks of that report still run, but the run stays
failed.

| Refusal | Counts |
| --- | --- |
| an execute call, or a shell command classed `system_modify` such as `sudo` | yes |
| a typed write outside the workspace, or any other tool | no |
| a denial by the safety judge or by the main agent of such a command | yes |
| a denial by you, or an approval that timed out | no |

`fleet.permissions.mode: fail`, or a timed-out approval with `fallback: fail`, ends the run at the first refusal,
without a report. Exit 3 never retries, and the main
agent cannot repeat the identical dispatch in the same turn: `dispatch duplicate blocked: this exact dispatch already
failed with permission_required in this user turn`. Change the scope, the route or the
[approval mode](../guide/fleet-dispatch.md#worker-permission-refusals), not the spelling of the command. Source:
`src/engine/worker-refusals.ts`, `src/engine/worker-run/permissions.ts`.

An identical call that was denied once in a run is denied again without a new card. An approval covers one call.

## Worker denial format

A denied command reads:

```text
permission denied by policy: <tool> `<command>` refused by rule <rule>; dispatched workers run non-interactively (fleet.permissions.mode=deny); <tool> requires <class> confirmation. <up to three reasons>
```

The command is redacted and cut at 200 characters. `<rule>` is the safety rule's id, or `autonomy` when no rule matched.
A denial that names no command is one that does not count toward the limit.

## Failure classification and retries

`classifyFailure` in `src/domains/dispatch/failure-classification.ts` gives each failed attempt one class. The class
decides whether PanCode retries and which part of the route the retry leaves.

| Class | When | Retry | Leaves |
| --- | --- | --- | --- |
| `operator-cancel` | cancelled | no | |
| `policy` | admission or budget refused it; also a used-up quota or credit, and a refusal by GitHub Copilot | no | |
| `permission` | exit 3 | no | |
| `model-quality` | evidence obligation unmet, `result_contract_invalid`, or a failed quality gate | yes; for an unmet obligation once | agent, model |
| `deterministic-task` | a typed limit or host check, a provider 4xx except 401, 403, 408 and 429, a context overflow, a missing runtime component, a Copilot sign-in | no | |
| `connection-auth` | 401, 403, `acp_auth_required`, `acp_account_verification_required` | yes | connection |
| `host-version` | the host runs another build | yes | host |
| `host-channel` | stalled, spawn failed, dead worker, exit 255 or a broken control channel | yes | host |
| `internal` | this machine read the worker's output too slowly, or nothing else fits | yes | |
| `provider-refusal` | the provider's content filter answered | yes | |
| `connection-rate-limit` | 429 | yes, after at least 1 s | connection |
| `connection-transient` | 408, 5xx, timeouts, connection errors, `overloaded_error` | yes | connection |
| `host-resource` | the provider's message names VRAM, GPU or out of memory | yes | host |
| `capacity` | the provider's message says overloaded, capacity or queue full | yes | host |
| `worker-runtime` | any other failure | yes | runtime |

A native worker reports the provider's status on stderr as `[worker] provider answered http <status>`, and that status
decides before any text. ACP and Claude SDK runs are classified by their error text.

### Why a failed run was not retried

The retry limit is `fleet.retry.maxRetries` (default 2). The delay starts at 500 ms, doubles, ends at 60 seconds, and is
never shorter than the wait the provider asked for. These rules stop a retry of any class; the run's outcome detail
carries the message:

| Message begins | Reason |
| --- | --- |
| `automatic retry suppressed because the failed attempt executed a potentially state-changing tool call` | the attempt may have changed files |
| `automatic retry suppressed because incomplete tool telemetry` | PanCode cannot rule that out |
| `automatic retry suppressed because a granted call may have run` | an approved call's outcome is unknown |
| `automatic retry suppressed because this external agent loop is one-shot` | Codex, Pi and OpenCode CLI workers never retry |
| `not started again on another host` | the worker on the first host may still run |
| `the provider wait exceeds the remaining retry budget or assignment deadline` | waiting would take too long |

A context overflow is retried once, on a route with a larger window, with the reason
`context-overflow: <old> -> <new> on <connection>/<model>`.

### Failover: where a retry may go

| Mode | Effect |
| --- | --- |
| `none` | same agent, connection, model and host. Every request with a pinned route or host, and every task of an approved plan. |
| `automatic` | the next target of the agent's route that is healthy, not tried yet and not resting. Every request without a pin. |
| `approved` | only a member of the approved candidates |

Only `none` can be asked for, with `routing.failover`. `connection-auth`, `connection-rate-limit`,
`connection-transient` and `worker-runtime` failures also make the route rest for new dispatches, see
[Failure classification and retries](../guide/fleet-dispatch.md#failure-classification-and-retries).

### Attempts and run ids

Each attempt is a new process with its own run id and its own sealed record. The first attempt's id is the assignment id:
`monitor` and `steer` accept it and reach the current attempt, and `collect` returns the last one with
`attemptRunIds`. A retry passes admission again, starts without the first attempt's grants, and has execution role
`recovery`.

## Run feed: what `fleet view --follow` reads

Every run writes `<stateDir>/runs/<runId>/feed.jsonl` while it runs: text, tool calls with outcome and duration, token
counts, approvals and refused results, secrets redacted. `pancode fleet view`, also from another terminal, and the
Agents panel read it. After 2 MiB only the opening, result and end rows are added, behind a `journal_truncated` row.
`fleet.history.journal: false` turns it off for later runs. The feed goes when the run leaves the ledger; the sealed
[run record](telemetry.md) is separate. Source: `src/domains/dispatch/run-feed.ts`.

## SSH recovery files

A run on an SSH host keeps its recovery state in `<stateDir>/runs/<runId>/` on this machine, readable only by you. Do not
edit or delete these files while `pancode fleet hosts list` says that a job still needs its host.

| File | Holds |
| --- | --- |
| `delivery.json` | phase, reason code and progress of the delivery |
| `token.enc`, `receipt-key.pem` | the keys that decrypt the remote copy and permit its deletion |
| `recovery.claim` | which PanCode process is recovering the run |
| `stage/` | encrypted data on its way here |
| `apply-intent.json` | the landing of returned edits, so a crash can resume it |

| Phase in `delivery.json` | Meaning |
| --- | --- |
| `prepared`, `admitting`, `live`, `reconnecting` | the run is starting, running or out of reach |
| `staged`, `verified`, `grading`, `settled`, `sealed`, `receipt-pending` | the result is here and is being finished |
| `confirmed` | done, and the host has deleted its copy |
| `expired` | the host no longer has its copy, after eight hours or a restart |
| `incomplete`, `conflict` | the copy is damaged or contradicts what is here; `reasonCode` says how |

Returned edits land as a fast-forward of the task worktree. When that worktree changed in the meantime they are `held`
and both copies stay. What you see and what survives is in
[Single-host SSH recovery](../guide/fleet-dispatch.md#single-host-ssh-recovery). Source:
`src/domains/dispatch/delivery-state.ts`, `src/domains/dispatch/delivery-return.ts`.
