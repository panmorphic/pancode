# Project context: handbooks, codemap, wiki and home map

PanCode knows a project through four sources: handbooks that people write (`PANCODE.md`, rules), a code index built without a model (`.pancode/codemap.json`), a wiki written by a model (`.pancode/wiki/`), and the task and run records of its sessions. `pancode context` prints the state of the handbook, preload, codemap and imported instruction files. The code is in `src/domains/context/`.

## Which project files PanCode reads and writes

| Path | What it is | Written by | Reaches the model |
| --- | --- | --- | --- |
| `PANCODE.md`, `PANCODE.override.md` | Handbook | You, or `pancode context init` | In the prompt |
| `.pancode/rules/**/*.md` | Rules for matching paths (`paths:` frontmatter) | You | As a reminder once a matching file is in use |
| `.pancode/profile.yaml` | Your preferences for this project | You | A short prompt section |
| `.pancode/state/compiled-handbook.md` | Handbook compiled for a project without `PANCODE.md` | PanCode, no model | In the prompt |
| `.pancode/codemap.json` | Files, symbols, imports (schema v5) | `context index`, `init`, `refresh`, session start, tool edits | Through `code_nav` |
| `.pancode/state.json` | Index fingerprint, project type, orientation | The same commands | At most 2,100 characters of orientation |
| `.pancode/wiki/` | Architecture pages | `context wiki`, or idle updates | A hint in the prompt; pages through `code_nav mode=wiki` |
| `.pancode/user-tasks.json` | Operator tasks | Task operations | `code_nav mode=project` |
| `.pancode/proposals/`, `.pancode/handoffs/` | Handbook drafts, exported handoffs | `context init --propose`, handoff export | Never automatically |

`pancode context reset` deletes `codemap.json`, `state.json`, the compiled handbook, `state/handbook-ledger.json`, `handoffs/` and `proposals/`. It keeps handbooks, rules, profile, agents, skills, prompts, playbooks, artifacts and the wiki. `--all` also deletes `PANCODE.md` after a second confirmation.

## Project handbooks (PANCODE.md)

PanCode loads every `PANCODE.md` from the repository root down to the working directory, outermost first (`loadProjectPancodeMd` in `src/domains/context/pancode-md.ts`).

- **Repository root**: the nearest directory with a `.git` entry. Outside a repository the walk ends at the nearest ancestor that holds `.pancode/` or `PANCODE.md`, below the home directory, owned by you and not writable by others. Without one, only the working directory's handbook loads.
- **`PANCODE.override.md`** is loaded instead of `PANCODE.md` in its directory and discards the handbooks above it. Handbooks below it are added again.
- **Links** that leave the project are ignored with `<file> is a link that leaves the project; ignored`. The same holds for `.pancode/rules`.
- **Size**: up to 200,000 characters go into the prompt. A longer handbook is cut with a marker naming the omitted lines, and `pancode context` says which lines were left out. Your own handbook, `<config>/PANCODE.md`, may be at most 32 KiB.
- The text is kept as written, except that headings drop one level in the prompt.
- In PanCode's own checkout, `PANCODE-DEV.md` is loaded first.

Write in a handbook what an agent gets wrong after reading the code: invariants, unusual conventions, change recipes, verification that is not obvious.

### Which handbook rules a worker gets

A bounded worker gets at most 6,000 characters of the handbook, chosen by section title and path (`src/domains/context/handbook-units.ts`):

| Section title contains | Goes to |
| --- | --- |
| `invariant` | every worker, first |
| `operat`, `harness`, `orchestrat`, `routing`, `fleet` | the main session and workers of the orchestration class |
| `git`, `release`, `commit`, `branch`, `publish` | git workers |
| `docs`, `documentation`, `prose`, `changelog` | documentation and writing workers |
| `test`, `verif`, `CI`, `lint`, `check` | verifying and writing workers |
| anything else | writing and verifying workers |

When a dispatch names paths, a section that cites backticked repository paths goes only to workers whose paths match, except sections titled Conventions, Tests, Gotchas, Git or release, and Docs or prose. Override both on the line after the heading: `<!-- pancode: audience=verify paths=vendor/** -->`. The worker is told which sections it did not get. A handbook without `##` sections is cut to its first 1,500 characters. What else a worker receives is in [Worker context](worker-context.md).

### Projects without a PANCODE.md: the compiled handbook

PanCode compiles a handbook without a model from the project's own checker rules, the rules in other agents' instruction files whose citations still resolve, its verification commands and its tree. It does this on a worker thread at session start and again when those files change, so the first session may start without it. The main prompt takes in a new compile from the next session; `pancode context` names its rules and sources. Writing a `PANCODE.md` replaces it.

## Generate or check a handbook: pancode context init

`pancode context init` explores the repository with a model and writes `PANCODE.md` and the codemap. It never replaces an existing `PANCODE.md` unless you ask:

