// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { CommandFlags } from "./lib/flags.js";
import type { spec as configureSpec } from "./specs/configure.js";

export const HELP = `pancode configure

Configure model connections and runtime settings for chat and fleet dispatch.

Usage:
  pancode configure                   guided setup, endpoint shortcut, or settings
  pancode configure --quick           connect an endpoint with recommended defaults
  pancode configure --settings        open the complete settings menu
  pancode configure --section <area>  open one settings area directly:
                                         models, chat, workers, context, safety,
                                         workspace, advanced
                                         Without a terminal this prints the
                                         area's values and exits.
  pancode configure --json            emit your user settings document as JSON (config inspect --json is the effective view)
  pancode configure --edit            edit all user settings in VISUAL/EDITOR;
                                         validate and review before saving
  pancode configure --interop         review detected coding agents as delegation peers
  pancode configure --import <path|https-url> [--yes] [--replace]
                                         add the connections a lab or site setup file
                                         names; shows each address and asks once
  pancode configure --list            list connection runtimes (user-facing only)
  pancode configure --list --all      list every registered runtime including aliases
  pancode configure --id <connectionId> [flags] --runtime <runtimeId>
  pancode configure --help, -h        show this message

In the interactive menus: arrow keys move, enter opens, escape goes back, q
quits. Where the terminal cannot support that, the same menus are numbered and
answered by typing a number, b for back, or q to quit.

Non-interactive flags:
  --id <connectionId>              connection id to register (required when non-interactive)
  --runtime <runtimeId>            runtime to use when registering non-interactively
  --url <url>                      connection base URL (http(s):// or ws://)
  --model <wireModelId>            default model id for this connection
  --api-key-env <VAR>              read API key from this env var at call time
  --api-key <literal>              store API key in credentials.yaml
  --force                          save a model outside the runtime catalog, or one the
                                   connection does not advertise, without refusing
  --model-router                   mark the connection as a model router (one URL, a backend per model)
  --lifecycle <user-managed|pancode-managed>
                                   resident model lifecycle policy
  --verify                         with --id: send one short test request first; save only if it answers
  --no-verify                      guided setup saves without sending its test request
  --context-window <N>             capability override
  --max-tokens <N>                 output token capability override
  --reasoning <true|false>         capability override
  --context-tier <default|long_context>
                                   copilot-sdk only: long_context (default) uses the model's
                                   long-context prompt budget and prices; default opts out
`;

export type SetupArgs = CommandFlags<typeof configureSpec>;
