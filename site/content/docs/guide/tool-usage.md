# Tools and permissions

Read, search, edit, and run commands with PanCode's repository tools.

## Say what you want done, and what you allow

Panos has tools to read, search, edit, run commands, browse the web, use Git and call other agents. You do not name them. Name the result, what must stay the same, and the check that should pass:

> Fix the parser's handling of empty input. Keep the public API unchanged, add a regression test, and run the project's test check. Commit the fix. Do not push.

The last two sentences matter. Before a command that reaches beyond your project runs, a model called the safety judge compares it with your messages. "Commit the fix. Do not push" settles both questions before they come up.

## What runs, and what asks

At the `default` autonomy level:

| Action | What happens |
| --- | --- |
| Read and search the project, edit its files | Runs. In a Git repository a snapshot comes first, so `/rewind` can restore the files |
| A shell command that stays in the sandbox | Runs, without your logins. A host it has not contacted before asks you once per session |
| `git push`, `gh`, cloud tools, `ssh`, publishing, cluster jobs | The safety judge decides from your words. You are asked when it cannot |
| Running a command again without the sandbox | Always asks you |
| A plan with several workers that write, a poll or council, or work on another machine | Asks you once, for the whole plan |
| A model that bills per token | Asks you, see below |
| Wiping your home folder or a disk, changing PanCode's own credentials | Refused at every level |

On a machine without a sandbox, more commands go to the judge or to you. `pancode doctor --verbose` shows in its `shell sandbox` row which case is yours.

## Answer an approval card

The card shows the command, the folder it runs in, and an **Effect** line that says what it does. When the agent asks to leave the sandbox, its reason stands there too, marked as the agent's own words.

- **Enter** allows this one call.
- **Esc** denies it. The turn goes on, and Panos looks for another way.
- Typing steers: tell Panos what to do instead, such as "use the staging bucket".
- Some cards offer to approve the same thing for this session. That covers exactly what the card names, and an edited script asks again.

A card waits five minutes for you, then the call is denied and the work continues. Any key holds the card open. Set `safety.unattendedAfterMs: 0` to let it wait for as long as you are away.

## Work without questions

`yolo` is for long jobs you leave running. Nothing waits for you. It is contained by default: the sandbox, the snapshots and the judge work as before, and what would have asked you is refused, so Panos continues without it. Turn it on in `/settings`, with `pancode --autonomy yolo`, or with Ctrl+G and `y`. The first time asks you to accept it.

Unconfined yolo removes the sandbox and the judge as well. It is meant for a container or another machine you can throw away. It needs `safety.yoloConfinement: unconfined` in your user settings and an acceptance of its own.

## Models that bill per token

`safety.meteredCalls` is `ask` by default. In a session, a call to a metered connection offers **Allow once**, **Allow for this session** or **Deny**. Contained yolo and a run nobody watches cannot ask, so the call is refused, unless you allowed that connection earlier in the session or your user settings say `allow`. A project's settings cannot change this.

Subscriptions, local servers and routes declared free do not count as metered, unless you gave the connection a price. `/usage` shows what priced calls have cost.

## Set a hard limit

"Do not edit" in a request guides the work, but it is not a lock. These are:

```sh
pancode run --read-only "Explain how sessions are stored."
pancode --allow-tools read,grep,find,ls
```

The first refuses every write. The second starts a session in which Panos has only those tools. `--deny-tools` removes tools instead, and `--delegate-tools` sets what workers may hold. A prompt, a skill or an agent can narrow these limits and never widen them.

## Teach the judge your environment

In your user settings you can tell the judge facts it cannot know, and kinds of call to let through or to block:

```yaml
safety:
  judge:
    environment: ["/scratch/alice is mine; the queue 'debug' is free to use"]
    deny: ["any change to the production database"]
```

A project cannot set these.

## Check the result

Ask Panos to run the project's checks through `verify`. It uses the checks your project declares, so the result names a real command and its exit code. At the end Panos states whether the work is done, partly done or not done. PanCode compares that with what it saw: "done" with a failing check is shown as `declared done, assessed partly done`.

`/views` holds the full output, also where a long result was cut in the conversation. To require certain checks for certain files, add a [quality policy](/docs/guide/quality-policy.html).

## Limits

- The judge is a model and can be wrong in both directions. Turn on branch protection and use narrow tokens where a mistake would be expensive.
- An external coding agent, such as Claude Code or Codex, applies its own permission rules when you send it work.
- [Sandbox and safety](/docs/guide/sandbox-and-safety.html) says what a sandboxed command can still reach.
