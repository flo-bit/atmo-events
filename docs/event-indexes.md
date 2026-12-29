# Event indexes

`apps/web/src/lib/server/event-indexes.ts` adds three indexes to `records_event`:

- `idx_event_did_startsAt` and `idx_event_did_endsAt`, so lists of one account's events (profile, hosting, past events, `.ics`, the profile's live band) read their page instead of sorting all of the account's events.
- `idx_event_popular_3_startsAt`, so Popular walks only events with at least three Going records, in start order. The index name and predicate use the same threshold as home, `/events` and load-more (`POPULAR_FILTER`).

On a database that already holds the events, create them by hand before deploying, one at a time, at a quiet moment (from `apps/web`):

```sh
pnpm exec wrangler d1 execute atmo-events-records-g20261124 --remote --command \
  "CREATE INDEX IF NOT EXISTS idx_event_did_startsAt ON records_event(did, json_extract(record, '\$.startsAt'), time_us DESC, uri ASC)"
pnpm exec wrangler d1 execute atmo-events-records-g20261124 --remote --command \
  "CREATE INDEX IF NOT EXISTS idx_event_did_endsAt ON records_event(did, json_extract(record, '\$.endsAt'), time_us DESC, uri ASC)"
pnpm exec wrangler d1 execute atmo-events-records-g20261124 --remote --command \
  "CREATE INDEX IF NOT EXISTS idx_event_popular_3_startsAt ON records_event(json_extract(record, '\$.startsAt'), time_us DESC, uri ASC) WHERE count_rsvp_going >= 3"
```

Each reads every event once (171,000 in December 2026) and D1 serves nothing else while it runs. A build that long can leave D1 refusing queries for some seconds after it ("D1 DB is overloaded"), so leave a minute between them. The cron also makes them, each on its own and at most once per isolate, so a fresh database generation gets them without this step; a build that fails there is logged as `[cron] building idx_… failed` and not retried until the next isolate.

When upgrading from four Going records to three, only the third index is new. Keep `idx_event_popular_4_startsAt` for rollback. Its predicate excludes events with exactly three Going records, so the new Worker cannot use it for Popular. The home cache key changes from `popular-4` to `popular-3` automatically; no purge is needed. Check the new index definition in `sqlite_schema` before deploying (`IF NOT EXISTS` does not replace an incorrect definition), then check the candidate walk:

```sh
pnpm exec wrangler d1 execute atmo-events-records-g20261124 --remote --command \
  "EXPLAIN QUERY PLAN SELECT r.* FROM records_event r WHERE json_extract(r.record, '\$.startsAt') >= '2026-12-06' AND r.count_rsvp_going >= 3 ORDER BY json_extract(r.record, '\$.startsAt') ASC NULLS LAST, r.time_us DESC, r.uri ASC LIMIT 20"
```

It should name `idx_event_popular_3_startsAt`, not `idx_event_startsAt` or the old total-count index. With the previous threshold on a local D1 fixture (40,000 upcoming events, 11 qualifying), the old indexes required 40,022 reads; the partial index required 33. The remote D1 planner chose the old index with only Contrail's bound minimum. For Popular, `listDiscoverable` repeats the same predicate as a server-owned literal so the planner can match the partial index at prepare time. Verify both the first page and a continuation with the literal **and** the bound minimum. `event-indexes.test.ts` checks the plan even without a known parameter value.

Popular uses Contrail's existing `count_rsvp_going` directly. It counts visible Going **records**, not accounts. Separate Going keys from the same account each count. Interested and Not Going do not contribute. A status change replaces that key only; moderation changes to answers take effect on recount. No extra RSVP lookup or count or FTS backfill is needed. Roll back by restoring the previous Worker; neither index needs to be removed.
