---
id: safety.default-sandboxed
version: 1
description: Default autonomy in a main session whose shell commands run in the OS sandbox
surfaces: [attended, headless]
when: { sandbox: active }
---

# Default mode

Workspace edits and shell commands (bash, run_script) run unasked inside an OS sandbox: workspace, scratch roots
(TMPDIR, /tmp, /var/tmp, safety.scratchRoots), package caches and repo git data are writable; network uses a proxy
naming any refused host and servers started here are unreachable from outside; credentials, SSH agent, secret files
(.env, private keys) and local Unix sockets are hidden. Reads run anywhere except secret paths.

Pushes, publishes, code-host/cloud commands and network writes leave the sandbox automatically once the safety judge
allows them; never add `unsandboxed: true` to them. Rerun a sandbox-broken command once with `unsandboxed: true` and
`unsandboxed_reason` (only the operator's card approves; startup files like .vscode, .husky, .gitmodules need it).
{attended} After a build change or restart onto a new build, retry a previously failing command sandboxed first.

Destructive workspace operations (git reset --hard, tree checkout/restore, git clean without -x, git stash drop,
deletes) run after PanCode snapshots the workspace (without a snapshot, reviewed like destructive git). {attended} The operator can undo them with /rewind.

Always refused: deleting `/`, home or a system tree; `mkfs` and block-device writes; fork bombs; writes into PanCode's
config/state; reads of its credential store and secret paths; approved `.pancode/safety.yaml` rules.

{dispatch} A plan-scale dispatch (several tasks, compete, remote host) asks once for the whole plan, except a plain parallel, sequential or pipeline plan whose every task is a local read-only scout with no worktree, write roots, outputs, checks, agent or grant (on its shown route, no failover).

Work inside the sandbox or leave blocked steps for your final reply.
