# Write a plugin or skill package

A plugin is a folder with a `plugin.json`, skills, prompts, agents, playbooks and the files they read. It holds content only: installing it runs nothing. Code that changes PanCode itself is an [extension](harness-extensions.md), a separate package.

```bash
cp -r <templates>/plugin ./lab-research                      # or start from the example below
pancode hub validate ./lab-research                          # check, runs and installs nothing
pancode hub register ./lab-research --project                # write it into .pancode/hub.yaml
pancode hub install plugin:lab-research --project --dry-run  # look
pancode hub install plugin:lab-research --project            # install; then /reload hub in a session
```

Templates are `hub/_authoring/templates/plugin/` and `hub/_authoring/templates/skill/` in PanCode's repository. After each change run `register` and `install` again with `--force`; without it the old checksum answers `plugin_pin_mismatch`. `pancode hub install ./lab-research --project` installs a folder without registering it. Try it with `/skill <name>`, the prompt's slash command, `/run` or `/fleet run <playbook>`. How to publish it in the catalog is in `hub/README.md` and `hub/community/README.md`.

## Smallest plugin: folder and plugin.json

```text
lab-research/
  plugin.json
  skills/
    research/
      SKILL.md
```

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  "name": "lab-research",
  "version": "1.0.0",
  "description": "Research from supplied lab evidence"
}
```

The `skills/` folder is found by itself. Prompts, agents and playbooks must be declared under [`dev.pancode`](#devpancode-resources-components-and-requirements).

## Root manifest fields of plugin.json

Any other key is an error.

| Key | Rule |
| --- | --- |
| `$schema` | Required, exactly the address above |
| `name` | Required, 1 to 64 of `a-z`, `0-9`, `-`, `.`; begins and ends with a letter or digit, no `--` or `..`; not `state.json` |
| `version` | Required, a semantic version such as `1.0.0`, no `v` |
| `description`, `homepage`, `repository`, `license` | Text |
| `author` | Object with `name`, `email`, `url` |
| `keywords` | List of texts |
| `extensions` | Objects by namespace. PanCode reads only `dev.pancode` |

A file `state.json` in the package root is refused.

## dev.pancode: resources, components and requirements

```json
"extensions": {
  "dev.pancode": {
    "manifestVersion": 1,
    "resources": { "skills": "skills", "prompts": "prompts", "agents": "agents" },
    "components": [
      { "kind": "resource", "id": "methods", "path": "assets/methods.md" },
      { "kind": "skill", "id": "research", "path": "skills/research/SKILL.md", "requires": ["resource:methods"] },
      { "kind": "agent", "id": "researcher", "path": "agents/lab-research-researcher.md", "requires": ["skill:research"] },
      { "kind": "prompt", "id": "start", "path": "prompts/lab-research/start.md" }
    ]
  }
}
```

| Field | Rule |
| --- | --- |
| `manifestVersion` | `1`, required |
| `kind` | `plugin` (default) or `skill` |
| `resources` | Folder for `skills`, `prompts`, `agents`, `playbooks`. `skills` must be `skills`, or `.` in a skill package |
| `components` | At most 1024 of `skill`, `prompt`, `agent`, `playbook`, `script`, `resource`, `tool`, each with `id` (at most 80 of `a-z`, `0-9`, `.`, `_`, `-`), `path` to a file and optional `requires` |
| `requires` | Other packages, as `plugin:<name>` or `skill:<name>`. Installed first, in the same scope |
| `egressPresets` | `npm`, `pypi`, `github`, `crates`, `go`. The user is asked for them ([Package egress presets](panhub.md#package-egress-presets)) |
| `starters` | At most 3 first prompts of up to 60 characters for the home screen; no commands |
| `compatibility.pancode` | Range of PanCode versions, such as `>=0.9.0`. Outside it the package is not installed or loaded |

- Components are only a description: they are checked, and nothing is run. `requires` between them must exist and form no circle.
- All paths stay inside the package, also through symlinks.
- Names seen by users come from files: `prompts/lab-research/start.md` is `/lab-research:start`, `agents/lab-research-researcher.md` is the agent `lab-research-researcher`. Begin agent and playbook names with the package's name. Agent and playbook files lie directly in their folder.
- An agent may name only skills of its own package. Leave out `audience`; any value but `custom` is refused. Workers cannot ask the user.

## Refer to files inside the package

In skills, prompts, agents and playbooks write `${pluginRoot}/assets/methods.md` or `${component:resource:methods}`. PanCode puts in the installed path. A missing file is an error, and the skill, prompt or agent does not load. For a file name with spaces use a component. In a playbook's arguments the reference must be the whole argument: `--file=${pluginRoot}/data.csv` is refused.

## Skill package: a package with one skill

`pancode hub package <folder>` writes the `plugin.json` for a folder that has only a `SKILL.md`. It sets `kind: "skill"`, `resources.skills: "."` and one skill component. A skill package exposes exactly that one skill and no prompts, agents or playbooks. Version `0.0.0` is written; raise it yourself. The frontmatter of `SKILL.md` is in [Skill frontmatter fields](extensions-and-sharing.md#skill-frontmatter-fields).

## Ship an MCP server with a plugin (mcp.json)

A file `mcp.json` in the package root declares servers. They run only after the user approves them with `pancode mcp trust <id>` ([MCP servers of a plugin](plugins.md#mcp-servers-of-a-plugin)).

```json
{
  "mcpServers": {
    "lab": {
      "command": "node",
      "args": ["${PLUGIN_ROOT}/server.mjs"],
      "timeoutMs": 120000,
      "envVars": ["MODULEPATH", "LMOD_*"],
      "toolActionClasses": { "summary": "read", "save_data": "destructive" }
    }
  }
}
```

| Field | Rule |
| --- | --- |
| `type` | `stdio` (default) or `http`. `sse` is skipped with a message |
| `command`, `args`, `cwd`, `env` | For `stdio`. `command` is a program name or absolute path, not a shell. `cwd` is relative to the package |
| `url`, `headers` | For `http` |
| `timeoutMs` | At most 900000 |
| `envVars` | Up to 32 variables taken from PanCode's environment, or prefixes of at least 4 characters with `*`. Never `PANCODE_*`, `NODE_OPTIONS`, `LD_PRELOAD` and the like, or names that look like secrets. Otherwise the server gets a fixed safe set and `env` |
| `toolActionClasses` | [Which tools ask first](#per-tool-action-classes-in-mcpjson) |
| `toolPathArguments` | `{ "<tool>": { "<argument>": "read" } }`, or `write`: which arguments are file paths |

- `${PLUGIN_ROOT}`, `${PLUGIN_DATA}` and `${WORKSPACE_ROOT}` work in `args`, `env` values and `cwd`, not in `command`. They stand for the installed package, a folder it may write to and that updates keep, and the session's project. The server also gets them as variables; `env` must not set them.
- `node` is always the Node PanCode runs on.
- An unknown field or an invalid value drops that server; one outside `mcpServers` drops the file. `network`, `allow` and `fileTargets` are ignored with a warning, because only the user grants them.
- At most 32 servers and 256 KiB.

### Per-tool action classes in mcp.json

`toolActionClasses` gives up to 128 tools a class: `read`, `execute`, `destructive` or `unknown`. A `read` tool can then run without asking while a writing one asks. A tool that is not listed gets the class from the user's approval, `unknown` unless they set `--action-class`. The map counts only for an approved server. `pancode mcp list` shows it, and changing it makes the approval out of date.

## Check a package: hub validate

`pancode hub validate <package | skill folder | SKILL.md>` reads the manifest, all skills, prompts, agents and playbooks, the references and `mcp.json`. It exits 0 when valid and 1 otherwise, and changes nothing.

| Code in `--json` | About |
| --- | --- |
| `ERR_MANIFEST`, `ERR_COMPONENT` | `plugin.json` |
| `ERR_SKILL`, `ERR_PROMPT`, `ERR_AGENT`, `ERR_PLAYBOOK` | That file does not load |
| `ERR_PACKAGE_REFERENCE` | A `${...}` reference |
| `ERR_SERVER` | `mcp.json` |

Programs and core agents the package needs are listed under `prerequisites` and are no error.

## Use the same package in Claude Code or Codex

Both load a skill package with a root `SKILL.md`, and a plugin's `skills/` folder, as they are. Claude Code also reads `agents/`, `commands/`, `hooks/` and `.mcp.json` in the root by itself, and would show a PanCode agent as its own. Put agents elsewhere for such a package, for example `"agents": "native/agents"` in `resources`. Do not add a `skills/` folder to a skill package. Installing PanCode's packages there is in [Interoperability](interop.md).
