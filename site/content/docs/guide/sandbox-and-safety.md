# Sandbox and safety

What a sandboxed command may do, what it hides, and when PanCode asks you.

## Does my machine have one?

```sh
pancode doctor --verbose
```

Read the `shell sandbox` row. `OK` means shell commands run contained. `WARN` means they run as you.

| System | Sandbox |
| --- | --- |
| Linux, WSL 2 | Yes, with `bubblewrap` installed (`sudo apt install bubblewrap` on Debian and Ubuntu) |
| macOS | Yes, the one built into the system. It has seen less testing than the one on Linux |
| Native Windows | None. Use WSL 2 when you want one |

On Ubuntu 24.04 and other systems where AppArmor restricts it, installing `bubblewrap` is not enough. The `WARN` row then prints one more command that allows it. Run that command and `pancode doctor` again.

You turn nothing on in PanCode. `safety.sandbox` is `auto`, which uses the sandbox wherever it works.

## What a sandboxed command can do

It can read your files, except the hidden ones below. It can write to the project, the temporary folders, a private cache for package tools, and the repository's Git data. Git hooks and Git's configuration stay read-only.

It reaches the network through PanCode's proxy. The first contact with a host asks you, once per session. In a run nobody watches, an unlisted host is denied. A server started inside the sandbox listens only there, so your browser cannot open it. Start a dev server from your own shell.

## What it cannot see

- SSH and GPG keys and the SSH agent
- Logins of cloud tools, clusters, code hosts and package registries
- Password stores, browser profiles and shell histories
- Logins of other coding agents
- Untracked secrets in the project, such as `.env` and `*.key`
- Environment variables that look like a token, key or password

A secret you committed to Git is not hidden, because the sandbox can read tracked files.

## Example: a build that needs more

A test suite downloads from the npm registry, writes to a scratch disk and needs one token. Allow exactly that in your user `settings.yaml`:

```yaml
safety:
  scratchRoots: [/scratch/alice]
  sandboxPassEnv: [TEST_API_TOKEN]
  egress:
    main:
      presets: [npm]
      allow: ["api.example.org:443"]
```

`presets` names ready lists: `npm`, `pypi`, `github`, `crates` and `go`. `allow` takes exact hosts with their port. These keys count only in your user settings; a project cannot open them for you. `/reload` applies the change to a running session.

## Commands that leave the sandbox

`git push`, `gh`, cloud tools, `ssh`, `npm publish` and cluster commands such as `sbatch` need your logins, so they cannot work inside. They run outside, as you, after the [safety judge](/docs/guide/tool-usage.html) has compared them with your request. In contained yolo they run only when your message names them.

When a command fails because of the sandbox, Panos can ask to run it again without one. Only you can approve that, and the card shows the reason. A script that calls `sbatch` or `git push` itself fails inside; ask for the command directly.

## Undo

Before the first change of a turn, and before every destructive command, PanCode saves the Git work tree. `/rewind` lists these snapshots, shows what a restore would change, removes or leave behind, and then waits for you. Ignored files and very large untracked files are not in a snapshot, and nothing outside the repository is. A push, a sent message or a deleted cloud resource cannot be rewound.

## Stricter

| Setting | Effect |
| --- | --- |
| `safety.sandbox: required` | Refuses workers' commands on a machine without a sandbox |
| `safety.egress.main.mode: off` | No network for your session's commands. Workers have none by default |
| `safety.homeReads.main: listed` | Hides your home folder except the folders you list |
| `safety.confine: [hooks, git]` | Also contains project hooks and Git hooks |

`safety.sandbox: off` turns it off. PanCode then relies on the judge and on you.

## A repository you did not write

A project can bring its own settings, hooks, MCP servers and packages. PanCode does not use the parts that could act until you approve them. `/trust` shows them and the exact contents you approve; a changed file asks again. Even when trusted, a project cannot raise the autonomy level, loosen the sandbox, raise a limit or bring credentials.

## Limits

- The sandbox holds shell commands. PanCode's own edit tools follow PanCode's path rules, not the operating system's.
- MCP servers of your session, your own hooks and external coding agents run on the machine as you, unless `safety.confine` names them or they contain themselves.
- It limits what a command can touch. It does not judge whether the code Panos writes is right, and it is no defence for running programs you know to be hostile. Use a virtual machine for those.
- [Let PanCode work with containment and rewind](/tutorials/let-it-work-with-containment-and-rewind.html) shows a whole session. [Information flow](/docs/guide/information-flow.html) controls which files may reach which model.
