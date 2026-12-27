# System One Architecture

System One is the opt-in decision layer in `src/domains/system-one/`: a decision point asks typed questions about one
object, an engine answers, and the caller gets a typed value or `null`. Setup, limits and messages are in the
[System One guide](../guide/system-one.md).

## Decision points and who asks them

A point (`points/`) gives the bounded state, the questions and a pure reader for the answers. `ask` returns a verdict or
`null` and never throws; after `null` the caller goes on as if System One did not exist.

| Point | Asked by | Total time | Flags |
| --- | --- | --- | --- |
| `consult` | [consult.ts](../../src/tools/consult.ts), question form and filter form | 45 s | |
| `judgeScreen` | `createJudgeScreen` in [safety-judge-host.ts](../../src/entry/safety-judge-host.ts), beside a main-session review | 10 s | `requires.probabilities`, `optional` |
| `triage` | `runTriageRound` in [steering-triage.ts](../../src/session-control/steering-triage.ts) | `chat.steering.triage.timeoutMs` | `optional` |

`requires.probabilities` skips an engine without real probabilities. `optional` skips an engine whose endpoint has no
free slot. A yes/no is true at 0.5 or more; there is no table of thresholds.

## Order of one ask: engines, redaction, checks, timeout and breaker

[runner.ts](../../src/domains/system-one/runner.ts) runs every ask in this order:

1. Redact the object, let the point build state and questions, and redact those too. Ids and option keys stay exact.
2. Form the request for every engine ([formation.ts](../../src/domains/system-one/formation.ts)). One that cannot carry it
   ends as `unsupported` or `overflow`.
3. Order the rest: engines that can take every question first, then those that take a part, each group in route order.
4. Skip an engine in its breaker pause (`breaker-open`), on a destination the caller avoids or without a slot (`busy`),
   or refused by the information-flow check (`flow-denied`). A flow check that fails counts as a refusal.
5. Send within the engine's timeout (5 s `systemone`, 30 s `llm`) and what is left of the total. A failure moves on to the
   next engine, a canceled ask ends. One engine answers one ask; answers are never merged.
6. Emit one content-free `system_one.decided` record with the point, outcome, times, counts, each attempt and the journal
   call ids.

Three timeouts in a row on one engine configuration open its breaker for five minutes, then one ask probes it. Any reply,
an error included, closes it. A timeout because the ask's total ran out does not count. A 400 `unknown model` keeps the
configuration refused for the life of the process.

## Capability profiles

A profile says what a served model may be asked and how its numbers read. It is a declaration, not a measurement
([profiles.ts](../../src/domains/system-one/profiles.ts)). What a profile does not allow is not asked and comes back as
abstained with the reason.

| Profile | Real probabilities | Options per question | Window ceiling | Window counts |
| --- | --- | --- | --- | --- |
| `generic` | no | 1 to 255 | none | each question |
| `jev` | yes | 1 to 255 | none | whole request |
| `laya` | yes | 1 to 255 | 512 | each question |
| `laya-multilingual` | yes | 1 to 255 | 1024 | each question |
| `julia-1` | yes | 2 to 20, 48 tokens each, 512 with the question | 8192 | each question |
| `gliner2.5-small` | yes | 2 to 255, no ordinal scale (`rate`) | none | each question |
| `gliner2.5-decide` | yes | 2 to 255 | none | each question |
| `strands-decider` | yes | 1 to 255 | 4096 | each question |
| `llm-structured` | no | 1 to 255 | none | whole request |

Every `llm` engine has `llm-structured`; settings cannot name it. The window is the connection's
`capabilities.contextWindow`, or the runtime's default (480 on `systemone`), and never above the ceiling. Tokens are
estimated at four characters each. A question too large for a per-question window is left out alone; a request too large
for a whole-request window is refused.

`julia-1` texts that do not provably fit are left out and never cut. Until its tokenizer is downloaded into the PanCode
cache (`system-one/julia-1-<revision>/tokenizer.json`), the proof counts UTF-8 bytes, so more questions are left out.

## Engines and their wires

[selection.ts](../../src/domains/system-one/selection.ts) turns the targets of `routes.decide` or `routes.triage` into
engines, and [factory.ts](../../src/domains/system-one/factory.ts) rebuilds one when its configuration, connection,
thinking level or route origin changes.

- `systemone` ([systemone.ts](../../src/domains/system-one/engines/systemone.ts)) calls the runtime's `decide`: runtime
  `systemone` posts `{state, model?, questions}` to `<url>/systemone`, `inception` posts to `<url>/decisions`. Question
  types on the wire are `noul` (yes/no), `choice` and `score`.
- `llm` ([llm.ts](../../src/domains/system-one/engines/llm.ts)) sends all questions as one prompt with a JSON schema,
  at temperature 0 on a chat-completions wire. A server that refuses the schema gets the plain prompt. The model may answer `unsure`,
  which counts as abstained.

A result names the build the server reported. A `systemone` server that reports none gives
`<connection id>/<requested model>`; an `llm` reply without a model name is an error.

Requests of both pass [side-request-admission.ts](../../src/entry/side-request-admission.ts), which opens the journal
call and checks metered consent and the cost ceiling.

## Change System One: engine kind, profile or point

- A new engine kind is one row in [engine-kinds.ts](../../src/domains/system-one/engine-kinds.ts), one module in
  `engines/` and its name in `SYSTEM_ONE_ENGINE_KINDS`.
- A new profile is a row in `PROFILES` and its name in `PROFILE_IDS` in `defaults.ts`.
- A new runtime that decides implements `decide` and sets `decides` in the boot manifest
  ([provider adapter cookbook](provider-adapter-cookbook.md)).
- Without a target for `routes.decide`, the tool list, the gateway list and the prompt must be as if System One did not
  exist.
