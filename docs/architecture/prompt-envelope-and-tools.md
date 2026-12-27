# Prompt Envelope and Tools

How PanCode delivers tools, tool results and task messages to a model: when a tool registers, which schemas are attached, how large a result may be, how prompt templates expand, and what a worker receives beside its system prompt. Nearby facts live elsewhere:

- [Prompt compilation](prompt-compilation.md): fragments, section order, the cache identity and `promptRecompiled`.
- [Tool usage](../guide/tool-usage.md): each tool's calls, limits and errors.
- [Context engine](context-engine.md): the context window, handbooks, compaction and cache verdicts.

## When a tool registers

A tool exists in a session only when its host can serve it. Nobody can call a tool that is not registered, and the prompt never names one. Every builtin has a `host` in `BUILTIN_TOOLS` ([builtin-tools.ts](../../src/core/builtin-tools.ts)); [core-bootstrap.ts](../../src/tools/core-bootstrap.ts) registers the tools a worker can have too, [bootstrap.ts](../../src/tools/bootstrap.ts) those of the main session.

| Tool | Registers when |
| --- | --- |
| `bash` | The host has a bash. Windows needs Git Bash |
| `web_read`, `web_fetch`, `browser` | `PANCODE_DISABLE_RETRIEVE_TOOLS=1` is not set |
| `ask_user` | Someone can answer: the terminal, an ACP client with interviews, or `pancode run --answers` |
| `configure_pancode` | Main session. Without an attended session it only previews |
| `restart_session` | Attended session in PanCode's own source tree, running from that build |
| `consult` | `routes.decide` resolves when the session starts |
| `memory_note` | The session starts with memory on and `context.memory.surfaces.lessons` at `agent` or `side` |
| `page_operator` | `/attach` is open and admits `pair` or `approver` |
| `detail` | An extension runtime tool is loaded, or the resumed session holds stored details |
| `ledger` | A worker of a dispatch, or a main session that can dispatch |
| `browser`, `fleet_transfer`, `job`, `agents`, `terminal`, `vision`, `memory_recall`, `scratchpad`, `finish`, `self_compact`, `report`, `dispatch`, `steer`, `monitor` | Main session only |

At startup `assertBuiltinToolPolicy` ([policy.ts](../../src/tools/policy.ts)) fails with `tool policy drift` when a required tool is missing or a tool's result cap is too small for its own notice.

## Direct and gateway placement

