When Panos reads a file again after an edit, the first copy may be useless. Removing it can still cost more than keeping it, if the provider must then process everything after it again.

## How PanCode decides what leaves

This page describes PanCode 0.9.18, read from its source.

A session is written to disk as it happens and is never rewritten. What the model sees on the next request is a view of it, the working set. When that view grows too large, old tool results leave it. A one-line marker stays in their place and says how to bring the result back.

The default rule, `structural-v2`, first removes what the work itself made obsolete: a file read before it changed, a failure that was later fixed, a listing already used. Age comes last. Your recent turns stay, and so does a result Panos has already brought back twice.

Where the provider caches prompts, PanCode also weighs the price of rewriting the cache against reading the old text a few more times. It skips that step when the request would otherwise not fit.

If the view is still too large, a model writes a summary. PanCode adds file hashes, line counts and recent exit codes that it measured itself. After a summary it refuses an edit to a file named there until Panos has looked at the file again.

## Source map

::: compare
| Mechanism | Source | On by default? | Setting |
| --- | --- | --- | --- |
| What leaves, and in which order | [rungs.ts](../../../src/domains/context/working-set/policies/rungs.ts), [compose.ts](../../../src/domains/context/working-set/policies/compose.ts) | Yes | `context.workingSet.enabled`, `context.workingSet.policy` |
| Price of a cache rewrite | [cache-price.ts](../../../src/domains/context/working-set/policies/cache-price.ts) | Yes | None |
| Extra protection for a kind of work | [profiles.ts](../../../src/domains/context/working-set/policies/profiles.ts) | No | `context.workingSet.profile` |
| Bring a result back | [recall.ts](../../../src/domains/context/working-set/recall.ts) | Yes | None |
| Summary | [auto.ts](../../../src/domains/session/compaction/auto.ts), [flow.ts](../../../src/domains/memory/compaction/flow.ts) | Yes | `context.compaction.auto` |
| Measured facts beside it | [exact-facts.ts](../../../src/domains/session/compaction/exact-facts.ts) | Yes | None |
| No edit from memory | [stale-edit-guard.ts](../../../src/domains/memory/compaction/stale-edit-guard.ts) | Yes | None |
| Lessons across sessions | [guardian-gate.ts](../../../src/domains/memory/guardian-gate.ts), [lesson-use.ts](../../../src/domains/memory/lesson-use.ts) | Yes | `context.memory.enabled` |
| Map of your home folder | [home-map.ts](../../../src/domains/context/home-map.ts) | No | `context.homeMap.enabled` |
:::

These rules cover the main agent. A worker keeps its context small with [a guard of its own](../../../src/domains/context/worker/pressure.ts).

## What is known so far

The repository holds a [replay bench](../../../scripts/evals/working-set-replay/run.ts). It takes a recorded or generated session, applies each rule and counts what a later step still needed. It also runs a random rule and one that knows the future, so you can see how much room is left.

We ran it on the three generated sets at 0.9.18. With the smallest window the rules were nearly level. With the two larger ones, `structural-v2` kept more of what later steps went back to than age alone, and age alone rewrote less of the cache. Neither wins on both counts.

A replay is not a task. The generated sessions are not your sessions, and nobody checked a patch. Whether the difference reaches the finished work is still open.

## Run the replay

In a checkout of PanCode with its packages installed:

```sh
node --import tsx scripts/evals/working-set-replay/run.ts \
  --synthetic refactor --policies age-horizon,structural-v2,oracle
```

Give it `--sessions` and a folder of your own sessions instead of `--synthetic` to ask about your work. It calls no model.

## Recover a result

Open `/context` during a [long task](/tutorials/keep-long-coding-tasks-on-track.html). When PanCode replaces a tool result with a marker, use `/context recall <ref>` with the marker's reference. It returns the saved result, even if the file has since changed.

## Planned evaluation

**Planned, not yet run.** We'll repeat tasks that fill the context window, changing `context.workingSet.policy` from `structural-v2` to `age-horizon`. We'll compare fresh input, cache rewrites and summary size, and check whether the final patches pass the same tests.

## Take part

[Suggest a task](https://github.com/panmorphic/pancode/issues) where an old result matters later, or [contribute a rule or a case](../../../CONTRIBUTING.md) to the replay bench. Two questions sit next to this one: [which facts survive a summary](/research/context-and-retrieval.html) and [whether a lesson prevents a repeat mistake](/research/proactive-memory.html).
