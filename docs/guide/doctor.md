# Doctor

`pancode doctor` checks this PanCode install and the current workspace, one row per check, and names the command that fixes each problem. Run it when something does not work, after an update, or before you report a problem. Messages other commands print are in [Troubleshooting](troubleshooting.md).

## Run pancode doctor

| Command | What it does |
| --- | --- |
| `pancode doctor` | Checks and changes nothing. Prints the `chat` row, the version, every row that needs you, and a count of the rest. |
| `pancode doctor --verbose` | Prints every row. |
| `pancode doctor --fix` | Also repairs. See [What --fix repairs](#what---fix-repairs). |
| `pancode doctor --deep` | Also sends each connection a small request with a tool call. See [Deep checks](#deep-checks). |
| `pancode doctor --json` | Prints `{ ok, fix, deep, findings }`; a finding has `ok`, `name`, `level`, `detail` and, after a repair, `repaired: true`. |
| `/doctor`, `/doctor --deep` | The same checks inside a session; never repairs. |

Without `--deep` it sends no model request. It asks each server for its models and waits at most 2.5 seconds.

## Levels and exit codes

| Mark | `level` | Meaning |
| --- | --- | --- |
| `OK`, or `FIX` after a repair | `ok` | Healthy. |
| `INFO` | `info` | A fact, such as an optional program that is absent. |
| `WARN` | `warn` | Works with a limit, or wants your attention. |
| `!!` | `error` | Broken. |

The exit code is 1 when a row is `!!`, else 0, and 2 for a wrong flag. A home without any connection exits 0 with `chat` as a warning.

## What --fix repairs

`--fix` does these without asking:

- creates missing folders and template files;
- makes `settings.yaml` and `credentials.yaml` readable only by you, and the state and data folders too when they are provably PanCode's;
- turns YAML 1.1 `on` and `off` into booleans;
- rebuilds an incomplete source checkout;
- repairs the background app and its launchers;
- drops plugin and extension install records this build does not accept (reinstall with `pancode hub install <kind>:<id>`), dispatch store records it cannot read, and memory records it cannot read;
- removes claims of task worktrees whose branch and folder are both gone;
- shrinks the sandbox cache to `safety.sandboxCacheMaxGiB`;
- runs and records the checks that admit SSH hosts for this project.

It asks before it renames or removes an unknown settings key or changes a model id; `--fix --yes` applies those without asking. It never changes a safety key, never signs in, and never deletes a branch with work on it.

## Read these rows first

- **`chat`** says whether chat can run, and what to run when it cannot. Without a saved chat route it names the route `pancode run` would take.
- **`connection <id>`** says whether the key or sign-in is there and whether the server answered. It is `!!` when a route or roster uses the connection, else `WARN`.
- **`shell sandbox`** says whether shell commands are contained.

## Connection and route rows

| Row | Checks |
| --- | --- |
| `connection <id> transport` | The address uses plain HTTP beyond this machine, so prompts and keys travel unencrypted. |
| `cache <id>` | The server's settings work against prompt caching. |
| `model <id>` | Whether the models your routes name exist on that connection. A model known only from the catalog is not proof that it is served. |
| `route <role>` | Where each role goes and why, with fallbacks. |
| `route swap` | Routes would make a server that holds one model at a time swap between models. |
| `compaction model window` | The compaction model's window is smaller than the prompt it would have to read. |
| `project connections` | The project's settings replace connections of yours. |
| `copilot sign-in`, `copilot tier <id>` | The GitHub Copilot sign-in, also without the system keychain, which headless runs and workers do not open. |
| `system one (experimental) ...` | The decision model behind `routes.decide`; `off` when none is set. Test it with `pancode systemone check <connection> --live`. |
| `local worker capacity` | CPUs, memory and how many local workers `auto` allows. GPU memory is not checked. |
| `fleet host <id>` | The recorded check of an SSH host. |
| `proxy` | Shown when a proxy variable is set. |

## Install and file rows

| Row | Checks |
| --- | --- |
| `PanCode version`, `node version`, `platform`, `engine runtime`, `install method` | What runs, how it was installed, whether background updates are on, and a pinned version. |
| `pancode on PATH` | Another `pancode` comes first. |
| `installation files`, `running <surface> <pid>` | Missing build files; a process that still runs an older build. |
| `directory layout`, `config dir`, `data dir`, `state dir`, `cache dir`, `state dir mode`, `data dir mode` | Four separate absolute folders, and who may read them. |
| `settings.yaml`, `settings.yaml mode`, `settings.yaml booleans`, `settings.yaml unknown keys`, `project settings.yaml` | Values, keys and permissions. For a project file, the settings PanCode ignores. |
| `credentials` | The file is readable only by you. |
| `state metadata`, `session store`, `memory store`, `reports` | PanCode's own records can be read; reports you sent that a release fixed. |
| `telemetry`, `cache telemetry` | The capture mode, and how much of the last session's prompts came from cache. |
| `state storage`, `home storage`, `install root`, `sandbox cache` | Disk use. |
| `store root`, `store backend`, `store placement` | The project store's folder or bucket ([PanStore](panstore.md)). |
| `plugin install records (<scope>)`, `extension install records (<scope>)` | Installed packages this build accepts. |
| `model catalog overlays`, `model catalog file` | Your model catalog files; a broken one is skipped. |
| `GUI background`, `GUI running version`, `GUI orphan`, `Start Menu launcher`, `PanCode window control` | The background app, its launchers, leftovers of removed ones, and window control from WSL. |

## Workspace and tool rows

| Row | Checks |
| --- | --- |
| `project root` | Shown when it is not the current folder. |
| `validation contract` | The project's checks file; `!!` when invalid ([Quality policy](quality-policy.md)). |
| `task worktree root`, `task worktrees`, `task worktree <runId>` | Free space, and worktrees kept from earlier runs with the commands to look at and drop each. `WARN` means a run left work behind. |
| `dispatch reservations`, `dispatch capacity leases`, `dispatch cache lanes`, `dispatch admission store` | The dispatch store. A live record that cannot be read stops dispatch until `--fix`. |
| `harness`, `harness <file>`, `playbook <name>` | Agents, skills and settings that name something missing; a playbook that hides a built-in one. |
| `interop <agent>`, `interop skills` | Other coding agents on this machine and the skills read from them. |
| `bash and git`, `external tool <id>`, `pdf attachments` | Programs PanCode uses. PDF text needs `pdftotext` and `pdfinfo` (poppler). |
| `toolchain <name>` | Compilers, MPI, CUDA, CMake, Python and `sbatch`. Absent is `INFO`, or `WARN` when the validation contract needs it. |
| `keys`, `terminal` | What the terminal can send, the leader key, screen mode and frame rate ([Keyboard and terminals](keyboard-and-terminals.md)). |

## Shell sandbox rows

`shell sandbox` begins with `default-autonomy shell commands run in the <backend> sandbox` when commands are contained. Then it lists the writable folders, hidden secret files, Unix sockets, network and what yolo does. When they are not, it is `WARN` and begins with `not sandboxed: <why>`, and more commands ask first.

| Row | Checks |
| --- | --- |
| `OS sandbox` | The `safety.sandbox` setting, the backend found, and whether the main shell and local workers are contained. |
| `safety.scratchRoots` | A configured folder that cannot be used. |
| `home reads` | How much of your home sandboxed commands may read. |
| `host launchers` | What runs outside the sandbox, such as MCP servers and hooks, and what `safety.confine` puts inside. |
| `resource limits` | Which `safety.resources` limits this machine can enforce. |
| `scheduler commands` | Slurm, PBS, LSF or Flux clients, which need to leave the sandbox. |

Settings and rules are in [Sandbox and safety](sandbox-and-safety.md).

## Deep checks

`pancode doctor --deep` can load a cold local model; it unloads only a model it loaded itself.

| Row | Checks |
| --- | --- |
| `tools <connection>` | The model answers a streamed request with a valid tool call. `--tools-timeout <seconds>` bounds each, 120 by default. |
| `reasoning <connection>` | On OpenAI-compatible connections, whether thinking can be turned off and with which request field. PanCode keeps the answer and uses it in chat. |
| `validator <n>` | Each command of the validation contract: is the program there, and would it run without asking? Nothing is executed. If it would ask, declare it in `.pancode/safety.yaml` and approve that file with `pancode config trust safety`. |
