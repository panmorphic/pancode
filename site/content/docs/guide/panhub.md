# Packs from PanHub

Find, install and manage skills, plugins, extensions and other packs.

## What a pack is

PanHub is the catalog of things you can add to PanCode. The catalog comes with PanCode; nothing in it is installed until you choose it.

| Kind | What it brings | Does it run code? |
| --- | --- | --- |
| Skill | Instructions for one procedure, such as test-driven development | No, but it can tell Panos to run its scripts |
| Plugin | Several skills, prompts, agents and playbooks that belong together. Some add MCP servers | Its servers do, after you approve them |
| Extension | Code that adds commands, tools or panels to PanCode | Yes, in a process of its own, after you approve what it may do |

## Install one

Search, look, preview, install:

```sh
pancode hub search tests
pancode hub inspect skill:tdd
pancode hub install skill:tdd --dry-run
pancode hub install skill:tdd
```

`inspect` shows the contents, the license and where the pack comes from. `--dry-run` prints what would be written, and where. Without an option the pack serves all your projects. With `--project` it goes into this project's `.pancode/` folder, where you can commit it for others.

Then use it. In a running session, type `/reload hub` first:

```text
/skill tdd Add a test for empty input before you change the parser.
```

A skill also loads by itself when your request fits its description.

## Do it in the terminal

`/hub` or **Alt+L** opens the same catalog. `/` searches, `b` changes between Browse and Installed, and `s` between your user and this project. Enter shows a pack. `i`, `u` and `x` prepare installing, updating or removing it; nothing is written before you confirm the review.

## Keep it in order

| Command | What it does |
| --- | --- |
| `pancode hub list` | Shows what is installed |
| `pancode hub update --all` | Updates everything except extensions, which you review one by one |
| `pancode hub disable <ref>`, `enable <ref>` | Turns a pack off and on without deleting it |
| `pancode hub remove <ref>` | Deletes it |
| `pancode hub drift` | Finds installed packs whose files were changed |

`<ref>` is the kind and the name, such as `skill:tdd`. The name alone is enough when only one pack has it. A pack whose files were changed on disk does not load until you install it again.

## Packs that come with a repository

A repository can carry packs in `.pancode/`. PanCode lists them and does not load them, because they were chosen by someone else. Review and approve them:

```sh
pancode config trust plugins
pancode config trust plugins --hash <sha256>
```

The first prints what is there and its fingerprint. The second approves exactly that. `pancode config trust extensions` does the same for extensions, and `/trust` shows everything in one place. After a pull that changes the packs, you are asked again.

When you and the project have the same pack, the approved project copy is used.

## Your own prompts and skills

You need no pack for your own files:

- `.pancode/prompts/release-notes.md` runs as `/release-notes`. Its text is the prompt.
- `.pancode/skills/deploy/SKILL.md`, with a `description` at the top, loads with `/skill deploy`.

The same folders in your configuration directory serve all projects. `pancode hub validate <path>` checks a skill, and `pancode hub package <folder>` makes a pack of it. You can install a folder directly: `pancode hub install ./my-plugin`.

To take prompts and skills to another machine, write them into one file. Your sign-ins and keys are not in it, but your prompts and skills are, word for word. Read them for private names before you send the file to someone:

```sh
pancode archive export --out my-setup.pancode-share.json
pancode archive import my-setup.pancode-share.json --dry-run
```

## Where the catalog comes from

`pancode hub refresh` fetches the current catalog. It is signed; if the signature does not fit, PanCode keeps the one it has. `pancode hub status` shows the state of the signatures and packs that were withdrawn.

## Limits

- A listing is not a recommendation. Read what a pack contains before you install it.
- Text can mislead a model. A skill from a stranger deserves the same care as a script from a stranger.
- Turning a pack off keeps new uses away. What Panos has already read in this conversation stays there; `/new` starts without it.

[Add skills and plugins from PanHub](/tutorials/add-skills-and-plugins-deliberately.html) shows an installation step by step. To write an extension, see [Write and install extensions](/docs/guide/harness-extensions.html).
