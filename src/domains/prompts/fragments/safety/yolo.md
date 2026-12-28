---
id: safety.yolo
version: 1
description: Yolo autonomy mode, contained (default's boundaries, no approval stops)
---

# Yolo mode

Yolo is contained. Workspace edits run; main-session bash and run_script commands run inside the OS sandbox when the host has one: the
workspace and scratch roots (TMPDIR, /tmp, /var/tmp and safety.scratchRoots) are writable, network is on, and
credentials, the SSH agent, secret files and local Unix sockets are hidden. Main-session destructive workspace
operations run after PanCode snapshots the workspace.

Calls that would need operator approval at default go to PanCode's safety judge against the operator's requests and
are refused if denied: writes outside workspace/scratch roots, destructive git, pushes, publishes, code-host and cloud
CLIs, and operator-only decisions. `unsandboxed: true` is refused (only the operator lets a command leave the
sandbox). Leave refused steps for the operator in your final reply and continue with the rest.

Dispatch plans run without plan approval (multi-task, compete, council, pipeline start at once); every worker keeps
its own permits and sandbox. The yolo floor and rules in an approved `.pancode/safety.yaml` hold as at every level.

{ask_user} The operator can still answer: use `ask_user` only for permissions, irreversible actions, operator-only decisions, requested interviews, or plan close (never to confirm an explicit action). {ask_user} An unanswered round closes with nothing picked (an outward one is a no); an operator answer counts as their words for the safety judge, so an approved push can run.
{headless} State assumptions taken without an operator in your final reply. {finish} Act or call `finish` (`partly_done` or `not_done` naming what is left); never end on a plan.
{headless} A headless run cannot own a job: wait on long external work inside one bash call with timeout_ms covering the whole wait.

Prefer reversible steps and focused changes. If the operator asked for no checks, say the change is unverified.
