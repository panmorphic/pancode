# Keep results in PanStore

Keep datasets and results outside the working tree, with a record of where each came from.

## Keep a result without committing it

A dataset or a plot does not belong in Git, and a file in the working tree is lost with the next cleanup. PanStore keeps a copy outside the tree, with a record of who saved it, from where, and its hash. Every checkout of the project sees the same store, your workers' included.

Nothing has to be turned on. Two words help: a **tag** is a named box such as `results`, and a **blob** is one file in it, written `results:summary.csv`.

## Save, check, read

```sh
pancode store put results out/summary.csv --note "baseline run"
pancode store list results
pancode store stat results:summary.csv
```

`put` creates the tag when it does not exist. `stat` shows the size, the hash, the origin and one line called `drift`:

| Drift | Meaning |
| --- | --- |
| `none` | The file is what was saved |
| `changed` | Its bytes differ from the record |
| `missing` | The record exists, the file is gone |
| `unrecorded` | The file exists, no record says where it came from |

`get` prints the path of a read-only copy, so a script can read it without touching the original:

```sh
python3 analyze.py "$(pancode store get results:summary.csv)"
```

Use `--to <path>` for a copy of your own. `pancode store history results:summary.csv` lists every save and note. `pancode store verify results` checks a whole tag and exits 1 when something is wrong, which suits a job script.

## Ask Panos to use it

> Run the analysis script on data:measurements.h5, put its summary into the results tag, and tell me whether the stored baseline has drifted.

Reading needs no approval. A new file or note is an ordinary write. Removing a file, or replacing one that exists, needs approval, because the store keeps no earlier version. The safety judge gives it when your request asked for exactly that; otherwise PanCode shows you the file and asks.

When Panos runs the script with its `run_script` tool, the record also names the script and its inputs. Months later `stat` still says what produced the figure.

## Let a worker save results

A worker can read the store. To let it write, create the tag first and say so in the request:

> Give this to a coder worker: rerun the analysis for runs 043 to 045 and put each figure in the results tag. Grant it that tag only.

The worker can then save and annotate files in `results` and in no other tag.

## Share one store between machines

By default the store lives in PanCode's data folder on this machine. To share it, give the project a name in its tracked `.pancode/settings.yaml`:

```yaml
store:
  projectId: sim
```

Then choose the place in the user settings of each machine and restart PanCode. A folder that all of them mount:

```yaml
store:
  backend: shared
  shared:
    root: /mnt/lab/pancode-store
```

Or a bucket on S3 or a compatible service. After saving these lines, `pancode store login` asks for the secret key, tests it and keeps it with your other credentials:

```yaml
store:
  backend: s3
  s3:
    endpoint: https://s3.example.org
    region: us-east-1
    bucket: pancode
    accessKeyId: <id>
    pathStyle: true
```

`pancode store where` prints the place in use. Changing it moves nothing: files saved before stay in the old place until you copy them.

## Limits

- `put` copies the file, so a large dataset takes its size again.
- Replacing a file keeps its history, not its old bytes.
- `pancode reset --data`, `pancode reset --all` and `pancode uninstall` without `--keep-data` delete the store on this machine for good.
- A shared folder must be on Linux, local or NFS. The S3 store takes files up to 5 GiB and cannot be granted to a worker on another host.
- The store has been exercised on Linux only.

[Keep results in the project store](/tutorials/keep-results-in-the-project-store.html) follows one result from a run to a figure.
