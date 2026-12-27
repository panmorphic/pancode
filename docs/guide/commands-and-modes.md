# Commands and Modes

Every `pancode` command, launch flag, slash command and key, with the page that holds the details. `pancode <command> --help` prints a command's flags, `pancode --help --all` every command path, and `pancode help --json` the same as one JSON document.

## CLI commands

An unknown command prints `error: unknown subcommand: <name>` and exits 2. Exit codes and output formats are in [Exit codes and output](exit-codes-and-output.md).

| Command | What it does | Details |
| --- | --- | --- |
| `pancode` | Start a conversation in this folder. | [Launch flags](#launch-flags) |
| `pancode run "<task>"` | Run one task without a terminal; `--agent <id>` runs a fleet agent. | [Headless run flags](#headless-run-flags) |
| `pancode arena`, `climb` | Let 2 to 4 models compete on one task, or improve one number round by round. | [Arena and climb](arena-and-climb.md) |
| `pancode acp` | Serve PanCode to an editor over stdio. | [ACP](../architecture/acp.md) |
| `pancode gui` | Open the desktop app. | [Desktop app](gui.md) |
| `pancode session` | `list`, `history`, `show`, `export`, `prompts`, `artifacts`, `rename`, `fork`, `remove`, `compact`, `attach`, `reattach`, `terminate`. | [Context continuity](context-continuity.md) |
| `pancode fleet`, `playbook` | Run playbooks; inspect, wait on, verify, land or cancel runs; manage SSH hosts. | [Fleet dispatch](fleet-dispatch.md) |
| `pancode evidence`, `telemetry` | Read the sealed evidence, calls, cost and health of sessions and runs. | [Telemetry](../architecture/telemetry.md) |
| `pancode usage` | Tokens and spend across sessions, 30 days by default. | [Telemetry](../architecture/telemetry.md) |
| `pancode configure`, `connections`, `models`, `auth`, `routes` | Add a model connection, sign in, and choose which model does which job. | [Configuration and connections](configuration-and-connections.md) |
| `pancode config` | `get`, `set`, `unset`, `inspect`, `export` or `import` settings; `trust` a project's configuration. | [Configuration reference](configuration-reference.md) |
| `pancode systemone` | Choose and check a decision model (experimental). | [System One](system-one.md) |
| `pancode doctor`, `paths` | Check the installation; print PanCode's directories. | [Doctor](doctor.md) |
| `pancode upgrade`, `reset`, `uninstall`, `programs` | Update, clear state, remove PanCode, or install pinned components. | [Installation and lifecycle](installation-and-lifecycle.md) |
| `pancode context` | Handbook, codemap, wiki and working set of this project. | [Project context](../architecture/project-context.md) |
| `pancode agents`, `tasks`, `verifiers` | List and check agent recipes, operator tasks and project checks. | [Built-in agents](built-in-agents.md), [Quality policy](quality-policy.md) |
| `pancode memory`, `claims` | Review memory records and the project's recorded claims. | [Evidence and memory](../architecture/evidence-and-memory.md) |
| `pancode store` | Keep datasets and results with their origin. | [PanStore](panstore.md) |
| `pancode semantic` | Search by meaning (beta). | [Semantic context](semantic-context.md) |
| `pancode hub`, `extensions`, `archive` | Install packages, author extensions, move resources between machines. | [Hub](panhub.md), [Extensions](harness-extensions.md), [Extensions and sharing](extensions-and-sharing.md) |
| `pancode mcp` | Add, trust, test and sign in to MCP servers. | [MCP configuration](configuration-reference.md#mcp-configuration-and-trust) |
| `pancode interop` | Inspect other coding agents and adopt their resources. | [Interoperability](interop.md) |
| `pancode report` | Preview, then send a report to the maintainers. | [Report a problem](troubleshooting.md#report-a-problem-to-the-maintainers) |
| `pancode analytics` | Inspect or opt in to product analytics, off by default. | |
| `pancode schema <name>` | Print a published JSON schema: `run-result`, `run-events`, `task`, `help`, `fleet-result`. | |

## Launch flags

Flags for an interactive start. They apply to this session and change no saved setting.

| Flag | Effect |
| --- | --- |
| `--resume [id\|prefix\|name]`, `-r` | Open that session; without a value, open the picker. No match or several exit 2. |
| `--continue`, `-c` | Open the newest session of this folder that reached a model turn. |
| `--fork` | With `--resume <id>` or `--continue`, work in a copy and leave the original alone. |
| `--model <ref>`, `--thinking <level>` | Main model and thinking level. |
| `--route <role=target>`, `--routes <set>` | Override one role's route (repeatable), or activate a named route set. |
| `--api-key <key>` | Key for the connection this start uses. |
| `--autonomy default\|yolo` | Autonomy level. |
| `--allow-tools`, `--deny-tools`, `--delegate-tools` | See [Operator tool allowlists](#operator-tool-allowlists-in-interactive-sessions). |
| `--max-context-tokens <N>` | Cap the context; never enlarges the server's window. |
| `--no-context-files`, `-nc` | Leave out `PANCODE.md`. |
| `--no-skills`, `--skill <path>` | Turn off skill discovery; load one skill (repeatable, also with `--no-skills`). |
| `--no-mcp` | Start no MCP server, for workers too. |
| `--session-file <path>` | Keep a JSON record of the session's state there, replaced by an exit record at the end. |
| `--persist` | Keep the terminal running after a disconnect (Linux with `herdr`); return with `pancode session reattach <id>`. |
| `--attach observe\|approve\|pair` | Let other terminals join. See [Attach](panes-and-files.md#attach-to-a-running-session). |
| `--version`, `-v` | Print the version. |

Only `--api-key`, `--no-context-files`, `--no-skills`, `--no-mcp` and `--skill` also reach `pancode run` and `pancode acp` from before the command. Any other launch flag before a command exits 2 and says where it belongs.

### Operator tool allowlists in interactive sessions

`--allow-tools <names>` limits the main agent, `--delegate-tools <names>` its workers, and `--deny-tools <names>` removes tools from an allowlist too. Each takes comma-separated capability names; `*` in a name matches any characters (`mcp_radius__*`), and `none` allows nothing. Without `--delegate-tools`, workers inherit the main agent's list. A prompt, skill or recipe can narrow these limits but never widen them. Allowing `gateway` alone allows none of the capabilities behind it. Source: `src/core/turn-constraints.ts`.

## Project trust

PanCode ignores a project's own configuration until you trust it. Review and approve it on the card at start, with `/trust` in a session, or with `pancode config trust <surface>` in a shell.

| Surface | Files |
| --- | --- |
| `safety` | nearest `.pancode/safety.yaml` upward from the workspace |
| `hooks` | `.pancode/hooks.yaml`, `.pancode/hooks.local.yaml` |
| `settings` | `.pancode/settings.yaml`, `.pancode/settings.local.yaml` |
| `extensions`, `plugins` | `.pancode/extensions/state.json`, `.pancode/plugins/state.json` |
| `handbook` | the repository's handbook, for work that reaches it from another repository |

`pancode config trust <surface>` prints the files and the approval command, `--hash <sha256>` approves exactly those bytes, and `--revoke` removes the approval. Changed `settings`, `safety` or `hooks` files need approval again; `extensions` and `plugins` are approved by package identity. Approval holds for one surface in one workspace, never for a parent or child folder. Settings and safety apply after a restart, extensions after `/reload extensions`, plugins after `/reload hub`. MCP servers are trusted separately with `/mcp trust <id>`. What each surface may change is in [Sandbox and safety](sandbox-and-safety.md#what-a-project-can-change).

## Headless run flags

`pancode run "<task>"` runs one turn and prints the answer on stdout. `pancode run --help` explains every flag and `pancode help run --topics` the longer rules; this table finds the flag.

| To | Use |
| --- | --- |
| Pass the task | text, `@file`, `-` for stdin, `--task-file <json>` (schema: `pancode schema task`), `--cwd <dir>` |
| Choose the model | `--route`, `--routes`, `--model`, `--thinking`, sampler flags such as `--temperature` |
| Limit what it may do | `--read-only`, `--allow-tools`, `--deny-tools`, `--delegate-tools`, `--no-delegate`, `--sandbox required` |
| Choose what an ask does | `--autonomy`, `--on-permission deny\|fail`, `--answers <file.yaml>` |
| Limit time and cost | `--timeout`, `--max-requests`, `--max-tool-calls`, `--max-cost-usd`, `--require-priced` |
| Get machine output | `--output-format json\|stream-json`, `--output-schema <file>`, `-o <path>`, `--full-usage` |
| Require a result | `--output <path>`, `--verify "<cmd>"` with `--fail-on-verify`, `--exit-code`, `--fail-on-noop` |
| Continue a session | `--resume <id>`, `--continue`, `--fork`, `--name <text>` |
| Start at most once | `--idempotency-key <key>`, then `--status`, `--result` |
| Look before running | `--dry-run`, with `--show-system-prompt` |
| Steer while it runs | `--steer-channel <path>`, `--attach` |
| Run a fleet agent | `--agent <id>` with `--runtime`, `--tool-profile`, `--require`, `--worktree`, `--review`, `--record` |

Rules that surprise:

- A headless run uses `yolo` only when `--autonomy yolo` is on the command line, not from settings.
- An ask that the safety judge does not settle is denied, because nobody is there to answer. Name the actions a job needs in the task.
- `--turn-mode answer|proposal|change` guides the model and grants or forbids nothing. Use `--allow-tools` or `--read-only` to restrict.
- A failed `--verify` check does not change the exit code without `--fail-on-verify`. The checks run on the host, outside the sandbox.
- `--max-cost-usd` cannot bound a route without a price, and calls already in flight can pass it.
- Interactive slash commands are refused; skills and prompt templates work. `\/text` sends text that starts with a slash.
- With `--cwd`, give the `PANCODE_*_DIR` variables absolute paths.

### Script the author with --answers

`pancode run --answers <file.yaml>` answers the questions only the author may answer: an extension's interview steps and `ask_user` questions marked `operator_only`. Permission asks stay denied and the model's ordinary `ask_user` call is still refused.

```yaml
answers:
  - id: plan-introduction          # an extension question's checkpoint id
    choice: Approve this plan as shown
  - header: Research question      # the question's header, exactly
    note: Does tiered caching cut tail latency?
  - match: "^Accept the"           # a regular expression over header and question text
    choice: Keep it pending
```

Each entry has exactly one of `id`, `header` and `match`, and a `choice` (a label, or a list for a multi-select question), a `note`, or both. The first matching entry answers. A question no entry matches, or whose `choice` is not offered, ends the run with exit 5 and `outcomeDetail: "unscripted"`. An unreadable or invalid file exits 2 before the run starts.

### File references with @path

`@path` in the composer or in a `pancode run` task adds that file to the message; quote a path with spaces, `@"my file.txt"`. Text up to 256 KiB goes in whole, a larger or binary file is only named, PDFs and archives go in as up to 32 KiB of extracted text or listing, and images go in as images. `@<id>:<uri>` reads a resource of a trusted MCP server. In a headless run a missing file exits 2. Source: `src/tools/file-references.ts`.

## Interactive slash commands

Type `/` at the start of the composer for the command list, or `/help` for commands and keys. Registry: `src/session-control/slash-commands.ts`.

| Command | What it does |
| --- | --- |
| `/help [query]`, `/tour`, `/whatsnew` | Commands and keys; a walk through PanCode; what this release brings. |
| `/new`, `/resume [id\|prefix\|name]`, `/rename [name]` | Start, reopen or name a session. Alias `/clear` is `/new`. |
| `/fork [name]`, `/tree` | Branch from an earlier turn into a new session; move within this conversation. |
| `/rewind` | Restore workspace files from a snapshot. Alias `/undo`. |
| `/handoff <goal>` | Give this session's working state to a fresh session. |
| `/cwd [folder]` | Show the folder, or move the conversation to another folder and restart there. |
| `/export [--prompts] [path]` | Write the transcript as HTML, as Markdown for a `.md` path, or only your prompts. |
| `/quit`, `/restart [task]` | Leave, or restart into this session. Alias `/exit`. |
| `/model [pattern]`, `/thinking [level]`, `/routes use <name>` | Choose the model, the thinking level or a route set. |
| `/usage [tab]` | Quota, credits, tokens, cost, workers and health. Aliases `/cost`, `/status`. |
| `/context` | The context window; subcommands `board`, `compact`, `recall`, `init`, `refresh`, `reset`, `wiki`. Aliases `/compact` and `/init`. |
| `/memory`, `/remember <text>`, `/forget <target>` | See, add and remove memory. |
| `/run <agent> <task>` | Start one worker. Its answer stays out of the conversation unless you add `--share`. |
| `/fleet` | Running workers; `run <playbook>`, `share [run-id]`, `collectives`. |
| `/council <task>`, `/poll <n> <question>`, `/oracle <question>` | Ask several read-only agents, count votes, or have one advisor object. |
| `/arena`, `/climb` | Let models compete, or improve one number. |
| `/btw <question>`, `/draft <request>` | A side question or several draft answers that stay out of the transcript. |
| `/preview [text]`, `/template [preset]` | Show the draft as Markdown; build a prompt from sections. |
| `/loop <every> <task>` | A recurring job; `status`, `pause`, `resume`, `cancel`. |
| `/tasks`, `/decisions`, `/views [filter]`, `/board [view]` | Tasks, settled decisions, stored evidence and output, and the Board. |
| `/skill <name> [task]` | Run a skill; `/skill off` clears its tools. |
| `/hub`, `/extensions`, `/mcp` | Packages, extensions, and MCP servers. |
| `/settings [area]` | Settings. Aliases `/config` and `/login` open its Models area. |
| `/trust`, `/reload [target]` | Trust this project's configuration; re-read `settings`, `hub`, `extensions`, `prompts`, `mcp` or `all`. |
| `/doctor [--deep]`, `/upgrade`, `/report` | Check, update, or report a problem. |
| `/attach`, `/web`, `/voice` | Let another terminal join, open the session in the browser, dictate. |
| `/<server>:<prompt>` | Run a prompt of a trusted MCP server. |

An unknown command never reaches the model: `/stauts is not a command. Closest: /status (runs /usage). /help lists them all.` Start with `\/` to send text that begins with a slash. Commands over ACP are in [ACP](../architecture/acp.md).

### Change the model with /model

`/model` or `Alt+M` opens the picker; Enter uses the row for this session, and `s` opens a card that saves it for this folder or everywhere. `Tab` shows every model, typing filters, `Left` and `Right` change the thinking level, `r` refreshes the selected connection and `R` all. `/model <connection>/<model>` or `/model <model>` skips the picker. A change during a turn applies from the next turn, or at once while the request still waits for its first output and fits the new model. What each job uses is in [Who does what](configuration-and-connections.md#who-does-what-routes).

### Read quota and cost with /usage

`/usage` has the tabs Activity, Accounts, Session, Models, Workers and Health, opened with `1` to `6`. Percentages count what is used of an account's window, across all your devices; tokens and cost count only this session. Quota is cached for 5 minutes, and a failed refresh keeps the last reading marked `STALE`. A cost with `+?` has calls without a known price. For past sessions use `pancode usage`.

### Resuming sessions

`/resume` or `pancode --resume` opens the picker, and an id, unique id prefix or exact name goes straight to the session. It continues on the model it last used. If its folder is gone, PanCode offers **Continue here**, **Fork here** or **Cancel**. A headless run uses `pancode run --resume <id>` or `--continue`. A draft you did not send is kept with its session and comes back marked `restored`.

## Keybindings

`Alt` and a letter runs a PanCode action, and `Ctrl+G` and the same letter does it in terminals that do not deliver `Alt`. `Ctrl+G` alone opens the menu; `?` on an empty composer shows the keys, and `/help` lists every binding and conflict. Registry: `src/domains/config/keybindings.ts`. Terminal problems are in [Keyboard and terminals](keyboard-and-terminals.md).

<!-- keyboard-model:start -->
| Alt key | Menu letter | Action | Command |
| --- | --- | --- | --- |
| `Alt+M` | `m` | Model picker | `/model` |
| `Shift+Tab` | `t` | Cycle supported thinking effort for this session | `/thinking` |
| `Alt+O` | `o` | Cycle output detail: compact, standard, detailed | |
| `Alt+L` | `l` | Toggle the top-level hub | `/hub` |
| `Alt+I` | `i` | Manage tabs and panes in the PanCode window | |
| `Alt+K` | `k` | Show or hide the context board beside the fullscreen transcript | `/context board` |
| — | `e` | Once the session has started, open its card: the model and autonomy, the folders, the linked plan, branch, pull request or issue, up to three other sessions to switch to, and `Open in the browser` (shown only where a browser can open; opens this session in the local web view) | |
| `Alt+U` | `u` | Open the footer (tasks, what runs, model, context, week and cost); press again to close it | |
| `Alt+1` | `1` | Switch to the Chat panel | |
| `Alt+2 / Alt+W` | `2 / w` | Switch to the Workers panel: `2` is its strip position, `W` names it | `/fleet` |
| `Alt+3` | `3` | Switch to the Tasks panel | `/tasks` |
| `Alt+4` | `4` | Switch to the Board panel | `/board` |
| `Alt+5` | `5` | Switch to the Views panel | `/views` |
| `Alt+S` | `s` | Send now: interrupt the run with the draft, or flush the queue when the draft is empty; ordinary send while idle | |
| `Alt+Q` | `q` | Open the queue navigator over the queued messages | |
| `Alt+G` | `g` | Edit the expanded draft in `$VISUAL`/`$EDITOR` | |
| `Alt+C` | `c` | Copy the proposed approval command to the system clipboard | |
| `Alt+A` | `a` | Rotate through inline next-prompt suggestions on an empty composer | |
| `Alt+B` | `b` | Send the innermost running command or dispatch to the background | |
| — | `x` | Dismiss one notification | |
| — | `y` | Toggle default and yolo autonomy for this session. Lowering is immediate. Raising opens a review that starts on keeping the current level and changes it only on **Raise to YOLO for this session**; the first switch to yolo shows its acceptance card instead | |
<!-- keyboard-model:end -->

A panel's own key closes it again. On an empty composer `!` starts a shell command, `@` a file reference, `↓` opens the workers and `→` the tasks.

| Editor key | What it does |
| --- | --- |
| `Enter` | Accept a completion, send, or queue while a turn runs |
| `Ctrl+J`, `Shift+Enter`, `Alt+Enter` | New line |
| `Tab` | Complete, or accept the suggested next prompt |
| `Ctrl+W`, `Alt+Backspace`, `Ctrl+Backspace` | Delete the previous word |
| `Alt+D`, `Alt+Delete`, `Ctrl+Delete` | Delete the next word |
| `Ctrl+U`, `Ctrl+K` | Delete to the start or end of the line |
| `Ctrl+X`, `Ctrl+_` | Clear the draft; undo |
| `Ctrl+A`, `Ctrl+E` | Start or end of the line |
| `Ctrl+P`, `Ctrl+N` | Earlier or later prompt |
| `Ctrl+R`, `Ctrl+↑`, `Ctrl+↓` | Search the transcript; previous or next prompt in it |
| `Ctrl+Space` | Dictate |
| `Ctrl+D` | Leave, on an empty idle composer |
| `Ctrl+Z` | Suspend; `fg` returns (not on Windows) |

Change keys in `interface.keybindings`, by action id such as `pancode.model.select`. An empty list `[]` turns an action off, its menu letter included; `pancode.leader: []` turns the menu off.

### What Ctrl+C does

`Ctrl+C` does the first of these that applies (`src/interactive/application-controller.ts`):

1. Close the `Ctrl+G` menu, the transcript search or the open overlay, as `Esc` does. On a permission card it closes open details, then denies the call.
2. Stop a `!` shell command.
3. Clear the draft; `Ctrl+_` brings it back.
4. Stop the running turn.
5. Keep queued messages and say how to get them back.
6. Start leaving: a second press within 3 seconds quits.

### Answer a permission card

`Enter` allows the call and `Esc` denies it; the turn goes on. `Alt+X` stops the turn, `Alt+V` shows the change and `Alt+T` the terms, and `Ctrl+G` with the same letter does the same. Enter does nothing in the first 400 ms after the card opens. `Alt+C` copies the command.

### Typing before PanCode has finished starting

You can type and press Enter at once: PanCode holds the messages in order and sends them when it is ready. If the start fails, it prints them to stderr. `PANCODE_INSTANT_SHELL=0` waits for the complete screen instead.

## Live steering

A message you send while a turn runs is queued and shown below the transcript.

| When it arrives | Key |
| --- | --- |
| Before the next model call (default) | `Enter` |
| After the whole turn | `t` on the message in the queue |
| Now: stops the turn and starts a new one | `Alt+S`; with an empty draft it sends the queue |

`Alt+S` while a tool runs asks whether to stop the tool or to send after it finishes. While an attached worker runs or a permission card is open it queues the message first instead. `Alt+Q` opens the queue: `Shift+↑` and `Shift+↓` move a message, `e` edits it, `x` pressed twice removes it, `Enter` sends it now, `a` puts all back in the composer. After you stop a turn, queued messages wait until you send them.

### Steer a running worker

`@<agent or run id> <text>` sends text to a running worker; `/fleet`, then `m` on a row, fills in the address. Workers in a one-shot command-line program and ACP peers cannot be steered. `x` pressed twice in `/fleet` cancels a worker.

## Operating posture and autonomy

`default` runs work in the sandbox and asks you, or the safety judge, before anything leaves it. `yolo` asks for no approvals. Set the level in `/settings`, with `--autonomy`, or with `Ctrl+G y`. The rules are in [Sandbox and safety](sandbox-and-safety.md#the-two-autonomy-levels).

### Choosing an autonomy level

- Use `default` for everyday work, also when you leave it running.
- Use contained `yolo` for long jobs: the sandbox and the judge stay on, and what `default` would ask is refused, so the job goes on another way. Skills still ask you questions.
- Use unconfined `yolo` (`safety.yoloConfinement: unconfined`) only in a container or another machine you can lose. Commands run as you, without sandbox or judge.

The first switch to each kind of `yolo` needs your acceptance. The footer says `asks first` or `YOLO`.

### Undoing file changes with /rewind

`/rewind` lists the snapshots PanCode took in this session, shows what a restore would change, and restores after you confirm. It takes one more snapshot first, so a rewind can be undone. It needs a Git work tree and `safety.snapshots: auto`, the default. Ignored files and untracked files over 16 MiB are not in a snapshot, and Git refs do not move. `/tree` rewinds the conversation instead.

### Telling the safety judge about your environment

The judge knows only your messages and the proposed call. Give it the facts it cannot infer in your user `settings.yaml`; a project's settings cannot set these keys.

```yaml
safety:
  judge:
    environment:
      - "Shared HPC cluster; /scratch/$USER is mine to create and delete in."
    allow:
      - "restarting the dev containers this project's compose file defines"
    deny:
      - "anything that writes under /projects/shared"
```

`routes.judge` chooses its model, and `safety.judge.enabled: false` turns it off, so that such calls ask you.

### Running long jobs unattended

- `safety.unattendedAfterMs` (300000, 5 minutes) is how long an approval or question waits. Then the approval is denied, the question closes without an answer, and the turn goes on. After that, later ones wait 30 seconds until you press a key.
- `0` waits forever at `default`; at `yolo` it means 300 seconds. A question marked `operator_only` always waits for you.
- `/decisions` shows what was denied while you were away.
- At `yolo`, a turn that fails or loops is continued up to 3 times; after a failure it first waits 1, 5, then 15 minutes, or the provider's longer Retry-After.
- `safety.limits.chatToolCallsPerTurn` (60) limits the tool calls of a turn and `safety.limits.sessionCostUsd` (5) the priced spend of a session.

### When a model stalls, loops or answers with nothing

PanCode stops a reply that repeats itself and asks the model once to act or answer; a second loop ends the turn. A reply that writes out a tool call as text, or is empty, is asked again up to 3 times in a row. A repeated failing call is blocked with its earlier error. Nothing of this needs a setting.

## Output styles

`Alt+O` cycles the output detail `compact`, `standard`, `detailed` for this session; `interface.outputDetail` (`standard`) saves it. It changes only what is shown. Values: `src/core/presentation-tier.ts`.

| Shown inline, in rows | compact | standard | detailed |
| --- | --- | --- | --- |
| Reasoning the provider supplies | 0 | 3 | 12 |
| Result of a finished tool call | 0 | 0 | 8 |
| Output of a running call | 0 | 6 | 16 |
| Shell output of the agent | 0 | 6 | 12 |
| Shell output of your `!` commands | 3 | 6 | 12 |
| File changes | 0 | 8 | 20 |
| Worker answers | 0 | 3 | 8 |
| Errors | 4 | 4 | 12 |

### See full tool output with /views

`/views transcript` lists every message, reasoning block, tool call and result; Enter opens one in full, with secrets removed. The other `/views` lists hold worker runs, stored output, evidence and screenshots.

## Exit summary

Leaving with `/quit`, `Ctrl+D` or a double `Ctrl+C` prints what the visit did and the command that resumes it, `pancode --resume <id>`. `interface.exitSummary: off` prints only that command. The output detail sets its length: 5 rows at `compact`, 12 at `standard`, up to 24 at `detailed`. Nothing is printed after a signal, a failed shutdown or a headless run. `verified` counts passed `reproduce` and `numeric-compare` checks, worker runs PanCode verified, and tasks whose required checks passed; a plain command check does not count.

## Research insights

`pancode telemetry insights` gives each recorded session a task category, an autonomy level from 1 to 5, and whether its result was verified. It is a fixed rule over tool names, file types and counts, reads no message text, and sends nothing. Runs of `pancode run --agent` have no session and do not appear. Rules: `src/domains/telemetry/insights.ts`.
