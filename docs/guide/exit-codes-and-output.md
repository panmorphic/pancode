# Exit Codes and Machine-Readable Output

How a script or CI job reads PanCode: the exit code of every command, what goes to stdout and stderr, where startup flags may stand, and the JSON that `pancode run` and other commands print. What each `run` flag does is in [Headless run flags](commands-and-modes.md#headless-run-flags) and `pancode run --help`.

## Exit code contract

| Code | Meaning |
| --- | --- |
| `0` | Success. Also `--help`, `--version`, `--dry-run`, and a `reset` or `uninstall` you declined at the prompt. |
| `1` | The work started and failed, or the named thing does not exist. |
| `2` | Usage, configuration or admission refusal: nothing started and no model was called. |
| `3` | An approval was needed that nobody could give, or the safety judge stopped a yolo run. |
| `4` | A spending, request, tool-call or autonomy limit was reached. |
| `5` | `run --answers` met a question its file does not answer. |
| `75` | Busy or still running; try again later. |
| `124` | `--timeout` expired. The model is told once when the last minute begins, or the last quarter of a limit under 4 minutes. |
| `129`, `130`, `143`, `149` | Ended by SIGHUP, SIGINT (Ctrl+C), SIGTERM, or Ctrl+Break on Windows. |
| `141` | The reader closed stdout, as in `pancode run ... \| head -1`. The run stops. |

The codes are in [exit-codes.ts](../../src/core/exit-codes.ts). `fleet events` gives `3` and `4` its own meaning ([below](#exit-codes-of-other-commands)). `pancode` exits 1 at once on Node.js below 24.7.0 and on 26.0.0 to 26.15.0 ([pancode.cjs](../../bin/pancode.cjs)).

### Which cause gives which exit code in pancode run

Under `--output-format json` or `stream-json` the last document names the reason in `outcomeDetail` and `causes[].code`. When several hold, the first in this order decides the exit code ([run-json-schema-v2.ts](../../src/cli/modes/run-json-schema-v2.ts)).

| Exit | Cause | When |
| --- | --- | --- |
| `129`, `130`, `143` | `interrupted` | A signal ended the run. |
| `124` | `deadline` | `--timeout` expired. A SIGTERM from outside still gives 143. |
| `141` | `reader_closed` | stdout was closed. A run started with `--idempotency-key` goes on. |
| `2` | `unknown_flag`, `flag_conflict`, `empty_task` | A flag `run` does not know, two that exclude each other, or no task. |
| `2` | `task_file_conflict`, `task_flag_conflict`, `task_authority` | With `--task-file`: the task text also stands on the command line, a key is also given as a flag, or a key needs `--trust-task-file`. |
| `2` | `not_configured` | No usable route, or `--require-priced` with an unpriced one. |
| `2` | `schema_unsupported` | The host cannot enforce the `--output-schema`, or cannot read it. |
| `2` | `session_live` | The resumed session is open in another process. |
| `2` | `idempotency_conflict`, `io` | The key belongs to another request; a file or channel cannot be opened. |
| `2` | `not_started` | Any other refusal before work, such as an unknown session, a bad `--answers` file, or `--sandbox required` without an OS sandbox. |
| `5` | `unscripted` | See [Script the author with --answers](commands-and-modes.md#script-the-author-with---answers). |
| `3` | `permission_required` | `--on-permission fail` met an ask, or a `--agent` worker hit its [refusal limit](fleet-dispatch.md#worker-permission-refusals). By default a refused ask goes back to the model and the run continues. |
| `3` | `judge_streak` | The safety judge blocked too many calls of a yolo run. |
| `4` | `session_cost_ceiling`, `max_cost_usd` | `safety.limits.sessionCostUsd` or `--max-cost-usd` was reached. The cause's `refusal` holds the limit, the spend and the unpriced calls. |
| `4` | `autonomous_cap` | A yolo run reached `autonomousToolCalls`, `autonomousMinutes` or `autonomousTokens`. |
| `4` | `max_requests`, `max_tool_calls` | The flag of that name was reached. |
| `1` | `model_unavailable`, `served_model_mismatch` | The connection does not list the model, or answered with another one. |
| `1` | `provider_error`, `context_overflow` | The provider failed, or the request no longer fits the context window. |
| `1` | `no_answer` | The turn ended without an answer, or on a tool call written as text. |
| `1` | `missing_output` | A file named with `--output` does not exist at the end. |
| `1` | `exploration_stalled` | An unattended yolo run only read, past every note. |
| `1` | `schema_mismatch` | The answer does not match `--output-schema`, after one repair turn. |
| `1` | `verify_failed` | `--fail-on-verify` and a `--verify` check failed, timed out or could not run; or a check the task named failed and did not pass afterwards. |
| `1` | `verdict_failed` | A `--agent` verifier's verdict is `fail`, or a check failed after the worker's last edit. |
| `1` | `noop` | A call was blocked, or a dispatch started no worker, and nothing changed. With `--fail-on-noop` also when tools ran and none succeeded. Never with `--turn-mode answer` or `proposal`. |
| `1` | `limitation` | The agent recorded a limitation whose reason is not `no-runner`. |
| `1` | `dispatched_worker_failed` | A worker the main agent dispatched did not deliver, whatever the worker's own exit was. |
| `1` | `canceled`, `worker_failed` | `--agent` only: `fleet cancel` stopped the worker, or it failed. |
| `1` | `output_write_failed` | The `-o` file could not be written. |
| `1` | `incomplete` | `--exit-code` and the completion is `partly_done` or `not_done`, or a check failed and nothing was declared. |
| `1` | `run_failed` | Everything else, such as an answer cut off by the output token limit. |

`run --agent` passes a worker's 0, 2, 3 and 4 through and turns every other failure into 1. Why a worker failed is its `outcomeCode`: see [Outcome codes](fleet-dispatch.md#outcome-codes).

### Messages when a run stops: budget_ceiling, autonomous-cap, judge-streak, exploration_stalled

These lines end a run on stderr. The last three end with `` review it, then `pancode run --continue "<prompt>"` resumes with a fresh window ``, followed by the decisions the run left open.

- `budget_ceiling: session priced spend <spent> reached the <limit> ceiling; raise safety.limits.sessionCostUsd`. The setting defaults to 5 USD; 0 removes the ceiling.
- `budget_ceiling: this run's priced spend <spent> reached its --max-cost-usd <limit> cap`. Earlier spend of the session is not counted.
- `pancode run: autonomous-cap: YOLO paused at the <limit> after <N> tool calls, <M> min, <T> cap tokens`
- `pancode run: judge-streak: the safety judge blocked too many calls (<detail>), so YOLO ended the run after ...`
- `pancode run: exploration_stalled: <detail>, so YOLO ended the run after ...`

In spend, `~$1.20 est` is an estimate and `$1.20 +?` leaves out calls without a price. Unpriced calls never count toward a limit.

### Exit codes of other commands

A command not listed here uses 0, 1 and 2 as in the first table.

| Command | Codes |
| --- | --- |
| `fleet run` | As the causes above: 124 at `--timeout`, 4 at `--max-cost-usd`, 2 for an invalid playbook. |
| `fleet wait` | The fleet's own exit code once it seals, `1` when its owner died, `75` when `--timeout` expires first. |
| `fleet cancel` | `0` sealed, `75` accepted and still settling, `1` failed or nothing matched. |
| `fleet verify --exit-code` | `0` verified, `1` failed or unavailable, `75` pending. Without the flag a printed state exits 0. |
| `fleet events` | `0` sealed and intact, `1` broken or unreadable, `3` intact and not sealed yet, `4` `--follow` stopped because the fleet can no longer seal. |
| `run --result`, repeated `--idempotency-key` | The first run's code, `75` while it has no result, `1` when it died or is not kept. |
| `arena`, `climb`, `resume` | `0` every round ran, `1` failed or too noisy to start, `4` cost limit, `124` time limit. |
| `playbook validate` | `0` valid, `2` invalid. |
| `config get`, `set`, `unset` | `1` not set in that scope, or a file error; `2` unknown path or invalid value; `75` settings are locked. |
| `telemetry verify` | `0` only when the seal verifies; `1` also for an unsealed scope. |
| `telemetry share`, `report --share` | Sending is turned off in this build and exits `2`. |
| `report` | `3` when a likely duplicate or a newer release stopped it; the draft is saved. |
| `session remove` | `1` when you decline. |
| `uninstall`, `reset` | `2` without a terminal and without `--yes`; `1` when something could not be removed. |
| `upgrade`, installer, launcher | `75` while other PanCode processes or another installer hold the install. |
| `configure` | `130` when you leave before a first connection is saved. |

## `--help` and flag positioning

`--help` exits 0, writes to stdout and starts nothing. `pancode --help --all` lists every command, `pancode help run --topics` prints the long notes on `run`, and `pancode help --json` prints every command with its flags, stdin use, effects and outputs.

### Flag positioning

A startup flag before a subcommand belongs to the interactive session. In the wrong place it is refused with exit 2 and a message that names the right place ([index.ts](../../src/cli/index.ts), [argv.ts](../../src/cli/argv.ts)).

| Flags | Where they may stand |
| --- | --- |
| `--api-key`, `--no-context-files` (`-nc`), `--no-mcp` | Only before `run` or `acp`, or with no subcommand. |
| `--skill`, `--no-skills` | Before `run` or `acp`, after `run`, or with no subcommand. |
| `--autonomy`, `--allow-tools`, `--deny-tools`, `--delegate-tools`, `--attach` | After `run` or `acp`, or with no subcommand. |
| `--route`, `--routes`, `--model`, `--thinking`, `--max-context-tokens`, `--resume` (`-r`), `--continue` | After `run`, or with no subcommand. `-c` is short for `--continue` only with no subcommand. |
| `--session-file`, `--persist` | Only with no subcommand. `--persist` does not go with `--api-key`. |
| `--version` (`-v`), `--help` (`-h`) | Before a subcommand they answer for `pancode`; after it they belong to the subcommand. |
| `--config-dir`, `--data-dir`, `--state-dir`, `--cache-dir` | Only `pancode fleet view`. Elsewhere set `PANCODE_HOME` or `PANCODE_*_DIR` ([Environment variables](environment-variables.md)). |

## Streams and headless `run` behavior

`pancode run` writes only the answer to stdout, or the JSON you asked for. Everything else goes to stderr ([print.ts](../../src/cli/modes/print.ts)).

- **Stdin** is read only when you pass `-`.
- **Last line.** Text mode ends with `pancode run: session <id> · <outcome> · <N> requests · <in> in/<out> out tokens · <cost or unpriced>` on stderr.
- **`Not verified:`** follows the answer on stdout when the host knows something was left unchecked: no passing check after the last change, no test, lint or build declared, a failed or unavailable check, a missing output file, or reads refused by the turn's observation budget. A run with `--output-schema` prints no such block.
- **`-o <path>`** gets the final answer, or the validated JSON, only when the run exits 0. An old file there is deleted at the start.
- **Permission asks.** An ask nobody can approve is refused with `pancode run cannot confirm permission requests; rerun interactively to approve this action.`, and the model goes on.
- **`--verify "<cmd>"`** runs after the turn and is reported on stderr and in `verify.checks`. It changes the exit code only with `--fail-on-verify`.

### The observed line and what counts as a check

In text mode a run that called a tool ends with one stderr line of what the host saw. It changes neither stdout nor the exit code ([headless-observed.ts](../../src/cli/modes/headless-observed.ts)):

```text
pancode run: observed: 14 tool calls, 0 refused · 2 writes · check passed: npm test · completion done
```

It names at most three checks, writes or commands per list. The other parts are `write failed`, `check failed`, `unclassified command failed`, `<N> unclassified commands ran after a standing check`, `no checks declared in the workspace`, `missing a passing check for the last change` and `no check observed after the last write`.

- A later write cancels an earlier passing check. Run checks last.
- A script run with `python`, `node`, `bash` or `sh` by a relative path counts as a check when `check`, `checks`, `test`, `tests`, `verify` or `verification` is a whole word of its file name: `python3 verify_stencil.py`, `node scripts/test.mjs`. `node codemod.mjs` and `./verify.sh` are unclassified and settle nothing.
- Run a check as its own command. `cargo build && ./target/debug/app` gives no pass and cancels a standing one.
- `npm test; echo "EXIT=$?"` is judged by the status it echoes.

### Failures before output starts

With `--output-format json` or `stream-json`, a run that fails before its turn, a usage error included, still writes the `run_end` document with the cause. Stdout is never empty.

### The `run_end` frame

`run --output-format json` prints one `run_end` document; `stream-json` ends with the same document. `pancode schema run-result` prints its JSON Schema. Judge success by its `exitCode` and `outcome`, not by `agent_end`.

```json
{"type":"run_end","schemaVersion":3,"mode":"main","runId":"...","sessionId":"...","pid":4242,"cwd":"/work/repo","pancodeVersion":"...","startedAt":"...","endedAt":"...","durationMs":8120,"exitCode":1,"outcome":"failed","outcomeDetail":"noop","causes":[{"code":"noop","message":"..."}],"answerDelivery":"none","result":{"text":"","artifacts":[]},"verify":{"requested":0,"checks":[]},"dispatch":{"runs":[],"live":[],"undelivered":[]},"timings":{"sessionReadyMs":410,"firstRequestMs":620,"firstTokenMs":1480}}
```

`outcome` is `succeeded`, `failed`, `canceled`, `timed_out`, `previewed` (`--dry-run`) or `displayed`. A field without a value is left out, never `null`.

| Field | Content |
| --- | --- |
| `result.text` | The answer as text mode prints it. With `--output-schema`, `result.structured` is the validated object. `result.artifacts` is always empty. |
| `answerDelivery` | Main runs: `delivered` for a whole answer of a successful run, `truncated` when the output limit cut it, else `none`. It says nothing about checks. |
| `route` | The `connection` and `model` that answered. |
| `usage` | `main`, and when present `side` (judge, memory), `children` (workers) and `total`, each with `facts` and `economy`. `--full-usage` adds call ids, sums and `economics`. |
| `tools` | `calls`, `refused`, `writes`, `failed`, `failedWrites`. |
| `safety` | `decisions` counts `allowed`, `blocked`, `guardBlocked` and `permissionRequested` calls. `blockedAttempts` lists the blocked calls and `judgeAllowedAttempts` the asks the safety judge allowed. Asks refused because nobody could answer appear only as a count. |
| `verify.checks` | One entry per `--verify`, in order: `command`, `status`, `exitCode`, `durationMs`, `ranAfterLastEdit`, `base`. `status` is `passed`, `failed`, `not_implicated` (the starting commit fails the same way), `timed_out`, `unavailable` or `skipped` with a `reason`. |
| `dispatch` | `runs` the main agent dispatched, or the one result under `--agent`; `live` and `undelivered`; `superseded` for failed runs a later dispatch of the same task delivered. |
| `limits` | The limits you gave, and whether unpriced calls make `--max-cost-usd` inexact. |
| `completion` | See the next section. |
| `notRetried`, `worktree` | `--agent` only: why a failed run was not retried, and the kept task worktree. |
| `scriptedAnswers` | `--answers` only: each answer given, then each rule that matched nothing (`unused: true`). |
| `plan` | `--dry-run` only: route, tools, autonomy, sandbox, limits and prompt. |
| `parentSessionId` | The session a `--fork` run branched from. |

### Completion and `--exit-code`

`completion` in `run_end` says how the agent declared the task ended, through its [`finish`](tool-usage.md#finish-declare-how-the-turn-ended) tool, and what the host makes of it. It is never read from the answer text.

```json
"completion":{"declared":true,"claimed":"done","assessed":"partly_done","state":"partly_done","facts":["unvalidated_mutation"],"limitations":[],"unverified":[]}
```

- `claimed` is `done`, `partly_done` or `not_done`. `assessed` and `state` are the host's reading, which can only lower the claim.
- A `done` becomes `partly_done` over an open fact: `unvalidated_mutation`, `failed_check`, `unavailable_check`, `uncollected_run`, `open_task`, `observation_budget`, `missing_output`, and under `--agent` `refused_check`. `no_checks_declared` lowers nothing.
- Without a declaration `declared` is `false`, `claimed` is `null` and `state` is `unknown`.
- `--verify` checks count: when all pass, `unvalidated_mutation` goes away; one that fails puts `failed_check` in its place; one that could not run adds `unavailable_check`.
- A `--agent` worker declares through its exit: 0 is `done`, anything else `not_done`.

`--exit-code` makes a run that would exit 0 exit 1 with cause `incomplete` when `state` is `partly_done` or `not_done`. `done` and an undeclared run keep 0. Without the flag the completion changes no exit code.

### stream-json frames

`run --output-format stream-json` prints one JSON object per line: `session` first, `run_end` last. `pancode schema run-events` prints the schema. Ignore a `type` you do not know.

| Frame | Content |
| --- | --- |
| `session` | `schemaVersion: 3`, session id, route. `pending: true` when no session was opened. |
| `text_delta`, `thinking_delta` | New text only. |
| `message_end`, `turn_end` | `message_end` gives lengths instead of the streamed text; `turn_end` repeats the answer text. |
| `tool_execution_start`, `_update`, `_end` | A call through the gateway has the inner tool's name and `via: "gateway"`. `toolCallId` is PanCode's own `tc_<turn>_<n>`; the provider's is `providerToolCallId`. |
| `dispatch_scope_notice`, `dispatch_settlement` | A notice about a worker; runs that were still live or did not deliver. |
| `steer` | One per `--steer-channel` line: `queued`, `accepted` or `refused`. |
| `autonomy`, `verify` | Before `run_end`, when they apply. |

### Dispatched agent output (`pancode run --agent`)

In text mode `run --agent <recipe>` prints the worker's answer, then what is open, then one `result:` line ([run-output.ts](../../src/cli/run-output.ts)):

1. The answer, or the words of the worker's report when it wrote no prose.
2. `Failed checks:` with each check that ran and failed.
3. `Not verified:` with what the report leaves unchecked.
4. `Failed: <reason>` and `Not retried: <reason>`, when the run failed.
5. `Finished with a caveat: <reason>`, when it exits 0 after refused calls or with an answer in the wrong form.
6. `result: <runId> agent=<id> exit=<n> connection=<id> model=<model> tokens=<n> ... start=<iso> end=<iso>`, with `verdict=`, `failed_checks=`, `verification=unverified not_verified=<n>` and `error=` when they apply.

As JSON, the same words are in `result.text`, the full record in `dispatch.runs[0]` and its report in `dispatch.runs[0].output.structured`.

- **Refused with `--agent`** (exit 2): `--autonomy` (use `--read-only`), `--attach`, `--resume`, `--fork`, `--name`, `--turn-mode`, `--allow-tools`, `--deny-tools`, `--delegate-tools`, `--no-delegate`, `--fail-on-noop`, `--verify`, `--fail-on-verify`, `--exit-code`, `--on-permission`, `--dry-run`, `--max-requests`, `--max-tool-calls`, `--answers`, `--output`, `--systemone`, `--idempotency-key`, and image attachments. `--continue` needs a run id and continues an ACP agent's session.
- **Only with `--agent`**: `--record`, `--runtime`, `--tool-profile`, `--require`, `--worktree`, `--review`.
- **`--output-schema`** checks a free-text answer, or the `summary` of a change report such as `coder`'s. Every other recipe exits 2 with `schema_unsupported`.

## JSON output of other commands (`--json`)

Most commands take `--json` and print one document. When such a command cannot produce it, stdout has the error and stderr the same text ([json-out.ts](../../src/cli/lib/json-out.ts)):

```json
{"version":1,"ok":false,"error":{"code":"not_found","message":"no fleet root matches 'x'; run 'pancode fleet list' to list roots"}}
```

`error.code` is one of the `errorSlugs` that `pancode help --json` lists. `pancode schema <name>` prints a JSON Schema for `run-result`, `run-events`, `task`, `help` and `fleet-result`.

A program can rely on these: `session list`, `session start` and `session attach`, the result and the events of `run` as their schemas state them, the task file, `help`, and the fleet result. Their fields keep name and meaning, and new ones may be added, so ignore a field you do not know. The JSON of every other command may change in any release.

| Command | Document |
| --- | --- |
| `fleet run --output-format json\|stream-json`, `fleet wait --json` | One `fleet_end` with `rootId`, `exitCode`, `completion`, `verdict`, `usage`, `cost`, `causes` and a kept `worktree`. `stream-json` prints `fleet_started`, `step_dispatched` and `step_settled` before it. `fleet run --detach` prints `fleet_accepted`. |
| `fleet status` | `generatedAt`, `admission.state` (`open` or `draining`), `running`, `roots`, `retrying`, `runs`, `totals`. |
| `fleet events` | The journal's lines as stored; `--follow` until the fleet is sealed. |
| `fleet verify` | `runId`, `state` (`pending`, `verified`, `failed`, `unavailable`), `reason`, `axes`. |
| `doctor` | `ok`, `fix`, `deep`, `findings[]` with `ok`, `level`, `name`, `detail`. |
| `paths` | `config`, `data`, `state`, `cache`, `install`, `installActive`, `launcher`, `project`, `tracking`. |
| `routes` | `activeSet`, `routeSets`, `rows[]` with `role`, `status`, `targetText`, `origin`, `fallbacks`. `--why <role>` explains one. |
| `connections`, `models`, `agents` | `{connections: [...]}`; `models` and `agents` print a bare array. An expired sign-in has `authExpired: true`. |
| `config get`, `set`, `unset` | `path`, `scope`, `value`, `source`, `file`; `removed` for `unset`. |
| `session list` | `stateDir`, `staleAfterMs`, `sessions`, `malformed`, `clockOffsetMs`. A row has `id`, `cwd`, `state` (`live`, `stale`, `terminating`, `saved`), `live`, `saved`, `attachAvailable`, `persistent`, `host`, `pid`, `surface`, `startedAt`, `createdAt`, `endedAt`, `lastActivityAt` and `control`, and when known `name`, `model`, `connection`, `activity`, `ageMs` and `skewMs`. `--include-saved` adds the saved sessions, and `firstMessagePreview`, `messageCount` and `hasModelTurn`, which it reads from each session's ledger. |
| `session attach` | One event per line; stdin takes one JSON command per line. |
| `upgrade`, `reset`, `uninstall` | `command`, `title`, `status` (`success`, `skipped`, `dry-run`, `error`), `items`, `steps`, `warnings`, `errors`, `advice`. |
| `telemetry doctor` | `mode`, `consent`, `latestSession`, `seals`, `failures`. |
| `telemetry verify` | `path`, `status` (`verified`, `unsealed`, `failed`); for an archive `manifest` and `scopes`. |
| `arena`, `climb` | One contest with `id`, `state`, `pick`, `rounds`, `spentUsd`, and `exitCode` when it ran. A round that waits for your vote names no model. |
