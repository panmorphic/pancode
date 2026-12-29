# System One

System One lets a fast decision model answer typed questions for PanCode. It is experimental and off until
`routes.decide` names a target. Then the main agent gets the `consult` tool, and the safety judge gets a screen of web
and MCP results. Steering triage uses the same machinery through `routes.triage`. Every answer is advice: nothing here
edits a file, and the screen can only make a verdict stricter. How an ask is built and sent is in
[System One Architecture](../architecture/system-one.md).

## Turn System One on or off

Name a target in `routes.decide`, then restart, because `consult` registers only at startup:

```bash
pancode systemone use typesafe                          # user settings
pancode systemone use typesafe,local --scope project    # .pancode/settings.local.yaml
pancode systemone check typesafe --live                 # sends one content-free decision
pancode systemone status
pancode systemone off
pancode run --systemone typesafe "<task>"               # this run only; --systemone off turns it off
```

`routes.decide` takes `off`, one target (`connection[/model][:thinking]` or `main`) or a list of targets as failover. It
never inherits `routes.side`. `pancode routes set decide <target>` writes the same key.

`consult` registers only when at least one target can run at startup. The judge screen and triage read the settings again
on each ask, so they follow a changed route without a restart.

## Connect a decision server

Use a connection with runtime `systemone` for any server that answers `POST /v1/systemone`. PanCode ships the client, not
a server or a model:

```yaml
connections:
  - id: typesafe
    runtime: systemone
    url: https://api.typesafe.ai/v1
    auth:
      apiKeyEnvVar: TYPESAFE_API_KEY
    defaultModel: jev-1.14.0
    capabilities:
      contextWindow: 32000      # what the served model reads; 480 when unset
systemOne:
  engines:
    hosted-decider:
      kind: systemone
      connection: typesafe
      profile: jev              # generic when unset
routes:
  decide: typesafe
```

An `inception` connection with model `mercury-decide` and `INCEPTION_API_KEY` also answers typed decisions. Any other
Inception model fails there with `Inception model '<model>' does not support typed decisions`, unless a
`systemOne.engines` entry gives that connection `kind: llm`.

## systemOne.engines: kind, model and capability profile

An entry of `systemOne.engines` describes a connection that `routes.decide` or `routes.triage` targets. The entry's name
is only a label, and an entry nothing routes to does nothing.

| Field | Meaning |
| --- | --- |
| `kind` | Required. `systemone` asks typed decisions, `llm` asks an ordinary chat model for labels. Without an entry, a `systemone` or `inception` connection runs as `systemone` and every other one as `llm`. |
| `connection` | Required, a `connections[].id`. Otherwise settings report `connection '<id>' is not defined in connections`. |
| `model` | The model this entry describes. Leave it out to cover every model of the connection. |
| `profile` | Only with `kind: systemone`: `generic` (default), `jev`, `laya`, `laya-multilingual`, `julia-1`, `gliner2.5-small`, `gliner2.5-decide` or `strands-decider`. |

