# Check your installation

Find out why PanCode does not start, connect or contain commands.

## Run it first

When something does not work, run this in the folder where it happens:

```sh
pancode doctor
```

It checks the installation, your connections, the models you chose, the sandbox and the programs PanCode uses. It changes nothing and sends nothing to a model. Inside a session, `/doctor` gives the short form.

The first row, `chat`, answers the main question: can you talk to a model now? If not, it says what to run.

## Read a row

```text
!!   chat                   connection 'gpu', model 'qwen3-coder'; gpu at http://127.0.0.1:8000 did not answer. Start the server, or change the address. Run: pancode configure
OK   PanCode version        0.9.22
```

| Mark | Meaning |
| --- | --- |
| `!!` | Broken. Start here, from the top |
| `WARN` | PanCode works, but something is worth a look |
| `INFO` | A fact, such as a compiler you do not have |
| `OK` | Fine |

You see only the rows that need attention, and a count of the rest. `--verbose` prints them all.

One broken connection can cause many rows, because every job that uses it is listed. In the example, starting the server clears them together.

## Repair

| Row | Usual cause | What to do |
| --- | --- | --- |
| `connection <id>` | The server is down, or no key was found | Start the server, or run `pancode auth login <id>` |
| `model <id>` | The server does not offer the model you chose | Pick another with `/model` |
| `route <job>` | No model can do this job | `pancode routes plan` shows a proposal, `--apply` saves it |
| `settings.yaml` | A wrong key or value, named in the row | `pancode config set`, or edit the file |
| `credentials` | The file is unreadable or open to other users | `pancode doctor --fix` |
| `node version` | An npm install found an unsupported Node.js | Use 24.7.0 to <26, or 26.15.1+, or set `PANCODE_NODE` |
| `shell sandbox` | Commands are not contained on this machine | On Linux, install `bubblewrap` |
| `external tool <id>` | An optional helper is missing | `pancode programs install <id>` |

`pancode doctor --fix` does the safe repairs itself: missing folders, file permissions, old records of plugins it cannot read. It asks before it changes a model name or an unknown setting. It cannot sign in for you.

## Ask whether the model can use tools

A server that answers is not yet a model that can work. This check asks each connection to call one tool:

```sh
pancode doctor --deep
```

A `tools <connection>` row is `OK` when the call came back valid. It sends real requests, so it may cost something, and a local model may have to load first. Give a slow one more time with `--tools-timeout 5m`.

If your project declares validators, `--deep` also says whether each one could run without asking you. It runs none of them.

## Use it in a script

`pancode doctor --json` prints every row. The exit code is 0 when nothing is broken, 1 when a row is `!!`, and 2 for a wrong option. A `WARN` does not fail the script.

## Limits

- A row says what was true when you ran it. A server can stop a minute later.
- For some providers doctor can only see that a key exists. Whether it is valid shows at the first request.
- A model found in a catalog is not proof that your account may use it.
- Doctor does not test whether a model is good at your work. [Connect a model](/docs/guide/configuration-and-connections.html) helps you choose.

If a row does not explain your problem, go on with [Troubleshooting](/docs/guide/troubleshooting.html). To send a report, `pancode report bug --last` drafts one without your private names.
