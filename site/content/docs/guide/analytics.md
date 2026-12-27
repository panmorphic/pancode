# Data analytics with PanCode

Profile tables with the data tool, install the data-analytics pack, and inspect results on the board.

## Ask about a table

PanCode reads tables itself. Put a CSV, TSV, `.xlsx` or Parquet file in a folder, start `pancode` there and ask:

> Profile data/orders.csv. What does one row stand for? Then give me sales and order counts by region, and check that they add up to the total.

Panos uses the built-in `data` tool for this. You install nothing and write no script, and the file is never changed. The totals come from the whole file, not from a sample that the model saw.

The tool answers four kinds of questions:

| Question | What comes back |
| --- | --- |
| What is in this file? | Columns, types, sheet names and a few rows |
| How clean is it? | Per column: how many values, empty cells, stand-ins such as `NA` or `-`, distinct values, smallest and largest |
| How much, by group? | Counts, sums, means and extremes per group, with a total row to check them against |
| Which rows? | The rows that match a condition, page by page |

A date such as `03/04/2026` can mean two things. When the column does not settle it, the tool refuses to guess and shows both readings. Tell Panos which one is right.

### Other formats

The same tool opens more than tables:

| Format | What Panos can ask it |
| --- | --- |
| SQLite | Its tables, and any read-only SQL query |
| HDF5, NetCDF, Zarr | The variables with their shape and units, a slice, or the smallest, largest and mean value |
| JSON, JSON Lines | The structure, a selection, and whether every line can be read |
| ADIOS2 output | Its variables, without their values |

> Open run-042.h5. Which variables does it hold, and is there a NaN in the temperature field?

## Start an analysis project

For charts, models and dashboards, add the data-analytics plugin. It needs [uv](https://docs.astral.sh/uv/) for Python:

```sh
mkdir my-analysis
cd my-analysis
pancode hub install plugin:data-analytics --project
pancode
```

Then say:

> Start an analysis project in this folder.

Panos copies a Python project with pinned packages, a `PANCODE.md` with working rules and an empty `data/` folder. It asks before it downloads the packages with `uv sync`.

The plugin brings skills for checking what a row stands for, summary tables, spreadsheets, charts, Streamlit dashboards, models and customer analysis. It also brings workers, such as `data-analyst` for a whole analysis and `data-quality` for an audit. You name none of them: describe the work, and Panos picks.

## Add SQL and workbook tools

The plugin also carries two MCP servers, `duckdb` for SQL over your files and `excel` for writing workbooks. They start programs from outside, so they stay off until you approve them in this folder:

```sh
pancode mcp trust duckdb
pancode mcp trust duckdb --surface
```

The second command starts the server, shows its tools and prints the command that approves them. Do the same for `excel`. The first start downloads the server.

## See the results

Press `Alt+4` or type `/board`. The Board shows what the session produced:

- **Data** lists each table with its shape and what one row stands for.
- **Chart** shows the figures.
- **Experiment** compares model runs with their baselines.

PanCode records for the Board from the turn after you first open it, so open it early. The same views are in [the web app](/docs/guide/gui.html).

In the terminal of VS Code or Cursor, turn on `terminal.integrated.enableImages` to see figures in place. In `/views`, `o` opens a file in the editor.

## Get answers in your language

Set `chat.replyLanguage`, for example to `el` or `de`. Code, file names and column names stay as they are:

```sh
pancode config set chat.replyLanguage de
```

## Limits

- One pass over a table stops at 256 MiB or 60 seconds and then says it is not complete. Ask Panos to raise the limit before you use such a total.
- Counts of distinct values are exact up to 100,000 per column, and marked as an estimate beyond that.
- Parquet, HDF5 and NetCDF-4 files need a reader that PanCode downloads at first use.
- Correct arithmetic does not make the question right. Check what a row stands for before you trust a sum.

[From a spreadsheet to a chart and a short report](/tutorials/spreadsheet-to-chart-and-report.html) works through one file from start to end.
