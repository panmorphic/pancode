# The hub: find, install and update packages

The hub is PanCode's catalog of installable packages. `/hub` or `Alt+L` opens it in the terminal, `pancode hub` is the command line. A fresh installation has every bundled package at hand and none installed; the built-in tools and agents need none.

| Kind | What it is |
| --- | --- |
| `skill` | One procedure the model follows (`SKILL.md`) |
| `plugin` | A bundle of skills, agents, prompts, playbooks, scripts and MCP servers. Installing it runs nothing. |
| `extension` | Code that runs in its own process ([Extensions](harness-extensions.md)) |

A package is named `kind:name`, for example `plugin:hpc`.

## Browse and install

```bash
pancode hub search tables                          # no words: list everything
pancode hub inspect plugin:hpc                     # contents, licence, pin
pancode hub install plugin:hpc --project --dry-run # show the plan only
pancode hub install plugin:hpc --project           # this project; default is --user
```

`pancode hub components` lists every skill, agent, prompt and playbook you can use now, also those that belong to no package, with the command that starts each; `--kind` and `--source` filter. `pancode hub search` filters with `--kind`, `--domain`, `--lineage` and `--provides`. The six browse domains are `developer-tools`, `planning-and-teamwork`, `science-and-data`, `documents-and-knowledge`, `papers-and-writing` and `communications`. `pancode hub --help` lists the rest. A running session picks a change up after `/reload hub`; an extension needs `/reload`.

- Packages a package requires are installed first, in the same scope. A missing one is refused with `hub_requirement_missing`, a disabled or broken one with `hub_requirement_inactive`.
- An installed package is not overwritten without `--force`, which keeps your edited files in a recovery folder. `--force` does not accept content that differs from the catalog's checksum.
- A local folder with the same name wins over the catalog. A GitHub address is taken only by `hub import`.
- An install shows one card with the text it brings and only the applicable optional permission lines (`program`, `servers`, `network`, `model`, `credentials`). Text-only skills request no optional capabilities, and bundled Node MCP servers need no extra approval. Every other line needs your yes; a line without it stays off. `--yes` accepts text only, `--allow <lines>` names lines, and `pancode hub allow <ref> <lines>` turns them on later. If the content of a line later changes, it stays off until you review it again.
- Exit codes: 0 done, 1 failed or refused, 2 wrong usage.

## Update, disable, remove and repair a package

| Command | Does |
| --- | --- |
| `pancode hub list` | Installed copies and their state; `--all` also shows copies hidden by another |
| `pancode hub update <ref>`, `--all` | To the catalog's version. `--all` skips extensions: update each by name |
| `pancode hub disable <ref>`, `enable`, `remove` | Refused while an enabled package needs it. Removing keeps files you edited |
| `pancode hub drift` | Compares installed files with their checksum; exits 1 when something differs |

A changed copy shows as `damaged` and does not load. Repair it with `pancode hub update <ref> --force`; `enable` does not. Other states are `loadable`, `disabled`, `untrusted`, `shadowed`, `invalid` and `incompatible`. A valid project copy wins over a user copy, also when it is disabled.

Packages live in `<configDir>/plugins/<name>/` or `.pancode/plugins/<name>/`, extensions in `extensions/<id>/` beside it; `plugins/state.json` records both.

## Workspace trust for project packages

Packages in a project's `.pancode/` load only after you approve them, because anyone who can write to the repository can change them:

```bash
pancode config trust plugins                  # show what would be approved
pancode config trust plugins --hash <sha256>  # approve exactly that
```

This covers extensions too; `--revoke` withdraws. Until then a copy shows as `untrusted` and changes nothing. A project install you run yourself approves its own result, unless the project already had packages you had not approved. The model can never run `config trust`.

## Package egress presets

A package can ask that sandboxed commands may reach `npm`, `pypi`, `github`, `crates` or `go`. They are part of the `network` line of a user install, and a yes adds them to `safety.egress.main.presets`. Without a yes, and for a project install, your settings stay as they are. Removing or disabling the package offers to take the presets out again. The network rules for workers never change.

## Keys in the hub browser

| Key | Action |
| --- | --- |
| `/` | Search |
| `b`, Left, Right | Browse or Installed |
| `d`, `f`, `l` | Filter by domain, kind, origin |
| `s` | Act on user or project scope |
| `Enter` | Show what an installed package contains |
| `i`, `u`, `e`, `x` | Install, update, enable or disable, remove; each opens a review first |
| `1`, `2` and so on | In a review: say yes or no to a line |
| `c` | The extension that belongs to a plugin |
| `v` | Use the selected skill, agent, prompt or playbook |
| `o` | Take over skills and servers from other coding agents ([Interoperability](interop.md)) |
| `n`, `r` | Notices, read again |

`/hub skills`, `/hub plugins`, `/hub extensions`, `/hub agents`, `/hub prompts` and `/hub playbooks` open it filtered. `/hub install <ref>` and the other verbs open the review directly.

## What PanCode itself may install

