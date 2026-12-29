A small model can answer a narrow question fast: which of these files defines the parser? Panos can ask one before it reads anything. We don't know yet whether that helps Panos finish the work.

## What PanCode offers

System One is experimental and off by default in PanCode 0.9.20. You turn it on by naming a decision model in `routes.decide`. It then does up to three things:

- Panos gets the `consult` tool. It asks typed questions, or scores a long list of files so that Panos reads only the ones that match. The model answers; Panos decides.
- A screen beside the safety judge reads web and remote tool results and asks whether they try to give an agent orders. It can turn an approval into a question for you. It can never allow anything.
- With `chat.steering.triage` on, it sorts the messages you send while Panos works.

The screen runs only on a model that returns real probabilities. A chat model answers with labels, so PanCode leaves it out there.

## What was seen, and what was not

There were [small trials on earlier builds](https://github.com/panmorphic/pancode/blob/v0.9.14/site/content/research/system-one-decisions.md#what-is-measured-so-far). They reused queries, and changing a few questions changed the ranking, so they rank no models.

- A file's summary matched questions about its purpose better than its first lines did. Questions about behavior stayed hard, because the answer sits inside a function.
- With the tool available, the tested model never called `consult` on its own.
- An older design asked at fixed points in every turn. It took longer and changed no result. That design is gone, and today's tool has not had such a trial.

So the open questions are plain. Does Panos ask when it should? Does asking save reading that was wasted anyway, or cost one more step?

## Try the same search with and without help

Use a project you may share: a hosted decision model receives file excerpts and tool results. Check the [route](/docs/guide/system-one.html) first, then run the same task twice. Replace `local` with your connection:

```sh
pancode systemone status
pancode run --systemone local "Find where the parser drops empty fields"
pancode run --systemone off "Find where the parser drops empty fields"
```

Check the answer against the source yourself. `pancode telemetry calls <session> --role system-one` lists the decision model's calls, if there were any. A filter that returns nothing proves nothing: the file may just have been scored low.

## Where this lives in the source

[consult.ts](../../../src/domains/system-one/points/consult.ts), [judge-screen.ts](../../../src/domains/system-one/points/judge-screen.ts) and [triage.ts](../../../src/domains/system-one/points/triage.ts) hold the three uses. [systemone.ts](../../../src/domains/system-one/engines/systemone.ts) talks to a server that offers `POST /v1/systemone`, so you can bring your own model. PanCode ships none, and no training data.

## Take part

[Suggest a search](https://github.com/panmorphic/pancode/issues) with a known answer that needs a function body, or [contribute a filter test](../../../CONTRIBUTING.md). Keep the settings names in mind when you write scripts: they may change between releases.
