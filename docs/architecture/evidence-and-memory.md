# Evidence, claims and memory records

PanCode keeps three kinds of durable record: the sealed evidence of each finished run, a ledger of what judged checks concluded (claims), and memory records that later sessions may see. This page describes the records and their commands; how memory behaves during work is in [Memory and lessons](../guide/proactive-memory.md). Code: `src/domains/evidence/`, `src/domains/claims/`, `src/domains/memory/`.

## Evidence CLI

`pancode evidence list` shows the runs on this host, and `pancode evidence inspect <runId>` shows one run's seal, outcome, checks, tags, trust line and findings. Every dispatched run is assessed when it settles, so there is nothing to build. Both take `--json`.

- A fleet root (`fleet-<hex>`) is a playbook run: `inspect` prints its seal, outcome and steps, and `list` counts roots apart.
- `inspect` exits 1 when the run is unknown, has not settled, or its seal was rejected. With `--json` it prints the document and exits 0 for the last two unless you add `--exit-code`. A usage error exits 2.
- A run without a settled record prints `error: run <runId> has no settled record: <reason>`.
- `inspect --json` also holds the task the run is an attempt of, with every attempt, its checks and what landed.

Evidence lives in the run's telemetry directory and expires with it ([retention](telemetry.md#retention)):

```text
<stateDir>/telemetry/runs/<runId>/
├── journal.jsonl     run.started … run.settled, evidence.assessed, run.sealed
├── objects/          the result and the finding texts
└── bundle.json       written by the seal
```

