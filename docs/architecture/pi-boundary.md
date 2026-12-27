# Pi libraries: what PanCode uses, where, and how to upgrade them

PanCode uses two Pi libraries: `@earendil-works/pi-ai` for the provider adapters and the model catalog, and
`@earendil-works/pi-tui` for terminal rendering. The agent loop, sessions, compaction, tools, permissions and the fleet are
PanCode's own; it does not depend on pi-agent-core or pi-coding-agent. This page is for work on PanCode's source.

## Which files may import Pi?

Only files under `src/engine/`, for types as well. All other code uses what the engine exports:

| Need | Import from |
| --- | --- |
| types of models, messages and tools | `src/engine/types.ts` |
| terminal components in the interactive UI | `src/engine/tui.ts` |
| terminal components in commands | `src/engine/tui-primitives.ts` |
| text width and wrapping | `src/engine/text-wrap.ts` |
| Markdown and LaTeX | `src/engine/tui-markdown.ts` |
| calls to a model, retry and overflow checks | `src/engine/ai.ts` |

`pnpm run lint` fails with `rule1: <file> imports <package> outside src/engine`. The rule is in
`tests/boundaries/check-boundaries.ts`.

## Versions, patch and packaging

- Both packages are pinned to exactly `1.11.0` in `package.json`.
- pi-tui is patched: `patches/@earendil-works__pi-tui@1.11.0.patch`, registered in `pnpm-workspace.yaml`. `patches/README.md`
  gives the reason for each part. pi-ai is not patched.
- The build bundles pi-tui with its patch and the part of pi-ai that each session loads. The provider adapters stay in
  `node_modules`, because they load the provider SDKs (`scripts/build/pi-ai-bundle.ts`).
- The Claude Agent SDK and the Copilot SDK are not in the package; PanCode installs them on request.
- `docs/pi-surface.json` records the declarations of the Pi exports PanCode uses, for comparison on an upgrade.

## What does Pi do, and what does PanCode do?

| Topic | Pi | PanCode |
| --- | --- | --- |
| Requests | builds the body and reads the stream for each provider API | chooses connection, model, thinking level, sampler and output limit; changes the body for forced tools, cache marks and local servers |
| Models | cloud models with window, price and thinking levels | connections, live lists, [profiles and samplers](model-catalog.md) |
| Retry | says which errors can be retried and how long to wait | runs the retry, shows the countdown, waits for loading models |
| OAuth | the sign-in and refresh requests | storage, locking, the page in the browser |
| API keys | no part | reads the variables, `src/engine/env-api-keys.ts` |
| Prompt cache | cache fields, lifetimes in its catalog | [retention, keepalive and prewarm](provider-cache-matrix.md) |
| Codex and OpenAI over WebSocket | builds the body, parses the events | the socket, `src/engine/apis/responses-websocket.ts` |
| Ollama, loading models | no part | `src/engine/apis/ollama-native.ts`, `lmstudio.ts` and `llamacpp-residency.ts` beside it |
| Terminal | components, editor, key table, drawing | the screens, key settings, transcript |

The system prompt and the tool declarations are messages at the start of the transcript, as Pi expects. Send a transcript
with `messages` only: when `systemPrompt` or `tools` is set as well, Pi adds them a second time (`src/engine/context.ts`).

## Upgrade pi-ai and pi-tui

1. Run `pnpm run pi:surface-diff` before you change anything, so that you know the differences that already exist. Read both
   changelogs.
2. Set the same exact version for both in `package.json`. Rename the patch file and its key in `pnpm-workspace.yaml`.
3. Try the patch on the unpatched new package, and compare each function it replaces with the new original. A patch that
   applies can still remove a fix of the new version. Drop what Pi now does itself, and record it in `patches/README.md`.
4. Run `pnpm install`, adapt `src/engine/`, and run `pnpm run pi:surface-diff` again. When you have read every difference, write
   the new state with `pnpm run pi:surface-snapshot`.
5. Compare the copies in the next section.
6. Run `pnpm run typecheck`, `pnpm run lint` and the tests of the changed parts with `pnpm run test:file -- <files>`, then
   `pnpm run build`, `pnpm run test:package` and `pnpm run check:packed-install`.

## Code that copies or depends on Pi's internals

Compare these with the new version on each upgrade; no type check finds a difference.

| File | Depends on |
| --- | --- |
| `src/engine/env-api-keys.ts` | Pi's table of key variables, exported only from the large `pi-ai/compat` |
| `src/engine/oauth-browser.ts` | Pi's Anthropic client id, URLs, port and scopes, and its fallback when Codex port 1455 is taken |
| `src/engine/apis/anthropic-response.ts` | where Pi puts the `thread` field and what it leaves out when it continues a thread |
| `src/engine/apis/responses-websocket.ts` | the Codex beta header and the shape of the events |
| `src/engine/apis/codex-prompt-items.ts` | the order of the leading input items |
| `src/engine/apis/output-budget.ts` | the safety margin of `clampMaxTokensToContext` |
| `src/engine/cache-keepalive.ts` | the time and price rules of Pi's cache warming |
| `src/engine/provider-payload.ts` | how each API names a forced tool, and which Claude models refuse one |
| `src/engine/apis/openai-completions.ts` | the thinking fields for Qwen templates |
| `src/core/model-router-routing.ts` | the words of Pi's connection errors |
| `src/engine/instrumented-tui.ts` | the method names `prepareTextLine`, `keptRenderedRows`, `applyLineResets`, `selectionText` |
| `src/engine/text-wrap.ts`, `keybinding-registry.ts`, `tui-markdown.ts` | the paths of single files in pi-tui's `dist/` |
| `src/interactive/renderers/markdown-blocks.ts` | Pi's private patterns for LaTeX blocks and comments |
| `src/engine/prompt-templates.ts`, `src/engine/truncate.ts` | copies from pi-coding-agent |

## API providers registered by plugins

A runtime plugin may register an API provider with `@earendil-works/pi-ai/compat`. PanCode loads that module only before it
imports the first [runtime plugin](provider-adapter-cookbook.md) and then sends requests through it, so that the
registration takes effect. Source: `activateExternalPluginApiBridge` in `src/engine/api-registry.ts`.

## Start-up size limit: rule 6 and `STAGE0_SEAMS`

The code that draws the first terminal frame must stay small: at most 32 chunks, 1,400,000 bytes in all and 640,000 bytes of
PanCode's own code. `tests/extended/instant-shell-import-graph.test.ts` checks it after a full build
(`pnpm run test:package`).

Lint guards it earlier. Code outside the start-up part may import from `src/interactive/`, `src/session-control/`,
`src/engine/` and `src/acp/` only through a module listed in `STAGE0_SEAMS` in `tests/boundaries/check-boundaries.ts`. On a
`rule6` error, use a listed module, move the value to a small file of its own, or add the module to the list with its
reason.
