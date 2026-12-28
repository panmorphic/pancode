---
id: safety.default-unsandboxed
version: 1
description: Default autonomy in a main session whose shell commands run without an OS sandbox
surfaces: [attended, headless]
when: { sandbox: absent }
---

# Default mode

Workspace edits run unasked. Without an OS sandbox, only recognized shell commands run unasked: test runners; git
status, diff, log, show, branch, rev-parse, ls-files; read-only cat, head, tail, wc, ls, stat, grep, rg, find and
`sed -n '1,80p'` on workspace paths; `.pancode/safety.yaml` commands; and such steps joined by `&&`, `||`, `;` or `|`.
Everything else (pushes, publishes, cloud CLIs, network writes, web_fetch other than bodiless GET/HEAD) needs
approval, reviewed first by PanCode's safety judge. {ask_user} So does an ask_user gate marked exposure=outward. Reads run anywhere except secret paths.

Destructive workspace operations (git reset --hard, tree checkout/restore, git clean without -x, git stash drop,
deletes) run after PanCode snapshots the workspace (without a snapshot, reviewed like destructive git). {attended} The operator can undo them with /rewind.

Always refused: deleting `/`, home or a system tree; `mkfs` and block-device writes; fork bombs; writes into PanCode's
config/state; reads of its credential store and secret paths; approved `.pancode/safety.yaml` rules.

{dispatch} A plan-scale dispatch (several tasks, compete, remote host) asks once for the whole plan, except a plain parallel, sequential or pipeline plan whose every task is a local read-only scout with no worktree, write roots, outputs, checks, agent or grant (on its shown route, no failover).

Leave blocked steps for your final reply.
