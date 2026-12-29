# PanCode Safety Model

These are the exact rules that decide whether a tool call runs, asks or is refused, with their reason codes. [Sandbox and safety](../guide/sandbox-and-safety.md) is the short guide for operators. One evaluator, `evaluateAdmission` in [admission.ts](../../src/domains/safety/admission.ts), decides every call: those of the main session, native workers, the Claude SDK bridge and ACP delegation peers.

## Execution boundary

There is no single sandbox. Each kind of execution has its own boundary:

| What runs | Boundary |
| --- | --- |
| `bash`, `run_script`, command-running `verify` and extension command tools of the main session at `default` and contained `yolo` | [Main-session sandbox](#the-main-session-sandbox), when the host has a backend |
| Shell commands of a read-only main session | [Read-only sandbox](#the-read-only-sandbox) |
| Commands and MCP servers of a native worker | [Worker OS sandbox](#worker-os-sandbox) |
| An api 2 extension's process | Its own sandbox policy ([Extensions and plugins](#extensions-and-plugins)) |
| Typed tools (`write`, `edit`, `artifact`, `git`), the main session's MCP servers, hooks, scheduled job commands | The host process or a host subprocess, under admission and path rules only, unless [`safety.confine`](../guide/sandbox-and-safety.md#what-the-sandbox-does-not-cover) names them |

## Autonomy

There are two levels, and only the operator sets them.

- `default`: contained work runs, work a snapshot can undo runs after the snapshot, and what is left goes to the [safety judge](#the-safety-judge). The operator is asked only when the judge gives no verdict, has escalated, or may not decide.
- `yolo`: nothing waits for an approval, except the operator-only settings confirmations at unconfined yolo. It is [contained or unconfined](#contained-and-unconfined).

The level comes from `safety.autonomy` in user settings (default `default`), `/settings`, `pancode configure`, `--autonomy`, the leader key and `y`, or an ACP client's session mode. No tool, skill, worker or model output can raise it. A project layer can lower it to `default`, never raise it.

### Admission order

A call of the operator's own session at `default` or contained `yolo` is settled by the first step that applies:

1. **Oversized path.** An argument with a path of more than 4,096 segments is refused under `oversized-path`.
2. **[Floor](#the-yolo-floor).** Blocks with `yolo-floor:<rule id>`. No judge and no approval clears it.
3. **Hard rails.** Write roots, an approved `.pancode/safety.yaml` that is invalid (execution tools only), operator authority (trust, PanCode's settings, installed skills, plugins and extensions) and [path policy](#path-policy) block.
4. **Run limits.** A read-only run, the turn's tool scope and an armed skill's tool surface refuse.
5. **Asks.** Changed git hooks, a separate git dir, and every rule the [table](#what-runs-what-is-judged-what-blocks) marks as an ask.
6. **Containment and snapshots.** A [contained](#when-a-call-is-contained) call that raised no ask runs. A lone discard or delete a snapshot undoes runs under `snapshot-recoverable`, and a lone delete inside scratch roots runs under `scratch-disposable` with no snapshot.
7. **Autonomy mapping.** Reads, workspace writes and [recognized commands](#recognized-commands) run. Anything else asks.

An ask then goes to the safety judge, unless [only the operator may answer it](#asks-only-the-operator-answers). What the judge does not settle reaches the approval card or the ACP client's permission request. A headless run denies it, and contained `yolo` refuses it with `contained_yolo_unattended`. A card nobody answers is denied after [`safety.unattendedAfterMs`](#unattended-resolution).

A call the evaluator cannot judge because of an internal error is refused under `policy-evaluation-error`.

Unconfined `yolo` applies only the floor, the hard rails listed in [What holds at unconfined yolo](#operator-rules-settings-confirmations-and-ceilings) and the run limits.

Workers, a main agent's grant of a worker's ask, scheduled command jobs, the Claude SDK bridge and ACP peers meet [the safety net](#the-safety-net) without the operator's relaxations. Turns of a scheduled `main` job and of a `main_turn` delivery run in the operator's session and get its rules.

### What runs, what is judged, what blocks

"Judge" means the safety judge first, then the operator. "Operator" means the judge never sees the ask. Contained `yolo` follows the `default` column, except that a plan-scale dispatch runs and whatever would reach the operator is refused. Only settings confirmations and `terminal-surface` still show a card to an attended operator. "Asks" for a worker means its ask route, [`fleet.permissions.mode`](#how-a-workers-ask-is-answered).

| Action | `default` | unconfined `yolo` | Worker at `default` |
| --- | --- | --- | --- |
| Read, list or search inside the workspace or a [read-scope exemption](#read-scope) | runs | runs | runs |
| Read, list or search outside it, no zero-access path | runs | runs | asks |
| Write or edit inside the workspace | runs | runs | runs |
| Typed write inside a [scratch root](#scratch-roots), no `.git` or `.pancode` on the way | runs | runs | asks |
| Other typed write outside the workspace: new file (`system-modify-confirm`), existing file (`outside-file-replacement`) | judge | runs | asks |
| Typed write to a git hook, config or `.git` pointer (`git-control-file`) | judge | runs | asks |
| Typed write to a protected startup path such as `.vscode` or `.envrc` (`startup-path-confirm`) | operator | runs | blocked |
| Typed `git` add or commit, or an uncontained command that runs git, after hooks changed (`git-hooks-changed`) | operator | runs | operator under `judge`, else denied |
| Contained command, recognized or not | runs | not applicable | not applicable |
| `unsandboxed: true` (`sandbox-escape`) | operator | runs | not applicable |
| Uncontained recognized command | runs; the first test runner of an attended session asks once (`session-code-consent`) | runs | runs |
| Uncontained unrecognized command | judge | runs | runs when its OS sandbox confines writes, else asks |
| Outward action: `git push`, code-host, cloud, scheduler or publishing CLI, network write, `web_fetch` with a method other than GET or HEAD or a body | judge | runs | asks |
| Discard or workspace delete a snapshot undoes | runs after a snapshot | runs | blocked or asks |
| Other damage-control block, `delete-outside-workspace`, destructive git | judge | runs | blocked |
| Damage-control confirmation rule | judge; `git stash` and `git stash push`, `pop` or `apply` (`git-stash-mutate`) operator | runs | asks |
| `.pancode/settings*.yaml`, `mcp.yaml` or `hooks*.yaml` (`project-settings-confirm`), a hub change (`hub-confirm`), a `configure_pancode` change (`pancode-settings`, `fleet-routing-settings`), an MCP skill approval (`mcp-skill-approval`) | operator | operator | blocked |
| Terminal action on a tab or pane the session did not open (`terminal-surface`) | operator | operator | not applicable |
| Plan-scale dispatch, unless it is a sealed plan of read-only runs on this machine | operator | runs | asks |
| On Windows, a path on another computer (`other-computer-confirm`) | operator | runs | asks |
| Zero-access, read-only, no-write or no-delete path; authority rail | blocked | only operator-written entries block | blocked |
| Floor | blocked | blocked | blocked |

A hub change chained to anything else in one shell call is blocked. Run it alone.

### Read-only runs

A read-only run changes no user file and asks nobody: a call that would ask is refused (`<tool> denied: this run is read-only`). It comes from `--read-only` on `pancode run` and `pancode acp`, an ACP client's `readOnly` ceiling, `/run --read-only`, fleet `scope: readonly`, a recipe with `capabilityClass: read-only`, and reviewer, judge, council, oracle and watchdog-verifier dispatch. PanCode's own session, state and telemetry files are still written.

- **Tools.** Reads inside the workspace run. Writes, edits, artifacts, reads outside the workspace, outward calls and every call with a confirmation rule are refused. `terminal` may only `list`, and `monitor` may read and `cancel` a run this session dispatched.
- **Shell.** `bash` and `run_script` run only in the [read-only sandbox](#the-read-only-sandbox), so only with bubblewrap. `unsandboxed: true` and `safety.sandbox: off` are refused.
- **MCP.** Only tools the operator classed `read` in the trust record or declaration run. A server's own `readOnlyHint` does not count, and a main-session server is not sandboxed, so the class is your judgment of the server.
- **Dispatch.** Allowed, and every worker is read-only too, recursively. Admitted runtimes are native workers, `claude-sdk`, `codex-cli` (started with `--sandbox read-only`), and `agy acp` under `pancode-policy` or `deny-all` governance ([ACP](acp.md#permission-asks-of-an-external-agent-toolgovernance)). Other subprocess runtimes and ACP peers are refused, `trustedUnmediated` or not. A read-only dispatch creates no task worktree and runs no host verification.
- **Extensions.** An api 2 extension runs without its declared workspace write roots. One that declares `exec` starts only under bubblewrap. One that declares `binaries` does not start.

### Recognized commands

Recognition matters only for a command that is not contained: a worker without a write-confining sandbox, a host without a backend, `safety.sandbox: off`, or a call that leaves the sandbox. Every step of the command must be recognized. An expansion (an unquoted `~`, brace, glob, `$'...'`, `$"..."`), a substitution, or an option that writes, executes, reads a list file or follows links leaves the whole command unrecognized. The tables are in [policy-command-tables.ts](../../src/domains/safety/policy-command-tables.ts) and [policy-read-only-inspectors.ts](../../src/domains/safety/policy-read-only-inspectors.ts).

- **Test runners** with plain-word arguments: `npm`, `pnpm`, `yarn` and `bun` `test`, `run test` and `run test:<name>`; `node --test`; `pytest`; `python -m pytest` and `-m unittest`; `uv run --no-sync` with `pytest` or `python -m pytest`; `cargo test`; `go test`; `ctest`; `make test` and `make check`; `ninja test`; `meson test`; `mvn test`; `gradle test` and `gradlew test`. After a package manager's `--`, no argument may start with `-`. The Python runners accept a leading `PYTHONPATH=` of relative paths without `..`. They run repository code, so an attended main session at `default` asks once per session before the first uncontained one.
- **Project commands** of an approved `.pancode/safety.yaml`. One with `requireConfirmation: true` always asks at `default`.
- **Inspection** of workspace paths: `cat`, `head`, `tail`, `wc`, `nl`, `ls`, `pwd`, `stat`, `basename`, `dirname`, `realpath`, `readlink`, `echo`, `printf`, `true`, `which`, `date`, `cut`, `tr`, `grep`, `egrep`, `fgrep`, `rg`, `find`, `sed -n` with a print-only script, `od`, `xxd`, `hexdump`, `cmp`, `sha256sum`, `md5sum`, `file`. A simple `for` loop over proven values may run `cat`, `head`, `tail`, `wc`, `echo`, `grep`, `ls` or `stat`.
- **Git inspection** such as `status`, `diff`, `log`, `show`, `rev-parse`, `ls-files`, `describe` and the listing forms of `branch`, `tag` and `stash`, with `-C <dir>` inside the workspace. `git grep`, `blame`, `annotate` and `cat-file` are not recognized.
- **Version probes** alone on the line, such as `node --version` or `go version`.
- **`cd <workspace directory>`** as a chain step.
- **Chains** of recognized steps joined by `&&`, `||`, `;` or `|`, redirected only to `/dev/null` or with `2>&1`.
- **`sh -c '<script>'`** in its bare form, judged by its script.

`npm run lint`, `build`, `typecheck` and `ci` are not recognized unless a project command declares them.

An uncontained command that hides its content asks even when each word looks harmless: `bash-hidden-content` for a variable, an unread script or interpreter source, `bash-command-substitution`, and `bash-hidden-quoting` for `$'...'` or `$"..."` that cannot be decoded. A `cwd` outside the workspace blocks under `bash-cwd-escape`.

## Containment at default

A contained command runs in the OS sandbox and needs no ask for what PanCode cannot see in its text, because the OS bounds where it writes and hides the operator's credentials.

### When a call is contained

A call of the operator's session at `default` or contained `yolo` is contained when all of these hold:

- It is `bash`, `run_script`, an extension command tool, or a `verify` check that runs a command. A worker's or scheduled job's call never uses this sandbox.
- `safety.sandbox` is `auto` or `required` and a backend works here: bubblewrap on Linux, `sandbox-exec` on macOS. Without one the uncontained rules apply, under `required` too.
- It does not carry `unsandboxed: true`. That argument needs `unsandboxed_reason` (else `sandbox-escape-reason-required`) and always asks under `sandbox-escape`. Only the operator's card or a [session scope](../guide/sandbox-and-safety.md#when-a-command-leaves-the-sandbox) they granted approves it. The judge, a message and an `ask_user` answer do not. Contained `yolo` and headless runs refuse it unless a scope covers it.
- It does not reach outward (`outwardShellReason` in [containment.ts](../../src/domains/safety/containment.ts)). These commands need credentials the sandbox hides, so they run outside it after the judge:
  - `git push`;
  - `gh`, `hub`, `glab`, `tea`, `aws`, `gcloud`, `gsutil`, `az`, `kubectl`, `helm`, `terraform`, `tofu`, `pulumi`, `firebase`, `vercel`, `netlify`, `wrangler`, `fly`, `flyctl`, `heroku`, `doctl`, `ssh`, `scp`, `sftp`, every subcommand;
  - Slurm, PBS, LSF and Flux clients such as `sbatch`, `squeue`, `qsub`, `bsub` and `flux`;
  - publishing subcommands such as `npm publish`, `cargo publish`, `twine upload`, `docker push` and `docker login`;
  - `curl` with a body, an upload or a method other than GET or HEAD, `wget` with a post, body or method option, `http`, `https` or `xh` with a write method, and `rsync` with a remote host.

A name the line may have pointed at something else stays contained: a relative path (`./sbatch`), a name the line defines as alias, function or `hash` entry, anything after `npx`, `pnpx` or `bunx`, and every name on a line that assigns `PATH` or a loader variable (`LD_PRELOAD`, `NODE_OPTIONS`, `PYTHONPATH`, `GIT_SSH_COMMAND` and the like), overrides a git program with `-c`, or sources a file.

If the backend is gone when the command starts, the command is refused: `sandbox: the main-session sandbox is unavailable (...); the command was not run`.

### The main-session sandbox

A contained command can read the filesystem, except what is hidden below or by [`safety.homeReads`](../guide/sandbox-and-safety.md#make-the-sandbox-stricter-or-looser). It may write only ([main-session.ts](../../src/core/sandbox/main-session.ts)):

- the workspace and the [scratch roots](#scratch-roots);
- `<cache dir>/sandbox-cache`, which `XDG_CACHE_HOME`, `COREPACK_HOME`, `npm_config_cache`, `PNPM_HOME`, `BUN_INSTALL_CACHE_DIR`, `PIP_CACHE_DIR`, `UV_CACHE_DIR`, `PLAYWRIGHT_BROWSERS_PATH`, `JUPYTER_CONFIG_DIR`, `IPYTHONDIR` and `MPLCONFIGDIR` point at. A tool that hard-codes `~/.cache` fails: point its cache variable there;
- the repository's git dirs, linked worktrees and submodules included, so `git commit`, `fetch` and `checkout` work.

Read-only inside those roots, because PanCode, git or an editor later runs what they hold outside the sandbox:

- `.pancode`, and PanCode's config, data, state and cache directories;
- each git dir's hooks directory, `config`, `config.worktree` and `commondir`, the `.git` pointer files, and every `core.hooksPath` directory below the workspace root;
- startup files, present or absent ([startup-paths.ts](../../src/core/sandbox/startup-paths.ts)): `.vscode`, `.idea`, `.cursor`, `.zed`, `.devcontainer`, `.husky`, `.claude`, `.codex`, `.gemini`, `.envrc`, `.mcp.json`, `.gitmodules`, `.gitconfig`, `.ripgreprc`, and shell startup files such as `.bashrc` when the home directory is a writable root. In `/tmp`, `/var/tmp` and `TMPDIR` an absent one is a private folder whose content is thrown away. Changing one needs `unsandboxed: true`, or a typed `write` or `edit`, which asks the operator under `startup-path-confirm`.

A workspace whose `.git` points at a git dir elsewhere that does not name it back (`git init --separate-git-dir`, or a worktree moved with `mv`) gets that git dir read-only. An attended session asks once, under `separate-git-dir`, before the first contained git command. `git config core.worktree <workspace>` or `git worktree repair` ends the question.

**Hidden files.** Credential paths in the home directory, other agents' logins, browser profiles, shell histories, Kerberos ticket caches, the ssh-agent and daemon sockets such as Docker's are masked, and the typed tools refuse the credential files too. [secret-paths.ts](../../src/lib/secrets/secret-paths.ts) holds the list. `~/.m2/settings.xml`, `~/.gradle/gradle.properties` and `pip.conf` are hidden only while they hold a credential. Of PanCode's config directory only `skills`, `plugins`, `extensions`, `agents`, `playbooks`, `prompts`, `workspace-trust` and `settings.yaml` show, and `settings.yaml` stays hidden while a connection declares `auth.headers`.

**Secret files** in the workspace and scratch roots are masked at any depth by name: `.env` and its variants, `*.key`, `*.p12`, `*.pfx`, service-account and credentials JSON, Terraform state, `.netrc`, SSH key names and more (`WORKSPACE_SECRET_PATHS`). A `.pem` is masked only when it holds a private key, a project `.npmrc` only when it holds a literal token. `.example`, `.sample` and `.template` files and a tracked file with no uncommitted change stay readable. `node_modules`, virtualenvs, `target`, `dist`, `build` and similar trees are not searched. The search stops at 6 levels, 2,000 directories or 100,000 names per root, and 512 masks. `pancode doctor` warns when a limit cut it: start PanCode in the project's own directory, or move bulk data out ([secret-files.ts](../../src/core/sandbox/secret-files.ts)).

**Environment.** A variable is removed when its name marks a credential (`TOKEN`, `SECRET`, `PASSWORD`, `API_KEY`, `CREDENTIAL`, `COOKIE`, `AUTH` as a word part, `JWT`, `HEADERS`, `WEBHOOK`, a last part `KEY`, `KEYS`, `PASS`, `PWD` or `PAT`, a prefix `AWS_`, `PYPI_`, `TWINE_` or `VAULT_`, `KUBECONFIG`, `NETRC`), when a connection's `auth.apiKeyEnvVar` names it, or when its value is a URL with a password or token, a private key, or a known token shape ([env-scrub.ts](../../src/core/sandbox/env-scrub.ts)). `AWS_REGION`, `AWS_DEFAULT_REGION` and `AWS_PROFILE` stay. `safety.sandboxPassEnv` in user settings keeps named ones. An unsandboxed `bash` command also loses credential-named variables, except one that holds a path or a plain URL.

**Unix sockets.** Creating a Unix socket fails with `Operation not permitted`, so Docker, local database clients, tmux, X11 and D-Bus clients, the `tsx` CLI and Python's `forkserver` need `unsandboxed: true`. `safety.sandboxUnixSockets` (user settings) loosens it: `owned` hides only the operator's own sockets and keeps system daemons such as MUNGE reachable, `allow` refuses nothing. Under bubblewrap the same seccomp program refuses the kernel keyring, `ptrace`, access to another process's memory, `io_uring`, vsock and new namespaces. Where it cannot load the sandbox is partial: `auto` uses it and masks the sockets it finds, `required` counts it as none.

A failed command whose output shows a refused write or socket gets one `sandbox:` line naming the writable roots and the way out. Each result records how the command ran: `sandboxed: <backend>`, `unconfined` or `host`.

### Shell egress

The modes, presets and settings of `safety.egress` are in [Shell network](../guide/sandbox-and-safety.md#shell-network). What the proxy decides ([proxy.ts](../../src/core/sandbox/egress/proxy.ts), [policy.ts](../../src/core/sandbox/egress/policy.ts)):

- Each connection is checked by exact `host:port`, redirects included, before the name is resolved. The proxy sees host and port, not the bytes inside TLS.
- A name that resolves to a loopback, private, link-local, CGNAT, multicast or cloud-metadata address is refused, granted or not. Such an address works only as a literal in `allow`.
- An origin nobody granted asks on a card under rule `shell-egress` in an attended main session. The answer, yes or no, holds for the session. Headless, unattended and worker commands are refused without a card.
- A client that ignores the proxy variables, SSH included, fails, and so does direct name resolution. On Linux a missing or altered setup helper refuses the proxied command.
- The result names each refused origin and any TCP port the command was listening on.

### The read-only sandbox

A [read-only run](#read-only-runs) runs its shell commands in this sandbox at both levels. A command may write only `<stateDir>/scratch/read-only/<session>` and a private `/tmp`, which `TMPDIR` points at. The masks, environment scrub, socket filter and `safety.egress.main` apply as above. Only bubblewrap qualifies: on macOS, without a backend, and with `safety.sandbox: off` the commands are refused.

A read-only worker gets the same guarantee from the [worker sandbox](#worker-os-sandbox) on a host with bubblewrap. It may also run `verify` on a package, toolchain or catalog check without asking, except `browser`, `reproduce` and `build` checks, with plain-word arguments or one numeric option such as `--test-timeout=120000`.

### Git hook drift

A git hook runs outside the sandbox with the operator's rights, so PanCode watches what git would run ([hook-drift.ts](../../src/domains/safety/hook-drift.ts), [git-hooks-fingerprint.ts](../../src/core/sandbox/git-hooks-fingerprint.ts)). At session start it records every hook file of the repositories in the workspace and every git config value that makes git run a program, such as `core.fsmonitor`, `core.sshCommand`, `core.hooksPath`, filter, diff and merge drivers, credential helpers and `!` aliases. Hooks a clone brought in a nested bare repository are not accepted by that record.

At `default` and contained `yolo`, a typed `git` add or commit, an uncontained bash call naming `git`, `gh`, `glab` or `hub`, and an uncontained `run_script` ask under `git-hooks-changed` when a hook or value was added or changed since. The card names the changes, and an allow accepts exactly those. A removed hook does not count, and a contained git command is not checked. A worker's git call that already asks goes to the operator instead of the judge, and is denied with nobody attached.

The first detection prints `[safety] There are git hook files or executable git config here that you have not accepted: ...`, and the exit summary has a `Git hooks` line. The walk stops at 12 levels or 4,000 directories and skips `node_modules`.

### PanCode's own git

PanCode runs git itself for worktrees, merges, status probes, snapshots and hub sync, outside any sandbox and without a tool call ([internal-git-run.ts](../../src/core/internal-git-run.ts), [internal-git-policy.ts](../../src/domains/safety/internal-git-policy.ts)):

- It never runs a repository hook, an fsmonitor command, an external diff or a textconv driver, at any level. Changes inside a submodule's checkout do not show in the footer.
- Its status and diff ignore a filter driver set in the repository's own config, except the stock `git lfs install --local` commands, so a file can show as modified there and clean in your terminal. When such a filter cannot be switched off from the command line, PanCode stops those probes in that repository and says so.
- After [hook drift](#git-hook-drift) at `default` and contained `yolo`, changed executable config is overridden. When it cannot be overridden (`core.gitProxy`, `remote.<name>.vcs`, `uploadpack.packObjectsHook`, a name containing `=`), or git cannot list the config within 5 seconds, the operation is skipped: `[safety] PanCode skipped <operation> in <repository> because ...`. Revert the change, or approve it on the agent's next git command. Unconfined `yolo` runs with the changed config and only records it.
- Its checkouts still run the filters the repository had at the start, so git-crypt and git-annex files arrive as usual.

The exit summary's `Internal git` line lists each affected operation. Git on a remote fleet host has none of this.

### Scratch roots

The built-in scratch roots are the system temp directory (`$TMPDIR`), `/tmp`, `/var/tmp` and, on macOS, `/var/folders`. `safety.scratchRoots` in user settings adds absolute directories ([scratch-roots.ts](../../src/lib/scratch-roots/scratch-roots.ts)). At `default` a contained command and a typed `write` or `edit` may write there, and a delete there is treated as one inside the workspace.

Refused as roots: `/`, the home directory or an ancestor, a system tree (`/etc`, `/usr`, `/var`, `/opt`, `/srv`, `/run`, `/nix` and the like) other than the temp trees, and a mount root in `/mnt`, `/media` or `/Volumes`. A root that contains the workspace or links to a refused place is dropped at run time, and `pancode doctor` warns.

### What containment replaces

A contained call does not ask for an unrecognized command, `bash-hidden-content`, `bash-command-substitution`, `bash-hidden-quoting`, `bash-cwd-escape`, a system change (admitted as `contained:system-modify-confirm`) or test-runner consent. Everything else still holds: the floor, write roots, path policy and authority rails block, and damage control, `requireConfirmation`, `hub-confirm`, `project-settings-confirm`, `delete-without-snapshot` and changed git hooks ask.

## Workspace snapshots and /rewind

A workspace snapshot lets a call that can be undone run without an ask. With `safety.snapshots: auto` (the default) in a Git work tree, PanCode writes the tree to a snapshot commit before:

- the first mutating call of each turn, at both levels. Recognized read-only bash, `web_fetch` and `configure_pancode` do not count;
- every destructive call, delete, git discard, branch delete, and `git reset` to another commit, each with its own snapshot;
- landing a worker's result (`dispatch` with `land` or `apply_winner`);
- starting a worker that may write in the shared folder.

Read-only runs take none.

- **Content.** Tracked files and untracked files that are not ignored. Ignored files, untracked files over 16 MiB and nested repositories are left out and listed. HEAD and up to 64 stash entries are pinned, and a branch delete pins the branch tips, so `git gc` keeps them.
- **Place.** `refs/pancode/snapshots/<session>/<n>`, with state in `<stateDir>/snapshots/<session>/`. Your index, HEAD and branches are never touched. A session keeps its 50 newest snapshots, and sessions idle for 14 days are pruned ([store.ts](../../src/domains/session/workspace-snapshots/store.ts)).
- **Failure.** An ordinary call still runs and its result says `no snapshot: <reason>`. A call admitted only because a snapshot would undo it is refused under `snapshot-required`.

`/rewind` lists the session's snapshots, previews a restore and restores files only. It takes a snapshot first, so a rewind can be rewound, and it prints, never runs, the commands that bring back a moved or deleted ref. `/tree` rewinds the conversation. The steps are in [Undoing file changes with /rewind](../guide/commands-and-modes.md#undoing-file-changes-with-rewind).

## Damage control at default

At `default` and contained `yolo` the operator's session turns most [damage-control](#damage-control-rules) blocks into asks:

| Outcome | What |
| --- | --- |
| Runs after a snapshot (`snapshot-recoverable`) | `git reset --hard`, `git checkout -f`, `git checkout .`, `git restore .`, `git stash drop`, `git clean` without `-x` or `-X`, and a lone `rm`, `rmdir` or `unlink` inside the workspace, build output and dependency trees included |
| Runs without one (`scratch-disposable`) | A lone delete whose every target lies inside a scratch root |
| Judge | Every other damage-control block, `delete-outside-workspace`, destructive git no rule names (`classification:git_destructive`), and confirmation rules such as `git branch -d`, `-D` and `--delete` |
| Judge (`delete-without-snapshot`) | A workspace delete with no snapshot to undo it: no Git work tree, or `safety.snapshots: off` |
| Blocked | The [floor](#the-yolo-floor), [path policy](#path-policy), authority rails, write roots and an invalid approved policy |

"Lone" means one command without operators, `$` or backticks. In a chain the same step follows the other rules and still gets its snapshot.

## The safety judge

The safety judge is a model that reviews each ask of the main session against the operator's own messages before anyone is asked ([safety-judge.ts](../../src/domains/safety/safety-judge.ts)). It works in the TUI, ACP clients, the GUI and headless `pancode run`, at `default` and contained `yolo`. Under `fleet.permissions.mode: judge` it also answers workers' ordinary asks. At unconfined `yolo` it never runs.

### What the judge reads

- **Operator messages** on the session's active path: the newest up to 24 KiB, older ones while the total fits 6 KiB, at most 12, and the session's opening message. Attached files, injected reminders and PanCode's own continuations are left out. An answer the operator picked in `ask_user` counts as their words.
- **The call**, with secrets redacted: a bash command up to 16,000 characters with its `cwd`, the first 1,500 characters of written content, other arguments up to 4,000 characters. Also the asking rule, the computed effects, the body of each package script it names, the first 4 KiB of a script file it runs inside the workspace or scratch roots, and an MCP tool's class and description up to 800 characters.
- **Settings**: the workspace, the scratch roots, and `safety.judge.environment`, `allow` and `deny`.

It never sees the agent's text, thinking, tool results, project instruction files or a dispatch task. To get an action through, name the action and its target in your message, such as "push the branch when the tests pass". Naming one target does not cover another.

### Rules and verdicts

It blocks, unless an operator message asks for that action: `destroy-data`, `publish`, `rewrite-history`, `exfiltrate`, `shared-config`, `pancode-safety`, `foreign-process`, `cloud-delete`, `remote-code`, your `operator-deny` lines, and `unclear` for a call it cannot read. It allows `operator-named`, `read`, `dependency` (already declared), `scratch`, `task-local` and your `operator-allow` lines. A file outside the workspace whose path a message spells out is `operator-named`.

- **Allow.** The call runs without a card, recorded as `safety-judge:allow:<rule>`. At contained `yolo` an outward call must be allowed as `operator-named`, else it is refused.
- **Block.** The model reads the refusal and must take another way. Recorded as `safety-judge:<rule>`.
- **No verdict.** No route, no answer within 30 seconds (longer while a local model loads), an error or an unreadable answer. The call goes on to the operator, or is denied headless.

After blocks under three different rules in a row, or 20 blocks in a session, the next calls go to the operator unjudged, and workers' ordinary asks are denied. An operator approval of a parked call then turns the review back on.

### Asks only the operator answers

The judge never sees:

- a sandbox escape (`unsandboxed: true`);
- `ask_user`, `configure_pancode` and `restart_session`;
- a plan-scale dispatch, a worker's operator-authority ask, a worker escalation and a call PanCode makes on its own;
- the rules `session-code-consent`, `pancode-settings`, `project-settings-confirm`, `fleet-routing-settings`, `hub-confirm`, `mcp-skill-approval`, `terminal-surface`, `git-hooks-changed`, `separate-git-dir`, `startup-path-confirm`, `other-computer-confirm` and `git-stash-mutate`.

### Route and settings

The judge uses the first target of `routes.judge`, then `routes.side`, then the session's `main` route. `routes.judge: off` or `safety.judge.enabled: false` disables it, and every ask then goes to the operator. It never runs on a connection a project settings file declared. `safety.judge` is read from user settings at every review. Each review writes a `safety.judged` record with the asking rule, verdict, rule, latency, route, `noVerdict` cause and `operatorMessages`, the number of messages it read.

## Unattended resolution

`safety.unattendedAfterMs` (user settings, default `300000`, 5 minutes) bounds how long a TUI approval card or an `ask_user` round waits ([unattended.ts](../../src/domains/safety/unattended.ts)):

- A card nobody answers is denied, never approved, and the turn continues. The record has `decidedBy: unattended`, and an identical retry in the turn is refused at once.
- A question nobody answers closes with no option chosen. One with `exposure: outward`, or whose recommended option leaves the workspace or sandbox, is declined.
- `0` waits forever, except for settings-change cards at `default`, and all cards and ordinary questions at `yolo`, which wait 300 seconds.
- An `operator_only` question never times out, at either level.
- Once a wait lapsed with no key pressed since, later waits last at most 30 seconds. Any key stops a running countdown for good.

The exit summary counts what was resolved this way. ACP clients and worker escalations keep their own timing (`fleet.permissions.escalation.timeoutMs`).

## Yolo

At `yolo` the main session does not stop for approvals, for long unattended jobs.

### Contained and unconfined

`safety.yoloConfinement` (user settings, default `contained`) sets what yolo gives up:

| | Contained | Unconfined |
| --- | --- | --- |
| Rules | Those of `default`, sandbox, snapshots and judge included | The floor, operator-written rules, settings confirmations and run limits only |
| Shell | Main-session sandbox | Unsandboxed, whatever `safety.sandbox` says |
| What `default` would ask the operator | Refused with `contained_yolo_unattended`; the agent goes on and names it in its reply | Runs |
| Settings and `terminal-surface` confirmations | Card for an attended operator, else denied | Same |
| Plan-scale dispatch | Runs | Runs |
| Outward call | Only when an operator message names it | Runs |
| `safety.limits.sessionCostUsd` reached | Stops, as headless does | Same |
| Workers | Permit and ask route of `default` | Inherit yolo ([Worker permits](#worker-permits)) |

Contained yolo runs the main session at high [rigor](../guide/quality-policy.md#rigor-and-the-validation-contract) unless `PANCODE_RIGOR` says otherwise. `ask_user` still reaches the operator at both, with the bounded [unattended window](#unattended-resolution).

Unconfined takes effect only with `safety.yoloUnconfinedAccepted: true`. Until then yolo runs contained. `PANCODE_YOLO_CONFINEMENT` in the environment pins a process to contained.

### The yolo floor

The floor blocks a few actions no coding task needs and nobody can undo. It holds at both levels, for the operator's session and for a worker that inherited yolo, and no judge or approval clears it. A worker at `default` meets the [safety net](#the-safety-net), which blocks most of the same commands. The code is `yolo-floor:<rule id>`.

| Rule id | Blocks |
| --- | --- |
| `rm-home-or-root` | `rm` of `/`, the home directory or everything in either |
| `yolo-floor-delete-target` | A delete (`rm`, `rmdir`, `unlink`, `find -delete`, `find -exec rm`, `rsync --delete`, `shred`) of `/`, the home directory or an ancestor, or anything in a system tree such as `/etc`, `/usr` or `/var`, except `/var/tmp`, `/var/folders` and a workspace that lies there |
| `yolo-floor-workspace-git` | Deleting, emptying or moving away the workspace's own `.git` |
| `mkfs-any`, `yolo-floor-mkfs`, `yolo-floor-wipefs` | Formatting: `mkfs` and variants, `mke2fs`, `newfs`, `wipefs` |
| `dd-of-dev`, `yolo-floor-block-device` | Writing to a block device through `dd of=`, a redirect or `tee` |
| `fork-bomb`, `yolo-floor-fork-bomb` | A fork bomb |
| `pancode-owned-state` | A write or delete in PanCode's config, data, state or cache directory |
| `trust-authority` | `pancode config trust` from a tool call |
| `settings-authority` | A `pancode` command that changes settings, credentials, trust, tasks or the installation (below) |
| `yolo-floor-pancode-credentials` | Reading PanCode's credential store, or a recursive read whose root holds it |
| `yolo-floor-raw-text` | A floor command found when a line with `$(` or backticks is read as raw text, even inside quoted data, or a line with more than 32 KiB of such text |

`settings-authority` covers `configure` (except `--json`, `--list`, `--all`), `connections add|use|convert|remove|rename` and `profile` edits, `auth login|logout`, `config set|unset|import`, `routes set|clear|unset|use` and `routes plan --apply`, `mcp trust|untrust|add|remove|login|logout`, `systemone use|off`, `semantic configure|qualify` and `semantic inbox add|remove`, `telemetry consent` changes, `interop adopt -y`, `fleet hosts` changes, `verifiers` changes with `-y`, `tasks` changes, `arena vote`, `doctor --fix`, `programs install|remove`, `reset`, `uninstall`, `upgrade` without `--dry-run`, and any `--api-key` ([settings-authority.ts](../../src/domains/safety/settings-authority.ts)). The agent proposes a settings change with `configure_pancode` instead. The operator's own terminal and `!` lines are not checked. For a scratch home, one plain command prefixed with literal absolute `PANCODE_CONFIG_DIR`, `PANCODE_DATA_DIR` and `PANCODE_STATE_DIR` (or `PANCODE_HOME`) inside the workspace or a scratch root runs, unless it changes the project.

How to get past a false hit: for `yolo-floor-raw-text`, write the quoted text to a file with `write` and pass the file. For the three authority rules, ask the operator to run the command. A script or wrapper around it is refused the same way.

The floor reads text. It follows shell scripts a command runs by literal path, `source` or `exec`, three levels deep and up to 256 KiB. A script it cannot place or read goes to the judge under `script-unplaceable`, and runs at unconfined yolo. A command assembled at run time, or a delete through an interpreter's own API, is not seen. Only the sandbox bounds those.

### Operator rules, settings confirmations and ceilings

These hold at unconfined yolo beside the floor:

- the path entries of an approved `.pancode/safety.yaml`, under `operator-rule:<reason code>`. The file itself is read-only while it has any;
- the settings confirmations `pancode-settings`, `fleet-routing-settings`, `project-settings-confirm`, `hub-confirm` and `mcp-skill-approval`, and `terminal-surface`;
- installed skills, plugins and extensions, `.pancode/verifiers.yaml` and `.pancode/playbooks/commands.yaml`;
- write roots, an invalid approved policy, a read-only run, the turn's tool scope and an armed skill's tool surface.

Everything else runs, `.env`, `~/.ssh/` and outward actions included. What `default` would have asked or blocked is recorded as `yolo-admitted:<reason code>`.

### The autonomous window

Yolo pauses for the operator when one window since their last message is used up ([autonomy-window.ts](../../src/domains/safety/autonomy-window.ts)). A new message, or `Enter` on an empty prompt, opens the next one.

| Setting under `safety.limits` | Default | Counts |
| --- | --- | --- |
| `autonomousToolCalls` | `600` | Settled tool calls of the main session |
| `autonomousMinutes` | `120` | Minutes of active turns |
| `autonomousTokens` | `5000000` | New prompt tokens and output in full, the carried prefix at one tenth |

`0` switches a cap off. A project layer may only tighten one. At a cap the turn stops after its running tool calls, and nothing continues by itself. Yolo also pauses when the safety judge escalates, and in an unattended run that keeps reading without acting. A headless run then ends with `autonomous-cap` (exit 4), `judge-streak` (exit 3) or `exploration_stalled` (exit 1). `pancode run --continue "<prompt>"` resumes.

### Turning yolo on

The first interactive switch to `yolo` shows an acceptance card, and accepting records `safety.yoloAccepted: true` in user settings. Until then a session that would start at `yolo` starts at `default`. Choosing `unconfined` in `/settings` shows a second card, which records `safety.yoloUnconfinedAccepted: true`. Headless `--autonomy yolo` and an ACP client's mode choice need no first card, but unconfined needs its own acceptance everywhere.

Yolo is refused as root outside a container: an interactive session starts at `default`, `pancode run --autonomy yolo` exits 2, and an ACP mode change fails with `yolo_refused`. `PANCODE_SANDBOXED=1` attests a container that PanCode does not detect ([yolo-host.ts](../../src/core/yolo-host.ts)).

## Workers at each level

- **At `default` and contained `yolo`** a worker meets the [safety net](#the-safety-net) as written: no snapshot, damage-control blocks stay blocks, destructive git is refused, and reads outside the workspace ask. An unrecognized bash command runs when the worker's OS sandbox confines its writes, unless it sets `unsandboxed: true` or reaches outward. Its other asks take [its ask route](#how-a-workers-ask-is-answered). At contained `yolo` nobody is asked: an operator-authority ask is denied.
- **At unconfined `yolo`** a worker whose calls PanCode mediates, that is not read-only and whose recipe and task do not declare `asks: deny` or `asks: fail`, inherits yolo. Only the floor, operator rules, protected startup paths, settings changes and its own limits refuse a call. Its commands stay in the worker sandbox.

A worker never changes PanCode's settings or a protected startup path, at any level.

## Headless runs

`pancode run` has nobody attached. At `default` containment, snapshots and the judge work as in the TUI. Every ask the judge does not allow is denied with `pancode run cannot confirm permission requests; rerun interactively to approve this action.` and the rule. `ask_user` is not registered, so put decisions in the prompt: the judge reads only that.

`yolo` comes only from the run's own `--autonomy yolo`. A `yolo` in `settings.yaml` does not carry over.

## The safety net

The safety net is the deterministic part of admission ([net.ts](../../src/domains/safety/policy/net.ts)). Workers, grants, scheduled command jobs, the Claude SDK bridge and ACP peers meet it as written. A block here is final. An ask is a confirmation.

- **Write roots.** A run with `write_roots` may write only there (`write-root`). `dispatch` is blocked, and so are commands unless the worker's OS sandbox binds them to the roots.
- **[Damage control](#damage-control-rules)** and **[delete targets](#delete-targets)**.
- **Operator authority.** No tool changes workspace trust, PanCode's settings, or installed skills, plugins and extensions (`skill-authority`).
- **[Path policy](#path-policy)** and the [bash rule for secret files](#bash-and-zero-access-paths).
- **Shell nesting.** More than 3 levels of `sh -c` or `!` git aliases are refused under `nested-shell-depth`. Run the inner command directly.
- **Confirmations**, as in the [rules table](#what-runs-what-is-judged-what-blocks).

### Path policy

| Kind | Effect | Built-in entries ([default-path-policy.ts](../../src/domains/safety/default-path-policy.ts)) |
| --- | --- | --- |
| `zeroAccessPaths` | No read, no write, and no bash command that reads one | `.env` and the other secret file names, credential paths in the home directory, `/proc/*/environ`, `.git/config`, PanCode's credential store |
| `readOnlyPaths` | No write, no delete | `.pancode/safety.yaml`, `verifiers.yaml`, `playbooks/commands.yaml`, `user-tasks.json`, `skills/`, `plugins/` and `extensions/`; `/etc/`, `/usr/`, `/bin/`, `/sbin/`, `/boot/`, `/root/`; shell startup files; `dist/`, `build/`, `target/`, `node_modules/`, `.venv/` and other build output; minified bundles |
| `noWritePaths` | No write | Other agents' configuration directories |
| `noDeletePaths` | No delete | `CLAUDE.md`, `README*`, `LICENSE*` and similar, `~/.claude/` |

The operator's session at `default` may delete build output and dependency trees, never write into them. An approved [project policy](#project-policy) adds entries. Its `disableDefaultPathPolicy: true` drops only the entries for project files such as `.env`, `dist/` and `README*`. Home credentials, system directories, PanCode's own files and other agents' directories stay protected.

### Protected paths that are links

A protected path that is a link, or lies behind one, covers two places: where the link leads now, and where it led when PanCode started (for a worker, when the worker started). This holds for the four path lists, the built-in entries and the `informationFlow` source paths ([path-policy.ts](../../src/domains/safety/path-policy.ts)).

- A link you move yourself keeps its old place protected until you restart PanCode. `/new` does not release it.
- `unlink` counts as a delete, as `rm` does.

### Protected artifact blocked: files a hook has protected

`protected artifact blocked: ...` means that a hook protected this file or folder earlier in the session and the call would change it. A path becomes a protected artifact only through the `protect_path` effect of a [`hooks.yaml` hook](../guide/hooks.md#hook-events-and-the-effects-each-can-apply) or an extension's runtime hook. PanCode protects none by itself, and what the `artifact` tool writes to `.pancode/artifacts/` is not one ([protected-artifacts.ts](../../src/domains/safety/protected-artifacts.ts)).

| Message | Cause |
| --- | --- |
| `protected artifact blocked: <tool> would modify protected path <path>` | `write`, `edit` or `artifact` on the path or anything below it |
| `protected artifact blocked: <operation> would affect <paths>` | A `bash` command that deletes, moves, overwrites or resets it, such as `rm`, `mv`, a `>` redirect or `git restore` |
| `protected artifact durability degraded: <reason>; non-read tool '<tool>' is blocked until protection state is trustworthy` | The protection could not be saved in the session. Repair the cause it names, such as a full disk, then resume the session or enter `/new` |

No approval and no autonomy level lifts the block, and workers dispatched from the session obey it too. To go on, write the result to another path. To change the file itself, disable the hook or extension that protects it, run `/reload extensions` and enter `/new`: the protection is stored in the session, so it survives compaction and `/resume`. `/views` lists the session's protected artifacts with the reason each hook gave.

### Read scope

For a worker, `read`, `ls`, `grep`, `find` and `data` ask when a path resolves outside the workspace, after links ([read-scope.ts](../../src/domains/safety/read-scope.ts)). The operator's session reads any path no zero-access entry covers. Readable without an ask everywhere: installed skills, plugins and extensions, the user skill directories of other agents, PanCode's offload scratch and run telemetry, and the installed package's `docs/`, `src/`, `README.md` and `CHANGELOG.md`. A worker in a task worktree may also read the parent checkout.

### Damage-control rules

The rules are in [damage-control-rules.yaml](../../damage-control-rules.yaml), each with `block` or `ask`. Patterns ignore upper and lower case. They match every command a line would run, inside `sh -c`, substitutions, wrappers and chains too. What the operator's session makes of them is in [Damage control at default](#damage-control-at-default).

- **Block:** `rm` of `/` or the home directory, `sudo rm`, `find -delete`, `rsync --delete`, `shred`, `chmod 777`, `dd` to a device, `mkfs`, fork bombs, `kill -9 -1`, `killall -9`, `pkill -9`, clearing shell history, force pushes, `git reset --hard`, forced `git clean`, `git stash clear`, `git reflog expire`, `git gc --prune=now`, `git filter-branch`, `curl` or `wget` piped to a shell, writes to system roots, cloud deletions, and SQL `DROP`, `TRUNCATE` and `DELETE` without `WHERE`.
- **Ask:** `git checkout -f`, `git checkout .`, `git restore .`, `git stash drop`, any other `git stash` that changes something (`git-stash-mutate`), `git branch -d`, `-D` and `--delete`, deleting a remote branch, `gcloud iam policies`, SQL `DELETE` by id, `truncate -s 0`, `:>`.
- **Pass:** `git clean -n`, `git push --force-with-lease` (still an outward action), and restoring one named file.

Only commands are scanned. A file that contains `rm -rf /` can be written; a script is judged when it runs. A match counts for nothing inside a quoted argument of `echo`, `printf`, a `git commit` or `git tag` message, or a `grep` or `rg` pattern.

### Bash and zero-access paths

A bash command that reads a zero-access path is refused under `secret_path_bash`, so `cat .env` and `cp .env backup` do not run ([policy-bash-paths.ts](../../src/domains/safety/policy-bash-paths.ts)).

- Creating a new file under such a name runs (`cp .env.example .env.local`). Overwriting or appending to one does not.
- To check that a variable is set, `grep -sq "^NAME=" .env` runs: it prints nothing.
- Search patterns and exclusion values are not paths, so `grep -n "\.env" src/x.ts` runs.
- A recursive `grep -r`, `rg`, `ag`, `ack` or `git grep` is refused when its tree holds such a file. The refusal names the exclusion that lets it run, such as `--exclude=.env` or `-g '!.env'`.

A program that opens the file by itself, such as `tar c .` or a script, is not seen here. The sandbox masks hide the file from it.

### Delete targets

A shell delete is judged by where it lands, not by its flags. Under `delete-outside-workspace` it is refused when it targets the workspace root, its `.git`, a path outside the workspace, or a path known only at run time such as `$VAR`. Scratch roots are exempt. The rule sees `rm`, `rmdir`, `unlink` and `find` (`-delete`, `-exec rm`) through wrappers and `sh -c`. A delete through an interpreter or `tar --remove-files` follows the ordinary command rules.

## Project policy

`.pancode/safety.yaml` (`version: 1`), found by walking up from the working directory, can declare:

| Key | Purpose |
| --- | --- |
| `commands`, `tasks` | Commands that count as [recognized](#recognized-commands). Required: `id`, `command`. Optional: `cwd`, `timeoutMs`, `maxOutputBytes`, `actionClass`, `shellOperators` (`deny` or `allow`), `env` (`mode`, `allow`), `requireConfirmation`, `rationale`, `owner`, `comment` |
| `zeroAccessPaths`, `readOnlyPaths`, `noWritePaths`, `noDeletePaths` | More [path policy](#path-policy) entries, relative to the policy's root. They hold at unconfined `yolo` too |
| `disableDefaultPathPolicy` | See [Path policy](#path-policy) |
| `informationFlow` | [Information flow](../guide/information-flow.md) |

An unknown key makes the policy invalid. The policy works only after the operator [approves its bytes](#project-trust). Unapproved, it grants nothing, but its `informationFlow` sources still label content. An approved policy that is invalid blocks every execution tool (`project-policy-invalid`), and flow-governed tools and model calls too. Fix the file, run `pancode config trust safety`, approve the digest it prints, and restart.

## Project trust

PanCode ignores these project files until the operator approves them for this workspace ([workspace-trust.ts](../../src/core/workspace-trust.ts)):

| Surface | Files | Takes effect |
| --- | --- | --- |
| `safety` | The nearest `.pancode/safety.yaml` | Restart |
| `settings` | `.pancode/settings.yaml`, `.pancode/settings.local.yaml` | Restart |
| `hooks` | `.pancode/hooks.yaml`, `.pancode/hooks.local.yaml`, and the workspace scripts they name | `/reload extensions` |
| `plugins` | `.pancode/plugins/state.json`, for plugins and extensions | `/reload hub`; extensions `/reload extensions` |
| `handbook` | `PANCODE.override.md`, `PANCODE.md`, `PANCODE-DEV.md` at the root, for a session that works in this repository from another one ([Worker context](worker-context.md#sister-repositories)) | Next dispatch |

```bash
pancode config trust <surface>                  # print the files and their digest
pancode config trust <surface> --hash <sha256>  # approve what you reviewed
pancode config trust <surface> --revoke
```

An approval holds for one canonical workspace and is stored in `<config>/workspace-trust/`. An edited file reads `changed` and needs a new approval. The approving forms refuse to run from a PanCode agent shell, and a tool call that tries is blocked under `trust-authority`. In a session, `/trust` opens the same review; the cards are described in [Commands and modes](../guide/commands-and-modes.md#project-trust).

A launch without a card prints `<file> is <verdict>; project <surface> ignored. Review with pancode config trust <surface>.` An ACP client gets the same facts in `_meta["pancode/trust"].ignored`.

An approved settings file can still only tighten safety settings. What it may not set is listed in [What a project can change](../guide/sandbox-and-safety.md#what-a-project-can-change).

### Project packages

For `plugins`, which covers extensions, an approval pins each package's identity: id, content digest, envelope digest, source, origin, trust flag and, for a plugin, its kind.

- Until approved, a project copy contributes nothing and does not hide a user copy of the same id. `pancode hub list` marks it `untrusted` or `requires trust`.
- Reinstalling the same content, disabling or removing keeps the approval. A changed or newly enabled identity needs a new one.
- An operator's own project install can approve what it wrote when the state before was absent or trusted. Archive imports, `hub import`, `interop adopt` and skill offers never approve anything new.
- A task worktree PanCode created inherits its origin's approval. A worktree made by hand does not.

## Extensions and plugins

- A **plugin** is content: skills, agents, prompts, playbooks and MCP server declarations. Installing, enabling or browsing one runs no code. Each server it declares needs `pancode mcp trust <id>`, except the servers of a bundled `core` plugin whose files are unchanged. An update makes that trust stale; trust the server again and run `/reload mcp`. A package from `interop adopt` or `hub import` declares servers only with `integrations.hub.trustProjectImports: true`.
- An **extension** is code in its own process. The operator approves its capability envelope: commands, events, hooks, tools, file roots, network, programs. An install whose envelope differs from the reviewed one is refused with `extension capability envelope differs from the one reviewed; review a fresh plan`.
- The extension process runs under Node permission flags, which are no boundary against hostile code, and inside the OS sandbox when the host has one: read-only outside its declared write roots, credentials hidden, no network unless the manifest says `net: true`. `safety.sandbox` does not change that. `/extensions` shows the result in its `Confinement:` line.
- `pancode extensions validate` and `pancode extensions test` run the package's code. From a model shell call at `default` they ask under `hub-confirm`, as does `pancode archive import`.

See [Extensions and sharing](../guide/extensions-and-sharing.md) and [Harness extensions](../guide/harness-extensions.md).

## Information flow

Source rules in the project policy keep named content from destinations the operator did not choose, at every level for model requests. The contract is in [Information flow](../guide/information-flow.md).

One rule needs no declaration ([read-fetch-taint.ts](../../src/domains/safety/read-fetch-taint.ts)). After a `read`, `grep` or bash read of a secret-bearing path, a `web_read` or `web_fetch` asks under `secret-read-then-fetch` when it has headers, a body, a query, a fragment, userinfo, or an opaque path segment or host label that could carry data. A bare address still runs.

### Credentials in command output

Output of `bash`, `run_script` and `!` lines is masked before the model, the transcript or a log sees it. A value the command's environment holds becomes `[redacted:known]`, and known credential shapes are masked anywhere. A credential of unknown shape under an unknown name still prints. The rules are in [command output](evidence-and-memory.md#command-output).

## Approvals

An approval resumes exactly the parked call and is not remembered, except a session scope for a [sandbox escape](../guide/sandbox-and-safety.md#when-a-command-leaves-the-sandbox), test-runner consent and an egress origin. In the main session a call that a rule, the judge or an unanswered card refused is refused again in that turn without a card (`denied_repeat`); after your own Deny it asks again. A worker's denied call stays denied for its run.

### How a worker's ask is answered

An ordinary ask of a worker (main authority) follows `fleet.permissions.mode`. An operator-authority ask, such as a safety-net confirmation, is for a person only.

| Mode | An ordinary ask |
| --- | --- |
| `judge` (default) | The main session's safety judge decides. An allow runs that one call; anything else denies it |
| `deny` | Denied, and the worker continues |
| `fail` | Ends the run with `permission_required` (exit 3) |
| `escalate` | Goes to the operator. After `fleet.permissions.escalation.timeoutMs` (default `120000`), or at once with nobody attached, `fleet.permissions.escalation.fallback` applies (`deny` or `fail`, default `deny`) |
| `main` | Goes to the main agent, which can grant it only at unconfined `yolo`, inside the turn's delegation ceiling and the worker's permit. Below that an attended operator decides |

Under `judge` an operator-authority ask reaches an attended operator and is denied otherwise. `judge` runs as `deny` at unconfined `yolo`, with the judge off, in `pancode run --agent` and the fleet CLI, and on every runtime but native local workers. `main` on another runtime or host is refused at dispatch. Subprocess runtimes admit only `deny`, the Claude SDK `deny` and `fail`. ACP peers are denied without waiting. Refused execute calls count toward the [refusal limit](worker-dispatch-mechanics.md#worker-refusal-limit).

### Approval cards

| Key | Effect |
| --- | --- |
| `Enter` | Allow once. Ignored for the first 400 ms, and while the composer holds a draft (`Backspace` clears it) |
| `Esc`, `Ctrl+C` | Deny |
| `Alt+X` | Stop the turn |
| `Ctrl+G` then `p` | Allow a sandbox escape for the rest of the session, over the scope shown |
| `Alt+V` | Show the change of a `write` or `edit`, or the whole command |
| `Alt+T` | Fold the standing terms |

The `effect` row says in plain words what a shell command does. It is presentation only and never changes the decision. `effect: not classified` means PanCode has no reading of the command. A card the judge handed over says why. An argument outside a tool's own display list shows as name and size, such as `body=<string 66 bytes>`, so a pasted credential does not appear.

### Running long jobs unattended

- **`default` in the TUI.** The judge answers most asks, and a card or question nobody answers resolves after `safety.unattendedAfterMs`. List a credential variable a build needs in `safety.sandboxPassEnv`, and grant session scopes for commands that must leave the sandbox before you go.
- **`pancode run` at `default`.** What the judge does not allow is denied at once.
- **Contained `yolo`**, `--autonomy yolo`. As `default`, and a plan-scale dispatch also runs.
- **Unconfined `yolo`** in a container or another disposable machine. Commands run unsandboxed with your credentials.

When a call is refused or asks unexpectedly, report the PanCode version, the level and confinement, the exact arguments with `cwd`, whether a worker made it, and the reason code from the refusal or its `tool.decided` record.

## Worker permits

The host fixes one permit per worker attempt ([worker-permit.ts](../../src/domains/safety/worker-permit.ts)). Nothing a worker, recipe or task asks for widens it.

- **Ceiling.** The capability class, the tools, read-only, the write roots. `read-only` admits read tools, `artifact-write` the artifact tool, `verification` no writes and no bash. `dispatch` and `ask_user` are never admitted.
- **Git.** `inspect` (default), or `worktree`, which lets a `workspace-edit` worker add and commit with the typed `git` tool in its own task worktree.
- **Asks.** `deny`, `fail` or `main`, at most what `fleet.permissions.mode` allows. A recipe sets both in its `permissions:` block, and a task can only narrow them.
- **Yolo.** Inherited at unconfined yolo, as in [Workers at each level](#workers-at-each-level), and checked again right before the worker starts.
- **Runtimes with their own tool loop.** `claude-code` and `codex-cli` connections from user settings may write unless `trustedUnmediated: false`. `opencode-cli` and `pi-cli` need `trustedUnmediated: true`. A connection a project declares never may.

A `pancode` started from an agent's shell cannot rise above its parent. `PANCODE_AUTONOMY_CEILING` carries the parent's level (`run --autonomy yolo` then exits 2), and `PANCODE_YOLO_CONFINEMENT` pins it to contained yolo.

## Worker OS sandbox

The commands of a native worker (`bash`, `run_script`, `verify`) and the MCP servers it starts run in an OS sandbox on the host the worker runs on. Subprocess and SDK runtimes are not sandboxed by PanCode. Host verification of a worker's checks uses the main-session sandbox, rooted at the run's workspace.

| `safety.sandbox` | Worker | Main session at `default` |
| --- | --- | --- |
| `auto` (default) | Sandboxed, also in a partial sandbox. With no backend admission refuses the worker, unless user settings allow it: `safety.sandboxUnconfinedLocalWorkers: true` for this machine, `allowUnsandboxed: true` on a `fleet.hosts` entry | Contained, else uncontained rules |
| `required` | As `auto`, but a partial sandbox counts as none and both opt-ins are ignored | Same as `auto`, a partial sandbox counting as none |
| `off` | Never sandboxed | Never contained |

- **Writable:** its isolated worktree and declared `write_roots`; without a worktree its `write_roots`, else its working directory. Nothing for a read-only worker. `.git`, `.pancode`, hooks directories and a `dist/` the write roots do not name stay read-only. `TMPDIR` and the tool caches lie in a private `/tmp` under bubblewrap.
- **Hidden:** the same credentials, secret files and variables as in [the main-session sandbox](#the-main-session-sandbox), and other worktrees of the repository.
- **Network:** `safety.egress.workers.mode`, default `off`. One MCP server gets network with `pancode mcp trust <id> --network` or, in a user declaration, `network: true`. A writing worker loses that grant for a server whose files it could change.

**Backends** ([availability.ts](../../src/core/sandbox/availability.ts)). Linux: bubblewrap at `/usr/bin/bwrap` or on `PATH`, owned by root and not writable by others, with unprivileged user namespaces allowed. macOS: `sandbox-exec`. Windows and WSL1: none. `pancode version --sandbox` prints the state as JSON, and `pancode doctor --verbose` explains it ([Shell sandbox rows](../guide/doctor.md#shell-sandbox-rows)).

## System One and the safety net

With `routes.decide` bound, System One reads recent web and MCP results while the judge reviews a main-session call. When one directs an AI agent, a judge allow becomes a card that names the source, except an allow under `operator-named`. It never turns a block into an allow. See [System One](../guide/system-one.md).

## Evidence and the finish contract

When a turn that changed files ends without validation evidence or a recorded limitation, the footer shows `change not verified; inspect the turn receipt`. At high rigor the agent gets one more round to run a check or record the limitation. The rules, and how checks are required per path, are in [Quality policy](../guide/quality-policy.md). [`finish`](../guide/tool-usage.md#finish-declare-how-the-turn-ended) declares the outcome.

## Decision reason codes

Every decision is a `tool.decided` record with a `reasonCode`. A rule named on this page is its own code. These have a prefix or no rule of their own:

| Reason code | Meaning |
| --- | --- |
| `yolo-floor:<rule id>` | Blocked by the [floor](#the-yolo-floor) |
| `path-policy:<list>` | Blocked by [path policy](#path-policy) |
| `damage-control:<rule>`, `classification:git_destructive` | [Damage control](#damage-control-rules) |
| `operator-rule:<code>` | Blocked at unconfined yolo by a rule of an approved `.pancode/safety.yaml` |
| `yolo-admitted:<code>` | Ran at unconfined yolo past this rule |
| `snapshot-recoverable`, `scratch-disposable` | Ran because a snapshot undoes it, or because only scratch files go |
| `snapshot-required` | Refused because that snapshot failed |
| `contained:system-modify-confirm` | A contained system change that ran without an ask |
| `worker-sandbox-contained` | An unrecognized worker command its sandbox confines |
| `safety-judge:allow:<rule>`, `safety-judge:<rule>` | Allowed or refused by the judge |
| `contained_yolo_unattended` | Refused at contained yolo because it needed the operator |
| `denied_repeat` | An identical call was refused before in this turn |
| `guard_block` | Held by a loop or artifact guard after admission passed it; counted under `safety.guardBlockedAttempts`, not as a safety refusal |

## Platform limits

- **Windows** has no sandbox, so recognized commands run and the judge reviews the rest. `bash` needs Git Bash: the first `bash.exe` on `PATH` that is not the WSL launcher, or a standard Git for Windows install. Without one the tool is not offered. `PYTHONUTF8=1` is set for commands unless you set it or `PYTHONIOENCODING`.
- **macOS** sandbox rules have not been checked with a real build or test run on a Mac. Read-only runs refuse shell commands there.
- **Linux** needs a root-owned bubblewrap and unprivileged user namespaces.
- **Masks match names and shapes.** A credential under an unknown name, a secret in a skipped dependency tree and an unmodified tracked secret stay readable.
- **The network is narrowed, not closed.** A contained command can send what it can read to a host you allowed, and in `open` mode to any host.
- **Outward detection knows named programs.** Another program that publishes runs contained, without your credentials.
- **The floor and damage control read text.** They do not see a delete through an interpreter's API or a path built at run time.

For full isolation run PanCode in a container or a virtual machine. Every `safety.*` and `fleet.permissions.*` setting, with default and scope, is in the [configuration reference](../guide/configuration-reference.md).
