Panos runs the tests, then edits the parser once more and says it is done. The tests did pass. They passed on code that no longer exists. Accounting is the part of PanCode that keeps such facts apart.

## What PanCode keeps count of

This page describes PanCode 0.9.20, read from its source.

Every tool call is sorted by what it does to the project: a check, an inspection, a change, or unknown. A change sets aside the passes that came before it. So the question is never just whether a test passed, but whether anything changed since.

When a turn ends, PanCode compares what Panos claims with what the calls show. A change nobody checked can turn a claimed `done` into `partly_done`. The wording of the reply plays no part in it.

What happened is written down once. Each worker run ends with one record of its result, its checks and its use of tokens, and the screens read that record instead of adding up their own. A number is marked as measured, estimated or unknown. An unknown stays unknown and is not counted as zero.

A check that compares numbers leaves a **claim** behind: these results agreed within this tolerance, at this commit, with these inputs. If the same check later says the opposite under the same conditions, both are shown as a contradiction.

## Source map

::: compare
| Mechanism | Source | On by default? | Setting |
| --- | --- | --- | --- |
| Check, inspection or change | [check-classifier.ts](../../../src/domains/safety/check-classifier.ts) | Yes | None |
| Passes set aside by a change | [run-effects.ts](../../../src/domains/safety/run-effects.ts) | Yes | None |
| Claimed against observed | [finish-contract.ts](../../../src/domains/safety/finish-contract.ts) | Yes, as advice | `PANCODE_RIGOR` |
| How much evidence is asked for | [rigor.ts](../../../src/domains/safety/rigor.ts) | `normal`; `high` with a quality policy, a validation contract or contained YOLO | `PANCODE_RIGOR` |
| What a worker says it ran | [validation-grounding.ts](../../../src/domains/dispatch/validation-grounding.ts) | Yes | None |
| One record per run | [run-settlement.ts](../../../src/domains/dispatch/run-settlement.ts) | Yes | None |
| Seal over the record | [seal.ts](../../../src/domains/telemetry/seal.ts) | Yes | None |
| Comparison of numbers | [numeric.ts](../../../src/domains/safety/checks/numeric.ts), [reproduce.ts](../../../src/domains/safety/checks/reproduce.ts) | When you declare one | `.pancode/verifiers.yaml` |
| Claims and contradictions | [edges.ts](../../../src/domains/claims/edges.ts) | With such a check | None |
| Spending limit | [budget.ts](../../../src/domains/scheduling/budget.ts) | Yes | `safety.limits.sessionCostUsd` |
:::

With `normal` rigor an unchecked change is reported. With `high`, Panos is asked again to run the check or to state why it can't.

## What the source does not promise

- A command PanCode cannot sort neither counts as a check nor sets one aside. If a script of your own changes a file, an older pass can look current. PanCode lists such commands so you can see that they ran.
- Sorting works on the text of a command. A check with an unusual name may need to be declared.
- PanCode judges its own work here. A seal shows that a record was not damaged, [not who wrote it](/research/sealed-run-records.html).
- A passing check says what it tested, and nothing about the rest.

## Check the final files

In a project you trust, ask PanCode to [run the check](/tutorials/check-a-change-against-your-repository.html) after the turn. The command you give `--verify` runs on the host, outside the sandbox.

```sh
pancode run "Fix the failing parser test" \
  --verify "npm test" --fail-on-verify --exit-code \
  --output-format json
```

In `verify.checks`, `ranAfterLastEdit` tells you whether Panos itself ran the check after its last edit. `status` is the result of the separate run on the host.

Compare `completion.claimed` with `completion.assessed`. `--fail-on-verify` makes failures and timeouts fail the job. `--exit-code` also catches `partly_done` and `not_done`.

To read the claims of a project, contradictions included, run `pancode claims`.

## Planned evaluation

**Planned, not yet run.** We'll try late edits, missing tests, [numerical drift](/research/scientific-and-hpc-workflows.html) and impossible requests with `PANCODE_RIGOR` set to `normal` and `high`. We'll count both unsupported claims that PanCode accepts and valid claims it rejects.

## Take part

[Report a missed edit](https://github.com/panmorphic/pancode/issues) with the order of writes and checks, or [contribute a regression test](../../../CONTRIBUTING.md).
