# PanCode on the web and from a phone

Open PanCode in the browser, follow several tasks, and reach it from another device.

## Open it

```sh
pancode gui --open
```

This opens your projects and sessions in the browser. It is an alpha: useful every day, and still changing. In a terminal session, `/web` opens that one session there, or prints its address where no browser can open.

PanCode itself serves the page, from your machine and only to it. It uses the same connections, settings and sessions as the terminal, so a task you began in one can go on in the other. On a desktop, the installer also sets up a background service, so that the page works without a terminal. If yours has none:

```sh
pancode gui background install --open
pancode gui background status
```

The service knows only saved credentials. Store a key that lives in your shell with `pancode auth login <connection>`.

## Work in it

Choose a project, start a task and type as you would in the terminal, with `/` for commands and `@` for files. Several tasks can be open. Four turns run at once by default; the next one shows **Waiting for a slot**. `interface.guiTurnCapacity` changes that number.

A mark in the sidebar shows which session needs an answer. A task that nothing runs in and nobody looks at pauses after a while. Its text stays readable, and you can resume it.

## The Session column

Beside the conversation stands what the task has done:

- the folder, the branch and the state of Git
- the model, the context it holds, tokens and cost
- the plan, the workers and the branches of the conversation
- **Changes**, where each file opens as a diff
- **Artifacts**, with the output of each step and the run records

Look at **Changes** before you commit.

## Approvals

The card shows the command and its folder. **Approve once** covers this call; some cards also offer the same thing for this session. The two autonomy levels are those of the terminal, with the same [rules](/docs/guide/tool-usage.html): `default` asks when it has to, and contained `yolo` never asks and refuses instead.

When a project brings its own hooks, settings or packs that you have not approved, a notice above the conversation names them and the command that shows them.

## From a phone or another computer

The page listens only on your own machine at first. With [Tailscale](https://tailscale.com) on both devices, publish it inside your private network:

```sh
pancode gui --tailnet
```

It accepts only your own Tailscale login. `pancode configure` has the same under **Workspace**, **Use PanCode from a phone**, with a code to scan. Sign-ins can be revoked in Settings.

`--listen <ip>` serves the page on one address of this machine instead, for example in a home network. That connection is plain HTTP, so use it only in a network you trust, and prefer the first way.

For a machine you reach over SSH, add it with `pancode fleet hosts add <id> --host <address>` and choose it in the machine switcher. Its sessions stay there; your browser only shows them.

## When it does not connect

| You see | Do this |
| --- | --- |
| **Reconnecting** | Wait. The connection dropped, and the page tries again by itself |
| **Not connected** | Your sign-in is no longer valid. Run `pancode gui` and open the new link, or paste it into **Launch link** |
| The link does nothing | It works once, for one minute, or for ten when it is for another device. Ask for a new one |
| A model is missing | The key lives only in your shell. Save it with `pancode auth login <connection>` |
| No page at all | `pancode gui background status`, then `pancode gui background restart` |

## Limits

- Dictation, tabs and splits belong to the terminal and [the PanCode window](/docs/guide/panes-and-files.html).
- The link that `pancode gui` prints lets its reader into your sessions. Do not share it.
- Closing the browser does not stop a task that is running.

[The PanCode window, any terminal, or the web](/tutorials/desktop-and-terminal.html) opens one project in all three.
