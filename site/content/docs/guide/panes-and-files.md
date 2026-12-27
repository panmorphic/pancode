# The PanCode window, panels and the Board

Tabs, panes and panels, reading a file, the Board, and answering from a second terminal.

## Terminal, window or browser

PanCode is one program with three faces. They share your models, settings and sessions, so you can change between them.

| You want | Start it with |
| --- | --- |
| PanCode in the terminal you have, also over SSH | `pancode` |
| A window of its own with projects, tabs and splits | The PanCode entry in your app menu |
| PanCode in the browser | `pancode gui --open`, or `/web` in a session. See [PanCode on the web and from a phone](/docs/guide/gui.html) |

The PanCode window is a terminal made for PanCode. The installer brings it to Linux x64, WSL 2, Windows x64 and Macs with Apple silicon.

## The window

It opens with Panos in your home folder. That is the place to ask which project to work on, or for things that belong to no project. The `+` beside a project opens a tab in that project; every tab is a session of its own.

| Key | What it does |
| --- | --- |
| Ctrl+Shift+B | Show or hide the sidebar with your projects and tabs |
| Alt+I | Manage tabs and panes: focus, move, rename, hide, close |
| Alt+~ | A quick shell beside the conversation |

A badge on a tab says that its session waits for your answer. To have your tabs and sessions back at the next start, set `window.restoreOnLaunch: true` in your user settings.

Panos can use the window too: "run the dev server in a split below" gives you a pane you can see and stop. In `tmux`, `zellij` and `herdr` it can do the same with their panes.

## Panels in every terminal

These panels are part of PanCode itself and need no special window:

| Key | Panel | Shows |
| --- | --- | --- |
| Alt+1 | Chat | The conversation |
| Alt+2 | Workers | Who works for you, and what they do now |
| Alt+3 | Tasks | The plan Panos follows. You can add, move and drop steps |
| Alt+4 | Board | Data, charts and experiments of this session |
| Alt+5 | Views | Every output, run record and file the session made |

Arrow keys move, Enter goes one level in, Left goes back out, and `/` filters. Esc returns to the chat. On an empty input box, Down opens the workers and Right the tasks.

## Example: work with a file and a result

Type `@` and a few letters to find a file. With a file selected, **Right** opens it for reading above your text, PgUp and PgDn turn its pages, and **Tab** puts its name into your request:

```text
@data/runs.csv Plot the loss per epoch for each run and tell me which one overfits.
```

When the turn ends, press **Alt+4**. **Data** shows the table with its columns and rows, **Chart** the figure, and **Experiment** compares a run with its baseline. `/board chart` opens that view directly. `r` draws it again after the data has changed.

## Watch or answer from a second terminal

A session can let another terminal in. Say in the session how much it may do:

```text
/attach approve
```

PanCode answers with the line to type in another terminal on that machine:

```sh
pancode session attach <id> --role approver
```

| In the session | In the other terminal | It can |
| --- | --- | --- |
| `/attach observe` | no `--role` | Read along |
| `/attach approve` | `--role approver` | Also answer approval cards and questions |
| `/attach pair` | `--role pair` | Also send messages and stop the turn |

The lower of the two counts. Without `--role` you can only read along, whatever the session allows. In the other terminal, `:approve` and `:deny` answer a card and `:reply <answer>` a question.

This works over SSH too, for example to answer a question from a laptop: `ssh -t <host> pancode session attach <id> --role approver`. Only your own user account can connect. `/attach off` ends it. Native Windows does not have it.

## Limits

- The Panes & Tabs manager belongs to the PanCode window. In another terminal, use that program's own keys for tabs and splits.
- `pancode --persist` keeps a full terminal alive after a lost connection, on Linux with `herdr`. An ordinary terminal ends with its connection.
- The installer adds a few marked lines to your shell's startup file, so that the window knows each pane's folder. `--no-modify-path` leaves them out, and `pancode uninstall` removes them.

[Use panels, files and the Board](/tutorials/panels-files-and-the-board.html) goes through this with pictures. [Share a workspace](/tutorials/share-a-folder-with-a-teammate-or-a-second-terminal.html) covers two people.