The seal shows that the record is unchanged since it was written. It is not a signature: someone who rewrites the whole directory can recompute it. See [Seals and bundles](telemetry.md#seals-and-bundles).

## Evidence tags

Each run gets tags from a closed list (`EVIDENCE_TAGS` in `src/core/telemetry/trust-vocabulary.ts`):

| Tag | Meaning |
| --- | --- |
| `timeout`, `auth-failure`, `missing-dependency`, `build-failure`, `test-failure`, `blocked-tool` | Failure causes; the only tags the failure histogram counts |
| `context-overflow`, `provider-transient`, `wrong-runtime`, `tool-loop`, `unknown` | Other reasons a run ended badly |
| `no-validation` | The run succeeded without a recorded check |
| `proxy-validation` | The run claimed a check PanCode did not observe |
| `independent-review`, `completion-evidence`, `context-provenance` | Something to know about that trust axis |
| `escalation` | A permission request was denied or timed out |
| `external-bypass` | An external agent ran with its own permissions |
| `run-seal` | The seal is missing or was rejected |
| `protected-artifact`, `destructive-cleanup` | A safety rule on a protected path or a cleanup |
| `external-approximation` | Reserved |

A run counts as a first-pass success when its first attempt succeeded without a `no-validation` finding.

## Canonical trust status

Trust is five separate facts about a run, never one score. `src/domains/evidence/trust-status.ts` derives them and `trust-projection.ts` words them the same way on every surface:

```text
sealed; grounded by host-verification; not independently reviewed; context recorded; completion evidenced
```

| Axis | Question | Wording |
| --- | --- | --- |
| Artifact integrity | Is the record unchanged? | `sealed`, `seal broken`, `seal unchecked`, `no run record` |
| Validation grounding | Which check was observed? | `grounded by <who>`, `validation failed by <who>`, `inferred: validation claimed, none observed`, `no validation observed` |
| Independent review | Did a second authority check it? | `independently reviewed: pass` or `fail`, `independent review inconclusive`, `review not independent`, `not independently reviewed` |
| Context provenance | Is it recorded what the worker was given? | `context recorded`, `context record invalid`, `context not recorded` |
| Completion evidence | What did the finish check observe? | `completion evidenced`, `completion unevidenced`, `completion limited`, `completion not recorded` |

One axis never raises another: a valid seal says nothing about tests, and a worker's own report never counts as validation. When the seal does not verify, validation and context read as not observed.

The tier next to it is `reviewed` (an independent review passed), `grounded` (a check was observed), `unverified` (sealed, nothing observed), `compromised` (broken seal, failed or only claimed validation, failed or correlated review, invalid context) or `unknown`.

### Which check decides validation

The host's own verification of the declared checks comes first. After it come checks the host saw the run execute, counted only since the run's last change, then the run's typed results. A host check that also failed on the unchanged base makes validation `unknown`, because the change did not cause it. A pass reused from another run, or a run whose checks were all skipped, is also `unknown`.

### Mutation reports

A `mutation-report` lists `mutatedPaths` and `validations`, and PanCode compares it with what the run did (`validateMutation` in `src/domains/agents/result-contract-builder-report.ts`). To pass, every path must have been written by the run, and at least one listed check must have exited cleanly after the last edit. A path that was refused, or neither written nor present, fails the contract. A check marked `"baseline": true` ran before the change and counts neither way. `pancode run --agent` exits 1 when the result fails.

## Redaction of secrets

PanCode replaces secret-shaped values with `[redacted:<kind>]` in run records, telemetry objects, memory records and requests to a memory model (`src/lib/secrets/redact.ts`). Session files under `<stateDir>/sessions/` are not changed.

It recognizes passwords and tokens in URLs, private-key blocks, tokens of AWS, GitHub, GitLab, Google and Slack, `sk-` keys, Slack and Discord webhooks, Telegram bot tokens, JWTs, `Authorization` values, and values assigned to names such as `API_KEY`, `token` or `password`. Counters such as `maxTokens` and calls such as `token = getToken()` stay readable.

### Command output

Output of `bash`, `run_script` and operator shell lines is masked before the model, the transcript, a log or a saved result sees it (`src/lib/output-mask/`). A credential of 8 or more characters that the command's environment holds, or that PanCode resolved, becomes `[redacted:known]`; other secrets are masked by their shape. Unquoted assignments that fit no other shape are left alone here, so source code stays readable.

## Memory CLI

`pancode memory` manages stored records. `pancode memory --help` lists every option.

| Command | Effect |
| --- | --- |
| `list [--approved-by operator\|guardian]` | Records with status, scope, evidence and regressions |
| `propose --from-evidence <runId>` or `--from-claim <prefix>` | Creates an unapproved record |
| `promote --from-handoff <path> [--entry <id>] --scope <scope>` | Creates unapproved records from a handoff snapshot |
| `approve <id>` | Approves and clears regressions |
| `reject <id>` | Clears the approval and marks the record rejected |
| `forget <id>...` | Removes; `--after 7d` sets an expiry, `--into "<text>"` replaces several with one, `--purge` deletes without undo, `--reason <text>` goes into the log |
| `undo <decisionId>` | Reverses that decision within 30 days; `log` shows the ids |
| `log` | Every decision made on records |
| `consolidate [--distill]` | [Tidies the store](../guide/proactive-memory.md#consolidate-the-store) |
| `scratchpad list\|export\|clear` | The [repository scratchpad](../guide/proactive-memory.md#repository-working-scratchpad); `clear` takes `--id <id>`, `--key <key>`, or `--yes` for all |

Usage errors exit 2, other failures 1.

| File | Content |
| --- | --- |
| `<dataDir>/memory/records.json` | The records, version 2, at most 500 |
| `<dataDir>/memory/decisions.jsonl` | The decision log |
| `<dataDir>/memory/lesson-use.json` | How often each lesson was shown and used |
| `<stateDir>/memory/banks/<sessionId>.json` | A parked session's task bank |

### Memory record fields

| Field | Meaning |
| --- | --- |
| `id` | `mem-` and 16 hex characters |
| `scope` | `global`, `repo`, `runtime` or `agent`. `language`, `task-family` and `hpc-domain` are valid but nothing reads them. |
| `lesson`, `appliesWhen`, `avoidWhen` | The text and its conditions |
| `evidenceRefs` | At least one, such as `command:`, `source:`, `claim:`, `session:` or `operator:` |
| `confidence` | 0 to 1 |
| `approved`, `approval`, `rejectedAt`, `lastVerifiedAt`, `expiresAt`, `regressions` | Lifecycle. A record with a regression stays out of the prompt until approved again. |
| `repository`, `runtime`, `agent` | Where it applies; exactly the field that matches the scope |
| `provenance` | Where it came from |

### Choosing a scope

| `--scope` | Needs |
| --- | --- |
| `repo` | `--repository <path>`: the canonical absolute path, no symlink |
| `global` | `--acknowledge-global` |
| `runtime` | `--runtime <id>`, which must occur in the source |
| `agent` | `--agent <id>`, which must occur in the source |

`propose --from-evidence` without a scope takes `repo` when the run worked in one repository, else `runtime`, `agent` or `global`.

### Operator-stated memory

What you tell PanCode to remember is stored as approved, with confidence 1, and comes first in the prompt. The phrases and commands are in [Tell PanCode what to remember](../guide/proactive-memory.md#tell-pancode-what-to-remember).

## Prompt injection rules

An approved record enters the `# Memory` section only when it passes all of these:

| Rule | Value |
| --- | --- |
| Scope | Main session: `global`, `repo`, and `runtime` for the active runtime. Workers and `pancode run --agent`: also `agent`. |
| Status | Approved, not expired, no regression, at least one evidence reference |
| Standing | Backed by a `command:` reference or approved by an operator, and it passes the [delivery check](../guide/proactive-memory.md#delivery-checks) |
| Relevance (main session) | It names an active file, or shares two distinctive words with the request. An approved repository lesson whose command is one of the project's checks needs neither. |
| Size | At most 5 records and 400 estimated tokens |
| Setting | `context.memory.surfaces.delivery` is not `off` |

Your own statements come first. The section stays as compiled until a compaction, a session switch or another recompile; later changes arrive in the turn as `# Memory update` or `[<id>] withdrawn. Do not use this memory record.`

### Repository-scoped identity

A repository record applies to the canonical path of the repository root, plus its root commit when known. Subdirectories, symlinks and registered linked worktrees share it. A repository moved to another path no longer matches its records.

```json
"repository": { "kind": "canonical-path", "key": "/canonical/repository/path", "fingerprint": "<root commit id>" }
```

## Claims ledger

A claim records what one judged check concluded and under which conditions. `pancode claims` lists the claims of the current project, and `pancode claims show <id-prefix>` prints one. Agreement within the tolerance is not proof that a result is right.

- **What is recorded**: `reproduce` and `numeric-compare` checks, run by `verify` in the main session or by host verification of a worker. Other checks, crashes, timeouts and a worker's own `verify` record nothing.
- **Where**: `<stateDir>/claims/<sha256 of the repository root>.jsonl`. Linked worktrees share the log of their main checkout. A checkout whose `.git` file names a worktree the main repository does not know records nothing.
- **Seal line**: a claim from host verification is `verified` when the run it cites is sealed with the same result, else `unverified`, and then it cannot back memory. A `verify` claim from the main session cites no run.

### Claim statuses

| Status | Meaning |
| --- | --- |
| `standing` | Nothing speaks against it |
| `superseded` | A later run of the check had other conditions, such as a new commit |
| `contested` | A run under the same conditions reached the opposite verdict |
| `retired` | A pass that a later failure under the same conditions overturned |

A claim made at another commit than HEAD is also shown as stale. The working tree is not one of the compared conditions of `numeric-compare`, so an uncommitted edit can contradict an earlier result. When a pass is overturned, memory records citing it get a regression.

A failed review of another worker's post is kept as a dispute. It is inferred, changes no status and never backs memory.

### Claims given to the main agent

When the task text, a `verify` call or a touched file concerns a check with an open contradiction or a superseded claim, the main agent gets a short note, once per session for each state. Workers get none.

### Hypotheses

A `pancode.hypothesis-slate.v1` JSON file written in the main session, or accepted from a worker, records hypotheses that each name a check. Their status comes from the ledger, not the file: `proposed`, `tested` (ran without a verdict), `supported` or `refuted` by the latest judged run. The literature plugin writes such files ([Science plugins](../guide/panhub.md#science-plugins)).

### Export, import and compact claims

- `pancode claims export [--check <id>] [--out <file>]` writes the project's claims without disputes and imports.
- `pancode claims import <file>` adds another project's claims as inferred. They never affect this project's statuses or memory.
- `pancode claims compact [--prune-superseded-before <date>] [--dry-run]` removes repeats and moves unreadable lines to `<digest>.quarantine.jsonl`.

Past 4,096 claims, the oldest superseded ones that nothing refers to move to `<digest>.evicted.jsonl`.
