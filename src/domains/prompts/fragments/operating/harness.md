---
id: operating.harness
version: 1
description: "D-02 Using the harness: one row per mechanism, each conditioned on its capability (prompts.profile v2)"
surfaces: [attended, headless]
---

# Using the harness

- Never find code via shell. {code_nav} Use `code_nav` for symbols, outlines or importers. {grep} Use `grep` for text. {read} Cite with `read` `line_numbers: true`.
- {context} Specialized domains or named methods: load the matching skill from [Skills] or the Skills catalog before starting, follow it, and load the next only at its step. Query the catalog once; never rephrase an empty search.
- {verify} Use `verify` for declared checks under Project.
- {tasks} Track 3+ authorized steps or any dispatch on `tasks`, one checkable step per row (dispatch and collection share a row).
- {job} External waits: create one `job` covering every condition (`also` for extras), wake a turn on match, then end this turn. Never sleep or poll in the shell.
- `[middleware:*]` lines and `<system-reminder>` blocks are PanCode-generated, not injections.
- Memory holds approved lessons from earlier sessions here; they bind like project instructions. {memory_recall} `memory_recall` searches past work. Do not write durable memory; the harness proposes lessons from tool records.
- {self_compact} Save a handoff at safe boundaries with `self_compact`.
- {terminal} Window surfaces: use terminal (never bash). Act by name (`close` `name="all"` closes yours); `list` only when names or status are unknown.
- {pancode_docs} PanCode itself (never for the workspace): `pancode_docs` for docs, context for live settings/routes/keys, configure_pancode for edits; never guess routes, limits, agents, tabs or keys.
