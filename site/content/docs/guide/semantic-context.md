# Semantic context

Search your project by meaning with a local embedding route.

## What it adds

`grep` finds the word you typed. Semantic context finds the passage that means the same, in code, notes, PDF text, run records and folders of results. Ask "which run produced the delayed oscillation" and get the note that says so, in other words.

It is a beta feature and off by default. You need it when you do not know the word to search for. For an exact name or error message, Panos already has faster tools.

## Before you start

You need a server for one embedding model, EmbeddingGemma 2 at Q8. PanCode supports this model only, does not start a server for it, and reaches it through a llama.cpp embedding server or a LiteLLM gateway.

With llama.cpp, start the server and add it as a connection:

```sh
llama-server -m embeddinggemma-2-q8.gguf --embedding --port 8081

pancode configure --id local-embed --runtime llamacpp-embed \
  --url http://127.0.0.1:8081 --model embeddinggemma-2-q8
```

The runtime must be `llamacpp-embed`. The ordinary `llamacpp` runtime is for chat models and is refused here.

## Turn it on

Run this once in your project, with the hash of the model file from `sha256sum`:

```sh
pancode semantic configure \
  --connection local-embed --model embeddinggemma-2-q8 \
  --asset-identity sha256:<hash-of-the-model-file> \
  --modality text --qualify
```

`--qualify` sends a small test request and saves the result. The hash ties the index to the model, because vectors of two models cannot be compared. After you change the model or the server's build, run `pancode semantic qualify` again.

## Index a folder and search

PanCode never indexes a folder you did not name. Look first, then add it and build the index:

```sh
pancode semantic inbox preview ./experiment-data
pancode semantic inbox add ./experiment-data --id experiments
pancode semantic refresh
pancode semantic search "Which run produced the delayed oscillation?" --limit 5
```

`preview` lists the files and saves nothing. `refresh` reads the folder together with the project's code map, wiki pages, approved memory and run records. Each hit carries the file, the line or page, and a short excerpt.

In the next session, ask Panos the same question in plain words. Panos searches this index, then opens the original file before relying on it.

## Narrow a search

| Option | Keeps only |
| --- | --- |
| `--kind` | `code`, `wiki`, `memory`, `evidence`, `inbox` or `recording`; repeat it for several |
| `--run <id>` | One run and what belongs to it |
| `--since`, `--until` | Sources from these dates, both included |
| `--media-type <type>` | One file type, such as `application/pdf` |
| `--limit` | Five hits without it, twenty at most |

`recording` is the output of a worker started with `pancode run --agent <id> --record "<task>"`.

## Keep it current

Run `pancode semantic refresh` after you add files. Unchanged files keep their vectors, and an interrupted refresh leaves the last complete index in use. `pancode semantic status` shows when the index was built and what is pending.

To refresh by itself at the start of a session and after the code map changes, add `--background` when you run `configure`. Leave it off when the same server also holds your chat model.

`pancode semantic inbox list` and `inbox remove <id>` manage the folders. Add `--scope user` to `inbox add` for a folder that every project may search.

## Limits

- A hit is a place to look, not proof. Similar words can describe a different run.
- Symbolic links and files that look like credentials are refused, and ignore files are respected.
- Images and audio need `--modality image` or `--modality audio`, and the hash of the model's projector file. Audio must be mono 16 kHz WAV.
- Video is read as still frames and needs `ffmpeg`. Scanned PDFs are not read.
- When the server is down, a search still answers from the last index by matching words, and says so.

[Search by meaning and record a worker run](/tutorials/semantic-context-and-recordings.html) goes through images, audio and recordings.
