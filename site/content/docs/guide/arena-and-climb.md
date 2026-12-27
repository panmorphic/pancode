# Arena and climb

Give several models one task and vote blind, test whether a rule helps, or improve one measured number.

## Which one do you need?

Both give the same task to several coders. Each works in its own copy of the project, starting from your last commit, so your files are never touched. What wins stays on a branch until you merge it.

| You want to | Use |
| --- | --- |
| Improve something a command can measure | `climb` |
| Compare models on your own code, or get several attempts to choose from | `arena` |
| Find out whether a rule or a skill helps | `arena --without` |

In a session, `/arena` and `/climb` take the same words as the shell commands and run beside the chat.

## Declare the checks

A check is a command in `.pancode/verifiers.yaml`. A gate is a check that every change must pass to win. Commit the file and everything it names, because every round starts from a commit.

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

## Compare models blind

```sh
pancode arena "Make summary() in stats.py easier to read without changing any answer" \
  --coder openai/gpt-5.5 --coder anthropic/claude-opus-5-6 --gate correct
pancode arena vote <id> A
pancode arena standings
```

You see the changes as A and B, with a command that prints each diff. PanCode reveals the models after you vote. `tie` and `none` are votes too, and the standings add up your votes over time.

`--pick judge` lets a model choose, and `--pick check` takes the best number a check prints. `--pick none` chooses nobody: it only compares how often each coder passed the gate and what its runs took.

A shell cannot show the approval card for a model you pay for by the token. Set `safety.meteredCalls: allow` in your user settings first.

## Does this rule help?

Rules and skills pile up, and each one costs room in every session. Ask whether one earns it:

```sh
pancode arena "Add a --json flag to the export command" \
  --without PANCODE.md#tests --gate correct --max-cost-usd 10
```

Each of eight rounds runs the same coder once with that section and once without it. The result says how often each side passed the gate, and what it took. You can name a section of `PANCODE.md`, a rule file without paths such as `.pancode/rules/style.md`, or `skill:<name>`. A few rounds show a large effect and miss a small one. `--rounds` sets how many.

## Improve a metric over several rounds

```sh
pancode climb "Make summary() in stats.py faster without changing any answer" \
  --check bench --metric wall_ms --direction min --rounds 5 --gate correct --max-time 30m
```

- **Noise:** the base is measured against itself first. If the number moves on its own, the climb stops before it starts.
- **Measurement:** the base and the changes are measured in turn, so a busy machine slows all of them.
- **Gain:** a change stays only when its gain reaches `--min-gain`, holds up over the repeats, and every gate passes.
- **Learning:** from the second round on, each coder reads what earlier rounds changed and what that gained.
- **Holdout:** `--holdout <check>` measures start and result once more at the end, with a check no coder was told about. If only the first number improved, the change fits your benchmark and not your program.

## Limits, cancel and resume

`--max-time` stops at a time and `--max-cost-usd` at an amount spent. Ctrl+C cancels in a shell, and `/arena cancel <id>` or `/climb cancel <id>` in a session. `resume <id>` goes on, and the round that was cut off runs again. `pancode climb resume <id> --hint "The parser is no longer the slow part"` also tells the coders of later rounds what you have learned.

Allow for work in progress when setting the budget. Coders already running can finish after the limit is reached.

## Take the result

The branch is named after the climb. Look at it, then merge it:

```sh
git diff HEAD...pancode/climb/<id>
git merge pancode/climb/<id>
```

An arena leaves one branch for each round with a winner, `pancode/arena/<id>/<round>`.

Read the change before you merge it. The measured code runs inside your check, so it can print a better number than it earned. Use a gate you trust, and keep the sandbox on.

[Pre-register a benchmark](/tutorials/pre-register-a-benchmark.html) says how to fix the target before you measure.
