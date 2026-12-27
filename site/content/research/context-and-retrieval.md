In a long conversation, a model writes a summary and the old messages leave the prompt. You said early on that the output format must not change. Does Panos still know?

## What PanCode does not leave to the summary

This page describes PanCode 0.9.18, read from its source. A model writes the summary, so it can forget or misremember. PanCode adds a few things beside it that no model wrote:

- Your current request, word for word, when the cut would remove it.
- Sentences in which you asked PanCode to remember something.
- The words you typed after `/context compact`.
- The files the removed part touched, with their line counts and content hashes.
- Recent exit codes, test counts and match counts, each with the call that produced it.

A constraint you mentioned in passing is on none of these lists. It survives only if the summary keeps it. We don't know how often a summary drops one, and nobody has measured it.

After a summary, PanCode also refuses to edit a file named there until Panos has looked at it again. That guards against edits from a remembered text. It does not check your constraint.

## Make a constraint survive

Say it in a form PanCode keeps by itself:

```text
Remember for this session: the output of the export command must stay byte for byte the same.
```

PanCode pins that sentence to the session. It goes along with every turn and outlives each summary. Without the words "for this session" it becomes a memory of the project. [The memory guide](/docs/guide/proactive-memory.html) lists the phrases it understands.

## Test one that you did not pin

Give Panos a constraint you can check, such as keeping a command's output compatible with an existing fixture. Save the expected output before the first edit. Once the conversation has enough history, wait for the turn to finish and run:

```text
/context compact
```

Ask Panos to continue without repeating the constraint. Compare the output with the fixture. If it differs, read the summary before you blame the edit.

## Recall is not search

Use `/context recall <ref>` to bring back a saved tool result exactly as it was. To look for a rule in your project instead, [configure semantic search](/docs/guide/semantic-context.html), which is off by default, then run:

```sh
pancode semantic search "output format"
```

Finding the rule again doesn't mean it survived the summary. It means it was written down somewhere else.

## Where this lives in the source

[ledger-extract.ts](../../../src/domains/memory/compaction/ledger-extract.ts) keeps your sentences, [exact-facts.ts](../../../src/domains/session/compaction/exact-facts.ts) measures the files, and [stale-edit-guard.ts](../../../src/domains/memory/compaction/stale-edit-guard.ts) refuses the blind edit. All three are on by default and have no switch. `context.compaction.auto` turns automatic summaries off.

## Take part

[Report a lost constraint](https://github.com/panmorphic/pancode/issues) with a public fixture, or [contribute a test](../../../CONTRIBUTING.md) that checks the output. The page on [what leaves the prompt first](/research/memory.html) covers the step before a summary.
