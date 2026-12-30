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

On Linux, Windows and WSL, `Ctrl+Shift+T`, `+ New` in the sidebar and `+ Tab` at the top of the window (a bare `+` while the sidebar is collapsed) open the [new-tab menu](#opening-a-tab-somewhere-else) instead of starting straight in home.

## Window sidebar

The sidebar is the left column of the PanCode window. It lists every open tab by project or by thread, names the sessions that wait for you, and shows the files of the tab you are in. Keep it open when you work in several tabs, and collapse it to give one conversation the whole width.

`Ctrl+Shift+B` or the sidebar icon at the left of the top bar shows or collapses it. The window must be at least 640 px wide. A narrower window shows only the top tab strip and keeps your saved sidebar state. From top to bottom the sidebar holds:

| Part | What it is for |
| --- | --- |
| **Workspace** header | A search button (`Ctrl+Shift+F`, see [Searching everything](#searching-everything-with-ctrlshiftf-and-find)) and `+ New`, which opens the [new-tab menu](#opening-a-tab-somewhere-else). |
| **Projects** / **Threads** switch | How the list groups your tabs: by folder ([Projects and islands](#projects-and-islands)) or by topic ([Threads](#threads)). |
| **Needs you** | The sessions that wait for input or failed. See [Needs you and hidden tabs](#needs-you-and-hidden-tabs). |
| The list | Your tabs, in the view you chose. |
| **Hidden** | The tabs that run without a place in the tab strip. |
| **Files** | The folder of the active tab. See [Files in the sidebar](#files-in-the-sidebar). |

**Needs you** and **Hidden** appear only while they have something to show. The window saves the sidebar between launches: whether it is shown, its width, your islands, which projects are collapsed, the active view and the state of **Files**.

On macOS, 0.9.22 runs in the PanCode window of 0.9.20, because a new macOS window is built only for an `x.y.0` release. There the sidebar has **Projects** and islands only, and `Cmd+T` opens a tab in your home folder at once. **Threads**, **Files**, window search and gliding scroll are not available. `/find`, the prompt frame and the even pace of replies work.

### Projects and islands

**Projects** is the view the sidebar opens in: one row for each folder, with the tabs of that folder below it. Use it when your work follows your repositories. An island is a section you name yourself, to keep several projects together.

A tab belongs to the project of its folder. A remote tab belongs to its SSH host id, and a tab that reports no path goes under **No folder**. When two open folders have the same name, their labels add parent folders until they differ.

| To | Do this |
| --- | --- |
| Collapse or expand a project | Click its row. |
| Open a tab in a project | Click `+` on its row. Local folders only. |
| Reorder tabs | Drag a tab within its project. Pinned tabs stay apart from unpinned ones. |
| Reorder projects | Drag a project. |
| Create an island | Choose **New island** in the [new-tab menu](#opening-a-tab-somewhere-else). Islands stand below **Projects**. |
| Move a project into an island | Drag it onto the island, or onto **Drop a project here** on an empty island. |
| Move a project out of an island | Drag it up onto the **Move out of island** bar at the top of the sidebar. |

| Right-click | Menu items |
| --- | --- |
| A project | **Move to Island**, **Move Up**, **Move Down**, **Collapse** or **Expand**, and **New Tab** (**New workspace tab** for a remote host or **No folder**) |
| An island | **Rename**, **Color**, **Icon**, **Move Up**, **Move Down**, **Collapse** or **Expand**, and **Delete Island**, which returns its projects to **Projects** |

A collapsed island, project or tab group shows its urgency badges (`!` waiting for input, `✗` failed, `●` working) and its tab count, capped at `99+`.

### Threads

A thread is a topic you name, such as "Rate limiting". It keeps the conversations about that topic together, whichever folder they ran in. Use the **Threads** view when one piece of work spans several projects, or when you come back to a topic and want all its sessions in one place.

A thread is a named group of conversations across one or more folders on this computer, stored in `<state>/threads/<id>.json`. A session is in one thread at a time. The macOS window of 0.9.22 has no **Threads** view. The view lists:

- **Threads**: the threads you named, gave a goal, or gave at least two sessions. A thread with a waiting tab comes first, and each of the two bands is ordered by last activity.
- Under each thread, its open tabs first, then its closed sessions that were active within the last 7 days. Older closed sessions appear only during **Search older threads**.
- **Not in a thread**: the open tabs outside every listed thread.
- **Parked**: a collapsed section with the threads you parked.

| To | Do this |
| --- | --- |
| Make an empty thread | Click `+` on **Threads**, or choose **New thread** in the [new-tab menu](#opening-a-tab-somewhere-else). The thread starts in the folder of the active tab, and the sidebar switches to **Threads**. |
| Make a thread from a tab | Right-click a local PanCode tab and choose **New thread from this tab**. The thread takes that tab's session, and a session is started if the tab has none. |
| Start a session in a thread | Click `+` on the thread row. The session starts in the thread's first folder. |
| Put a tab into a thread | Drag a local PanCode tab onto the thread row, or right-click the tab and choose **Move to thread**. |
| Take a tab out of its thread | Right-click the tab and choose **Take out of thread**, or in **Threads** drag the tab onto **Not in a thread**. |
| Open a closed session | Click its row. It resumes, or the window goes to the tab where it is open. A click on a thread row away from `+` does nothing. |
| Give a thread another folder | Right-click the folder in [Files](#files-in-the-sidebar) and choose **Add folder to thread**. The thread must be named. |
| Rename a thread, or put it away | Right-click the thread row: **Rename**, **Park**, **Settle** and **Reopen**. The state the thread is in is left out. |
| Find an older thread or session | Type in **Search older threads** at the bottom. It filters threads and closed sessions by title, note or session name as you type. `Esc` or a click outside clears it. |

**Park** and **Settle** put a thread away, and **Reopen** brings it back:

- **Park** moves the thread into **Parked**, together with its open tabs. While one of those tabs waits for you, the thread stays in the main list.
- **Settle** hides the thread from both lists until you search for it. A settled thread that still has an open tab stays listed.

Thread actions work on local PanCode session tabs, not on remote SSH tabs.

### Needs you and hidden tabs

**Needs you** names the sessions that wait for you and the ones that failed, so you need not walk through your tabs to find them. It stands at the top of the sidebar's list whenever a tab is `waiting for input` or `failed`, also when that tab is hidden. **Hidden** at the bottom of the list holds the tabs that run without a place in the tab strip.

| Part | What it shows | What a click does |
| --- | --- | --- |
| A **Needs you** card | The tab title, and the prompt line the tab waits on (`Respond to the prompt` when none is reported) or `exit code <n>` | Shows the tab again if it was hidden, and goes to that pane |
| A **Hidden** row | A hidden tab | Puts the tab back and goes to it |

`Ctrl+Shift+Alt+N`, or the waiting chip in the top bar, goes to the next waiting tab or pane from anywhere in the window.

While the sidebar is collapsed, the top strip shows a badge with the number of hidden tabs instead. A click on it lists them, and a click on one puts it back. [Hidden tabs](#hidden-tabs) says how a tab gets hidden and how to close one.

### What the sidebar width decides

The sidebar shows more as you widen it. Drag its right edge when you want to see for how long a tab has been working, the state of each tab in words, or the full path above **Files**.

The width goes from 188 px to 360 px and starts at 248 px. `Esc` cancels a drag.

| What you see | Under 220 px | 220 px to 319 px | 320 px to 360 px |
| --- | --- | --- | --- |
| Button in the header | `+` | `+ New` | `+ New` |
| Detail of a **Needs you** card | Wraps to two lines | One line | One line |
| Age of a tab's state (`1m`, `2h`), for tabs that are not idle | Hidden | Shown | Shown |
| State of a tab in words (`Idle`, `Working`, `Waiting`, `Done`, `Failed`) | Hidden | Hidden | Shown, beside any age |
| Tab count of an expanded project | Hidden | Hidden | Shown |
| **Files** header | Folder name | Folder name | Full path, cut at the left when it is too long |

### Saved tabs

The PanCode window remembers your tabs when you close it, so the next start shows the same layout. By default nothing in them starts again until you say so. Set `window.restoreOnLaunch: true` in your user settings to have them resumed for you.

The window saves up to 128 tabs: the open tabs with their splits, titles, colours, pins and groups, and the floating panes other than the Board. Hidden tabs are not saved. A plain command, a shell or a view comes back as an inactive placeholder and does not run again by itself.

| `window.restoreOnLaunch` (user settings only) | What a saved tab does at the next start |
| --- | --- |
| `false`, the default | It shows a **Resume** pill and starts nothing until you click the pill or press `Enter`. `↑` and `↓` step between saved tabs. A remote tab offers **Reconnect (Enter)** and a failed one **Retry (Enter)**. |
| `true` | The window resumes the saved tab that was active before, then the other saved tabs. |

When you resume a tab by hand and its session is already open in this window, the window goes to that pane. A saved tab that held nothing but such duplicates is discarded.

## Opening a tab somewhere else

The **New tab** menu decides where a new session runs: the folder you are in, your home folder, a recent project, a path you type, or another computer. Use it whenever you start work somewhere, and press `Enter` at once for another tab in the folder of this one. It is also the place to create an island or a thread.

`Ctrl+Shift+T`, `+ New` in the sidebar and `+ Tab` at the top of the window open the menu. While the sidebar is collapsed, the button at the top is a bare `+`. The macOS window of 0.9.22 has no such menu: `Cmd+T` opens a tab in your home folder at once.

| You want a tab | Do this |
| --- | --- |
| In the folder of this tab, or in your home folder | Under **Start here**, choose the active tab's folder or **Home** (`~`). |
| In a project you used before | Choose it under **Recent projects**. Typing filters the list by name or path. |
| In any other folder | Type a path that starts with `/`, `~/`, `~\` or a Windows drive letter (`C:\...`, which WSL maps to `/mnt/<drive>/...`). The menu lists its subfolders. When no existing folder matches, **Not there yet** offers **Create `<path>`**. |
| On another computer | Choose it under **Other computers**. |

`Enter` opens a tab in the selected folder. `→`, or a click on the right edge of a row, looks inside it, and `←` goes up.

**Other computers** lists the SSH hosts under `fleet.hosts` in your user settings, never those of a project file. Each has a status, `ready`, `not reached` or `checking…`, and the list shows the command that adds a host: `pancode fleet hosts add <id> --host <host>`. `Enter` on a host opens a remote PanCode tab in a `tmux -L pancode` session, which keeps running when you close the tab. `→` browses the folders and sessions of that host over SSH.

**New island** opens the island-name editor of the sidebar, or asks for the name in the menu while the sidebar is collapsed. **New thread** asks for a name, creates an empty thread in the folder of the active tab, and opens the **Threads** view.

| Key | What it does |
| --- | --- |
| `↑` `↓`, `PgUp` `PgDn`, `Home` `End` | Move the selection |
| `Enter` | Open the selected folder or computer, or submit a name |
| `→` | Look inside the selected folder or computer |
| `←` | Go up one folder, or back from a computer to the root list |
| `Backspace` | Delete one character |
| `Ctrl+V`, `Shift+Insert` | Paste into the filter or name field |
| `Esc`, `Ctrl+Shift+T` | Close the menu |

## Files in the sidebar

**Files** shows the folder of the tab you are in, at the bottom of the sidebar. Use it to read a file beside the conversation, to put a file into your prompt, or to start a session in a subfolder, all without touching your draft. It follows you when you change tabs.

**Files** starts collapsed. It follows the folder of the active pane, and its SSH host if it has one. When the active pane is a file view or another pane without a PanCode session, **Files** follows the PanCode session pane of the same tab. When no PanCode session is connected, it shows `Start a session to see files`. The macOS window of 0.9.22 has no **Files**.

| To | Do this |
| --- | --- |
| Open or collapse **Files** | Click `›` or `⌄` at the left of its header. |
| Resize it | Drag its top border. |
| Give it the full height of the sidebar and a filter box | Click **Files** in the header. Click again to go back. |
| Go to the parent folder | Click `↑` in the header. |
| Show or hide hidden files | Click `…` in the header, or right-click the header or empty space, and choose **Show hidden files** or **Hide hidden files**. |
| Look inside a folder | Click it. It expands or collapses in place. |
| Read a file | Click it. A read-only viewer pane opens to the right of the active pane, and keyboard focus stays in your session. A viewer pane the tab already has is used again. |

Each row carries its Git status mark: `M`, `A`, `D`, `U`, `?` or `!`. `↗` marks a symlink that resolves outside the folder, or a remote symlink.

### Files right-click menus

A right click in **Files** is how a file gets into your prompt or your editor, and how a folder gets a session of its own. The menu depends on what you click.

| Right-click | Menu items |
| --- | --- |
| A file | **Mention in the prompt**, **Open beside**, **Open in my editor**, **Copy path** |
| A folder | **New session here**, **Show in file manager**, **Add folder to thread**, **Copy path** |
| The header (`…`) or empty space | **Show hidden files** or **Hide hidden files** |

Some items appear only where they can work:

| Item | What it does | When it is there |
| --- | --- | --- |
| **Mention in the prompt** | Pastes `@<path> ` into the composer. | When the pane **Files** follows is a PanCode session. |
| **Open beside** | Opens the read-only viewer pane, as a click does. | Always. |
| **Open in my editor** | Opens the file in a split to the right, in `$VISUAL`, `$EDITOR`, VS Code's command when you are inside VS Code, `nano` or `vi`. | For local files. It is left out only when none of these is found. |
| **Show in file manager** | Shows the folder in your file manager. | For local folders. |
| **Add folder to thread** | Attaches the folder to the thread of the active session. | When the active local session is in a named thread. |

### Files keys and limits

**Files** works from the keyboard once it has focus, and the viewer pane it opens has keys of its own. The limits at the end say what the list and the viewer leave out.

To give **Files** the keyboard, click a folder, the middle of the **Files** header, or empty space in **Files**.

| Key in Files | What it does |
| --- | --- |
| `↑` `↓`, `PgUp` `PgDn`, `Home` `End` | Move the selection |
| `Enter` | Expand or collapse a folder, or open a file beside |
| `→` | Expand a folder, or move to its first child |
| `←` | Collapse an expanded folder, move to the parent folder in the tree, or go up one directory at the root |
| Typing, `Backspace`, `Ctrl+V`, `Shift+Insert` | Filter open folders |
| `Esc` | Clear the filter and leave **Files** focus |

In a **Files** right-click menu, `↑` `↓` move, `Enter` chooses and `Esc` closes.

| Key in the read-only viewer pane | What it does |
| --- | --- |
| `↑` `↓`, `j` `k`, `PgUp` `PgDn`, mouse wheel | Scroll |
| `d` | Switch between the file (with **Git changes** at the bottom when a diff exists) and changes only |
| `q`, `Esc`, `Ctrl+C` | Close the viewer pane |

| Limit | What happens |
| --- | --- |
| A folder with more than 500 entries | The list shows 500 and the line `500 of <N>. Type to filter`. |
| A file over 512 KiB | The viewer pane says `Over 512 KiB, not shown`. |
| An image | PNG, JPEG, WebP and GIF are shown, up to 512 KiB. |
| A binary file | The viewer pane refuses it. |

## Searching everything with Ctrl+Shift+F and /find

One search covers what you and Panos said in every conversation on this computer, the tabs you have open, your threads and the file names of the project. Use it when you remember a phrase but not the session it was in, or to get back to a tab, a thread or a file by name. `Ctrl+Shift+F` opens it in the PanCode window, and `/find [text]` runs the same search in any terminal, without the open tabs.

In the window, the search icon in the sidebar header opens it too. The macOS window of 0.9.22 has no `Ctrl+Shift+F`, so use `/find` there. Results come in these groups, in this order, and a group without a match is left out:

| Group | What it holds |
| --- | --- |
| **This conversation** | Up to 6 matching turns of the current session. |
| **Open tabs** | Other tabs of this window whose title or folder matches, the active folder first. The tab in view is left out. `Ctrl+Shift+F` only. |
| **Threads** | Up to 12 threads whose title matches, the current folder first: threads with a name, a goal or several sessions, and none that is archived. |
| **Past conversations** | Up to 30 matching turns of other conversations on this computer, the current project first and the newest first. |
| **Files in this project** | Up to 12 matching file paths under the active folder. PanCode finds them with `rg`, or with a walk of its own that respects `.gitignore`, `.ignore`, `.rgignore` and the exclusions for generated directories. |

`/find` has no group headings. Each row names its group at the right: `This conversation`, `Thread`, `Conversation` or `File`.

**This conversation** arrives with the first results. `Enter` pressed before that first answer waits for a hit in **This conversation**, and never opens a file or a thread.

**What counts as said.** The search reads what you typed and the text of the replies. It leaves out tool output, thinking blocks, system prompts and the sessions that agents started, and it redacts secrets. From your messages it drops what PanCode put around them: injected `<system-reminder>` and `[Skill request]` preambles, synthetic nudges, scheduled jobs and worker-result frames. Your query is matched as literal text of up to 160 characters, in any letter case, with every run of whitespace counted as one space. The search uses `rg` and falls back to a scan of its own when `rg` is missing.

`Enter` acts on the selected result. In `Ctrl+Shift+F`, the word beside it says what it will do:

| Group | `Enter` in `Ctrl+Shift+F` | `Enter` in `/find` |
| --- | --- | --- |
| **This conversation** | `go there`: moves the fullscreen transcript to that turn and highlights the match. | Goes to that turn in fullscreen mode. In regular mode it opens a read-only preview of the conversation in the overlay. |
| **Open tabs** | `go to tab`: switches to that tab. | Not listed. |
| **Threads** | `open`: goes to the thread's open tab, resumes its live or newest session in a tab, or starts a session in an empty thread. | Resumes its live or newest session in this terminal. |
| **Past conversations** | `read`: opens the conversation in a read-only viewer pane to the right, and gives it the keyboard. | Opens the conversation as a read-only preview in the overlay. |
| **Files in this project** | `open`: opens the read-only file viewer pane to the right. | Opens a read-only file preview in the overlay. |

**Read first, then open.** A past conversation opens for reading, so you see the place before you go there. `n` steps to the next hit, `N` or `p` to the one before. A second `Enter` opens the conversation at the hit:

- In the window, it goes to the tab where that conversation is open. A session that is live in another terminal with `/attach` open gets a tab that attaches to it. Any other conversation is resumed in a new tab. In the viewer pane `↑` `↓`, `j` `k`, `PgUp` `PgDn` scroll, and `Esc` or `q` closes it.
- In `/find`, it resumes that session in this terminal. `Esc` in the preview returns to the selected row.

What can stand in the way:

- When `Ctrl+Shift+F` cannot show a hit of **This conversation**, one line says why: regular mode, an overlay open over the chat, a conversation that changed, or a hit that is gone.
- A session that is live in another terminal is not resumed a second time. `/find` refuses it. The window refuses it too, unless that session has `/attach` open: `This session is open in another terminal; switch to it there or stop it before resuming.` `/find` also warns when a thread has no saved conversation.
- The file preview of `/find` scrolls with `↑` `↓` and `PgUp` `PgDn`, and `Esc` returns to the selected row. It shows the first 512 KiB of a file and refuses binary files.
- Both search only this computer. From a remote SSH tab, `Ctrl+Shift+F` matches only **Open tabs**. Without a connected PanCode session it shows `Tabs only. No PanCode session is connected.`

`Ctrl+Shift+F` keeps your last query for 60 seconds. When you open it again within that time, the query is selected, so typing or pasting replaces it.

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
