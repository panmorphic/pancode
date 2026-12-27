# Automate with pancode run

Run one task from a script or CI job, read its exit code, and parse its JSON output.

## Run one task from a script

`pancode run` does one task and exits. The answer goes to stdout; progress, warnings and errors go to stderr.

```sh
pancode run --timeout 15m --max-cost-usd 2 --exit-code \
  "The parser test fails. Make the smallest fix and run that test. Do not commit."
echo "exit $?"
```

Nobody can answer a question here, so what would need your approval is refused and the work goes on without it. Name the actions the job may take, such as "commit the fix, do not push": the safety judge decides from those words.

## See it before you pay for it

```sh
pancode run --dry-run "Summarize the open TODO comments."
```

This prints the model, the tools, the autonomy level, the sandbox and the limits of the run, and each part of the system prompt with its source. It calls no model.

## Choose the model

Without options the run uses your `main` route. `--model <id>` changes the model for this run, `--route main=<connection>/<model>` the connection too, and `--routes <set>` a whole saved set.

A connection that bills per token is refused, because `safety.meteredCalls` is `ask` and nobody is there to ask. Use a subscription or a local model, or set `safety.meteredCalls: allow` in the user settings of the account that runs the job. A project's settings cannot allow it.

## Bound the run

| Flag | What it does |
| --- | --- |
| `--timeout 15m` | Stops the run and exits 124. A bare number is seconds |
| `--max-cost-usd 2` | Stops when priced spend reaches the amount. Calls already on their way still count, and models without a price are not bounded |
| `--require-priced` | Refuses to start when a route has no price |
| `--max-requests`, `--max-tool-calls` | Cap the main agent's model requests and tool calls |
| `--read-only` | Refuses every write to your project |
| `--allow-tools`, `--deny-tools` | Say which tools exist for this run |
| `--no-delegate` | Starts no workers |
| `--on-permission fail` | Ends the run at the first request nobody can approve, with exit 3 |
| `--autonomy yolo` | Does not end the turn to wait for you. Still contained by default |

Without a flag, your settings apply. By default a session may spend 5 USD on priced models.

## Make the result count

A finished run is not yet a correct one. Three flags turn a doubt into a failing job:

```sh
pancode run --exit-code --verify "npm test" --fail-on-verify --output report.md \
  "Fix the flaky login test and describe the cause in report.md."
```

`--verify` runs your command after the turn, and `--fail-on-verify` makes its failure exit 1. `--exit-code` exits 1 when PanCode assesses the work as partly done or not done. `--output` names a file that must exist at the end. Without these flags such a run still exits 0.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | The run finished |
| `1` | It failed: no usable answer, no reachable model, refused actions and nothing changed, a failed `--verify`, or unfinished work with `--exit-code` |
| `2` | Nothing started: an unknown flag, connection or agent, an empty task, or a session another process holds |
| `3` | Permission: a worker or the safety judge stopped the run, or `--on-permission fail` applied |
| `4` | A limit: spend, requests, tool calls, or the caps of an unattended yolo run |
| `5` | An `--answers` file did not cover a question only the author may answer |
| `75` | Try later: an upgrade is running, or a keyed run has no result yet |
| `124` | `--timeout` ran out |
| `129`, `130`, `143` | A signal ended it |

## Read the output in a program

`--output-format json` prints one document. The answer is in `result.text`; `exitCode`, `outcome` and `causes` say how it ended.

```sh
pancode run --read-only --output-format json "Which test command does this repo use?" > run.json
jq -r '.result.text' run.json
jq -r '.outcome, .causes[]' run.json
```

`answerDelivery` says whether the answer arrived whole (`delivered`), was cut (`truncated`) or is missing (`none`). `-o <file>` also writes the answer to a file when the run exits 0, with every output format.

`--output-format stream-json` prints one event per line as it happens and the same document last. Read each line's `type` and skip the kinds you do not know, because new ones appear. `pancode schema run-result` prints the schema.

To get data instead of prose, pass `--output-schema <file.json>`. The answer is then one JSON object checked against your schema, and a mismatch exits 1.

## Input, sessions and retries

- `pancode run -` reads the task from stdin. `pancode run "<task>" -` adds stdin after the task. A pipe without `-` is ignored.
- `--continue` adds a turn to the last session of the folder, `--resume <id>` to a certain one. `--fork` leaves the original as it is.
- `--idempotency-key <key>` with `--output-format json` makes a retry safe. The same key and the same request give back the first run instead of paying twice.
- `--task-file <file>` reads the task and its options from one JSON file.
- `--answers <file.yaml>` answers the questions only the author may answer.

## Limits

- A run cannot ask you anything. A task that depends on a decision belongs in a session.
- A spending limit counts models with a known price. A local model and a subscription add nothing to it.
- A model can state something wrong and exit 0. Add `--verify` with a check of your own.

[Script PanCode in CI](/tutorials/script-pancode-in-ci.html) builds a whole job from these parts. [Run headless tasks within limits](/tutorials/run-it-unattended-within-limits.html) shows recorded runs.
