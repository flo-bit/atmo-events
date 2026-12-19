import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createSqliteDatabase } from '@atmo-dev/contrail/sqlite';
import { initSchema, resolveConfig, createIngestEvent, ingestRecords } from '@atmo-dev/contrail';

const did = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
const collection = 'community.lexicon.calendar.event';
const config = resolveConfig({
	namespace: 'rsvp.atmo',
	profiles: [],
	collections: { event: { collection, queryable: { name: {} }, searchable: ['name'] } },
	moderation: { moderators: [], reports: false }
});

describe('Contrail schema initialization', () => {
	it('fails closed on a transient metadata read error instead of rebuilding FTS', async () => {
		const db = createSqliteDatabase(':memory:');
		await initSchema(db, config);
		const error = new Error('D1_ERROR: database is overloaded');
		const statements: string[] = [];
		const unavailable = {
			...db,
			prepare(sql: string) {
				statements.push(sql);
				if (sql.includes('FROM _contrail_meta')) throw error;
				throw new Error('Unexpected follow-up SQL after a failed metadata read');
			}
		};
		await expect(initSchema(unavailable, config)).rejects.toBe(error);
		expect(statements).toHaveLength(1);
	});
});

describe('patched 0.12 projection migration', () => {
	it('preserves records, cursor and app state, then maintains FTS by indexed rowid', async () => {
		// The adapter owns its connection, so Windows cannot unlink a file while it is open.
		const db = createSqliteDatabase(':memory:');
		const fixture = readFileSync(new URL('./fixtures/legacy-0.12.sql', import.meta.url), 'utf8');
		// This fixture terminates each statement at the end of a line.
		for (const sql of fixture.split(/;\s*$/m)) {
			if (sql.trim()) await db.prepare(sql).run();
		}
		await initSchema(db, config);
		await initSchema(db, config); // idempotent, no cursor reset
		expect(
			await db.prepare('SELECT value FROM bot_state WHERE key = ?').bind('cursor').first()
		).toEqual({ value: 'keep-me' });
		expect(await db.prepare('SELECT time_us FROM cursor WHERE id = 1').first()).toEqual({
			time_us: 1000000
		});
		expect(await db.prepare('SELECT COUNT(*) AS count FROM records_event').first()).toEqual({
			count: 1
		});
		expect(
			(await db.prepare('SELECT * FROM fts_event WHERE content MATCH ?').bind('Jazz').all()).results
		).toHaveLength(1);
		await ingestRecords(
			db,
			[
				createIngestEvent({
					did,
					collection,
					rkey: 'one',
					operation: 'update',
					cid: 'newcid',
					timeUs: 2000000,
					value: { name: 'Tech meetup', startsAt: '2099-01-01T12:00:00Z' }
				})
			],
			config
		);
		expect(
			(await db.prepare('SELECT * FROM fts_event WHERE content MATCH ?').bind('Jazz').all()).results
		).toHaveLength(0);
		expect(
			(await db.prepare('SELECT * FROM fts_event WHERE content MATCH ?').bind('Tech').all()).results
		).toHaveLength(1);
		await ingestRecords(
			db,
			[createIngestEvent({ did, collection, rkey: 'one', operation: 'delete', timeUs: 3000000 })],
			config
		);
		expect((await db.prepare('SELECT * FROM fts_event').all()).results).toHaveLength(0);
		expect((await db.prepare('SELECT * FROM fts_event_rows').all()).results).toHaveLength(0);
	});
});
