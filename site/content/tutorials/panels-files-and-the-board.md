::: needs
Start in a project with a working model connection. To try the Board, open it once with **Alt+4** before you ask Panos to read a dataset or make a chart.
:::

## Open panels from the empty composer

Start PanCode in your project:

```sh
pancode
```

With nothing typed, arrow keys open panels around the composer, and window shortcuts open the sidebar and pane manager:

::: compare
| Shortcut | What opens |
| --- | --- |
| Down (empty composer) | Workers: the session's workers, grouped by Needs input, Running and Completed |
| Right (empty composer) | Tasks: the task board |
| Up (empty composer) | Your earlier messages |
| `Ctrl+Shift+B` | The sidebar of the PanCode window, with your tabs by project or thread and the files of the tab |
| `Alt+I` | Panes & tabs manager in the PanCode window |
:::

Only the first press of a held arrow counts, so holding Down while walking back through history stops at the empty draft. With a draft, the arrows move the cursor as usual. **Alt+1** to **Alt+5** jump straight to the chat, the workers, the tasks, the Board and the views, and `?` shows the key card.

## Move inside a panel

Use Up and Down to select an item. Enter or Right opens it. Left or Backspace takes you back. Tab and Shift+Tab switch sections. Esc backs out one level, then closes the panel. In Settings and Views, `/` filters the list.

::: steps
### Follow a worker

Ask Panos for work that dispatches a worker, then press Down on the empty composer. Select the run and press Enter for its detail: the phase, the running call and the tail of its output. Press Enter or Right again to follow its live stream across the whole panel, including retries and fleet steps.

::: capture tui-worker-list
:::

### Steer or cancel it

The panel's footer shows the actions the selected run offers. Press `Space` to open a steer field right under the run and reply without leaving the panel, `m` to prefill `@<runId>` in the composer, `r` to mark listed failures as read, and `x` twice to cancel a live worker. Left goes back to the list.
:::

## Open a second pane

In the PanCode window, press **Ctrl+Shift+B** for the sidebar and **Alt+I** (or **Ctrl+G** then `i`) to manage tabs and splits. Use **Alt+~** for a quick shell. In other terminals, Panos can control panes in `herdr`, `tmux` or `zellij`.

To see how much of the conversation fits in the model's next request, use **Alt+K** or `/context board` in a wide fullscreen terminal. This is separate from the results Board.

## Look at a file without leaving the draft

Type `@` in the composer. A bare `@` lists recent and changed files first. As you type, an exact file name ranks first, then names that start with what you typed, then deeper matches. Start with a folder name and a slash to search only that folder.

With a file selected, press Right. A read-only viewer opens above your draft and follows the selection as you move through the list. PgUp and PgDn page it, and Left closes it. Right on a folder opens the folder. Tab completes the reference, and Esc closes the list and keeps what you typed.

::: result What you get
The file reference goes into your message only when you complete it. Looking at a file sends nothing to the model.
:::

From 0.9.21 the PanCode window on Linux and Windows has the same for the mouse. **Files** at the bottom of the sidebar shows the folder of the tab you are in.

Click a file to read it beside the chat while your draft stays as it is. Right-click it and choose **Mention in the prompt** to put the reference into your message.

## Follow results on the Board

Press **Alt+4** or run `/board`. The Board panel has three views:

- Data lists the datasets the session read, wrote or queried, with their shape and grain. Data and Chart start recording with the turn after you first open the Board in a session.
- Chart shows the figures the session's turns produced.
- Experiment compares the project's model runs against their baselines.

Tab moves between views, and Enter opens a row one level down, such as one dataset. Press `r` to run a view again. The views refresh after a turn that could change files, and when analysis code records new board facts.

`/views` opens every artifact of the session as a full page: the transcript, evidence, finished runs with their sealed records, tool output and the same board views.

If your terminal cannot display a figure, open its file directly. The Board uses a text caption for SVG figures and on 16-colour terminals.
