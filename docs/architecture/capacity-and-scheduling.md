# Capacity and scheduling: why a worker waits or is refused

Every worker takes a slot before it starts. Three limits are checked, each on its own: all workers, the host, and the
inference server behind the connection. When one is full the dispatch waits in a queue; when waiting cannot help it is
refused. How `fleet.concurrency: auto` sizes this machine, host checks and the drain command are in
[Fleet dispatch](../guide/fleet-dispatch.md#placement-which-host-a-worker-runs-on). The session cost ceiling is in
[Configuration](../guide/configuration-reference.md).

## The three limits

| Limit | Counts | Set by |
| --- | --- | --- |
| global | every worker of this state directory | `fleet.concurrency`; under `auto` 16 plus the `maxWorkers` of every SSH host |
| host | workers on that machine | `fleet.concurrency` for `local`, `maxWorkers` in `fleet.hosts` (default 2) for an SSH host |
| endpoint | workers and PanCode's own model requests on one server URL | see [Endpoint slots](#endpoint-slots-how-many-requests-a-server-gets) |

The main turn, compaction, memory, titles, the safety judge and other side calls of this process each hold an endpoint
slot while they run. So a server with one slot cannot serve a worker while the main agent waits for it.

## Endpoint slots: how many requests a server gets

The first of these that is known sets the limit:

1. `maxConcurrentRequests` on the connection.
2. The slot count a probe found, in this process or stored by an earlier one not more than 24 hours ago.
3. A default: 16 for `copilot-sdk`, no limit for vLLM, SGLang and cloud connections, 1 for every other local server.

| Server | What the probe reads |
| --- | --- |
| llama.cpp | `total_slots` of `/props`, or `--parallel` of the loaded model |
| LM Studio | the loaded model's `parallel` setting, else 1 |
| Ollama | always 1, because its API does not say; set `maxConcurrentRequests` |
| LiteLLM, OpenRouter | nothing: a model router has no limit unless `maxConcurrentRequests` sets one |

Two connections with the same scheme, host, port and path share one limit; a final `/v1` or slash makes no difference.
`localhost` and `127.0.0.1` count as two servers. When connections on one URL disagree, the stronger source in the list
above wins, then the smaller number. Slots do not reserve memory: requests that fit the slots may still not fit the
server's context or VRAM.

Discovered counts are in `<stateDir>/endpoint-slots.json`; delete it after a server restarted with fewer slots, or
shorten its lifetime with `PANCODE_ENDPOINT_SLOTS_TTL_MS`. Source: `src/domains/providers/endpoint-capacity.ts`.

## Dispatch admission messages and what to do

| Message contains | Meaning | Do |
| --- | --- | --- |
| `cannot open a worker slot while <n> foreground stream(s) hold(s) the slot(s)` | the main turn itself fills the server, so waiting would never end | point workers at a second server, or raise `maxConcurrentRequests` to the server's real slot count |
| `the main turn is using the only slot on endpoint` | the same for a run you started | run it again after the turn |
| `capacity exceeded (<n>/<limit> slots)` | a multi-worker plan needs more slots at once than exist | fewer workers in parallel, or a second server |
| `admission timed out after <n>ms waiting for` | the call's own deadline passed in the queue | wait, or start fewer runs |
| `the admission deadline had already passed` | the time went before the queue, not to a full fleet | give the call more time |
| `capacity unavailable` | the limit is below 1 | correct `maxWorkers` or `maxConcurrentRequests` |
| `admission queue full (256/256)` | too many waiting dispatches | wait |
| `held by <host>; if that process is gone: pancode session terminate <id> --force` | another machine that shares the state directory holds slots | run the command if that session is dead |
| `capacity is draining` | dispatch is drained | `pancode fleet admission open` |
| `this process could not renew its capacity leases` | the state file could not be written for a while | fix the disk or lock; it clears at the next success |
| `no longer in the shared admission store` | another process took the slot of a running worker; that worker is stopped | dispatch again after it settles |

## Queue order and waves

A waiting dispatch starts when a slot opens, is cancelled, or reaches its deadline; the queue has no timeout of its own.
Order is priority, then the plan's own order, then first come first served.

A call with several workers reserves the slots of its widest wave before the first one starts, so it cannot stop half
way for lack of room. Workers beyond the free slots run as later waves. A council on a one-slot server therefore answers
one member at a time. To make it faster, start the server with more slots (`llama-server --parallel 4`), set
`maxConcurrentRequests`, or put members on a second server.

## Admission state file: `dispatch-admission.json`

`<stateDir>/dispatch-admission.json` holds the leases (one per worker), the reservations of running plans, the drain
state and the prompt-cache lanes. All PanCode processes of one state directory share it under
`dispatch-admission.json.lock`.

| Value | Limit |
| --- | --- |
| lease renewal | every 10 s; it expires after 30 s when its owner cannot be shown to be alive |
| owner gone on this machine | its lease is freed at the next admission |
| owner on another machine | its lease is freed 60 s after it expires |
| reservation | 15 minutes once its owner is gone |
| leases | 1000 |
| waiting for the lock | 20 s, then the dispatch fails |

A file that is not JSON, as a power cut can leave one, is treated as empty. Damaged records of settled work are dropped.
A damaged record of live work, or a file with another schema version, refuses dispatch with the file's path;
`pancode doctor --fix` repairs it. Source: `src/domains/dispatch/capacity-lease.ts`,
`src/domains/dispatch/reservation-store.ts`, `src/domains/dispatch/admission.ts`.

Several machines may share one state directory. `local` slots count only on the machine that took them; the slots of
named hosts and of servers with a non-loopback URL count everywhere.
