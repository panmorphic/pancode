# The terminal screen: what its marks mean and how to change it

For somebody who explains the screen, repairs its display or changes code under `src/interactive/`. Keys and commands are in [Commands and modes](../guide/commands-and-modes.md), window and panes in [Panes and files](../guide/panes-and-files.md), the start in [Boot](tui-boot-performance.md).

## Glyphs: what each mark on the screen means

A glyph means one thing everywhere. All are constants in [glyphs.ts](../../src/core/glyphs.ts).

| Mark | Meaning |
| --- | --- |
| `■` | Panos speaks |
| `▌` | Your message |
| `❯` | The selected row |
| `▸` | Read, list or search |
| `§` | Looked something up: context, docs, hub, skills |
| `±` | Changed a file |
| `$` | Ran a command or a check |
| `↗` | Fetched from the web |
| `⇢` | Called an MCP server or another external tool |
| `?` | A question for you |
| `‖` | Waits for you |
| `◇` / `◆` | A worker you started / one the model started |
| `↳` | Work PanCode started for itself |
| `▹` | A tool call of a worker |
| `●` `◌` `↻` | Running, queued, retrying |
| `✓` `✗` `⊘` | Done, failed, cancelled |
| `!` `i` | Warning, information |
| `↪` | The code line above goes on here |
| `…` | Text was cut |

ASCII characters replace them with `PANCODE_ASCII=1`, `TERM=dumb`, `TERM=unknown`, or a plain `C` or `POSIX` locale; `C.UTF-8` keeps Unicode.

### Status words of a worker run

`dispatchStatusPresentation` in [dispatch-row-model.ts](../../src/interactive/dispatch-row-model.ts) gives each run its mark and word:

| Mark and word | The run |
| --- | --- |
| `●` running, `◌` queued, `↻` retrying | Is under way |
| `⊘` canceling, `⊘` canceled | Is being stopped, or was |
| `!` not responding | Has sent no sign of life for a while |
| `✗` stopped responding | Was ended for that reason |
| `!` partial, changes kept | Did part of the task; its changes are on disk |
| `✓` completed, `✗` failed | Has ended |

## Footer: what the line at the bottom says

The left end shows finished tasks (`3 of 5 tasks done`) or the most urgent notice, the middle whose turn it is, the right end the model, the thinking level, the autonomy and how full the context window is ([status-line.ts](../../src/interactive/footer/status-line.ts)).

| Words | Meaning |
| --- | --- |
| `Your turn`, or a time such as `42 s` | PanCode waits for you, or how long the turn has run |
| `N running` | Workers, shells and loops at work; from 118 columns on |
| `asks first`, or `YOLO` on red | The autonomy level |
| `no sandbox`, `UNCONFINED` | `yolo` without an OS sandbox, or with confinement switched off |
| `last turn failed` | The last turn ended with an error |
| `route unavailable: <reason>`, `cannot reach <connection>` | The next message would get no answer; see [Troubleshooting](../guide/troubleshooting.md) |
| `no thinking`, `thinks` | Thinking is off, or on without a level |

`Alt+U` opens the footer with tasks, everything that runs, the model, the context, the week and the cost. `↑` and `↓` choose, `x` stops, Enter opens. It needs 60 columns and 23 rows. In `compact` the closed footer has one row, otherwise three, and only `detailed` fills the outer two.

## Colors, light and dark, and theme

