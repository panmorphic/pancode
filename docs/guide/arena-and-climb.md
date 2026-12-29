# Arena and climb

Both commands give one task to several models, or to one model several times, and keep the best change on a branch. Each
runs in rounds: 1 to 4 coders get the same task, each in its own copy of the repository, and a winner is picked. Your
checkout is never touched, and in a session both run beside the chat.

| You want to | Use |
| --- | --- |
| Compare 2 to 4 models on your own code, or get several attempts you judge by reading | `arena` |
| Take the best number out of several attempts, once | `arena --pick check` |
| Find out whether a rule or a skill helps | `arena --without` |
| Make something faster, smaller or more accurate, round after round, when a command can measure it | `climb` |

Every round of an arena starts from the same commit. A climb round starts from the last change that was kept.

## Before you start: commit, checks and gates

Rounds start from your last commit, so commit your work first. A **check** is a command that `.pancode/verifiers.yaml`
declares, and a **gate** is a check that every change must pass to win. Commit that file and the files it names too.

```yaml
version: 2
checks:
  - id: bench
    description: Time of summary() on a fixed input
    kind: command
    command: [python3, bench.py]   # prints {"wall_ms": 12.3}
    cwd: .
    timeoutMs: 60000
    tags: [benchmark]
  - id: correct
    description: summary() still gives the reference answers
    kind: numeric-compare
    command: [python3, check.py]
    reference: tests/reference/stats.json
    tolerance: { relative: 1.0e-9 }
    cwd: .
    timeoutMs: 60000
    tags: [correctness]
```

