# Settings and where they live

Change a setting, know which file it lands in, and repair a file that does not load.

## Change a setting

Open `/settings` in a session, or `pancode configure --settings` in a shell. Both show the same areas in words, with what each choice does. From a script, or when you know the name:

```sh
pancode config get context.compaction.threshold
pancode config set context.compaction.threshold 0.7
pancode config unset context.compaction.threshold
```

`get` also says which file the value came from. Lists and maps, such as key bindings, are edited in `/settings` or in the file. `/reload` brings a hand-edited file into a running session.

## Where settings live

| Layer | File | For |
| --- | --- | --- |
| Yours | `settings.yaml` in the configuration directory | All your projects |
| The project's | `.pancode/settings.yaml` | Everyone who works in the repository. Commit it |
| Yours in this project | `.pancode/settings.local.yaml` | You, here. Git ignores it |
| This session | No file | A choice made with **This session** in `/routes` or `/model` |

A lower row wins over a higher one. Maps are merged key by key; a list or a single value replaces the one above. `pancode paths` prints the configuration directory, and `pancode config inspect` shows the result of all layers.

## Example: one project on a local model

Your default is a subscription, but this repository must stay on your own server. In the repository, write `.pancode/settings.local.yaml`:

```yaml
version: 2
routes:
  main: workstation/qwen3-coder
  agents: workstation/qwen3-coder
  side: workstation/qwen3-coder
```

`workstation` is a connection from your user settings. Start PanCode there and check who answers:

```sh
pancode routes
```

The other projects are unchanged.

## What a project may not decide

PanCode uses a project's own settings only after you have approved them with `/trust`, and asks again when they change. Some keys count only in your user settings, whatever a project says: those that spend money, widen permissions, open the sandbox or hold credentials. A project cannot turn on yolo, allow metered calls or add a login.

## Settings people look for

| You want | Key | Default |
| --- | --- | --- |
| A limit on what a session spends on priced models | `safety.limits.sessionCostUsd` | `5` |
| No questions during a long job | `safety.autonomy` | `default` |
| A question to wait for you | `safety.unattendedAfterMs` (`0` waits) | `300000` |
| Less or more on the screen | `interface.outputDetail` | `standard` |
| Light or dark by hand | `interface.theme` | `auto` |
| Answers in your language | `chat.replyLanguage` | unset |
| No update in the background | `interface.autoUpdate` | `true` |
| Your tabs back after a restart of the window | `window.restoreOnLaunch` | `false` |
| Folder names completed in `/cwd` | `context.homeMap.enabled` | `false` |
| No credit line for PanCode in commits | `integrations.git.commitAttribution` (`false` leaves it out) | `true` |

For any other, ask Panos: "Which setting controls how many workers run at once?" The full reference ships with PanCode, and Panos can read it.

## When the file does not load

PanCode reads settings strictly. A wrong key or value stops with the file, the line and the name of the key. `pancode doctor` shows what is wrong and what it could repair; `pancode doctor --fix` does it. To replace one bad value, use `pancode config set`. `pancode configure --edit` opens the file in your editor and checks it before it saves.

To begin again, `pancode reset --settings` deletes the settings file and keeps credentials and sessions.

## What to commit

PanCode keeps its own generated files in `.pancode/` out of Git with a `.gitignore` there. What you write, such as settings, agents, prompts, rules and checks, can be committed. If your repository ignores all of `.pancode/`, remove that line first.

To set something for one process only, such as a key in CI, see [Environment variables](/docs/guide/environment-variables.html).
