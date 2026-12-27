# Models: lists, tiers, samplers and local servers

What PanCode knows about a model and where it takes it from. Connections, windows, prices and `model-profiles.yaml` are in
[configuration](../guide/configuration-and-connections.md); how an adapter turns a thinking level into request fields is in
the [provider adapter cookbook](provider-adapter-cookbook.md).

## Which models does a connection list?

The first source that exists is the whole list. `/model` and `pancode models` show its label in the source column.

| Order | Label | Source |
| --- | --- | --- |
| 1 | `live` | the server's answer, also when it is empty |
| 2 | `cache` | the last live answer of this connection, for 24 hours |
| 3 | `configured` | `wireModels`; `default` marks a `defaultModel` that is not in it |
| 4 | `catalog` | the models of the subscription plan, else the built-in catalog or the runtime's known models |

- With a live or cached list, a `wireModels` entry it lacks is not offered, but you can still name it with its connection.
- `anthropic`, `deepseek`, `groq`, `mistral`, `openai`, `openai-codex` and the CLI runtimes cannot list models live.
- A list that was not confirmed says so: `provider catalog, not verified live: <reason>`, `cached list, not verified live: <reason>`,
  or `<list>; <runtime> does not list its models live`.
- Embedding and rerank models stay out of the chat pickers.

Source: `selectConnectionModelInventory` in `src/domains/providers/model-discovery.ts`.

## Refresh the model list

- In `/model`, `r` asks the selected row's connection and `R` asks all. Opening the picker shows what is known; leaving it
  without a choice asks all connections in the background.
- `/model <pattern>` asks all connections first. On `model refresh failed; resolving cached catalog: <reason>` it uses the
  known lists.
- `pancode models` asks live; `--offline` does not.
- Profiles and sampler overlays are read at start, and again when you refresh models in the `/model` picker or set a model with `/model <name>`.

## Short and misspelled model ids

In a dispatch, an id that differs only in upper and lower case, or that is the start of exactly one listed id before `-`,
`:`, `.` or `/`, becomes that listed id: `qwen4` finds `qwen4-35b-a3b` when nothing else starts so. An id with two or more
matches is used as you wrote it. Source: `canonicalizeWireModelId` in `src/domains/providers/model-discovery.ts`.

## Model tier: small, standard, frontier

Hooks and prompt templates read the tier to decide how much guidance to give a model. The system prompt does not use it.
`models.<model id>.tier` in the settings decides; without it the first rule that fits does (`src/core/model-tier.ts`):

1. A known window under 32,768 tokens is `small`.
2. A parameter count in the id, such as `8b`, gives `small` under 20B and `standard` from 20B.
3. A cloud or subscription model in the built-in catalog with a window of at least 128,000 tokens is `frontier`; with
   `mini`, `nano`, `haiku`, `lite`, `small`, `tiny` or `helium` in its id it is `standard`.
4. Everything else is `standard`.

## Which sampler does a request carry?

A model may have two presets, `thinking` for requests that reason and `instruct` for the others. A LiteLLM route's
`model_info.recommended_sampling` comes first, then the model's profile, then an [overlay](#local-catalog-overlays).

- **OpenAI-compatible servers and LiteLLM** get only what differs from the server's own defaults, which a LiteLLM route
  publishes as `model_info.served_sampling_defaults`. Without that, a reasoning request carries no sampler, and any other
  request carries the `instruct` values that differ from the `thinking` preset. So set the thinking sampler on the server.
- **Ollama** gets the whole preset on every request; a model with only `instruct` uses it for both.
- `--temperature`, `--top-p`, `--top-k` and `--min-p` are always sent and win for that run.
- `top_k`, `min_p` and the repeat penalty go only to llama.cpp, Ollama, vLLM and SGLang.

Source: `src/engine/apis/sampling-overrides.ts`, `src/engine/apis/openai-completions.ts` (`withSamplingOverrides`).

## Local catalog overlays

