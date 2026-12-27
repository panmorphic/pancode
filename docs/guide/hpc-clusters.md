# HPC clusters

Run PanCode on a cluster: install it without root on a login node, connect a model behind a proxy or on a compute node,
let the agent use the scheduler, and share one home between nodes and users.

## Install on a login node without root

```bash
curl -fsSL https://pancode.dev/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"
pancode doctor
```

On Linux x64 with glibc 2.28 or newer the installer brings its own Node.js. It uses no `module load`, no system `node` and
no `sudo`, and needs `curl` or `wget`, `tar`, `gzip` and one of `sha256sum`, `shasum` or `openssl`. Everything goes into
your home: versions under `~/.local/share/pancode-install`, the launcher in `~/.local/bin`. Compute nodes that mount the
same home run the same launcher.

- **Small home quota:** `--install-dir /project/$USER/pancode` puts the versions elsewhere. The installer stops with
  `only <n> MB free under <dir>` when less than about 488 MB is free.
- **pancode.dev is blocked:** take `install.sh` from
  `https://github.com/panmorphic/pancode/releases/latest/download/install.sh` and pass `--version <X>`, because the name of
  the latest version is on pancode.dev.
- **`glibc` cannot be detected:** `PANCODE_TARGET=linux-x64` forces the bundle.