`interface.theme`, `interface.contrast`, `interface.fontFamily` and `interface.fontSize` are in the [settings inventory](../guide/configuration-and-connections.md#interface). With `auto`, PanCode takes `PANCODE_THEME` (`dark`, `light`, `neutral`), then what the terminal reports as its background, then `COLORFGBG`. When none of them says, it uses the terminal's own colors and paints no background. `NO_COLOR` turns color off.

Green marks success, amber a warning, red an error, and nothing else uses them for decoration, except the red `YOLO`. Blue marks work that runs and decisions that wait.

## Copy and select text on the screen

In fullscreen mode, dragging the mouse copies the text as it was written, without marks, indents or wraps. In regular mode the terminal selects and copies by itself. While a question from Panos is open, the terminal does it in both modes.

PanCode uses the system's clipboard tool: `clip.exe` or PowerShell on Windows and WSL, `pbcopy` on macOS, `wl-copy`, `xclip` or `xsel` on Linux ([clipboard.ts](../../src/engine/clipboard.ts)).

| Message | Meaning |
| --- | --- |
| `Sent to terminal clipboard (OSC 52)` | Over SSH the text went to your terminal, which may ignore it. Allow OSC 52 in the terminal. |
| `Copy unconfirmed: <reasons>; OSC 52 sent` | No clipboard tool worked, for example because `wl-copy` is missing. |

`PANCODE_CLIPBOARD_OSC52=1` sends OSC 52 as well after a confirmed copy, for remote editors that hide the SSH session.

## Regular and fullscreen mode

`interface.mode: regular`, the default outside the PanCode window, writes the chat into the terminal's scrollback. `fullscreen` keeps the composer and footer in place and scrolls the chat above them; paging, search with `Ctrl+R` and mouse scrolling exist only there. `interface.fullscreenScrollbar` is `auto`, `always` or `hidden`.

## Diagrams, tables and code in answers

- A `mermaid` block is drawn when it fits the width and has at most 120 rows. A flowchart declared `LR` that is too wide is tried as `TD`. Otherwise its source stands there with `Mermaid diagram shown as source: it <reason>.` A block inside a list or quote is never drawn.
- A table needs 15 columns of width per column; on a narrower screen each row becomes a list of `header: value`.
- The model cannot see how its answer looks on the screen.

## Rules for changing the terminal UI

- **Colors:** ask for a role from [theme-roles.ts](../../src/core/theme-roles.ts). No escape sequence and no hex color outside `src/interactive/theme/`; `theme-discipline` in `scripts/ci/check-hygiene.ts` fails on them.
- **Glyphs:** a new meaning gets a new constant in `glyphs.ts` with an ASCII literal beside it (`glyph-discipline`).
- **Output detail:** read budgets from `tierPolicy()` in [presentation-tier.ts](../../src/core/presentation-tier.ts); never compare the tier's name.
- **Width:** no row may exceed the terminal's width. Measure with `visibleWidth`, not `length`.
- **Lists, panels and dialogs** open in the dock ([dock.ts](../../src/interactive/dock.ts)), the composer's place, never over the chat. Sizes are `full`, `half` and `small` (`dockTierRows`), with steps at 30 and 20 terminal rows.
- **Keys** go through `pageVerb` in [overlay-frame.ts](../../src/interactive/overlay-frame.ts): arrows or `j` `k` move, Tab changes the section, Enter or `→` goes in, `←` or Backspace out, `/` filters, Space toggles. `Esc` goes back one layer through [escape-layers.ts](../../src/interactive/escape-layers.ts).
- **Approval and question cards** show everything needed to decide at every output detail.
- **Motion** stops with `PANCODE_REDUCE_MOTION=1`, `NO_COLOR`, ASCII or a screen reader (`motionEnabled` in [terminal-preferences.ts](../../src/core/terminal-preferences.ts)).
- **A streamed token** may redraw only the entry it changes. `PANCODE_RENDER_TRACE=<file>` records what each frame drew, and `scripts/evals/bench-tui.ts` runs render workloads without a provider.

### Where each part of the screen is drawn

| Part | File under `src/interactive/` |
| --- | --- |
| Order of chat, dock and footer | `layout.ts` |
| Terminal setup and restore | `terminal-lease.ts` |
| Welcome, header row | `welcome-dashboard.ts`, `header-band.ts` |
| Chat entries and streaming | `chat-panel.ts`, `chat-renderer.ts`, `stream-pacer.ts` |
| Tool rows and cards | `renderers/`, `card.ts`, `transcript-detail.ts` |
| Markdown, Mermaid | `chat-markdown.ts`, `renderers/mermaid.ts` |
| Composer, suggestions, dictation | `pancode-editor.ts`, `suggestion-controller.ts`, `dictation.ts` |
| Queued messages | `chat-panel/queue-tail.ts`, `follow-up-queue-panel.ts` |
| Footer, closed and opened | `footer/status-line.ts`, `theme/stone.ts`, `theme/open-stone.ts` |
| Approval card, questions | `permission-overlay.ts`, `overlays/ask-user.ts` |
| Pickers, settings, hub | `overlays/` |
| Agents, tasks, Board | `dispatch-board.ts`, `tasks-overlay.ts`, `board-panel.ts` |
| Exit summary | `exit-summary.ts` |

Key input and mouse reports pass [application-input-tui.ts](../../src/engine/application-input-tui.ts) first. Words the desktop app shares are in `src/core/views/`. The PanCode window itself is built from `apps/panterm/`; its [README](https://github.com/panmorphic/pancode/blob/main/apps/panterm/README.md) covers patches and builds.
