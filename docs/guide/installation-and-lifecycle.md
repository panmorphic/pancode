# Installation and Lifecycle

Install PanCode, find its files on disk, update it, go back a version, clear its state, and remove it.

## Install PanCode

```bash
curl -fsSL https://pancode.dev/install.sh | sh      # Linux, WSL 2, macOS
irm https://pancode.dev/install.ps1 | iex           # Windows PowerShell
npm install -g @panmorphic/pancode                  # any system with a supported Node.js
```

The installer downloads one bundle with PanCode and its own Node.js, checks its SHA-256, and needs no root. Bundles exist for Linux x64 with glibc 2.28 or newer, Apple Silicon Macs and Windows x64. Anywhere else use npm (or pnpm, or Bun) with Node.js `>=24.7.0 <26 || >=26.15.1`. Then run `pancode` in a project; the first start sets up a model. Clusters, proxies and offline hosts are in [HPC clusters](hpc-clusters.md).

An npm warning about install scripts of `@google/genai` and `protobufjs` is harmless: PanCode works without them.

### Install on Windows

`install.ps1` asks between two ways on a new machine:

- **Linux (WSL 2, recommended).** PanCode and its tools run in Linux with the OS sandbox; the window runs in Windows. The installer reuses a WSL 2 distribution you have or offers Ubuntu or Debian, and says before it starts what it changes. It continues by itself after a restart.
- **Plain Windows.** No OS sandbox, so local native workers are off by default. PanCode uses the first real `bash.exe` on `PATH`, else Git for Windows. Choose it without the question with `& ([scriptblock]::Create((irm https://pancode.dev/install.ps1))) -PlainWindows`.

The two installations share no settings, credentials or sessions. In CMD use `install.cmd`, which passes its arguments to `install.ps1`.

### Installer options

`sh install.sh --help` lists every option; pass them through a pipe with `sh -s -- <options>`. PowerShell spells them `-Version`, `-InstallDir` and so on.

| Option | Use it to |
| --- | --- |
| `--version <X>` | Install exactly that version and pin it |
| `--bundle <file>` | Install a bundle you downloaded, without network; pins it |
| `--channel latest --leave-prerelease` | Go from a pre-release to an older stable release |
| `--install-dir`, `--bin-dir` | Choose the install root and the launcher's folder |
| `--no-modify-path`, `--no-auto-update`, `--no-gui` | Leave out the `PATH` line, background updates or the desktop entry; `--modify-path`, `--auto-update` and `--gui` ask for them |
| `--no-post-install` | Skip `pancode upgrade --post-install`; run it yourself afterwards |
| `--include-claude-sdk` | Also install the Claude Agent SDK |
| `--rollback` | Go back to the previous version |
| `--force` | Replace a `pancode` launcher the installer did not write |
| `--yes`, `--dry-run` | Ask nothing; or only show the plan |

The installer refuses to run with `sudo`. Exit 75 means another install holds the lock `.install-lock/` in the install root.

#### Installer environment variables

An option wins over its variable.

| Variable | Same as |
| --- | --- |
| `PANCODE_VERSION`, `PANCODE_CHANNEL`, `PANCODE_BUNDLE`, `PANCODE_INSTALL_DIR`, `PANCODE_BIN_DIR` | The option of that name |
| `PANCODE_MODIFY_PATH`, `PANCODE_AUTO_UPDATE`, `PANCODE_INSTALL_GUI` | `1` or `0` for the option of that name |
| `PANCODE_RELEASE_MIRROR` | Base URL of a mirror with `channel/latest` and `v<version>/<asset>` |
| `PANCODE_TARGET` | Force the bundle `linux-x64` or `darwin-arm64` (`install.sh` only) |
| `PANCODE_INSTALL_ALLOW_SUDO` | Any value allows an install for root through `sudo` (`install.sh` only) |

### Desktop entry and background app

On an interactive desktop the installer also sets up the PanCode launcher and the background app; `--gui` forces it and `--no-gui` skips it. The launcher goes into the app launcher on Linux, the Start Menu on Windows and WSL, or `~/Applications/PanCode.app` on macOS. If that step fails the installation still stands: run `pancode doctor --fix`. See [Desktop app](gui.md).

### Install from a source checkout

```bash
git clone https://github.com/panmorphic/pancode.git && cd pancode
pnpm run install:local
```

It builds and links `pancode` into `~/.local/bin`. To update, pull and run it again.

### Lean install: the Claude Agent SDK

The `claude-sdk` runtime needs a separate component of about 450 MB, which PanCode does not ship:

```bash
pancode programs install claude-sdk
```

