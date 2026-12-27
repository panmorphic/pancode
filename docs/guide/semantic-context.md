# Semantic search (beta)

PanCode can keep a local search index of a project and find code, wiki pages, approved memories, evidence, recordings and your own result files by meaning. It is off until you configure it. A hit is a pointer to a source, not proof: open the file, page or run before you rely on it.

The code is `src/domains/semantic/`. `pancode semantic --help` lists every command and filter.

## Set up semantic search

You need a connection of type `llamacpp-embed` or `litellm` that serves an embedding model. PanCode starts no server.

```sh
pancode semantic configure --connection litellm --model gateway/embeddinggemma-2-q8 \
  --asset-identity sha256:<model-file-sha256> --projector-identity sha256:<projector-sha256> \
  --modality text --modality image --qualify
pancode semantic inbox preview ./results        # what would be indexed, without saving
pancode semantic inbox add ./results --id results
pancode semantic refresh
pancode semantic search "which run showed the delayed oscillation" --limit 5
```

- `configure` writes the model to `routes.embed` and the rest to `context.semantic`. The only profile is `embeddinggemma-2-q8-768`. `routes.embed` never takes over `routes.side`.
- `--asset-identity` is required. A plain label instead of a hash is accepted but reported as unverified.
- `--qualify` sends a few test requests for the chosen modalities and stores a fingerprint of the answers. It proves that the server accepts them, not that search is good.
- `inbox add` registers a folder for this project; `--scope user` makes it global. Folders are never added by themselves.

## Search the index

The model uses `context(scope="semantic", query="retry after checkpoint")`, which exists only when semantic search was configured at session start. `query` takes up to 2,000 characters and `limit` 1 to 20 (default 5). `kinds` picks from `code`, `wiki`, `memory`, `evidence`, `inbox` and `recording`; `run_id`, `media_type`, `after` and `before` narrow further.

A hit has the path, the place (line, page, cell or seconds), a short excerpt and the method: `exact`, `hybrid`, `semantic` or `lexical`. When the embedding server does not answer, the search goes on with words only and says `Semantic query vector unavailable; lexical retrieval`. For evidence and recordings, open the hit with `evidence(mode="inspect", runId=<evidenceId>)`.

## What gets indexed, and limits

| Source | Condition |
| --- | --- |
| Text, code, notebooks | |
| PDF | Text only, first 50 pages, needs `pdftotext`. Scanned pages are not read. |
| PNG, JPEG, WebP | `--modality image` |
| WAV | `--modality audio`; mono, 16 kHz, at most 5 minutes |
| GIF, MP4, MOV, WebM | As sampled still images; needs `--modality image` and `ffmpeg` |

- One refresh reads at most 1,000 files per folder, 8 MiB per file and 32 MiB per folder. The index holds 10,000 pieces, and at most 10,000 embeddings are computed per day.
- When there is too much, code is left out first, because `code_nav` covers it.
- Ignored files, symlinks, files that look like credentials and paths the project may not read are skipped.

## Refresh and re-embed the index

- `pancode semantic refresh` embeds only what changed. An interrupted or failed refresh keeps the last complete index; `pancode semantic status` shows what is pending or failed.
- `configure --background` refreshes at session start and after the codemap changes, and waits while a model is answering. On a server that holds one model at a time this can unload your chat model.
- `pancode semantic reembed --profile embeddinggemma-2-q8-768` computes everything again. Do this, with `--from <old-profile-identity>`, after the model file, projector or server build changed: vectors of two profiles are never mixed.
- The index is a cache under `semantic/` in PanCode's cache directory. Deleting it loses nothing but the work.

## Record a dispatched worker's output

`pancode run --agent <name> --record "<task>"`, or `record: true` on a `dispatch` call or task, saves what the worker displayed as an asciicast at `<stateDir>/runs/<runId>/recording.cast`. Secrets are masked, and a cut or failed capture is marked incomplete. Whether the run succeeded is decided by its sealed record, not by the recording. `pancode programs install asciinema` adds a player.

## Embeddings for extensions

An extension that declares `runtime.services.embedding: true` can call `ctx.embed(...)` on the same model ([Harness extensions](harness-extensions.md)).
