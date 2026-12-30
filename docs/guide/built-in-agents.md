# Built-in and custom agents

An agent is a Markdown recipe: YAML frontmatter names its tools, class, budget and result shape, and the body is
its instruction. PanCode ships nineteen recipes in `src/domains/agents/builtins/`. This page lists them and says how
to add your own. How a run is dispatched, routed, retried and bounded is in [Fleet dispatch](fleet-dispatch.md).

`pancode agents` lists the agents you can run, `--all` adds the internal ones, `--json` prints the full specs without
the instruction text. In the TUI, `/hub agents` shows the same list.

## Built-in agents you can run (base agents)

Run one with `/run <agent> <task>` or `pancode run --agent <agent> "<task>"`. An assignment without an agent takes
the recipe of its job, see the [job table](fleet-dispatch.md#job-table-and-the-reviewer-recipe). Each of these gets
project context (`projectContextTier: bounded`).

| Agent | Use it to | Class, latency | Budget | Result contract |
| --- | --- | --- | --- | --- |
| `architect` | design a change across boundaries, or cut a plan into a sprint | `artifact-write`, deep | 32, maximum 150 | `architect-plan` at `.pancode/artifacts/PLAN.md` |
| `coder` | make a bounded change, repair or refactor | `workspace-edit`, balanced | 150 | `mutation-report` |
| `debugger` | find the cause of a failure without editing | `verification`, balanced | 24 | `debugger-report` |
| `documenter` | write docs and examples from source, without a shell | `workspace-edit`, balanced | 120 | `mutation-report` |
| `git-master` | work on history, commits, branches, worktrees, merges and pull requests | `workspace-edit`, balanced | 40 | `mutation-report` |
| `reviewer` | judge one diff against its acceptance criteria | `verification`, balanced | 20 | `review-verdict` |
| `tester` | add focused regression and coverage tests | `workspace-edit`, balanced | 100 | `mutation-report` |
| `verifier` | run test, lint, build and release gates and report each | `verification`, fast | 20 | `verifier-report` |
| `wiki-planner` | revise the page plan of a repository wiki in one write | `workspace-edit`, balanced | 1, maximum 1 | `artifact-report` |
| `wiki-writer` | write one page of a repository wiki | `workspace-edit`, balanced | 40 | `artifact-report` |
| `wiki-repair` | fix publication errors in one wiki draft | `workspace-edit`, balanced | 10, maximum 10 | `artifact-report` |

Budget is the recipe's `toolCalls` estimate, see [Recipe budget](#recipe-budget).

## Shadow and internal agents (scout, oracle, researcher)

Only PanCode and the main agent start these, through `dispatch`. `/run` and `pancode run --agent` refuse them with
`agent '<id>' is a shadow agent reserved for PanCode internal orchestration`, and for read-only work name
`coder` with `--read-only` when that would be admitted. They get no project context, except `implementer`.

| Agent | Audience | Use | Class, latency | Budget | Result contract |
| --- | --- | --- | --- | --- | --- |
| `scout` | shadow | map structure and entry points, find symbols across files; never judges defects | `read-only`, fast | 18 | `scout-report` |
| `beta-scout` | shadow | answer one source question with the fewest citations | `read-only`, fast | 18 | `scout-report` |
| `researcher` | shadow | read and compare supplied URLs, standards, papers | `read-only`, deep | 24 | `research-report` |
| `world-knowledge` | shadow | survey what exists outside, second opinion; says when it could not search | `read-only`, deep | 20 | `world-knowledge-report` |
| `provenance` | shadow | read run records, diffs and telemetry for evidence | `read-only`, balanced | 16 | `provenance-report` |
| `oracle` | shadow | challenge a question against prior decisions, behind [`/oracle`](#oracle-second-opinion-from-another-model-family) | `read-only`, deep | 14 | `oracle-report` |
| `implementer` | shadow | make the smallest change for a bounded assignment | `workspace-edit`, balanced | 32 | `mutation-report` |
| `context-bootstrap` | internal | write the PANCODE.md handbook payload for `pancode context init` | `read-only`, balanced | 40 | `context-handbook` |

No job of the job table uses `beta-scout` or `implementer`; name them in the dispatch call.

## Tools and skills of each built-in agent

A required tool that the connection or the host cannot give fails admission; an optional one is dropped. `write|edit`
means at least one of the two.

| Agent | Required tools | Optional tools | Bound skills |
| --- | --- | --- | --- |
| `architect` | artifact, context | read, grep, find, ls, code_nav, git, ledger, tasks | sprint-plan |
| `coder` | read, write\|edit, context | grep, find, ls, web_fetch, git, verify, code_nav, bash, ledger, tasks, store, data | fix-issue, ts-standards, ast-grep |
| `debugger` | verify, context | read, grep, find, ls, git, code_nav, ledger | |
| `documenter` | read, write\|edit | grep, find, ls, git, verify, code_nav, context, ledger, tasks | |
| `git-master` | read, write\|edit, context, git | bash, grep, find, ls, code_nav, ledger, tasks | ship, worktree-create, branch-closeout, resolve-merge-conflicts |
| `reviewer` | verify, context | read, grep, find, ls, git, code_nav | code-review |
| `tester` | read, write\|edit, context | grep, verify, bash, tasks | tdd |
| `verifier` | verify, context | read, grep, git | |
| `wiki-planner` | read, write | | |
| `wiki-writer` | read, write\|edit | grep, find, ls, code_nav, context, ledger | |
| `wiki-repair` | read, edit | grep | |
| `scout` | read | grep, find, ls, context, code_nav, git, ledger, store, data | |
| `beta-scout` | read | grep, find, ls, ledger | |
| `researcher` | read | web_fetch, context, ledger, git, store, data | |
| `world-knowledge` | none | web_fetch, read, context, ledger | |
| `provenance` | evidence | read, grep, find, ls, git, ledger | |
| `oracle` | read | grep, find, ls, code_nav, context, ledger | |
| `implementer` | read, write\|edit | grep, bash, verify, tasks, ledger | |
| `context-bootstrap` | read | grep, find, ls, context, code_nav | |

`coder`, `documenter`, `git-master` and `tester` declare `permissions: {git: worktree}`, so they may commit inside
the task worktree the host made for them.

## `/oracle`: second opinion from another model family

`/oracle <question>` runs the read-only `oracle` agent and puts its answer into the conversation as your note, which
starts a main-agent turn. During a running turn it is refused, not queued.

The advisor does not see the transcript. It gets a digest of at most 12 KiB from the active branch: settled decisions
(24 rows, 5,120 bytes), open tasks (24 rows, 3,072 bytes), the last compaction summary (2,048 bytes) and the question
(1,536 bytes). A section cut by its byte limit ends in `[truncated]`.

It asks a reachable model of another family than the chat model, healthy connections first, then connections other
than the chat's. An explicit `routes.oracle` wins over that choice. When no such model is configured, or admission
refuses it, the default route answers. The note names the advisor's model and says whether its agreement is
independent. It also says whether a check can settle the question; if not, the main agent confirms the decision with
you, or at `yolo` follows the advice. Source: `src/session-control/oracle.ts`,
`src/domains/providers/model-lineage.ts`, `src/domains/evidence/verifiability.ts`.

## Add a custom agent

Create `.pancode/agents/<id>.md` for this project or `<config dir>/agents/<id>.md` for every project. The file name
is the agent id. Only `.md` files directly in the folder are read.

```md
---
version: 1
name: My Agent
description: Focused local review helper.
tools:
  required: [read, artifact]
  optional: [grep, find, ls, git]
skills: []
category: quality
capabilityClass: artifact-write
latencyClass: balanced
projectContextTier: bounded
budget: {toolCalls: 20, synthesis: true}
resultContract: {kind: artifact-report}
tags: [review]
---

You are My Agent. Inspect only the requested area. Never edit files. End by writing a review with `artifact`
(kind="review") that lists risks, evidence and follow-up tests.
```

```bash
pancode agents validate
pancode run --agent my-agent "Review the parser change."
```

`pancode agents validate` checks project and user recipes, project and user skills, and the fleet bindings in
`.pancode/settings.local.yaml`. It prints one `file: field: message` line per problem and exits 1 when it finds any.
A running session finds new recipes after `/reload prompts`. A model for the agent goes into
[`routes.<agent id>`](fleet-dispatch.md#worker-routing-routes-and-per-call-pins), never into the recipe.

## Agent recipe frontmatter fields

Every field is required unless marked optional, and an unknown key rejects the recipe. Schema:
`src/domains/agents/recipe-schema.ts`, policy: `src/domains/agents/spec.ts`.

| Field | Values |
| --- | --- |
| `version` | `1` |
| `name`, `description` | non-empty text; the main agent picks agents by the description |
| `tools` | `{required: [...], optional: [...]}`, both present. A required entry may be `{anyOf: [write, edit]}`. MCP tools go by `mcp_<server>__<tool>`. |
| `skills` | skill names, or `[]`. Needs `context` as a required tool. |
| `audience` | omit it, or write `custom`. `base`, `shadow` and `internal` belong to shipped recipes. |
| `category` | `explore`, `plan`, `research`, `implement`, `quality`, `science`, `evolution`, `operations`, `internal` |
| `capabilityClass` | see [Capability classes](#capability-classes-which-tools-a-recipe-may-request) |
| `latencyClass` | `fast`, `balanced`, `deep` |
| `projectContextTier` | `bounded` gives the worker project context, `none` does not |
| `budget` | `{toolCalls, synthesis}`, optional `maximum: {toolCalls}` and `timeoutMs` |
| `resultContract` | see [Result contracts](#result-contracts-the-answer-a-worker-must-return) |
| `tags` | text list, may be empty |
| `product` | optional, only `orientation`: `code_nav` counts as a delivery tool |
| `permissions` | optional. `git: inspect` or `worktree`, `asks: deny`, `fail` or `main`. `worktree` needs `workspace-edit`. `asks` cannot give more than `fleet.permissions.mode`. |
| `traits` | optional list. `context-generator`, `peer-tool-loop` (a CLI peer's own tools stand in for the required ones), `inline-deliverable` (the answer may be in the report's summary). |
| `handbook` | optional list of `write`, `verify`, `docs`, `git`, `orchestrator`: handbook sections beyond those of the class |

### Capability classes: which tools a recipe may request

| Class | Must require | May not request |
| --- | --- | --- |
| `read-only` | | any tool that is not read-class |
| `verification` | `verify` | `bash`, write tools, anything else that is not read-class |
| `artifact-write` | `artifact` | other write tools, execute and dispatch tools |
| `workspace-edit` | `read`, and `write` or `edit` | `dispatch` |
| `orchestration` | `dispatch`, when it lists it | |
| `internal` | | `dispatch` |

No recipe may list `ask_user`.

### Recipe budget

`toolCalls` is an estimate; `maximum.toolCalls` is a ceiling, at least as large. With `synthesis: true` a reporting
worker writes a final answer at its ceiling. `timeoutMs` can only shorten `fleet.limits.runTimeoutMs`. What happens at
the estimate and at the ceiling is in
[Worker prompt and budget admission](fleet-dispatch.md#worker-prompt-and-budget-admission).

### Skills bound to an agent

A bound skill is knowledge and gives no tool. A shipped recipe takes it from the package, a plugin recipe only from
its own plugin, and a user or project recipe from the skills PanCode discovers and trusts. A missing skill rejects the
recipe with `bound skill(s) unavailable: <names>`. `<server>:<name>` names an MCP server's skill, which the run loads
only in the version you approved. In a checkout of PanCode itself, shipped editing and verifying agents that require
`context` also get `pancode-dev` or `pancode-test`.

## Result contracts: the answer a worker must return

The worker's last message must match the recipe's `resultContract.kind`. PanCode validates it. On a mismatch it tells
the worker the reason and the accepted shape, at most two times. Then the run fails with `result_contract_exhausted`.
A result the host rejects after the worker exits is `result_contract_invalid`. The exact JSON of each kind is in
`resultContractShape` in `src/domains/agents/result-contract-repair.ts`.

| Kind | Result |
| --- | --- |
| `mutation-report` | what changed, `validations` it ran, `declaredChecks` it could not run, and `completion` with state `done`, `partly_done` or `not_done`. Optional recipe key `maxSummaryBytes`. |
| `verifier-report`, `review-verdict` | `{verdict: pass or fail, checks: [{name, passed, evidence}]}`; the verdict must agree with the checks |
| `debugger-report` | `diagnosis`, `reproduction` (`reproduced`, `not-reproduced`, `unknown`), `evidence` |
| `scout-report` | `findings` with `claim`, `path`, `line`, or a split into at most four subtasks |
| `research-report`, `world-knowledge-report`, `provenance-report`, `oracle-report` | findings of that agent |
| `architect-plan` | a plan file at the contract's workspace-relative `path`, which is required |
| `artifact-report` | the file the worker wrote; its final text is not checked |
| `text-report` | any text, not validated |

Other declarable kinds serve PanCode's own flows: `council-report`, `context-handbook`, `delegation-plan`,
`external-delegation`. A failing entry in `validations` carries `baseline: true` for a deliberate red run before the
change and `false` for a failure that stands. `pancode run --agent` exits 1 when a check that ran after the last edit
is red or the verdict is `fail`.

### Scout citations and "not grounded in a live read"

Each `path:line` of a `scout-report` must lie inside a span the run itself read, inside the workspace. A citation of
a directory needs only that the directory exists. A `grep` or `code_nav` hit does not count; read the file first.
Otherwise the result is refused with `Scout citation is not grounded in a live read`. Findings without `path` and
`line` are accepted as leads: the run's quality is then `unmeasured`, and the report cannot feed `from_scout`.

## Where agents are loaded from, and which one wins

| Order | Source | Folder |
| --- | --- | --- |
| 1 | builtin | the package's `src/domains/agents/builtins/` |
| 2 | plugin | the `agents` root of each enabled plugin |
| 3 | user | `<config dir>/agents/` |
| 4 | project | `.pancode/agents/` |

A later source replaces an earlier one with the same id, with these exceptions. `pancode agents` prints each on
stderr, and `pancode doctor` shows those of project and user recipes:

| Reason in the message | Case |
| --- | --- |
| `reserved-builtin` | a plugin or project recipe has the id of a shipped agent. Rename the file. |
| `reserved-shadow` | a user recipe has the id of a shipped shadow or internal agent. A user recipe may replace a base agent such as `coder`. |
| `reserved-agent-id` | the id is `worker`, `delegate` or `auto` |
| `reserved-route-name` | the id is a name the route table uses, such as `main` or `agents` |
| `quarantine` | the recipe does not parse or breaks the policy. The others still load. |

Project agents load without project trust; a session says at start which agents they replace. An entry in
`integrations.externalAgents.entries` with the id of a recipe stops the start. Playbooks have the same four sources,
see [Playbooks](fleet-dispatch.md#playbooks).

## ACP agents and CLI peers in the agent list

Each entry of `integrations.externalAgents.entries` appears in `pancode agents` as a `custom` agent without declared
tools and runs with `/run <id>`. Its setup, its governance and which built-in agents Antigravity, Claude Code and the
Claude Agent SDK can serve are in [Interoperability](interop.md#delegate-work-to-an-installed-coding-agent).

## One-off specialist: `persona` and `tool_profile`

The `dispatch` tool can replace a recipe's instruction for one run with `persona`, at most 8,000 characters. The
recipe's tools, contract and limits stay. It is refused for shadow, internal and ACP agents. `tool_profile` narrows
the tools to `minimal-local` or `science-local`; `full-agent` narrows nothing. The tools of each profile are in
[Prompt envelope and tools](../architecture/prompt-envelope-and-tools.md).
