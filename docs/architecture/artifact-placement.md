# Where PanCode keeps files

PanCode writes to four directories per user (config, data, state, cache) and to `.pancode/` in a project. `pancode paths` prints them for your machine. The working tree outside `.pancode/` gets only the files a task or a named path puts there.

Code: `src/core/xdg.ts` (the four roots), `src/core/project-root.ts` (which `.pancode/` applies), `src/core/artifact-paths.ts` (the `artifact` tool), `src/core/project-ignore.ts` (Git).

## Config, data, state and cache directories

Each root is found on its own: `PANCODE_CONFIG_DIR`, `PANCODE_DATA_DIR`, `PANCODE_STATE_DIR` or `PANCODE_CACHE_DIR` first, then `PANCODE_HOME/<role>`, then the platform default.

| Platform | config | data | state | cache |
| --- | --- | --- | --- | --- |
| Linux | `$XDG_CONFIG_HOME/pancode` (`~/.config/pancode`) | `$XDG_DATA_HOME/pancode` (`~/.local/share/pancode`) | `$XDG_STATE_HOME/pancode` (`~/.local/state/pancode`) | `$XDG_CACHE_HOME/pancode` (`~/.cache/pancode`) |
| macOS | `~/Library/Application Support/pancode/config` | `~/Library/Application Support/pancode/data` | `~/Library/Application Support/pancode/state` | `~/Library/Caches/pancode` |
| Windows | `%APPDATA%\pancode\config` | `%APPDATA%\pancode\data` | `%LOCALAPPDATA%\pancode\state` | `%LOCALAPPDATA%\pancode\cache` |

The roots must be absolute, different from each other, not inside each other, and not the home directory or above it. Otherwise PanCode refuses to write with `Unsafe PanCode directory layout:` and the problem; `pancode doctor` names it too.

## Files in the config directory

What you write, and the approvals that go with it.

| Path | Contents |
| --- | --- |
| `settings.yaml` | Your settings |
| `credentials.yaml` | Credentials saved by `pancode auth`, mode `0600` |
| `PANCODE.md` | Your handbook, read before a project's |
| `profile.yaml` | Operator profile; a project's `.pancode/profile.yaml` overrides single fields |
| `agents/`, `skills/`, `prompts/`, `playbooks/`, `extensions/`, `plugins/`, `runtimes/` | Your resources of each kind |
| `hub.yaml` | Your hub catalog |
| `hooks.yaml` | Your hooks, which run before a project's |
| `mcp.yaml`, `mcp-trust.json` | Your MCP servers, and approvals of servers a project declares |
| `model-profiles.yaml`, `model-catalog.d/` | Your changes to model profiles and the model catalog |
| `workspace-trust/` | Approvals from `pancode config trust` |
| `skill-promotion-declines.json` | Skill offers you answered with never |

## Files in the data directory

Keep these: they are not rebuilt.

| Path | Contents |
| --- | --- |
| `memory/` | `records.json` (approved and proposed memory), `decisions.jsonl` (every decision, for `pancode memory undo`), `lesson-use.json` ([Evidence and memory](evidence-and-memory.md)) |
| `store/projects/<key>/` | The project store ([Project store](../guide/panstore.md)). A tag placed on another `store.roots` entry lives at `<root path>/projects/<key>/tags/<tag>/` |
| `tools/<id>/<version>/` | Programs from `pancode programs install` |
| `tools/ext/<id>/` | Programs an installed extension declares; removed with the extension |
| `components/<id>/<version>/` | Larger components from `pancode programs install`, such as the browser |
| `voice/` | Voice model choice, downloaded model and word list |

## Files in the state directory

What PanCode records as it works. Folders with sessions, tool output or run records are readable by you only.

