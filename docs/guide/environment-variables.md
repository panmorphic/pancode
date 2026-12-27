# Environment variables

Every variable PanCode reads, with its default and effect. A variable changes one process and what it starts; lasting choices belong in `settings.yaml` ([Settings](configuration-and-connections.md#settings-inventory)). For a variable that is a switch, `1` turns it on unless the row says otherwise. Installer variables are in [Installer environment variables](installation-and-lifecycle.md#installer-environment-variables).

## Folders: PANCODE_HOME, PANCODE_CONFIG_DIR, PANCODE_PACKAGE_ROOT and others

`pancode paths` prints the result. `PANCODE_*_DIR` wins over `PANCODE_HOME`, which wins over the system's own variables ([xdg.ts](../../src/core/xdg.ts)).

| Variable | Default | Effect |
| --- | --- | --- |
| `PANCODE_HOME` | unset | One folder with `config`, `data`, `state` and `cache` inside. It may not be your home or a folder above it. |
| `PANCODE_CONFIG_DIR`, `PANCODE_DATA_DIR`, `PANCODE_STATE_DIR`, `PANCODE_CACHE_DIR` | [system folders](installation-and-lifecycle.md#where-pancode-keeps-its-files) | One folder each. All four must be absolute and none inside another. |
| `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME` | `~/.config`, `~/.local/share`, `~/.local/state`, `~/.cache` | Base folders on Linux. |
| `APPDATA`, `LOCALAPPDATA` | your profile | Base folders on Windows. |
| `PANCODE_INSTALL_DIR`, `PANCODE_BIN_DIR` | [install root](installation-and-lifecycle.md#where-pancode-keeps-its-files), `~/.local/bin` | Where the installer put PanCode and its launcher. |
| `PANCODE_INTEROP_HOME` | your home | The home in which PanCode looks for other agents' files, such as `~/.claude/skills`. `none` turns off all of them and their quota readers. A project's own folders are not affected. |
| `PANCODE_PACKAGE_ROOT` | found | The package folder with the bundled docs, agents, playbooks and packs. |

### Quota of other agents with a moved home

With PanCode's folders in their default places it reads the quota of Claude Code, Codex, Copilot and Antigravity. When any folder is moved, it reads an agent's quota only if that agent's own variable is set: `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `COPILOT_HOME` or `ANTIGRAVITY_HOME`.

## Updates, downloads and analytics: PANCODE_VERSION and others

| Variable | Default | Effect |
| --- | --- | --- |
| `PANCODE_UPDATE_CHECK` | on | `0` stops the update check, background updates and the reply check of reports. `NO_UPDATE_NOTIFIER` or `CI` with any value does the same. |
| `PANCODE_AUTO_UPDATE` | your saved choice | `0` stops background updates. |
| `PANCODE_RELEASE_MIRROR` | pancode.dev and GitHub | Address of a mirror with `channel/latest` and `v<version>/<asset>`. The installers take `https://`, `http://` or `file://`; the update check only the first two. |
| `PANCODE_VERSION`, `PANCODE_BUNDLE` | unset | Installer choices; PanCode removes them before a background update. |
| `npm_config_registry`, `NPM_CONFIG_REGISTRY` | npm's registry | The registry the update check of an npm install asks. |
| `PANCODE_PROGRAMS_MIRROR` | upstream | A folder or address for `pancode programs install`, laid out as `<program>/<version>/<file>`. The SHA-256 must still match. |
| `PANCODE_PROGRAMS_DIR` | unset | A folder searched for the PanCode window (`panterm/<version>/`) before the data folder. |
| `PANCODE_CLAUDE_SDK_DIR` | unset | A prepared folder that contains `node_modules/@anthropic-ai/claude-agent-sdk`. PanCode then uses no other copy. |
| `PANCODE_PRODUCT_ANALYTICS` | off | `1` allows, `0` forbids product analytics for one command. `DO_NOT_TRACK` wins over `1`. This build has no collector and sends nothing. |

## Safety and tools: PANCODE_SANDBOXED, PANCODE_FORCE_COMPACT, PANCODE_AUTONOMY_CEILING and others

| Variable | Default | Effect |
| --- | --- | --- |
| `PANCODE_SANDBOXED` | unset | States that this process is already isolated, which allows yolo for root. |
| `PANCODE_RIGOR` | from the project | `normal` or `high`: how strictly finished work is checked. |
| `PANCODE_DISABLE_RETRIEVE_TOOLS` | off | Removes the web and other retrieval tools. It is no network sandbox. |
| `PANCODE_WEB_FETCH_ALLOW_PRIVATE_NETWORK` | off | Lets `web_fetch` reach private and local addresses. |
| `PANCODE_FORCE_COMPACT` | off | Compacts before every turn. |
| `PANCODE_VERIFICATION_SLOT_DIR` | `$XDG_RUNTIME_DIR/pancode`, else in the state folder | Folder of the lock that lets one host check run at a time. Homes with the same folder share the lock. |

PanCode sets these two for the commands it runs, so a `pancode` started there cannot take more freedom than its session:

- `PANCODE_AUTONOMY_CEILING` names the session's level. Below yolo, `pancode run --autonomy yolo` and sending a report with `--yes` are refused.
- `PANCODE_YOLO_CONFINEMENT` with any value keeps yolo contained.

## Models and providers

| Variable | Default | Effect |
| --- | --- | --- |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY` and others | unset | API keys. [env-api-keys.ts](../../src/engine/env-api-keys.ts) lists the name for every provider. A key saved with `pancode auth login` is the usual way. |
| `OLLAMA_API_KEY` | unset | Key for `https://ollama.com`. |
| `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, also in lower case | unset | Proxy for all of PanCode's requests. `localhost`, `127.0.0.1` and `[::1]` never use it. `NO_PROXY` takes hosts, domains (`example.com` with its subdomains, `*.example.com` without the domain itself), a port, CIDR ranges, `192.168.*` and `*`. |
| `PANCODE_ANTHROPIC_CACHE_RETENTION` | chosen per model | `none`, `short` or `long` prompt cache for the native Anthropic API. |
| `PANCODE_LMSTUDIO_CORESIDENT_CONTEXT` | `131072` | Largest context PanCode asks LM Studio for when another model is loaded; `0` or `off` removes the limit. |
| `PANCODE_ENDPOINT_SLOTS_TTL_MS` | `86400000` | How long a server's measured slot count is kept. |
| `PANCODE_MODEL_CATALOG_DIRS` | unset | More model catalog folders, separated by `:` (`;` on Windows). |
| `PANCODE_SKILL_CATALOG_DIR` | unset | Folder with the `registry.yaml` that installed skills are compared with. |
| `COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GITHUB_ENTERPRISE_TOKEN` | | Not passed to the GitHub Copilot runtime, which uses its own sign-in. |
| `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `COPILOT_HOME`, `ANTIGRAVITY_HOME`, `OPENCODE_CONFIG_DIR`, `OPENCODE_CONFIG` | each agent's own | Where that agent keeps its files ([Interoperability](interop.md)). |

## Terminal: PANCODE_SCREEN_READER, PANCODE_THEME and others

| Variable | Default | Effect |
| --- | --- | --- |
| `NO_COLOR` | unset | Any value turns colors off, as do `TERM=dumb` and `TERM=unknown`. |
| `PANCODE_THEME` | asks the terminal | `dark`, `light` or `neutral`. |
| `PANCODE_ASCII` | off | Plain ASCII without animation. Also on with `TERM=dumb`, `TERM=unknown` and the locales `C` and `POSIX`. |
| `PANCODE_REDUCE_MOTION` | off | No animation and no smooth streaming. |
| `PANCODE_SCREEN_READER` | off | One-line welcome, words in place of pictures, no animation. |
| `PANCODE_INSTANT_SHELL` | on | `0` shows the editor only after startup has finished. |
| `PANCODE_CLIPBOARD_OSC52` | off | Also sends each copy through the terminal, for remote sessions PanCode does not recognize. |
| `PANCODE_PROGRAM_STATUS` | asks the terminal | Working, idle or waiting on the terminal tab. `1` always sends it, `0` never. Never inside tmux, screen, Zellij or herdr, and never over SSH. |
| `VISUAL`, `EDITOR` | unset | Your editor; `VISUAL` wins. |
| `PI_TUI_ESC_TIMEOUT` | `50` when local | Milliseconds PanCode waits to tell Esc from a key sequence. |
| `PI_IMAGE_PROTOCOL` | detected | Forces the picture protocol; `none` or `0` turns pictures off. |
| `COLUMNS`, `TZ` | | Text width without a terminal, and the time zone. |

PanCode recognizes the terminal, multiplexer and editor around it from `TERM`, `COLORTERM`, `COLORFGBG`, `TERM_PROGRAM`, `TERMINAL_EMULATOR`, `WT_SESSION`, `ZELLIJ`, `TMUX`, `STY`, `ZED_TERM`, `SSH_CONNECTION`, `SSH_TTY`, `CURSOR_TRACE_ID`, `VSCODE_IPC_HOOK_CLI`, `VSCODE_GIT_ASKPASS_NODE`, `VSCODE_GIT_ASKPASS_MAIN` and `VSCODE_CWD`. Inside your own herdr (`HERDR_ENV`, `HERDR_SOCKET_PATH`, `HERDR_PANE_ID`) it reports its state there; the commands it runs do not get these.

## Diagnostics: PANCODE_TIMING, PANCODE_PROVIDER_DUMP_PATH and others

| Variable | Effect |
| --- | --- |
| `PANCODE_TRACE_BOOT` | Prints `[pancode:boot] +<ms> <phase>` lines to stderr. |
| `PANCODE_TIMING` | Prints a summary of the start. |
| `PANCODE_RENDER_TRACE` | Writes a JSON-lines trace of drawing and input to the file you name, without conversation text. The render trace takes a path, not `1`. |
| `PANCODE_PROVIDER_DUMP_PATH` | Appends each native provider call to the file you name (absolute path, existing folder). It holds your prompts, so delete it afterwards. A file that cannot be opened gives the Node warning `PANCODE_PROVIDER_DUMP_FAILED`, and the call goes on. |
| `PANCODE_PROFILE_COMPARE` | Prints which configured routes differ from the bundled model profiles. |
| `PANCODE_CONFIG_DEBUG` | Prints the full error when watching the settings file fails. |
| `PANCODE_DEBUG_SHUTDOWN` | Prints how long each step of the exit took. |
| `PANCODE_HOOK_BUDGET_DEBUG` | Prints every hook that was too slow. |
| `PANCODE_BUILD_VERBOSE` | Prints the full log of a source build. |
| `PANCODE_STATUS_STUCK_MS` | Time without progress before a turn is shown as stuck, `180000`. |
| `PANCODE_SHUTDOWN_HOOK_MS` | Time each exit step may take, `500`. |

Hook time limits in milliseconds are 25 for `before_tool` and `after_tool`, 50 for `turn_start`, 75 for `turn_end` and 150 for `on_compaction`. `PANCODE_HOOK_BUDGET_MS` sets all, `PANCODE_HOOK_BUDGET_<PHASE>_MS` one, such as `PANCODE_HOOK_BUDGET_TURN_END_MS`. A warning comes after `PANCODE_HOOK_BUDGET_THRESHOLD` (3) slow calls among the last `PANCODE_HOOK_BUDGET_WINDOW` (5), without the first `PANCODE_HOOK_BUDGET_WARMUP_CALLS` (1).

## System variables PanCode follows

| Variable | Use |
| --- | --- |
| `SHELL`, `ComSpec` | The shell that starts your editor and runs `!command` keys. |
| `VIRTUAL_ENV` | The Python that `verify` uses when the project has neither a uv lock nor `.venv`. |
| `USER`, `LOGNAME`, `USERNAME` | Your account name in run records and prompts. |
| `XDG_RUNTIME_DIR` | Task worktrees in memory, when `/dev/shm` cannot be used, and the check lock. |
| `NODE_COMPILE_CACHE`, `NODE_DISABLE_COMPILE_CACHE` | Win over PanCode's own compile cache. |

## Internal plumbing

PanCode sets these itself. Do not set them, except `PANCODE_INTERACTIVE`.

- `PANCODE_INTERACTIVE`: `1` starts the interactive screen without a terminal; `0` stops `pancode models` from looking for local servers.
- `PANCODE_BOARD_FACTS`: the folder where a script's fact files for the Board go; set for the main session's commands ([Board views](../architecture/board-views.md#board-fact-files)).
- `AI_AGENT`: `pancode` for everything PanCode starts. `CDPATH` and `BASH_ENV` are removed from tool commands.
- Commits: `PANCODE_GIT_COMMITS_ENABLED`, `PANCODE_GIT_COMMIT_AUTHOR`, `PANCODE_GIT_AUTHOR_MANAGED`, `PANCODE_COMMIT_ASSISTED`, `PANCODE_COMMIT_AUTHORED`, `PANCODE_COMMIT_DECISIONS`, `PANCODE_GIT_CONFIG_BASE_COUNT`, `PANCODE_GIT_DEFAULT_HOOKS_EQUIVALENT`.
- Installer and updates: `PANCODE_BACKGROUND_UPDATE`, `PANCODE_BACKGROUND_CURRENT`, `PANCODE_UPGRADE_PARENT`, `PANCODE_LAUNCHER_PID`, `PANCODE_MANAGER_UNINSTALL`, `PANCODE_PATH_REFRESH`, `PANCODE_INSTALL_GUI`.
- Processes: `PANCODE_RESTART_EXEC_PID`, `PANCODE_RUN_OVERRIDES`, `PANCODE_LAUNCHER_WINDOW`, `PANCODE_LAUNCHER_NOTICE`, `PANCODE_WORKER_LABELS`, `PANCODE_WORKER_PGID`, `PANCODE_WORKER_CONTROL_TOKEN`, `PANCODE_INJECTED_COMPILE_CACHE`, `PANCODE_MAIL_LAUNCH`.
- Tests: `PANCODE_WORKER_FAUX`, and `PANCODE_REQUIRE_HOME_PREFIX`, which stops PanCode when a folder lies outside `PANCODE_HOME`.

## Variables read outside src

These have no code marks because the check that keeps this page complete reads only `src/`.

| Name | Use |
| --- | --- |
| PANCODE_NODE | Another Node.js for the `pancode` launcher ([pancode.cjs](../../bin/pancode.cjs)). |
| PANCODE_WEB_CLI | The PanCode command the desktop app's server starts. |
| PANCODE_REAL_SYSTEMD | 1 allows a background service that points into a temporary folder. |
| PANCODE_PANTERM_DIR | Folders with ready-made PanCode window archives for a release build. |
| PANCODE_HYGIENE_DENY | Patterns, one per line, that `pnpm run lint` refuses in tracked files. |
| PANCODE_CAPTURE_DENY, PANCODE_CAPTURE_DENY_FILE | The same for site screenshots. |

Set by the launcher and installers themselves: PANCODE_NODE_GUARD, PANCODE_DESKTOP_NODE, PANCODE_INSTALL_MANAGER, PANCODE_BOOTSTRAP_FILE, PANCODE_BOOTSTRAP_EXIT, PANCODE_LAUNCHER_CP, PANCODE_LAUNCHER_EXIT.
