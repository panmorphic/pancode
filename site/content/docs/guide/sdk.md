# Extension API (unstable)

Scaffold, validate and test extensions, and write MCP tool servers.

## Which part you need

You want to add something to PanCode. There are two ways, and this page covers the code for both:

- An **extension** changes PanCode itself: a panel, a status line, a command, a hook, a tool.
- An **MCP server** offers tools to any agent that speaks the protocol, PanCode included.

If the tool should also work in other agents, write an MCP server. If it needs PanCode's screen or its events, write an extension. A procedure in plain words needs neither: write a skill.

## Start an extension

Three commands give you an extension that works, with no `npm install`:

```sh
pancode extensions init lab-hello
pancode extensions validate .pancode/dev/extensions/lab-hello
pancode extensions test .pancode/dev/extensions/lab-hello
```

`init` writes a small package: a manifest, an entrypoint in TypeScript and a test. `--template` chooses the start: `status`, `hook`, `panel`, `tool` or `workspace`. The manifest names everything the code registers, and that list is what a person approves at install.

`validate` prints `Valid` or `Invalid`, each problem, and that list. It also starts the code once in a private copy to confirm that it registers exactly what the manifest says. `test` runs the package's tests. [Write and install extensions](/docs/guide/harness-extensions.html) loads the result into a session and shows the runtime API.

## Write a tool server

Start a project with Node.js 24.7.0 to <26, or 26.15.1+, and install the package under the name `pancode`:

```sh
npm install --save-dev pancode@npm:@panmorphic/pancode
```

Then write `server.mjs`:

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

await serveStdio(defineServer({ id: "notes", version: "1.0.0", tools: [echo] }));
```

`actionClass` is `read`, `execute` or `destructive`. There is no class for writing: a tool that writes a file is `execute` and names the argument that holds the path in `pathArguments`. PanCode believes `read` in an ordinary session and treats it as unknown in a read-only one.

A wrong definition stops the server when it starts, with the reason. Log through the `log` function that `run` receives as part of its second argument, because stdout carries the protocol.

## Use it from PanCode

Add the server, look at what it offers, and approve that list:

```sh
pancode mcp add notes -- node "$PWD/server.mjs"
pancode mcp test notes
pancode mcp trust notes --surface
```

The last command prints a hash and the full command that approves exactly this list. Run that command, then call the tool once by hand:

```sh
pancode mcp test notes --call echo --args '{"text":"hi"}'
```

A call before the approval is refused. Panos sees the tool as `mcp_notes__echo` in the next session. [Other agents, editors and MCP servers](/docs/guide/interop.html) says more about servers.

## All imports

The package `@panmorphic/pancode` holds the API under the Apache-2.0 license:

| Import | Holds |
| --- | --- |
| `pancode/sdk/extension` | The types an extension is written against |
| `pancode/sdk/testing` | A test host that runs an extension in process, under the same rules |
| `pancode/sdk/pack` | The checks and limits PanCode applies to a manifest and to what the code returns |
| `pancode/sdk/tool` | `defineTool`, `defineServer` and `policyManifest`, for MCP tools with a declared policy |
| `pancode/sdk/mcp-server` | `serveStdio`, which serves such a server |
| `pancode/sdk/run-result` | `isAnswerDelivered`, for a program that reads the JSON of `pancode run` |

## Limits

- The API is unstable: imports, types and limits can change in any release. Pin the PanCode version you test against.
- A scaffolded package resolves only `pancode/sdk/extension` and `pancode/sdk/testing` without `node_modules`.
- The scaffold's tsconfig names the installed PanCode by its absolute path, so moving PanCode leaves it pointing at the old place.
- `pancode/sdk/mcp-server` serves tools only, over stdio only, and refuses an inbound line over 4 MiB.
- The class you declare for a server, or the one in a plugin's `mcp.json`, wins over what the server says about itself.
