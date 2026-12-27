# Commands and shortcuts

What the terminal shows, which command does what, and the keys to learn first.

## Start it

| Command | Use it to |
| --- | --- |
| `pancode` | Open the terminal in the project folder you are in |
| `pancode --continue` | Open the last session of this folder; `--resume` lets you pick one |
| `pancode configure` | Connect a model with Guided setup |
| `pancode doctor` | Check the installation and the connections |
| `pancode routes` | See and change which model does which job |
| `pancode config get <path>` | Read one setting; `config set` and `config unset` change it |
| `pancode run "<task>"` | Do one task without the terminal interface, for scripts and CI |
| `pancode gui --open` | Open the web workspace on this machine |
| `pancode upgrade` | Update PanCode |

`pancode --help` lists the commands of your version, `pancode --help --all` every command path, and `pancode <command> --help` explains one.

## The screen

The welcome shows the folder and, below it, one thing: what stops you from working and the command that solves it, or your last session here. Your first message replaces it with a header that names the folder and branch. The input box and the footer stay at the bottom. The footer says what is running, whether someone waits for you, which model answers and whether PanCode asks before it acts.

In the input box, `/` lists commands, `@` attaches a file, `!` runs a shell command whose output Panos sees, and `!!` runs one it does not see. `?` on an empty box shows the keys. If you close the terminal with half a message typed, it is back when you open the session again, and it is never sent by itself.

## A short session

```text
Why does the date parser reject two-digit years? Read only, change nothing.
```

While Panos reads, you remember a detail. Type it and press **Enter**. It waits in the queue and Panos reads it before its next step, without stopping the work:

```text
The failing case is in tests/parse_test.py
```

If Panos goes the wrong way, type the correction and press **Alt+S**. That stops the current step and sends your text at once. **Esc** only stops. Then ask for the change, look at it, and take it back if you do not like it:

```text
Fix it and run that one test.
/views
/rewind
```

`/views` holds the full output of each step. `/rewind` lists every path it would restore or remove before it touches a file.

## Commands by what you want

| You want to | Command |
| --- | --- |
| Choose who answers | `/model` for the chat, `/routes` for every job, `/thinking` for the effort |
| Look around in a session | `/views` for outputs, `/usage` for tokens and cost, `/context` for what the model holds |
| Go back | `/rewind` for files, `/tree` for the conversation, `/fork` to try a second way |
| Leave and return | `/rename` to give it a name, `/resume` to reopen it, `/new` for a fresh one, `/handoff <goal>` to continue in a fresh one |
| Keep a list | `/tasks` for this session's tasks |
| Ask without disturbing the work | `/btw <question>`, which never enters the conversation |
| Use other agents | `/run <agent> <task>`, `/fleet`, `/poll`, `/council`, `/arena`, `/climb` |
| Repeat something | `/loop <interval> <task>`, five times unless you add `--count <n>` or `--until-stopped`; `/loop` alone lists what runs |
| Remember or forget a fact | `/remember`, `/forget`, `/memory` |
| Add skills and tools | `/hub`, `/skill <name>`, `/mcp` |
| Change PanCode | `/settings`, `/reload` after editing a file, `/trust` for a project's own configuration |
| Speak instead of typing | `/voice` |
| Continue in the browser | `/web` |
| Save or report | `/export` writes the conversation to a file, `/report` drafts a bug report |

Familiar names work too: `/clear` is `/new`, `/exit` is `/quit`, `/undo` is `/rewind`, `/cost` and `/status` open `/usage`, `/config` and `/login` open settings, and `/init` writes a project handbook. A mistyped command names the closest one and keeps your text. `/help` searches all of them.

## Keys worth learning first

| Key | Action |
| --- | --- |
| Enter | Send. While Panos works, the message waits for the next pause between steps |
| Alt+S | Send now: stop the current step and send the text |
| Esc | Close what is open, or stop the running turn. On an approval card, deny that one call |
| Ctrl+J | New line, in every terminal. Shift+Enter works in many |
| Alt+Q | The queue: reorder, edit, send or remove waiting messages |
| Alt+M | Choose a model |
| Shift+Tab | Change how long the model thinks |
| Alt+O | Change the output detail: compact, standard or detailed |
| Alt+U | Open the footer: what runs, with the keys to open or stop it |
| Alt+1 to Alt+5 | Chat, workers, tasks, Board and views |
| Alt+L | PanHub |
| Alt+B | Send the running command or worker to the background |
| Ctrl+R | Search the conversation |

**Ctrl+G** and then the letter does the same as Alt and the letter, also in terminals that keep Alt for themselves. Change a key under `interface.keybindings` in your settings. [Keyboard and terminals](/docs/guide/keyboard-and-terminals.html) covers terminals and keyboard layouts that need help.

## Output detail

Compact shows each step in one row and leaves out the model's thinking. Standard adds the thinking and the end of each command's output. Detailed adds times, tokens and more of every result. Alt+O changes the whole screen at once, earlier messages included. It never changes what happened or what PanCode asks you.

## Leave

Ctrl+C first clears the text you typed, then stops the turn. Two presses within three seconds on an idle screen leave, and so do `/quit` and Ctrl+D on an empty box. PanCode prints what the visit did and the exact `pancode --resume <id>` line that brings it back.

## Limits

- The commands and keys are those of the terminal. The [web app](/docs/guide/gui.html) and [editors](/docs/guide/interop.html) offer part of them.
- `/help` shows your keys, with your own changes and the ones your terminal takes away. This page shows the defaults.
- A slash command is not a permission. What Panos may do without asking is set by the [autonomy level](/docs/guide/tool-usage.html).
