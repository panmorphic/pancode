# Desktop app

`pancode gui` opens PanCode in a browser window (alpha). It runs on your machine and uses the same settings, sign-ins and sessions as the terminal, and lists every project the terminal has worked in. Source: `apps/pancode-gui/`, command [gui.ts](../../src/cli/gui.ts). Every flag is in `pancode gui --help`.

## Open the desktop app

| Command | What it does |
| --- | --- |
| `pancode gui` | Uses the background app if it is installed, else starts a server for this terminal that runs until Ctrl+C. Opens a window on a local desktop. |
| `/web` in a session | Opens this session in the app. |
| `pancode gui --no-open` | Prints a link and opens nothing. Scripts use this. |
| `pancode gui --path /sessions/<id>` | Opens a particular page. |
| `pancode gui --foreground` | Always starts its own server. So do `--port`, `--listen`, `--tailnet`, `--idle-exit`, `--log-file` and `--token-stdin`. |
| `pancode gui --reuse-background` | Fails when the background app cannot be used. |

Over SSH nothing opens and the link is printed. A link signs in one browser once: within 60 seconds on this machine, within 10 minutes from another. The browser then stays signed in as long as it returns within 7 days and the server keeps running. For a new link run `pancode gui --no-open` again.

In a source checkout run `pnpm run build` first; without it the command exits 2.

## Background app

`pancode gui background install` keeps the app running from login at one address, so that a browser can install it as an app. It is a systemd user service on Linux, a launchd agent on macOS and a logon task on Windows; Linux and WSL without a systemd user session cannot use it.

| Command after `pancode gui background` | What it does |
| --- | --- |
| `install` | Sets it up and starts it. `--handover` takes it over from another PanCode installation, `--port`, `--listen` and `--tailnet` choose addresses. `--directory` and `--prefix` place its files and launchers elsewhere; give the same `--directory` to the other subcommands. |
| `status` | JSON with, among others, `status`, `origin`, `ready`, `idle`, `running` and `installed` (versions), `network` and `tailnet`. |
| `open`, `start`, `stop` | `stop` lasts until the next login or the next `pancode gui`. |
| `restart` | Loads a newly installed version. `--if-idle` leaves it alone while work is active. |
| `uninstall` | Removes it with its launchers. |

- The address is `127.0.0.1:4343`, or `127.0.0.1:7373` while another program holds 4343.
- It does not see keys that exist only in your terminal's environment. Save them with `pancode auth login <connection>`.
- `Background setup belongs to another installation. Run: pancode gui background install --handover` means a second PanCode installation set it up.
- To change the port or the `--listen` address, run `uninstall` first. `--tailnet` can be added later.
- An update restarts it only when it is idle; a busy one keeps its version until `pancode gui background restart`.
- `pancode doctor --fix` repairs it and its launchers.

`pancode gui launcher install` adds only the desktop entry, on Linux and macOS, without the service.

## From another machine

A browser with a link can do everything you can do on that machine. There is no read-only link. Projects and sessions stay on the machine that serves the app.

