# Data analytics with PanCode

PanCode answers questions about tables with its built-in `data` tool. The `plugin:data-analytics` plugin adds a Python project, SQL, workbooks, charts and dashboards, and the board shows what each turn produced.

## Query CSV, TSV, Excel and Parquet files

Ask in your own words. The `data` tool reads the file as a stream, needs no Python and changes nothing.

| You want | Operation |
| --- | --- |
| Columns, types, sheets, a sample | `op: "inspect"` |
| Counts, missing values, distinct values, top values, min, max, mean, sum, dates | `op: "stats"` |
| Totals per group, exact filtered counts | `op: "stats"` with `where`, `group_by`, `aggregates` |
| Some matching rows | `op: "select"` with `where` |

Trust a figure for the whole table only when the result says `complete: true`. Arguments, date handling and limits are in [the `data` tool](tool-usage.md#data-inspect-structured-files-through-the-gateway).

## Start an analysis project

```bash
mkdir analysis && cd analysis
pancode hub install plugin:data-analytics --project
pancode
```

Then say "start an analysis project here". The plugin's `analysis-project` skill copies a [uv](https://docs.astral.sh/uv/) project into the folder: Python 3.12 with numpy, pandas, scikit-learn, statsmodels, matplotlib, Plotly, Streamlit, openpyxl and Jupyter, a `PANCODE.md` with working rules, and `data/`. It asks before `uv sync`, which needs `uv` on `PATH` and the network. Ask "is this folder ready?" for a read-only check with fixes.

Put your files in `data/` and ask. A project install does not change your user settings: to let sandboxed commands reach PyPI, add `pypi` to `safety.egress.main.presets`. An install for all projects (without `--project`) asks to add it.

## Turn on the DuckDB and Excel servers

The plugin brings two MCP servers: `duckdb` runs SQL over local files in memory, `excel` reads and writes workbooks inside the project. They start through `uvx` and stay off until you approve them in your own terminal:

```bash
pancode mcp trust duckdb
pancode mcp trust excel
```

Each command starts the server, prints its tools and approves both. Without a terminal it approves only the start, and names the command that approves the tools (`--surface --hash <digest>`); PanCode itself may not run it. In a running session, use `/reload mcp` afterwards. Tools that only read run without a question; running a query or writing asks first at the `default` autonomy level.

## Skills and agents of the plugin

- Skills: `analysis-project`, `grain-check`, `pandas-descriptive`, `excel`, `charts`, `streamlit-app`, `tableau`, `modelling` (baselines, clusters, forecasts) and `customer-analytics` (cohorts, Pareto, RFM).
- Agents: `data-analyst` runs an analysis, `dashboard-builder` builds charts and Streamlit apps, `dashboard-reviewer` checks them against their numbers, `data-quality` checks what a row is, missing values, duplicates and join keys. The last two do not change files.

For answers in another language, set [`chat.replyLanguage`](configuration-and-connections.md#chat), for example `el`.

## The board: see figures, datasets and model runs

`Alt+4` or `/board` opens the board in the terminal; the desktop app has it under [Board](gui.md#board), and `/views board` lists the same views.

| View | Shows |
| --- | --- |
| Data | Each dataset the session read, wrote or queried, with its size and columns, and the last DuckDB query |
| Chart | The newest figure, then the others |
| Experiment | Every model run recorded in the project; `★` marks the best per target and metric. A run that does not beat its baseline or has leakage notes shows as failed |

`Tab` changes the view, `Enter` opens a row, `r` loads again.

### Board facts

Recording starts when the board first opens in a session. A session that never opens it records nothing. PanCode then keeps names, sizes, columns and query text of what each turn used, never cell values, and they stay with the session when you resume or fork it.

Scripts can add facts PanCode cannot see, such as a model's score, as JSON files in the folder named by `PANCODE_BOARD_FACTS`. The plugin's `grain_report.py` and its `modelling` skill do this. The format is in [Board fact files](../architecture/board-views.md#board-fact-files).

## Images and files in VS Code

- Figures appear in the terminal when `terminal.integrated.enableImages` is on and the GPU renderer is used. Otherwise you see `Images off in VS Code; enable terminal.integrated.enableImages (WebGL)`. `PI_IMAGE_PROTOCOL` overrides the choice.
- `o` on a file in `/views` opens it in the running window of VS Code, Cursor, Windsurf or VSCodium.
- Without `VISUAL` or `EDITOR`, commands that need an editor, such as `Alt+G` for a long draft, use that editor too.
