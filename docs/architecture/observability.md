# /views

`/views` opens a read-only viewer in the terminal for everything a session produced: diffs, commands, worker runs, evidence, files, decisions. `/views <id-or-filter>` opens it filtered. `/views verify <runId>` checks one run without opening it. ACP clients and the GUI read the same data through `_pancode/artifacts/list` and `_pancode/artifacts/read` ([ACP](acp.md)).

Code: `src/session-control/view-artifacts.ts` and the folder beside it (contents), `src/interactive/view/view-overlay.ts` (screen).

## Keys in /views

| Where | Keys |
| --- | --- |
| List | `Up`, `Down` select; `Tab`, `Shift+Tab` next or previous category; typing filters; `Ctrl+U` clears the filter; `Enter` opens the item; `Esc` clears the filter, then closes |
| Item | `Up`, `Down` or `k`, `j` line; `PgUp`, `PgDn` or `Ctrl+U`, `Ctrl+D` page; `Home`, `End` or `g`, `G` ends; `n`, `p` next or previous item; `i` details and origin; `v` verify the run; `o` open the file in your editor; `Esc`, `Left`, `Backspace` or `/` back to the list |

## Filter /views

Every word must occur in the item's id, category, title, description, run, session, tool, path or text. `run:abc1234` shows one category and selects that id. These words alone show a whole category: `changes`, `board`, `transcript`, `message-path`, `task-ledger`, `workspace`, `protected-artifact`, `compaction`, `prompt-manifest`, `audit`.

## What /views lists

In this order. "This session" means the data exists only while the session runs.

| Category | Contents |
| --- | --- |
| Diffs & checks (`changes`) | Tool calls that changed files or ran commands; this session |
| Board views (`board`) | The [board](board-views.md) |
| Transcript details (`transcript`) | Errors, thinking and other tool calls, uncut; this session |
| What happened to your messages (`message-path`) | The newest 200 messages and their state: queued, held, delivered, removed; lengths, no text |
| Accountability (`accountability`) | Success figures over the listed runs, below |
| Evidence bundles (`evidence`), Run records (`run`) | Assessment and record of each finished run, from its sealed journal |
| Dispatch outputs (`dispatch`) | Every run in the run list |
| Task ledgers (`task-ledger`) | Task-board goals and the checks they need, per turn |
| Workspace outputs (`workspace`) | The latest `artifact`, `write` or `edit` of each file on this branch. A file that is gone shows `file no longer on disk`; a path that leads outside the workspace is refused |
| Tool outputs (`tool-output`) | Long outputs kept in `<stateDir>/scratch/` |
| Screenshots (`screenshots`) | Screenshots that tool calls named; drawn where the terminal can |
| Protected artifacts (`protected-artifact`) | Files protected by a validation |
| Compaction summaries (`compaction`) | Summaries of older history |
| Prompt manifests (`prompt-manifest`) | Hash, size and sections of each compiled system prompt, no text |
| Safety audit rows (`audit`) | The newest 200 safety and permission decisions |

## Verify a worker run in /views

`v` on a run record or `/views verify <runId>` checks that the run has a readable journal, that it settled, that its seal matches its files ([Verify](telemetry.md#verify)), and that its trust status is not compromised: a failed integrity check, a failed or ungrounded validation, a failed or not independent review, or invalid context.

A valid seal with compromised trust gives a warning. A run that is missing, not settled or not matching its seal gives an error. On the command line: `pancode fleet verify <runId>`.

## Accountability figures

They cover this session's runs and other runs in the same project.

| Line | Counts |
| --- | --- |
| `first-pass success: <n>/<runs> (<pct>%)` | Runs that succeeded without a retry and without compromised trust. A run that changed something also needs validation evidence; one that only read does not |
| `unverified successes: <n>` | Successful runs with no or only indirect validation |
| `ungrounded claims: <n>` | Validation claims with no matching command |
| Top failure causes | Up to eight of `timeout`, `auth-failure`, `missing-dependency`, `build-failure`, `test-failure`, `blocked-tool` |
