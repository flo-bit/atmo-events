# Watching scheduled ingestion

The cron tick (`apps/web/src/routes/api/cron/+server.ts`) drains Jetstream once a minute. Two
things about it are easy to miss in the logs, and both happened on 22 and 23 December 2026:

- A drain that receives nothing **succeeds**. Contrail saves its checkpoint only when a drain
  handled at least one item, so a silent stream gives `ingest: ok` for as long as it lasts.
- The tick answers `200` whatever its phases did. A failed ingest is a log line, not a failed
  invocation.

Nothing here sends an alert. This page says what the tick logs and which counts over those logs
are worth alerting on, with whatever already reads the Worker's logs.

## What a tick logs

`cron.tick`, once per tick:

| Field                  | Values                                                                                                                                             |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `phases.ingest.status` | `ok`, `failed`. Absent when contrail could not start.                                                                                              |
| `checkpointWriteAgeMs` | Milliseconds since the checkpoint was last written, or `null`.                                                                                     |
| `checkpointState`      | `fresh`: written under 30 minutes ago. `stale`: 30 minutes or more. `missing`: no checkpoint saved yet. `unknown`: it could not be read this tick. |

`checkpointState` is read after the ingest phase, so the first tick that saves a checkpoint is
already `fresh`. `missing` and `unknown` are never reported as `fresh`, and their age is `null`.
The age is how long ago this index last saved progress. It is not how far behind the stream it is.

`cron.failed`, once per failed phase, with `phase` and `failure`. For `phase: ingest`:

| `failure`           | Meaning                                                                                              | Signal                                                                                        |
| ------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `history-expired`   | The service said the stream position is older than what it keeps.                                    | Contrail's `JetstreamLiveHistoryExpiredError`, thrown only when the service names that cause. |
| `upstream-rejected` | The service refused the position check for any other reason. `upstreamStatus` holds the HTTP status. | The fixed start of Contrail's error message.                                                  |
| `connection`        | The stream's socket could not be opened, was dropped, or went silent.                                | The socket client's error classes.                                                            |
| `d1-overload`       | D1 refused the work.                                                                                 | D1's error text, in a failure that is none of the three above.                                |
| `other`             | Anything else.                                                                                       |                                                                                               |

A `400` is `upstream-rejected` with `upstreamStatus: 400`, never `history-expired`: the status
alone does not say why. Other phases keep `d1-overload` and `other`.

The three stream categories are decided first, and D1's text is looked for only in what is left.
A stream failure's message holds text the stream service chose (a response body, an advisory, a
socket close reason), so that text cannot turn it into `d1-overload`. An error that cannot be read
at all (a message that is not text, a property that throws) is `other`, and the tick carries on.

Only these fields are logged. Error messages, response bodies, addresses and stream positions are
not: they can hold record addresses and other people's identifiers.

## Alert conditions

Count log lines over a 15 minute window, evaluated every 15 minutes. A tick runs each minute, so
a full window holds 15.

1. **Ingestion is failing.** `cron.failed` with `phase = ingest`: 10 or more.
2. **Ingestion is making no progress.** `cron.tick` with `checkpointState = stale`: 10 or more.
3. **Lower priority, progress cannot be read.** `cron.tick` with `checkpointState` of `unknown`
   or `missing`: 10 or more.

Notify when a condition starts to hold and when it stops, not on every evaluation. An incident of
several hours is then two messages per condition.

Ten of fifteen, not fifteen in a row: counts tolerate a tick that finished in the next window or
a single good tick in between, and they need no memory of earlier ticks. Group condition 1 by
`failure` and `upstreamStatus` to see what kind it is.

On 22 and 23 December these would have fired as follows. The checkpoint was last written at
23:00 UTC; ticks were `ok` with nothing received until 00:04, then failed until 06:23.

- Condition 2 from about 23:45, three quarters of an hour into a stall that the phase statuses
  did not show for another twenty minutes and that lasted over seven hours.
- Condition 1 from about 00:15 to 00:30.
- Both clear within one window of 06:24.

In the hours after that recovery the longest gap between checkpoint writes was 10 minutes. In the
three days before, it was 1 minute, apart from a 3 minute gap a quarter of an hour before the
stall began. Neither condition would have fired outside the incident.

## Limits

- These need the tick to run. If it stops, there are no lines to count: also alert on fewer than
  10 `cron.tick` lines in a window if the tool can alert on absence.
- A stream that is merely quiet for 30 minutes looks the same as one that is stuck. The longest
  quiet spell seen outside the incident was 10 minutes.
- `stale` says progress stopped. It does not say whether anything was missed.
- `upstream-rejected` and `connection` are read from the error text and classes of
  `@atmo-dev/contrail` 0.42.1 and its socket client.
  `apps/web/src/lib/contrail/ingest-failure.test.ts` runs that Contrail against a stubbed wire
  and fails if an upgrade changes them. Until it is updated, such failures are logged as `other`.
- In the Worker a refused socket handshake does not expose its status, so it is `connection`.
  The status is known only for the position check that runs before the socket opens.
- A position check that gets no HTTP answer at all (DNS, TLS, timeout) has no reliable mark and
  is logged as `other`.
- `history-expired` is as trustworthy as the stream service: Contrail reports it when the service
  names that cause, in a 400 answer or in an advisory on the stream.
- `contrail.ingest` also reconciles moderation in the same call. A failure there is logged under
  `phase: ingest` as `d1-overload` or `other`, never as a stream category.
