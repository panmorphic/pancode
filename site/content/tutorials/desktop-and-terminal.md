::: steps Work on the same project in two places
### Open a project in your terminal

Start in a checkout. The `pancode` command stays in the terminal where you run it:

```sh
cd /path/to/your/project
pancode
```

`/tour` shows the screen in four short cards. Press **Alt+1** through **Alt+5** for the chat, the workers, the tasks, the Board and the views. While Panos works, **Enter** queues another message for the next pause. **Alt+S** interrupts to send it now.

### Work in two panes

Start PanCode from your app menu, Start Menu or `~/Applications/PanCode.app`. The installer includes the window on Linux x64 with glibc 2.28 or newer, WSL 2 x64, Macs with Apple silicon and Windows x64.

Press **Ctrl+Shift+B** for the sidebar. Open a project, then press **Alt+~** to open a shell beside the conversation. Check the diff with `git diff`. Use **Alt+I** to manage tabs and panes. To restore them at startup, set `window.restoreOnLaunch: true` in your user settings.

::: capture panterm-home panterm-tabs-panes
:::

On Windows, including WSL with the Windows app, closing the window hides a running session if the tray icon is active. Choose **Quit PanCode** from the tray to end the sessions. On Linux and macOS, closing the window ends them.

### Open the same session on the web

Type `/web` in the conversation. If PanCode cannot open a browser, it prints the address. To start from the workspace list instead, run:

```sh
pancode gui --open
```

Open the workspace and choose a task. In the **Session** column, open **Review changes** to check the diff. Open **Session files** for the tool output. Type `/` in the composer for session commands.

::: capture gui-task
:::

If you see **Reconnecting**, wait for the app to retry. **Not connected** means sign-in failed. Run `pancode gui` again or paste a fresh launch link.
:::

## Review a request

At the `default` level, Panos can edit files in the project. For a call that needs your decision, a card shows the command and the folder. On the web, choose **Approve once** or **Deny**. In the terminal, **Enter** allows the call and **Esc** denies it without stopping the turn.

## Start the web workspace at login

On Linux or WSL 2 with a systemd user session, run:

```sh
pancode gui background install --open
```

For an optional Linux desktop entry, run `pancode gui launcher install`. The background service and launcher each have an `uninstall` command. The [web app guide](/docs/guide/gui.html) covers those options.
