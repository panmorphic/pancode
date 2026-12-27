# Install on a cluster

Install PanCode on a login node with an old glibc, a proxy, or no internet.

## Install on the login node

You need no root and no module. On Linux x64 with glibc 2.28 or newer, run the installer as yourself:

```sh
curl -fsSL https://pancode.dev/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"
pancode doctor
```

It needs `curl` or `wget`, `tar`, `gzip` and a SHA-256 tool, and brings its own Node.js. The versions go under `~/.local/share/pancode-install`, the command under `~/.local/bin`. Compute nodes that mount the same home run the same command.

Behind a proxy, export it first. PanCode reads the same variables when it runs, so also name the cluster hosts it should reach directly:

```sh
export https_proxy=http://proxy.example.org:3128
export NO_PROXY=gpu-node-07
```

On a small home quota, install elsewhere:

```sh
curl -fsSL https://pancode.dev/install.sh | sh -s -- --install-dir /project/$USER/pancode
```

## Connect a model

If your site publishes a setup file, import it. PanCode shows each address and asks once:

```sh
pancode configure --import https://hpc.example.edu/pancode/setup.yaml
```

A subscription works without a display: `pancode auth login openai-codex --method device` prints a link and a code for your own computer.

You can also serve a model on a compute node. Start the server in a job, forward its port to the login node, and point PanCode at it:

```sh
# in the job on gpu-node-07
vllm serve Qwen/Qwen3-Coder-30B-A3B-Instruct --port 18000

# on the login node
ssh -N -f -L 18000:localhost:18000 gpu-node-07
pancode configure --id gpu --runtime vllm --url http://127.0.0.1:18000 \
  --model Qwen/Qwen3-Coder-30B-A3B-Instruct
pancode routes set main gpu
pancode routes set agents gpu
```

An address that does not answer yet is saved with a warning, so you can configure before the job starts. `pancode doctor` then says whether the server answers. Pick a port other users are unlikely to take.

## Send a job through the scheduler

Ask in words and name the action:

> Submit job.sh to the short queue, tell me when it starts, and show me the last lines of its log when it ends.

`sbatch`, `squeue` and the other Slurm, PBS, LSF and Flux commands run outside the sandbox, because they must reach the scheduler. Before one runs, the safety judge compares it with your request, and it asks you when it cannot decide.

Panos has to call the scheduler command itself. A script that calls `sbatch` stays in the sandbox and cannot reach the scheduler.

## Let it write to scratch

A sandboxed command writes only to the project and the temporary folders. Add your scratch space to your user settings, with an absolute path:

```yaml
safety:
  scratchRoots: [/scratch/alice]
```

Keep results out of Git with `pancode store put results run-042.h5`. Every checkout of the project on this host sees them; [PanStore](/docs/guide/panstore.html) says how several hosts share one store.

## On a login node other people use

- When PanCode finds a model server on a local port, it names the account that runs it and asks first. Say no to a server that is not yours, because its owner can read your prompts.
- Conversations are written for you alone. `pancode doctor` warns when the folder that holds them is open to others, and `pancode doctor --fix` closes it.
- A login node is no place for a long build. Let Panos submit it as a job.

## Older systems and ARM

Without a bundle for your machine the installer stops and names the other way. Get a supported Node.js, for example `nodejs` from conda-forge, which runs on an older glibc and on ARM. It must be 24.7.0 to <26, or 26.15.1+. Then:

```sh
npm install -g @panmorphic/pancode
```

If an older `node` comes first on `PATH`, set `PANCODE_NODE` to the newer one.

## No internet at all

On a connected machine, download `install.sh` and the bundle for the cluster from the GitHub release. Copy both over and run:

```sh
sh install.sh --bundle pancode-<version>-linux-x64.tar.gz
```

Nothing else is fetched. Such an install stays at its version, so update it the same way. A site that mirrors the releases sets `PANCODE_RELEASE_MIRROR` to the mirror's address, which may be a `file://` path on a shared filesystem.

The installer compares every download with the release's checksums and stops on a mismatch. `gh attestation verify <file> --repo panmorphic/pancode` also checks where a file was built.

## Skills for cluster work

The `hpc` plugin adds skills for modules and Spack, parallel HDF5 and MPI-IO, and Darshan logs:

```sh
pancode hub install plugin:hpc --project
```

`pancode doctor --verbose` lists the compilers, MPI launchers and `sbatch` it finds on `PATH`.

## Limits

- The bundle covers Linux x64. ARM and musl systems use the npm way.
- Without internet the code map reads Ruby and C# less exactly, and the `data` tool needs its HDF5, NetCDF and Parquet readers placed by hand. It names the file.
- The plugin's module skill has been tried against stand-ins, not on a live cluster.

To run workers on the cluster while your conversation stays on your laptop, follow [Run workers on another machine](/tutorials/run-workers-on-another-machine.html).
