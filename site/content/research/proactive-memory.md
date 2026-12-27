Panos learns that the tests need a build first. Next week another session starts from nothing. PanCode can carry that lesson over. Whether it changed what Panos did is a harder question, because Panos might have built first anyway.

## How a note becomes a lesson

This page describes PanCode 0.9.18, read from its source.

A **note** is a claim tied to something PanCode saw: a command that succeeded, a failed command and the one that then worked, or a quote from a file. A note is unverified. Panos can look it up, but it stays out of the prompt. One exception: a known fix can appear beside the same failed command, marked unverified.

A **lesson** is a note that proved itself. Two other sessions must each show it on their own, with nothing against it. For a fix, that means the command fails and the corrected one then succeeds. A note that rests only on a quote from a file needs your approval, whatever happens later.

A lesson can lose its place. A contradiction sends it back to the notes. So do five sessions in a row that were shown the lesson and ended without using it. A lesson you approved yourself stays approved. PanCode only holds it back while its check fails.

## What the record can and cannot tell you

Open `/memory` and choose a lesson. Its record counts sessions, not mentions:

::: compare
| Word | What it means | What it does not mean |
| --- | --- | --- |
| Shown | The text reached Panos in the prompt, a reminder or a lookup | Panos paid attention to it |
| Used | The lesson's own command then succeeded, or the answer named the lesson | The lesson was the reason |
| Unused | The session ended without a use | The lesson was wrong |
| Held | A session showed the claim true again | It will hold after the next change |
| Contradicted | A session showed the opposite | Which of the two is right today |
:::

A lesson that recommends no command, such as a plain fact, has no score for use. PanCode leaves the number out instead of printing a zero.

None of this has been turned into a comparison. We have not run the same tasks with and without lessons, so we cannot say that they prevent mistakes.

## Try the task without the lessons

Stop PanCode from showing lessons on its own, then repeat the task from the same commit in a fresh session:

```sh
pancode config set context.memory.surfaces.delivery off
```

Set it back to `decision` afterwards. Panos can still ask for a lesson with `memory_recall`. Check whether it repeats the failed command before it builds. If several lessons applied, you can't credit a difference to one of them.

To see which lessons PanCode approved by itself, and every decision it took about them:

```sh
pancode memory list --approved-by guardian
pancode memory log
```

## Where this lives in the source

[guardian-gate.ts](../../../src/domains/memory/guardian-gate.ts) decides what becomes a lesson, [lesson-evidence.ts](../../../src/domains/memory/lesson-evidence.ts) ties a claim to what PanCode saw, and [lesson-use.ts](../../../src/domains/memory/lesson-use.ts) keeps the counts. Memory is on by default; `context.memory.enabled` turns all of it off. The [memory guide](/docs/guide/proactive-memory.html) has every setting.

## Take part

[Report a lesson](https://github.com/panmorphic/pancode/issues) that arrived too late or was wrong, or [contribute a test](../../../CONTRIBUTING.md) for when PanCode should keep one back. A task whose first obvious command always fails would make a good trial.