It goes to `components/claude-agent-sdk/<version>/` in the data directory and survives updates. Connection setup and an attended dispatch offer to install it. Without it a headless run fails with `The Claude SDK runtime needs @anthropic-ai/claude-agent-sdk@...`, code `CLAUDE_AGENT_SDK_UNAVAILABLE`. An administrator can prepare a folder and name it in `PANCODE_CLAUDE_SDK_DIR`; then PanCode looks nowhere else. Installing needs `npm`; the installer's bundle has one. `pancode programs list` shows every component and where it resolves, and `pancode programs remove <id>` deletes a program PanCode downloaded.

### SDK components configured connections need

An install or upgrade also restores `copilot-sdk` and `claude-sdk` when a saved connection uses them. When that fails it prints `Could not restore <id> (needed by connection <connection>): <reason>. Run: pancode programs install <id>`, and `pancode doctor` shows the gap on that connection's row. Not with `--bundle`, which stays offline.

### Non-interactive setup from an external agent or script

An external agent or setup script can install and configure PanCode without a terminal:

```bash
curl -fsSL https://pancode.dev/install.sh | sh -s -- --no-gui --yes
export PATH="$HOME/.local/bin:$PATH"
"$HOME/.local/bin/pancode" --version
pancode configure --list --all
pancode configure --id local --runtime ollama \
  --url http://127.0.0.1:11434 --model <model>
pancode routes set main local/<model>
pancode routes plan --apply
pancode doctor
pancode run --read-only "Summarize this repository and how to run its tests."
```

