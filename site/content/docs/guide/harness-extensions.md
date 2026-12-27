# Write and install extensions

Make a working extension in four commands, and read what a stranger's extension may do.

## Do you need one?

An extension is code that adds something to PanCode: a command, a line in the footer, a panel, a tool for Panos, or a check that runs before each tool call. If instructions are enough, write a [skill or a prompt](/docs/guide/panhub.html) instead. If you want to offer tools to other programs too, write an [MCP server](/docs/guide/interop.html).

## Make a first one

PanCode writes a working extension for you. It counts seconds and shows them, which is enough to see every part:

```sh
pancode extensions init lab-hello --template status
pancode extensions test .pancode/dev/extensions/lab-hello
pancode hub install .pancode/dev/extensions/lab-hello
pancode extensions run lab-hello status
```

`test` runs the test that came with it. `install` prints what the extension may do and asks you. The last line calls its command in the shell and prints `lab-hello: 0 ticks`. In a session, type `/reload extensions` and look at the footer; `/extensions` lists it with its state and how it is confined.

While you change the code, load your working copy into the session instead:

```text
/extensions dev .pancode/dev/extensions/lab-hello
```

PanCode asks once what the copy may do. After that every save is loaded when Panos is idle, without a new install. A save that does not work leaves the last good version running. The copy is gone when the session ends.

## What it declares

`pancode-extension.yaml` says everything the code may do. This is the one you just made:

```yaml
id: lab-hello
name: lab-hello
version: 0.1.0
description: A status extension for PanCode.
runtime:
  api: 2
  entrypoint: runtime/extension.ts
  commands:
    - { name: status, description: Show the pulse count for this session. }
  events: [session_open, { tick: 5s }]
  ui: [status, band]
  state: { session: true, store: false }
```

The code must register exactly what stands here. `pancode extensions validate <path>` compares the two and prints the list that a user will have to approve. When the declaration changes, everyone who installed it is asked again.

## Choose a template

| Template | Starts you with |
| --- | --- |
| `status` | A command, a line in the footer and a timer |
| `hook` | Code that sees a tool call before it runs and can refuse it |
| `panel` | A panel of its own |
| `tool` | A tool that Panos can call |
| `workspace` | A full page with its own keys |

A refusing hook is the strongest of these: "no writes under `data/raw`" then holds whatever the model thinks.

## Read a stranger's extension

Before you approve one, read the review that `pancode hub install` prints. Ask yourself:

- Does it see the content of your prompts, of tool calls or of results?
- Which folders may it read and write?
- May it start programs or use the network?
- Does the list fit what the extension claims to do?

An extension runs in a process of its own. Where the machine has a sandbox, it runs inside it. Without one, it runs with your rights, and the declared limits only guard against mistakes. `/extensions` says which of the two applies.

## Manage them

| Command | What it does |
| --- | --- |
| `pancode hub list --kind extension` | Lists them with their state |
| `pancode hub disable extension:<id>`, `enable` | Stops one, or brings it back |
| `pancode hub remove extension:<id>` | Deletes it |
| `pancode extensions services <id>` | Shows or sets the model an extension may use, and its token limit |

An extension that comes with a repository, in `.pancode/extensions/`, does not run until you approve it with `pancode config trust extensions`. When you and the project have the same one, the approved project copy is used.

## Limits

- The extension API can change with any release. Say in your documentation which version you tested.
- PanCode installs no dependencies for an extension. It has to bring what it needs.
- A hook declared with `onError: block` stays shut when its extension is turned off or removed: a running session refuses the calls it used to check. `/reload extensions` clears that.

[Write an extension with declared capabilities](/tutorials/write-an-extension-with-declared-capabilities.html) builds one step by step. The imports are on [Extension API](/docs/guide/sdk.html).
