# The store: keep datasets and results outside the repository

The store keeps files per project, outside the working tree, and records who put each one, from where and with which checksum. A **tag** is a container, a **blob** is a file in it, and `<tag>:<blob>` names one. All checkouts and task worktrees of one repository see the same store.

```bash
pancode store put results data.csv --note "first run"
pancode store get results:data.csv     # prints the path of a read-only copy
pancode store tags
```

The model uses the same store through its `store` tool ([Tool usage](tool-usage.md#store-keep-results-and-datasets-outside-the-working-tree)). The code is in `packages/store/src/` and `src/cli/store.ts`.

## Store commands

| `pancode store` | Does |
| --- | --- |
| `tags` | Tags with class, number of blobs and size |
| `list <tag> [pattern]` | Blobs of a tag. `pattern` is a regular expression for the whole name |
| `stat <tag>:<blob>` | Size, checksum, producing run, who put it, and `drift` |
| `history <tag>:<blob>` | Every record of the blob |
| `put <tag> <file> [--blob <name>] [--note <text>] [--link]` | Stores a file, and creates the tag when needed. A blob of that name is replaced. `--link` saves space where the file system can share blocks, otherwise it copies |
| `get <tag>:<blob> [--to <path>]` | Path of a read-only copy in the cache, or a copy at `<path>` |
| `verify <tag> [pattern]` | Compares blobs with their records; exits 1 when one differs. `--hash-large` also checksums big blobs, `--record-unrecorded` writes a missing record |
| `remove <tag>:<blob>`, `remove-tag <tag>` | Shows what would go; `--yes` deletes it |
| `where` | Where this project's store is, with its key and the id of each root |
| `usage [tag]` | Size per tag and root, and free space of the disk (not a quota) |
| `adopt [<projectKey>]` | Lists stores whose project folder is gone; with a key, moves one to this project |
| `locks`, `locks break <id> --yes` | Shows and removes [locks](#locks-a-write-waits-or-is-refused) |
| `reclaim [--yes]` | Shared folder and S3 only: deletes bytes nothing refers to any more |
| `login`, `logout` | S3 only: the secret key |

All take `--json`. Exit codes: 0 done, 1 failed or `verify` not ok, 2 wrong usage.

Tag names use letters, digits, `.`, `_`, `-` and `/`, at most 200 bytes. Blob names use printable ASCII without `#` and `\`, at most 480 bytes. A tag has a class: `input` (what `put` creates), `output`, `cache` or `archive`.

There are no versions: `put` replaces the bytes, only the records stay.

## Records and drift

Each `put`, `note` and `remove` adds a record that never changes, with the actor: `main` or `worker` (the `store` tool), `standalone` (the command line), `extension` or `mcp`. The checksum is left out above 64 MiB, until `verify --hash-large` adds it.

| `drift` | Means | Do |
| --- | --- | --- |
| `none` | As recorded | |
| `changed` | The file was changed outside the store | `put` it again |
| `missing` | The bytes are gone, or a remove was interrupted | `put` it again |
| `unrecorded` | Stored, but the record failed | `verify <tag> --record-unrecorded` |

## Locks: a write waits or is refused

A write locks its blob, waits up to 30 seconds for another writer and is then refused with the holder's name.

| State in `locks` | Means |
| --- | --- |
| `live` | A running process holds it. It cannot be broken |
| `dead` | Its process is gone. The next writer takes it over |
| `remote` | Held on another host (local store). Check that it has stopped, then `locks break <id> --yes` |
| `unreadable` | Broken lock file; `locks break <id> --yes` |

In a shared folder or S3 a lock is `live` while its holder renews it, and `dead` after 60 seconds without. A writer that lost its lock publishes nothing.

## Roots and placement

By default the store is `store/` in the data directory (`pancode paths`), one folder per project at `projects/<key>/`. `pancode reset --data`, `pancode reset --all` and `pancode uninstall` without `--keep-data` delete it for good.

Add places in your user `settings.yaml` and restart:

```yaml
store:
  roots:
    - name: home
      path: /home/me/.local/share/pancode/store
    - name: scratch
      path: /scratch/me/pancode-store
      durable: false
      purge: files older than 30 days
  placement:
    byClass:
      cache: scratch
```

| Setting | Default | Meaning |
| --- | --- | --- |
| `store.backend` | `local` | `local`, [`shared`](#storing-in-a-shared-folder) or [`s3`](#storing-in-an-s3-bucket) |
| `store.roots` | `[]`, the data directory | List of `name`, absolute `path`, `durable` (default `true`) and `purge` (a remark). The first one holds records and locks and must be durable; `durable: false` takes only tags of class `cache` |
| `store.placement.byTag`, `store.placement.byClass` | `{}` | The root for a new tag, by name or class |
| `store.shared`, `store.s3` | `null` | Below |
| `store.projectId` | none | [Sharing across hosts](#sharing-a-store-across-hosts) |

These are read from your user settings only, except `store.projectId`. A change moves no data. A tag stays on the root it was created on; when that root leaves the list, the tag cannot be reached and `pancode doctor` names it. To move a blob to another store, `get` it to a file, change the settings, and `put` it.

## Sharing a store across hosts

A project is known by the path of its main checkout. For one store from several hosts or paths, give it an id in the tracked `.pancode/settings.yaml` and trust the project's settings:

```yaml
store:
  projectId: sim
```

The id has 1 to 64 of `a-z`, `0-9`, `.`, `_`, `-`. In user settings or `settings.local.yaml` it is ignored with a message. Each host then uses the same folder or bucket, or mounts the same `store.roots`; the mount paths may differ. What was stored before stays under the old key: `where` shows it and `adopt <key>` moves it.

## Storing in a shared folder

One folder that several Linux hosts mount, in each host's user settings:

```yaml
store:
  backend: shared
  shared:
    root: /mnt/lab/pancode-store
```

- Leave `store.roots` and `store.placement` empty, and set `store.projectId` in the project.
- `store.shared.root` is an absolute path and may differ between hosts. The folder must exist. NFS must be mounted with `lookupcache=positive` or `lookupcache=none`. Otherwise allowed: ext2 to ext4, xfs, btrfs, zfs, f2fs, bcachefs, tmpfs. Anything else is refused as `unavailable` with the reason.
- Replaced and removed blobs keep their space until `pancode store reclaim --yes`. Run it while nobody writes.

Use this and not `store.roots` on a network disk: a local store does not check the disk, and a host that crashes leaves a `remote` lock.

## Storing in an S3 bucket

```yaml
store:
  backend: s3
  s3:
    endpoint: http://127.0.0.1:9000
    region: us-east-1
    bucket: pancode
    prefix: lab/
    accessKeyId: pancode
    pathStyle: true    # for MinIO and most own servers
```

`pancode store login` asks for the secret key, tests it against the bucket and saves it. `pancode store logout` removes it. The service must refuse to overwrite with `If-None-Match` and list names in order; otherwise writes are refused as `unavailable`. As in a shared folder, `reclaim` frees space.

An S3 store cannot do: one file over 5 GiB, `adopt`, tags for workers on SSH hosts, and `store:` references an MCP server writes to.

## Workers and tags

A worker reads the store. It writes only into tags its dispatch names, `dispatch` with `tags: ["results"]`, and the tag must exist. This allows writing there and forbids nothing else.

- Several writers in parallel, each with tags and no `write_roots`, are kept to the folders of their tags. On S3 give each its own `intent.write_roots`, or start them one after another.
- A worker on an SSH host needs `store.projectId`, the same `store.backend`, and the same roots or folder mounted there. A difference refuses the dispatch or the worker before it writes.
- How many run at once is `fleet.concurrency` ([Fleet dispatch](fleet-dispatch.md)).

## MCP servers and store references

An argument that an MCP server declares as a path can be `store:<tag>:<blob>`. For reading, the server gets a read-only copy. For writing, it gets a temporary file, which becomes the blob when the call succeeds. Each is judged like the same call of the `store` tool. `./store:a:b` is an ordinary path.

## Limits

- Tested on Linux. A shared folder works on Linux only.
- In a shared folder or S3 every change writes a new list of all blobs of its tag, so tags with very many blobs get slow.
- `tags`, `list` and `history` use an index in the cache, `store/index/<key>.db`. It can be deleted at any time.