- `pancode configure --list --all` lists every built-in runtime with its authentication requirement and model hints.
- `pancode routes plan --apply` leaves any role without an eligible model unrouted.
- For GitHub Copilot, after signing in ([GitHub Copilot](configuration-and-connections.md#github-copilot)) and running `pancode programs install copilot-sdk`, save the connection non-interactively with `pancode configure --id copilot --runtime copilot-sdk --model <model>` and `pancode routes set main copilot/<model>`.
- Inside a PanCode session, ordinary agent tool calls cannot run mutating `configure`, `routes` or `programs` commands, or grant package permissions with `--allow` or `pancode hub allow`. Those remain operator actions alongside subscription sign-ins and the interactive terminal.

## Where PanCode keeps its files

`pancode paths` prints the folders in use.

| System | Config | Data | State | Cache |
| --- | --- | --- | --- | --- |
| Linux | `~/.config/pancode` | `~/.local/share/pancode` | `~/.local/state/pancode` | `~/.cache/pancode` |
| macOS | `~/Library/Application Support/pancode/config` | `.../pancode/data` | `.../pancode/state` | `~/Library/Caches/pancode` |
| Windows | `%APPDATA%\pancode\config` | `%APPDATA%\pancode\data` | `%LOCALAPPDATA%\pancode\state` | `%LOCALAPPDATA%\pancode\cache` |

`PANCODE_HOME` moves all four below one folder; `PANCODE_CONFIG_DIR`, `PANCODE_DATA_DIR`, `PANCODE_STATE_DIR` and `PANCODE_CACHE_DIR` move one each and win over it. The four must be different absolute paths, none inside another, and none your home directory. What each file is stands in [Artifact placement](../architecture/artifact-placement.md).

- Config: `settings.yaml`, `credentials.yaml`, your agents, skills and packages, and project approvals.
- Data: memory, the store, downloaded programs and components.
- State: sessions, telemetry, runs and logs.
- Cache: only what PanCode can fetch or build again.

An installer install also has an install root: `~/.local/share/pancode-install` on Linux, `~/Library/Application Support/pancode/install` on macOS, `%LOCALAPPDATA%\pancode\install` on Windows. It holds `versions/<version>/`, one per kept version, and `install.json`, which names the current one. The launcher is `~/.local/bin/pancode`. Old versions that nothing uses are removed at the next install or update; the current and previous one stay.

### The project's .pancode directory

What you write there (`settings*.yaml`, `safety.yaml`, `hooks*.yaml`, `mcp.yaml`, `rules/`, `profile.yaml`, `agents/`, `skills/`, `prompts/`, `playbooks/`) is yours. `pancode context reset` deletes what PanCode can rebuild: `codemap.json`, `state.json`, the compiled handbook and its ledger, `handoffs/` and `proposals/`. It keeps `wiki/` and `artifacts/`, and `PANCODE.md` unless you add `--all`. Remove `worktrees/` with `git worktree remove`, and packages with `pancode hub remove`.

## Update with pancode upgrade

`pancode upgrade` updates an installer or npm install and checks the result; `--dry-run` shows the plan, and `/upgrade` does it from a session. Settings, credentials and sessions stay.

| Install | What happens |
| --- | --- |
| Installer | The new version goes beside the old one and starts with the next `pancode`. A setting it no longer knows is taken out of `settings.yaml`, and your old file stays beside it as `settings.yaml.before-<version>`. |
| npm | The package is replaced in place. While other sessions of it run, `upgrade` lists them and exits 75; `/upgrade` offers to install after they quit. |
| pnpm, Bun, Homebrew, winget | Prints the manager's command, such as `brew upgrade pancode` or `winget upgrade --id PanCode.PanCode --exact`. Run it, then `pancode upgrade --post-install`. |
| Source checkout | Prints the git steps. |

After updating an npm installation by hand, run `pancode upgrade --post-install` to refresh installed packages and extension permissions. `--restart` starts PanCode again in this folder after the update; `pancode --continue` picks up the last session. An update never installs an older version, except from a pre-release to stable with `--channel latest`.

### Pinned version

`--version <X>` or `--bundle` at install pins that version: `pancode upgrade` and background updates leave it alone, and `pancode paths` shows the pin. `pancode upgrade --channel latest` removes the pin.

### Go back to the previous version

`pancode upgrade --rollback` makes the previous version of an installer install current again, and background updates then skip the one you left. Without a previous version it prints `No previous version is installed, so there is nothing to roll back to`. For npm, pnpm and Bun it exits 2 and prints the command for the version you had before. An older version refuses a session in a newer format.

### Background updates

PanCode looks for a new version once a day while an interactive session runs. An installer install then updates itself while the session is idle, for the next start. An npm, pnpm, Bun or Volta install on Linux or macOS updates after you quit, when your user may write to it. Other installs only show the command. Failures and the last result are in `pancode doctor --verbose`.

Turn them off with `interface.autoUpdate: false`, `PANCODE_AUTO_UPDATE=0`, or `--no-auto-update` at install. `PANCODE_UPDATE_CHECK=0` or any `NO_UPDATE_NOTIFIER` also stops the check itself. A start during such an update waits up to 120 seconds, then exits 75 and names the log.

### After an update

The first start opens **What's new** once; `interface.whatsNew: false` stops that and `/whatsnew` opens it again. A session whose build was replaced keeps running and shows `new build: /restart`.

### Move to another install method

Install the new way. `pancode doctor --verbose` then names the installer root left behind; `pancode uninstall --inactive` removes it and keeps your settings and sessions. A background app stays with its old installation until you run `pancode gui background install --handover`.

## Clear state with pancode reset

`pancode reset` deletes what you name and creates it empty again. It shows sizes and asks first; `--dry-run` only shows, and without a terminal it needs `--yes`.

| Level | Deletes |
| --- | --- |
| `--settings` | `settings.yaml` |
| `--auth` | `credentials.yaml` |
| `--state` | Every session, telemetry and run; stops the background app |
| `--data` | Memory, the store and downloaded programs |
| `--cache` | The cache |
| `--all` | All four folders |

It stops while a session is open: close it, or run `pancode session terminate <id>`.

## Remove PanCode with pancode uninstall

`pancode uninstall` removes the four folders, the launcher, an installer's versions or the npm package, the background app and the `PATH` line the installer added. It lists what it kept and why. `--dry-run` shows the list first.

- `--keep-config`, `--keep-data`, `--keep-binary` and `--keep-package` keep that part.
- It deletes a folder only when it can tell that it is PanCode's own.
- It never deletes the `.pancode/` folders of your projects but lists them. Run `pancode context reset --all` in one before you uninstall to clear what PanCode built there.
- If something could not be deleted it exits 1 and names it. Fix the cause and run the same command again.
- With the launcher gone in a source checkout: `node dist/cli/index.js uninstall`.

## What the npm package ships

The package holds PanCode's own source, packed in `dist/assets/source.pack`, its code map and these docs, so PanCode can answer questions about itself. `read` and `code_nav` see the packed files; `grep`, `find` and `bash` do not. Source: `src/core/source-pack.ts`.

## First-use downloads and air-gapped hosts

PanCode fetches a few files when they are first needed, checks a fixed SHA-256, and keeps them in the cache directory.

| File | Needed for | Folder in the cache |
| --- | --- | --- |
| Ruby and C# grammars | Code map of `.rb` and `.cs` files | `grammars/` |
| HDF5, NetCDF-4 and Parquet readers | The `data` tool on such a file | `data-readers/` |
| Julia-1 tokenizer | A System One route to `julia-1` | `system-one/` |

Without network the code map finds Ruby and C# symbols by line patterns, and the `data` tool refuses those formats and names the URL, SHA-256 and path. To prepare an offline host, download the file elsewhere and put it at that path. After a failed download PanCode waits before it tries again; the reason is in `<path>.unavailable.json`.
