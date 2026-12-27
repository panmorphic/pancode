# Require project checks

Choose the declared checks a change requires and inspect verification freshness.

## The problem it solves

A model says "the tests pass". Did it run them after the last edit, all of them, from the right folder? A quality policy answers that without your attention. You name the check that certain files need, and PanCode compares every change with the last real run of that check.

## Set it up

You need a Git repository and a check the project already declares, such as a `test` script in `package.json`. Ask PanCode what it can run:

```sh
pancode verifiers discover
```

Each entry shows the check's name, the command behind it and the file that declares it. Then write `.pancode/quality.yaml` in the repository's root:

```yaml
version: 1
rules:
  - id: source
    paths: ["src/**", "tests/**"]
    inputs: ["src/**", "tests/**", "package.json", "package-lock.json"]
    checks: [test]
    allowLimitations: false
```

| Field | Meaning |
| --- | --- |
| `paths` | A change to one of these files makes the rule apply |
| `inputs` | Files that can change the result. Add configuration, lockfiles, fixtures and helper scripts. Without it, the `paths` count |
| `checks` | The names of the checks, as `verifiers discover` prints them |
| `allowLimitations` | Whether the agent may finish by stating why the check could not run |

Commit the file, so that everyone who works in the repository has the same rule. PanCode never writes or changes it by itself.

## What happens in a session

Ask for a change under `src/`. When Panos wants to finish and `test` has not run since its last edit, PanCode tells it so, and Panos goes back to run the check. You can also ask for it yourself:

> Run every check that the quality policy requires for these changes, and list its result.

| State of the check | What it means |
| --- | --- |
| Passed | It ran on the files as they are now |
| Stale | It passed, and then one of its files, its definition or the policy changed. It has to run again |
| Failed | The newest run failed. It replaces an older pass |
| Unavailable | A program it needs is missing. Install it and run the check again |

Only the full, declared check counts. A single test file, the same command typed into a shell, or a passing check of another package does not satisfy the rule. Work that ends with an open check is shown as `declared done, assessed partly done`.

## When your project has no ready check

A project without a script for it can declare a check of its own:

```sh
pancode verifiers add --id unit --description "Unit tests" --command '["pytest","-q"]'
pancode verifiers dry-run unit
```

The second command runs it once and prints the result. Other kinds of check compare numbers with a reference file (`numeric-compare`), hold a time limit (`perf-budget`) or repeat a computation in a clean environment (`reproduce`). `pancode verifiers --help` lists them. For a check in a subfolder, add `--check-cwd <path>`.

## In scripts

With `pancode run --exit-code`, a run that ends with an open required check exits 1. See [Automate with pancode run](/docs/guide/exit-codes-and-output.html).

## Limits

- The policy names checks. It cannot bring a new command, and it approves nothing: a check asks for permission like any other command.
- It covers files Git knows or would add. Ignored files, external data, installed packages and running services can change a result without making it stale.
- A passing check shows that the check passed. Whether it tests the right thing is your decision.
- `PANCODE_RIGOR=normal` turns the demand into advice.

[Check a change against your repository](/tutorials/check-a-change-against-your-repository.html) goes through this step by step, and [Verify a numerical change](/tutorials/temperature-calibration.html) uses a tolerance instead of a test suite.
