import type { Database } from '@atmo-dev/contrail';

// Indexes this app adds to contrail's record tables. contrail builds one index per queryable
// field and one on `did`; it has no way (in the version installed) to declare one over both.
//
// contrail only ever drops indexes it names itself, so these survive its schema runs. They are
// made here rather than by hand so that a new database generation gets them too. When contrail's
// `actorIndex` option is available to this app, declare `startsAt` and `endsAt` as
// `{ type: 'range', actorIndex: true }` in contrail.config.ts instead: it makes these two
// indexes under these same names, and this file can go.

/**
 * One account's events by time. With only `idx_event_did`, SQLite reads every event of the
 * account and sorts them for each of these lists: 71,000 rows for the largest publisher.
 *
 * By start: profile, hosting, past events and the `.ics` feed ask for `did = ? AND startsAt >= ?`
 * (or `<=`) `ORDER BY startsAt, time_us DESC, uri`. The column order is the order of the "from a
 * date" list, so that one needs no sort at all. The "until a date" list walks the index
 * backwards and still sorts events that start at the very same time among themselves, a handful
 * of rows.
 *
 * By end: the account's "happening now" band asks for `did = ? AND startsAt <= ? AND endsAt >= ?
 * ORDER BY endsAt`. By start that is every event the account ever held; by end it is only what
 * has not ended yet, already in order.
 */
export const EVENT_INDEXES = [
	`CREATE INDEX IF NOT EXISTS idx_event_did_startsAt
		ON records_event(did, json_extract(record, '$.startsAt'), time_us DESC, uri ASC)`,
	`CREATE INDEX IF NOT EXISTS idx_event_did_endsAt
		ON records_event(did, json_extract(record, '$.endsAt'), time_us DESC, uri ASC)`
];

const ready = new WeakSet<object>();

/** Run by the cron, after contrail has made its tables. Building takes a few seconds on the
 * first run against a full database and nothing after that. */
export async function ensureEventIndexes(db: Database): Promise<void> {
	if (ready.has(db)) return;
	await db.batch(EVENT_INDEXES.map((sql) => db.prepare(sql)));
	ready.add(db);
}
