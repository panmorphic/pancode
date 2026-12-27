# Components, workspace packages and licences

One npm package, `@panmorphic/pancode`, ships every component at one version. The folders under `packages/` and `apps/` are private workspace packages or separate builds; none is published on its own. The source tree of the harness is in [Architecture](architecture.md).

| Component | Code | Holds | Guide |
| --- | --- | --- | --- |
| Harness, command `pancode` | `src/` | Panos, the model loop, safety, sessions, dispatch, telemetry, memory, and the terminal, headless and ACP surfaces | [Commands and modes](../guide/commands-and-modes.md) |
| Store, `pancode store` | `packages/store`, `@pancode/store` | Names, layout, locks, records and backends of the project store. It knows no settings or sessions; [store-paths.ts](../../src/core/store-paths.ts) passes them in. | [The store](../guide/panstore.md) |
| Hub, `pancode hub` | `hub/` | The index `hub/index.yaml` and the first-party packs. It is no service; the harness installs, verifies and trusts packs. | [The hub](../guide/panhub.md) |
| Extension API, `pancode/sdk/<entry point>` | `packages/sdk`, `@pancode/sdk` | Types, manifest validators, limits, the tool definition format, a stdio MCP server and a test host. Discovery, sandbox and supervision stay in the harness. | [Extension API](../guide/sdk.md) |
| Data readers | `packages/scidata`, `@pancode/scidata` | Readers of HDF5, NetCDF, Parquet, Zarr, ADIOS2 metadata, xlsx, SQLite, CSV and JSON behind the `data` tool and the app's board | [data](../guide/tool-usage.md#data-inspect-structured-files-through-the-gateway) |
| Desktop and web app, `pancode gui` | `apps/pancode-gui` | Server and browser client, built into `dist/gui/` | [GUI](../guide/gui.md) |
| PanTerm | `apps/panterm` | The terminal window: a patch queue over the Rust terminal Rio, built apart from the TypeScript build | `apps/panterm/README.md` in the repository |
| Analytics collector | `apps/pancode-analytics` | The server that receives usage events; not part of the npm package | [Analytics](../guide/analytics.md) |

- **Dependencies.** The harness imports the three `packages/`; none of them imports another or the harness. The MCP servers of the hub plugins `hpc` and `science-data` are built on `@pancode/sdk`.
- **Licences.** `@pancode/sdk` is `Apache-2.0`. The others are under the Panmorphic License 1.0 in the repository's `LICENSE`. A hub pack states its own licence in its row of the index.
