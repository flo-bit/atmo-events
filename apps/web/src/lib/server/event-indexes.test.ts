import { describe, expect, it, vi } from 'vitest';
import { Contrail, createIngestEvent, ingestRecords } from '@atmo-dev/contrail';
import { createSqliteDatabase } from '@atmo-dev/contrail/sqlite';
import { config } from '../contrail.config';
import { ensureEventIndexes } from './event-indexes';

// The statements contrail runs for one account's events (rsvp.atmo.event.listAuthored with
// `actor`, a start bound and `sort=startsAt`), against the schema contrail makes.
const SELECT = `SELECT r.uri FROM records_event r
	WHERE NOT (json_extract(r.record, '$.additionalData.parentEvent.uri') IS NOT NULL)
	AND r.did = ?`;
const FROM_DATE = `${SELECT} AND json_extract(r.record, '$.startsAt') >= ?
	ORDER BY json_extract(r.record, '$.startsAt') ASC NULLS LAST, r.time_us DESC, r.uri ASC LIMIT 21`;
const UNTIL_DATE = `${SELECT} AND json_extract(r.record, '$.startsAt') <= ?
	ORDER BY json_extract(r.record, '$.startsAt') DESC NULLS LAST, r.time_us DESC, r.uri ASC LIMIT 21`;

// The account's live band: started, not ended, soonest-ending first.
const LIVE = `${SELECT} AND json_extract(r.record, '$.startsAt') <= ?
	AND json_extract(r.record, '$.endsAt') >= ?
	ORDER BY json_extract(r.record, '$.endsAt') ASC NULLS LAST, r.time_us DESC, r.uri ASC LIMIT 101`;

const did = 'did:plc:importerimporterimporter';
const collection = 'community.lexicon.calendar.event';

async function database() {
	const db = createSqliteDatabase(':memory:');
	const contrail = new Contrail({ ...config, profiles: [] });
	await contrail.init(db);
	await ingestRecords(
		db,
		Array.from({ length: 60 }, (_, i) =>
			createIngestEvent({
				did: i % 3 ? did : 'did:plc:someoneelsesomeoneelseso',
				collection,
				rkey: `e${i}`,
				cid: 'cid',
				operation: 'create',
				timeUs: i + 1,
				value: {
					$type: collection,
					name: `Event ${i}`,
					createdAt: '2026-01-01T00:00:00Z',
					// Pairs share a start, so the order within one start is exercised too.
					startsAt: `2026-12-${String(1 + (i >> 1)).padStart(2, '0')}T19:00:00Z`,
					// Every fourth event runs for ten days; the others have no end.
					...(i % 4 === 1
						? { endsAt: `2026-12-${String(11 + (i >> 1)).padStart(2, '0')}T19:00:00Z` }
						: {})
				}
			})
		),
		contrail.config
	);
	const NOW = '2026-12-10T00:00:00Z';
	const bound = (sql: string) => (sql === LIVE ? [did, NOW, NOW] : [did, NOW]);
	const plan = async (sql: string) =>
		(
			await db
				.prepare(`EXPLAIN QUERY PLAN ${sql}`)
				.bind(...bound(sql))
				.all<{ detail: string }>()
		).results.map(({ detail }) => detail);
	const rows = async (sql: string) =>
		(
			await db
				.prepare(sql)
				.bind(...bound(sql))
				.all<{ uri: string }>()
		).results.map(({ uri }) => uri);
	return { db, plan, rows };
}

