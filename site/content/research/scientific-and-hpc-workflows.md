Suppose Panos changes the order in which a solver adds its values. The code is right, and the answer still moves a little, from rounding alone. A test that wants equal digits fails for no reason. A test that ignores small changes may miss a real bug. PanCode 0.9.20 lets you say in advance how much drift is allowed, and checks it.

## Decide before the edit

Choose a reference output that does not come from the patch, and decide how much difference your application can stand. Then declare a check in `.pancode/verifiers.yaml`:

```yaml title=.pancode/verifiers.yaml
version: 2
checks:
  - id: solver-reference
    description: The solver still agrees with the reference run
    kind: numeric-compare
    command: [python3, tools/check_solver.py]   # prints {"energy": ..., "residual": ...}
    reference: tests/reference/solver.json
    tolerance: { relative: 1.0e-9 }
    cwd: .
    timeoutMs: 60000
    tags: [correctness]
```

A tolerance can be `relative`, `absolute` or `ulp`, which counts steps between neighbouring floating point numbers. Commit the file, the inputs and the reference together.

A second kind, `reproduce`, runs an analysis again from inputs whose hashes you pinned, with a declared seed. It compares two fresh runs with each other, or one with a reference.

If the whole project follows such rules, write them in a [validation contract](/tutorials/pre-register-a-benchmark.html) at `.pancode/validation.yaml`. PanCode runs nothing from that file. It makes PanCode ask for more evidence before it accepts that the work is done.

## Test the check first

Give it a good result and one outside the tolerance, and ask Panos to run it with `verify` on each. If both pass, look at the reference, the units and the tolerance before you trust it with a patch.

Each run of such a check is remembered with its commit, inputs and tolerance. `pancode claims` lists the results and shows where two of them disagree under the same conditions.

## On a cluster

On a [cluster](/docs/guide/hpc-clusters.html), record the job ID, the compiler and the runtime beside the output. A check can do part of that itself: its `provenance` field names commands, such as one that prints a library's version, whose output is kept with the result.

To keep a copy outside the checkout, put it in the project's store:

```sh
pancode store put results baseline.csv --note "reference output"
pancode store verify results
```

## What a pass does not say

- It says that the values agree within your tolerance. It does not say that the reference is right.
- It covers the values your command prints, and no others.
- `store verify` says that the saved files are unchanged, not that they were correct when you saved them.

What a good tolerance is for a given solver, and whether agents drift past it more often than people do, are open questions. We have not measured either.

## Take part

[Propose a public reference case](https://github.com/panmorphic/pancode/issues) or [contribute a check](../../../CONTRIBUTING.md) that catches a known numerical error. The [accounting page](/research/accounting.html) explains how PanCode notices that a check is out of date.
