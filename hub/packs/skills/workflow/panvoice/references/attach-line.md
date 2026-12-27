# The attach line PanVoice uses

PanVoice connects with `pancode session attach <session-id> --role pair`, attach protocol v2, one JSON object per line. PanCode needs no PanVoice code; this page is for anyone checking or building a client against the same line.

## Commands PanVoice sends

- `talk` with `id`, `text` and `channel` (`voice` for a call, `text` for a typed reply). Panos's communications manager answers check-ins itself and steers the main loop for real work, which needs the control grant below.
- `talk.cancel` with the same `id` when the operator speaks over the reply.
- `approve` and `deny` for a card, only after the voice rule below or a tap.
- `reply` for an open question round.
- `interrupt` for "stop".
- `page.ack` once a page has been pushed or heard on a call.
- `say`, `ask` and `brief` on builds whose manifest has no `talk`.

## The control grant

`say`, `interrupt`, `approve`, `deny` and `reply` must carry the current `grantId`; the host refuses them otherwise. A `talk` without it is still answered, but cannot hand work to the session. The host's `control` event names the holder and gives the holder its `yourGrantId`. A line gets the grant when the holder hands it over, in a terminal with `/attach handover <link-id>`, and passes it back with `control.handover` before it leaves.

## The talk rule

Send the next `talk` only after the previous one's `talk.done`. A `talk` sent while an earlier one is still settling is refused with an `error` that carries that talk's `id`. After `talk.cancel`, wait for exactly one `talk.done` for that `id` before sending again.

`talk.delta` events stream the reply one clause at a time so speech starts on the first. `talk.done` carries the full text and `action`: `answered`, or `steered` with the `turnId` of the main-loop turn it started. A steered turn's outcome arrives later as a response block, in voice register when the `talk` had `channel: "voice"`.

## The voice approval rule

A spoken yes may answer a card only when its tool and action class are `write` or `edit` with class `write`, or `dispatch` with class `dispatch`. A file card must also show its whole path, and the path must not be sensitive. Every other card, `execute` and `read` included, needs a tap on a screen, and an `operatorOnly` card needs the terminal. The check is on the card, never on the transcript.
