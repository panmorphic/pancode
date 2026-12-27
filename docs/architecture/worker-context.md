# Worker context: what a worker knows at its start

A worker starts a new conversation. It gets its own system prompt, the task, and the messages below, and nothing of your
session's transcript unless the dispatch asks for `fork` or `splice`. Inherited context never gives tools, write access
or autonomy.

## `context` on a dispatch: isolated, fork or splice

| Mode | The worker gets | Works on |
| --- | --- | --- |
| `isolated` (default) | no session messages | every worker |
| `fork` | the whole model-visible history of the session | native workers only |
| `splice` | selected text: all your messages, tool errors, and the newest matching tool results | every worker |

```json
{
  "agent": "researcher",
  "task": "Investigate the parser failure and cite the source lines.",
  "context": { "mode": "splice", "paths": ["src/parser"], "max_tokens": 8000 }
}
```

- `max_tokens` is 256 to 262144; a splice uses 8000 by default. The inherited part may not exceed 504 KiB. PanCode refuses
  what does not fit and never trims it.
- `paths` picks tool results by the path in their arguments; without it the intent's paths count, without those every
  result. `refs` picks messages: `tool:<call id>` or `message:<index>`. Each holds 1 to 64 entries.
- A splice contains the main agent's own text only through `refs`, and never its reasoning.
- In a batch, `context` is the default and each task may replace it.
- The history is taken when the call is admitted. A tool round that is still open and aborted replies are left out.
  Retries reuse the same copy.

| Message | Do |
| --- | --- |
| `worker context: fork exceeds its token or byte budget` | use splice, or a larger `max_tokens` |
| `worker context: required user context, errors and explicit refs exceed splice budget` | raise `max_tokens`, or send a briefing instead |
| `worker context: splice cannot preserve required user images` | use fork, or a briefing |
| `worker context: unknown refs in this snapshot` | the ref is not in the session's current history |
| `worker context: initial request leaves insufficient context headroom` | the fork does not fit this worker's model; use a smaller splice |

The inherited copy is stored in `<stateDir>/context-seeds/<hash>.json`, readable only by you, for 90 days. It is as
sensitive as the session. Source: `src/domains/context/worker/select.ts`.

A fork on the same connection and model as the parent repeats the parent's prompt byte for byte on `anthropic-messages`,
`openai-completions` and the two Google APIs, so the provider's cache serves it.

## Messages a worker receives before its task

Each comes only when it applies, in this order. Source: `src/domains/dispatch/worker-dynamic-prompt.ts`.

| Message | Content |
| --- | --- |
| inherited context | the fork notice, or the splice text |
| project orientation | codemap, orientation and wiki notes, at most 2,400 characters; only for `projectContextTier: bounded` |
| project context | the handbook rules for this worker's role and paths, at most 6,000 characters; a handbook without sections gives its first 1,500. Only for `bounded`. |
| workspace | its root and top-level entries, and whose task worktree it is |
| external read roots | the approved outside directories |
| safety posture | permit, approval routing and sandbox |
| read-only notice | for a read-only run |
| turn scope | limits you set for this turn |
| withheld | capabilities it asked for and did not get |
| requirements | `expected_outputs` and `verification` of the intent |
| plan contract | where `architect` must write |
| compete stance | for a compete candidate |
| memory | the approved memory section |
| answer budget | how long its answer may be |
| briefing | the dispatching agent's `briefing`, marked as untrusted data |
| ledger board | what other workers in this workspace claimed and found, marked as untrusted data |
| run limits | its time and tool limits |
| predecessor handoffs | outputs of the playbook steps it depends on |
| pipeline input | the previous step's answer, at most 12,000 bytes, head and tail kept |

A rule bound to a path that did not fit is offered when the worker first reads or edits a matching file. A CLI peer
(Claude Code, Codex, Pi, OpenCode) gets the rules in another way, see
[Repository instructions on a headless peer](../guide/interop.md#repository-instructions-on-a-headless-peer). A worker
gets no extension tools and no pinned context blocks.

## `worker_context_exhausted`: when a worker's context fills

A native worker checks the size before every request, with `context.compaction.threshold` of its model's window and room
for the answer as limits. Over it, PanCode replaces older read results with short markers, down to
`context.workingSet.target`. Your messages, errors, edits and the last two rounds stay as long as anything else can go.
The worker can fetch a replaced result again with `context(scope="recall")`. The originals are in
`<stateDir>/context-observations/<runId>/` for 90 days after the run.

The run ends with `worker_context_exhausted` when that is not enough, when the first request is already too large, or
when `context.compaction.auto` or `context.workingSet.enabled` is off. PanCode retries it once on a route with a larger
window. Otherwise split the task or choose a model with a larger window. A server that reports no window is not checked;
its own overflow error is retried once with a smaller request. Usually a worker reports before this point, see
[Handback and answer budgets](../guide/fleet-dispatch.md#handback-and-answer-budgets).

## A worker's settings and output token limit

A worker reads the settings files for its own working directory. A change you made for this session only does not reach
it, and an untrusted project's settings are ignored. `chat.maxOutputTokens` therefore comes from
`.pancode/settings.local.yaml`, then `.pancode/settings.yaml`, then your `settings.yaml`. At `0`, the default, the model
profile's recommendation applies, then the model's own limit, then 32768; the recommendation takes at most half of the
served window. The result is cut to the model's limit and the room left in the window. Workers on Claude Code, other
CLIs and ACP agents ignore the setting.

## Council briefings

Each council member and judge gets at most 8 KiB of briefing. When the peers' answers do not fit, each is shortened,
never dropped, and says `[pancode: <omitted> of <total> bytes omitted from this excerpt]`. Source:
`src/tools/dispatch-council.ts`.

## Sister repositories

A worker follows the rules of the repository that owns its files, which is the nearest parent directory with a `.git`
entry. Linked worktrees count as the same repository; nested clones and submodules are separate ones.

- **One repository per task.** Paths in two repositories refuse the task with `task_spans_repositories`. Dispatch one task
  per repository with that repository as `cwd`.
- **Only that repository's handbook.** Nothing of the session's handbook or project rules crosses over, and the other
  repository's `.pancode/rules` and `profile.yaml` stay out. Your user profile still applies.
- **Trust.** Until you run `pancode config trust handbook` in that repository, the worker gets only the rules its tree
  confirms, such as those whose cited paths and scripts exist. The notice `sister_handbook_untrusted` counts the rest;
  `sister_handbook_pending` means the check has not finished, so this run gets none.
- **The main agent.** Its first file call in another repository adds a reminder of at most 1,500 characters with that
  repository's invariants to the result.

PanCode writes nothing into the other repository. Its compiled rules are in `<stateDir>/handbooks/`. Source:
`src/domains/context/sister-repository.ts`.