- The model finds packages with `gateway(op="call", capability="pancode_hub", args={})` and may propose one. Every `pancode hub` command that changes something asks you, at every autonomy level; without a person it is refused, and workers cannot run it. Reading and `--dry-run` do not ask.
- When your request fits a skill that is not installed, PanCode may ask once per session: "Install for this project", "Install globally", "Not now" or "Never offer this skill". "Never" is saved per skill version in `<configDir>/skill-promotion-declines.json`. Headless runs only mention the command.
- `/skill <name>` for a skill in the catalog that is not installed asks to install and run it.
- The model may not edit installed packages at autonomy `default`. At `yolo` this holds only for your config directory.

### Bundled packages

`pancode hub search --kind plugin` lists plugins, `--kind skill` the skills, for example `plan-interview`, `code-review`, `context-handoff`, `skill-authoring` or `harden` (a security check of a repository). They install offline.

## Science plugins

| Package | For | Needs |
| --- | --- | --- |
| `plugin:hpc` | Environment modules and Spack, parallel HDF5 and MPI-IO, Darshan logs | These programs on the cluster; without them the skills say what is missing |
| `plugin:science-data` | Finding datasets, keeping results in the [project store](panstore.md), HDF5, NetCDF and Parquet through the built-in `data` tool | A catalog file for datasets outside the project |
| `plugin:literature` | Checking citations, ranking testable hypotheses | `plugin:pancite`, `uvx`, network |
| `plugin:life-science` | PDB, UniProt and PubChem lookups | Network |
| `plugin:data-analytics` | Tables, charts, dashboards, models | See [Data analytics](analytics.md) |

Each plugin's `README.md` under `hub/packs/plugins/<name>/` has its setup. The literature plugin uses the PanCite server:

```bash
pancode hub install plugin:literature --project
pancode hub install plugin:pancite --project
pancode mcp trust pancite            # start it and use its tools
pancode mcp trust pancite --network  # let sandboxed workers use it
```

Then `/reload hub` and `/reload mcp`. The servers of `plugin:hpc` and `plugin:science-data` need no approval, because they are files of the bundled package and match its checksum. A server started with `uvx`, `npx` or a URL always needs `pancode mcp trust <id>`. A version pinned there fixes what is asked for, not the bytes the registry delivers.

## TypeScript simplify plugin

`plugin:ts-simplify` makes TypeScript and JavaScript simpler without changing behaviour. `/skill ts-simplify <target>` works on a file or two; for a folder or a branch it starts the `ts-simplifier` agent, which checks after each step and undoes a step that fails.

## Where packages come from: indexes and tiers

Later ones win: the index in this release, the signed index from `https://pancode.dev/hub-index/`, your `<configDir>/hub.yaml`, the project's `.pancode/hub.yaml`. An index given with `--from` is read alone.

| Tier | Means | Skills and prompts load |
| --- | --- | --- |
| `core` | Part of PanCode | Yes |
| `verified` | External, reviewed, with an allowed licence | Yes |
| `listed` | External, checksum and address checked only | Only with `integrations.hub.trustProjectImports: true` |

No tier is an endorsement. A name stays with its publisher: installing it from another is refused with `hub_publisher_collision`.

Catalog packages pinned to a repository commit fetch from GitHub on install. The signed index is checked when the last check is more than six hours old; `pancode hub refresh` does it now and `pancode hub status` shows the result. If a check fails, PanCode keeps what it had. `update PanCode for <name> <version>` means the newer package needs a newer PanCode. Set `integrations.hub.index` to `""` to turn the online index off. A package withdrawn for security shows `pack_revoked` and stops loading, also offline: remove it or update. How signing works is in [Hub signing and publication](../architecture/panhub.md).

## Add your own package or index

```bash
pancode hub validate ./lab-workflow            # check, runs nothing
pancode hub register ./lab-workflow --project  # add to the project's index
pancode hub install plugin:lab-workflow --project
pancode hub package ./my-skill                 # give a bare SKILL.md folder a manifest
```

An index row needs `kind`, `name`, `description`, `version`, `sha256` and a source: `sourceUrl` (a path beside the index, or a GitHub tree address) or `source: {repo, commit, subdir}` with a full commit. How to write a package is in [Authoring plugins](authoring-plugins.md).

To keep your index in a private Git repository, set `integrations.hub.sync: true`, name the remote `hub` in its folder, and confirm it with `pancode hub remote confirm <url>`. Then `pancode hub sync` and `pancode hub push` move the index, not the installed packages.

## Import a plugin made for Claude Code or Codex

`pancode hub import <folder | https://github.com/owner/repo/tree/ref/path>` shows a plan and asks `Import this plan? [y/N]`; `--yes` accepts it. Skills keep their text, commands become prompts, Claude agents become read-only agents. Hooks, servers and scripts are listed and not activated. The skills and prompts load only with `integrations.hub.trustProjectImports: true`. An import cannot be updated: remove it and import again.

### External and community packages

An external package stays in its owner's repository. A maintainer enrols the publisher and its signing key in `hub/community/publishers.yaml`; the publisher then adds one file `hub/community/<publisher>/<name>.yaml` that pins a signed commit. The steps are in `hub/community/README.md`, the terms in `hub/TERMS.md`.

## Lifecycle receipts

The last 512 installs, updates and removals are in `<stateDir>/hub-receipts.json`, with version, checksum, source and who did it. The hub and `/extensions` show the last one of a package.