A `direct` tool sends its schema with every request. Every other tool is called through [`gateway`](../guide/tool-usage.md#gateway-discover-and-call-secondary-capabilities). [tool-surface.ts](../../src/core/tool-surface.ts) decides; the result for each tool is in [Placement, plane and policy per tool](../guide/tool-usage.md#placement-plane-and-policy-per-tool).

- **Main session:** `COORDINATOR_DIRECT_TOOLS` are direct, in the terminal UI also `terminal` and `decide`. All other builtins and all MCP tools are behind the gateway. A [promoted extension tool](../guide/harness-extensions.md#promoted-tools) is direct.
- **Worker:** the `placement` in `BUILTIN_TOOLS`. On a surface with `bash`, `find`, `ls` and `count` move behind the gateway. `gateway` is added when an admitted tool needs it.
- **Placement is not permission.** A call through the gateway passes the same admission, hooks and approvals under the inner tool's name and action class, and records show that name.

The attached list is sorted and fixed for the session, so its bytes stay the same on every request ([agent-tools.ts](../../src/tools/agent-tools.ts)). A provider that cannot call tools gets no schemas, and the prompt says so.

## The capability map in the prompt

The main session's tool contract names the attached tools on a `Direct tools` line and then lists every builtin the session can reach, one line each, grouped Inspect, Change, Run, Coordinate and Operator ([compiler.ts](../../src/domains/prompts/compiler.ts), `renderCapabilityMap`). A tool behind the gateway is marked `(gateway)` with its required arguments. Argument cues and examples share 1,400 bytes. A headless prompt [leaves some out](prompt-compilation.md#headless-main-prompt). A worker gets the names of its admitted tools and one hint per attached tool. A tool's own usage note is its `promptHint` in [builtin-tool-catalog.ts](../../src/tools/builtin-tool-catalog.ts).

## Tool profiles for workers

`tool_profile` on `dispatch` narrows a worker below its recipe's tools ([profiles.ts](../../src/tools/profiles.ts)):

| Profile | Tools kept |
| --- | --- |
| `minimal-local` | `read`, `grep`, `find`, `ls`, `git`, `context`, `code_nav`, `ledger` |
| `science-local` | The same and `verify` |
| `full-agent` | Everything the recipe allows |
| `council-read-only` | `read`, `grep`, `find`, `ls`, `git`, `code_nav`, `context`. PanCode sets it for councils; `dispatch` does not accept it |

An external CLI runtime cannot enforce a narrowing profile and is refused with `runtime cannot enforce tool_profile`.

## Held changes: an earlier change in this response failed

When a call that changes something fails, the later changing calls of the same response do not run and return `held: an earlier change in this response failed` ([mutation-hold.ts](../../src/engine/mutation-hold.ts)). Repeat them in the next response. Reads, plain check commands, `verify`, `ledger`, `tasks`, `finish` and a `steer` cancel still run. A call that was refused before it did anything, or that a hook blocked, holds nothing. MCP tools count as changing.

## The observation envelope

`read`, `grep`, `find`, `ls`, `code_nav`, `context`, `pancode_docs`, `pancode_hub`, `data`, `store` and gateway `find` share one envelope: a notice with the exact next call, the full text saved to disk, valid JSON or a JSON stub, and one byte pool per turn. The notice, caps and pool are in [Observation envelope](../guide/tool-usage.md#observation-envelope-truncation-notices-offload-next-hints-and-the-turn-budget). For readers of records, each result carries `details.observation` with `tool`, `unit`, `shownCount`, `totalCount`, `shownBytes`, `totalBytes`, `truncated`, `format` and, when they apply, `next`, `offloadPath` and `budget` ([observation.ts](../../src/tools/observation.ts)).

## Tool result size limits

The registry cuts every result to the smaller of the tool's own cap and `context.toolResultMaxBytes` (default 65,536) and, when it cuts, saves the full text for the agent to `read` ([result-shaping.ts](../../src/tools/result-shaping.ts)).

| Cap | Tools |
| --- | --- |
| Only `context.toolResultMaxBytes` | `bash`, MCP tools, also through `gateway` |
| 600,000 bytes | `gateway` for everything else |
| 32 KiB | `run_script`, `vision`, `memory_recall`, `scratchpad` |
| about 25 KiB | `dispatch`, `monitor` |
| 20,000 bytes | `ask_user` |
| 16 KiB | `git`, `verify`, `job`, `evidence`, `browser`, `ledger`, `detail`, `web_read`, `web_fetch` |
| 8 KiB | `write`, `edit`, `artifact`, `tasks`, `terminal`, `agents`, `consult`, `configure_pancode` |
| 4 KiB | `steer`, `credential_present`, `limitation`, `decide`, `memory_note`, `fleet_transfer`, `report` |
| 2 KiB | `self_compact`, `restart_session` |
| 1 KiB | `count`, `finish`, `page_operator` |
| Envelope cap plus 2 KiB | The tools of the observation envelope |

Saved text is at `<state dir>/scratch/<sessionId>/<sha256>.txt`, up to 10 MiB per file (16 MiB for `bash`), and is removed after 14 days.

## Prompt template placeholders and quoting

A prompt template expands into your message before it is sent; it never changes the system prompt. The text after `/name` and one whitespace character is the payload ([prompt-templates.ts](../../src/engine/prompt-templates.ts)).

| Placeholder | Expands to |
| --- | --- |
| `$ARGUMENTS` | The payload, byte for byte |
| `$1`, `$2`, ... | That argument, or nothing when absent |
| `$@` | All arguments joined with single spaces |
| `${N:-default}` | Argument `N`, or `default` when it is missing or empty |
| `${@:-default}`, `${ARGUMENTS:-default}` | All arguments, or the payload; `default` when there are none |
| `${@:N}`, `${@:N:L}` | The arguments from position `N`, or `L` of them |

- Whitespace, newlines included, separates arguments. `$@` therefore loses line breaks; `$ARGUMENTS` keeps them.
- `"..."` or `'...'` at the start of an argument groups it. `\"` inside double quotes and `\'` inside single quotes is the quote itself. A quote inside a word, or one that is never closed, is ordinary text.
- `""` is an empty argument and keeps its position.
- A default ends at the next `}`. Inserted text is not expanded again.
- A template named like a built-in slash command is ignored with a diagnostic.

Locations, frontmatter and trust are in [Extensions and sharing](../guide/extensions-and-sharing.md).

## Messages a worker receives beside its system prompt

A native worker's task arrives as separate user messages in this order, each present only when it applies ([worker-dynamic-prompt.ts](../../src/domains/dispatch/worker-dynamic-prompt.ts)). What all workers of a batch share comes first, so they share a cached prefix. The system prompt itself is in [Prompt compilation](prompt-compilation.md#worker-prompt).

1. Inherited session context ([worker context](worker-context.md)).
2. Project orientation (at most 2,400 characters) and the handbook rules for this worker (at most 6,000), for recipes with `projectContextTier: bounded` ([how rules are chosen](context-engine.md)).
3. Workspace facts and approved external read roots.
4. The safety posture, the read-only section, the turn's scope, withheld tools and the result requirements.
5. Memory, the answer's byte budget and the `briefing`, marked as untrusted data and at most 12,000 bytes.
6. The agent ledger's board.
7. The run's limits, handoffs of earlier steps, and pipeline input.

## Facts about the machine and Python in the prompt

The workspace section names the workspace root, the local account and the hostname, so the selected model's provider sees them. In a Python project it also says how to run Python ([project-python.ts](../../src/core/project-python.ts)): `uv run python ...` when `pyproject.toml` and `uv.lock` exist, else the `.venv` interpreter. The working directory is checked first, then the project root.
