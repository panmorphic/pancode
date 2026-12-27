---
name: panvoice
description: "Puts a PanCode session on the operator's phone with PanVoice: installs the daemon, opens the phone line with /attach pair, and explains what a call can do, including which approvals a spoken yes may answer. Not for building a voice client; read references/attach-line.md for the attach wire."
license: LicenseRef-Panmorphic-1.0
metadata:
  pancode-triggers: "set up panvoice; call panos from my phone; voice line to this session; phone approvals; push notifications for approvals"
  pancode-model-size: "any"
  pancode-verified-at: "2026-12-10"
  pancode-registry-id: "panmorphic/pancode"
  pancode-source-url: "https://github.com/panmorphic/pancode/tree/main/hub/packs/skills/workflow/panvoice"
  pancode-audit: "pass"
---

# PanVoice

PanVoice puts a PanCode session on the operator's phone over their tailnet. The phone app is an installed web app with an inbox of watched sessions, Web Push when the session needs a decision, and three actions: **Call** to talk with Panos, **Reply** to text Panos, and **Approve** to answer a card. PanVoice runs no language model. It turns speech into text for Panos and speaks its words back, so every answer the operator hears comes from this session.

Installing and starting PanVoice changes the operator's machine (a user service, a config file, a Tailscale serve rule). Propose the commands and let the operator run them or approve each one; never run them unasked.

## 1. Check the machine

PanVoice needs Linux with systemd user services, `uv`, and Tailscale signed in on both the machine and the phone. Check with `uv --version`, `systemctl --user status` and `tailscale status`. Speech runs on the CPU, and the daemon holds about 1.3 GB of memory once its voices are loaded.

Done when all three commands succeed.

## 2. Install the daemon

```bash
uv tool install --python 3.12 git+https://github.com/panmorphic/panvoice
panvoice install --dry-run
panvoice install
```

`panvoice install` writes `~/.config/panvoice/env` (mode 0600) with the operator's Tailscale login as the only allowed user, writes and starts the `panvoice.service` user unit, publishes it with `tailscale serve`, and prints anything missing. `--dry-run` shows every step without taking it. Suggest `loginctl enable-linger "$USER"` so the daemon outlives the login session. The first start downloads the speech models; the port opens once they are loaded.

Done when `systemctl --user is-active panvoice` prints `active` and the install printed the phone URL.

## 3. Open the phone line

On the phone, open the printed `https://` address, add it to the home screen, and turn notifications on inside the app. iOS delivers Web Push only to an installed app.

In this session, run `/attach pair`. The session appears in the app's inbox; the operator taps **Watch** to get its pushes. `/attach off` closes every line.

Watching is not control. One side at a time holds the session's input control, and this terminal starts with it, so until it is handed over a call can only ask. The app shows the command with the line's own id; the operator types it in this terminal:

```text
/attach handover <link-id>
```

If nobody holds control, `/attach reclaim` takes it back to this terminal first. PanVoice returns control when the operator stops watching.

Done when the session shows in the app as watched and, if the call should give work or answer cards, the app no longer asks for the handover.

## 4. What a call can do

- Ask about the session. Panos answers in its own words, with or without control.
- With control, give an instruction: it steers the running session the way a typed message does. Without control Panos says that the call cannot start work.
- With control, say "stop" to interrupt a run, "yes" or "no" to an approval, or name an option to answer a question.
- Text the same line with **Reply** in the app; the same control rule holds.
- A page from Panos arrives as a push; tapping it calls back and the call opens with the page.

## 5. Approvals by voice

A spoken yes answers only two kinds of card: a `write` or `edit` of a file whose path the card shows in full and that is not a sensitive file, and a `dispatch`. Every other card waits for a tap on the screen: shell commands (class `execute`), reads outside the project, web posts, and everything classed `system_modify`, `git_destructive`, `destructive` or `unknown`. A card only the operator may answer waits for this terminal. PanVoice checks the tool and the action class PanCode assigned, never the words spoken, so no phrasing can approve another action by voice.

When a card is open during a call, mention it plainly and let the operator decide; never decide an approval for them.

## Gotchas

- The session must stay attached. If the app shows the line as closed, run `/attach pair` again.
- A PanCode build whose attach manifest lacks `talk` still works: the call says "On it." and speaks the answer when the turn finishes.
- Only the Tailscale logins in `PANVOICE_ALLOW` reach the daemon; everyone else gets a 403.
- English speech only. Code, paths and diffs stay on the screen; a call reads prose aloud.
