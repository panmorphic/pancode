# Keyboard and terminals

Which shortcuts a terminal takes away, which key works instead, and which setting in the terminal gives them back. The full list of keys is in [Commands and modes](commands-and-modes.md#keybindings).

## A shortcut does not reach PanCode

Press `Ctrl+G` and then the letter of the shortcut: `Ctrl+G m` does what `Alt+M` does, in every terminal. In VS Code and Zellij, which may take `Ctrl+G`, the menu key is `Ctrl+\`; `Ctrl+G` still works when it arrives. The menu stays open until you pick an entry or press the menu key, `Esc` or `Ctrl+C`, and it does not stop a running turn.

`pancode doctor --verbose` shows in its `keys` row what PanCode recognized: the terminal and multiplexer, the menu key, whether `Alt` arrives, and the setting to change. PanCode reads environment variables for that ([terminal-keys.ts](../../src/core/terminal-keys.ts)). Hints and the `?` card then name the key that works, and a line at start says so:

- `PanCode keybinding notice: <terminal> takes Ctrl+G, so Ctrl+\ opens the actions menu.`
- `PanCode keybinding notice: <terminal> takes <keys>; Ctrl+G and the same letter does the same thing, and the hints say so. <setting>.`

To choose other keys, open `/settings`, **Chat and display**, **Keyboard**, or set `interface.keybindings`.

## Terminal settings for Alt and Option shortcuts

| Terminal | Taken by default | Change in the terminal |
| --- | --- | --- |
| VS Code, Cursor, Windsurf, VSCodium | `Ctrl+G`; on macOS every `Alt` letter | macOS: `"terminal.integrated.macOptionIsMeta": true` |
| JetBrains | On Linux and Windows `Alt+E`, `Alt+G`, `Alt+U`, `Alt+W`; on macOS every `Alt` letter | Settings › Tools › Terminal › **Override IDE shortcuts**; macOS: **Use Option as Meta key** |
| Terminal.app | Every `Alt` letter | Settings › Profiles › Keyboard › **Use Option as Meta key** |
| iTerm2 | Every `Alt` letter | Settings › Profiles › Keys › General › Left Option key: **Esc+** |
| Ghostty on macOS | Every `Alt` letter | `macos-option-as-alt = true` |
| kitty on macOS | Every `Alt` letter | `macos_option_as_alt yes` in `kitty.conf` |
| Alacritty on macOS | Every `Alt` letter | `[window] option_as_alt = "Both"` |
| Zed on macOS | Every `Alt` letter | `"terminal": { "option_as_meta": true }` |
| Warp on macOS | Every `Alt` letter | Settings › Features › Keys › **Left Option key is Meta** |
| Konsole | `Alt+E`, `Alt+S` | Hide the menu bar with `Ctrl+Shift+M` |
| GNOME Terminal | `Alt` letters only when mnemonics are on | Preferences › General: turn off **Enable mnemonics** and the menu accelerator key |
| Zellij | `Ctrl+G` | Choose the **Unlock-First** preset, or use `Ctrl+\` |
| Windows Terminal | `Alt+Enter` | Nothing: use `Ctrl+J` for a new line |
| tmux | Keys such as `Shift+Enter` that need CSI-u | `set -s extended-keys on` |

PanCode expects all shortcuts to arrive in the PanCode window, WezTerm, the Windows console, herdr, screen, and in a terminal it does not recognize. After changing the setting on macOS, PanCode's hints still name `Ctrl+G`, because it cannot see the terminal's settings; the `Alt` keys work all the same.

When a multiplexer runs inside a terminal, what both take adds up. A tmux, screen, Zellij or herdr session you reattach from another terminal keeps the variables of the first one, so PanCode names the first terminal. Over SSH most terminals are not recognized.

## PanCode window shortcuts

The PanCode window keeps these thirteen actions on Linux, Windows and WSL (twelve on macOS) and passes every other key to PanCode ([config.ts](../../src/lib/panterm/config.ts), `PANTERM_KEY_ALLOWLIST`). Eleven come from the binding allowlist; search and next waiting are caught before bindings, and every other terminal shortcut is unbound or refused by the window's action policy.

| Action | Linux | Windows and WSL | macOS |
| --- | --- | --- | --- |
| Copy | `Ctrl+Shift+C` | `Ctrl+Shift+C` | `Cmd+C` |
| Paste | `Ctrl+Shift+V` | `Ctrl+Shift+V`, `Ctrl+V`, `Shift+Insert` | `Cmd+V` |
| Show or collapse the sidebar | `Ctrl+Shift+B` | `Ctrl+Shift+B` | `Ctrl+Shift+B` |
| Open or close the [new-tab menu](panes-and-files.md#opening-a-tab-somewhere-else) | `Ctrl+Shift+T` | `Ctrl+Shift+T` | `Cmd+T` (opens a tab in home) |
| Close active pane, or close tab when it has one pane | `Ctrl+Shift+W` | `Ctrl+Shift+W` | `Cmd+W` |
| Next tab | `Ctrl+Tab`, `Ctrl+Shift+]` | `Ctrl+Tab`, `Ctrl+Shift+]` | `Ctrl+Tab`, `Cmd+Shift+]` |
| Previous tab | `Ctrl+Shift+Tab`, `Ctrl+Shift+[` | `Ctrl+Shift+Tab`, `Ctrl+Shift+[` | `Ctrl+Shift+Tab`, `Cmd+Shift+[` |
| Next waiting tab or pane | `Ctrl+Shift+Alt+N` | `Ctrl+Shift+Alt+N` | `Ctrl+Shift+Option+N` |
| [Search everything](panes-and-files.md#searching-everything-with-ctrlshiftf-and-find) | `Ctrl+Shift+F`, `Super+Shift+F` | `Ctrl+Shift+F`, `Win+Shift+F` | none (use `/find`) |
| Font larger | `Ctrl+=`, `Ctrl++` | `Ctrl+=`, `Ctrl++` | `Cmd+=`, `Cmd++` |
| Font smaller | `Ctrl+-` | `Ctrl+-` | `Cmd+-` |
| Font reset | `Ctrl+0` | `Ctrl+0` | `Cmd+0` |
| Fullscreen | `F11` | `F11` | `Ctrl+Cmd+F` |

When a pane or tab still runs a command, closing it asks whether to hide (or keep) or end it; on the last tab, macOS closes the window while Linux, Windows and WSL keep it open.

While a window text field is open on Linux, Windows or WSL (search, new-tab menu, rename or **Files** filter), copy and paste (`Ctrl+C`, `Ctrl+V`, `Shift+Insert`) act on that field. On macOS, Quit, Hide, Split Right and Split Down have no key; they are in the menus, and Close Tab in the menu closes the whole tab while `Cmd+W` closes the active pane first.

## Option as Alt in the PanCode window and the desktop app (macOS)

`interface.optionAsAlt` in your user settings says which Option key runs shortcuts. `auto`, the default, uses both, but only the left one on a layout where Option types an ASCII character the layout does not type otherwise, such as `@` on German. `both` uses either key, `left` keeps the right one for typing. It takes effect in a new PanCode window. Other terminals use their own setting from the table above.

When Option types a character such as `µ` or `@`, PanCode treats it as text and never as a shortcut.

## Greek keyboard layout

Shortcuts work on a Greek layout by the position of the key: `Alt+μ` is `Alt+M`, `Ctrl+χ` is `Ctrl+X`, and the actions menu accepts Greek letters too, with `;` as `q`. Letters you type without `Alt`, `Ctrl` or `Cmd` stay Greek. A binding you set on a Greek character wins.

## Opening links with Ctrl+click

In fullscreen mode, `Ctrl+click` on a link in the chat opens it in your browser: `http://` and `https://` addresses, also wrapped ones, and terminal hyperlinks. `BROWSER` is used when it is set. In regular mode the terminal handles clicks. PanCode answers each click:

| Message | Meaning |
| --- | --- |
| `Opened link` | Handed to the browser |
| `Blocked unsafe link` | Not an HTTP or HTTPS address |
| `Cannot open link over SSH` | A browser would open on the other machine |
| `No local browser available` | Linux without a display; on WSL, `wslview` is missing |
| `Could not open link` | The browser command failed |
