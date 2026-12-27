# Times, time zones and clocks

PanCode stores times in UTC and shows them in your local time zone. JSON output, journals and session files are always UTC, so convert before you compare them with the terminal.

## Change the time zone PanCode shows

Set `TZ`, for example `TZ=Europe/Athens`; otherwise the system's zone is used. Whether the end time of a turn reads `18:42` or `6:42 PM` follows `LC_ALL`, `LC_TIME`, then `LANG`.

Today's times show without a date, others with one. An unknown time shows as `—`. Ages read `just now`, `12s ago`, `5m ago`, `3h ago`, `yesterday`, `4d ago`, `2w ago`, and from 30 days on the date. The functions are in `src/core/format-time.ts`; use them for anything a person reads.

## How the model knows the date

Each turn starts with a `[Clock]` note with your local date, weekday, time and zone. When the date changes during a turn, the next tool result says so. The system prompt has no date, so midnight does not cost the prompt cache. Code: `src/domains/middleware/local-clock-reminder.ts`.

## Compare times from journals and other hosts

- Each telemetry record has `t` (UTC wall clock) and `mono` (milliseconds of one process's monotonic clock). Subtract two `mono` values only when both have the same origin: the `clockOrigin` of the nearest `segment.open` line above, or the record's own `origin` when a worker sent it.
- Line order in a journal is the order of writing. For time order, sort by `t`.
- A negative duration between two stored times means a clock was set back or two hosts disagree.
- Leases in the state directory last 30 seconds and are renewed every 10. A holder known to be alive on this host keeps its lease even past the end; a record of another host counts 60 seconds longer. Hosts that share a state directory need clocks closer than that (`src/domains/dispatch/lease-clock.ts`).

## Which clock to use in PanCode's code

| For | Use |
| --- | --- |
| A duration inside one process | `performance.now()` or `process.hrtime.bigint()` |
| A time that is saved or read by another process | `new Date().toISOString()` or epoch milliseconds |
| A duration between two saved times | `rawDurationMs`, cut to zero only where it is shown or added up |
| A `setTimeout` with a configurable delay | `clampTimerDelayMs`: Node fires at once above 2,147,483,647 ms |

Both helpers are in `src/core/timers.ts`.
