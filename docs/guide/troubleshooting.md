# Troubleshooting

Messages PanCode prints, what each means and what fixes it. `<...>` stands for a value that changes. When a message names a command, run that command; those messages are listed here only when more helps.

## First problems

Run `pancode doctor` first. Every row that needs you names its command, and `pancode doctor --fix` repairs what is safe to repair ([Doctor](doctor.md)).

| Look at | Command |
| --- | --- |
| Install, settings, chat route, sandbox | `pancode doctor` |
| Whether each connection answers | `pancode connections --probe` |
| Why a turn or run stopped | `pancode telemetry why-stopped <session>` |
| One worker run: record, transcript, diagnostics | `pancode fleet view <runId>` |
| Whether stored telemetry is intact | `pancode telemetry verify <session>`, `pancode telemetry doctor` |

## PanCode does not start: Node.js, settings.yaml, no model connection or no chat model

| Message or symptom | Fix |
| --- | --- |
| `pancode: command not found` after an install | Open a new shell, or put `~/.local/bin` on `PATH`. |
| `error: the current working directory no longer exists; change to an existing directory and try again` (exit 1) | The shell's folder was deleted or renamed. `cd` elsewhere and start again. |
| `pancode requires Node.js >=24.7.0; this is <version> (<path>).` (exit 1; npm says `EBADENGINE`) | Use the installer, which brings its own Node.js, or a Node.js in `>=24.7.0 <26 \|\| >=26.15.1`, or name one in `PANCODE_NODE=/path/to/node`. |
| `pancode refuses Node.js <version> (<path>): its JSON.parse can corrupt memory on malformed input (CVE-2026-143945), fixed in 26.15.1.` (exit 1) | Node.js 26.0.0 to 26.15.0 is refused. Same fixes as above. |
| `settings.yaml failed validation:` with a file, line and key for each fault | Correct the named key. `pancode doctor --fix` renames a mistyped key or removes an unknown one after asking (`--yes` skips the question), except keys that look like safety settings, which you edit yourself; it never changes a wrong value. A value: `pancode config set <key> <value>` or `pancode config unset <key>`. |
| `settings.yaml cannot be loaded:` | The file is not readable or not YAML; the next line says where. |
| `No model connection is configured.` or `No usable default connection is configured.` | `pancode configure`. |
| `Connection '<id>' has no chat model.`, `Connection '<id>' runs on '<runtime>', which cannot drive the main agent.` (exit 2) | `pancode connections use <id> --model <model>`, or `pancode routes set main <id>/<model>`. PanCode keeps your saved route and never picks another connection for you. |
| `Chat: <connection> / <model> is unavailable. <reason> Your saved chat route is kept.` | The session opens without a usable route. Do what `<reason>` says, or choose another with `/model`. |
| `<connection> needs the <component> component, which is not installed.` or `..., whose install is broken (<error>).` (exit 2) | `pancode programs install <component>`. |
| `pancode: a task on stdin needs a subcommand; use: pancode run -` (exit 2) | Pipe into `pancode run -`. |
| The PanCode window ends at once on Linux X11 | It needs `libxkbcommon-x11.so.0` and `libxcb-xkb.so.1` (Debian and Ubuntu: `libxkbcommon-x11-0`, `libxcb-xkb1`). Or run `pancode` in another terminal. |

## Installer errors

`install.sh` and `install.ps1` print these after `[install] error:`. The previous version stays active unless the message says otherwise.

