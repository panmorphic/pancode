# Project quality policies

`.pancode/quality.yaml` says which declared checks a change must pass before the work counts as done. You choose the checks and the paths; PanCode decides at the end of a turn whether each check passed on the current files. PanCode never writes this file.

```yaml
version: 1
rules:
  - id: core
    paths: ["src/**", "tests/**"]
    inputs: ["src/**", "tests/**", "tsconfig*.json", "pnpm-lock.yaml"]
    checks: [typecheck, test]
  - id: web
    paths: ["apps/web/**"]
    checks: ["test:web"]
    allowLimitations: true
```

The folder that holds `.pancode/` must be the root of a Git repository. Sessions in a subdirectory use the same file. If your `.gitignore` ignores all of `.pancode/`, add this file with `git add -f`.

## Fields of quality.yaml: paths, inputs, checks

| Field | Meaning |
| --- | --- |
| `id` | Lowercase name, starts with a letter, then `a-z`, `0-9`, `.`, `_`, `-`; at most 64 characters. |
| `paths` | Globs. A change to a matching file requires the rule's checks; every matching rule applies. A change to `quality.yaml` itself requires all rules. |
| `inputs` | More files the result depends on, such as tests, fixtures, compiler settings and lockfiles. Default: `paths`. Files in `paths` always count too. |
| `checks` | Ids of checks `verify` can run: a root `package.json` script, a [catalog](tool-usage.md#project-verifier-catalog) entry or a [derived check](tool-usage.md#derived-checks). Not `frontend`. |
| `allowLimitations` | `true` lets a recorded limitation settle the rule. Default `false`. |

At most 32 rules, and 1 to 32 entries per list. A glob is relative to the root with forward slashes, without `.` or `..` parts, at most 512 characters. The file may have 64 KiB. Unknown fields, duplicates and YAML aliases are errors. For a check in a subproject, use a root script or a catalog entry with a `cwd`.

With an invalid file, every `verify` call fails with `verify: .pancode/quality.yaml: <reason>` and changes stay unverified. A policy names checks only; it does not approve running them.

## Pass a required check: states missing, stale, failed and unavailable

Run each check as `verify(check="<id>")`, without `args` and `cwd`, after the last edit. `verify()` lists the rules. The last run of each check in the turn counts, so a later failure cancels an earlier pass; a shell command does not count.

| State | What happened, and the way out |
| --- | --- |
| `passed` | The check passed, and its inputs, its declaration and the policy are unchanged since. |
| `missing` | `verify` did not run it in this turn. Run it. |
| `failed` | The last run failed or did not finish. |
| `stale` | It ran with `args` or `cwd`, changed its own inputs, or something changed afterwards. Run it again. |
| `unavailable` | PanCode could not compare the inputs; the message says why, see [below](#why-a-check-is-unavailable). |
| `limited` | `allowLimitations` is on, and a [recorded limitation](tool-usage.md#tasks-op-limit-record-what-a-turn-could-not-verify) names the check in `paths`. It stays unverified. |

The message reads `[PanCode] project quality policy has outstanding checks: <rule>/<check>: <state> (<reason>)`. With `numeric-compare`, `perf-budget`, `reproduce` and `browser`, the judgement counts, not the exit code. A worker is assessed in its own workspace; at high rigor a check left open makes its run fail. The findings are also in the journal event `completion.evaluated`.

### Why a check is unavailable

- The policy's folder is not a Git repository root, or Git took longer than 5 s.
- A changed file is ignored by Git. Only tracked and not ignored files are compared.
- A symbolic link is in `paths` or `inputs`. Links are never followed.
- A file is over 4 MiB, or the inputs are over 10,000 files or 64 MiB. Narrow the globs.

Installed packages, environment variables, programs, services and data outside the repository are not compared. A lockfile among the inputs records what should be installed, not what is.

## Rigor and the validation contract

Rigor says what evidence a finished change needs. At `normal` an unverified change gets a notice. At `high` PanCode sends the agent on once, to run a check or record a limitation, before the turn ends. A turn declared with `finish` is not sent on; a `done` with an open check is assessed `partly_done` ([completion states](tool-usage.md#completion-states)). The first that applies decides ([rigor.ts](../../src/domains/safety/rigor.ts)):

1. `PANCODE_RIGOR`, `high` or `normal`.
2. A valid `.pancode/quality.yaml`: `high`.
3. A valid validation contract: `high`.
4. Contained [yolo](../architecture/safety-model.md#contained-and-unconfined) in the main session: `high`.
5. Otherwise `normal`, also when a policy or contract is invalid.

### What counts as validation without a quality policy

- A recognized check command that passed after the last edit, through `verify` or `bash`. A command behind your own script counts when `safety.validationWrappers` names the script: an entry with a slash matches that path, a bare name such as `test-slot.sh` any path.
- Commands that only print `--help`, `--version`, or test lists do not count as a check.
- A passing single test file or narrowed test run does not clear a failing full suite.
- Every changed file ran with exit 0 after its last edit, such as `python clean.py`, or a notebook through `jupyter nbconvert --execute`, `jupyter execute` or `papermill`.
- A [recorded limitation](tool-usage.md#tasks-op-limit-record-what-a-turn-could-not-verify).
- Nothing is needed when only prose changed, or when the workspace has no check for the changed files.
- When a worker validates its work only with tests it wrote itself, the judge model or a fresh-context reader checks those tests against the original request. If requirements are missed, the run does not count as done and its branch is not merged.

### validation.yaml: the validation contract

A validation contract describes what a scientific result must look like. It runs nothing: it raises rigor to `high`, the agent's prompt states it, and `pancode doctor` and `pancode verifiers author` read it. PanCode takes the first of `.pancode/validation.yaml`, `.pancode/validation.yml`, `validation.yaml` and `validation.yml`, in the session's directory or an enclosing project directory. A `VALIDATION.md` changes nothing.

```yaml
version: 1
task: Port the solver to the new grid
runtime: {kind: slurm, nodes: 2, ranks: 64, walltime: "01:00:00", modules: [hdf5]}
artifacts:
  - path: out/region.nc
    format: netcdf
    expected_dimensions: {lat: 180, lon: 360}
    numerical_tolerances: {relative: 1.0e-6}
validators: ["python tools/grid_stats.py out/region.nc"]
```

| Field | Content |
| --- | --- |
| `version` | `1`, the only required field. |
| `task`, `notes` | Text, at most 4 KiB and 16 KiB. |
| `runtime` | `kind` (required) is `local`, `slurm`, `mpi` or `other`; `nodes`, `ranks`, `walltime`, `modules` (at most 64). |
| `artifacts` | At most 256: `path` (required), `format`, `expected_dimensions`, `expected_attributes`, `numerical_tolerances` (`relative`, `absolute`, `ulp`), `preserve`. |
| `validators` | At most 128 commands as text. To run one, declare it in [`.pancode/verifiers.yaml`](tool-usage.md#project-verifier-catalog). |

Unknown fields, duplicate keys and aliases are errors, and the file may have 256 KiB. `pancode doctor` shows an invalid one in its row `validation contract`.

## Why does PanCode ask before running tests?

A test command runs code from the repository, so in an attended session at `default` autonomy the first one that runs outside the sandbox asks: `This test command runs repository code, whoever wrote it: ... Approve once to allow test runners for the rest of this session.` After a denial the next one asks again. Only you can answer; the safety judge does not.

A test command inside the sandbox does not ask, nor does `pancode run`, a worker, or a command a trusted project safety rule allows. The rule's name is `session-code-consent`.
