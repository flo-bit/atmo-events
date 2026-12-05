# Per-account event indexes

`apps/web/src/lib/server/event-indexes.ts` adds two indexes to `records_event`, so lists of one account's events (profile, hosting, past events, `.ics`, the profile's live band) read their page instead of sorting all of the account's events.

On a database that already holds the events, create them by hand before deploying, one at a time, at a quiet moment (from `apps/web`):

```sh
pnpm exec wrangler d1 execute atmo-events-records-g20261124 --remote --command \
  "CREATE INDEX IF NOT EXISTS idx_event_did_startsAt ON records_event(did, json_extract(record, '\$.startsAt'), time_us DESC, uri ASC)"
pnpm exec wrangler d1 execute atmo-events-records-g20261124 --remote --command \
  "CREATE INDEX IF NOT EXISTS idx_event_did_endsAt ON records_event(did, json_extract(record, '\$.endsAt'), time_us DESC, uri ASC)"
```

Each reads every event once (171,000 in December 2026) and D1 serves nothing else while it runs; locally each took about a second. The cron also makes them, each on its own and at most once per isolate, so a fresh database generation gets them without this step; a build that fails there is logged as `[cron] building idx_… failed` and not retried until the next isolate.