| Message | Fix |
| --- | --- |
| `refusing to overwrite <launcher>, which this installer did not write; ...` or `refusing to replace <launcher>; it points to <target> ...` | Another `pancode` is in the way, often a source checkout's link. Move it, choose another `--bin-dir`, or pass `--force`. |
| `installation locked at <root>/.install-lock by pid <pid> on <host>. ...` (exit 75) | Another install, update or uninstall runs. If that process is gone, remove only that folder; on the same machine the installer does so itself once the lock is 10 minutes old. |
| `only <N> MB free under <root>; PanCode needs about 488 MB. ...` | Free space or choose `--install-dir`. |
| `<asset> has SHA-256 <actual>, but the release lists <expected>; nothing was installed` | Damaged download or a wrong mirror. Try again; check `PANCODE_RELEASE_MIRROR`. |
| `could not read <url> (<reason>); check the network or proxy ...` | Set `https_proxy` or `PANCODE_RELEASE_MIRROR`, or install a downloaded file with `--bundle`. When only pancode.dev is blocked, `--version <version>` is enough. |
| `PanCode <version> is not published at <base> (it has no v<version>/SHA256SUMS)` | That version does not exist there. |
| `no PanCode bundle for <system>; ...`, `the bundled Node at <path> does not run: ...` | No bundle fits this system. Install Node.js in `>=24.7.0 <26 \|\| >=26.15.1` and run `npm install -g @panmorphic/pancode`. On old glibc: `conda create -n node -c conda-forge 'nodejs>=24.7,<26'`. If you set `PANCODE_TARGET`, unset it. |
| `could not unpack <file> under <root> (a full disk, or not a PanCode bundle)` | Free space, or check the file you gave `--bundle`. |
| `the <channel> channel resolved to <version>, older than the active <active>; the installation was left unchanged. ...` | To go from a pre-release to stable: `pancode upgrade --channel latest`. To go back: `pancode upgrade --rollback`. |
| `candidate checks failed; previous install remains active` | The new version did not start. The lines above say why. |
| `PanCode is installed, but local initialization needs attention ...` | The new version is active. Run `pancode upgrade --post-install`, then `pancode doctor`; or roll back. |
| `no installer manifest at <root>/install.json; nothing to roll back` | Pass the `--install-dir` you installed with. |

## Update, rollback, reset and uninstall errors

| Message | Fix |
| --- | --- |
| `v<version> available · installs after you quit; ...`, `· /upgrade to review and install`, `· installing in the background` | A newer version exists. `/upgrade` installs it now. `PANCODE_UPDATE_CHECK=0` stops the check, `interface.autoUpdate: false` stops installing without asking. |
| `Installation changed · /quit, then run pancode --continue` | The files changed under this session. Do that. |
| `background update to v<version> failed (<detail>); log: <path>; run <command>` | Read the log, run the command. |
| `Other PanCode processes of this install are running; nothing was replaced` (exit 75) | Quit the listed processes, or use `/upgrade` in a session, which waits for them. |
| `pancode: the update is still running after 120 s; see <log>` (exit 75) | Wait, then start again. |
| `This install is pinned to <version> ...` | `pancode upgrade --channel <channel>` releases it. |
| `This installation needs a package-manager update; no package was replaced.` (exit 1) | Run the printed npm, pnpm, Bun or Homebrew command, then `pancode upgrade --post-install`. |
| `Rollback works only for native installer installs, made by install.sh or install.ps1` (exit 2) | Install the older version with your package manager. |
| `No previous version is installed, so there is nothing to roll back to` (exit 1) | Run the installer with `--version <version>`. |
| `installation integrity check failed` (exit 1) | `pancode doctor --fix`, then `pancode upgrade --post-install`. |
| `refused an unsafe directory layout: ...` (`reset`, `uninstall`; exit 2) | The config, data, state and cache folders must be four absolute paths, none inside another. Correct the `PANCODE_*_DIR` variables; `pancode paths` shows them. |
| `not a PanCode-only directory (<why>); remove PanCode's files inside it by hand` | PanCode could not prove the folder is its own, so it stays. |
| `needs a terminal to confirm; pass --yes to skip the prompt` (exit 2) | Use `--dry-run` to look and `--yes` to do it. |
| `Another native session (pid <pid>) is still running; close it before uninstalling` | Quit that session. |
| `Reset stopped; PanCode state was preserved.` or `Could not stop the graphical installation; PanCode state was preserved.` | `pancode gui background uninstall && pancode gui launcher uninstall`, then again. |
| `PanCode background app is running but did not prove it is this installation's app, so it was left running. ...` | Look at `pancode gui background status`, then `pancode gui background restart`. |