describe('Popular', () => {
	it('reads qualifying events in order from the Going index without looking up RSVPs', async () => {
		const { db } = await database();
		// Existing deployments retain the old total-count index through rollout and rollback.
		await db
			.prepare(
				`CREATE INDEX idx_event_startsAt_count_rsvp
			ON records_event(json_extract(record, '$.startsAt'), time_us DESC, uri ASC, count_rsvp)`
			)
			.run();
		await db
			.prepare(
				`CREATE INDEX idx_event_popular_4_startsAt
			ON records_event(json_extract(record, '$.startsAt'), time_us DESC, uri ASC)
			WHERE count_rsvp_going >= 4`
			)
			.run();
		await db
			.prepare(`UPDATE records_event SET count_rsvp_going = 3 WHERE rkey IN ('e58', 'e31')`)
			.run();
		const source = await config.collections.event.pipelineQueries!.listDiscoverable(
			db,
			new URLSearchParams('rsvpsGoingCountMin=3'),
			config
		);
		const start = `json_extract(r.record, '$.startsAt')`;
		const continuation = `AND (${start} > ? OR (${start} = ? AND
			(r.time_us < ? OR (r.time_us = ? AND r.uri > ?))) OR ${start} IS NULL)`;
		const sql = (after: boolean) => `SELECT r.* FROM records_event r
			WHERE ${source.conditions!.join(' AND ')}
			AND ${start} >= ? AND r.count_rsvp_going >= ? ${after ? continuation : ''}
			ORDER BY json_extract(r.record, '$.startsAt') ASC NULLS LAST, r.time_us DESC, r.uri ASC LIMIT ?`;
		await ensureEventIndexes(db);
		const date = '2026-12-16T19:00:00Z';
		const cursor = [date, date, 32, 32, `at://${did}/${collection}/e31`];
		const check = async () => {
			for (const after of [false, true]) {
				const run = async (query: string, minimum: number | null = 3) =>
					(
						await db
							.prepare(query)
							.bind('2026-12-10T00:00:00Z', minimum, ...(after ? cursor : []), 20)
							.all<Record<string, string>>()
					).results;
				// NULL checks the planner can prove the predicate without the bound value.
				for (const minimum of [3, null]) {
					const plan = await run(`EXPLAIN QUERY PLAN ${sql(after)}`, minimum);
					expect(plan.map(({ detail }) => detail)).toEqual([
						'SEARCH r USING INDEX idx_event_popular_3_startsAt (<expr>>?)'
					]);
				}
				expect((await run(sql(after))).map(({ rkey }) => rkey)).toEqual(
					after ? ['e58'] : ['e31', 'e58']
				);
			}
		};
		await check();
		await db.prepare('ANALYZE').run();
		await check();
	});
});

describe('one account`s events by start time', () => {
	it('sorts every event of the account without the index', async () => {
		const { plan } = await database();
		for (const sql of [FROM_DATE, UNTIL_DATE, LIVE]) {
			expect(await plan(sql)).toContain('USE TEMP B-TREE FOR ORDER BY');
		}
	});

	it('reads the page in order from the index, with the same rows as before', async () => {
		const { db, plan, rows } = await database();
		const before = {
			from: await rows(FROM_DATE),
			until: await rows(UNTIL_DATE),
			live: await rows(LIVE)
		};
		await ensureEventIndexes(db);
		// A second call is free and changes nothing.
		await ensureEventIndexes(db);

		const from = await plan(FROM_DATE);
		expect(from).toEqual(['SEARCH r USING INDEX idx_event_did_startsAt (did=? AND <expr>>?)']);

		const until = await plan(UNTIL_DATE);
		expect(until[0]).toBe('SEARCH r USING INDEX idx_event_did_startsAt (did=? AND <expr><?)');
		// No sort of the whole account. What is left orders events with the very same start
		// (SQLite words it "RIGHT PART" or "LAST 2 TERMS", by version).
		expect(until).not.toContain('USE TEMP B-TREE FOR ORDER BY');
		expect(until).toHaveLength(2);
		expect(until[1]).toMatch(/^USE TEMP B-TREE FOR (RIGHT PART|LAST 2 TERMS) OF ORDER BY$/);

		// The live band reads what has not ended yet, in the order it is shown.
		expect(await plan(LIVE)).toEqual([
			'SEARCH r USING INDEX idx_event_did_endsAt (did=? AND <expr>>?)'
		]);
		expect(await rows(LIVE)).toEqual(before.live);
		expect(before.live.length).toBeGreaterThan(1);

		expect(await rows(FROM_DATE)).toEqual(before.from);
		expect(await rows(UNTIL_DATE)).toEqual(before.until);
		expect(before.from).toHaveLength(21);
		expect(before.until.length).toBeGreaterThan(5);
	});

	it('builds each index on its own, and tries a failing build once per isolate', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const calls: string[] = [];
		const db = {
			prepare: (sql: string) => ({
				run: async () => {
					calls.push(sql);
					if (sql.includes('idx_event_did_startsAt')) throw new Error('D1 time limit');
				}
			}),
			batch: async () => {
				throw new Error('no batch: each build needs its own time limit');
			}
		};
		await ensureEventIndexes(db as never);
		// The first fails, the others are still built.
		expect(calls).toHaveLength(3);
		expect(calls[1]).toContain('idx_event_did_endsAt');
		expect(calls[2]).toContain('idx_event_popular_3_startsAt');
		expect(console.error).toHaveBeenCalledWith(
			expect.stringContaining('idx_event_did_startsAt'),
			expect.any(Error)
		);
		// A later tick in the same isolate does not try again.
		await ensureEventIndexes(db as never);
		expect(calls).toHaveLength(3);
		vi.restoreAllMocks();
	});
});
