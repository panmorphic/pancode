# File and protocol versions PanCode reads

PanCode reads exactly one version of each file format and protocol, and converts nothing. A file of another version is refused or ignored, never rewritten. Below is what you see and what to do. A number that is not here is in the source file named, as a constant ending in `_VERSION` or a literal `version`.

## Files you write: which version number to use

| File | Version | Message for another version |
| --- | --- | --- |
| `settings.yaml` | 2 | `expected 2, got <v>, and only version 2 is read; to start over, move this file aside`, or for a higher number, to run `pancode upgrade` |
| Playbook (`playbooks/*.md`) | 5 | `playbook <path>: version must be 5` |
| Agent recipe (`agents/*.md`) | 1 | `version must be the supported integer 1` |
| `mcp.yaml` | 1 | `unsupported version <v>; supported version is 1` |
| `.pancode/verifiers.yaml` | 2 | `version must be 2` |
| `.pancode/validation.yaml` | 1 | `unsupported version <v>; supported version is 1` |
| `.pancode/safety.yaml`, `.pancode/quality.yaml` | 1 | `version must be 1` |
| Performance baseline of a `perf-budget` check | 2 | `version must be 2; record it again with pancode verifiers baseline <id>` |
| Plugin manifest | `manifestVersion: 1` | `PanCode plugin manifestVersion must be 1` |

## A session of another version does not open

This build reads session format 7 (`CURRENT_SESSION_FORMAT_VERSION`, `src/engine/session.ts`). Listing and opening check it.

- `session was written by a newer PanCode (format version <n>, this build reads version 7)`: run `pancode upgrade`.
- `session metadata has an unsupported format version (expected 7, got <n>)`: this build cannot open it. The message names `pancode session remove <id>`, which deletes the session.

## Stores that refuse another version

| Store | Version | What happens, and the way out |
| --- | --- | --- |
| Memory, `<dataDir>/memory/records.json` | 2 | A newer one: `memory store version <n> is newer than this build supports (2)`; upgrade. Another: `memory store invalid`. Memory commands fail and no memory reaches the prompt. PanCode never touches the file. |
| Single unreadable memory records | | Skipped, and dropped by the next write. `pancode doctor` shows them, `--fix` drops them now. |
| Agent notes, `<stateDir>/memory/scratchpad/` | 1 | `unsupported version <v>`; only that repository's notes fail |
| Task list, `.pancode/user-tasks.json` | 1 | `user tasks file failed schema validation: <path>` |
| Plugin and extension installs, `state.json` | 1 | `state must be a version 1 object`. A single bad record is left out; `pancode doctor --fix` drops it, then install the pack again |
| `<configDir>/mcp-trust.json` | 1 | `trust state must be a version 1 object`; project servers stay unapproved |
| Dispatch capacity, `<stateDir>/dispatch-admission.json` | 2 | `dispatch capacity store has an invalid schema (expected version 2)`; no worker starts. `pancode doctor --fix` resets it. |
| Gate decision, `<stateDir>/gate-decisions/<id>.json` | 2 | `unsupported gate decision version`; the decision does not count |

## Files that are ignored and written again

Another version counts as missing, and nothing has to be done: the code index `.pancode/codemap.json` (5), `.pancode/state.json` (1), host verification results (4) and base replays (3), the fleet preflight (6; SSH hosts are refused until `pancode doctor --fix` runs it again), workspace snapshots (2; the session shows none), task banks (1), and everything in the cache directory.

An approval from `pancode config trust` of another version than 2 counts as no approval: approve again.

## PanCode on two machines: worker and mail protocol versions

| Protocol | Version | Message |
| --- | --- | --- |
| Worker | 5 | `worker protocol <n>, parent 5: the worker is older; upgrade PanCode on the worker host`, or `this parent is older; upgrade PanCode on this machine` |
| Worker spec | 13 | `WorkerSpec version <n> is not one this worker reads (it reads 13)`; upgrade the older side |
| Agent mail relay | 3 | `this host speaks mail relay protocol 3, the lead speaks <n>` |
| `session attach` | 2 | `this host speaks attach protocol v2`, code `unsupported-version` |

## MCP protocol versions

The client offers `2026-07-28` first (`server/discover`), then `2025-11-25` in `initialize`. It accepts an answer from `2024-11-05` to `2025-11-25`. A server that rejects the probe's version and does not list `2026-07-28` does not connect. Code: `src/domains/mcp/protocol.ts`.

## Telemetry and exchange formats

| Format | Version | Another version |
| --- | --- | --- |
| Journal record (`src/core/telemetry/events.ts`) | per kind | Skipped and counted |
| Share archive, `pancode.telemetry.share` | 1 | `not a version 1 share manifest` |
| Claims log line | 1 | Skipped, counted, kept in the file |
| `--session-file` record, `run_script` manifest | 1 | Yours to check when you read it |

How a sealed scope is verified is in [Telemetry](telemetry.md).