An overlay gives a sampler to a model whose profile has none, or that has no profile. It cannot replace a sampler a
profile already sets, and its capabilities and thinking settings are ignored; use the
[profile override file](../guide/configuration-and-connections.md#user-override-file) for those.

```yaml
- family: lab-coder
  matchPatterns: [lab-coder]
  capabilities: {}
  quirks:
    sampling:
      thinking: { temperature: 1.0, topP: 0.95, topK: 20 }
      instruct: { temperature: 0.7, topP: 0.8, topK: 20, presencePenalty: 1.5 }
```

- `family`, `matchPatterns` and `capabilities` are required. Keys of a preset: `temperature`, `topP`, `topK`, `minP`,
  `presencePenalty`, `frequencyPenalty`, `repeatPenalty`.
- Directories, each read with its subdirectories: `<configDir>/model-catalog.d`, then `.pancode/model-catalog.d`, then
  those in `PANCODE_MODEL_CATALOG_DIRS`.
- The project's directory counts only beside a `.pancode/settings.yaml` you trusted. Otherwise the start prints
  `model catalog overlay skipped: <dir>: it applies only beside project settings you trusted`.
- A pattern matches anywhere in the model id. The longest one wins, and at equal length the later directory.
- To lend a sampler to a profile, use the profile's `id` as `family`.
- A broken file is skipped alone; `pancode doctor` shows the whole error.

Source: `src/domains/providers/catalog-overlays.ts`.

## LM Studio: which loaded copy answers?

A model name is sent as the id of a loaded copy when there is one: the copy named in `defaultModel`, else one that no other
LM Studio connection also reports, else the first. PanCode says so with `LM Studio resolved '<model>' to loaded instance
'<id>'`. A model that is not loaded is loaded by LM Studio on the first request.

`is also loaded on <connection>; a request may be served by that LM Link peer` means that the same copy is visible through
two connections. [`lmstudio.load`](../guide/configuration-and-connections.md#lm-studio-load-profile) makes PanCode load
models itself. Source: `resolveLmStudioInstance` in `src/domains/providers/runtimes/common/lmstudio-http.ts`.

## llama.cpp router: loading and unloading models

PanCode loads the requested model on a llama.cpp router and unloads another one only when all places
(`max_instances`) are taken. It never unloads a model tagged `pinned:true` or `role:scout`, and prefers models that no
setting names. When the load fails, it loads the unloaded one again. A `sleeping` model counts as loaded.
`lifecycle: user-managed` turns all of this off.

`llama.cpp router on '<connection>' does not serve '<model>'` means that the id is not among the router's presets: correct
it in the settings, or add the preset. Source: `src/engine/apis/llamacpp-residency.ts`, `src/engine/apis/residency.ts`.

## LiteLLM: what a route must publish

PanCode offers the aliases your key may use (`/v1/models`) and reads their facts from `/v1/model/info`. Without a
fact in `model_info` or in the model's profile, tools count as supported; images, reasoning and output schemas do not.

| `model_info` field | Gives |
| --- | --- |
| `max_input_tokens`, `max_output_tokens` | window and output limit; an output limit as large as the window is ignored |
| `supports_function_calling`, `supports_vision`, `supports_reasoning`, `supports_response_schema` | capabilities |
| `runtime`: `lm-studio` or `llama.cpp` | how thinking is controlled; `lm-studio` also shows the model's load state |
| `served_sampling_defaults`, `recommended_sampling` | [samplers](#which-sampler-does-a-request-carry) |
| `mode`: `chat`, `embedding` or `rerank` | what the model is for |

An alias with several deployments gets only what all of them publish, with the smallest window. Source:
`src/domains/providers/runtimes/protocol/litellm.ts`.

## A side job stopped on a model that is not loaded

`<Job> stopped on <connection>/<model>: <cause>` appears when a gateway refuses the model as not loaded or unknown
(`model_not_resident:`, `residency_unknown`, `model not found`) and the job's chain has no further target. The job sends
nothing to that model until a check finds it loaded, and then says that it goes on. Load the model, or give the job a
second target in [`routes`](../guide/configuration-and-connections.md#route-entry-syntax-chains-and-fallbacks). A model that
is merely not loaded yet is still asked, because the gateway loads it. `/routes` shows each target as `resident`, `cold`,
`cooling`, `quota` or `unavailable`. Source: `src/domains/providers/cold-route.ts`.

## Inception Mercury

The `inception` runtime lists its models live and starts with `mercury-3`. Every chat request is sent with
`reasoning_effort: "instant"`, so Mercury has no thinking levels. Fill-in-the-middle uses `defaultModel`, else
`mercury-edit-2`. `mercury-decide` answers [System One](../guide/system-one.md) decisions only; for chat it fails with
`mercury-decide supports typed decisions only; use mercury-3 for chat`.
