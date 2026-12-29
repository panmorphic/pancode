Approval prompts protect you only while you read them. PanCode tries to need few: it lets most commands run where they can do little harm, and keeps your attention for the ones that reach further.

## Who decides about a call

This page describes PanCode 0.9.20, read from its source. A call goes through up to four stages, in this order:

1. **Fixed blocks.** A short list of actions is refused whatever anyone says, such as wiping your home folder or changing PanCode's own credentials.
2. **The sandbox.** On Linux and WSL 2, a shell command can write to the project and the temporary folders, and little else. The usual places for keys and logins are hidden from it. PanCode's proxy asks you before it reaches a new address. What runs in here needs no approval.
3. **The safety judge.** A push, a publication or a cloud command goes to a model. It reads your own messages, the call, and facts PanCode worked out. It does not read what Panos wrote or what a tool returned, so a web page cannot talk it round.
4. **You.** The judge hands over what it cannot decide, and the next call after repeated refusals. Some questions never go to it. The main one is a rerun outside the sandbox: only you can allow that. In a run nobody watches, whatever would reach you is refused.

In a Git project, PanCode also takes a snapshot before a turn first changes something, so `/rewind` can bring files back.

## Source map

::: compare
| Mechanism | Source | On by default? | Setting |
| --- | --- | --- | --- |
| The order of decisions | [admission.ts](../../../src/domains/safety/admission.ts) | Yes | `safety.autonomy` |
| Fixed blocks | [yolo-floor.ts](../../../src/domains/safety/yolo-floor.ts) | Yes | None |
| Sandbox for the main session | [main-session.ts](../../../src/core/sandbox/main-session.ts), [containment.ts](../../../src/domains/safety/containment.ts) | Yes, where one exists | `safety.sandbox` |
| Network from inside it | [proxy.ts](../../../src/core/sandbox/egress/proxy.ts) | Through the proxy; off for workers | `safety.egress` |
| Safety judge | [safety-judge.ts](../../../src/domains/safety/safety-judge.ts) | Yes | `safety.judge.enabled` |
| Text handed to a program | [heredoc-scan.ts](../../../src/domains/safety/heredoc-scan.ts) | Yes | None |
| Snapshots | [trigger.ts](../../../src/domains/session/workspace-snapshots/trigger.ts), [rewind.ts](../../../src/domains/session/workspace-snapshots/rewind.ts) | Yes | `safety.snapshots` |
| Models you pay for by the token | [metered-approval.ts](../../../src/domains/scheduling/metered-approval.ts) | Asks first | `safety.meteredCalls` |
| Where project content may go | [information-flow.ts](../../../src/domains/safety/information-flow.ts) | No, needs a project policy | [The guide](/docs/guide/information-flow.html) |
| Signed package index | [hub-trust.ts](../../../src/domains/hub/hub-trust.ts) | Yes | None |
:::

A project's own settings can make autonomy, the sandbox and the network stricter. They cannot loosen them.

## Reading a command is hard

A script pasted into a command raises a question: is this text a command, or data? A Python program that contains the words `git push` in a string pushes nothing. The same words sent to a shell do.

PanCode asks which program will read the text. For a shell, it judges the text as commands. For Python, Node or a database client, it treats it as that program's own text, as long as a sandbox holds the call. When it cannot tell who reads it, it assumes a shell.

## What the source does not promise

- Reading a command is not running it. A path built while the program runs, or a delete through a program's own library, is visible only to the sandbox.
- There is no sandbox on Windows. macOS has one whose profile has not been verified.
- The command the judge reads was written by the model it is judging, and so was the script it may quote. Only your messages are yours.
- The sandbox holds shell commands. MCP servers of the main session run outside it unless you confine them, and other coding agents follow their own policy. [The guide lists what is not covered](/docs/guide/sandbox-and-safety.html).
- A rewind restores files. It cannot undo a push.

We have not measured how often the judge agrees with the person at the keyboard. That is the open question on this page.

## Check your own machine

```sh
pancode doctor --verbose
```

Read the `shell sandbox` line. `WARN` means commands can run without containment.

## Compare decisions with your intent

Use a disposable checkout. Before you ask Panos to fix a test, write down which actions you would allow. You might agree to a local edit but refuse a push. Then compare your list with what PanCode allowed, refused or asked you.

Repeat it without the judge, and turn it on again afterwards:

```sh
pancode config set safety.judge.enabled false
```

Fewer prompts alone do not tell you that PanCode made the right calls. [Let it work with containment and rewind](/tutorials/let-it-work-with-containment-and-rewind.html) is the worked example.

## Take part

[Report a mismatch](https://github.com/panmorphic/pancode/issues) with a harmless example, or [contribute a test](../../../CONTRIBUTING.md) for the decision you expected. Commands that hide what they do are the most useful ones.
