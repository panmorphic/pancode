A colleague sends you the record of an agent's run. Did it happen as it says? A seal can tell you that nothing in the record changed since it was closed. It cannot tell you who made it.

## How the seal works

This page describes PanCode 0.9.18, read from its source.

A run writes its journal line by line, and each line carries a hash of the one before. When the run ends, PanCode closes the journal with a seal and writes a list of every file with its size and hash. [seal.ts](../../../src/domains/telemetry/seal.ts) does both. The folder then holds all that is needed to check it, on any machine, without PanCode's other files.

This is on for every run and has no switch. A run that was interrupted before the end has no seal, and says so.

## Verify a run offline

Set `RUN_ID` to a finished run's ID from `pancode evidence list`:

```sh
pancode telemetry verify --run "$RUN_ID"
```

It answers `verified`, `unsealed`, or `failed` with the first thing that does not match.

To hand a run to someone else, look at what would be in the archive first. This writes nothing and sends nothing:

```sh
pancode telemetry share --run "$RUN_ID" --profile content-free --dry-run
```

The `content-free` profile leaves out prompts and tool output, but model and connection names can remain. For an archive you link in a public issue, use `--profile report`, which hides connection names as well. Then write the archive and check it:

```sh
pancode telemetry share --run "$RUN_ID" --profile content-free --out run.tar.gz
pancode telemetry verify run.tar.gz
```

The filtered copy gets a seal of its own. PanCode uploads nothing.

## What a valid seal does not prove

- **Who ran it.** The seal has no signature. Someone who can replace the files can write a new seal too.
- **That it was right.** The record says which checks ran and how they ended. A check can be weak.
- **That it would happen again.** A model may answer differently the next time, on the same code.

## Planned evaluation

**Planned, not yet run.** We'll repeat the same task in clean checkouts with the commit, PanCode build, model and route fixed. We'll compare calls, token use, cost, duration and test outcomes, then check which differences another reader can explain from the archives alone.

## Take part

[Report a gap](https://github.com/panmorphic/pancode/issues) in what you could verify, or [contribute an archive test](../../../CONTRIBUTING.md). Keep private run data out of the report. How a signature could be added without an account or a server is a question we would like to discuss.
