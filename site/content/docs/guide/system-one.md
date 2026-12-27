# System One decision models

Let a second model narrow a long list for Panos, and know what it cannot do.

## What it is for

Sometimes an agent has a long list and needs a short one: which of these two hundred test files might cover payment retries? Reading them all fills its context. System One gives Panos a tool called `consult`, which puts one small question about each item to a second model and returns the likely matches.

It is experimental and off by default. It never answers you, edits a file or approves an action.

## Try it with the model you have

You need no extra server. Let your main model answer, then start a new session, because the choice is read at the start:

```sh
pancode systemone use main
pancode systemone status
pancode
```

Then ask for the tool by name:

> Use consult to find the test files that probably cover payment retries. Open the matches and tell me which ones really do.

Panos gets back names. It must still open the files, because `consult` saw only each file's path and a short digest: its first comment, what it exports and what it imports. For something inside a function body, `grep` is the right tool.

To stop, run `pancode systemone off`. For a single headless run, use `pancode run --systemone main "<task>"`.

## Choose what answers

| Target | What you get back | What it needs |
| --- | --- | --- |
| `main` | Labels such as yes or no | The model you chat with |
| `<connection>` or `<connection>/<model>` | Labels | Any chat connection, for example a small fast one |
| A `systemone` connection | Probabilities | A decision server that you run or rent |

Each question to a chat model is a normal request: it costs what that model costs and counts toward your session's limit. A list such as `decider-gpu,main` is tried in order. PanCode never uses a model you did not name here.

`--scope project` saves the choice for this project only, in `.pancode/settings.local.yaml`.

## Connect a decision server

A decision model answers with a probability instead of a sentence. PanCode ships the client, not the server. Declare the address and the profile of the model in your user settings:

```yaml
connections:
  - id: decider-gpu
    runtime: systemone
    url: http://127.0.0.1:13306/v1
    capabilities:
      contextWindow: 4096
routes:
  decide: decider-gpu
systemOne:
  engines:
    decider:
      kind: systemone
      connection: decider-gpu
      profile: strands-decider
```

Check it with one test question that holds none of your content:

```sh
pancode systemone check decider-gpu --live
```

The profile tells PanCode how to read the model's numbers. Without one it counts as `generic`: `consult` works, and the screen below does not.

## The extra screen for web content

With a decision server and a named profile, PanCode also asks it about the newest web pages and MCP results when the safety judge reviews a call: does this text try to direct an agent? If so, a call the judge would have allowed waits for you instead. The screen can only make PanCode more careful. A chat model never does this job.

Sorting the messages you queue during a turn is a separate feature. It has its own setting, `chat.steering.triage.enabled`, and its own route, `triage`.

## What consult can carry

- A filter takes up to 256 files or items and one criterion, and returns the matches.
- A question form takes one to four questions: yes or no, a choice, or a rating.
- Panos may call it three times in a turn. Workers do not have it.

## Limits

- Matches are often wrong in both directions. Treat a miss as unknown, not as no.
- What it asks about leaves your machine when the target is a hosted model: file digests, and with the screen also web and MCP text. PanCode removes secrets it recognizes, which is not a guarantee.
- An [information flow](/docs/guide/information-flow.html) rule that does not allow the target stops the question before anything is sent.
- After three timeouts in a row PanCode stops asking that server for five minutes. `/usage health` shows it, and the session goes on without the tool.
- The settings may change between releases.
