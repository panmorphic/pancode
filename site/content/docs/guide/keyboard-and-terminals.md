# Keyboard and terminals

Fix shortcuts that do nothing, on a Mac, in VS Code, in tmux and on other keyboard layouts.

## When a shortcut does nothing

PanCode's actions use Alt and a letter. Some terminals, editors and multiplexers keep those keys for themselves, and on a Mac the Option key often types a character instead. The second route always exists: press **Ctrl+G**, then the same letter. The menu stays open until you choose, so there is no rush, and the arrow keys and Enter work in it too.

VS Code and zellij use Ctrl+G themselves. There PanCode takes `Ctrl+\` first. The hints on the screen always show the route that works in the terminal PanCode detected.

Ask PanCode what it found:

```sh
pancode doctor --verbose
```

The `keys` row names your terminal, the multiplexer around it, the key that opens the menu, whether Alt arrives, and the setting to change if it does not. `?` on an empty input box shows the same hint under the list of keys.

## Example: Option on a Mac

In Terminal.app, Option+M types `µ` and no model picker opens. You have three ways out:

1. Press Ctrl+G, then `m`. This needs no change.
2. Open Terminal's settings, then Profiles, Keyboard, and turn on **Use Option as Meta key**. Now Option+M opens the picker.
3. Use the PanCode window. It treats Option as Alt on most layouts, and keeps the right Option key for typing where your layout needs it.

PanCode never runs a shortcut from a composed character such as `µ`, because it cannot tell it from text you typed or pasted.

## New lines

| Key | Where it works |
| --- | --- |
| Ctrl+J | Every terminal |
| Shift+Enter, Alt+Enter | Terminals that report these keys. Windows Terminal keeps Alt+Enter |

For a long text, Alt+G opens the draft in the editor that `VISUAL` or `EDITOR` names, and brings it back when you save and close.

## Settings by terminal

| Terminal | What to change |
| --- | --- |
| VS Code on a Mac | `"terminal.integrated.macOptionIsMeta": true` |
| iTerm2 | Profiles, Keys, General: set the left Option key to **Esc+** |
| Ghostty on a Mac | `macos-option-as-alt = true` |
| kitty on a Mac | `macos_option_as_alt yes` |
| GNOME Terminal | Turn off **Enable mnemonics** in Preferences |
| Konsole | Hide the menu bar, which takes Alt+S |
| JetBrains terminal | Turn on **Override IDE shortcuts** |
| tmux | `set -s extended-keys on`, so that Shift+Enter gets through |

Windows Terminal and WezTerm need no change for the shortcuts.

## Change a key

Open `/settings`, then **Chat and display** and **Keyboard**. The change can apply to this session, this project or everywhere, and it takes effect at once. In `settings.yaml` the same choice is a map from action to keys:

```yaml
interface:
  keybindings:
    pancode.model.select: alt+p
```

An empty list turns an action's key off. `/help` lists every action with the keys it has now.

## Keys the PanCode window keeps

The PanCode window takes these keys for itself and passes every other key to PanCode.

| Key | On a Mac | What it does |
| --- | --- | --- |
| Ctrl+Shift+T | Cmd+T | Opens the menu for a new tab. On a Mac it opens a tab in your home folder at once |
| Ctrl+Shift+W | Cmd+W | Closes the pane you are in, and the tab when that was its last pane |
| Ctrl+Shift+B | Ctrl+Shift+B | Shows or hides the sidebar |
| Ctrl+Shift+F | none, use `/find` | Searches conversations, open tabs, threads and file names |
| Ctrl+Shift+Alt+N | Ctrl+Shift+Option+N | Goes to the next tab or pane that waits for you |
| Ctrl+Tab, Ctrl+Shift+Tab | The same | Next and previous tab |
| Ctrl+Shift+C, Ctrl+Shift+V | Cmd+C, Cmd+V | Copy and paste |
| Ctrl+=, Ctrl+-, Ctrl+0 | Cmd+=, Cmd+-, Cmd+0 | Larger, smaller and normal text size |
| F11 | Ctrl+Cmd+F | Fullscreen |

On Windows, Ctrl+V and Shift+Insert paste too.

## Other keyboard layouts

On a Greek layout the shortcuts follow the position of the key, so Alt and the `μ` key opens the model picker. Text is never rewritten. On other layouts, shortcuts follow the letter.

## Links

In fullscreen, Ctrl+click opens a web link in your browser. Over SSH there is no browser to open, and PanCode says so. In regular mode, your terminal handles clicks on links.

## Limits

- Detection reads environment variables. Over SSH some of them do not arrive, and PanCode then assumes that Alt works. Use Ctrl+G when it does not.
- `Ctrl+Z` suspends PanCode on Linux and macOS. Windows has no such feature.
- What the sidebar, the new-tab menu and the search of the window do is in [The PanCode window](/docs/guide/panes-and-files.html).
