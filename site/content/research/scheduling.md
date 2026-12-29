A reviewer can agree with a coder for the wrong reason. If both rely on a test that skips empty input, neither may notice a parser that crashes on an empty file. Scheduling is the part of PanCode that decides who works, where, and whose word counts.

## How PanCode runs other agents

This page describes PanCode 0.9.20, read from its source.

A piece of work handed to another agent is a run. Its role fixes what it owes before it starts. A coder owes a change, or a stated reason for none. A checker owes commands that ran. A reviewer owes a verdict that cites evidence.

PanCode grades each run against facts it observed itself, not against how the reply is worded. One table of rules gives the verdict, the first rule that fails decides it, and every rule's answer is kept with the run. A run that missed what it owed gets one more try, on another model from the same route, if the route lists one.

With `review: true` on a [dispatch](/docs/guide/fleet-dispatch.html), a read-only reviewer gets the coder's reply, the diff and the results of the checks PanCode ran. A pass that cites none of it does not count. A fail sends the patch back, a limited number of times.

A worker with its own copy of the project returns its change as a branch. PanCode holds the merge back when a check failed, and when the diff removes existing tests, unless you asked for that. If the only passing tests are ones the worker wrote itself, a second reader compares them with the task. When they miss a requirement, the change is not merged.

## Source map

::: compare
| Mechanism | Source | On by default? | Setting |
| --- | --- | --- | --- |
| What a run owes | [obligation.ts](../../../src/domains/dispatch/obligation.ts) | Yes | None |
| The verdict | [grading.ts](../../../src/domains/dispatch/grading.ts) | Yes | None |
| Second try on another model | [retry-route-plan.ts](../../../src/domains/dispatch/retry-route-plan.ts) | Yes, if the route lists one | `fleet.retry.maxRetries` |
| Review | [evidence-packet.ts](../../../src/domains/dispatch/evidence-packet.ts), [gate-decisions.ts](../../../src/domains/dispatch/gate-decisions.ts) | When you ask | `review` on a dispatch |
| Checks PanCode runs itself | [host-verification.ts](../../../src/domains/dispatch/host-verification.ts) | When checks are declared | `.pancode/verifiers.yaml` |
| A failed check tried on the code before the change | [host-verification-replay.ts](../../../src/domains/dispatch/host-verification-replay.ts) | With bubblewrap, for work in its own copy | None |
| Second look at tests a worker wrote itself | [attempt-verify.ts](../../../src/domains/dispatch/attempt-verify.ts) | Yes | None |
| Merge or hold | [merge-gate.ts](../../../src/domains/dispatch/merge-gate.ts) | Yes | None |
| One group of writers in a checkout | [writer-set.ts](../../../src/domains/dispatch/writer-set.ts) | Yes | None |
| Slots per machine and model | [capacity-lease.ts](../../../src/domains/dispatch/capacity-lease.ts) | Yes | `fleet.concurrency` |
| Move past a full or limited model | [route-smart-order.ts](../../../src/domains/dispatch/route-smart-order.ts) | Yes, with several targets | None |
| Resume a playbook | [fleet-resume.ts](../../../src/domains/dispatch/fleet-resume.ts) | When you ask | `pancode fleet run --resume` |
:::

## What the source does not promise

- A reviewer may run on the same model as the coder. PanCode does not require a different one.
- Whether a worker's claim matches a command that ran is a comparison of text. It is generous on purpose, so an odd spelling is not called a lie.
- The built-in reviewer has no shell. It can run the checks your project declares, and no other command.
- Other coding agents run under the nearest limits their own command line offers. Those can be weaker than PanCode's.

## Review an existing patch

To try the reviewer without starting another build, ask it about one specific failure:

```text
/run reviewer Does the parser still accept an empty file?
```

Then look at what it rested on, with the reviewer's run ID:

```sh
pancode evidence inspect <run-id>
```

Compare the verdict with the evidence it cites, and run the regression test yourself. Add `--json` to see every attempt at the task with its checks, its review and what landed.

## Ask whether work would fit

Before you start several workers, ask what your machines and models have room for. The answer is `fits`, `blocked` or `unknown` for each need, with a reason, from what PanCode already knows. It starts nothing and reserves nothing.

```sh
pancode fleet capacity --workers 3 --disk 20GB
```

## Planned evaluation

**Planned, not yet run.** We'll compare a lone coder, a coder that checks and repairs its own patch, and a coder with a reviewer. We'll use public bugs and independent tests, then compare elapsed time and token use per accepted patch.

## Take part

[Suggest a bug](https://github.com/panmorphic/pancode/issues) with a regression test or [contribute a case](../../../CONTRIBUTING.md) for the [review workflow](/tutorials/run-a-playbook-and-land-it.html). The neighbouring question is [when several coders on one task pay off](/research/fleets-and-local-models.html).
