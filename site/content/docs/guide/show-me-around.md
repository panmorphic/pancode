# Show me around

Ask PanCode to walk you through itself, one stop at a time.

## Two ways to be shown around

`/tour` opens four short cards over the screen: `Meet Panos`, `Models and routes`, `Approvals` and `Where to go next`. It takes a minute, sends nothing to a model and can be skipped at any card. PanCode does not open it by itself. With a screen reader, or with plain ASCII glyphs, the same text appears as a notice.

The second way is a conversation. Connect a model first, then press **Enter** on the last card, or type this in any session:

```text
Show me around PanCode
```

"Give me a tour", "what can you do" and "help me set this up" work the same way. In a folder where you have no earlier session, the welcome screen offers the same sentence.

## What the conversation does

1. Panos checks which model and autonomy level this session has, and whether the project has a handbook.
2. It asks one question: a quick overview, one topic, or help with setup. Your answer sets the length.
3. It shows one stop at a time, names the command that reaches it, and offers to do it now.
4. It changes nothing without your yes. Setting a model, changing a setting, indexing the project and installing a pack each wait for your answer.
5. It stops when you have enough and names one thing to try next.

## Ask about your own machine

The guides and the source ship with every install, and Panos can read the settings that are live in your session. So ask about your setup instead of about the product in general:

```text
Which model answers me here, which one do workers use, and is there a sandbox on this machine?
```

```text
What would I have to change so that you never use a metered connection?
```

A good answer names the setting, its current value and the page of `/settings` that holds it. The answer comes from a model, so check a setting you depend on with `pancode config get <path>`.

## The stops

| Stop | What you see | Guide |
| --- | --- | --- |
| The screen | The input box, the footer, `?` for the keys, `/` for commands | [Commands and shortcuts](/docs/guide/commands-and-modes.html) |
| Working | Plain requests, `@` to attach a file, `!` for a shell command, `/rewind`, `/views` | [Tools and permissions](/docs/guide/tool-usage.html) |
| Models and settings | `/model`, `/routes`, `/settings`, output detail, thinking level | [Connect a model](/docs/guide/configuration-and-connections.html) |
| Context and sessions | `/context`, `/compact`, `/resume`, `/tree`, `/memory` | [Save and resume work](/docs/guide/context-continuity.html) |
| Workers | `/run`, `/fleet`, `/tasks`, `/loop` | [Workers and fleets](/docs/guide/fleet-dispatch.html) |
| Safety | Autonomy levels, approval cards, the sandbox | [Sandbox and safety](/docs/guide/sandbox-and-safety.html) |
| Packs | Skills, agents and plugins from PanHub | [Packs from PanHub](/docs/guide/panhub.html) |
| When something is wrong | `/doctor`, `/usage` | [Check your installation](/docs/guide/doctor.html) |

Unfamiliar words are in the [Glossary](/docs/guide/glossary.html). When you would rather start with real work, follow [Your first session](/tutorials/first-session.html).
