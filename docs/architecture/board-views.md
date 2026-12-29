# Board views and board facts

What the Board shows, when it records, and the two JSON formats behind it: a view (`pancode.board.view/v1`) and a fact a script writes (`pancode.board.fact/v1`). How to open and use the Board is in [Panes and files](../guide/panes-and-files.md#the-board-panel); analysis examples are in [Analytics](../guide/analytics.md).

## Why the Board says "Nothing recorded yet"

A session records figures and datasets only after you open a Board view in it for the first time. Until then, Data and Chart say `Nothing recorded yet. A session records the figures and datasets its turns produce from the turn after its board first opened.` What earlier turns made is not added later ([collector.ts](../../src/domains/session/board-facts/collector.ts)). Experiment does not depend on that: it reads the project's [fact files](#board-fact-files), from every session.

## The core views

| View | Shows |
| --- | --- |
| `data` | Each dataset the session read, wrote or queried, newest first: rows (`≥` when only a lower bound is known), columns, grain, turn and time, then the last DuckDB query. `fail` marks a broken grain, `pending` a dataset without a profile, `changed since profiled` a file that changed later. |
| `chart` | The newest figure, then every figure with the script or notebook cell that made it. `skipped` marks a file that is gone. |
| `experiment` | Each model run, newest first: metric against baseline, features, leakage. `★` marks the best run per target and metric without leakage. `fail` marks a run that does not beat its baseline or leaks, `pending` one without a baseline. |

Opening a row shows that dataset, figure or run alone.

## What the session store records

After a turn, the main session notes which data and image files the turn touched, in `board-facts.json` in the session's directory ([store.ts](../../src/domains/session/board-facts/store.ts)). It holds paths, column names and types, row and null counts, sizes, times and up to 500 characters of a query, never cell values.

- **Found through:** the paths of file tools, scripts and notebooks a command ran, paths on the command line and in those scripts, the `data` tool, MCP calls that name a data file, and DuckDB queries. When a command, `run_script` or a worker may have written files, PanCode also looks through the working directory for up to 1.5 seconds, 20,000 entries and 8 levels.
- **File types:** `.csv`, `.tsv`, `.parquet`, `.xlsx`, `.xls`, `.jsonl`, `.feather`; `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.svg`; image outputs of notebooks up to 32 MiB.
- **Profiles:** up to 20 datasets per turn. CSV and TSV are read up to 200,000 rows; one that takes over 2 seconds gets no profile. The first sheet of an `.xlsx` is read up to 8 MiB. Other formats show only their size.
- **Kept:** the newest 200 figures and 100 datasets. Resuming continues the store, a fork copies it, removing the session deletes it.

Workers do not record; what they leave in the workspace is found when the dispatch returns.

## The view document: `pancode.board.view/v1`

The validator is `validateBoardView` in [board-view.ts](../../src/core/views/board-view.ts). A document is accepted whole or refused whole with the first reason, which names the field, such as `document.sections[2].rows[4].state must be one of ok, fail, pending, skipped`. Unknown keys, control characters (a `text` section admits newlines), empty required strings and lists over their ceiling are refused.

```json
{
  "schema": "pancode.board.view/v1",
  "title": "Sales review",
  "subtitle": "Descriptive analysis with pandas",
  "updatedAt": "2026-11-29T21:40:00Z",
  "sections": [
    { "kind": "status", "title": "Checks", "rows": [
      { "label": "orders-total", "state": "ok", "detail": "8,412 rows" },
      { "label": "returns-rate", "state": "fail", "detail": "expected 0.071, got 0.069" },
      { "label": "Returns by region", "state": "pending", "open": "returns" }
    ] },
    { "kind": "keyValue", "rows": [ { "key": "Dataset", "value": "data/orders.csv" } ] },
    { "kind": "table", "columns": ["Region", "Sales", "Profit"],
      "rows": [["North", 120540.5, 18233], ["South", 98112, null], ["Total", 218652.5, 18233]],
      "highlight": 0, "open": ["north", "south", null] },
    { "kind": "image", "path": "out/sales_by_region.png", "alt": "Sales by region" },
    { "kind": "image", "path": "analysis.ipynb", "alt": "Monthly sales", "output": { "cell": 4, "index": 1 } },
    { "kind": "text", "title": "Notes", "text": "Profit is a ratio of sums.\nReturns are joined by Order ID." }
  ]
}
```

| Field | Rule |
| --- | --- |
| `schema` | Exactly `pancode.board.view/v1`. |
| `title` | Required, at most 120 characters. |
| `subtitle` | Optional, at most 240 characters. |
| `updatedAt` | Optional ISO 8601 time with a zone (`Z` or `+hh:mm`): when the facts behind the view were read. The layout shows it in local time as `updated 14:05`, with the date in front when it is not today. |
| `sections` | At most 40, drawn in order, each under its optional `title` (at most 120 characters). |

| Section `kind` | Fields and limits |
| --- | --- |
| `status` | `rows`: at most 500 of `{label, state, detail?, open?}`. `state` is `ok`, `fail`, `pending` or `skipped`. `label` at most 200 characters, `detail` at most 400. `open` is one word of letters, digits, `.`, `_`, `:` and `-` that starts with a letter or digit (at most 120 characters): opening the row loads the same view one level down, passing the word to the view's builder. |
| `keyValue` | `rows`: at most 500 of `{key, value}`; `key` at most 120 characters, `value` at most 2,000 and may be empty. |
| `table` | `columns`: 1 to 16 names of at most 80 characters. `rows`: at most 1,000, each holding exactly one cell per column: a string of at most 400 characters, a finite number, or `null`. Numbers are right-aligned. `highlight`: the index of one row to mark, such as the best model. `open`: exactly one entry per row, each an `open` word as for a status row or `null` for a row that does not open, such as a totals row; a row that opens ends with an opens mark. |
| `image` | `path`: relative to the session's working directory, forward slashes, no leading `/`, drive letter, `..` or empty part (at most 400 characters). `alt`: required text (at most 400). `output`: for a notebook path, `{cell, index}`, both counted from 1: which image output of which cell. |
| `text` | `text`: at most 16,000 characters, newlines allowed. |

A source of a view is a `BoardViewSource` with `id`, `title` and `load(arg?)` ([board-source.ts](../../src/core/views/board-source.ts)); `boardViewSources` in [board-views.ts](../../src/session-control/board-views.ts) lists them, and [board-layout.ts](../../src/core/views/board-layout.ts) turns a document into rows for the terminal and the desktop app. A document that is not valid becomes one `fail` row that names the reason.

## Board fact files

A script reports what PanCode cannot see, such as a dataset's grain or a model's score, by writing one JSON file per fact into the folder named by `PANCODE_BOARD_FACTS`. Every command of the main session gets that variable and may write there; a dispatched worker gets neither, so a script writes only when it is set. The folder is `board/projects/<key>/facts/` in PanCode's state directory ([fact-files.ts](../../src/domains/session/board-facts/fact-files.ts)), so facts outlive the session and stay out of the project. The `grain_report.py` script and the `modelling` skill of `plugin:data-analytics` write such files.

```json
{
  "schema": "pancode.board.fact/v1",
  "kind": "dataset",
  "id": "orders",
  "at": "2026-11-29T21:40:00Z",
  "source": "scripts/grain_report.py",
  "dataset": {
    "name": "orders",
    "path": "data/orders.csv",
    "rows": 400,
    "columns": [ { "name": "Order ID", "type": "text", "nulls": 0 }, { "name": "Profit", "type": "number", "nulls": 10 } ],
    "grain": { "keys": ["Order ID"], "holds": false, "duplicates": 199 }
  }
}
```

```json
{
  "schema": "pancode.board.fact/v1",
  "kind": "experiment",
  "id": "Ridge-3f2a9c1b",
  "at": "2026-11-29T21:52:10Z",
  "source": "notebooks/profit.ipynb",
  "experiment": {
    "model": "Ridge",
    "target": "Profit",
    "features": ["Sales", "Discount", "Quantity"],
    "split": "80/20 random, seed 42",
    "metric": { "name": "MAE", "value": 21.4, "better": "lower" },
    "baseline": { "name": "mean", "value": 38.9 },
    "leakage": []
  }
}
```

| Field | Rule |
| --- | --- |
| `schema` | Exactly `pancode.board.fact/v1`. |
| `kind` | `dataset` or `experiment`, with the object of the same name. |
| `id` | 1 to 80 characters of letters, digits, `.`, `_` and `-`, starting with a letter or digit. A file with the same kind and id and a later `at` replaces it, so a rerun overwrites its row. |
| `at` | An ISO 8601 time: when the script recorded the fact. |
| `source` | Optional path, absolute or relative to the project root, of the script or notebook that wrote it. |
| `dataset` | `name` required; optional `path` (absolute or relative to the project root), `rows`, `columns` (at most 512 of `{name, type, nulls}`) and `grain` (`{keys: 1 to 32 names, holds: boolean, duplicates?}`). |
| `experiment` | `model`, `target`, `features` (at most 256), `split` and `metric` (`{name, value, better: higher \| lower}`) required; optional `baseline` (`{name, value}`) and `leakage` (at most 32 notes). |

Strings are 1 to 200 characters and counts are whole numbers from 0. A link, a FIFO or any other entry that is not a regular file is skipped without being opened. A file over 64 KiB or one that does not validate is left out and counted, so a view can say how many were ignored; only the newest 500 files by modification time are read. A fact is marked stale, never deleted, when its `source` file or its dataset's `path` changed more than two seconds after `at`. Write a fact atomically: write a temporary file in the same folder, then rename it to `<kind>-<id>.json`.
