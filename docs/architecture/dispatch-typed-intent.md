# Dispatch intent: paths, limits and refusal codes

`intent` on a `dispatch` call says which files a task reads and writes, what it must produce and which checks the host
runs afterwards. What the host does with the checks and how write roots are enforced is in
[Fleet dispatch](../guide/fleet-dispatch.md#typed-intent-and-host-run-verification). A refused call starts no worker, and
its message begins with one of the codes below. Source: `src/domains/dispatch/intent.ts`,
`src/domains/dispatch/intent-compatibility.ts`, `src/domains/dispatch/scout-workspace.ts`.

## Intent fields and path rules

| Field | Effect | Paths |
| --- | --- | --- |
| `read_roots` | a relative path selects project rules and context and grants nothing; an absolute one asks for [read access outside the workspace](#granted-read-roots) | relative, or an absolute directory outside the workspace |
| `write_roots` | the only files the worker may change | relative |
| `relevant_paths` | selects project rules and context | relative |
| `expected_outputs` | files the task must produce, inside the write roots | relative files, never `.` |
| `verification` | `{check, timeout_ms?}`; `check` is an id that `verify` lists, never a command | |

- A write root covers itself and everything below it, with or without a final slash. In `read_roots` and
  `relevant_paths`, `src/` is the whole tree and `src` that one path.
- `..`, backslashes, globs and absolute paths are refused, except the absolute read root.
- `.` in a list is dropped. As a write root it means no limit: `write_root_dot_unconfined`.
- At most 32 entries per list, 512 bytes per entry, 8 checks.
- `timeout_ms` cannot be longer than the check's own timeout, and at least 1000 is used. `{check: "none"}` counts as no
  check.
- `version` may be omitted; only `2` is accepted. Any other key is refused.

In a batch, each task's `intent` overlays the call's `intent` and may only narrow it. A read-only dispatch may not
declare write roots. An ACP agent is refused write roots, because PanCode cannot enforce them there.

```json
{
  "agent": "coder",
  "intent": { "read_roots": ["src/"], "write_roots": ["src/domains/"] },
  "tasks": [
    { "task": "Refactor the ledger hub.", "intent": { "write_roots": ["src/domains/dispatch/"] } },
    { "task": "Refactor rule selection.", "intent": { "write_roots": ["src/domains/context/"] } }
  ]
}
```

## A task without intent: paths inferred from the text

Without `intent`, PanCode reads paths from the task and the briefing. They only select project rules and context; they
never give or limit write access. An absolute path inside the workspace is read as relative. An absolute path outside
it, or a malformed path, refuses the call; declare the intent instead. With `intent`, paths in the text have no
effect. `pancode run --agent` and `/run` have no intent.

A playbook step declares `writes:` instead, which is checked after the step
([Per-step write boundaries](../guide/fleet-dispatch.md#per-step-write-boundaries)).

## Intent refusal codes and notices

| Code | Cause |
| --- | --- |
| `intent_malformed` | not an object, or an unknown field |
| `intent_version_unsupported` | `version` is not 2 |
| `intent_path_absolute` | an absolute path where a relative one is needed, an absolute read root inside the workspace, or a `cwd` outside it for an agent other than a read-only explorer |
| `intent_path_escapes_root` | `..` leaves the repository |
| `intent_path_malformed` | a path breaks the rules above |
| `intent_path_over_cap` | too many or too long entries |
| `intent_outputs_outside_write_roots` | an expected output is outside every write root |
| `intent_write_without_authority` | write roots on a read-only request |
| `intent_scope_widening` | a task's intent reaches outside the call's intent |
| `verification_malformed`, `verification_over_cap` | not `{check, timeout_ms?}`, or more than 8 |
| `verification_check_undeclared` | no such check; the message lists the declared ones |
| `gate_and_intent_verification_conflict` | `gate` together with `intent.verification` |
| `scope_path_absolute`, `scope_path_malformed` | the same faults in the task or briefing text |
| `external_read_root_invalid` | an outside directory is missing, is a file or is protected |
| `external_read_write_scope` | an external Scout with writes, outputs, checks or a task worktree |
| `external_read_mode_unsupported` | an external Scout in a pipeline, sequence or review; only independent parallel tasks |
| `external_read_approval_required` | nobody approved the outside directories |
| `task_spans_repositories` | declared paths lie in two repositories; dispatch one task for each |
| `task_forbids_writes` | the task says to write no file, but the agent (`architect`) delivers one |

Notices do not stop the run: `write_root_dot_unconfined` (no limit, see above), `write_roots_checks_withheld` (write
roots without a sandbox or task worktree, so the worker has no `bash` and `verify`), `write_roots_overlap`, and
`inferred_scope_parent_tokens` (the text named paths with `../`).

## External Scout read

A read-only Scout works in another checkout when its task sets `cwd` to that directory. The directory is then its whole
workspace, its paths are relative to it, and it follows that repository's own handbook
([Sister repositories](worker-context.md#sister-repositories)). It may detach, but only as an independent parallel task
without writes, outputs, checks or a worktree.

## Granted read roots

Any agent may read directories outside the workspace that `intent.read_roots` names by absolute path. It stays in its
own workspace and can never write there. These are refused as `external_read_root_invalid`: the filesystem root, `/proc`,
`/sys`, `/dev`, `/run`, `/etc`, the home directory itself, a directory that contains the workspace, PanCode's config and
state, and a directory that is, or holds within four levels, a credential store. A tree too large or not readable enough
to check is refused too.

### Approval of outside directories

One card per dispatch call asks for all outside directories of its tasks, Scout checkouts included, at every autonomy
level. A refused, unanswered or impossible approval rejects only the tasks that read outside; the others run. Headless
runs, workers and contained `yolo` cannot ask, so those tasks are refused there.

## Architect plan path

`architect` writes one plan file, `.pancode/artifacts/PLAN.md` by default. Another file under `.pancode/artifacts/` is
chosen by `expected_outputs` with exactly one file, or by a write root there: a directory gives `<directory>/PLAN.md`, a
`.md` path is the file itself. Several candidates, a path elsewhere or a symlink out of that folder are refused with a
message that starts with `dispatch: agent 'architect'`.
