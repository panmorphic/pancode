Several models can try the same change at once, and the best one wins. That costs several runs instead of one. We don't know when it pays, and the answer probably depends on your project. PanCode 0.9.18 has two commands that let you find out there.

## Start with a single local coder

Use `pancode configure` to [connect a local model](/tutorials/run-on-a-local-model.html) that can call tools. If you name the connection `local`, you can send the coder a task without changing the route for future runs:

```sh
pancode run --agent coder --route coder=local "Fix the failing parser test"
```

Keep the patch and run a regression test the coder hasn't seen. Use `pancode evidence inspect <run-id>` to find out which checks the coder ran.

## Give the same bug to competing coders

Commit your work, because every coder starts from your last commit. Declare your test as a check in `.pancode/verifiers.yaml` ([how](/tutorials/check-a-change-against-your-repository.html)), then:

```sh
pancode arena "Fix the failing parser test" \
  --coder local/<model> --coder <connection>/<model> --gate tests
```

Each coder works in its own copy. You see the changes as A and B and learn who built which only after your vote. A change that fails the gate cannot win. Neither can one that touches a file the check names. The winner is a branch; your checkout stays as it was.

Compare the time and work of all coders together with the single run. An unpriced local route still uses your machine, and a winning patch can still fail a test nobody declared. `pancode arena standings` adds up who won in this repository, which is not a ranking of models anywhere else.

A shell cannot ask you before it calls a model you pay for by the token. The [arena and climb guide](/docs/guide/arena-and-climb.html) names the setting that allows it.

In a session, `mode: "compete"` on a [dispatch](/docs/guide/fleet-dispatch.html) does the same for one task, and a read-only judge picks.

## Ask whether a rule helps

You can ask the same question of your own instructions. This runs one coder with a section of `PANCODE.md` and without it, round after round, and compares how often each side passed the gate:

```sh
pancode arena "Add a --json flag to the export command" \
  --without PANCODE.md#tests --gate tests --max-cost-usd 10
```

`--without` also takes a rule file such as `.pancode/rules/style.md`, or `skill:<name>`. The answer holds for that task, that model and that number of rounds. A rule that does nothing for one task may matter in the next.

## Improve a number without fooling yourself

`pancode climb` keeps a change only when a number your check prints improves. It is built around the ways such a measurement goes wrong:

- It first measures the starting point against itself, and refuses to start when the number moves too much.
- It measures old and new in turn, so a busy machine slows both.
- It measures a winner a second time before keeping it.
- `--holdout <check>` names a second check that no coder is told about. It is measured once, at the end, and shows a gain that fits only one benchmark. A coder that goes looking can still find it in its copy.

## Where this lives in the source

[dispatch-contest.ts](../../../src/tools/dispatch-contest.ts) runs the rounds, [paired-grade.ts](../../../src/tools/verify/paired-grade.ts) decides whether a gain is real, and [capacity-lease.ts](../../../src/domains/dispatch/capacity-lease.ts) keeps coders from crowding one local model. The guide has every option and limit.

## Take part

[Suggest a bug](https://github.com/panmorphic/pancode/issues) with several plausible fixes, share an arena whose result surprised you, or [contribute a test](../../../CONTRIBUTING.md) that tells good fixes from bad ones. Leave private code out.
