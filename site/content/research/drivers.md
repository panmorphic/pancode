Suppose Panos is waiting for your test suite. If the provider drops the prompt from its cache before the tests finish, you may pay to process the same instructions again. A driver decides what each request looks like, so this is where that cost is won or lost.

## How PanCode shapes a request

This page describes PanCode 0.9.20, read from its source.

The parts of the prompt that never change come first: who Panos is, the rules, the tools, your project files. Guidance that changes comes last. A provider that caches prompts can then reuse the long, stable beginning.

While a turn waits on its own tools, PanCode can replay the last request with a tiny output limit, shortly before the cache entry would expire. It does so only when the refresh is expected to save clearly more than it costs, and stops when a refresh reads nothing from the cache.

A model gets the prompt that suits it. Some Claude models and Qwen 4 receive a short note of their own. When a local server leaves a model's private reasoning or its tool calls inside the answer text, PanCode sorts them out before the next step, for the models whose format it knows.

What the server reports about a model outranks what a list says about it. Your settings can lower a reported context window or output limit. They cannot raise one that the server reported.

## Source map

::: compare
| Mechanism | Source | On by default? | Setting |
| --- | --- | --- | --- |
| Prompt order | [compiler.ts](../../../src/domains/prompts/compiler.ts) | Yes | None |
| Prompt text | [fragments](../../../src/domains/prompts/fragments/identity/pancode-v2.md) | Yes, `v2` | `prompts.profile` |
| Notes for one model | [model-guidance.ts](../../../src/domains/prompts/model-guidance.ts) | Yes | None |
| Cache refresh in a long wait | [turn-keepalive.ts](../../../src/session-control/turn-keepalive.ts), [cache-keepalive.ts](../../../src/engine/cache-keepalive.ts) | Yes | `chat.cacheKeepalive` |
| Prompt sent before you type | [turn-prewarm.ts](../../../src/session-control/turn-prewarm.ts) | No | `chat.prewarm` |
| Workers wait for a shared prefix | [prefix-stagger.ts](../../../src/domains/dispatch/prefix-stagger.ts) | Yes | `fleet.staggerSharedPrefix` |
| What a model can do | [capabilities.ts](../../../src/domains/providers/capabilities.ts) | Yes | `capabilities` on a connection |
| Cache accounting per call | [cache-physics.ts](../../../src/domains/telemetry/cache-physics.ts) | Yes | None |
:::

## What the source does not promise

- The provider decides what stays cached. PanCode only assumes a lifetime.
- There is no refresh on the `copilot-sdk` runtime, for Claude models with a fixed thinking budget, on a route with no known cache lifetime, or while a question waits for you.
- Costs split by source are estimates. A provider reports one input total per call.
- Nobody has published a comparison that shows whether all this beats leaving the cache to the provider. That is the open question.

## Compare the same wait

[Choose a model](/tutorials/choose-model-for-your-project.html) that reports cache reads. Run the same task with the same test suite in two fresh sessions. Leave `chat.cacheKeepalive` at `true` for one and turn it off for the other:

```sh
pancode config set chat.cacheKeepalive false
```

Set `SESSION_ID` to each session's ID in turn:

```sh
pancode telemetry cache "$SESSION_ID"
pancode telemetry tokens --session "$SESSION_ID" --by-source
pancode telemetry cost "$SESSION_ID"
```

`telemetry cache` names each request that missed the cache and the first part of it that had changed. Compare total cost, refreshes included. Missing usage is unknown, not free. Set the value back to `true` when you are done.

## Read the prompt itself

You can see what a model would be told without paying for it. This lists every part of the system prompt with its source and an estimate of its size, and calls no model:

```sh
pancode run --dry-run "Fix the failing parser test"
```

Add `--show-system-prompt` for the full text. To find out whether one of your own rules earns its place in it, [run the same coder with and without it](/research/fleets-and-local-models.html#ask-whether-a-rule-helps).

## Take part

If you can reproduce an unexplained cache miss, [report the route and the order of calls](https://github.com/panmorphic/pancode/issues) without prompt text. [Contribute a test](../../../CONTRIBUTING.md) for the case. A [small decision model](/research/system-one-decisions.html) is the other open question about drivers.