| Situation | Use |
| --- | --- |
| Both machines have PanCode | The [machine switcher](#switching-machines), over SSH. |
| Phone or browser in your Tailscale network | `pancode gui background install --tailnet`, then open the `On Tailscale:` link that `pancode gui --no-open` prints. |
| Another private network | `pancode gui --listen <ip>`, then open the `From another machine:` link. |

- **`--tailnet`** serves HTTPS and accepts only your own Tailscale login. A phone can install the app, and a sign-in survives restarts for 7 days without use. Tailscale must run with HTTPS certificates enabled. **Settings, General, Signed-in devices** lists each browser, signs it out, and shows a QR code under **Add a phone**.
- **`--listen`** takes one IP address of this machine and serves plain HTTP. Anyone who can read the network's traffic can take over the session, so use it only on a network you trust. Restarting the server signs these browsers out.
- On a Linux server without a login, `loginctl enable-linger` lets the background app start at boot.
- To run only one job on the server, keep your session where it is and [send a worker](fleet-dispatch.md#host-setup).

### Switching machines

The machine switcher at the top shows whose projects you see. It lists the SSH hosts of the machine you opened; add one with `pancode fleet hosts add <id> --host <ssh alias>` or on the Hosts page. The host needs the same PanCode version, else it shows `Version mismatch`; run `pancode fleet hosts install <id> --yes`. Changing the machine moves no project and starts no worker. A lost connection is tried again five times; then open the host again.

## Sessions in the desktop app

Any number of sessions can be open.

- **Slots.** At most 4 turns run at once; a further one waits and says so. `interface.guiTurnCapacity` sets 1 to 16.
- **Paused.** After 5 minutes without work or a window that shows it, a session is paused and its process ends. You can still read it; **Resume session** continues it. A session with a running job, worker or question is not paused.
- **Engine process ended unexpectedly.** The saved conversation is intact; **Resume session** continues it.
- **Two windows on one session.** One controls it, the others watch: `<window> controls this session.` The controlling window can hand control over. When it has been gone for 30 seconds, another can use **Reclaim control**.
- **Open in a terminal.** A session a terminal or a headless run holds shows `Live in the terminal since <time>` or `Running headless since <time>`. Close it there to resume it here.

## Approvals and autonomy in the desktop app

An approval shows as a card above the conversation, with the same choices as in the terminal: approve once, deny, and sometimes deny and stop. After 10 minutes without an answer the turn stops and the call does not run. An approval that lasts longer than one call opens a review first.

The control beside the message box sets this session's level, `Default` or `YOLO`; the setting for new sessions is on **Safety and limits**. The rules are those of the terminal ([Sandbox and safety](sandbox-and-safety.md)).

**Project trust** in the session details lists project files that are ignored until you approve them. **Review** shows each file before you trust it.

## Pages

| Group | Pages |
| --- | --- |
| Settings | General, Models (connections, and who does what), Safety and limits, Context and memory, Advanced (every other setting, and which layer set it) |
| Capabilities | Hub, Programs, System (checks and other coding agents), Hosts |
| Activity | Usage, Metrics & telemetry, Traces, Fleet, Evidence, Arena & Climb, Sessions |

`pancode gui --path <page>` opens one directly: `/sessions`, `/sessions/<id>`, `/hosts`, `/programs`, `/system`, `/hub`, `/usage`, `/metrics`, `/traces`, `/fleet`, `/evidence`, `/contests` (Arena & Climb), `/setup`, `/settings/models`, `/settings/safety`.

Settings are written to your user settings. A project's setting still wins, and the page says so. Settings that matter only in a terminal are not shown.

## Session views

The column beside a session shows its state, workspace, model, context, usage, plan, changes, branches, agents and evidence. Most open a larger view.

### Board

The Board view shows the project's Data, Chart and Experiment views, the same as the terminal's [Board panel](panes-and-files.md#the-board-panel). A dataset row opens a preview of its first 50 rows (CSV, TSV or the first sheet of an `.xlsx`).

### Files, artifacts and transcript

- A file name in an answer opens a read-only preview at the named line.
- **Restore files…** in the session menu, or `/rewind`, restores a snapshot after a preview.
- **Download transcript** saves the current branch as HTML or Markdown.
- Artifacts are the documents `/views` shows in the terminal.

## Commands and keys in the desktop app

Type `/` for the commands this session offers. `/model`, `/new`, `/resume`, `/usage`, `/settings`, `/hub`, `/rename`, `/rewind`, `/compact`, `/btw`, `/draft`, `/report` and `/reload` work as in the terminal; `/restart` and `/upgrade` do not exist here. Start a line with `\/` to send a literal slash.

`Ctrl/Cmd+/` lists every key.

| Keys | Action |
| --- | --- |
| `Ctrl/Cmd+K` | Command palette |
| `Ctrl/Cmd+Shift+O`, `Ctrl/Cmd+O` | New session, open a project folder |
| `Ctrl/Cmd+.` or `Esc` `Esc` | Stop the turn |
| `Alt+S` | Send now, while a turn runs |
| `Alt+A`, `Alt+R`, `Alt+X` | Approve once, deny, deny and stop |
| `Alt+M`, `Alt+Y`, `Alt+O` | Model, autonomy level, transcript detail |
| `Alt+L`, `Alt+U`, `Alt+W` | Hub, session overview, workers |
| `Alt+E`, `Alt+Q` | Mention a file, go to queued messages |
| `Ctrl/Cmd+Shift+N` | This session in a new window (installed app only) |

Your `interface.keybindings` for model, output detail, hub, overview, workers, queue and send now apply here too.

## Files the desktop app writes

All are in the state folder under `gui/`: `background/` (the service), `workspaces.json` (recent projects), `children.json` (running session processes), `foreground.json` (a running `--listen` or `--tailnet` server) and `tailnet-devices.json` (signed-in Tailscale browsers, as hashes). Conversations are ordinary sessions. Sandboxed commands cannot read `gui/`.

## How the desktop app works

A local server ([app.ts](https://github.com/panmorphic/pancode/blob/main/apps/pancode-gui/server/app.ts)) starts one `pancode acp` process for each session that is not paused and speaks [ACP](../architecture/acp.md) with it. All model calls, tools and safety decisions happen in that process. The browser talks to the server by a JSON API, described at `/api/openapi.json`, and one event stream. The server listens on loopback only, unless you name an address, and requires a signed-in browser for every `/api` request.