## Provider and connection errors

| Message | Meaning and fix |
| --- | --- |
| `<connection> at <url> did not answer (<detail>). Start the server, or change the address ...` | The model server is down or the address is wrong. Then `pancode connections --probe`. |
| `The connection dropped before the reply finished.` or `... before a reply arrived.` | The stream broke. Up recalls your message, Enter sends it again. The model does not see a partial reply. |
| `Connection error. (through proxy <url>)` | The proxy failed. Correct `HTTPS_PROXY`, or name the host in `NO_PROXY` (`*` turns proxies off). `localhost`, `127.0.0.1` and `[::1]` never use one. The `proxy` row of `pancode doctor --verbose` shows what is active. |
| `pancode: proxy variables ignored (<error>); requests go direct` | A proxy variable holds no valid URL. |
| `<provider> has no key or sign-in stored. Run: pancode auth login <provider>` | Run it. |
| `The provider refused the credential.`, `The saved credential has expired.` | `pancode auth login <connection>`, or `pancode configure --id <connection>` to replace the key. |
| `Antigravity CLI answered Authentication required for this profile; sign in once in a terminal with: <command>` | Run that command in a terminal. |
| `The provider is rate limiting this route.` | Send again after the limit clears, or switch with `/model`. |
| `This route's free daily quota is used up.` or `This route's provider quota or credit limit is used up.` | Final for this turn: no retry and no switch to another connection. Wait for the reset if one is named, or choose another route with `/model`. |
| `no model <id> on connection <connection>; available: ...` | The provider does not list that model. Only cloud and subscription connections are checked. Pick one with `/model` or `--model`. |
| `requested <model>, provider served <other>; the turn is refused` | The provider answered with a different model. Same fix. |
| `... reports no tool support; PanCode drives every agent role through typed tools` | Choose a model that can call tools. |
| `This model's context window is unknown, so PanCode compacts at its token budget instead.` | It compacts at `context.compaction.maxTokens`. Set `connections[].capabilities.contextWindow`, or load the model and run `pancode connections --probe`. |
| `no connection with id <id>` or `unknown connection or runtime: <id>` | `pancode connections` lists the ids. |
| `LM Studio connection '<id>' does not advertise model '<model>'. ...` | Load it in LM Studio, pick a listed one, or add a [load profile](configuration-and-connections.md#lm-studio-load-profile). |
| `LM Studio instance '<id>' is also loaded on <peers>`, `LM Studio resolved '<model>' to loaded instance '<instance>' ...` | Information only. |
| `Sign-in canceled` | Start again with `pancode auth login <connection>`. |

## Claude Agent SDK is missing

`The Claude SDK runtime needs @anthropic-ai/claude-agent-sdk@...` has the code `CLAUDE_AGENT_SDK_UNAVAILABLE`. Run `pancode programs install claude-sdk`, or answer **Install now** when PanCode asks. `No @anthropic-ai/claude-agent-sdk in prepared prefix <dir>.` means `PANCODE_CLAUDE_SDK_DIR` names a folder without `node_modules/@anthropic-ai/claude-agent-sdk`: fill it, or unset the variable and install.

## Project files ignored for lack of trust

A project's settings, hooks, `safety.yaml`, extensions and plugins do nothing until you approve them. Use `/trust` in a session, or `pancode config trust <surface>` to read them and `pancode config trust <surface> --hash <sha256>` to approve ([Project trust](commands-and-modes.md#project-trust)).

| Message | Fix |
| --- | --- |
| `[pancode:trust] <file> is untrusted; project <surface> ignored. Review with pancode config trust <surface>.` | Approve it. `is changed` instead of `is untrusted` means the file was edited after you approved it. |
| `project extensions are not trusted for this workspace and are not loaded; ...`, `project plugins are not trusted ...` | Approve `plugins`, which covers both, then `/reload extensions` or `/reload hub`. Installing a package never approves the project. |
| `project <surface> changed since review; inspect it again before approving` | The digest is old. Run `pancode config trust <surface>` again. |
| `no readable project <surface> files to approve` | The project has no such file, or it cannot be read. |
| `credentials are not allowed in project settings; project value ignored` | Store the key with `pancode auth login`. |
| `a project may only tighten your own setting, which is <value>; project value ignored`, `a project may not turn a limit off; ...`, `<setting> is set only in user settings; ...` | Take the line out of the project file, or change your own `settings.yaml` ([What a project file may set](configuration-reference.md#what-a-project-file-may-set)). |

## A tool call was refused

A refusal starts with `Refused by <who>` and has a line `To allow it:`, which is the fix. Repeating the call unchanged in the same turn gives the same refusal, except after an operator's no, which asks again.

| Message | Meaning and fix |
| --- | --- |
| `PanCode's safety judge blocked this <tool> call (rule <rule>): <reason>` | The judge found no request for this action in your own messages. Ask for it in plain words, or describe your setup in `safety.judge.environment` or `safety.judge.allow` ([how](commands-and-modes.md#telling-the-safety-judge-about-your-environment)). After 3 blocks in a row or 20 in total the next call asks you. |
| `nothing within this run; it is the yolo floor, which holds at every autonomy level.` | No setting allows it, for example wiping a disk or your home. Run it yourself outside PanCode. |
| `<tool> blocked: no workspace snapshot` | The call would discard work, and PanCode could not take the snapshot that undoes it. Fix the named cause. With `safety.snapshots: off` such calls ask instead. |
| `The operator did not answer this <tool> approval within <n> s, so PanCode denied it automatically; the call did not run.` | Nobody answered the card within `safety.unattendedAfterMs` (`0` waits forever). Name the action in your prompt so the judge can decide. |
| `<tool> needs operator approval: it could run git hooks or executable git config you have not accepted` | Hooks or git config changed. Look at the files it names, then approve. |
| `yolo is refused: PanCode runs as root outside a container, ...` | Use a normal user or a container. `PANCODE_SANDBOXED=1` states that this process is already isolated. |

## A command fails inside the sandbox

The failed command's result ends with a line that starts with `sandbox:`. Approving the call with `unsandboxed: true` runs it outside. What is writable, hidden and reachable stands in [Sandbox and safety](sandbox-and-safety.md#what-a-sandboxed-command-can-write-read-and-reach).

| Message or symptom | Fix |
| --- | --- |
| `sandbox: this command could write only to <roots> ...` | Add the folder to `safety.scratchRoots`. Tool caches such as `~/.cache` and `~/.npm` stay read-only; point the tool at the sandbox cache the message names. |
| `sandbox: contained commands cannot create Unix-domain sockets ...`, or `Operation not permitted` from Docker, tmux, X11, `tsx` or Python's `forkserver` | Run it unsandboxed, or set `safety.sandboxUnixSockets` to `owned` or `allow`. |
| `GITHUB_TOKEN`, `NPM_TOKEN` or a `.env` file is empty or missing | Credentials are hidden. Name the variable in `safety.sandboxPassEnv`, or run unsandboxed. |
| `sandbox: the main-session sandbox is unavailable (<reason>); the command was not run` | See the `shell sandbox` row of `pancode doctor`. |
| `shell sandbox` row says commands run uncontained | The host has no usable sandbox, on Linux usually no `bubblewrap` or no user namespaces. PanCode works and asks more often. |

## Cost shows "not measured" or stops the session

| Message | Meaning and fix |
| --- | --- |
| `not measured`, or an amount with `+?` | No price is known for some calls. Set `connections[].pricing` to `free` or to USD per million tokens ([Pricing](configuration-and-connections.md#pricing-and-cost-provenance)). Calls without a price never count toward a limit. |
| `budget_ceiling: session priced spend <spent> reached the <limit> ceiling; raise safety.limits.sessionCostUsd` (`run` exits 4) | Raise it; `0` means no limit. |
| `budget_ceiling: this run's priced spend <spent> reached its --max-cost-usd <limit> cap` (exit 4) | Raise `--max-cost-usd`. |

## pancode run fails

Exit codes are in [Exit codes and output](exit-codes-and-output.md).

| Message | Fix |
| --- | --- |
| `pancode run cannot confirm permission requests; rerun interactively to approve this action.` | Nobody can answer in a headless run. Ask for the action in the task text, or run it in a session. |
| `pancode run: output token limit reached (stopReason=length); generation incomplete. ...` | Narrow the task, lower `--thinking`, or raise `chat.maxOutputTokens`. |
| `[PanCode] the model spent its whole output budget thinking and stopped before acting or answering, twice in this turn. ...` | Same. |
| `pancode run: provider stream ended without an assistant response or terminal tool result` | Test the connection with `pancode connections --probe`, then run again. |
| `pancode run: the agent recorded an explicit limitation; the task is incomplete` | Its answer says what it lacked. |
| `pancode run: no-op: <N> tool calls were blocked without recovery and no write succeeded` | Remove the block. For a question that changes nothing, pass `--turn-mode answer`. |
| `pancode run: <N> dispatched worker(s) did not deliver: <runId> (<agent>, <outcome>): <detail>` | `pancode fleet view <runId>`. |
| `pancode run: timed out after <N>s (--timeout)` (exit 124) | Raise `--timeout` or split the task. |
| `<flag> is a global option and must come before the subcommand: pancode <flag> <command> ...` (exit 2) | Move it: `pancode --api-key <key> run ...`. The opposite holds for `--autonomy`, `--allow-tools`, `--deny-tools` and `--delegate-tools`, which stand after `run` or `acp`. |

## A dispatched worker fails: result_contract_invalid, result_contract_exhausted and others

`pancode fleet view <runId>` shows the record. These outcome codes are final and are not retried by themselves, except where the row says so; more codes are in [Exit codes and output](exit-codes-and-output.md).

| Code or message | Meaning and fix |
| --- | --- |
| `permission refusal limit reached: the worker ended after 3 refused commands with no approval route: ...` | It kept proposing commands nobody may approve. Change the task, or allow the commands in the project's `.pancode/safety.yaml`. |
| `permission required for <tool> (<class>); fleet.permissions.mode=fail ends this run` | Set `fleet.permissions.mode` to `judge` (the default) or `deny`. |
| `worker_turn_timeout` | One reply took longer than `safety.limits.workerResponseTimeoutMs`. Raise it or use a faster model. |
| `worker_output_cap_exhausted` | One reply hit the output limit. Narrow the task. |
| `result_contract_exhausted` | The worker could not produce the required result format. Use a stronger model. |
| `result_contract_invalid` | The result was rejected (`result contract failed: <reason>`). It may be tried again on another model. |
| `worker_final_output_missing` | The worker ended without a final answer. |
| `loop_guard_tools_disabled_exhausted` | It repeated the same calls, lost its tools, and still wrote no answer. |
| `vram_capacity_fit_failure` | The model and context do not fit the server's memory. Use a smaller quantization or context. |
| `[worker] bulk output incomplete: <reason>`, `[worker] bulk evidence incomplete: <reason>` | Output between worker and host was lost, so its tool record has a gap. Run it again. |

## Session and file errors

| Message | Fix |
| --- | --- |
| `session was written by a newer PanCode (format version <N>, this build reads version 7)` | Upgrade PanCode. |
| `session metadata has an unsupported format version (expected 7, got <N>)`, `session ledger contains an unreadable entry (<cause>)` | This build cannot read that session; others are not affected. `pancode session remove <id>` deletes it. |
| `the session's working directory no longer exists`, `the session recorded no working directory` | **Continue here** resumes it in the current folder. |
| `timed out after <ms>ms waiting for <file>.lock: held by pid <pid> on <host>; ...` | Another PanCode process holds the file. Wait for it or stop it; delete the lock only when the message says the owner is gone. |
| `unsealed <path>: no bundle.json (live or never sealed)` | The session or run still runs, or crashed. |
| `failed <path>: <mismatch>` | The telemetry was changed after it was sealed. Do not rely on it. |
| `Report sharing is turned off in this build.` | See [Share with the maintainers](#share-with-the-maintainers). |

## Copy does not reach the clipboard

`Copy unconfirmed: <reasons>; OSC 52 sent` means no local clipboard program took the text and PanCode asked the terminal instead. On Linux install `wl-copy`, `xclip` or `xsel`. Over SSH allow OSC 52 in your terminal and multiplexer; when PanCode does not notice that it is remote, set `PANCODE_CLIPBOARD_OSC52=1`.

## The next reply is slow: cold prompt cache

`next reply may be slower: the whole prompt is read again after <reason>` means the provider's prompt cache no longer fits this prompt. Reasons are a model, thinking, tool list or system prompt change, a compaction, trimmed tool output, or a model reload. `/context` shows it for the session and `pancode telemetry cache <session>` for each call.

When PanCode names no reason and the cache still misses, look at the server: a restart, unload or sleep, another client using its slots, or a model that cannot reuse part of a prompt. [Provider cache matrix](../architecture/provider-cache-matrix.md) says what each provider keeps.

## A TUI that stops answering the keyboard

End the process with `kill <pid>` (SIGTERM). PanCode then writes `<state>/input-wedge/<time>-<pid>.json` and keeps the newest five. Its `classification` says what stopped: `no-input-recorded` means no key arrived, `input-not-committed` means keys arrived and no frame showed them, `input-committed` means neither was stuck. For a full trace start with `PANCODE_RENDER_TRACE=/path/to/trace.jsonl`.

## Report a problem to the maintainers

`/report` in a session and `pancode report` in a shell file a bug, a feature request or a question at github.com/panmorphic/pancode. You see the exact text first and nothing is sent until you choose send.

```bash
pancode report bug --last         # with what PanCode observed in the newest session here
pancode report bug --dry-run      # preview only, no network
pancode report status             # what this machine stored
pancode report send <id>          # send a saved draft; --all sends every draft
pancode report security           # security problems go to a private advisory
pancode report selftest           # build a bundle of the newest session and say whether a name of this machine is left in it
```

- **Masked:** paths, addresses, emails, keys and the names of your user, host, repository, branch and connections. Sending is refused while one is still in the text.
- **Sending** uses your signed-in `gh`, which also looks for duplicates; without `gh`, PanCode opens the browser or writes a file. In the session's review `s` sends, `e` edits, `m` masks and `f` then `d` deletes a draft; Enter never sends.
- **Drafts by the agent:** the agent can draft, at most 8 unsent per session and 12 per install, and can never send. You send them from `/report send` or `pancode report send <id>`; in ACP clients `/report send` refuses agent drafts.
- **From a script:** `--title <text>`, `--body-file <file>` (`-` for stdin) and `--yes`. `--on-duplicate comment|new|stop` decides when the same problem is already reported; the default `stop` saves a draft. `--reply-check` lets a session look once a day for an answer. In ACP clients and the desktop app, `/report send <draft>` takes `--comment <n>` or `--new` instead.
- **Offers:** PanCode suggests a report at most once per session and once a week. `report.offers: off` stops it.
- **Exit codes:** 0 done, 1 failed, 2 wrong usage or no terminal and no `--yes`, 3 a duplicate or a newer release was found and the draft was saved.

A diagnostic bundle (`--bundle mechanics --consent debug`) adds the session's telemetry. `--transcript [N]` adds the last N turns (3, at most 10), `--with-tool-output` also tool arguments and output, and `--anonymize-models` hides model names. It stays on this machine: `pancode report show <id> --bundle` prints it.

### Share with the maintainers

Sharing is turned off in this build. `pancode report ... --share`, `pancode report send <id> --share` and `pancode telemetry share --send` upload nothing, print `Report sharing is turned off in this build.` and exit 2.

`pancode report forget <id>` deletes a local draft and its bundle; it does not withdraw a public issue. `pancode report sweep` deletes the bundles sent or saved 30 days ago, or withdrawn, which also happens by itself when you use `report`.