All options are in [Installer options](installation-and-lifecycle.md#installer-options).

### Old glibc, musl or ARM: use your own Node.js

The installer stops with `no PanCode bundle for ...` there. Install Node.js `>=24.7.0 <26 || >=26.15.1` yourself, for
example conda-forge `'nodejs>=24.7,<26'`, then run `npm install -g @panmorphic/pancode` with it. Official Node 24 builds
need glibc 2.28 too.

When the default `node` is too old and you cannot change it, name another one:

```bash
export PANCODE_NODE=/path/to/node24/bin/node
```

`pancode` then runs under that Node. Without it, `pancode requires Node.js >=24.7.0; this is ...` or
`pancode refuses Node.js 26...` says what to do.

### Air-gapped cluster or a release mirror

Download the bundle and `install.sh` from `https://github.com/panmorphic/pancode/releases` on a connected machine, copy
both over, and run:

```bash
sh install.sh --bundle pancode-<version>-linux-x64.tar.gz
```

It fetches nothing and pins that version, so install the next one the same way. `--include-claude-sdk` is refused with it.

A site mirror is `PANCODE_RELEASE_MIRROR=<base>`, with `<base>/channel/latest` (one line with a version) and
`<base>/v<version>/` holding `SHA256SUMS` and the bundles. `https://`, `http://` and `file://` work, so a shared folder is
enough. The update check of an installed PanCode reads an `http` or `https` mirror from the same variable.

The installer checks a downloaded bundle against `SHA256SUMS` before it unpacks it, and a mismatch stops it. On a machine
with the GitHub CLI you can also check where a bundle was built:

```bash
gh attestation verify pancode-<version>-linux-x64.tar.gz --repo panmorphic/pancode
```

A few files download on first use, such as the readers of the `data` tool for HDF5, NetCDF-4 and Parquet. How to put them
in place offline is under [First-use downloads](installation-and-lifecycle.md#first-use-downloads-and-air-gapped-hosts).

## Proxy: https_proxy and NO_PROXY

```bash
export https_proxy=http://proxy.example.org:3128
export http_proxy="$https_proxy"
export NO_PROXY=gpu-node-07,10.1.0.0/16
```

Export these before you install and in the shell that starts `pancode`. They apply to the installer, model requests,
probes, sign-ins and web fetches. The lowercase name wins over the uppercase one. `pancode doctor --verbose` shows the
`proxy` row.

`localhost`, `127.0.0.1` and `[::1]` always go direct. `NO_PROXY` takes, separated by commas or spaces and with an optional
`:port`:

| Entry | Goes direct |
| --- | --- |
| `example.com` or `.example.com` | That host and every host below it |
| `*.example.com` | Only the hosts below it |
| `10.1.0.0/16`, `192.168.*` | Requests to an IP address in the range. A host name is not resolved, so name the host as well. |
| `*` | Everything |

## Connect a model on a cluster

PanCode reaches a model over HTTP: a provider, a site gateway, or a server you run in a job.

- **Your site publishes a setup file:** `pancode configure --import https://hpc.example.edu/pancode/setup.yaml`, then
  export the key variable it names ([Setup files](configuration-and-connections.md#setup-files)).
- **A gateway or server you know:**

  ```bash
  pancode configure --id lab --runtime openai-compat --url https://llm.lab.example.org/v1 \
    --model qwen3-coder-480b --api-key-env LAB_API_KEY
  pancode routes set main lab/qwen3-coder-480b
  ```

  `pancode configure --list` names the runtimes. An address that does not answer is saved with a warning, so this works
  before the server is up. Workers follow the chat route until you set `agents`.
- **Interactively:** run `pancode`, or `pancode configure`.

Check with `pancode doctor`, then `pancode run --read-only "Summarize this repository."`

### A model server on a compute node

Start the server inside a job, forward its port to the login node, and connect to the forwarded port:

```bash
# in the job on gpu-node-07; add the tool parser flags your model needs
vllm serve Qwen/Qwen3-Coder-30B-A3B-Instruct --port 8000

# on the login node
ssh -N -f -L 18000:localhost:8000 gpu-node-07
pancode configure --id gpu --runtime vllm --url http://127.0.0.1:18000 --model Qwen/Qwen3-Coder-30B-A3B-Instruct
pancode routes set main gpu/Qwen/Qwen3-Coder-30B-A3B-Instruct
```

Take a port other users are unlikely to use. `http://gpu-node-07:8000` works directly when the login node reaches it; put
the host in `NO_PROXY`. Parser flags are under
[Use a local model server](configuration-and-connections.md#use-a-local-model-server).

### Sign in without a browser

`pancode auth login openai-codex` prints a link to open on your own computer and a code when this machine cannot open a
browser. `--method device` asks for that on any machine.

## Scheduler clients

The agent runs `sbatch`, `squeue` and the other clients outside the OS sandbox, because they reach the scheduler through
a daemon's socket the sandbox blocks. Ask in words, such as "submit job.sh and tell me when it starts". Each such command
is reviewed like `ssh`: at `default` the safety judge decides and you get a card when it has no verdict; contained `yolo`
runs it only when your own message names it
([How each level treats an escaping command](sandbox-and-safety.md)).

Recognized clients: `sbatch`, `srun`, `salloc`, `scancel`, `squeue`, `sacct`, `sinfo`, `scontrol`, `sstat`, `sprio`,
`sacctmgr`, `sreport`, `sattach`, `sbcast`, `qsub`, `qstat`, `qdel`, `qalter`, `qhold`, `qrls`, `bsub`, `bjobs`, `bkill` and
`flux` (`SCHEDULER_CLIS` in `src/domains/safety/containment.ts`).

A scheduler command stays in the sandbox, and fails there, when:

- a script calls the client itself. Run the client in the command line instead.
- the same command line sets `PATH`, `LD_LIBRARY_PATH` or `PYTHONPATH`, or sources a file. Start `pancode` from a shell
  where the client already works.
- the client is a file of the workspace, such as `./sbatch`.
- a job or `/loop --command` polls the scheduler while `safety.confine` names `jobs`. Leave `jobs` out of that list.

`pancode doctor --verbose` shows a `scheduler commands` row when a client is on `PATH`, and a `toolchain <name>` row for
each of the compilers, MPI launchers, build tools, `python3` and `sbatch`.

## Write to scratch, keep results out of Git

A sandboxed command writes only to the project and the temp folders. Add your scratch space to your user settings, as an
absolute path:

```yaml
safety:
  scratchRoots: [/scratch/alice]
```

`pancode store put results run-042.h5` keeps a result where every checkout of the project sees it
([Store](panstore.md)).

## Shared login nodes and shared homes

- **Private state:** sessions and tool output are for you alone. `pancode doctor` warns when others can enter the state or
  data directory, and `pancode doctor --fix` sets them to 700. Keep `PANCODE_HOME` out of shared project space.
- **A model server you do not run:** in a home without a chat model PanCode may find a server on a local port and asks
  first. On Linux the question says `The listener belongs to user <name>` when it is somebody else's, and defaults to no.
  Its owner can read every prompt you send.
- **One home on several nodes:** each node counts its own workers against its own limits. When a node dies, its worker slots
  are free about 90 seconds after its last sign of life. Its session is released with `pancode session terminate <id>
  --force` once its heartbeat is three minutes old.
- **Apptainer with `--pid` or `--containall`:** PanCode outside and inside the container do not take over each other's
  locks, sessions or worktrees. After the container has exited, a lock is free after 30 seconds and a session after three
  minutes; its task worktree stays, and `pancode doctor` names it. Do not write to one store from the host and such a
  container at the same time, because the store's lock compares plain process ids.
- **Workers on another node:** register it with `pancode fleet hosts setup <id> --host <host>`
  ([Host setup](fleet-dispatch.md#host-setup)). A node without an OS sandbox refuses native workers unless its `fleet.hosts`
  entry has `allowUnsandboxed: true`.

## HPC plugin: modules, Spack, Darshan, parallel I/O

```bash
pancode hub install plugin:hpc --project
```

Run `/reload hub` in an open session afterwards. The plugin has an MCP server, `hpc`, that reads nodes, modules, Spack and
Darshan logs, and three skills that fall back to the cluster's own programs. It needs no network. Start `pancode` from a
shell where `module avail` works, because the server takes the module settings from there.

| Skill | Use it for |
| --- | --- |
| `hpc-modules` | Find modules and Spack installs, and plan the loads a script needs |
| `hpc-parallel-io` | Correct and tune parallel HDF5 and MPI-IO |
| `hpc-darshan` | Summarize a Darshan log and name the counters behind each finding |
