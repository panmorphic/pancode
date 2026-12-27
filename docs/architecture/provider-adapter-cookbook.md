# Provider adapter: write a runtime for a model server

A runtime tells PanCode how to list the models of a server and how to send requests to it. A server with an
OpenAI-compatible or Anthropic-compatible API needs none: use `openai-compat` or `anthropic-compat`
([built-in runtimes](../guide/configuration-and-connections.md#built-in-runtimes)).

## Adapter plugin: a complete example

Save this as `<configDir>/runtimes/lab.js` (`~/.config/pancode/runtimes/`). The next start of PanCode loads it.

```js
const base = (connection) => (connection.url ?? "http://127.0.0.1:9000").replace(/\/+$/, "");

export default {
	id: "lab",
	displayName: "Lab server",
	kind: "http",
	tier: "protocol",
	apiFamily: "openai-completions",
	auth: "api-key",
	credentialsEnvVar: "LAB_API_KEY",
	defaultCapabilities: {
		chat: true, tools: true, reasoning: false, vision: false, audio: false,
		embeddings: false, rerank: false, fim: false, contextWindow: 32768, maxTokens: 4096,
	},
	async probe(connection, ctx) {
		try {
			const response = await fetch(`${base(connection)}/v1/models`, {
				headers: ctx.authToken ? { authorization: `Bearer ${ctx.authToken}` } : {},
				signal: AbortSignal.timeout(ctx.httpTimeoutMs),
			});
			if (!response.ok) return { ok: false, error: `HTTP ${response.status}`, authFailed: response.status === 401 };
			const { data } = await response.json();
			return {
				ok: true,
				modelsSource: "probe",
				models: data.map((row) => row.id),
				modelCapabilities: Object.fromEntries(data.map((row) => [row.id, { contextWindow: row.context_window }])),
			};
		} catch (error) {
			return { ok: false, error: String(error) };
		}
	},
	synthesizeModel(connection, wireModelId) {
		return {
			id: wireModelId,
			name: wireModelId,
			api: "openai-completions",
			provider: "lab",
			baseUrl: `${base(connection)}/v1`,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 32768,
			maxTokens: 4096,
		};
	},
};
```

Then add a connection with `runtime: lab` to the settings and check it with `pancode connections --probe` and
`pancode run --route main=<connection>/<model> "say hello"`.

- **A package instead of a file:** export the array `pancodeRuntimes` and name the package in
  `integrations.providerPackages` in your user settings. Only a bare npm package name or an absolute path under
  `<configDir>/runtimes/` is accepted. Restart PanCode afterwards.
- **Not for the interactive chat:** a plugin runtime serves `pancode run`, workers and side jobs. In the terminal, `main` on it
  fails with `Connection '<id>' runs on '<runtime>', which cannot drive the main agent`.
- **Errors never stop the start.** Look on stderr for `[providers] runtime plugin <file> has invalid default-export
  RuntimeDescriptor: <reason>`, `failed to import`, or `rejected: runtime id '<id>' already registered`.
- The plugin runs inside PanCode with all of its rights.

Source: `src/domains/providers/plugins.ts`, `src/domains/providers/registry.ts`.

## Adapter descriptor fields

Required: `id`, `displayName`, `kind`, `apiFamily`, `auth`, `defaultCapabilities`, `synthesizeModel`. All fields are explained in
`src/domains/providers/types/runtime-descriptor.ts`; these change what PanCode does:

| Field | Effect |
| --- | --- |
| `kind` | `http`, `sdk`, `subprocess` or `acp`. Anything but `http` runs its own tools and must declare `enforcement`; without it, it gets no work that writes unless the connection sets `trustedUnmediated`. |
| `tier` | `local-native` counts as free of charge; `protocol`, `cloud` and `subscription` do not |
| `auth` | `api-key`, `oauth`, `vertex-adc`, `claude-cli` or `none` |
| `credentialsEnvVar` | the key's variable. A plugin gets a key only from this variable, from the connection's `auth.apiKeyEnvVar`, or from the stored credential. |
| `knownModels`, `defaultModel` | the list when the server gives none, and the model to preselect |
| `requiredUrl` | setup asks for a URL and offers no localhost default |
| `listsModelCapabilities` | the listed capabilities are kept with the cached list |
| `hidden` | left out of setup and `pancode configure --list` |
| `aliases` | other ids for the same runtime |

Optional functions: `probe`, `probeModels`, `probeReasoning`, `probeServingWindows`, `complete`, `infill`, `embed`, `rerank` and
`decide` ([System One](system-one.md)).

## Adapter function `probe`: the answer PanCode expects

`probe(connection, ctx)` answers whether the server is there and what it serves. It runs at start and at each refresh, so it
must not generate text or load a model. Use `ctx.httpTimeoutMs`, `ctx.signal` and `ctx.authToken`; when
`ctx.credentialRefused` is set, send no key. Return at least `ok`, and:

| Field | Effect |
| --- | --- |
| `error`, `authFailed`, `failureKind` | why it failed; shown to the user |
| `modelsSource: "probe"`, `models` | the live list; an empty one counts |
| `modelLabels` | names to show beside the ids |
| `modelCapabilities` | per model id: `contextWindow`, `maxTokens`, `tools`, `vision`, `reasoning`, `parallelSlots` and the other flags of `src/domains/providers/types/capability-flags.ts` |
| `modelStates` | per model id: `state` (`loaded`, `loading`, `unloaded`, `failed`, `unknown`) and `contextLength` |
| `notes` | remarks for `pancode connections --probe` |

`probeReasoning` may send one short request. It runs only for `pancode connections --probe --reasoning`; an answer without
reasoning proves nothing.

## Adapter function `synthesizeModel`

It returns the model object of the example. `api` picks the request format: `openai-completions`, `openai-responses`,
`anthropic-messages` or another value of `RUNTIME_API_FAMILIES` in `src/core/runtime-vocabulary.ts`. Put no key in it; PanCode
adds the key to each request. The third argument is what the model's profile says, or null.

## Adapter requests: how `behavior.thinking` becomes fields

How a thinking level becomes request fields is set per model, not per runtime: `behavior.thinking` in a
[model profile](../guide/configuration-and-connections.md#model-profiles).

| `mechanism` | Levels | Sent |
| --- | --- | --- |
| `none` | always `off` | nothing |
| `effort-levels` | those of `effortByLevel` | the mapped value as `reasoning_effort`, or through `chatTemplateKwargs` |
| `budget-tokens` | those of `budgetByLevel` | a token budget; on vLLM `thinking_token_budget` |
| `on-off` | off and on | `enable_thinking`, or on LM Studio `reasoning_effort` |
| `always-on` | cannot be turned off | nothing |

A level the model lacks becomes the nearest one it has. LM Studio gets only `reasoning_effort`; llama.cpp, vLLM, SGLang,
LiteLLM and `openai-compat` also get `chat_template_kwargs`. Through LiteLLM, declare `model_info.runtime` as in
[LiteLLM](model-catalog.md#litellm-what-a-route-must-publish). `guidance` is a sentence for the model's own prompt. `thinkingFormat`
under `claims.capabilities` names the server's format, such as `qwen-chat-template` or `harmony`. Source:
`src/domains/providers/route-reasoning-control.ts`.

Raw reasoning markers in the text of Gemma 4 and gpt-oss models are turned into thinking and tool calls by
`src/engine/gemma-channel-filter.ts` and `src/engine/harmony-stream.ts`; `pancode connections --probe --tools` shows how much of it
the server handled itself.

## Add a built-in adapter to PanCode

1. Write the descriptor under `src/domains/providers/runtimes/`; `runtimes/local-native/vllm.ts` is a short one. Import engine
   types from `src/engine/types.ts` only.
2. Add it to `BUILTIN_RUNTIMES` in `src/domains/providers/runtimes/builtins.ts`.
3. Copy its `id`, `kind`, `tier`, `auth`, `credentialsEnvVar`, `aliases`, `oauthProviderId`, whether it has `decide`, and
   `chat: false` to `BUILTIN_RUNTIME_BOOT_MANIFEST` in `src/core/runtimes/boot-manifest.ts`. Nothing checks this copy; without it
   the runtime cannot drive the terminal session.
4. For a line in setup, add it to `SUMMARY_BY_RUNTIME_ID` in `src/domains/providers/support.ts`.
5. When every model runs on a server of its own behind it, add the id to `MODEL_ROUTED_RUNTIMES` in
   `src/domains/providers/model-routed-provider.ts`.