| Flag | Effect |
| --- | --- |
| `--propose` | Writes a draft to `.pancode/proposals/` |
| `--accept [<id>]` | Writes a reviewed draft to the handbook, byte for byte; refuses if the handbook changed since |
| `--apply` | Replaces the handbook, using the old one as source |
| `--rewrite` | Replaces it with a fresh draft; keeps only hard invariants whose cited paths and symbols still exist |
| `--heuristic` | No model, offline |
| `--adopt` | Refreshes only the managed "Imported agent context" section |
| `--verify` | Checks every rule against the tree without a model; exits 1 when one is `stale` or `contradicted`. With `--apply` it writes a proposal without those rules |
| `--depth quick\|standard\|deep` | 8, 16 or 32 tool calls; 2, 4 or 8 minutes |

Verdicts (`verified`, `stale`, `contradicted`, `unverifiable`) are stored in `.pancode/state/handbook-ledger.json`. A generated handbook has at most 200 lines and 12,000 characters. PanCode writes its verification section from the package scripts and CI files itself, not from the model. Rules that restate an earlier one are merged, and the output lists them.

`--adopt` reads the instruction files, rules and skills of Claude Code, Codex, Gemini, Copilot, Cursor, Windsurf, Cline, Aider and OpenCode in the project, writes at most 20 rules whose citations still exist into `PANCODE.md`, and changes none of those files. `--global` also reads `~/.codex/AGENTS.md`; `PANCODE_INTEROP_HOME=none` turns that off.

## Codemap

The codemap is the code index `code_nav` searches. `pancode context index` builds it without a model; `pancode context refresh` updates it, with `--wiki` the wiki too, and sessions refresh it at start and after edits. A missing, damaged or stale index does not break `code_nav`, which builds its own in memory.

- A linked Git worktree without a codemap starts from the one in the main checkout and parses only the files that differ. The main checkout is only read.
- From 256 files on, up to four threads parse side by side, always one fewer than the machine has cores. The result is the same as with one.
- Files over 2 MiB get no symbols. Files over 512 Ki characters, and files whose parse takes over a second, are read by line patterns instead of a parser.
- Grammars for Ruby and C# are downloaded the first time such a file is indexed and checked by SHA-256. When that fails, symbols may be incomplete, the result says so, and PanCode tries again after 10 minutes.
- `dependents` lists importers, not callers.

```text
code_nav({mode:"project"})                      Git state, tasks, orientation
code_nav({mode:"symbol", query:"solve"})        where a symbol is defined
code_nav({mode:"outline", query:"src/a.ts"})    symbols of a file
code_nav({mode:"deps", query:"src/a.ts"})       what it imports
code_nav({mode:"dependents", query:"src/a.ts"}) what imports it
code_nav({mode:"wiki", query:"architecture"})   wiki pages
```

`source=pancode` searches PanCode's own shipped source instead of the project; it has no `project` or `wiki` mode. In an installed package most TypeScript files are packed in `dist/assets/source.pack`: `read` and `code_nav source=pancode` can open them, `grep`, `find` and `bash` cannot.

`pancode context map [--out <file.html>] [--json]` writes a standalone HTML map, by default to `.pancode/artifacts/maps/<repo>.html`. No model is called.

## Architecture wiki

`pancode context wiki` has workers write Markdown pages about the project under `.pancode/wiki/`: one planning turn by `wiki-planner`, then one dispatch per page. `--preview` shows pages, model, likely time and cost without a model call.

- In a session: `/context wiki generate|update|continue|stop`. It shows the preview first; add `--confirm` to run. `stop` keeps finished pages in `.pancode/wiki-staging-*`, and `continue` resumes.
- From the command line, a local model writes one page at a time and any other three. `--concurrency <n>` (1 to 200) changes that for a model that is not local. In a session, one page is written at a time.
- `--targets <connection/model[:slots],...>` spreads the pages over several models, each as many at once as its slots say: by default 1 for a local model and 3 for any other. A model whose provider fails gets no more pages, and another one takes the page. When none is left, the run stops and the other pages stay pending. Without `--targets`, the models of the route are tried in order.
- An update shows the writer what changed in the page's sources, at most 12 KiB of the Git diff for each page, with secrets masked.
- The run names each stage it finishes: `indexed`, `planned`, `written`, `assembled`, `published`.
- Other CLI flags: `--update`, `--retry-pending`, `--replan`, `--status`, `--side`, `--pages`, `--max-pages`, `--depth auto|simple|medium|detailed`.
- A page is out of date when a source file it was written from has changed. `--status`, `code_nav mode=wiki` and the prompt hint all report it.
- `context.wiki.autoUpdate` (default `false`) updates up to 3 pages at a time on `routes.side` while the session is idle, and stops as soon as you work.

## Home map

With `context.homeMap.enabled: true` (default `false`), PanCode adds a short map of your home folder's projects to the prompt, at most 2,400 characters. It is orientation only and grants no access.

| Setting | Default | Purpose |
| --- | --- | --- |
| `context.homeMap.enabled` | `false` | Scan the home folder and add the map. |
| `context.homeMap.ignore` | `[]` | More folder names or patterns to skip. |
| `context.homeMap.extraRoots` | `[]` | More folders to scan. |

The map is stored in `<stateDir>/home-map.json` and also completes folders for `/cwd` (`src/domains/context/home-map.ts`).
