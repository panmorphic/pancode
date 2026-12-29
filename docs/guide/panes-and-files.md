# The PanCode window, panes, attach, file viewer and Board

For keys the window keeps to itself see [PanCode window shortcuts](keyboard-and-terminals.md#pancode-window-shortcuts). For the settings that start with `interface.` and `window.` see [Configuration and connections](configuration-and-connections.md).

## The terminal PanCode runs in

`pancode` runs in the terminal you start it in, and never opens another program for that. The PanCode window is a separate terminal application that the installer places on Linux x64 with glibc 2.28 or newer, on Windows x64, on WSL x64 (as a Windows program) and on Apple Silicon Macs. An SSH session without a display skips it unless you pass `--gui`. On Linux it needs `libxkbcommon.so.0`; an X11 session also needs `libxkbcommon-x11.so.0` and `libxcb-xkb.so.1`.

In the PanCode window two defaults differ, unless your settings set them: `interface.mode` is `fullscreen`, and `interface.frameRate` follows the refresh rate of the monitor the window is on ([terminal-host.ts](../../src/core/terminal-host.ts)).

On Windows and WSL, closing a window whose tab still runs a command hides it to the notification area, and its sessions keep running. The icon there offers Open, New tab and Quit PanCode, which ends them. On Linux and macOS, closing the window ends its sessions.

## What opens first: Panos at home or the Home list

| Where you start | What you get |
| --- | --- |
| PanCode window from the app launcher or Start Menu, or its `+` button | A session in your home folder, without a question. `interface.launchTarget: last-project` opens the first tab of a new window in your most recent project instead, or home when that folder is gone. |
| `pancode` in a plain terminal, in a project folder | A session in that folder. |
| `pancode` in a plain terminal, in your home or a system folder | The Home list: recent projects and sessions, a folder to open, a new project, or **Start here**. `interface.home: off` skips the list and asks for confirmation of the folder instead. |

## Window sidebar and saved tabs

`Ctrl+Shift+B` shows or collapses the window's sidebar with projects, tab groups and tabs. `window.restoreOnLaunch: true` (default `false`, user settings only) reopens the previous window's tabs, splits and sessions at the next launch of the window; with `false` they stay listed until you resume them.

## Session card and opening the session in the browser

`Ctrl+G` then `e` opens the card of the current session: model and autonomy, attached folders, the linked plan, branch, pull request or issue, up to three other sessions to switch to, and **Open in the browser**. `/web` opens the session in the browser as well. Where no browser can open, it prints the address and the command `pancode gui --no-open --path /sessions/<id>`, which prints a fresh signed-in link.

## The tour

`/tour` opens four short cards: Meet Panos, Models and routes, Approvals, Where to go next. `→` goes on, `←` back, `Esc` leaves, and `Enter` on the last card sends Panos `Show me around PanCode`. It never opens by itself. With a screen reader or in ASCII mode it prints the same text as a numbered list.

## Agent tabs and panes

Dispatching a worker opens no tab; its run shows on the Agents panel (`Alt+2`, `/fleet`). In the PanCode window, `o` on a run there opens its worker view in a tab, or goes to the tab the run already has. In that view `Space` steers and `x` cancels while the run is live. `pancode fleet view <runId> --follow` opens the same view in any terminal.

Panos manages tabs and panes with the [`terminal` tool](tool-usage.md#terminal-manage-window-tabs-and-panes-by-name). What this session opened it may change freely, up to 8 open surfaces; for anything else, and past 8, it asks you. A worker tab Panos opened closes itself after its run has ended. Sessions talk to each other through the [`agents` tool](tool-usage.md#agents-one-hop-cross-session-agent-mail), not by typing into each other's tabs.

Agents see the metadata of every tab and pane in the window: name, folder, who opened it, what runs in it, its state and its neighbours. They do not see screen contents that way, and seeing a tab gives no right to change it. The states are `idle` `○`, `working` `●`, `waiting for input` `!`, `done` `✓` and `failed` `✗` ([surface-state.ts](../../src/core/views/surface-state.ts)).

### tmux, Zellij and herdr

Outside the PanCode window, the `terminal` tool works on the multiplexer PanCode runs in: herdr first, then tmux, then Zellij ([terminal-binding.ts](../../src/session-control/terminal-binding.ts)). It stays inside your current workspace or session. A session started with `pancode --persist` has no `terminal` tool control.

| Multiplexer | Works | Limits |
| --- | --- | --- |
| herdr | `list`, `open` (tab, or split right or down), `focus`, `close`, `title`, `send` | A pane must run `sh`, `bash`, `dash` or `zsh`. Opening programs is refused on Windows. A tab title cannot be reset. |
| tmux | `list`, `open` (tab, or split right or down), `focus`, `close`, `title`, `send` | Windows linked into several sessions are refused, and so is `send` to an exited pane or with `synchronize-panes` on. |
| Zellij | `list`, `open` (tab, or split), `focus` a tab, `close`, `title` of a tab, `send`, each only when the installed Zellij has the needed flag | Splits only the focused pane, takes no `ratio`, cannot focus an inactive pane, and focuses a tab only by a unique name. |

Every other action, such as `hide`, `show`, `resize`, `move`, `zoom` and `layout`, answers `this window does not support <action> ...`.

## Hidden tabs

A hidden tab keeps running but has no place in the tab strip. The strip shows a badge with their number while there are any. The Agents panel lists them under **Hidden tabs**: `o` goes to one, `h` puts it back in the strip, `x` twice closes it. On a run, `h` hides its open worker tab.

Panos opens a command or a view hidden with `hidden: true`. A tab that runs a PanCode session is never hidden, because it may need your answer.

## Panes & tabs manager and quick shell

`Alt+I` (`Ctrl+G` then `i`, or **Panes** in the footer) lists every tab and pane of the window and every hidden tab. It works only in a local PanCode window; elsewhere it says `Panes & tabs manager requires a local PanCode window.`

| Key | What it does |
| --- | --- |
| `↑` `↓`, `j` `k`, `PgUp` `PgDn`, `Home` `End` | Move the selection |
| `Enter`, `f` | Go to the tab or pane and close the manager |
| `h` | Hide a tab or pane, or show a hidden tab; refused for a tab that runs a PanCode session |
| `m` | Move the pane to a new tab, right of or below your pane, floating over your tab, or into a hidden tab |
| `r` | Rename the tab; an empty name restores the automatic title |
| `x` | Close; press it again when something still runs. Your own pane is refused. |
| `~` | Show or hide the quick shell |
| `Alt+I`, `Esc`, `q` | Close the manager |

`Alt+~` (`Ctrl+G` then `~`) shows or hides a quick shell beside your pane, to the right of a wide pane and below a tall one. Hiding it keeps the shell running. `Ctrl+G` then `!` closes it.

## The window folder hook in your shell startup file

The installer adds a block between `# >>> pancode: window folder report >>>` and `# <<< pancode: window folder report <<<` to `~/.bashrc` or `~/.zshrc` (or `$ZDOTDIR/.zshrc`), so the PanCode window knows the folder of a plain shell. It writes to your login shell's file, and to the other one when it already exists. It adds nothing without the PanCode window, with `--no-modify-path`, or in an installation without a terminal unless you pass `--modify-path`.

The block acts only in a pane of the PanCode window (`PANTERM_PANE` is set): at each prompt it reports the folder with an OSC 7 sequence and keeps the exit status of your last command. `pancode uninstall` removes the block when you have not edited it.

## Attach to a running session

`/attach` lets a second terminal watch a session, answer its approvals or write in it. It is off until you open it, and works on Linux, macOS and WSL. Native Windows has no attach.

| Do this | How |
| --- | --- |
| Open it in a running session | `/attach observe`, `/attach approve` or `/attach pair` |
| Open it at start | `pancode --attach observe\|approve\|pair`, also with `--resume <id>`; `pancode run` and `pancode acp` take `--attach` too |
| Open it in every interactive session | `session.attach: observe\|approve\|pair` in user settings; `--attach` wins over it |
| See its state, or close it | `/attach`, `/attach off` |
| Find the session id | `pancode session list --json`, field `attachAvailable` |
| Join from this machine | `pancode session attach <id> --role observer\|approver\|pair` |
| Join from another machine | `ssh -t <host> pancode session attach <id> --role pair` |

The joining side holds the lower of its `--role` (default `observer`) and what the session opened:

| Role | May do |
| --- | --- |
| `observer` | Watch, and ask for a status with `:brief` |
| `approver` | Also answer approvals (`:approve`, `:deny`) and questions (`:reply`), and ask beside the session (`:ask`) |
| `pair` | Also send messages and `:interrupt`, while it holds input control |

One side holds input control at a time. `:control` shows who, `:handover <linkId>` and `/attach handover <linkId>` pass it on, `:reclaim` and `/attach reclaim` take it back for the session's owner once the holder is gone. `:quit` leaves.

The socket is `<state>/live/<id>.attach.sock`, readable by you only; nothing listens on the network. When the terminal changes to another session, the clients are dropped and attach opens again for the new session. The protocol is in [Session lifecycle](../architecture/session-lifecycle.md).

## Viewing files from the composer

Type `@` to pick a file. An empty `@` offers recent and changed files first. `→` on a file opens a read-only view of it above your draft, `→` on a folder opens the folder. `PgUp` and `PgDn` page the view, `←` closes it, `Tab` completes the reference, and `Esc` closes the list and keeps your text. The view reads the first 512 KiB of a file and does not show binary files.

## The Board panel

`Alt+4` or `/board` shows the Board in any terminal, and again returns to the chat. It has three views: Data (datasets the session read, wrote or queried), Chart (figures it produced) and Experiment (the project's model runs against their baselines). Data and Chart record from the moment you first open the Board in a session; before that they stay empty ([Board views](../architecture/board-views.md)). `/board data`, `/board chart` and `/board experiment` open one directly; `/board hide` closes the panel. `/views board` lists the same views inside `/views`.

| Key | What it does |
| --- | --- |
| `Tab` `]`, `Shift+Tab` `[`, `1` to `9` | Next, previous or numbered view |
| `↑` `↓`, `k` `j` | Move between rows that open; scroll when there are none |
| `PgUp` `PgDn`, `Ctrl+U` `Ctrl+D`, `Home` `End`, `g` `G` | Scroll |
| `Enter`, `→` | Open the row, such as one dataset |
| `←`, `Backspace` | Back one level |
| `r` | Load the view again |
| `Esc` | Back one level, then close the panel |

The view on screen reloads after a turn in which the main agent changed files, and when new board facts are stored. Images are drawn up to 18 rows high; SVG files show as text.
