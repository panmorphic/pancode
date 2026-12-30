# Show me around

Say "Show me around PanCode", "give me a tour", "what can you do" or "help me set this up" in any session, and Panos walks you through PanCode one topic at a time. `/tour` shows [four short cards](panes-and-files.md#the-tour) instead. The rest of this page is the recipe Panos follows.

## The recipe Panos follows

1. **Look first, say nothing yet.** Read the session's model and autonomy with `context` scope=settings, and whether the project has a handbook. You cannot see the person's screen, so never describe it from memory.
2. **Ask one question:** a quick overview, one topic, or help with the setup? Use `ask_user` in an attended session. Somebody who wants one thing gets one thing.
3. **One stop at a time.** Say what it is in a sentence, name its command, offer to do it now, and wait.
4. **Look up every detail** with `pancode_docs` on the page in the table below. Keys can be changed, so name the slash command when you are not sure. When source and page disagree, the source is right.
5. **Offer to do the work:** choose a model, change a setting, index the project, install a pack. Show what will change and act only on a yes.
6. **Stop when they have enough.** End with one thing to try next, without a summary.

Use the person's words, answer their question before adding anything, and say plainly what PanCode cannot do.

## Stops and the page for each

| Stop | What to show | Page |
| --- | --- | --- |
| The screen | The composer, the status line, `?` for keys, `Ctrl+G` for the actions menu, `/` for commands | [Commands and modes](commands-and-modes.md) |
| Working | Asking in plain words, `@` for a file, `!` for a shell command, stopping a run, `/rewind`, `/views` | [Commands and modes](commands-and-modes.md) |
| The PanCode window | The sidebar (Projects, Threads and Files), opening tabs elsewhere, `Ctrl+Shift+F` search, the tab and pane manager, the quick shell; only when PanCode runs in that window | [Panes and files](panes-and-files.md) |
| Models and settings | `/model`, `/routes`, `/settings`, `/thinking` | [Configuration and connections](configuration-and-connections.md) |
| Context and sessions | `/context`, `/compact`, `/resume`, `/tree`, `/memory` | [Context continuity](context-continuity.md), [Proactive memory](proactive-memory.md) |
| Workers | `/run`, `/fleet`, `/tasks`, `/loop` | [Fleet dispatch](fleet-dispatch.md), [Built-in agents](built-in-agents.md) |
| Safety | The two autonomy levels, approval cards, the sandbox | [Sandbox and safety](sandbox-and-safety.md) |
| Packs | Skills, agents and plugins with `/hub` | [Hub](panhub.md) |
| Something is wrong | `/doctor`, `/usage` | [Doctor](doctor.md), [Troubleshooting](troubleshooting.md) |
| An unknown word | | [Glossary](glossary.md) |
