# Connect a model

Use a subscription, an API key or a model on your own machine, and choose which model does which job.

## What you need

One model that can call tools. It can come from a subscription you already pay for, an API key, or a server on your own machine. A connection is where PanCode sends requests; a route says which job uses which connection and model.

| You have | Good to know |
| --- | --- |
| A subscription, such as GitHub Copilot, ChatGPT or Claude | You sign in through the browser. PanCode does not count these calls as metered |
| An API key | The provider bills per token. PanCode asks before it uses such a connection, see [Tools and permissions](/docs/guide/tool-usage.html) |
| A model on your machine or in your network | Free to use, and what this model reads stays in your network. A small model needs smaller tasks |

## Add a connection

Run `pancode configure`. Choose a detected connection or add an API key, subscription, model server, gateway or team setup file. In the web app, choose **Guided setup**.

1. Provide what the row asks for: paste a key, sign in to a subscription in the browser, or enter a server's address.
2. For a model server or gateway, PanCode checks reachability and reads the model list.
3. PanCode takes the provider's recommended model, or the only model a server lists. Otherwise you pick from the list. For a local server with no models, load one and choose **Check again**.
4. For an ordinary chat connection, setup sends a short test request. After a failure you can retry, change the key or address, or choose **Save anyway**. Importing a team setup file saves the confirmed settings without that request. The first connection supplies the chat and worker defaults.

The test request shows that the model answers. It does not establish model quality or tool calling, and `--no-verify` skips it. Live, cached, and provider-catalog model lists are labeled separately. Choose a model that supports tool calling for repository work.

Already know the URL? Use `pancode configure --quick` for endpoint-first setup. A lab or team can publish one setup file: `pancode configure --import <path-or-https-url>` reads it, prints where prompts will go, and asks once before saving.

## Use a local model server

Start LM Studio, Ollama, llama.cpp, vLLM or SGLang with a tool-calling model, then run `pancode`. It finds servers on their default ports, such as Ollama on 11434, and offers them. On another address, run `pancode configure` and choose **A model server or gateway**. Check tool calling with `pancode connections --probe --tools --connection <id>`.

## Routes and route sets

`routes` in `settings.yaml` assigns each role (`main`, side roles such as `memory`, `compaction`, `judge` and `triage`, agent groups `agents.fast`, `agents.balanced`, `agents.deep` and individual agent ids) to `connection[/model][:thinking]`. Named tables under `routeSets` switch together with `routes.use`.

Open `/routes` for **Who does what**. Press **Tab** to choose **This session**, **This folder** (`.pancode/settings.local.yaml`) or **Everywhere** (user settings). Select a job, press **Enter** and choose a model. Use **Space** to tick every job it should handle, then **Enter** to save. In `/model`, press `s` to start with **Main chat** selected.

PanCode calls a named route set a **Setup**. Use `/routes use <set>` to switch for this session. A job you pinned separately can still use a different model.

From a shell, `pancode routes`, `pancode routes --why <role>`, `pancode routes set`, `pancode routes use` and `pancode routes plan` inspect and write across user, project and local scopes. See [Switch models with route sets](/tutorials/switch-models-with-route-sets.html).

## Check the connection

```sh
pancode doctor
pancode connections --probe
pancode connections --probe --tools --connection <id>
```

The first says whether chat can run. The second asks each connection whether it answers and which models it has. The third sends a real tool call, which shows whether the model can work in a repository. It spends a few tokens.

If setup fails, check credentials, the endpoint address, and whether the local model is loaded. See [troubleshooting](/docs/guide/troubleshooting.html) for the next step.

## Servers without a built-in runtime

A runtime tells PanCode which API to use. `pancode configure --list` prints the runtime ids you can choose. Amazon Bedrock is not in that list, but a `bedrock` connection in your configuration runs.

| Kind of server | Runtimes |
| --- | --- |
| Local model servers | `lmstudio`, `ollama`, `llamacpp`, `vllm`, `sglang` |
| Cloud providers | `openai`, `anthropic`, `google`, `mistral`, `groq`, `deepseek`, `openrouter`, and others |
| Any compatible endpoint | `openai-compat`, `anthropic-compat`, `litellm` |
| Another agent's login | `claude-code`, `codex-cli`, `opencode-cli`, `pi-cli`, and others; workers only |

A server that speaks the OpenAI or Anthropic API but has no runtime of its own usually works through `openai-compat` or `anthropic-compat`, or through a LiteLLM gateway.

Local runtimes probe the server, report the loaded models, and price usage as free. The compatible runtimes make no local-server assumptions and are priced as free only when the connection declares it.

When none of these fits, a developer can add a runtime as a plugin: a JavaScript file in the `runtimes/` folder of PanCode's config directory, or an npm package listed under `integrations.providerPackages`, which takes effect after a restart.

If a runtime fails to load, check stderr. The [provider adapter cookbook](../architecture/provider-adapter-cookbook.md) describes the runtime descriptor a plugin exports.

Next, let Panos do one small task: [Your first session](/tutorials/first-session.html). On your own server, start with [Run PanCode on a local model](/tutorials/run-on-a-local-model.html).