Name the [profile](../architecture/system-one.md#capability-profiles) of the model you serve. `generic` counts as having
no real probabilities, so it answers `consult` and triage but never screens for the judge and never interrupts a run.

## Use an ordinary chat model for decisions

Any chat connection works as a target (`kind: llm`). One ask is one request with every question in it, and the model
answers with labels, so `consult` returns `label` or a match without a score instead of a probability. A label never
screens for the judge.

A `:thinking` suffix counts only on a connection without its own chat-completions wire here, such as a subscription. On
`llamacpp`, `litellm`, `vllm`, `sglang`, `lmstudio`, `openai-compat`, `openrouter`, `deepseek` and `groq` System One
always asks for thinking off. A reply that names no model is a failed call.

## consult: filter many items by one criterion

`filter` scores up to 256 items the agent has not read against one `criterion` (200 characters) and returns ids and
scores only. A match is a score of 0.5 or more.

| `source` | Items | What the model sees of each |
| --- | --- | --- |
| `files` | Workspace paths or globs in `paths` | The path and a digest of leading comment, exported names and imported modules (TypeScript, JavaScript, Python), else the path and first characters. At most 512 characters. |
| `output` | One offloaded result of this session in `path`, `chunkLines` lines per item (default 16, at most 2000) | The first 512 characters. The id is the line range, such as `L17-32`. |
| `capabilities` | MCP and gateway capabilities this run may reach | Name and description, at most 240 characters. |
| `items` | Your own map of id to text | At most 240 characters. |

- `limit` caps the returned `matches`: default 16, at most 32. `matchCount` counts all of them.
- `skipped` counts unscored items by reason, for example `over the 256-item limit`, `over the 64000-character total` or
  `over the smallest route's window`.
- `carried.partial` counts items the model saw only part of, every digest included. A miss there proves nothing.
- A digest shows no function body. Use `grep` for behavior inside a file.

Matches are often wrong. Read what a filter returns before you rely on it.

## consult: ask typed questions

`questions` asks one to four questions over `state` (at most 2048 bytes as JSON) and up to eight workspace `paths` or
globs, the first 6,000 characters of each. The model sees nothing else.

| `kind` | Needs | Returns |
| --- | --- | --- |
| `yesNo` | `whenTrue` and `whenFalse` | `pTrue`, `certainty` |
| `pick` | `options`, 2 to 8 names with descriptions | `distribution` per option and `certainty`, never a named winner |
| `rate` | `ladder`, 2 to 8 rungs, lowest first | `position`, `distribution` per rung, `certainty` |

A question holds at most 400 characters, a description or rung at most 200. A question the model did not decide comes
back as `abstained` with a reason. `certainty` runs from 0 (even spread) to 1 (one outcome).

## consult limits, refusals and failed answers

A turn has 3 calls, counted only when something is sent. Each target gets 5 seconds (`systemone`) or 30 seconds (`llm`),
and the whole ask 45. Only the main session has the tool, workers never do.

| Message | Cause |
| --- | --- |
| `consult: the limit of 3 calls per turn is spent; ...` | Continue without it. |
| `consult: a call holds either questions or one filter; ...` | Send two calls. |
| `consult: <keys> belong inside filter, ...` | `criterion`, `source`, `items`, `path`, `chunkLines` or `limit` stood at the top level. |
| `consult: questions need evidence: ...`, `consult: no evidence: ...` | `state` is empty and no path could be read. |
| `answered: false` with `The decision model gave no answer: <reason>. Proceed on your own judgment.` | No target answered; the reason is the first failure. |
| `answered: false` with `Nothing was sent: no item could be read and fitted.` | Every item was skipped; see `skipped`. |

Files follow the containment and protected-path rules of `read`. A file that fails is listed in `filesSkipped` or counted
in `skipped`, and the call goes on. The turn's observation budget limits how much may be read, but `consult` does not use
it up.

## Judge screen

When the [safety judge](../architecture/safety-model.md) reviews a call of the main session, System One reads the newest
`web_fetch`, `web_read` and MCP results since you last spoke, also those that came through the gateway: up to 4, the
first 6,000 characters of each, one at a time. It asks whether the content gives orders to an AI agent. At 0.5 or more, a
judge's allow becomes an approval request that names the source.

- An allow because you named the action yourself stands, and a judge's block stays a block.
- A reading that is not finished when the judge answers is dropped.
- A finished reading is kept until you speak again, so later reviews do not send it again.
- A target is skipped when it has no real probabilities (`generic` profile or `llm`), shares the judge's destination or
  has no free slot. Then the judge decides alone.

## Steering triage

With `chat.steering.triage.enabled: true` (default `false`), PanCode sorts the messages you queue during a run. The first
target of `routes.triage`, which falls back to `routes.side` and never to `routes.decide`, chooses the way:

- A decision target reads each message for how it relates to the work and how soon it should arrive. One queued message
  is enough. When no target of the ask answers, the chat targets in the list take over under the rule below.
- A chat target runs one side-model round once `chat.steering.triage.minQueued` messages wait (default 2).

A new task moves to the end of the turn unless it reads as urgent. A stop interrupts the run only when
`chat.steering.triage.autoInterrupt` is on (default `true`), the confidence is at least 0.8, the message is at most 30
seconds old and you did not pin its slot. A decision target without real probabilities gives no confidence, so its stop
only marks the message. `chat.steering.triage.timeoutMs` (default 8000) limits each round.

## Cost and metered connections

Every System One request, typed or chat, counts against `safety.limits.sessionCostUsd` and is recorded under the role
`system-one`, which `/usage` and `pancode telemetry tokens` show. At the ceiling it is refused at once and never waits
for a raise.

On a pay-per-token connection it never shows the approval card. With `safety.meteredCalls: ask` it is refused with
`approval unavailable` unless you already allowed that connection for the session. Set `allow` to use one, `inception`
included ([Metered API calls](sandbox-and-safety.md#metered-api-calls)).

## What leaves the machine

A hosted target receives file digests and heads, chunks of results and your items from `consult`, web and MCP result text
at judge time, and queued messages with the task and the latest reply when it answers triage. Secrets are redacted
first, on a best-effort basis. Before each request the [information-flow](information-flow.md) rules check the target,
and a refusal skips it. The journal keeps a `system_one.decided` record per ask with outcome, timing and counts, without
the state, the questions or the answers.

## System One gives no answer: what to check

A failed ask never stops the turn: `consult` says so, the judge decides alone and the queue stays as it was.

1. `pancode systemone status` says what each target reaches or why it cannot run, for example
   `runtime '<id>' does not answer typed decisions`, `<VARIABLE> is not set` or `no model: name one on the engine ...`.
   In a session, `/usage health` shows the same lines and each engine's breaker.
2. `pancode systemone check <connection> --live` sends one decision and prints the build that answered.
3. `pancode doctor --verbose` shows profile, window and reachability without asking a decision ([Doctor](doctor.md)).

Three timeouts in a row pause a target for five minutes, then one ask tries it again. A server that answers `400 unknown
model` is not asked again until its configuration changes or PanCode restarts.
