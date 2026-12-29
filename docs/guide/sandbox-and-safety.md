# Sandbox and Safety

How to work with PanCode's sandbox and its asks: what a command may do, how one leaves the sandbox, and which settings make it stricter or looser. The exact rules and reason codes are in the [safety model](../architecture/safety-model.md).

## Quick start

1. Run `pancode doctor --verbose` and read the `shell sandbox` row. `OK` means shell commands run in an OS sandbox here: bubblewrap on Linux and WSL2, `sandbox-exec` on macOS. `WARN` names what is missing ([Shell sandbox rows](doctor.md#shell-sandbox-rows)). `pancode version --sandbox` prints the state as JSON.
2. Work at the `default` autonomy level. [Choosing an autonomy level](commands-and-modes.md#choosing-an-autonomy-level) compares it with `yolo`.
3. Name every action that reaches beyond the project in your request, such as "push the branch when the tests pass". The [safety judge](../architecture/safety-model.md#the-safety-judge) decides from your words.
4. When a change goes wrong, run [`/rewind`](commands-and-modes.md#undoing-file-changes-with-rewind).

## What a sandboxed command can write, read and reach

At `default` and contained `yolo`, the main session's `bash`, `run_script` and command-running `verify` calls run in the sandbox:

- **Write:** the workspace, the temp directories, `safety.scratchRoots`, a private tool cache and the repository's git directories. Git hooks and config, `.pancode`, and startup files such as `.vscode`, `.envrc` and `.husky` stay read-only.
- **Read:** everything except credentials, browser profiles, shell histories, other agents' logins, and secret files such as `.env`. `safety.homeReads` can hide the whole home directory.
- **Environment:** variables that hold credentials are removed. `safety.sandboxPassEnv` keeps the ones you name.
- **Network:** only through PanCode's [egress proxy](#shell-network).
- **Unix sockets:** creating one fails with `Operation not permitted`, so Docker, local database clients, tmux, X11 and the `tsx` CLI need `unsandboxed: true` or `safety.sandboxUnixSockets`.

The full lists are in [The main-session sandbox](../architecture/safety-model.md#the-main-session-sandbox).

Recognized credentials are also masked in JSON output, ACP frames, and session exports.

## When a command leaves the sandbox

A command leaves the sandbox in two ways.

**Outward commands** need credentials the sandbox hides, so PanCode runs them outside it after the safety judge: `git push`, code-host, cloud and `ssh` clients, batch schedulers, publishing, and `curl` or `wget` writes. The list is in [When a call is contained](../architecture/safety-model.md#when-a-call-is-contained). A script that calls such a client itself stays in the sandbox and fails, so run the client directly in the command ([Scheduler clients](hpc-clusters.md#scheduler-clients)).

**A rerun with `unsandboxed: true`** is for a command the sandbox broke. It needs `unsandboxed_reason`, which the approval card shows as `agent says`. Only you approve it, on the card. The safety judge never sees it, and your messages do not approve it. Where no card can be shown (contained `yolo`, `pancode run`) it is refused, unless a [session approval](#approve-an-unsandboxed-rerun-for-the-whole-session) covers it.

### Approve an unsandboxed rerun for the whole session

A card for an `unsandboxed: true` call can also offer an approval for the rest of the session: `Ctrl+G` then `p` in the terminal, `Allow for this session: <scope>` in an ACP client. At contained `yolo` PanCode adds the same option to an `ask_user` question that names leaving the sandbox ([escape-scope.ts](../../src/domains/safety/escape-scope.ts)).

- **Scope:** the exact script files the call runs (path and SHA-256), its working directory and its environment assignments. The same call then runs without a card. An edited script, another directory or other values ask again.
- **Offered only** when every step of the command runs a script file inside the workspace or a scratch root, of at most 16 MiB, with no redirect into a file, and leaving the sandbox is the only reason to ask. For any other command the approval covers one call.
- **Lifetime:** the session, a resumed one included.

## How each level treats an escaping command

| Level | Outward command | `unsandboxed: true` |
| --- | --- | --- |
| `default` | The judge allows or refuses it. With no verdict you get a card | Card |
| `default`, headless `pancode run` | The judge decides from the prompt. With no verdict it is denied | Denied, unless a session approval covers it |
| contained `yolo` | Runs only when the judge finds it named in your own message, else refused | Refused, unless a session approval covers it |
| unconfined `yolo` | Runs with your credentials | Runs |

A card nobody answers within `safety.unattendedAfterMs` (default `300000`, 5 minutes) is denied and the turn goes on ([Unattended resolution](../architecture/safety-model.md#unattended-resolution)).

## Make the sandbox stricter or looser

All of these are user settings; every value and default is in the [configuration reference](configuration-reference.md).

| Setting | Use it to |
| --- | --- |
| `safety.sandbox` | `auto` (default) sandboxes when the host can. `required` also counts a partial sandbox as none and refuses workers without a full one; the main session then runs uncontained under the approval rules. `off` never sandboxes, so more commands ask |
| `safety.scratchRoots` | Let commands and the file tools write in more directories, such as `/scratch/$USER` written out |
| `safety.sandboxPassEnv` | Keep named credential variables in the sandbox |
| `safety.sandboxUnixSockets` | `block` (default), `owned` or `allow` |
| `safety.egress` | Open or close the [network](#shell-network) |
| `safety.homeReads.main`, `.workers` | `listed` hides the home directory, and the Windows drives on WSL2. Shown back read-only are `safety.homeReads.roots` and `safety.homeReads.toolchains`. Without `~/.gitconfig` in `roots`, git has no identity there. A workspace or root that contains the whole home is refused |
| `safety.liveCheckConnections` | Let the main session's commands read the login file of a named `copilot-sdk` connection |
| `safety.confine` | Put [host-launched integrations](#what-the-sandbox-does-not-cover) in the sandbox |
| `safety.workerIsolation` | `process` keeps the provider credential on the host and out of the worker. It needs bubblewrap with the seccomp baseline and refuses SDK, CLI, ACP and SSH workers. Default `children` |
| `safety.sandboxCacheMaxGiB` | Cap the tool cache (default `4`, `0` for no cap). It is trimmed once a day at startup and by `pancode doctor --fix` |
| `safety.resources` | Cap memory, processes and CPU per command on Linux |
| `safety.judge` | Give the judge facts and rules ([Telling the safety judge about your environment](commands-and-modes.md#telling-the-safety-judge-about-your-environment)) |

## What a project can change

A project's `.pancode/` files do nothing until you approve them with `/trust` or `pancode config trust <surface>` ([Project trust](../architecture/safety-model.md#project-trust)). An approved settings file can then only make PanCode stricter than your user settings. A value it may not set is ignored and reported as a settings issue ([settings-project-rules.ts](../../src/core/settings-project-rules.ts)).

| A project may | Settings |
| --- | --- |
| Only tighten your value, never switch a limit off | `safety.autonomy`, `safety.sandbox`, `safety.egress.*.mode`, `safety.limits`, `safety.resources`, `safety.review`, `fleet.limits` run and tool-call limits, `fleet.permissions.mode`, `telemetry` |
| Only set the strict value | `safety.homeReads.main` and `.workers` (`listed`), `safety.snapshots` (`auto`) |
| Only add entries | `safety.confine`, `integrations.externalAgents.entries` |
| Not set at all | `safety.meteredCalls`, `scratchRoots`, `sandboxPassEnv`, `sandboxUnixSockets`, `liveCheckConnections`, `sandboxUnconfinedLocalWorkers`, `workerIsolation`, `sandboxCacheMaxGiB`, `unattendedAfterMs`, `judge`, the `yolo*` keys, the egress `allow`, `presets` and `upstreamProxy`, the `homeReads` `roots` and `toolchains`; any credential |

- A `null` ceiling in your settings, such as `safety.limits.templateToolCallsPerTurnMax`, cannot be set by a project either.
- The project may point the `judge` and `side` routes only at connections your user settings declare, and cannot turn `judge` off.
- A project can switch the review watchdog on, and `.pancode/settings.local.yaml` cannot switch it off again. Set `safety.review.enabled: false` in user settings to stop it.
- An approved `.pancode/safety.yaml` can add commands that run without asking and [protected paths](../architecture/safety-model.md#project-policy).

## Metered API calls

`safety.meteredCalls` decides whether PanCode may call a connection that bills per token. PanCode checks it before the request leaves or a worker starts. It is read from user settings only and applies at once ([metered-approval.ts](../../src/domains/scheduling/metered-approval.ts)).

| Value | Effect |
| --- | --- |
| `ask` (default) | A foreground call shows a card, unless the connection already has a session grant |
| `allow` | No card, in background and headless runs too |
| `deny` | Every metered call is refused, also after an earlier grant |

**What counts as metered** ([budget.ts](../../src/domains/scheduling/budget.ts)), first match decides:

1. A subscription seat (`copilot-sdk`, `anthropic-max`, `openai-codex`, `claude-code`, `claude-sdk`, `codex-cli`, or a recurring-fee pool) is not metered.
2. Positive `connections[].pricing` rates are metered, on a local runtime too.
3. `pricing: free`, all-zero rates, a local-native runtime and an OpenRouter `:free` model are not.
4. Positive catalog prices, a runtime that reports a cost per call, and any other cloud runtime are metered.
5. Everything else, such as a proxy without declared rates, is not. Declare `connections[].pricing` on a proxy with paid models behind it, so the guard and `safety.limits.sessionCostUsd` cover it.

**The card** names the connection, runtime, model, caller, pricing source and the session's priced spend:

- `Allow once` covers one request, or one worker attempt with all its model calls.
- `Allow for this session` covers the connection until the session ends or switches, `safety.meteredCalls` changes, or the connection's runtime, endpoint, credentials, pricing or funding change.
- `Deny` is the default. Nothing is remembered, so a later call asks again. A card nobody answers in 5 minutes is a denial.

**Where no card can be shown** (`pancode run`, contained `yolo`, background work without a session grant, extension commands on the command line, an ACP client without interviews) `ask` refuses the call: `Metered call denied: <connection>/<model> (...): approval unavailable.` Set `safety.meteredCalls: allow` in user settings, or choose a route that is not metered.

## Shell network

A sandboxed command reaches the network only through PanCode's egress proxy. `HTTP_PROXY`, `HTTPS_PROXY` and `ALL_PROXY` point at it, so curl, npm, pip and git over HTTPS work without setup. SSH, raw sockets and direct name lookups fail.

`safety.egress.main.mode` is for the session's commands, `safety.egress.workers.mode` for those of workers:

| Mode | A command reaches |
| --- | --- |
| `proxied` (default for `main`) | The hosts in `allow` and `presets`. Any other one asks you once in an attended session at `default`, and is refused for workers, headless runs and contained `yolo` |
| `off` (default for `workers`) | Nothing |
| `open` | Everything, unmonitored |

- `allow` lists exact `host:port` origins such as `registry.npmjs.org:443`: no wildcards, no scheme, IPv6 in brackets.
- `presets` names bundles of exact hosts: `npm`, `pypi`, `github`, `crates`, `go` ([policy.ts](../../src/core/sandbox/egress/policy.ts)).
- Your answer on a card, a lapsed card included, holds for the session. For a host of a preset it covers the whole preset, and the card lists the hosts. To allow a host for good, add it in `/settings` under Safety, Sandbox, with `pancode configure --settings`, or in `settings.yaml`.
- A name that resolves to a loopback, private, link-local or cloud-metadata address is refused even when granted. Grant the address itself, such as `10.0.0.5:8080`.
- `upstreamProxy` sends allowed connections through your network's own proxy. It is never read from `HTTP_PROXY`.
- A hub package can declare presets, which an attended install offers to add for the main session ([Package egress presets](panhub.md#package-egress-presets)).

```yaml
safety:
  egress:
    main:
      mode: proxied
      presets: [npm, github]
      allow: ["docs.example.org:443"]
    workers:
      mode: proxied
      presets: [npm]
    upstreamProxy: http://user:secret@proxy.corp.example:3128
```

### Reach a dev server a command started

On Linux a server started in the sandbox is reachable on `localhost` only from the same call. Your browser cannot open it: start it from your own shell or with `unsandboxed: true`. On macOS a proxied command shares the Mac's `localhost`, so it can call every service listening there, databases included, without asking.

## Workers

A native worker's commands run in their own sandbox on the host the worker runs on, with network `off` by default. On a host without a sandbox the worker is refused, unless your user settings allow it: `safety.sandboxUnconfinedLocalWorkers: true` for this machine, `allowUnsandboxed: true` on a `fleet.hosts` entry. `safety.sandbox: required` ignores both. A `bash` result says how its command ran: `sandboxed: <backend>`, `unconfined` or `host`. The rules are in [Worker OS sandbox](../architecture/safety-model.md#worker-os-sandbox) and [Workers at each level](../architecture/safety-model.md#workers-at-each-level).

## What the sandbox does not cover

These run on the host with your permissions, under PanCode's admission rules only. An entry in `safety.confine` puts the ones that have one into the main-session sandbox, with network off:

| Runs on the host | `safety.confine` entry |
| --- | --- |
| MCP servers of the main session | `mcp:<id>`. Its network is what its trust grants: `pancode mcp trust <id> --allow <host:port>` or `--network` |
| Commands of project and extension hooks | `hooks`. Commands of your own user `hooks.yaml` always run on the host |
| Git hooks started by the typed `git` tool | `git` |
| Commands of scheduled jobs | `jobs` |
| Programs an extension ships | `extension:<id>` |
| `write`, `edit`, `artifact` and other typed tools | none |
| Outward and `unsandboxed: true` commands | none |
| External coding agents and SDK workers | none; they apply their own policy |

- On a host without a sandbox a confined integration does not start: `<entry> is in safety.confine and this host has no sandbox backend`.
- An MCP server's `read` class is your own judgment of it. PanCode cannot check what the server does.
- Windows and WSL1 have no sandbox. On WSL2 a contained command cannot start Windows programs.

What else the sandbox cannot see is in [Platform limits](../architecture/safety-model.md#platform-limits). For full isolation run PanCode in a container or a virtual machine.
