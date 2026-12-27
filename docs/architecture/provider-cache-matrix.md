# Prompt cache: what PanCode sends, retention, keepalive and prewarm

PanCode keeps the start of each request the same from turn to turn so that the server can reuse it. Prices, minimum lengths
and lifetimes are the provider's: see [Anthropic](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)
and [OpenAI](https://developers.openai.com/api/docs/guides/prompt-caching). What each call reused, and why a cache went cold, is in the
[context engine](context-engine.md); `pancode telemetry cache <session>` prints it.

## Cache retention: short or long

The first of these that is set decides how long a provider is asked to keep the prompt:

1. `cache.retention` on the connection: `none`, `short` or `long`.
2. On the Anthropic Messages API, `PANCODE_ANTHROPIC_CACHE_RETENTION` with the same values. Another value fails every call
   with `PANCODE_ANTHROPIC_CACHE_RETENTION must be none, short, or long`.
3. On the Anthropic Messages API, `long` (1 hour) for the main conversation on `anthropic`, `anthropic-max` and the
   `anthropic/*` models of `openrouter`.
4. `short`. Workers and side jobs get it unless 1 or 2 is set.

`none` also turns the keepalive and prewarm off. Source: `effectiveCacheRetention` in `src/engine/provider-diagnostics.ts`.

## What PanCode sends to each API for the prompt cache

The compiled prompt begins with a part that is the same in every project. Where the API allows, PanCode marks its end, so a
changed handbook or memory still reuses the first part and the tools.

| API or runtime | Sent |
| --- | --- |
| `anthropic-messages` | `cache_control` marks, one of them after the shared first part; the cache diagnostics beta on `api.anthropic.com`. A conversation idle for more than 270 seconds is sent in full again. |
| `openai-responses` | a `prompt_cache_key` that stays the same for a conversation; on models with explicit cache marks, one after the shared first part, with `ttl: "12h"` under `long` |
| `openai-codex` | the same key; the tools and the shared first part as separate leading items. The backend accepts no retention, so `cache.retention: long` changes nothing. |
| `copilot-sdk` | the system message in two blocks, the first with a cache mark; on Claude models both |
| `llamacpp` | `cache_prompt`, false only with retention `none` |
| other servers | no cache field from PanCode; whether they reuse a prefix is up to the server |

Main conversations, workers and side jobs use different keys (`pancode-m-…`, `pancode-w-…`, `pancode-s-…`), so that they do
not push each other out. Source: `src/engine/apis/cache-family.ts`, `anthropic-system-split.ts`, `openai-system-split.ts` and
`codex-instructions-split.ts` beside it, `src/engine/copilot/stream/open.ts`.

## Cache keepalive while a turn waits on tools

With `chat.cacheKeepalive` (default `true`), PanCode repeats the turn's last request with a minimal answer shortly before the
provider's cache entry expires, so that a long tool call or dispatch does not make the next request pay the full prompt.

- **When:** at 90% of the entry's lifetime. The lifetime is the one the model catalog declares. OpenAI Responses without one
  counts as 5 minutes, or under `long` 24 hours (30 minutes on models with explicit cache marks); Codex always 5 minutes.
- **Only if it pays:** it must save at least $0.05, counting the repeats already sent for the same request. A route without
  known prices gets none.
- **How long:** up to 2 hours while an attached dispatch runs, up to 1 hour for other tools.
- **It stops** when a permission ask or a question waits on you, when the turn ends, when the session cost limit would be
  reached, when you did not allow metered calls, and after a repeat that failed or read nothing from the cache.
- **Never on:** `copilot-sdk`, Anthropic models with a thinking budget, models whose answer length cannot be limited,
  retention `none`, and routes without a known lifetime, which includes local servers.

The cost appears in `/usage` as `keepalive`. Source: `src/engine/cache-keepalive.ts`, `src/session-control/turn-keepalive.ts`.

## Prewarm: fill the cache before the first message

With `chat.prewarm: true` (default `false`), the terminal session sends the prompt prefix at start, after a resume and after a
compaction, so that the first answer starts sooner. Headless runs and workers never do. `openai-codex` needs nothing else.
A local server must be named on its connection:

```yaml
connections:
  - id: local
    runtime: llamacpp
    url: http://127.0.0.1:8080
    cache:
      deployment:
        backend: llamacpp                  # or lmstudio
        controlUrl: http://127.0.0.1:8080
        model: qwen4-35b-a3b
        build: b1234-c841aee               # build_info from /props; not needed for lmstudio
      warm:
        startup: true                      # required for lmstudio
        maxInputTokens: 16384
        maxDurationMs: 30000               # at most 120000
        cooldownMs: 60000
```

The three limits show their defaults. Through `litellm` only an `lmstudio` binding works, and it needs `routerDeploymentId`,
the route's `model_info.id`. `vllm` is accepted as a backend but never prewarmed.

`/context` shows `prewarmed: <n> tokens in <ms> ms`. When it was skipped, the session file has a `prewarmSkipped` entry with
one of these reasons:

| Detail | Do |
| --- | --- |
| `deployment-unbound` | add `cache.deployment` |
| `deployment-mismatch`, `gateway-route-mismatch` | `backend`, `model` or `controlUrl` is not what the connection or route serves |
| `deployment-build-mismatch` | the server was updated: copy its new `build_info` |
| `deployment-cache-protocol-unverified` | PanCode prewarms only llama.cpp builds that end in `-c841aee` |
| `model-not-loaded` | load the model; with `lmstudio` and `startup: true` PanCode wakes it first |
| `endpoint-capacity-unverified` | LM Studio needs exactly one loaded copy with `parallel` of 2 or more |
| `endpoint-busy-or-unknown` | another request was running |
| `warming-requires-local-deployment` | an `lmstudio` `controlUrl` must be on a private network |
| `paid-warming-disabled` | the connection has a price |
| `local-warming-not-enabled` | set `cache.warm.startup: true` |

Source: `src/session-control/turn-prewarm.ts`, `src/domains/providers/cache-deployment.ts`.

## Record the requests of a cache problem

[`PANCODE_PROVIDER_DUMP_PATH`](../guide/environment-variables.md) names a file, by absolute path, that gets every provider
request and reply as one JSON line. It contains your prompts. Compare the start of two following requests to find what
changed.
