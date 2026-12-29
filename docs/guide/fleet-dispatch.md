# Fleet Dispatch

A worker is a separate agent that does one bounded task and returns a result with a sealed run record. A fleet is
several workers, or a playbook of steps, under one coordinator. Workers run on this machine or on SSH hosts you
have verified. This page covers dispatching, host setup, playbooks, and inspecting, cancelling and landing work.

Source: `src/domains/dispatch/`, `src/tools/dispatch.ts`, `src/tools/dispatch-schema.ts`, `src/tools/monitor.ts`,
`src/cli/fleet.ts`. Related pages: [built-in agents](built-in-agents.md),
[worker protocol](../architecture/worker-dispatch-mechanics.md),
[capacity](../architecture/capacity-and-scheduling.md), [typed intent](../architecture/dispatch-typed-intent.md),
[what a worker inherits](../architecture/worker-context.md).

## Quick start: run a worker

`/run <agent> <task>` starts one worker on this machine; no fleet setup is needed.

1. `pancode agents` lists the recipes.
2. `/run verifier Run the test and lint checks and report each result.` Add `--worktree` to give an editing worker
   its own branch, or `--read-only` to keep it from changing anything.
3. `Alt+2` or `/fleet` shows it running. `/fleet share` brings its answer into the conversation. From another
   terminal, `pancode fleet status` lists runs and `pancode fleet view <runId>` shows one.

