# Commands and Modes

Every `pancode` command, launch flag, slash command and key, with the page that holds the details. `pancode <command> --help` prints a command's flags, `pancode --help --all` every command path, and `pancode help --json` the same as one JSON document.

## CLI commands

An unknown command prints `error: unknown subcommand: <name>` and exits 2. Exit codes and output formats are in [Exit codes and output](exit-codes-and-output.md).

| Command | What it does | Details |
| --- | --- | --- |
| `pancode` | Start a conversation in this folder. | [Launch flags](#launch-flags) |
| `pancode run "<task>"` | Run one task without a terminal; `--agent <id>` runs a fleet agent. | [Headless run flags](#headless-run-flags) |
| `pancode arena`, `climb` | Let 2 to 4 models compete on one task, or improve one number round by round. | [Arena and climb](arena-and-climb.md) |
| `pancode acp` | Serve PanCode to an editor over stdio, or run a read-only repository observer with `--guardian --grant-file <path>`. | [ACP](../architecture/acp.md) |
| `pancode gui` | Open the desktop app. | [Desktop app](gui.md) |
| `pancode session` | List, show, export, rename, fork, compact, remove and attach to sessions. | [Context continuity](context-continuity.md) |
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

### Operator tasks with pancode tasks

Your own task list for this project, shared with `/tasks` in a session. Tasks have ids such as `u3`.

```bash
pancode tasks                      # open tasks; --all adds done and dropped ones
pancode tasks add "Fix the flaky login test" --note "see CI" --expect tests/login.test.ts --verify test:5m
pancode tasks edit u3 --title "New title" --clear-note      # --clear-acceptance drops --expect and --verify
pancode tasks reorder u3 --before u1                        # or --after, --top, --bottom
pancode tasks hand u3 --session <id>                        # give it to a session
pancode tasks block u3 "waiting for access"                 # then unblock, done, remove
```

`--expect <path>` names a file the task must produce and `--verify <checkId[:duration]>` a check from `package.json` or `.pancode/verifiers.yaml`; both may repeat. Every verb takes `--json`.

### Subcommands: pancode store locks, telemetry health, session history and the others

`pancode <command> <subcommand> --help` prints the flags of each.

| Command | Subcommands |
| --- | --- |
| `pancode agents` | `list`, `validate` |
| `pancode analytics` | `off`, `on`, `preview`, `status` |
| `pancode archive` | `export`, `import`, `inspect` |
| `pancode arena` | `list`, `resume`, `show`, `standings`, `vote` |
| `pancode auth` | `list`, `login`, `logout`, `status` |
| `pancode claims` | `compact`, `export`, `import`, `show` |
| `pancode climb` | `list`, `resume`, `show` |
| `pancode config` | `export`, `get`, `import`, `inspect`, `set`, `trust`, `unset` |
| `pancode connections` | `convert`, `remove`, `rename`, `use` |
| `pancode context` | `index`, `init`, `map`, `refresh`, `reset`, `wiki`, `working-set` |
| `pancode evidence` | `inspect`, `list` |
| `pancode extensions` | `discover`, `init`, `run`, `services`, `test`, `validate` |
| `pancode fleet` | `admission`, `cancel`, `capacity`, `code-steps`, `decisions`, `events`, `hosts`, `hosts add`, `hosts discover`, `hosts install`, `hosts list`, `hosts programs install`, `hosts remove`, `hosts setup`, `hosts test`, `land`, `list`, `run`, `status`, `stop`, `transfer`, `verify`, `view`, `wait` |
| `pancode hub` | `components`, `disable`, `drift`, `enable`, `import`, `inspect`, `install`, `inventory`, `list`, `package`, `push`, `refresh`, `register`, `remote confirm`, `remove`, `search`, `status`, `sync`, `update`, `validate` |
| `pancode mcp` | `add`, `list`, `login`, `logout`, `remove`, `test`, `trust`, `untrust` |
| `pancode memory` | `approve`, `consolidate`, `forget`, `list`, `log`, `promote`, `propose`, `reject`, `scratchpad clear`, `scratchpad export`, `scratchpad list`, `undo` |
| `pancode playbook` | `commands`, `commands init`, `graph`, `list`, `new`, `validate` |
| `pancode programs` | `install`, `list`, `remove`, `status` |
| `pancode report` | `forget`, `security`, `selftest`, `send`, `show`, `status`, `sweep` |
| `pancode routes` | `clear`, `plan`, `set`, `use` |
| `pancode semantic` | `configure`, `inbox`, `inbox add`, `inbox list`, `inbox preview`, `inbox remove`, `qualify`, `reembed`, `refresh`, `search`, `status` |
| `pancode session` | `artifacts`, `attach`, `compact`, `export`, `fork`, `history`, `inspect`, `list`, `prompts`, `reattach`, `remove`, `rename`, `show`, `start`, `terminate` |
| `pancode store` | `adopt`, `get`, `history`, `list`, `locks`, `locks break`, `login`, `logout`, `put`, `reclaim`, `remove`, `remove-tag`, `stat`, `tags`, `usage`, `verify`, `where` |
| `pancode systemone` | `check`, `off`, `status`, `use` |
| `pancode telemetry` | `cache`, `calls`, `consent`, `cost`, `doctor`, `explain`, `health`, `import`, `insights`, `inspect`, `prune`, `quota`, `runs`, `share`, `surfaces`, `timeline`, `tokens`, `verify`, `why-stopped` |
| `pancode verifiers` | `add`, `author`, `baseline`, `discover`, `dry-run`, `edit`, `inspect`, `remove`, `rename`, `validate` |

`pancode session list` shows sessions that are open now, `session history` the saved ones; `--all-projects` widens `history` beyond this folder. For runs without a terminal, `pancode evidence list` lists the finished ones and `pancode telemetry runs <session>` the worker runs of one session.

## Launch flags

Flags for `pancode` at an interactive start, such as `pancode --model <ref>` or `pancode --resume <id>`. A first prompt is not one of them: use `pancode run`, or type it. The flags apply to this session and change no saved setting.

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
| `plugins` | `.pancode/plugins/state.json`, for plugins and extensions |
| `handbook` | the repository's handbook, for work that reaches it from another repository |

`pancode config trust <surface>` prints the files and the approval command, `--hash <sha256>` approves exactly those bytes, and `--revoke` removes the approval. Changed `settings`, `safety` or `hooks` files need approval again; `plugins` is approved by package identity. Approval holds for one surface in one workspace, never for a parent or child folder. Settings and safety apply after a restart, extensions after `/reload extensions`, plugins after `/reload hub`. MCP servers are trusted separately with `/mcp trust <id>`. What each surface may change is in [Sandbox and safety](sandbox-and-safety.md#what-a-project-can-change).

## Headless run flags

`pancode run "<task>"` runs one turn and prints the answer on stdout. `pancode run --help` explains every flag and `pancode help run --topics` the longer rules; this table finds the flag.

| To | Use |
| --- | --- |
| Pass the task | text, `@file`, `-` for stdin, `--task-file <json>` (schema: `pancode schema task`), `--cwd <dir>` |
| Choose the model | `--route`, `--routes`, `--model`, `--thinking`, `--temperature`, `--top-p`, `--top-k`, `--min-p`, `--presence-penalty`, `--frequency-penalty`, `--repeat-penalty`, `--max-context-tokens`, `--systemone` |
| Limit what it may do | `--read-only`, `--allow-tools`, `--deny-tools`, `--delegate-tools`, `--no-delegate`, `--sandbox required` |
| Choose what an ask does | `--autonomy`, `--on-permission deny\|fail`, `--answers <file.yaml>` |
| Limit time and cost | `--timeout`, `--max-requests`, `--max-tool-calls`, `--max-cost-usd`, `--require-priced` |
| Get machine output | `--output-format json\|stream-json`, `--output-schema <file>`, `-o <path>`, `--full-usage` |
| Require a result | `--output <path>`, `--verify "<cmd>"` with `--verify-timeout` (300 s by default) and `--fail-on-verify`, `--exit-code`, `--fail-on-noop` |
| Continue a session | `--resume <id>`, `--continue`, `--fork`, `--name <text>` |
| Start at most once | `--idempotency-key <key>`, kept 24 hours or `--idempotency-ttl`, then `--status`, `--result` |
| Look before running | `--dry-run` prints prompt sections and estimated tokens; `--show-system-prompt` adds the full prompt text |
| Steer while it runs | `--steer-channel <path>`, `--attach` |
| Run a fleet agent | `--agent <id>` with `--runtime`, `--tool-profile`, `--require`, `--worktree`, `--review`, `--record` |

### JSON output: pancode run --json is --output-format json

`pancode run` has no `--json`; it exits 2 with `unknown option: --json; use --output-format json (or stream-json)`. `json` prints one `run_end` object, `stream-json` one event per line with `run_end` last.

```bash
pancode run --output-format json "Count the TODO comments" | jq -r '.outcome, .result.text'
```

Fields to read: `exitCode`, `outcome` and `outcomeDetail`; `result.text`; `verify.checks`; and under `safety` the actions that did not run (`blockedAttempts`, `guardBlockedAttempts`, `permissionRequestedAttempts`) and those the safety judge allowed (`judgeAllowedAttempts`). `pancode schema run-result` and `pancode schema run-events` print the schemas; [Exit codes and output](exit-codes-and-output.md) explains them.

### Rules of headless runs that surprise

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

Type `/` at the start of the composer for the command list, or `/help` for commands and keys. `[ ]` marks what you may leave out. Registry: `src/session-control/slash-commands.ts`. An unknown command never reaches the model: `/stauts is not a command. Closest: /status (runs /usage). /help lists them all.` Start with `\/` to send text that begins with a slash. Commands over ACP are in [ACP](../architecture/acp.md).

### Session commands: /new, /find, /resume, /rename, /fork, /tree, /rewind, /handoff, /export, /quit, /restart

| Command | What it does |
| --- | --- |
| `/new` | Start a fresh session. A running turn is stopped, and queued messages return to the composer. Alias `/clear`. |
| `/find [text]` | Search conversations, threads and project file names on this computer. See [Searching everything](panes-and-files.md#searching-everything-with-ctrlshiftf-and-find). |
| `/resume [id\|prefix\|name]` | Open an earlier session. See [Resuming sessions](#resuming-sessions). |
| `/rename [name]` | Name the session; without a name PanCode proposes one. |
| `/fork [name]` | Pick an earlier answer and go on from there in a new session. Files stay as they are. |
| `/tree` | Move to another point of this conversation. |
| `/rewind` | Restore workspace files from a snapshot. Alias `/undo`. See [Undoing file changes](#undoing-file-changes-with-rewind). |
| `/handoff <goal>` | Give this session's working state to a fresh session. See [Context continuity](context-continuity.md). |
| `/export [path]` | Write the transcript as HTML, or as Markdown when the path ends in `.md`. Without a path it goes to `.pancode/exports/`. `--prompts` writes only your own messages. |
| `/quit` | Leave. Alias `/exit`. |
| `/restart [text]` | Save, start PanCode again and return to this session; the text becomes its next message. |

### Change the working directory of a running session with /cwd

`/cwd <folder>` moves the conversation to another folder: PanCode copies the session there and restarts in it, so the project's rules, settings, trust and sandbox are those of the new folder. The folder may be absolute, relative or start with `~`. `/cwd` alone prints the current folder. There is no `/cd`. The old session stays in the old folder.

`Move refused: <reason>.` names what stands in the way: a missing folder, your home or a system folder, or work that still runs, such as `a turn is running`, `a dispatch is running`, `1 job is running; /loop shows it` or `turns are queued`. To start elsewhere from a shell, use `cd` before `pancode`, or `pancode run --cwd <dir>`.

### Change the model for this session with /model, /thinking and /routes use

| To | Use |
| --- | --- |
| Use another model for this session only | `/model <connection>/<model>` or `/model <model>`, with `:<level>` at the end for the thinking level; or `/model` and Enter on a row |
| Keep a model for this folder or everywhere | `/model`, then `s` on the row |
| Change only the thinking level of this session | `/thinking <level>` or `Shift+Tab` |
| Switch this session to a saved route set | `/routes use <set>`; `/routes` shows which model does which job |
| Choose at start | `pancode --model <ref>`, `--thinking <level>`, `--route <role=target>`, `--routes <set>` |

`/model <name>` answers `active this session: <connection>/<model> ...` and saves nothing. In the picker (`Alt+M`), `Tab` shows every model, typing filters, `Left` and `Right` change the thinking level, `r` refreshes the selected connection and `R` all. A change during a turn applies from the next turn, or at once while the request still waits for its first output and fits the new model. A text-only model does not get the session's earlier images; they stay saved. Routes are explained in [Configuration and connections](configuration-and-connections.md#who-does-what-routes).

### Ask and delegate: /run, /fleet, /council, /poll, /oracle, /btw, /draft, /arena, /climb

| Command | What it does |
| --- | --- |
| `/run [flags] <agent> <task>` | Start one worker. Its answer stays out of the conversation unless you add `--share`. Flags: `--route`, `--host`, `--runtime`, `--tool-profile`, `--require`, `--worktree`, `--read-only`. |
| `/fleet` | Running workers. `/fleet run [--var key=value] [--resume <runId>] <playbook> [task]` runs a playbook, `/fleet share [run-id]` gives a result to the main agent, `/fleet collectives` shows groups. |
| `/council <task>` | Ask several read-only agents. `--roster`, `--rounds` (1 to 3), `--synthesis judge\|vote\|none`, `--agent`, `--deadline`. |
| `/poll <n> <question>` | Count the votes of 2 to 5 models. `--options a\|b\|c`, `--models`, `--rationale`, `--deadline`. |
| `/oracle <question>` | Have one read-only advisor object. |
| `/btw <question>` | A side question that stays out of the transcript. |
| `/draft [--count 2\|3\|4] <request>` | Several draft answers side by side; Enter puts one into the composer. |
| `/arena`, `/climb` | Let models compete, or improve one number. See [Arena and climb](arena-and-climb.md). |

### Tasks and repeated work: /tasks, /loop, /decisions, /views, /board

| Command | What it does |
| --- | --- |
| `/tasks` | The session's and your own tasks; `add`, `edit`, `reorder`, `hand`, `block`, `unblock`, `done`, `remove` as in [`pancode tasks`](#operator-tasks-with-pancode-tasks). |
| `/loop <every> <task>` | Repeat a task, such as `/loop 2m --for 1h check the build`; `status`, `pause`, `resume`, `cancel`. See [/loop and jobs](tool-usage.md#repeat-a-task-with-loop-and-the-job-tool). |
| `/decisions` | What you decided, and what was denied while you were away. |
| `/views [filter]` | Everything the session stored: tool output, evidence, runs. `/views verify <runId>` checks a run's seal. |
| `/board [data\|chart\|experiment]` | The [Board](panes-and-files.md#the-board-panel). |

### Context and memory: /context, /compact, /memory, /remember, /forget

| Command | What it does |
| --- | --- |
| `/context` | Show the context window; `/context board` keeps it beside the chat (`Alt+K`). |
| `/compact [instructions]` | Summarize older history now; refused while a turn runs. Same as `/context compact`. |
| `/context recall <ref>` | Bring back output that was folded away. |
| `/context init`, `refresh`, `reset` | Handbook and codemap of the project. Alias `/init`. See [Project context](../architecture/project-context.md). |
| `/context wiki` | Open the project architecture wiki reader for `.pancode/wiki/`. Generate or refresh the wiki with `pancode context wiki` or `/context wiki generate` (add `--confirm` after preview). |
| `/memory`, `/remember [--for <duration>] <text>`, `/forget <target>` | See, add and remove memory. `/remember undo` and `/forget undo` take the last one back. See [Proactive memory](proactive-memory.md). |

### Setup and help: /settings, /hub, /mcp, /skill, /trust, /reload, /doctor, /usage, /upgrade, /report

| Command | What it does |
| --- | --- |
| `/settings [area]` | Settings: `models`, `chat`, `workers`, `context`, `safety`, `workspace`, `advanced`. `/config` and `/login` open `models`. |
| `/hub`, `/extensions`, `/skill <name> [task]` | Packages, extensions, and running one skill. `/skill off` clears its tools. |
| `/mcp` | MCP servers; `trust`, `untrust`, `login`, `logout`. See [MCP configuration](configuration-reference.md#mcp-configuration-and-trust). |
| `/<server>:<prompt> [name=value ...]` | Run a prompt of a trusted MCP server. |
| `/trust` | Review and trust this project's configuration. |
| `/reload [target]` | Read again without a restart: `settings`, `hub`, `extensions`, `prompts`, `mcp` or `all`. It says what still needs a restart. |
| `/usage [tab]` | Quota, tokens and cost. Aliases `/cost`, `/status`. |
| `/doctor [--deep]`, `/upgrade`, `/report` | Check, update, or [report a problem](troubleshooting.md#report-a-problem-to-the-maintainers). |
| `/help [query]`, `/tour`, `/whatsnew` | Commands and keys; a short walk through; what this release brings. |
| `/attach`, `/web` | Let [another terminal join](panes-and-files.md#attach-to-a-running-session), or open the session in the browser. |
| `/preview [text]`, `/template [task\|bug\|review]` | Show the draft as Markdown; build a prompt from sections. |

### Dictate with /voice or Ctrl+Space

Tap `Ctrl+Space` to start and again to stop, or hold it while you speak. The text lands in the composer and is never sent by itself. The first use installs the speech engine and an English model for your user. `/voice` alone opens its menu; `status` says what is missing, `start`, `stop` and `cancel` control it, `models` chooses the speech model, `words` keeps your own words, `phone` is the PanVoice phone line, and `settings` changes the key.

### Read quota and cost with /usage

`/usage` has the tabs Activity, Accounts, Session, Models, Workers and Health, opened with `1` to `6`. Percentages count what is used of an account's window, across all your devices; tokens and cost count only this session. Quota is cached for 5 minutes, and a failed refresh keeps the last reading marked `STALE`. A cost with `+?` has calls without a known price. For past sessions use `pancode usage`.

### Resuming sessions

`/resume` or `pancode --resume` opens the picker, and an id, unique id prefix or exact name goes straight to the session. It continues on the model it last used. If its folder is gone, PanCode offers **Continue here**, **Fork here** or **Cancel**. A headless run uses `pancode run --resume <id>` or `--continue`. A draft you did not send is kept with its session and comes back marked `restored`.

## Keybindings

`Alt` and a letter runs a PanCode action, and `Ctrl+G` and the same letter does it in terminals that do not deliver `Alt`. `Ctrl+G` applies to registered `Alt` action shortcuts, not editor bindings such as `Alt+Enter` or `Alt+Backspace`. `Ctrl+G` alone opens the menu; `?` on an empty composer shows the keys, and `/help` lists every binding and conflict. Registry: `src/domains/config/keybindings.ts`. Terminal problems are in [Keyboard and terminals](keyboard-and-terminals.md).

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
| `Alt+V` | `v` | Send Panos back with the last turn's standing doubt facts | |
| `Alt+H` | `h` | Show the full TurnEnd record, facts, and checks of the last turn | |
| `Alt+F` | `f` | Review open questions and decisions Panos made without you | |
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

`default` runs work in the sandbox and asks you, or the safety judge, before anything leaves it. `yolo` asks for no approvals. Set the level in `/settings`, with `--autonomy`, or with `Ctrl+G y`. The rules are in [Sandbox and safety](sandbox-and-safety.md#how-each-level-treats-an-escaping-command).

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

PanCode stops a reply that repeats itself and asks the model again to act or answer, at most twice in a turn; another loop ends the turn. A reply that writes out a tool call as text, or is empty, is asked again up to 3 times in a row. A repeated failing call is blocked with its earlier error. Nothing of this needs a setting.

## Prompt frame: number, copy, rewind and fork

Every message you send stands in a rounded frame, so your own words are easy to find among the replies. The frame numbers the message and gives its time. In fullscreen mode it also carries three links: `copy` takes the text again, `rewind` goes back to the files as they were before that message changed them, and `fork` goes on from that message in a new session. The PanCode window starts in fullscreen mode unless your settings set `interface.mode`.

```text
╭─ You #1 · 19:34 ───────────────────────────── 12 words · copy · fork ─╮
│ What does add in calc.mjs return for 2 and 3? Change nothing.         │
╰───────────────────────────────────────────────────────────────────────╯
```

The top border of the frame reads:

| Where | Text | Meaning |
| --- | --- | --- |
| Left | `You #N · HH:MM` | The number of this prompt in the session, and the local time. |
| Right | `<W> word(s)` | The words of the prompt, split at whitespace, so a number or a symbol counts as a word. |
| Right, after the word count | `copy`, `rewind`, `fork` | Links, in fullscreen mode (`interface.mode: fullscreen`) only. Click one with the left button. No `Ctrl` is needed. |

| Link | What a click does |
| --- | --- |
| `copy` | Copies the prompt text to the system clipboard and shows `copied ✓` for 1.5 seconds. |
| `rewind` | Opens `/rewind` with one snapshot already selected: the workspace snapshot from before that turn's first file change. Nothing is restored until you confirm. |
| `fork` | Opens `/fork` with that prompt's turn already selected. |

Only a prompt that was sent gets a frame. A draft that is pending or was refused has none, and neither have the rows that come from a machine, such as worker results and scheduled jobs. Screen-reader mode shows no frames, and the output of `/export` and `/views` has none.

A narrow terminal keeps the header on one line by dropping parts of it in this order: the word count, then `rewind` and `fork` (`copy` stays), then the time, then `#N`, then everything on the right.

When a link is missing:

| Missing | Why |
| --- | --- |
| All three links | The session runs in regular mode (`interface.mode: regular`). The frame still shows `#N`, the time and the word count. |
| `fork` | The prompt has no reply from the assistant yet. |
| `rewind` | This session holds no snapshot for that turn. See the list below. |
| `rewind` and `fork`, with `copy` there | The terminal is too narrow for more than `copy`. |

A turn has no snapshot to rewind to:

- while it still runs, or when it changed no workspace files,
- when `safety.snapshots` is `off`, outside a Git work tree, or in a read-only session,
- after pruning: PanCode keeps the newest 50 snapshots of a session, and drops the snapshots of a session that was idle for more than 14 days,
- on a prompt that a `/fork` inherited from its parent session.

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

In `compact`, one line above the answer says how much the model thought.

A line below the reply counts the open questions in it and the decisions Panos made without asking. Press `Alt+F` to answer a question or to keep or change a decision.

When Panos runs self-started turns while you are away, your next message shows a summary of changed files, checks, open questions, and still-running work.

### See full tool output with /views

`/views transcript` lists every message, reasoning block, tool call and result; Enter opens one in full, with secrets removed. The other `/views` lists hold worker runs, stored output, evidence and screenshots.

## Exit summary

Leaving with `/quit`, `Ctrl+D` or a double `Ctrl+C` prints what the visit did and the command that resumes it, `pancode --resume <id>`. `interface.exitSummary: off` prints only that command. The output detail sets its length: 5 rows at `compact`, 12 at `standard`, up to 24 at `detailed`. Nothing is printed after a signal, a failed shutdown or a headless run. `verified` counts passed `reproduce` and `numeric-compare` checks, worker runs PanCode verified, and tasks whose required checks passed; a plain command check does not count.

## Research insights

`pancode telemetry insights` gives each recorded session a task category, an autonomy level from 1 to 5, and whether its result was verified. It is a fixed rule over tool names, file types and counts, reads no message text, and sends nothing. Runs of `pancode run --agent` have no session and do not appear. Rules: `src/domains/telemetry/insights.ts`.
