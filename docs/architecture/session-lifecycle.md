# Session lifecycle

A session is one conversation, stored as an append-only file that can be resumed, branched, handed off, exported or attached to. This page says what is on disk and what each operation does. Commands and flags for daily use are in [Commands and modes](../guide/commands-and-modes.md#resuming-sessions); compaction is in [Context continuity](../guide/context-continuity.md).

The code is `src/engine/session.ts` (files) and `src/domains/session/` (everything else).

## Where a session is stored on disk

```text
<stateDir>/sessions/<cwdHash>/<sessionId>/
  meta.json        # session metadata, rewritten atomically
  current.jsonl    # the conversation, append-only
```

- `<stateDir>` is PanCode's state directory ([Artifact placement](artifact-placement.md)). `<cwdHash>` is the first 16 hex characters of the SHA-256 of the absolute working directory.
- A session id is 12 letters and digits. Turn ids inside the file are UUIDv7.
- Directories have mode `0700` and files `0600`.
- Token counts, prompt compiles and what each request sent are not here but in the session's journal, `<stateDir>/telemetry/sessions/<sessionId>/journal.jsonl` ([Telemetry](telemetry.md#journals)).
- Text you typed but did not send is in `<stateDir>/drafts/<sessionId>.json`.

`pancode session show <session> --transcript` prints a session; `pancode session list` and `session history` find its id.

## meta.json fields

| Field | Meaning |
| --- | --- |
| `id`, `cwd`, `cwdHash`, `createdAt` | Identity, and where the session was started |
| `endedAt` | `null` while the session is open, or when its process died before closing it |
| `connection`, `model` | The route at session start. Later switches are `modelChange` entries in the ledger. |
| `sessionFormatVersion` | `7`. No other version can be opened. |
| `owner` | `pid`, `host` and `birth` of the process that last opened the session for writing |
| `parentSessionId`, `parentTurnId` | Set on a fork |
| `pinnedLeafTurnId` | The turn `/tree` switched to, until the next message |
| `lastCheckpointAt`, `lastCheckpointReason` | The last forced save: `shutdown`, `context-summary`, `restart`, `move`, `close`, `fork` or `handoff` |
| `skillActivations`, `workspace`, `pancodeVersion`, `build`, `platform`, `nodeVersion` | Loaded skills, the project as it was at the start, and the build that wrote the session |

The name, labels, first message, message count and last activity shown in lists are read from `current.jsonl`.

## current.jsonl: ledger entry kinds

The first line is the header: `{"type":"session","version":7,"id":...,"timestamp":...,"cwd":...}`, with `parentSession` and `parentTurnId` on a fork. Every other line has `kind`, `turnId`, `parentTurnId` and `timestamp`. The types are in `src/domains/session/entries.ts`.

| Kind | Content |
| --- | --- |
| `message` | `role` is `user`, `assistant`, `tool_call` or `tool_result`. A user message can also hold the text you typed before a template expanded it. |
| `bashExecution` | A shell command you ran with `!` |
| `custom` | Typed data by `customType`: `handoffSeed`, `handoffNote`, messages the host added (`pancode.host-insert`), step templates (`pancode.step-chain`) and extension data |
| `modelChange`, `thinkingLevelChange` | A new route or thinking level |
| `compactionSummary` | A summary, and the first turn kept after it |
| `contextEviction`, `contextRecall` | [Evicted and recalled results](context-working-set.md#session-records-for-evictions-and-recalls) |
| `sessionInfo`, `label` | The session name, or a bookmark on a turn. The last one wins. |
| `taskLedger`, `decisionLedger` | A full copy of the task board or of settled decisions, after each change |
| `workerRun` | Ids of a dispatched run, never its output |
| `skillActivation`, `protectedArtifact` | A loaded skill, or a path protected from later writes |

Only messages, operator commands, summaries and some custom entries reach the model.

## Crash safety of the session file

- Each entry is written as a whole line before PanCode goes on. It is synced to disk within 500 ms, and at once on a checkpoint or exit.
- A torn last line after a crash is skipped with a warning.
- A session has one writer. The `owner` in `meta.json` decides who that is, so a session cannot be open in two processes.
- Protected artifacts are first written to `<stateDir>/protected-artifact-pending/` and restored from there if PanCode dies before the ledger has them.

## Errors when a session cannot be opened

| Message | What to do |
| --- | --- |
| `session <id> is open in another process (pid <n> on <host>); end it there first or run pancode session terminate <id>` | Close it there or terminate it. With a stale heartbeat, or no readable live record, the message says `--force`. |
| `session was written by a newer PanCode (format version <n>, this build reads version 7): <path>. Upgrade PanCode to resume this session.` | Upgrade |
| `session metadata has an unsupported format version ...` | An older format. `pancode session remove <id>` removes it. |
| `session ledger contains an unreadable entry (<cause>): <path>` | The same |

A session that cannot be read is listed as unreadable and does not hide the others. A refused resume leaves the current session open.

## New session, resume, fork and handoff compared

| Operation | Session | What the model sees | Working directory |
| --- | --- | --- | --- |
| `/new`, a fresh start | A new id | Nothing from before, except approved memories and one line naming the last session here | The terminal's |
| `/resume`, `pancode --resume`, `--continue` | The same id and file | The conversation along the active branch | The recorded one, or [a fallback](#resume-when-the-working-directory-is-gone) |
| `/fork`, `pancode session fork`, `--fork` | A new id with a copy of the branch | The conversation up to the chosen turn | The parent's |
| `/handoff <goal>` | A new id | One reviewed document and the loaded skills | The current one |

If you change the session while a turn runs, PanCode cancels that turn first, saves what it produced, and puts queued follow-ups back in the editor.

## What a resume restores

- The conversation along the active branch, with evictions and summaries still in force, the task board, the decisions and the loaded skills.
- The last recorded connection, model and thinking level, for this session only. An explicit route flag wins. When the connection no longer exists, the current route stays and a notice says so.
- Usage totals from the session's journal.
- Text you had typed but not sent.

`--continue` and the picker offer only sessions in which the model answered or called a tool. A headless resume that fails exits with code 2 instead of answering without the history.

## Resume when the working directory is gone

When the recorded directory is missing or not a directory, the terminal asks:

- **Continue here** uses the terminal's directory for this process. The recorded directory stays, so the next resume asks again.
- **Fork here** copies the session into a new one recorded in the terminal's directory.
- **Cancel** returns to the session that was open before.

`pancode run --resume` cannot ask and fails.

## Branches in one session with /tree

Messages form a tree through `parentTurnId`, and the active branch is the path from one leaf to the root. `/tree` moves to another turn without deleting anything: the next message continues from there. The choice is stored as `pinnedLeafTurnId`, so it survives a restart. The transcript, usage totals, evictions, the task board and exports all follow the active branch.

## What a fork copies

`/fork` lets you pick an assistant turn. The new session gets every entry on the branch up to that turn, and evictions and recalls recorded until the branch went on. A summary written later is not copied, because it covers messages the fork does not have. The parent file stays as it was, and later messages go only to the fork.

`pancode session fork <session> [--at <turnId>]` does the same from the shell, also for a session that is open elsewhere.

## Handoff to a new session

`/handoff <goal>` asks the chat model for the session's decisions, facts, files, commands and open questions, shows the document for review and edit, then starts a new session with it. Esc cancels and writes nothing.

- The goal needs at least 12 characters and must say something; `continue`, `next` or `proceed` is refused. So is a handoff while a turn runs.
- A file the session never read, searched or changed is listed under `Unconfirmed files`, even when it exists on disk.
- Decisions already on the decision board win over what the model extracted.
- Limits: 24 decisions, 32 facts, 48 files, 16 commands, 16 questions, 512 bytes each. Longer text ends in `…[truncated]`.
- Loaded skills and data-flow restrictions go along. The old session gets a `handoffNote` naming the new one. No memory is written.
- When the conversation changed since the document was drawn, the handoff is refused with `the conversation changed since this document was drawn; nothing was written`.

## Delete a session

`pancode session remove <session>` deletes the session directory, its unsent draft, its saved memory bank, the state extensions kept for it, and its agent ledger unless a fork still reads that. It refuses a session that is open, one that has forks, and one that never ended and names no owner. The telemetry journal has its own rules ([Telemetry](telemetry.md)).

## Export a session

- `/export [path]` writes the active branch to `.pancode/exports/<sessionId>-<date>.html`, a self-contained page of at most 2 MiB; longer transcripts are cut and say so. A path ending in `.md` gives Markdown.
- `/export --prompts` and `pancode session prompts [<session>]` write only your own messages, with time, model and changed files, as Markdown.
- `pancode session export <session> --format md|html|jsonl` does it from the shell.

## Follow a session's state from a script

`pancode --session-file <path>` keeps a JSON file with the state of the interactive session: `working`, `idle`, `awaiting-approval` or `awaiting-answer`, updated at every change. On exit it holds `state: "ended"` with `outcome` (`quit`, `interrupted` or `crashed`), exit code, usage and models. `sessionId` is null until the first message.

## Attach protocol v2

A session opened with `/attach`, or started with `--attach observe|approve|pair` (interactive, `run` or `acp`), listens on the owner-only Unix socket `<stateDir>/live/<sessionId>.attach.sock`. How to use it is in [Attach to a running session](../guide/panes-and-files.md#attach-to-a-running-session); this section is for whoever writes a client. The wire types are in `src/domains/attach/protocol.ts`.

Each line is one JSON object `{"v":2,"type":...}`. The client starts with `hello` and a `role`, and holds the lower of that role and the host's ceiling.

| Role | Commands |
| --- | --- |
| `observer` | `hello`, `brief`, `control.view`, `control.handover`, `control.reclaim`, `control.stop`, `bye` |
| `approver` | Also `approve`, `deny`, `reply`, `ask`, `talk`, `talk.cancel`, `page.ack` |
| `pair` | Also `say`, `interrupt` |

- After `hello` the host sends the role and its commands, the last 200 transcript blocks, the status, and open approvals, questions and pages. Then come live events such as `block`, `status`, `approval.open`, `question.open`, `page`, `talk.delta` and `event`.
- `control.handover` and `control.stop` need the `grantId` of the client that holds input control.
- Limits: 16 KiB per client line, 8 KiB per message, 2,000 characters per transcript block. The host drops a client after 8 refused or malformed commands.
- A page from the `page_operator` tool has at most 200 characters and expires after an hour; ten unread pages are kept.
- When the terminal changes session, the socket closes and a new one opens for the next session.

### talk: spoken check-ins beside the running turn

`talk` is answered by a separate model round on `routes.comms`, which is the main model by default, so the running turn is not interrupted. The reply streams as `talk.delta` and ends with one `talk.done`. When you ask for a change, the round passes it to the session as a `say`, which needs the `pair` role. A client can have one `talk` at a time; `talk.cancel` stops it (`src/domains/attach/comms.ts`).

## Agent mail between sessions

Sessions exchange messages and tasks through the `agents` tool. Who may write to whom, and when mail is read, is in [Tool usage](../guide/tool-usage.md); mail between machines is in [Fleet dispatch](../guide/fleet-dispatch.md#cross-session-agent-mail-workspace-sharing-and-task-watching).

Each session's mailbox is `<stateDir>/mailbox/<sessionId>/`, with `incoming/`, `claimed/`, `receipts/` and `owner.json`. It holds at most 256 unread messages, and receipts for 48 hours. The code is `src/lib/mailbox/`, `src/domains/agentives/` and `src/session-control/mail-delivery.ts`.