A worker's model and host come from `routes` ([Worker routing](#worker-routing-routes-and-per-call-pins)). Each
worker runs in its own OS sandbox ([Workers at each level](../architecture/safety-model.md#workers-at-each-level)).

## Worker prompt and budget admission

A dispatch call sends one `task` or a batch in `tasks`, never both. `briefing` is separate untrusted context, at
most 32,000 UTF-8 bytes. A top-level briefing applies to batch items without their own. A worker gets no
conversation history unless `context` asks for it (`isolated` by default, `fork`, or `splice`;
[worker-context.md](../architecture/worker-context.md)). It never receives tools an extension promoted into the
main session.

`budget: {toolCalls, retryRevision?}` is an estimate, not a permission. `retryRevision: {toolCalls}` is the
estimate for a later retry or review revision and may not be smaller. At the estimate the worker gets one
reminder. The hard ceiling is the recipe's `budget.maximum.toolCalls` when it declares one, else
`fleet.limits.toolCallsPerRun` (default 300); an estimate above the recipe maximum raises the ceiling, never past
`fleet.limits.toolCallsPerRun`. Admission lowers a larger request to that cap and records `global-cap-clamp`
instead of refusing it. `monitor`, `fleet status` and the run record show the requested and the effective budget.

At the ceiling a native worker with `write` or `edit` fails with `worker_tool_call_cap_exhausted`. A reporting
worker (`synthesis: true` and no delivery tool) loses its tools and writes its report from what it gathered. A
Claude SDK worker has every further tool call denied. CLI runtimes and ACP peers run an opaque loop: PanCode
bounds their launch, deadline and output and cannot count their tool calls.

## MCP tools in native workers

A recipe requests MCP tools by exact name, `mcp_<serverId>__<tool>`, in its tool lists. Dispatch refuses an
untrusted or changed server by name, and the worker starts only the servers it needs, inside its sandbox. A server
whose trusted files change during the session needs a new session. CLI runtimes and ACP peers do not get PanCode's
MCP gateway.

A worker's MCP server has no network by default. Grant it with `network: true` in a user declaration or
`pancode mcp trust <id> --network` for a project or plugin server. The grant is withheld from a run whose write
roots overlap the server's working directory, an entry file's directory or its project root; the result names it.
See [MCP trust](configuration-reference.md#mcp-configuration-and-trust) and `src/domains/dispatch/worker-mcp.ts`.

## Worker routing: routes and per-call pins

A worker's connection, model and host come from the layered `routes` table
([Routes](configuration-and-connections.md#routes)). Each scope is searched narrowest first (`call`, `session`,
`team`, `thread`, `project.local`, `project`, `user`, `default`), and inside a scope these keys in order:

1. the agent id, such as `coder`
2. `agents.fast`, `agents.balanced` or `agents.deep`, by the recipe's `latencyClass`
3. `agents`

A direct entry in `routes` beats that scope's route set (`routes.use`). A target that cannot serve the role is
skipped with a recorded reason. An unusable call-scope pin is refused instead. `host` resolves on its own, from the
first entry in the same order that names one.

```yaml
routes:
  agents: local-qwen/qwen4-35b-a3b:off
  agents.deep:
    to: [big-box/qwen3.8-27b:high, local-qwen/qwen4-35b-a3b]
    order: measured
  coder:
    to: local-qwen/qwen4-35b-a3b
    host: [gpu-01, local]

fleet:
  rosters:                       # councils: 2 to 5 members each
    default:
      members:
        - {label: fast, route: local-qwen}
        - {label: deep, route: "big-box/qwen3.8-27b:high", color: accent}
```

A target is `connection[/model][:thinking]`, `acp:<peerId>`, `main` or `off`. To route one call, use the dispatch
arguments `route` and `host`, `/run --route <target> --host <id>`, `pancode run --route <role=target>`, or a
playbook step's `route`. To save a route, use `/routes` or `pancode routes set <role> <target> [--scope user|project|local]`; `pancode routes set agents --host <hostId>` saves a host. `pancode routes --why <role>`
explains the result.

A roster member needs a unique `label` (`[a-z][a-z0-9_-]{0,31}`) and a `route`; `agent` and `color` are optional.
Edit rosters in `settings.yaml` or **Settings → Advanced → Raw collections**. `pancode agents validate` reports an
unknown connection or agent.

## Host setup

`pancode fleet hosts setup` registers an SSH machine, installs this exact PanCode build there, creates the
project's checkout when it is missing, and records the check that admits it. Run it from the project root on the
machine your session runs on:

```sh
pancode fleet hosts setup host-a --host host-a      # add, probe and preview; writes nothing on the host
pancode fleet hosts setup host-a --yes              # install, create the checkout, record the check
pancode fleet hosts setup --all --yes               # every host; rerun after a rebuild or a land
```

Setup needs key-based SSH and a host key already in `known_hosts`. Sending a worker does not move your session, and
registering a host does not change where unpinned work runs.

A missing project is cloned at the same absolute path from a Git bundle sent over SSH; uncommitted changes are not
sent. A clean checkout that is behind is brought to your branch and commit; when it was on another branch, that branch
stays where it was. Setup refuses a dirty, diverged or detached checkout and never merges, overwrites or deletes on a
host. It replaces only the default `pancode worker` entry or its own install, never a custom entry.

When your worker routes need a runtime component the host lacks, setup installs it too. It never signs in for you: a
missing sign-in is named with the command to run.

`pancode fleet hosts add` registers a host without setting it up. `--host` takes an SSH alias, name or address;
`--user`, `--port`, `--identity-file`, `--labels` and `--max-workers` (default 1) are optional. A host id starts
with a letter or number, holds letters, numbers, `_` and `-`, and is at most 64 characters; `local` is reserved.
The user setting is:

```yaml
fleet:
  hosts:
    - id: host-a
      host: host-a                    # SSH alias, hostname or address
      user: me                        # optional, else SSH config
      port: 22                        # optional
      identityFile: ~/.ssh/id_fleet   # optional
      labels: [cpu, build]            # declared, never observed
      maxWorkers: 1                   # a YAML entry that omits it gets 2
      residency: observe              # default; manage lets PanCode load and evict models there
      allowUnsandboxed: false         # true admits native workers without an OS sandbox
```

**Settings → Workers** (`/settings workers`) does the same setup, test and removal for hosts in the user settings.
`pancode fleet hosts remove <id>` leaves remote files; clear any route that names the host. To open a machine's own
sessions in the browser instead, see [Switching machines](gui.md#switching-machines).

### Install the PanCode client on a host

The host needs Node.js `>=24.7.0 <26 || >=26.15.1` and npm on its noninteractive SSH `PATH`.
`pancode fleet hosts install <id>` previews a user-level install of this exact build and `--yes` executes it, under
`workers/<digest>/` in the host's PanCode data directory. It uses no sudo and edits no shell profile. Build a source
checkout first. An install changes the connection identity, so record the check again; `setup` does both.

The Claude and Copilot SDKs are separate: `pancode fleet hosts programs install <id> claude-sdk|copilot-sdk|asciinema
[--yes]`. A run placed on a host without the SDK it needs fails once and names this command.

For an install you manage yourself, pass `--entry` and `--version-command` to `fleet hosts add`:

```sh
pancode fleet hosts add custom --host build-box \
  --entry '/home/me/.local/bin/pancode worker' \
  --version-command '/home/me/.local/bin/pancode --version'
```

The host must report the client's exact version and the same build, or the same clean commit.

### Find my machines and LAN addresses

`pancode fleet hosts discover [--json]` lists your own computers from `tailscale status --json` and literal SSH
config aliases; **Find my machines** in Settings → Workers shows the same list. It skips other users' and tagged
machines and does not test SSH. Windows computers can send work but cannot run workers. Prefer a LAN address when
both machines share a network; PanCode does not switch addresses by itself.

### Project files on a host

A host needs the project at the same absolute path as the client; there is no path mapping. The recorded check says
which arrangement it found:

- **Shared storage:** a file written here is readable there. Works for projects without Git and for shared edits.
- **Independent checkout:** both trees are clean with the same HEAD and root commits. Read-only work runs there;
  editing work runs in a remote worktree and comes back over SSH
  ([Return edits](#return-edits-from-an-independent-checkout)).
- **Unverified:** dispatch refuses the host with the reason.

Verification refuses a remote checkout with Git clean or process filters. After landing a change here, run
`pancode fleet hosts setup --all --yes` before the next dispatch.

### Keep work running while the laptop sleeps

Run PanCode on the always-on machine inside `tmux`, `zellij` or `screen` and attach over SSH:
`ssh -t workstation`, then `tmux new -As work` and `pancode`. On Linux with `herdr` on `PATH`,
`pancode --persist` does this directly and `pancode session reattach <id>` returns to it. PanCode started bare over
`ssh -tt` exits 129 when the link drops; `pancode --resume <session id>` picks the session up again.

When PanCode stays on the laptop, a background worker on a host keeps running while the laptop sleeps. After waking,
PanCode reattaches and collects it ([SSH recovery](#single-host-ssh-recovery)). Never sync PanCode's state, cache or
runtime directories or `.pancode/worktrees/` with a file-sync tool.

### Copy files between hosts

`pancode fleet transfer <from> <to> [--json]` copies a file or directory with `rsync` over SSH; Panos does it with
the `fleet_transfer` tool.

```sh
pancode fleet transfer host-a:/data/run1 host-b:/data/   # host to host
pancode fleet transfer host-a:results/summary.csv ./     # host to this machine
pancode fleet transfer ./inputs host-a:inputs            # this machine to ~/inputs on host-a
```

A bare path or `local:<path>` is this machine. A relative host path starts at the SSH user's home. `<host>:` as the
destination keeps the source path. A destination that is a directory or ends in `/` receives the source under its
own name. Host to host, `rsync` runs on the source, which needs its own SSH access to the destination; without it the
copy is refused and nothing is relayed. Both machines need `rsync`, else the copy is refused with `rsync is not
installed on <host>`.

## Host checks before dispatch

A remote host takes work only with a passing recorded check for this project, no older than one day.

```sh
pancode fleet hosts test host-a            # probe only; exit 1 when a check fails
pancode fleet hosts test host-a --record   # record it for this project
pancode fleet hosts list [--json]          # readiness, check age, runs that still need the host
pancode doctor --verbose [--fix]           # inspect; --fix also records host checks
```

A changed connection, project, version or build, or an expired record, needs a new recorded check, and a failed
recorded test revokes the old one. A second entry for a machine already registered fails, because it would double
that machine's worker capacity. Per-host `PANCODE_*` directory overrides are not supported.

The check records the host's sandbox: `sandbox=bwrap` or `sandbox=none (<reason>)`. With `safety.sandbox` at `auto`
or `required`, a native worker is refused on a host without one. `allowUnsandboxed: true` admits it under `auto`
only. Details: [Worker OS sandbox](../architecture/safety-model.md#worker-os-sandbox).

Settings shows a host as **not checked**, **ready for this project**, **needs attention** or **offline**. Two
channel failures in a row (stalled heartbeat, spawn failure, SSH exit 255) mark a host offline in this process
until a run completes over it again; its running workers settle `stalled`.

## Placement: which host a worker runs on

An explicit `host` wins, then the session's choice, then the first `host` in `routes`, then `local`. An unknown,
offline, unchecked or incompatible host is refused and never replaced silently. When a verified host suits
substantial work and nobody chose one, Panos asks once per session; a headless run never asks. A full host queues
the request. `pancode fleet capacity [--workers <n>] [--host <id>] [--route <connection/model>]` says from cached
observations whether a workload would fit, and starts nothing.

Connection URLs resolve on the host the worker runs on, so `localhost` there is that host's own server. The API key
travels in the worker's spec; no other environment of yours crosses.

Admission also checks the connection's endpoint (`maxConcurrentRequests` overrides the discovered slot count) and
refuses a route whose quota the provider denied, as `provider-quota-denied`. Leases, reservations and queue order are
in [capacity-and-scheduling.md](../architecture/capacity-and-scheduling.md).

`residency: observe` keeps PanCode from loading or evicting models on a host; `residency: manage` allows it. A
connection with `lifecycle: user-managed` stays unmanaged either way.

### Worker limits and `fleet.concurrency: auto`

`fleet.concurrency` sets the global worker pool and this machine's limit; an SSH host uses its own `maxWorkers`. A
number is exact. `auto`, the default, takes the smallest of these for this machine, never less than one:

| Input | Limit |
| --- | --- |
| cpu | usable CPUs, honoring affinity masks and a cgroup v2 CPU quota |
| memory | (available memory minus 2 GiB) divided by 1 GiB per worker |
| cgroup | (memory headroom minus 512 MiB) divided by 1 GiB, when a cgroup memory limit is set |
| cap | 16; the global pool under `auto` is 16 plus the `maxWorkers` of every SSH host |

A refusal names the input, such as `memory-bound at 1 from cgroup headroom; set fleet.concurrency to pin it`.
`pancode configure` and `pancode doctor --verbose` show what `auto` resolves to. The setting applies after a restart.

### Worker time limits

| Limit | Default | What happens |
| --- | --- | --- |
| `safety.limits.workerResponseTimeoutMs` | 600000 (10 min) | One model response past it fails the run with `worker_turn_timeout`. |
| `fleet.limits.runTimeoutMs` | 1800000 (30 min) | The run's wall clock from the moment it has a slot. At 85% the next round is the [handback round](#handback-and-answer-budgets). At the limit the host stops it with `worker_run_timeout`. |
| `fleet.limits.internalRunTimeoutMs` | 2700000 (45 min) | The wall clock of internal helper runs. |

A recipe's `budget.timeoutMs` and the call's `timeout_ms` only lower the wall clock. None of these outcomes retries.

### Drain dispatch for maintenance

`pancode fleet admission drain [--json]` stops new workers and fleets on this machine while running ones finish. It
expires after one hour; repeat it to renew, or run `pancode fleet admission open`. A fleet run started during a drain
prints `dispatch: fleet run denied: capacity is draining (...)` and exits 2.

## When a worker fails

### Worker capability envelope

Each run gets one sealed envelope of what it may touch: tools, skills, read and write scope, shell, network and
approvals. The plan card, worker and run record read the same envelope, and layers only take away. The plan card
prints a `withheld:` line for each capability a layer removed that you could act on, with its reason, such as `role`,
`tool-profile`, `denied`, `runtime`, `no-network`, `no-shell` or `write-roots-unconfined`. A tool beyond the calling
turn's own ceiling is refused, not removed. Source: `src/domains/dispatch/envelope.ts`.

### Worker permission refusals

`fleet.permissions.mode` (**Settings → Safety → Worker approvals**) decides a worker's permission ask:

| Mode | Effect |
| --- | --- |
| `judge` (default) | The main session's safety judge reviews asks of native local workers; an allow runs the call once. Elsewhere, and with no judge, it acts as `deny`. |
| `deny` | The call is denied and the worker continues. |
| `fail` | The first refusal ends the run. |
| `escalate` | You get a **Worker needs approval** card, for `fleet.permissions.escalation.timeoutMs` (default 120000); then `escalation.fallback` (`deny` or `fail`) applies. |
| `main` | The main agent answers with `monitor`. |

The third refused shell command ends the run with exit 3 and `permission_required`; other refused tools do not
count. An approval covers that call and identical calls in that run. A key pressed on an open card holds it for up to
15 minutes. `run --agent` and `pancode fleet run` have no judge, so the first dispatch warns with
`worker_judge_withheld`. Message format: [worker denial format](../architecture/worker-dispatch-mechanics.md#worker-denial-format).

### Failure classification and retries

A failed attempt retries at most `fleet.retry.maxRetries` times (default 2), after 500 ms, doubling to 60 seconds,
and only when it changed nothing.

| Failure | Retry |
| --- | --- |
| 401, 403, 429, 408, transient connection errors | yes; after 429 at least one second later |
| other 4xx, cancel, policy or permission refusal | no |
| stalled worker or lost SSH channel | yes |
| context overflow | once, on a route with a larger window |
| `result_contract_invalid`, unmet evidence | yes |
| every other [outcome code](#outcome-codes) of the host's checks and limits | no |

Whether the retry may move depends on the call. A single call without a pin, or `/run` without one, leaves the
connection, model or host that failed. A pinned route, and every task of a call that showed a plan card, repeats
the same connection, model and host, and does not retry a context overflow.

After `fleet.retry.breakerThreshold` failures (default 1) a route rests for `fleet.retry.routeCooldownMs` (default
15000), then one dispatch probes it; each failed probe doubles the rest, up to five minutes. `/settings` shows the
cooldown; `pancode connections` runs in its own process and cannot. The class table is in
[worker-dispatch-mechanics.md](../architecture/worker-dispatch-mechanics.md#failure-classification-and-retries).

### Outcome codes

`outcomeCode` in a run record names why a run failed; `pancode fleet view <runId>` prints it on its `settled` line.

| Code | Meaning |
| --- | --- |
| `worker_tool_call_cap_exhausted` | An editing worker reached its tool ceiling. |
| `worker_context_exhausted` | The context window is full. |
| `worker_turn_timeout`, `worker_run_timeout` | One response, or the whole run, ran out of time. |
| `worker_output_cap_exhausted` | A round with locked tools stopped on its output limit. |
| `loop_guard_tools_disabled_exhausted`, `exploration_stalled` | The worker repeated itself or explored without progress. |
| `result_contract_invalid`, `result_contract_exhausted` | The final answer did not match the recipe's result contract, or repairs ran out. |
| `worker_final_output_missing` | The worker exited without a final answer. |
| `obligation_unmet` | Required evidence is missing ([below](#evidence-obligations-and-the-one-retry)). |
| `worker_not_done`, `worker_partial_work` | An editing worker declared its task unfinished, without or with changed files. |
| `assurance_compromised` | Its own check failed, or it claimed a check that never ran. |
| `worker_mutation_blocked` | Its edits were refused. |
| `host_verification_rejected` | A declared host check failed. |
| `merge_withheld` | The task branch was kept instead of merged. |
| `worker_removed_tests` | It removed existing tests in your checkout without being asked to. |
| `information_flow_blocked` | An information-flow rule refused it. |
| `acp_auth_required`, `acp_account_verification_required`, `acp_model_unavailable`, `acp_thinking_unavailable`, `acp_transport_error` | An external agent needs a sign-in or account check, lacks the model or thinking level, or lost its connection. |
| `vram_capacity_fit_failure` | The model does not fit the server's memory. |

### Evidence obligations and the one retry

A run owes evidence by its role in the work, and a run that ends without it fails as `obligation_unmet`.

| Role | Must show |
| --- | --- |
| Explorer (read-only) | an answer; with a scout, provenance, research or handbook report, or with `read_roots`, at least one executed tool |
| Builder (may write) | a change, or a declared reason there is none |
| Checker (`verifier`, `debugger`) | executed checks; a standalone `reviewer` owes cited evidence |
| Reviewer or judge in a gate | cited evidence |
| Council seat | an answer |

A missed obligation retries once, on another model only. A pinned route does not retry: `obligation <name> unmet,
not retried because the route is explicitly pinned to <connection>/<model>`. A read-only checker whose checks name no
command succeeds with quality `unmeasured`. Source: `src/domains/dispatch/obligation.ts` and
`src/domains/dispatch/grading.ts`.

## Topologies

Every shape goes through the `dispatch` tool and the same admission. At `default` autonomy a worker's asks follow
`fleet.permissions.mode`; a `yolo` session passes yolo on to editing workers unless the recipe or task declares
`asks: deny` or `asks: fail`. A read-only run dispatches only read-only workers, and only on native runtimes,
`claude-sdk` and `codex-cli`; it cannot use `worktree: true` or `intent.verification`.

| Shape | Arguments | Behavior |
| --- | --- | --- |
| Single | `task` | One worker. |
| Parallel (default) | `tasks: [...]` | All at once; waits for all. Writers in one checkout need disjoint `write_roots`, `worktree: true` or `writers: 1`. |
| Sequential | `mode: "sequential"` | In request order. A timeout or abort skips the rest. |
| Pipeline | `mode: "pipeline"` | Each step receives the previous output as data. Stops at the first failed step or reported quality failure. |
| Dependency plan | `tasks` with `id` and `depends_on` | Each task starts after the ones it names. Every task needs an id; no `mode`, `review` or `detach`. |
| Detached | `detach: true` | With every shape but a dependency plan, and not with `envelope`. Returns ids at once ([Detached work](#detached-work-and-collecting-results)). |
| Review gate | `review: true` or `{reviewer, max_cycles, host, route}` | [Review gate](#review-gate). |
| Compete | `mode: "compete"`, `candidates` | [Compete](#compete). |
| Council | `mode: "council"`, `roster` or `members` | [Council](#council). |
| Playbook | `playbook: {name, vars, preview, detach}` | Starts a saved plan; only `intent` may ride beside it. |
| Scout split | `from_scout: {run_id, run_digest}` | Turns a Scout's proposed subtasks (at most four) into one plan. No other argument. |
| Land or discard | `land` or `discard` | Opens the card for a [kept branch](#landing-a-kept-branch-later). |

`continue_run` names an earlier delegation to an ACP agent and continues that peer session. `envelope:
{deadline_ms, tokens, runs}` bounds a parallel batch or a compete as a whole.

When native workers of one batch share a prompt prefix of at least 1,024 estimated tokens, the first starts alone
and the rest follow at its first token, or after 15 seconds, so they read its prompt cache.
`fleet.staggerSharedPrefix: false` turns that off.

### Job table and the reviewer recipe

A dispatch with no `agent`, or `agent: "auto"`, classifies the task text into a job and runs that job's recipe.
`routes.task.<job>` overrides a row; the job id is in parentheses. Source: `src/domains/agents/dispatch-jobs.ts`.

| Job | Recipe | Writes |
| --- | --- | --- |
| locate or map code (`inspect`) | `scout` | no |
| review a diff (`review`) | `reviewer` | no |
| run checks (`check`) | `verifier` | no |
| diagnose a failure or defect (`diagnose`) | `debugger` | no |
| add tests (`add-tests`) | `tester` | yes |
| implement (`implement`) | `coder` | yes |
| docs (`docs`) | `documenter` | yes |
| supplied sources (`research`) | `researcher` | no |
| open-world survey (`open-world`) | `world-knowledge` | no |
| run records (`run-records`) | `provenance` | no |

Arguments that declare writes (`write_roots`, `expected_outputs`, a review gate, compete) turn a read job into
`implement`, and `write_roots: []` without outputs turns a writing job into `inspect`. A read-only recipe pinned to
a writing job is refused with a suggested recipe.

The `reviewer` judges one subject against its acceptance criteria, has no shell and never edits. It answers
`{"verdict":"pass|fail","checks":[{"name","passed","evidence"}]}`. A completed review with verdict `fail` is a
finished run and shows as `done` with `review found N issues`.

### The normalize stage

Before admission PanCode rewrites a few request shapes instead of refusing them, and prefixes the result with a
`[dispatch normalize]` line that names the change. Source: `src/tools/dispatch-normalize.ts`.

| Sent | Runs as |
| --- | --- |
| An absolute path inside the workspace, in a task without `intent` | Read as workspace-relative. A path outside is refused as `scope_path_absolute`. |
| `intent.write_roots: []` | Read-only. At batch level it is a ceiling: an item that declares write roots is refused as `intent_scope_widening`. |
| A builder in a parallel batch that declares no write roots, outputs or checks | Read-only, instead of `writer_set_conflict`. |
| `detach: true` with a read root outside the workspace | The approval is asked first; then the run detaches. |
| `gateway(op="call", capability="dispatch")` | Forwarded to `dispatch`. |

A task with `worktree: true`, store tags, an outside read root or declared checks is never turned read-only.

### Writer set

One checkout has one set of writers at a time, across all PanCode processes of one user on it. A writer from another
process or call waits, and fails with `writer_set_busy` when `fleet.limits.runTimeoutMs` passes first. A dead owner is
taken over. Read-only runs never wait, and linked worktrees have their own set.

Within one parallel call, writers must declare disjoint `intent.write_roots`, use `worktree: true`, or set
`writers: 1`, which starts writers one at a time in request order while readers run beside them. Otherwise the call
is refused with `writer_set_conflict`. Two runs that write the same contract file conflict as well: give parallel
`architect` runs separate roots under `.pancode/artifacts/`, such as `.pancode/artifacts/a`, and each writes its own
`PLAN.md` there. Source: `src/domains/dispatch/writer-set.ts`.

### Worktree per task

`worktree: true` runs a writer in `.pancode/worktrees/<runId>/` on branch `pancode/task/<runId>`. When the worker and
the host checks succeed, PanCode commits the branch and merges it into the branch the run started from;
`apply: "preserve"` keeps the branch without merging. It needs a Git repository with a commit
(`worktree_unborn_head` otherwise) and an agent that writes.

The commit holds changed tracked files and new files the worker wrote with `edit` or `write`. Other new files are
listed as `left_uncommitted`. A new file that `.gitignore` matches is never committed, and the worktree is kept for
it. A merge conflict fails with `worktree_merge_conflict` and keeps the branch; a merge or rebase already in progress
gives `worktree_destination_busy`.

The merge is withheld, the run fails with `merge_withheld` and the branch is kept when:

- the worker's report lists a failed check;
- the task asked for validation and the worker ran no check;
- the worker names a check it did not run, and none passed;
- the task names an exact command ("by running `make check`", "run `make check` to verify") that never exited cleanly;
- the diff removes existing tests the task did not ask to remove.

Passing host checks clear the first four, not the last.

`fleet.worktrees.root` (**Settings → Workspace → Task copies**) chooses where the files live:

| Value | Location |
| --- | --- |
| `disk` (default) | under the project root |
| `tmpfs` | in memory, under `/dev/shm`, else `$XDG_RUNTIME_DIR` |
| `auto` | memory when available, else disk |
| absolute path | a per-checkout directory under it |

PanCode falls back to disk when space is short, and uses disk whenever `fleet.hosts` is not empty. A reboot loses
uncommitted work in memory. An ignored `node_modules` or `.venv` of the project is linked into a worktree outside the
project root when its manifests match.

After a crash the next start removes an empty task worktree and keeps one with work, printing
`[dispatch] task worktree recovery preserved <runId>: ...`. `pancode doctor` lists leftovers, and `doctor --fix`
removes claims whose branch and worktree are gone.

#### Merge task branch card

An attended session shows a `Land task branch?` card when a merge is withheld. `Land` lands the shown commit on the
host. `Keep branch`, the preselected answer, and Esc keep it for `pancode fleet land`. `Discard` asks once more, then
deletes the branch and worktree. A headless run always keeps the branch; an ACP client gets the card only with the
`pancode/interviews` capability. `Land` is not offered for a branch that changes protected paths, and is refused when
the branch or destination moved after the card opened.

#### Landing a kept branch later

```sh
pancode fleet land                              # list kept task branches
pancode fleet land <run id>                     # preview, with a plan id
pancode fleet land <run id> --yes --plan <id>   # land exactly that preview
pancode fleet land <run id> --yes --squash      # as one commit
pancode fleet land <run id> --discard [--yes]   # preview, then delete unlanded
```

The branch lands where the run was dispatched from; that branch must be checked out, with no merge or rebase in
progress. Needs Git 2.38 or newer. Uncommitted work in the kept worktree is committed first, only with `--yes`. Your
unrelated local edits stay. `--message` sets the commit message, and `--keep` keeps the branch and worktree.

In a session the main agent uses `dispatch` with `land` or `discard`, which asks you with a card; a shell
`fleet land` is not needed.

### Return edits from an independent checkout

An editing worker on a host with its own checkout receives a remote worktree (`worktree: true`) automatically. Passing
`worktree: false` is refused. It works on `pancode/task/<runId>` there.
PanCode fetches that branch over SSH, checks that it starts at the approved commit, has no merges and touches only
permitted paths, then runs the declared checks and the usual merge here. The host's own checkout does not change. On any
failure the branch and worktree stay on the host, and the result names the host, branch and path.

### Single-host SSH recovery

A worker on an SSH host keeps running when the link drops, the laptop sleeps or PanCode restarts. PanCode reattaches
and collects its output, and never starts it a second time. A run it cannot reach within five minutes of trying fails
as `host-channel`. A finished run waits on the host, encrypted, for eight hours of host uptime and sleep; a host reboot
makes its age unknown. Returned edits that no longer fit the local worktree are held, with both copies kept.

`This job no longer needs <host id>`, on the run's card and in `pancode fleet hosts list`, means that run's results and
edits are here and the host may stop. It speaks for that run only. Source:
`src/domains/dispatch/delivery-recovery.ts` and `src/domains/dispatch/delivery-status.ts`.

### Typed intent and host-run verification

`intent` declares what a task may read and write and which checks the host runs after it:

```json
{
  "read_roots": ["src/domains/dispatch"],
  "write_roots": ["src/tools"],
  "expected_outputs": ["dist/cli.js"],
  "verification": [{ "check": "test", "timeout_ms": 600000 }]
}
```

`gate: "test"` is short for one verification entry. Values are declared check ids, never shell commands:
a package script, an entry in `.pancode/verifiers.yaml`, or a check `verify` derives
([quality-policy.md](quality-policy.md)). An unknown id is refused as `verification_check_undeclared`. Checks you name
in your message ("`pnpm run lint`", a backticked id) are added automatically, up to eight. Path rules, limits and refusal
codes are in [dispatch-typed-intent.md](../architecture/dispatch-typed-intent.md).

The host runs the checks after a successful worker, without a shell, inside the main-session sandbox. A failure ends
the run as `host_verification_rejected` and keeps the branch. A whole-repository check that fails is run once more on the
base commit in a sandbox; when it fails the same way there, the run is not rejected (`failures_present_on_base`). Lint and
format checks see only the files the task changed. Checks run one at a time per machine, and a waiting run shows
`waiting for a verification slot`. A council refuses checks with `council_verification_unsupported`, Claude Code
subprocess workers with `verification_unsupported_runtime`.

Write roots confine a worker. Under bubblewrap it keeps `bash`, `verify` and `run_script`, which can write only inside
the roots. Without it, macOS included, those tools are withheld and a `write_roots_checks_withheld` notice says so. A
root of `.` sets no limit.

Directories outside the workspace go in `intent.read_roots` as absolute paths and need one approval per call. The home
directory, system trees and credential stores are refused as `external_read_root_invalid`. A task that spans two
repositories is refused as `task_spans_repositories`
([Sister repositories](../architecture/worker-context.md#sister-repositories)).

#### Asking for wider write roots

A worker that needs a path outside its write roots stops before editing and calls `tasks` with op `limit` and reason
`write-root`. In a session that answers worker requests, the assignment stays open: `monitor` lists the request, and the
main agent answers with `monitor(action="approve", target=..., request_id=...)` or a denial. Below `yolo` the approval still goes to
you. An approval starts a new attempt with the wider roots. A denial, or no answer within
`fleet.limits.internalRunTimeoutMs`, settles it `worker_not_done`. Elsewhere, dispatch again with the path in
`intent.write_roots`; the result names it.

### Store tag grants

A worker reads the store and writes only to tags the dispatch grants: `tags: ["results"]` on the call or on one task.
The tag must exist (`store create`), and a read-only run or ACP peer cannot hold a grant. An SSH host needs a
store shared by project id ([Sharing a store across hosts](panstore.md#sharing-a-store-across-hosts)). A parallel
writer with a grant and no write roots is confined to its store directories.

### Agent ledger

Workers that run at the same time share a board, the `ledger` tool: a parallel batch of two or more, a compete, a
fleet with parallel agent steps. They post a `claim`, `finding`, `review` or `message`, at most 20 posts per attempt.
A claim is advisory. Claude SDK and CLI workers see only the board as it was at their start. The main agent can read
and post, and results carry an `agent ledger` section. `pancode fleet view <ledgerId> --collective` prints a board.
Protocol: [worker-dispatch-mechanics.md](../architecture/worker-dispatch-mechanics.md).

### Messages between sessions

The `agents` tool lists, messages and watches other PanCode sessions. Sessions in the same trusted workspace may
exchange messages. Only the session that created another may assign it tasks, stop it, or interrupt its running command
with `urgent: true`. `action="list", to="@<hostId>"` lists sessions on a registered host, addressed as
`session:<id>@<hostId>`; both machines need the same PanCode version. See [tool-usage.md](tool-usage.md).

### Detached work and collecting results

`detach: true` returns ids at once. `Alt+B` detaches a running dispatch; only a dependency plan, a Scout's plan included,
refuses it. Pressing `Esc` while Panos waits on workers returns Panos immediately while the workers keep running. Pressing
`Esc` again within 3 seconds stops the workers. Batches survive a session exit.

| `monitor` action | Behavior |
| --- | --- |
| `wait` | Watches one run: 60 seconds by default, at most 10 minutes. |
| `collect` | Waits for every run of a batch, 10 minutes by default and at most, and returns the results. |
| `answer` | One run's whole answer, up to 14 KiB. |
| `status`, `list`, `record` | State of one run, of all runs, or one run's sealed record. |

Neither `wait` nor `collect` cancels on timeout; `monitor(action="cancel")` does. In the terminal and on the web page a
batch that settles while the session is idle wakes the main agent once with a `background work` turn. Headless `run`
does not wake. After a crash, pressing `Enter` on an empty composer continues an interrupted plan, council, competition
or review without repeating finished workers.

### Review gate

The builder works, then a read-only reviewer (`reviewer` by default) judges the result with the diff and the host's
check results in front of it. A failed verdict sends only the failed checks back to the builder, for at most
`max_cycles` reviews (default 2, maximum 4). A reviewer that returns no usable verdict, or whose checks cite none
of the evidence, leaves the decision to you. `review.host` and `review.route` place the reviewer.

### Compete

Two to four candidates (default 2) do the same task in separate worktrees on `pancode/compete/<group>/<n>`, and a
read-only judge (`verifier` by default) picks the winner. `candidates` is a count or a list of route targets or
`{route, host}`; `judge: {agent, route, host}` sets the judge. `select: {check, metric, direction}` lets the host
measure the winner instead, and `team` (1 to 4, with `select`, at most 8 members in all) puts several workers on each
candidate.

`yolo` merges the winner. At `default` its branch is kept and `apply_winner: {branch}` asks you to merge it. A winner
that failed or changes protected files is never merged. Losing work is archived under `refs/pancode/compete/`.

### Council

Two to five read-only members answer the same question. A member's `host` overrides the call's host; otherwise
normal agent placement applies. The judge runs locally unless `judge.host` names another host.

```text
/council [--roster <name>] [--rounds <n>] [--synthesis judge|vote|none] [--agent <id>] [--deadline <N|Ns|Nm>] <task>
/poll [--options <a|b|c>] [--models <connection[/model]>,...] [--rationale] [--deadline <N|Ns|Nm>] <n> <question>
```

`/council` uses the roster named `default` unless `--roster` names another. Members run as `scout` unless the roster or
`--agent` names a recipe, always read-only. In rounds 2 and 3 each member sees the others' answers. A bare deadline is in
seconds; a member past it is stopped and the report says it is partial.

| Synthesis | Result |
| --- | --- |
| `none` | the members' answers |
| `vote` | a majority count; no majority over half reports `no_majority` |
| `judge` | one more read-only run, `oracle` by default, combines the answers |

Refusals include `council_too_few_live_seats` (fewer than two reachable members) and
`council_member_agent_unknown`. A vote is one line of at most 64 bytes.

### Plan approval

At `default` a call that starts more than one task, a compete or council, a remote worker, a Scout
split or `apply_winner` shows one plan card for the whole plan. Only you answer it; a headless run
denies it. Two exceptions run without a stop: any plan at `yolo`, and a parallel, sequential or pipeline plan of
read-only explorers on this machine with no checks, worktrees or write scope.

The card's `route:` line says where each worker's model comes from, and its `limits:` line says what stops it:
cost per call, wall clock and tool ceiling. An approved plan runs exactly what it showed. A changed host or
capability is refused at launch.

## Playbooks

A playbook is a Markdown file of steps the fleet runs: `pancode fleet run <name> "<task>"`, `/fleet run <name>
<task>`, or the `playbook` argument of `dispatch`. Playbooks come from the package, enabled plugins,
`<configDir>/playbooks/` and `.pancode/playbooks/`; a later source shadows an earlier one of the same name.
`pancode playbook list` shows each with its source and a state: `valid`, `invalid`, or `setup` when the repository
has not declared a command it needs.

Built in: `build-review`, `build-test`, `build-test-review`, `build-verify`, `build-verify-review-fix`, `debug-fix`,
`docs-review`, `plan-build`, `plan-build-review`, `review-fix`, `scout-build-review`, `sdlc`,
[`seat-stretch`](#make-a-subscription-quota-last-the-seat-stretch-playbook), `tdd`, `test-fix`, `tests-add`. `sdlc` needs the commands `test` and `commit`;
`build-test`, `build-test-review`, `debug-fix`, `tdd`, `test-fix` and `tests-add` need `test`.

### Playbook authoring

```sh
pancode playbook new my-flow --from build-review   # copy a builtin into .pancode/playbooks/
pancode playbook commands init                     # draft commands.yaml from the project's scripts
pancode playbook validate my-flow                  # check it; starts nothing
pancode playbook graph my-flow                     # show waves, loops, routes and write boundaries
```

The front matter holds these keys, and the body is the prompt. Every `{{name}}` needs a value from
`--var name=value`; the task argument fills `{{task}}`.

| Key | Meaning |
| --- | --- |
| `version` | `5`; anything else fails with `version must be 5` |
| `name`, `description` | name and the text in `playbook list` |
| `steps` | non-empty list of steps |
| `maxWorkers` | how many agent steps may run at once |
| `budgetUsd` | optional; `fleet run` refuses to start when it exceeds the remaining session budget |
| `onFailure` | `stop` cancels the remaining steps; `continue` lets independent steps finish |
| `writers` | optional `1`: one writing step at a time |

| Step `kind` | What it does |
| --- | --- |
| agent | Runs a recipe. `route` sets its model. `expect: red` asks for a test that must fail; without an observed failure the step fails as `expected_red_not_observed`. |
| `code` | Runs a registered command with no model. `commitFrom` fills a commit message from earlier steps. |
| `loop` | Alternates `check` and `repair`, up to `maxAttempts` (1 to 5) checks. |
| `gate` | An agent writes one acceptance check at `path`; the host runs `run` against the untouched tree, and a check that passes there fails as `gate_not_discriminating`. |
| `plan` | `architect` returns up to `maxTasks` (1 to 16) tasks for the agents in `roster`. `proposals: true` asks each of them first. |

A step receives its predecessors' outputs as data: at most 16 of them, 12,000 bytes together, long ones cut in the
middle. A loop ends `resolved`, `loop_bound_exhausted`, `loop_step_failed`, `loop_not_reached` or `loop_canceled`. A
loop's `code` check also runs the test files the steps before it changed.

### Playbook commands (`.pancode/playbooks/commands.yaml`)

A `code` step names a command id from this file; the playbook cannot supply a command line.

```yaml
version: 1
commands:
  test:
    argv: ["npm", "test"]
    timeoutMs: 600000
  commit:
    argv: ["git", "commit", "-m", "{{commitMessage}}"]
  check-task:
    argv: ["python3", "checks/check_task.py"]
    argumentSlots:
      - name: task_dir
        maxLength: 256
```

| Field | Rule |
| --- | --- |
| id | matches `[a-z0-9][a-z0-9._-]{0,63}` |
| `argv` | required; the program and its arguments, no shell |
| `argumentSlots` | values a step's `args` must supply, in order; at most 64, `maxLength` 1 to 8192. A value may not be empty or start with `-`. |
| `cwd` | relative to the repository; default its root |
| `timeoutMs` | 1000 to 3600000, default 600000 |
| `env` | variable names to pass besides `PATH`, `HOME`, `LANG`, `LC_ALL`, `TZ` and `TMPDIR` |
| `description` | optional text |

`{{commitMessage}}` works in commit steps and `{{path}}` in gate commands, each as one whole argument. Loop and gate
checks run inside the main-session sandbox. Commit and other code steps run on the host without it.

### Per-step write boundaries

A playbook that sets `writes` on any step, or has a `gate` or `plan` step, enforces write boundaries: every
`workspace` and `worktree` step, check and repair must then list what it may change, at most 32 entries. An entry is
a repository-relative path: `src/tools/` covers a directory, `src/tools/monitor.ts` one file. Globs, `..` and absolute paths are
refused, as is a path Git ignores. The builtin playbooks set none.

PanCode compares the tree after each step, so this detects and undoes; it does not prevent. A change the step made
outside its list is rolled back and fails the step with `writes_boundary_violation`. A change nobody recorded, such as
your own edit, is left alone and reported. When PanCode cannot tell who wrote (a `code` step, `bash`) or the file was
already dirty, it leaves the file and reports `rollback-incomplete`. Source:
`src/domains/dispatch/write-boundary-enforcer.ts`.

### Run, resume and follow a fleet

`pancode fleet run <name> [task]` checks the whole plan first and prints `fleet <name>: root=fleet-<hex> ...` on
stderr. `/fleet run` shows the plan for approval instead.

| Option | Effect |
| --- | --- |
| `--route <role=target>` | a route for this run; a step's own route wins |
| `--timeout <duration>` | stops the fleet and exits 124; a bare number is seconds |
| `--max-cost-usd <usd>` | stops once settled steps spent that much and exits 4 |
| `--output-format json\|stream-json` | one `fleet_end` document, or one line per event ending with it; schema: `pancode schema fleet-result` |
| `--detach` | returns once the root is recorded; collect with `pancode fleet wait <root>` |
| `--resume <root>` | keeps finished steps of an earlier run and runs the rest |

Exit 0 means every required step succeeded and every loop resolved. Any other finished run exits 1, and a failed
preflight or usage error exits 2.

A resume needs the same playbook, the same variables and an unchanged plan; a mismatch names the changed steps. A
kept step's change must still be in the files, `plan` steps run again, and `--route` must be repeated. `/fleet run
--resume <root> <playbook>` does the same in the terminal.

A fleet waits in the checkout's [writer set](#writer-set) behind another fleet. Inside one session a second plan in the
same checkout is refused with `plan <name> (root=<rootId>) is still running in this checkout`; a playbook that works in a
task worktree starts at once.

`pancode fleet events <root> [--follow] [--json]` prints the fleet's hash-chained journal. It exits 0 when sealed and
intact, 1 when broken, 3 when not sealed yet and 4 when following a fleet that can no longer seal.

### Make a subscription quota last: the `seat-stretch` playbook

`seat-stretch` keeps a reserve of a subscription's quota window (Codex, Copilot, Claude) for your own work. It runs a
read-only look, a build in a task worktree and a review with one revision, one worker at a time, and stops at the first
failure. The reserve is text in the playbook, which the main agent applies before the start. PanCode enforces none, and
`fleet run` alone starts the steps without checking it. So copy it, ask for the decision, then run it:

```bash
pancode playbook new my-stretch --from seat-stretch
pancode run "Act as coordinator for .pancode/playbooks/my-stretch.md: apply its coordinator section to \
context(scope=\"budget\") and answer start or deferred, with the routes and the facts you used. Do not dispatch."
pancode fleet run my-stretch --var task="Fix the off-by-one in pager.ts"
```

In the copy, edit `Reserve` (20%), `Preference` (`cheapest-adequate` or `best-supported`) and `Width` together with
`maxWorkers`. With the default reserve a window is full at 80% used. The answer is `deferred` when the quota reading is
stale or missing, when the provider denies the pool, when a window is at its line, or when a step's route is on another
connection than the chat route, because only the chat route's quota is read. The steps run `coder` and `reviewer`; set
those routes, or a route set, to move the chain.

`context(scope="budget")` holds the facts under `economics`:

| Field | Meaning |
| --- | --- |
| `spend` | `usd`, `basis`, `ceilingUsd`, `headroomUsd` of the session. `basis: unobserved` with `usd: null` is unknown, not zero. |
| `pool` | The chat route's quota: `access`, `overage`, per window `usedPct` (0 to 100) and `resetsAt`, then `ageMs` and `fresh`. Without a fresh reading PanCode polls the provider once; that is no model call. |
| `forecasts` | Cost and quota per accepted job for the agents' routes, as the plan card's `forecast:` lines show them. |

A percentage says nothing about what one job draws, and with `overage: permitted` the provider may charge past the quota.

## Measured route ordering

`order: measured` on an agent route reorders its listed targets by past results; the default `order: listed` keeps your
order. It is valid only for agent roles. A target with fewer than six quality-labeled runs keeps its place. The others
rank by quality, cost and latency when their quality and reliability are at least 0.6, and stay below in listed order
otherwise. No target is dropped. `pancode routes --why <role>` prints the reason for each place.

For an unpinned route with several targets PanCode also looks at the moment: when the first target's server is full, its
quota is low or denied, or its cost would pass a limit, the first free target below it moves to the front. Source:
`src/domains/dispatch/route-smart-order.ts`.

## Run records

A finished run's record is the sealed directory `<stateDir>/telemetry/runs/<runId>/`
([telemetry.md](../architecture/telemetry.md#seals-and-bundles)). `pancode fleet view <runId> --json` prints it, and
`pancode fleet verify <runId>` checks its seal.

Three facts are separate: the seal says the record is unchanged, host verification says what PanCode's own checks
found, and evidence verification says whether the worker's checks were seen to run. A worker's repeated `verify` check
counts by its latest run on the final files. Cost, token and call counts are marked measured, estimated or unknown. In
`fleet view`, `not observed` for a model means the provider did not say which model answered.

## Operator visibility

### Agents panel live stream and takeover

`Alt+2`, `/fleet`, or `↓` on an empty composer opens the Agents panel: running and finished workers, plus up to 12 of
this project's newest runs after a restart. `◇` marks runs you started, `◆` runs the model started, `·` internal helpers.
Workers of another PanCode process on the same project appear as well, and their approvals can be answered here.

| Key | Action |
| --- | --- |
| `↑` `↓`, `k` `j` | move, or scroll one line in the live stream |
| `Enter`, `→` | open the run's detail, then its full live stream |
| `Esc`, `←`, `Backspace` | one step back |
| `PgUp` `PgDn` | page |
| `g`, `G` | top, or follow the newest line |
| `t` | show or fold the whole task |
| `Space`, `s` | steer the run |
| `x` | cancel the run |
| `o` | open the worker in its own tab, inside the PanCode window |

The live stream shows tool calls, prose, approvals and the ending, never reasoning text. It moves on to a retry or the
fleet's next step. It needs `fleet.history.journal` (default on).

`Alt+O` cycles how much a worker's transcript card shows. A worker you started stays out of the main agent's context
until you share it: `--share` on `/run`, or `/fleet share [runId]`, sends at most 8,192 bytes of its answer.

### Inspect fleet runs from the CLI

These commands read stored state, so they work from another terminal or over SSH. They show this project; `--all` shows
the whole machine.

| Command | Shows or does |
| --- | --- |
| `pancode fleet status [--json]` | running and stale runs, running fleets, admission state, totals |
| `pancode fleet list [--all-projects] [--limit <n>] [--json]` | fleet runs of this project, or of all, newest first (20 by default, at most 64), as `sealed`, `seal-failed`, `ended`, `running` or `orphaned` |
| `pancode fleet view <runId> [--follow \| --json]` | one run's transcript, model, cost and outcome |
| `pancode fleet view <fleetRootId>` | the fleet's steps and their run ids |
| `pancode fleet view <ledgerId> --collective` | a batch's members and board |
| `pancode fleet code-steps <root>` | the `code` steps a fleet ran |
| `pancode fleet decisions --json` | the newest review and compete decisions |
| `pancode fleet verify <runId\|root> [--exit-code]` | seal state; with the flag exits 0 verified, 1 failed or unavailable, 75 pending |
| `pancode fleet wait <root> [--timeout <duration>]` | waits, then exits with the fleet's code; 75 on timeout, 1 when its process died |
| `pancode fleet stop <root>` | stops a fleet; it stays resumable |
| `pancode fleet cancel <runId\|root> [--reason <text>]` | cancels a run, or a fleet as `stop` does |

`cancel` and `stop` ask the owning process, wait up to 15 seconds and exit 75 while the request is pending. When that
process is gone, `cancel` ends the orphaned worker itself. A run on another host is refused.

## Result size: what the main agent sees

A dispatch or `collect` result holds each run's facts, verdict and answer. `monitor(action="answer", target=...)`
returns one whole answer, up to 14 KiB, and `max_output_bytes` on the call asks for a longer result.

`coder`, `documenter`, `tester` and `git-master` return a `mutation-report`; its `summary` holds 16,384 bytes by
default, at most 32,768, set by `result_summary_max_bytes` or the recipe's `maxSummaryBytes`.

### Handback and answer budgets

A batch shares 12,000 bytes of answer equally, at least 2,000 per run, and a single run gets all of it. The worker is
told its number. An answer is shown whole up to 1.5 times that number, then cut with
`[answer excerpt: <kept> of <total> bytes; the whole answer is in monitor(action="answer", target="<runId>")]`.

A native worker writes its result before its context is full. At 70 percent of the usable window (85 for a builder), or at
85 percent of its wall clock, its tools lock and the next round is the report. A builder that has changed nothing is told
once, at 70 percent, to write now or report. Source: `src/domains/dispatch/handback.ts`.