| Path | Contents |
| --- | --- |
| `sessions/<cwdHash>/<sessionId>/` | One session: `meta.json`, `current.jsonl`, `details/`, `board-facts.json` ([Session lifecycle](session-lifecycle.md)) |
| `threads/<id>.json` | One goal thread; `catalog.lock` guards edits |
| `drafts/<sessionId>.json`, `editor-drafts/` | Unsent input of a session; the file an external editor has open |
| `live/` | Heartbeat of each open session, and `<sessionId>.attach.sock` while `/attach` admits clients |
| `restart-intent-<pid>.json`, `restart-continuation-<sessionId>.json` | A pending relaunch and the task it continues |
| `snapshots/<sessionId>/` | Workspace snapshots for `/rewind`; the commits are `refs/pancode/snapshots/<session>/<n>` in the repository |
| `telemetry/` | Journals, objects, seals and consent ([Telemetry](telemetry.md)) |
| `runs.db`, `fleet-runs/<runId>.json` | The run ledger, a SQLite database with its `runs.db-wal` and `runs.db-shm` files while PanCode has it open, and fleet run records |
| `runs/<runId>/` | Recording, `feed-outputs.jsonl` (worker output for the live view) and SSH delivery files of one worker run |
| `agentives/<ledgerId>/` | Assignments, attempts and mail of a session, fleet, arena or climb |
| `mailbox/` | Agent mail under way: one folder per session, plus `.launch/`, `.routes/`, `.outbox/` and `.relay/` for other hosts |
| `worker-control/<sessionId>/` | Steer and cancel requests from worker tabs |
| `dispatch-admission.json`, `checkout-writer-leases/`, `cancel-requests/`, `code-steps/`, `write-boundaries/`, `jobs/` | Capacity leases, writers per checkout, cancel requests, code-step output, write boundaries, background jobs |
| `gate-decisions/` | Review and compete decisions; open ones in `pending/` |
| `dispatch-verification-memo.json`, `dispatch-verification-base/`, `artifacts/<runId>/verification/`, `verification-slot/` | Host verification: remembered results, base replays, captured output, and the lock that runs one check at a time. The lock is in `PANCODE_VERIFICATION_SLOT_DIR` or `$XDG_RUNTIME_DIR/pancode` when one is set |
| `keyed-runs/` | Runs started with `pancode run --idempotency-key` |
| `fleet-preflight.json`, `remote-tabs/` | The last fleet preflight; remote tab sessions |
| `claims/<sha256 of project root>.jsonl` | The claims log of a project, read by `pancode claims` |
| `memory/` | `banks/` (task banks of parked sessions), `scratchpad/` (the agent's notes per repository), `history-review.json` |
| `context-observations/`, `context-seeds/` | Tool results a worker can recall; context given to workers |
| `handbooks/<key>/` | Compiled handbook of another repository a run worked in |
| `home-map.json` | Map of folders under home, while `context.homeMap.enabled` is on |
| `scratch/<sessionId or runId>/` | Full tool output that was too long for the reply |
| `interviews/`, `reports/`, `board/` | `ask_user` transcripts; problem report drafts, bundles and crash records; board fact files ([Board views](board-views.md#board-fact-files)) |
| `settings-changes.jsonl` | Settings changes the agent made after your approval, with what is needed to roll back |
| `hub-receipts.json`, `hub-trust.json`, `hub-index/` | Installs and removals of packs; the verified hub index and the reason of the last refused refresh |
| `extensions/`, `extension-workspaces/`, `extension-dev-roots.json` | What extensions store, their working folders, registered development folders |
| `home.json`, `launches/`, `running-builds/`, `analytics.json` | Install record, launcher receipts, builds in use, the product analytics choice |
| `gui/`, `panterm/`, `tui/`, `input-wedge/` | The GUI with its `background/` service, PanTerm configuration, the terminal's crash dump, dumps of a stuck terminal |
| `recent-models.json`, `settings-shortcuts.json`, `harness-profile.json`, `interop.json`, `endpoint-slots.json`, `tool-choice-routes.json`, `route-proposal-declines.json`, `quota-cache.json`, `quota-pool.key` | Small stores about models, endpoints, quota and offers |
| `sandbox/`, `self-bin/`, `run/`, `git/`, `git-hooks/`, `residency-locks/`, `lmstudio-ownership/`, `provider-checkpoints/`, `protected-artifact-pending/` | Runtime files of the sandbox, tool shells, managed Git hooks, model servers and providers |

## Files in the cache directory

All of it can be deleted while no PanCode runs. PanCode downloads or computes it again; a resumable Copilot conversation starts fresh.

| Path | Contents |
| --- | --- |
| `provider-connection-models/`, `provider-connection-checks/`, `provider-reasoning-probes/`, `mcp-catalogs/`, `mcp-skill-catalogs/` | Model lists, connection tests, reasoning probes, MCP tools and skills |
| `semantic/`, `codewiki-digests/`, `skill-frontmatter.json`, `route-history.json` | Search index and parsed files |
| `store/` | Copies `store get` hands out, and the store's listing index |
| `sandbox-cache/`, `sandbox-cache-leases/`, `sandbox-npmrc` | The cache commands in the sandbox use instead of `~/.cache` and `~/.npm`, kept under `safety.sandboxCacheMaxGiB` |
| `grammars/`, `data-readers/`, `system-one/`, `component-npm/` | Downloads: Ruby and C# grammars, HDF5, NetCDF and Parquet readers, the Julia-1 tokenizer, npm's cache |
| `copilot-sdk/`, `browser/`, `run/` | Working files of the Copilot runtime, the browser tool and `agy acp` peers |
| `v8-compile-cache/`, `verified-packages.v8`, `update-*`, `fleet-*`, `dev-extensions/` | Start-up caches, update checks and logs, temporary install folders |

## Generated files in a project's .pancode directory

| Path | Contents |
| --- | --- |
| `artifacts/PLAN.md`, `REVIEW.md`, `REPORT.md` | Output of the `artifact` tool without a `path` |
| `artifacts/maps/` | HTML from `pancode context map` |
| `exports/` | `/export` and `pancode session` exports without a path: `<sessionId>-<date>.html`, and `-prompts.md` for prompts |
| `runs/<runId>/` | `run_script` records, below |
| `worktrees/` | Worktrees of dispatched tasks and compete candidates |
| `codemap.json`, `wiki/`, `state.json`, `state/`, `proposals/`, `handoffs/` | Code index, wiki, handbook state and handoffs ([Project context](project-context.md)) |
| `user-tasks.json` | Your task list; agents may not write it |

`pancode context reset` removes `codemap.json`, `state.json`, the handbook files in `state/`, `handoffs/` and `proposals/`. It keeps what you wrote, `wiki/` and `artifacts/`. `--all` also asks about `PANCODE.md`.

## Files you write in a project's .pancode directory

`settings.yaml`, `settings.local.yaml`, `safety.yaml`, `hooks.yaml`, `hooks.local.yaml`, `mcp.yaml`, `verifiers.yaml`, `quality.yaml`, `validation.yaml`, `profile.yaml`, `hub.yaml`, `rules/`, `agents/`, `skills/`, `prompts/`, `playbooks/` (with `commands.yaml`), `extensions/`, `plugins/` and `model-catalog.d/`.

Each entry comes from the nearest `.pancode/` that has it, from the working directory up to the repository root; a new one goes to the repository root. A nearer `.pancode/` with only generated files hides nothing. Outside a repository the project root is the nearest folder above that has `.pancode/` or `PANCODE.md`, below the home directory and, on Linux and macOS, owned by you and writable by nobody else. If there is none, only the working directory counts.

## .pancode and Git: what is ignored

PanCode writes `.pancode/.gitignore` when it first generates a file there, and at session start when it is missing. It ignores everything except the files above, without `extensions/`, `plugins/` and every `*.local.yaml`. To commit another path, edit the file: PanCode never overwrites it. If your version does not cover `worktrees/`, PanCode adds that one path to `.git/info/exclude`.

PanCode does not edit the project's own `.gitignore`. A `.pancode/` rule there keeps your authored files out of Git too; remove it to commit them.

## The artifact tool's default path

`gateway(op="call", capability="artifact", args={kind: "plan"|"review"|"report", content: ...})` writes `.pancode/artifacts/PLAN.md`, `REVIEW.md` or `REPORT.md`, one file per kind, so a second report replaces the first. Give a `path` inside the workspace to keep several; a path outside is refused with `artifact: path escapes workspace root`.

## Put task worktrees on tmpfs or another disk

`fleet.worktrees.root` moves the working tree of a dispatched task; Git objects and the branch stay in the repository.

| Value | Location |
| --- | --- |
| `disk` (default) | `<root>/.pancode/worktrees/<runId>` |
| `tmpfs` | `/dev/shm/pancode-<uid>/worktrees/<key>/<runId>`, else the same under `$XDG_RUNTIME_DIR` |
| `auto` | tmpfs when there is one with room, else the project |
| an absolute path | `<path>/<key>/<runId>` |

The place needs free space for twice the tracked files plus 256 MiB. When it has less, or fleet hosts are configured, the worktree goes to the project with a notice. Compete worktrees always stay in the project.

## run_script records and retention

Each `run_script` call writes `.pancode/runs/<runId>/` with `stdout.log`, `stderr.log` and `run.json`. The manifest has the script and its SHA-256, interpreter, arguments, working directory, names of environment variables without values, times, `outcome`, `exitCode`, and the inputs and outputs. Files over 64 MiB are listed without a hash. The logs are complete and have no size limit.

The newest 100 finished runs are kept; a folder without a manifest goes after 24 hours. Copy a run elsewhere to keep it. Outcomes are explained in [Tools](../guide/tool-usage.md#run_script-stream-a-scientific-processing-step-to-disk).
