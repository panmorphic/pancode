# Hub signing, checksums and publication

How PanCode knows that a hub package and the online index are the ones a maintainer released, and how a maintainer publishes them. Using the hub is in [the hub guide](../guide/panhub.md), manifests in [Authoring plugins](../guide/authoring-plugins.md).

Code: `src/domains/hub/hub.ts` (search and install plans), `hub-actions.ts` (update, enable, remove), `hub-trust.ts` and `hub-signature.ts` (signed index), `hub-keys.ts` (root keys), `src/domains/plugins/catalog.ts` (index rows), `src/domains/plugins/state.ts` (installed copies), `src/core/hub-revocations.ts`.

## Package checksum and installed state

- The checksum is a SHA-256 over every file, folder and link of the package with its path, type and length. Links must stay inside the package; hard links and special files are refused.
- It is checked when a package is staged, installed and loaded. A copy that no longer matches does not load.
- `state.json` in each scope records kind, source, origin (`catalog`, `local`, `github`, `import` or `interop`), trust (`trusted` or `foreign`), publisher, time and checksum, and which packages are disabled. A record without one of these is invalid; `pancode doctor --fix` drops it.
- `foreign` are rows of tier `listed`, everything from `hub import`, and what `interop adopt` takes from a repository. Their skills and prompts load only with `integrations.hub.trustProjectImports: true`.
- Each change is a plan that is checked again under a lock just before it is written. If something changed in between, it fails with `stale_plan`; if another process holds the lock, with `locked`. Packages are written one by one: a later failure does not undo an earlier one.

## Names of components inside a package

A package is `kind:name`, but its parts keep their own names: an agent is named by its file, a playbook by its header, a prompt by its path below the prompt folder with `:` for `/`. Nothing adds the package name, so use it as a prefix yourself: agent `stats-review`, prompt `/stats:report`. Which copy wins on a clash is in [Extensions and sharing](../guide/extensions-and-sharing.md).

## The signed index and its four files

`https://pancode.dev/hub-index/` serves:

| File | Content |
| --- | --- |
| `index.yaml` | The index |
| `index.envelope.json` | Ed25519 signature over the index's SHA-256, sequence, commit and expiry |
| `signing.json` | The Ed25519 keys allowed to sign, signed by the root key |
| `index.mldsa65.json` | An ML-DSA-65 signature over the same statement, with its own key certificate |

Both signatures must be valid. The two root public keys are compiled into PanCode (`src/domains/hub/hub-keys.ts`).

## Why a hub index refresh was refused

`The hub index not refreshed (<reason>): <message>; keeping sequence <n>`. PanCode keeps the index it had, and `pancode hub status` shows the last refusal.

| Reason | Meaning |
| --- | --- |
| `unreachable` | A file did not arrive within 20 seconds, or the server failed |
| `bad-url` | `integrations.hub.index` must be `https`, local `http` or `file`, without password or query |
| `expired` | The signature is past its date: a new one must be published |
| `bad-root-signature`, `bad-signature`, `unknown-key`, `revoked-key`, `key-not-valid-now` | A signature or key is not accepted |
| `index-hash-mismatch`, `malformed` | The index is not the signed one, or cannot be read |
| `index-rollback`, `certificate-rollback`, `sequence-reused` | Older than what this machine already has, or the same number with other content |
| `no-root-key` | This build has no root keys |

After its expiry an index offers nothing new. Installed packages keep working and withdrawals stay in force. A bundled package is offered from the online index only when this release has the same files.

## Revoke a package

Add its checksum with `reason` and `date` to `hub/revoked.yaml` and run `pnpm hub:pin`. The entry ships with the next release and with the next signed index; both lists count, also offline. A revoked package is not offered and not installed, an installed copy stops loading with `pack_revoked: <id> <sha256> revoked <date>: <reason>`, and a running extension is stopped with `installation-revoked`. Removing only the row (a takedown) leaves installed copies working.

## Pin and check hub packages (maintainers)

| Command | Does |
| --- | --- |
| `pnpm hub:pin` | Checks every package under `hub/packs/`, computes checksums, fetches the pinned commit of each external row and checks its signature, writes `hub/index.yaml`, `hub/packs/skills/registry.yaml` and `.claude-plugin/marketplace.json`. Never edit these by hand. |
| `pnpm hub:check` | The same without writing or fetching; part of `pnpm lint` |
| `pnpm hub:review` | What CI runs on a pull request that touches `hub/community/` |

`hub:pin` refuses changed files under a version that was already released: raise the version in the package's manifest. Every bundled package also needs a domain and lineage in `BUNDLED_CATALOG_ASSIGNMENTS` (`scripts/hub/pin-hub.ts`). How an outside package gets in, and the checklist for `verified`, is in `hub/community/README.md`.

## Publish the signed index (maintainers)

The workflow `.github/workflows/hub-index.yml` signs the index of `main` and commits the four files to `gh-pages`. Every release starts it. It also runs on Mondays and signs when the published index has less than 14 days left; a signature lasts 30 days. It needs the repository variable `HUB_SIGNING` set to `on` and an approval in the `hub-signing` environment. Root private keys stay offline; `hub/keys/README.md` has the commands for certificates.
