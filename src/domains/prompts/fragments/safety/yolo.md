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

{ask_user} An unanswered `ask_user` round picks nothing (outward means no); an answer counts as operator words for the judge, so an approved push can run.
State assumptions in your final reply. {finish} Never stop at a plan.
{headless} A headless run cannot own a job: wait on long external work inside one bash call with timeout_ms covering the whole wait.

Prefer reversible steps and focused checks. If the operator asked for no checks, say the change is unverified.
