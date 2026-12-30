# The PanCode window, panes, attach, file viewer and Board

For keys the window keeps to itself see [PanCode window shortcuts](keyboard-and-terminals.md#pancode-window-shortcuts). For the settings that start with `interface.` and `window.` see [Configuration and connections](configuration-and-connections.md).

## The terminal PanCode runs in

`pancode` runs in the terminal you start it in, and never opens another program for that. The PanCode window is a separate terminal application that the installer places on Linux x64 with glibc 2.28 or newer, on Windows x64, on WSL x64 (as a Windows program) and on Apple Silicon Macs. An SSH session without a display skips it unless you pass `--gui`. On Linux it needs `libxkbcommon.so.0`; an X11 session also needs `libxkbcommon-x11.so.0` and `libxcb-xkb.so.1`.

In the PanCode window two defaults differ, unless your settings set them: `interface.mode` is `fullscreen`, and `interface.frameRate` follows the refresh rate of the monitor the window is on ([terminal-host.ts](../../src/core/terminal-host.ts)).

On Windows and WSL, closing a window whose tab still runs a command hides it to the notification area, and its sessions keep running. The icon there offers **Open PanCode**, **New tab**, **Next waiting** while any tab waits for input, and **Quit PanCode**, which ends them. On Linux and macOS, closing the window ends its sessions.

## What opens first: Panos at home or the Home list

| Where you start | What you get |
| --- | --- |
| PanCode window from the app launcher or Start Menu | A session in your home folder, without a question. `interface.launchTarget: last-project` opens the first tab of a new window in your most recent project instead, or home when that folder is gone. |
| `pancode` in a plain terminal, in a project folder | A session in that folder. |
| `pancode` in a plain terminal, in your home or a system folder | The Home list: recent projects and sessions, a folder to open, a new project, or **Start here**. `interface.home: off` skips the list and asks for confirmation of the folder instead. |

Clicking `+` in the top strip, `+ New` in the sidebar, or pressing `Ctrl+Shift+T` (`Cmd+T` on macOS) opens the [new-tab menu](#opening-a-tab-somewhere-else) instead of starting straight in home.

## Window sidebar

`Ctrl+Shift+B` or the sidebar icon at the left of the top bar shows or collapses the sidebar in any PanCode window at least 640 px wide; narrower windows show only the top tab strip and keep your saved sidebar state. The **Workspace** header has a search button (`Ctrl+Shift+F`), `+ New` (`+` below 220 px), and a **Projects** / **Threads** switch below it. Visibility, width, islands, collapsed projects, active view and **Files** layout are saved between launches.

### Projects and islands

**Projects** groups open tabs by folder, by SSH host id for remote tabs, or under **No folder** when a tab has no reported path. When two open folders share a basename, their labels add parent segments until unique. Click a project row to collapse or expand it, or click its `+` button (local folders only) to open a tab in that folder. Drag tabs to reorder them within the same project (pinned tabs stay separate from unpinned ones), and drag projects to reorder them.

**Islands** group projects into named sections below **Projects**. Create an island with **New island** in the [new-tab menu](#opening-a-tab-somewhere-else). Drag a project onto an island (or **Drop a project here** on an empty island) to move it in; drag it up onto the **Move out of island** bar at the top of the sidebar to return it to **Projects**. Right-clicking an island offers **Rename**, **Color** (`Azure`, `Amber`, `Violet`, `Leaf`, `Red`, `Neutral`), **Icon** (`Cube`, `Code`, `Book`, `Flask`, `Star`, `Globe`), **Move Up**, **Move Down**, **Collapse** or **Expand**, and **Delete Island**, which returns its projects to **Projects**. Right-clicking a project offers **Move to Island**, **Move Up**, **Move Down**, **Collapse** or **Expand**, and **New Tab** (or **New workspace tab** for a remote host or **No folder**).

Collapsed islands, projects and tab groups show urgency badges (`!`, `✗`, `●`) and their tab count, capped at `99+`.

### Threads

A thread is a named group of conversations across one or more folders on this computer, stored in `<state>/threads/<id>.json`. The **Threads** view lists threads you named, gave a goal, or gave at least two sessions; open tabs outside any listed thread appear under **Not in a thread**. Threads with a waiting tab sort first, and each band orders by last activity. Under each thread, open tabs appear first, then closed sessions active within the last 7 days; older closed sessions appear only during **Search older threads**.

- **Make a thread.** Click `+` on the **Threads** header, choose **New thread** in the [new-tab menu](#opening-a-tab-somewhere-else), or right-click a local PanCode tab and choose **New thread from this tab**. The first two create an empty thread homed in the active tab's folder and switch the sidebar to **Threads**; the third also assigns that tab's session to the thread, starting a session if the tab has none yet.
- **Fill a thread.** Click `+` on a thread row to start a session in its first folder, drag a local PanCode tab onto a thread row in **Threads**, or right-click a local PanCode tab and choose **Move to thread**. Clicking a closed session row resumes it in a tab (or focuses its tab if already open). Clicking a thread row away from `+` does nothing. To attach another folder to a named thread, right-click that folder in [Files](#files-in-the-sidebar) and choose **Add folder to thread**.
- **Rename, park, settle and reopen.** Right-click a thread row for **Rename**, **Park**, **Settle** and **Reopen** (the current state is omitted). **Park** moves the thread into the collapsed **Parked** section at the bottom, unless one of its live tabs is waiting, in which case it stays in the active list; a parked thread with a non-waiting live tab moves into **Parked** with that tab. **Settle** hides a thread with no live tabs from both the active list and **Parked**; find it again with **Search older threads** or [Search](#searching-everything-with-ctrlshiftf-and-find). **Search older threads** at the bottom filters threads and all their closed sessions by title, note or session name as you type (`Esc` or clicking outside clears the filter).
- **Leave a thread.** Right-click the tab and choose **Take out of thread**, or in **Threads** drag the tab onto the **Not in a thread** header.

Thread actions apply only to local PanCode session tabs, not to remote SSH tabs.

### Needs you and hidden tabs

**Needs you** appears at the top of the sidebar whenever any visible or hidden tab is `waiting for input` or `failed`. Each card shows the tab title and either the prompt line it waits on (`Respond to the prompt` when none is reported) or `exit code <n>` for a failed child process. Clicking a card unhides the tab if hidden and focuses that pane. `Ctrl+Shift+Alt+N` (or the waiting chip in the top bar) jumps to the next waiting tab or pane from anywhere in the window.

**Hidden** appears at the bottom of the open sidebar while any tab is hidden, with their count; clicking a row restores that tab and focuses it. When the sidebar is collapsed, the top strip shows the hidden-tab count badge instead, and clicking it lists hidden tabs to restore. See [Hidden tabs](#hidden-tabs) for hiding and closing them.

### What the sidebar width decides

Drag the sidebar's right edge (6 px grip) between 188 px and 360 px (default 248 px); `Esc` cancels a drag.

| Sidebar width | What changes |
| --- | --- |
| Under 220 px | Header button shortens to `+`; **Needs you** detail wraps to two lines; tab state ages are hidden; row padding narrows. |
| 220 px to 319 px | Header button shows `+ New`; **Needs you** detail stays on one line; non-idle tabs show state ages (`1m`, `2h`); **Files** header shows only the folder name. |
| 320 px to 360 px | Tab rows add state words (`Idle`, `Working`, `Waiting`, `Done`, `Failed`) beside any age; expanded projects show their tab count; **Files** header shows the full path, left-truncated when needed. |

In **Threads**, closed session rows show their activity age (`s`, `m`, `h`, `d`) when the row has more than 160 px of label room.

### Saved tabs

The PanCode window saves its open tabs, splits, split shares, titles, colours, pins, groups and non-board floating panes between launches (up to 128 tabs, 16 panes per tab and 1 MiB). Hidden tabs are not saved; plain commands, shells and views are saved as inactive placeholders that do not run again by themselves.

With the default `window.restoreOnLaunch: false` (user settings only), saved tabs reopen with a **Resume** pill and start nothing until you click one or press `Enter` (`↑` and `↓` step between saved tabs; remote tabs offer **Reconnect (Enter)** and failed ones **Retry (Enter)**). Manually resuming a tab whose session is already open in this window focuses that pane and discards a saved tab that held only duplicates. With `window.restoreOnLaunch: true`, the window resumes the previously active saved tab first and then two remaining saved tabs per redraw.

## Opening a tab somewhere else

`Ctrl+Shift+T` (`Cmd+T` on macOS), `+ New` in the sidebar and `+` in the top strip open the **New tab** menu to start a session in another folder, at a typed path, or on another computer, or to create an island or thread.

- **Folders.** The root list shows **Start here** (the active tab's folder and **Home** `~`) and **Recent projects** (up to 440 recent projects). Typing filters by name or path. `Enter` or a click opens a PanCode tab there; `→` or clicking the right edge of a row browses inside the folder, and `←` goes up one folder.
- **Typing a path.** Starting with `/`, `~/`, `~\` or a Windows drive letter (`C:\...`, mapped to `/mnt/<drive>/...` on WSL) lists up to 510 matching subdirectories. When no existing folder matches a path that does not exist yet, **Not there yet** offers **Create `<path>`**, which creates the directory and opens a tab there.
- **Other computers.** Lists up to 64 SSH hosts from your user settings' `fleet.hosts` (never a project file's `fleet.hosts`) with status `ready`, `not reached` or `checking…`, and the setup command `pancode fleet hosts add <id> --host <host>`. `Enter` opens a remote PanCode tab on that host; `→` browses its home folder, recent sessions (up to 64) and subdirectories over SSH (`←` returns to the root list, and typing `/` or `~/` browses remote paths or creates a missing folder). A remote tab runs inside a `tmux -L pancode` session on that host and keeps running when you close the tab.
- **New island and New thread.** **New island** opens the sidebar's island-name editor, or prompts in the menu and shows the sidebar when collapsed. **New thread** prompts for a name in the menu, creates an empty thread in the active tab's folder, and opens the sidebar in **Threads**.

| Key | What it does |
| --- | --- |
| `↑` `↓`, `PgUp` `PgDn`, `Home` `End` | Move the selection |
| `Enter` | Open the selected folder or computer, or submit a name |
| `→` | Look inside the selected folder or computer |
| `←` | Go up one folder, or back from a computer to the root list |
| `Backspace` | Delete one character |
| `Ctrl+V` (`Cmd+V` on macOS), `Shift+Insert` | Paste into the filter or name field |
| `Esc`, `Ctrl+Shift+T` (`Cmd+T` on macOS) | Close the menu |

## Files in the sidebar

**Files** sits collapsed at the bottom of the sidebar and follows the folder (and SSH host, if any) of the active pane. When the active pane is a file view or another non-PanCode pane in the same tab, **Files** follows that tab's PanCode session pane; when no PanCode session is connected, it shows `Start a session to see files`.

Click `›` or `⌄` at the left of the header to open or collapse **Files**, or drag its top border to resize its height (default 218 px, leaving at least 4 tab rows above it). Click **Files** in the header to toggle full sidebar height and show the filter box, `↑` to go to the parent folder, and `…` (or right-click the header or empty space) to toggle **Show hidden files** / **Hide hidden files**.

Clicking a folder expands or collapses it in place. Clicking a file opens a read-only viewer pane to the right of the active pane (reusing an existing viewer pane in that tab) and leaves keyboard focus in your session. Rows show Git status marks (`M`, `A`, `D`, `U`, `?`, `!`) on the right, and `↗` for symlinks that resolve outside the folder (or remote symlinks).

### Files right-click menus

| Target | Menu items |
| --- | --- |
| Folder | **New session here**; **Show in file manager** (local folders only); **Add folder to thread** (when the active local session is in a named thread); **Copy path** |
| File | **Mention in the prompt** (when the followed pane is a PanCode session; pastes `@<path> ` into the composer); **Open beside**; **Open in my editor** (local files only, when `$VISUAL` or `$EDITOR` is set; opens in a split to the right); **Copy path** |
| Header (`…`) or empty space | **Show hidden files** or **Hide hidden files** |

### Files keys and limits

Click a folder, the middle of the **Files** header, or empty space in **Files** to focus it with the keyboard.

| Key in Files | What it does |
| --- | --- |
| `↑` `↓`, `PgUp` `PgDn`, `Home` `End` | Move the selection |
| `Enter` | Expand or collapse a folder, or open a file beside |
| `→` | Expand a folder, or move to its first child |
| `←` | Collapse an expanded folder, move to the parent folder in the tree, or go up one directory at the root |
| Typing, `Backspace`, `Ctrl+V` (`Cmd+V` on macOS), `Shift+Insert` | Filter open folders (up to 256 bytes) |
| `Esc` | Clear the filter and leave **Files** focus |

In a **Files** right-click menu, `↑` `↓` move, `Enter` chooses and `Esc` closes.

| Key in the read-only viewer pane | What it does |
| --- | --- |
| `↑` `↓`, `j` `k`, `PgUp` `PgDn`, mouse wheel | Scroll |
| `d` | Switch between the file (with **Git changes** at the bottom when a diff exists and at least 9 rows fit) and changes only |
| `q`, `Esc`, `Ctrl+C` | Close the viewer pane |

Limits: each folder lists at most 500 entries (`500 of <N>. Type to filter`). The viewer pane refuses files larger than 512 KiB (`Over 512 KiB, not shown`), displays PNG, JPEG, WebP and GIF images up to 512 KiB, refuses binary files (a NUL byte in the first 8 KiB), and cuts lines at 1,000 characters. Local folders poll every 850 ms while focused (15 s unfocused), Git status every 3 s or slower (15 s unfocused), and remote SSH folders every 5 s or slower (15 s unfocused); polling pauses while the window is hidden.

## Searching everything with Ctrl+Shift+F and /find

`Ctrl+Shift+F` (also `Cmd+Shift+F` on macOS) or the search icon in the sidebar header searches open tabs, conversations, threads and project files from the PanCode window. `/find [text]` runs the same search in any terminal, without open tabs. Both search only this computer; from a remote SSH tab, `Ctrl+Shift+F` matches only **Open tabs**, and without a connected PanCode session it shows `Tabs only. No PanCode session is connected.`.

Empty groups are omitted:

1. **This conversation**: up to 6 matching turns from the current session.
2. **Open tabs** (`Ctrl+Shift+F` only): tabs in this window whose title or folder matches, active folder first.
3. **Threads**: up to 12 non-archived named, goal or multi-session threads whose title matches, current folder first.
4. **Past conversations**: up to 30 matching turns from other conversations on this computer, current project first and newest first.
5. **Files in this project**: up to 12 matching file paths under the active folder (using `rg`, or a built-in walk that respects `.gitignore`, `.ignore`, `.rgignore` and generated-directory exclusions; 2 s timeout).

**What counts as said.** Matching is a case-insensitive literal substring search over collapsed whitespace (queries up to 160 characters; uses `rg`, falling back to a Node scan when `rg` is missing). Only what you typed (without injected `<system-reminder>` or `[Skill request]` preambles, synthetic nudges, scheduled jobs or worker-result frames) and assistant reply text are searched. Tool output, thinking blocks, system prompts and agent-launched sessions are excluded, and secrets are redacted.

| Group | `Enter` in `Ctrl+Shift+F` | `Enter` in `/find` |
| --- | --- | --- |
| **This conversation** | Jumps the fullscreen transcript to that turn and highlights the match (`go there`); does nothing in regular mode. | Jumps to that turn in fullscreen mode; in regular mode opens a read-only conversation preview in the overlay. |
| **Open tabs** | Switches to that tab (`go to tab`). | Not listed in `/find`. |
| **Threads** | Focuses the thread's open tab, resumes its live or newest session in a tab, or starts a session in an empty thread (`open`). | Resumes its live or newest session in this terminal; refuses if live elsewhere, and warns if the thread has no saved conversation. |
| **Past conversations** | Opens a focused read-only conversation viewer pane to the right (`read`). `n`/`N`/`p` cycle hits, `↑`/`↓`/`j`/`k`/`PgUp`/`PgDn` scroll, `Esc`/`q` close; `Enter` focuses its open tab, attaches when live with `/attach`, or resumes in a new tab and jumps to the hit. | Opens the read-only conversation preview in the overlay (`n`/`N`/`p` cycle hits, `Esc` returns to the selected row). `Enter` in the preview resumes that session in this terminal (refusing if live elsewhere) and jumps to the hit. |
| **Files in this project** | Opens the read-only file viewer pane to the right (`open`). | Opens a read-only file preview in the overlay (`↑`/`↓`/`PgUp`/`PgDn` scroll, `Esc` returns to the selected row; first 512 KiB, refuses binaries). |

`Ctrl+Shift+F` keeps the last query for 60 seconds and selects it on reopen so typing or pasting replaces it.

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

A hidden tab keeps running without appearing in the tab strip; see [Needs you and hidden tabs](#needs-you-and-hidden-tabs) for where the window lists them. The Agents panel also lists them under **Hidden tabs**: `o` goes to one, `h` puts it back in the strip, `x` twice closes it. On a run, `h` hides its open worker tab.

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
