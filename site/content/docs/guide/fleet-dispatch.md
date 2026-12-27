# Workers and fleets

Send one task to a second agent, take over its change, follow a playbook, and use another machine.

## What a worker is

A worker is a second agent that does one bounded task and hands back a result. It has its own conversation, so its reading does not fill yours, and it can use another model. A fleet is several workers that follow a plan.

Use one when a task can be described without the whole conversation: check the test coverage of a module, review a diff, try a fix on a separate branch. For a small edit, a worker costs more than it saves.

## Send one task

```text
/run reviewer Review the uncommitted change in src/parser. Report only problems that can cause a wrong result.
```

The first word is the agent. `coder` changes code, `tester` adds tests, `reviewer` judges a change, `debugger` finds a cause, and `verifier` runs the checks. [Built-in and custom agents](/docs/guide/built-in-agents.html) lists all of them. You can also ask Panos in plain words: "let a reviewer look at this before we go on".

Three options decide what comes back:

| Option | Effect |
| --- | --- |
| `--worktree` | The worker edits a copy on a branch of its own. Your files stay as they are |
| `--read-only` | It changes nothing |
| `--share` | Its answer enters your conversation. Without it, the answer waits until you type `/fleet share` |

From a shell, the same task is `pancode run --agent reviewer "<task>"`.

## Watch and steer

**Alt+2** shows the workers. Enter opens one, and Enter again follows it live. `x`, pressed twice, stops it. Write to a running worker by its name:

```text
@reviewer Leave out style remarks.
```

The message is marked received when the worker has read it. Some external agents cannot take messages while they work, and PanCode says so. `pancode fleet status` shows the same runs in another terminal.

## Take over a change

A worker with `--worktree` leaves a branch. List what waits, look at one, then land it:

```sh
pancode fleet land
pancode fleet land <run>
pancode fleet land <run> --yes
```

The second command shows the commits, the files, the destination and any conflict, and changes nothing. The third lands the branch and removes the copy. `--squash` makes it one commit. `--discard --yes` deletes the work instead.

In a session PanCode offers the merge itself. When a check failed or did not run, the card opens on **Keep branch**.

## Follow a plan with several workers

A playbook is a saved plan. `build-review` needs no setup: a coder works on a branch of its own, a reviewer judges the change, and the coder gets two tries to repair it.

```sh
pancode playbook list
pancode fleet run build-review "Reject two-digit years in the date parser"
pancode fleet land
```

PanCode shows the steps, the agents and the limits before it starts. The list marks some playbooks `setup`: `sdlc`, `tdd` and others run your own test command, which you name once in `.pancode/playbooks/commands.yaml`. `pancode playbook commands init` drafts that file.

If a run stops half way, `pancode fleet run build-review --resume <runId>` keeps the finished steps whose changes are still in the files and starts the others again. To change a plan, copy it with `pancode playbook new my-review --from build-review`, edit the file, and check it with `pancode playbook validate my-review`.

For a script, add `--output-format json`, `--timeout` or `--max-cost-usd`. `--detach` returns at once, and `pancode fleet wait <id>` collects the result later.

## Ask several at once

| You want | Use |
| --- | --- |
| Many short votes on one question | `/poll` |
| Full answers from several read-only agents, then one result | `/council` |
| Several versions of a change, compared without names | [`/arena`](/docs/guide/arena-and-climb.html) |
| Several versions judged inside a larger task | Ask Panos to let candidates compete, and name a check that prints a number if one exists |

## Which model does the work

Workers follow the same routes as everything else. Open `/routes` and set the jobs under the agents, for example a small local model for scouting and a stronger one for coding. `pancode routes --why coder` explains a choice. `/run --route <connection>/<model>` changes it once.

`pancode fleet capacity --workers 3` says from recorded facts whether three workers would fit on your machine, and starts nothing.

## What a worker may do

A worker's commands run in a sandbox without network. It gets only the tools its agent definition names. A native worker does not start on a machine without a sandbox unless you set `safety.sandboxUnconfinedLocalWorkers: true`. When a worker needs an approval, the safety judge of your session answers.

To open hosts for workers, use `safety.egress.workers`. To give an agent a tool of an MCP server, name it in the agent's file as `mcp_<id>__<tool>` and approve the server's list with `pancode mcp trust <id> --surface`.

## Run workers on another machine

You need SSH access and the project in Git. One command prepares the host: it installs the same PanCode build, creates the project folder at the same path, and records the check.

```sh
pancode fleet hosts setup lab --host lab.example.org
pancode fleet hosts setup lab --host lab.example.org --yes
```

The first shows what it would do. Then ask Panos to run a task on `lab`, or use `/run --host lab coder <task>`. Work that names no host stays local. The check counts for one day and for this build, so run `setup` again after an update.

[Dispatch workers to remote SSH hosts](/tutorials/run-workers-on-another-machine.html) covers clusters, lost connections and files.

## When a worker stops or fails

| You see | It means | Do this |
| --- | --- | --- |
| `permission_required`, exit 3 | It was refused three times | Read the commands it names. Allow them, or change the task |
| A second attempt on another connection | The provider was busy or refused the login | Nothing. The attempt is recorded |
| Verified work, but no merge | A check failed or did not run | Run the check in the kept branch, then land it |
| An empty result | The worker did no work | Make the task more concrete |
| `orphaned` | The process that owned the run is gone | Look for the kept branch with `pancode fleet land` |

A worker that has already changed something is not started again by itself. `pancode evidence inspect <runId>` shows what a run was asked, what it did and which checks passed.

## Limits

- A worker knows its task and the project, not your conversation. Put the facts it needs into the task.
- Two workers that edit the same file without `--worktree` get in each other's way.
- A result is a claim by a model. The recorded checks are what you can rely on.

[Run a multi-stage playbook from plan to commit](/tutorials/run-a-playbook-and-land-it.html) follows one plan from start to end.
