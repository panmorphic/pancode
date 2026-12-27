# Environment variables

Move PanCode's directories, pass keys and proxies in CI, and record a trace.

## When to use a variable

Your everyday choices belong in [the settings](/docs/guide/configuration-reference.html). A variable is for one process: a CI job that holds its key in a secret, a second PanCode kept apart from your own, a proxy, or a terminal that needs simpler output.

Set it in the shell before you start PanCode. A running session does not see a later change.

## Pass a key in CI

PanCode reads a provider's usual variable. With `OPENAI_API_KEY` set and nothing else configured, `pancode run` uses that key and says which model it took:

```sh
export OPENAI_API_KEY="$SECRET"
pancode run --dry-run "List the failing tests."
```

`--dry-run` shows the model and the limits without calling it. A real run on a key that bills per token is refused until the account's own settings allow it, so a job sets this once:

```sh
pancode config set safety.meteredCalls allow --scope user
```

| Variable | Provider |
| --- | --- |
| `OPENAI_API_KEY` | OpenAI |
| `ANTHROPIC_API_KEY` | Anthropic |
| `OPENROUTER_API_KEY` | OpenRouter |
| `GOOGLE_API_KEY` or `GEMINI_API_KEY` | Google Gemini |
| `OLLAMA_API_KEY` | An Ollama connection at `https://ollama.com` |

For any other server, name the variable yourself. PanCode saves the name, never the key:

```sh
pancode configure --id lab --runtime openai-compat \
  --url https://llm.lab.example.org/v1 --model <model> \
  --api-key-env LAB_API_KEY
```

`pancode auth status` lists each provider and whether a key was found, without printing it. On your own machine `pancode auth login` is simpler, because the key then needs no variable.

## Keep a second PanCode apart

`PANCODE_HOME` moves all of PanCode's own folders under one root. Use it to try something without touching your settings, sessions and sign-ins:

```sh
export PANCODE_HOME="$HOME/pancode-trial"
pancode paths
```

`pancode paths` creates nothing. It prints the folders for settings, data, sessions and cache, so you can check the layout before the first start. `--json` gives a script the same answer.

| Variable | What it moves |
| --- | --- |
| `PANCODE_HOME` | All four folders, as `config`, `data`, `state` and `cache` under it |
| `PANCODE_CONFIG_DIR`, `PANCODE_DATA_DIR`, `PANCODE_STATE_DIR`, `PANCODE_CACHE_DIR` | One folder each. They win over `PANCODE_HOME` |
| `PANCODE_INTEROP_HOME` | Where PanCode looks for skills and prompts of your other coding agents. `none` reads none of them |

The four folders must be absolute paths, all different, and none inside another. PanCode refuses to start work in a layout that breaks this, and `PANCODE_HOME` may not be your home folder itself. Without any of these variables PanCode uses the usual places of your system, on Linux the XDG folders.

## Go through a proxy

`HTTPS_PROXY`, `HTTP_PROXY` and their lowercase forms apply to model requests, sign-in and web pages. Your own machine is always reached directly. Name any other server that needs no proxy in `NO_PROXY`:

```sh
export HTTPS_PROXY=http://proxy.example.org:3128
export NO_PROXY=gpu-node-07,10.1.4.22
pancode doctor --verbose
```

The `proxy` row shows what is in effect.

## Adjust the terminal

| Variable | Effect |
| --- | --- |
| `VISUAL`, then `EDITOR` | The editor PanCode opens for a long prompt or a settings file |
| `PANCODE_THEME` | `dark`, `light` or `neutral`, when PanCode guesses your background wrong |
| `NO_COLOR` | Any value turns colors off |
| `PANCODE_REDUCE_MOTION=1` | Stops animation |
| `PANCODE_SCREEN_READER=1` | A plain welcome, no animation |
| `PANCODE_ASCII=1` | Plain characters for a font that lacks the symbols |

## Install and update

| Variable | Effect |
| --- | --- |
| `PANCODE_BIN_DIR`, `PANCODE_INSTALL_DIR` | Where the installer puts the `pancode` command and the versions |
| `PANCODE_AUTO_UPDATE=0` | No updates in the background |
| `PANCODE_UPDATE_CHECK=0` | No check for a new version. `CI` has the same effect |
| `PANCODE_NODE` | A supported Node.js for an npm install: 24.7.0 to <26, or 26.15.1+ |
| `PANCODE_RELEASE_MIRROR` | Install from a mirror of the releases |

## Find out what is slow

`PANCODE_TRACE_BOOT=1` prints the steps of a start with their times. `PANCODE_RENDER_TRACE` takes a file path and records drawing times, never what you wrote:

```sh
PANCODE_RENDER_TRACE="$PWD/render.jsonl" pancode
```

## Limits

- A variable changes only the process that sees it. For every start, use a setting instead.
- A key in the environment is visible to programs you start from the same shell.
- PanCode has more variables than this page, mostly for its own processes. The full list is in the repository, in `docs/guide/environment-variables.md`.
