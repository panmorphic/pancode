# How the terminal interface starts, and how to trace a slow start

For somebody who changes the start or finds it slow. What the screen shows is in [The terminal screen](tui-design.md).

## Order of an interactive start

[pancode.ts](../../src/cli/pancode.ts) and [terminal-lease.ts](../../src/interactive/terminal-lease.ts) start in two stages:

1. **Ask the terminal** for its background color, for at most 200 ms. `PANCODE_THEME` and `NO_COLOR` skip that question.
2. **Stage 0, the instant shell:** the composer and the welcome appear before any domain is loaded. What you type and send is held in order. `PANCODE_INSTANT_SHELL=0` skips this stage and shows only the finished screen.
3. **Stage 1:** the orchestrator loads the domains and takes over the same composer, then sends what was held. Its imports run in slices ([stage1-preload.ts](../../src/entry/stage1-preload.ts)), so keys stay responsive.
4. **After the first complete frame:** worktrees and arena groups a killed PanCode left behind are recovered, and tool output files older than 14 days are removed. A dispatch waits for that recovery ([boot-recovery.ts](../../src/domains/dispatch/boot-recovery.ts)).

## Trace a slow start

| Set | You get |
| --- | --- |
| `PANCODE_TRACE_BOOT=1` | Lines `[pancode:boot] +<ms>ms <phase>` on stderr, counted from the start of the process. While PanCode owns the screen they are held and printed after it closes. |
| `PANCODE_TIMING=1` | A summary with the time of each phase |
| `PANCODE_RENDER_TRACE=<file>` | A record of each frame, without content ([render-trace.ts](../../src/interactive/render-trace.ts)) |

The phases to compare are `cli entry`, `Stage 0 shell commit`, `domains loaded (<n>)`, `Stage 1 hydration` and `Stage 0 input blocked (max=<ms>)`, the longest time a key could wait. Compare starts in the same terminal, folder and set of plugins; the first start after an update is slower, because the caches below are empty.

## Caches that shorten the start

All are in the cache directory (`pancode paths`) or the package, and may be deleted at any time.

| Cache | Holds | Turned off by |
| --- | --- | --- |
| Compile cache ([compile-cache.ts](../../src/core/compile-cache.ts)) | Compiled modules of the last 4 builds; workers use it too | `NODE_DISABLE_COMPILE_CACHE`; `NODE_COMPILE_CACHE` names another folder |
| `skill-frontmatter.json` ([frontmatter-cache.ts](../../src/domains/agents/frontmatter-cache.ts)) | The parsed header of each `SKILL.md`; a changed file is read again | |
| `dist/assets/preparsed-yaml.json` ([packaged-yaml.ts](../../src/core/packaged-yaml.ts)) | YAML the package ships, parsed when it was built; an edited file is parsed again | |

## Rule for code that Stage 0 loads

What `terminal-lease.ts` imports statically loads before the first frame, so keep it small: no footer dashboard, task, dispatch or worker module. `tests/extended/instant-shell-import-graph.test.ts` fails when chunk count, bytes or source bytes pass their limits; it needs a full build. Import later parts through a module in `STAGE0_SEAMS` ([check-boundaries.ts](https://github.com/panmorphic/pancode/blob/main/tests/boundaries/check-boundaries.ts), rule 6).
