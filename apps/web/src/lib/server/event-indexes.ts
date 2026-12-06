import type { Database } from '@atmo-dev/contrail';

// Indexes this app adds to contrail's record tables. contrail builds one index per queryable
// field and one on `did`; it has no way (in the version installed) to declare one over both,
// or one that carries a count.
//
// contrail only ever drops indexes it names itself, so these survive its schema runs. They are
// made here rather than by hand so that a new database generation gets them too. When contrail's
// `actorIndex` option is available to this app, declare `startsAt` and `endsAt` as
// `{ type: 'range', actorIndex: true }` in contrail.config.ts instead: it makes the two
// per-account indexes under these same names, and they can go from this file.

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
 *
 * By start, with the RSVP count: the home page's list asks for `startsAt >= ? AND count_rsvp >= 2
 * ORDER BY startsAt, time_us DESC, uri`, twenty of them. Thirty-five upcoming events had two
 * RSVPs in December 2026, so with contrail's index on `startsAt` alone SQLite went through
 * 30,000 upcoming events for the twenty, reading each record to learn its count: a quarter of a
 * second each time, 2,200 times a day, two thirds of everything the database did. With the count
 * in the index it passes over the same entries without reading a record. The column order is
 * also the order of every list "from a date", so those need no sort either.
 */
export const EVENT_INDEXES = [
	`CREATE INDEX IF NOT EXISTS idx_event_did_startsAt
		ON records_event(did, json_extract(record, '$.startsAt'), time_us DESC, uri ASC)`,
	`CREATE INDEX IF NOT EXISTS idx_event_did_endsAt
		ON records_event(did, json_extract(record, '$.endsAt'), time_us DESC, uri ASC)`,
	`CREATE INDEX IF NOT EXISTS idx_event_startsAt_count_rsvp
		ON records_event(json_extract(record, '$.startsAt'), time_us DESC, uri ASC, count_rsvp)`
];

/** Databases this isolate has already tried. A build that fails is not tried again until the
 * isolate is replaced: one that runs into D1's time limit blocks the database while it runs,
 * and must not do so every minute. */
const tried = new WeakSet<object>();

/**
 * Run by the cron, after contrail has made its tables. Each index is built on its own, so each
 * gets D1's full time limit and one that fails leaves the other in place. On a database where
 * they exist (create them by hand before deploying: docs/event-indexes.md) this costs three
 * statements once per isolate.
 */
export async function ensureEventIndexes(db: Database): Promise<void> {
	if (tried.has(db)) return;
	tried.add(db);
	for (const sql of EVENT_INDEXES) {
		try {
			await db.prepare(sql).run();
		} catch (error) {
			const name = /INDEX IF NOT EXISTS (\w+)/.exec(sql)?.[1];
			console.error(`[cron] building ${name} failed; not retried in this isolate:`, error);
		}
	}
}
