# Extension API: write and test extensions and MCP servers

`pancode/sdk/<name>` are the modules for writing extensions and MCP tool servers. They are part of the `@panmorphic/pancode` npm package. Additions to the extension API stay in api 2; a change that breaks an extension gets a new api number. If you use something added later, name the PanCode version that has it in `compatibility`. Code: `packages/sdk/src/`.

| Import | Holds |
| --- | --- |
| `pancode/sdk/extension` | Types for an extension's runtime |
| `pancode/sdk/testing` | A test host that runs an extension in a test |
| `pancode/sdk/pack` | The checks and limits PanCode applies to a manifest and to what a runtime returns |
| `pancode/sdk/tool` | `defineTool`, `defineServer`, `policyManifest` for MCP tools |
| `pancode/sdk/mcp-server` | `serveStdio`, which serves them |
| `pancode/sdk/run-result` | `isAnswerDelivered`: whether the result of `pancode run` holds an answer. Examples: `pancode/schemas/run-end-fixtures.json` |

An extension made with `pancode extensions init` needs no `npm install`. Any other project installs the package under the name `pancode`, with Node `>=24.7.0 <26 || >=26.15.1`:

```bash
npm install --save-dev pancode@npm:@panmorphic/pancode
```

## Create, validate and test an extension

```bash
pancode extensions init lab-hello --template status
pancode extensions validate .pancode/dev/extensions/lab-hello
pancode extensions test .pancode/dev/extensions/lab-hello
```

| Command | Does |
| --- | --- |
| `init <id> [--template status\|hook\|panel\|tool\|workspace] [--out <path>]` | Writes manifest, entrypoint, test, `package.json` and `tsconfig.json` to `.pancode/dev/extensions/<id>` or `--out`. Refuses a folder that is not empty |
| `validate <path>` | Prints problems, what the extension may do with its checksum, and whether the code registers exactly what the manifest declares. For that it starts the code in a private copy. Exits 1 when invalid |
| `test <path>` | Runs `**/*.test.ts` with `node --test` in a temporary folder |

A fresh extension gives the warning `extension_license_missing` until its manifest has a `license`. When you move PanCode, correct the paths in the extension's `tsconfig.json`. Manifest fields, hooks, tools and how to load it into a session are in [Extensions](harness-extensions.md).

## Extension types

The entrypoint exports a function that gets the API and registers handlers:

```ts
import type { ExtensionApiV2 } from "pancode/sdk/extension";

export default function activate(api: ExtensionApiV2): void {
	api.handle("hello", () => ({ text: "hello" }));
}
```

Everything registered must stand in the manifest, here `runtime: {api: 2, entrypoint: runtime/extension.ts, commands: [{name: hello, description: Say hello.}]}`. Only `api: 2` exists.

## Testing

```ts
import { createExtensionTestHost } from "pancode/sdk/testing";

const host = await createExtensionTestHost(packageRoot);
const output = await host.command("hello"); // { text: "hello" }
await host.dispose();
```

The host runs the code in the test's own process, with state in memory and a clock that moves only when told. It has `command`, `observe`, `hook`, `tool`, `action`, `interview`, `leave`, `tick`, `advance(ms)`, and `state`, `store`, `now`.

- Outside `pancode extensions test` it reads only a `pancode-extension.json`. For YAML pass `services.loadManifest` as third argument.
- In a scaffold only `pancode/sdk/extension` and `pancode/sdk/testing` resolve. Others give `ERR_MODULE_NOT_FOUND` until you install the package.

## Check a manifest from code (pancode/sdk/pack)

```js
import { capabilityEnvelope, envelopeDigest, parseExtensionRuntimeV2 } from "pancode/sdk/pack";

const runtime = parseExtensionRuntimeV2({
	api: 2,
	entrypoint: "runtime/extension.ts",
	commands: [{ name: "hello", description: "Say hello." }],
});
console.log(envelopeDigest(capabilityEnvelope(runtime))); // what a user approves, as a SHA-256
```

It throws at the first problem. `parseExtensionOutputV2` and `parseExtensionToolResult` check what a runtime returns, and `RUNTIME_V2_LIMITS`, `VIEW_LIMITS` and `SURFACE_LIMITS` hold the limits.

## Write an MCP tool server

```js
import { serveStdio } from "pancode/sdk/mcp-server";
import { defineServer, defineTool } from "pancode/sdk/tool";

const echo = defineTool({
	name: "echo",
	description: "Echo the text back.",
	input: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
	actionClass: "read",
	run: (args) => ({ text: args.text }),
});

const save = defineTool({
	name: "save",
	description: "Write text to a file.",
	input: { type: "object", properties: { path: { type: "string" }, text: { type: "string" } }, required: ["path"] },
	actionClass: "execute",
	pathArguments: { path: "write" },
	run: async (args, { signal, log }) => {
		log(`saving ${args.path}`);
		// write the file, stop when signal aborts
		return { json: { saved: args.path } };
	},
});

await serveStdio(defineServer({ id: "notes", version: "1.0.0", tools: [echo, save] }));
```

| Field of `defineTool` | Rule |
| --- | --- |
| `name` | `a-z`, `0-9`, `_`, begins with a letter, at most 64 characters |
| `actionClass` | `read`, `execute` or `destructive`. There is no `write`: a tool that writes is `execute` or `destructive` |
| `pathArguments` | Which text arguments are files, `read` or `write` |
| `output` | JSON Schema of the result. `run` must then return `{ json }` of that type |
| `readOnly`, `idempotent`, `openWorld` | Default: `true` for a `read` tool, `false`, `false` |
| `run(args, context)` | Returns `{ text }`, `{ json }` or `{ error }`. An error or exception reaches the client as a failed call |

- `context` has `signal`, `log` and `progress(value, total?, message?)`.
- A wrong definition throws, so the server fails at its start.
- Never write to `process.stdout`: it carries the protocol. `context.log` and `console` go to stderr.
- It speaks MCP `2026-07-28` and `2025-11-25` to `2024-11-05`, over stdio, tools only: no resources and no prompts. A message over 4 MiB is refused.

### Use your server in PanCode

```yaml
# <configDir>/mcp.yaml
version: 1
servers:
  - id: notes
    command: node
    args: [/path/to/notes-server.mjs]
    toolActionClasses: { echo: read, save: execute }
```

```bash
pancode mcp trust notes --surface                 # shows the tools and a checksum
pancode mcp trust notes --surface --hash <sha256> # approves them
pancode mcp test notes --call echo --args '{"text":"hi"}'
```

Without `toolActionClasses` a local server in your own `mcp.yaml` gets `read` or `destructive` from what its tools say about themselves, and `unknown`, which asks, for the rest. Servers of a project, a plugin or a URL are not believed: their tools are `unknown` until you or the plugin give a class. More fields are in [Add an MCP server](configuration-reference.md#add-an-mcp-server); to ship the server, see [mcp.json](authoring-plugins.md#ship-an-mcp-server-with-a-plugin-mcpjson).
