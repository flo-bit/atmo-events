# Event indexes

`apps/web/src/lib/server/event-indexes.ts` adds three indexes to `records_event`:

- `idx_event_did_startsAt` and `idx_event_did_endsAt`, so lists of one account's events (profile, hosting, past events, `.ics`, the profile's live band) read their page instead of sorting all of the account's events.
- `idx_event_startsAt_count_rsvp`, so the home page's list of upcoming events with RSVPs learns each event's count from the index instead of reading every upcoming event's record.

On a database that already holds the events, create them by hand before deploying, one at a time, at a quiet moment (from `apps/web`):

```sh
pnpm exec wrangler d1 execute atmo-events-records-g20261124 --remote --command \
  "CREATE INDEX IF NOT EXISTS idx_event_did_startsAt ON records_event(did, json_extract(record, '\$.startsAt'), time_us DESC, uri ASC)"
pnpm exec wrangler d1 execute atmo-events-records-g20261124 --remote --command \
  "CREATE INDEX IF NOT EXISTS idx_event_did_endsAt ON records_event(did, json_extract(record, '\$.endsAt'), time_us DESC, uri ASC)"
pnpm exec wrangler d1 execute atmo-events-records-g20261124 --remote --command \
  "CREATE INDEX IF NOT EXISTS idx_event_startsAt_count_rsvp ON records_event(json_extract(record, '\$.startsAt'), time_us DESC, uri ASC, count_rsvp)"
```

Each reads every event once (171,000 in December 2026) and D1 serves nothing else while it runs; locally each took one to four seconds. A build that long can leave D1 refusing queries for some seconds after it ("D1 DB is overloaded"), so leave a minute between them. The cron also makes them, each on its own and at most once per isolate, so a fresh database generation gets them without this step; a build that fails there is logged as `[cron] building idx_… failed` and not retried until the next isolate.

To see that the home page's list uses the third:

```sh
pnpm exec wrangler d1 execute atmo-events-records-g20261124 --remote --command \
  "EXPLAIN QUERY PLAN SELECT uri FROM records_event r WHERE json_extract(r.record, '\$.startsAt') >= '2026-12-06' AND r.count_rsvp >= 2 ORDER BY json_extract(r.record, '\$.startsAt') ASC NULLS LAST, r.time_us DESC, r.uri ASC LIMIT 21"
```

It should name `idx_event_startsAt_count_rsvp`, not `idx_event_startsAt`.
