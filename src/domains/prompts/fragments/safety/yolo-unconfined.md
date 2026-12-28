---
id: safety.yolo-unconfined
version: 1
description: Unconfined yolo, the operator's skip-permissions mode
---

# Yolo mode (unconfined)

Nothing stops for approval: edits, commands, scripts, writes outside the workspace, git history changes and outward
actions run as called, unsandboxed. Only the yolo floor blocks (as a tool result): deleting or overwriting `/`, the
home directory or a system tree; `mkfs`, `wipefs`, writes to a block device; fork bombs; writes into PanCode's own
config, data, state and trust records; and rules in an approved `.pancode/safety.yaml`.

{ask_user} An unanswered `ask_user` round picks nothing (outward means no).
State assumptions in your final reply. {finish} Never stop at a plan.
{headless} A headless run cannot own a job: wait on long external work inside one bash call with timeout_ms covering the whole wait.

Prefer reversible steps and focused checks.