A check that measures prints one JSON object, and `--metric` names the key to read. All fields are in
[Project verifier catalog](tool-usage.md#project-verifier-catalog).

A change to a file that a check names cannot win. For a check, tests and their configuration are taken from the commit
the arena or climb started from, so a coder cannot loosen them.

`pancode models` lists the names `--coder` takes. A shell cannot show the approval card for a model billed by the token,
so set `safety.meteredCalls: allow` first ([Metered API calls](sandbox-and-safety.md#metered-api-calls)).

## Arena: compare models and vote blind

```bash
pancode arena "Make summary() in stats.py easier to read without changing any answer" \
  --coder openai/gpt-5.5 --coder anthropic/claude-opus-5-6 --gate correct
pancode arena vote <id> A
```

After a round you see the changes as A to D, each with its size and a `git diff` command that prints it. Vote with a
letter, `tie` or `none`; only then does it say who built which. A vote is final. PanCode refuses `arena vote` from a
model. `--rounds` takes 1 to 100, default 1. A session takes the vote on a round while the next one runs; a shell and the
web app take it once the arena has stopped. `vote --round <n>` names the round.

`--pick` says who picks the winner:

| `--pick` | Winner |
| --- | --- |
| `vote` (default) | You, blind |
| `judge` | The model of your `verifier` agent, which is not told who built what |
| `check` | The best number of `--check`, `--metric` and `--direction`, measured once per change, even when it is no better than the start. A judge settles a tie. |
| `none` | Nobody. It compares how often each coder passed its `--gate`, and the median tokens, time and cost of a run. |

`pancode arena standings` ranks the coders by the share of rounds they won in this repository. Rounds with `--pick none`
do not count.

## Does this rule or skill help? `arena --without`

```bash
pancode arena "Add a --json flag to the export command" --without PANCODE.md#tests --gate tests --max-cost-usd 10
```

Each round, 8 unless `--rounds` says otherwise (20 at most), runs one coder with the unit and one without it. The unit is
a handbook section (`PANCODE.md#tests`), a rule file that names no paths (`.pancode/rules/style.md`) or `skill:<name>`. It
needs a `--gate`, and takes one `--coder` or none for your `coder` agent's model. `show <id>` prints a verdict and a table.
Your checkout keeps the unit; only that coder's copy goes without it.

A unit the coder would never get is refused before a model runs, with the reason: `a coder is never given <unit>: ...`, or
that it arrives only after a file under certain paths is opened. A coder that runs in another harness is refused too.

## Climb: improve one number

```bash
pancode climb "Make summary() in stats.py faster without changing any answer" \
  --check bench --metric wall_ms --direction min --rounds 5 --gate correct --max-time 30m
```

`--rounds` is required (1 to 100). Without `--coder` your `coder` agent's model makes every attempt; up to 4 can try at
once. A round that keeps nothing is normal. A climb without a gate keeps a change that breaks the code when its number
improves, and warns you at the start.

From round 2 on, each coder also reads what earlier rounds changed, what that gained and whether it stayed.
`resume <id> --hint "<text>"` adds up to 1000 characters for the coders of later rounds. `--holdout <check>` names a second
check that prints the same number. It is measured only when the climb stops, decides nothing, and no coder is told of it,
so it shows a gain that fits only one benchmark.

### How a climb judges a change

1. The start is measured against itself. When that is too unsteady to show the smallest gain, the climb stops before
   round 1 because `the number moves on its own` and names the `--min-gain` it would be steady enough for.
2. The base and the changes are measured in turn, `--trials` times each (3 to 7, default 7), so a busy machine slows all.
3. The median gain must reach `--min-gain` (default `5%`), and its 95% interval must stay above zero.
4. Every gate must pass on the committed change, in a clean copy. The largest gain that qualifies wins.
5. The winner is measured a second time against the base and is kept only when the gain shows again.

At the end the result is measured against the commit you started from. Quote that gain.

## `/arena` and `/climb` in a session

They take the same words as the shell. Without words they open a screen with this repository's arenas and climbs, and
`list` prints them. Enter opens a coder's answer and diff, `a` to `d` vote, `t` votes a tie, `n` none, `x` cancels and
`r` resumes. A vote and a cancel need the key twice. **Arena & Climb** in the web app does the same.

## Time and cost limits, cancel, resume

| You want to | Do this |
| --- | --- |
| Stop at a time | `--max-time 30m`. Coders that still run are stopped. |
| Stop at an amount spent | `--max-cost-usd 5`. No coder starts after it, but those running and the judge finish, so it can be passed a little. A model without a known price is refused; declare `pricing` on its connection. |
| Cancel | `/arena cancel <id>` or `/climb cancel <id>` in the session that runs it, Ctrl+C in a shell. Leaving the session cancels too. |
| Go on | `resume <id>`. After a crash the round that was cut off goes on, and no coder that finished runs again. After a cancel, a limit or with `--hint` it runs again from its start. |

On `resume`, `--max-time` counts from now and `--max-cost-usd` includes what was spent. A limit that was reached needs a
new one, which the `r` key cannot give. Resume is refused when a check changed since the start, and when the arena or climb
still runs, is finished or had a number too unsteady to start.

A coder that cannot start is left out of its round. When none of the others built anything either, as in an outage, the
rounds stop, and `resume` runs that one again.

Other limits: 8 gates, and a task of 6000 bytes; put longer details in a file of the repository and name it in the task.
Exit codes and `--json` fields are in [Exit codes and machine output](exit-codes-and-output.md).

## Where the result is: branches to merge

A climb leaves one branch, `pancode/climb/<id>`. An arena leaves `pancode/arena/<id>/<round>` for each round with a
winner. `show <id>` prints the branch and the command that takes it. Read the change before you merge it:

```bash
git diff HEAD...pancode/climb/<id>
git merge pancode/climb/<id>
```

A branch that holds your own commits, or that a worktree has checked out, is not moved. A warning says so, and `show`
prints the commit to merge instead.

## Limits of what a win means

- The measured code runs inside your check, so it can print a better number than it earned. Use a gate you trust.
- With `safety.sandbox: off`, or on a machine without a sandbox, checks run changed code with your own rights
  ([Sandbox and safety](sandbox-and-safety.md)).
- A climb does not see what its number leaves out, so put that in a gate.
- One round says little about a model. Read standings after many.
