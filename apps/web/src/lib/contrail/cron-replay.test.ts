import { createRequire } from 'node:module';
import { afterEach, expect, it, vi } from 'vitest';
import { Contrail, getLastCursor, getServingSourcePosition } from '@atmo-dev/contrail';
import { createSqliteDatabase } from '@atmo-dev/contrail/sqlite';
import { config } from '../contrail.config';
import { refreshEventDuplicates } from '../server/event-duplicates';

// Stub only the wire, not Contrail's drain, transaction or checkpoint code. Resolve its own
// transport rather than adding a second copy of this transitive dependency.
const requireContrail = createRequire(import.meta.resolve('@atmo-dev/contrail'));
const { Jetstream } = await import(requireContrail.resolve('@bsky/jetstream'));
const did = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
const collection = 'community.lexicon.calendar.event';
const now = Date.parse('2026-12-19T13:00:00Z');

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

it('replays a failed final batch without losing records or skipping the source checkpoint', async () => {
	vi.useFakeTimers({ toFake: ['Date'], now });
	vi.stubGlobal(
		'WebSocket',
		class {
			constructor() {
				throw new Error('offline');
			}
		}
	);
	vi.stubGlobal('fetch', async () => new Response(null, { status: 426 }));
	const count = process.env.ATMO_BURST_TEST ? 21_800 : 120;
	vi.spyOn(Jetstream.prototype, 'live').mockImplementation(async function* (...args: unknown[]) {
		const { cursor } = args[0] as { cursor: { load(): Promise<number> } };
		const start = await cursor.load();
		// The initial timestamp is bridged to sequence numbers. Redeliver one item on resumption.
		for (let seq = start > count ? 1 : start; seq <= count; seq++) {
			const show = Math.ceil(seq / 3);
			yield {
				did,
				seq,
				time: new Date(now + seq).toISOString(),
				kind: 'commit',
				commit: {
					operation: 'create',
					collection,
					rkey: `event${seq}`,
					cid: `cid${seq}`,
					rev: `rev${seq}`,
					record: {
						$type: collection,
						name: `Show ${show}`,
						createdAt: new Date(now).toISOString(),
						startsAt: '2027-01-03T12:00:00Z',
						uris: [{ uri: `https://venue.example/${show}` }]
					}
				}
			};
		}
	});
	const db = createSqliteDatabase(':memory:');
	const contrail = new Contrail({
		...config,
		profiles: [],
		moderation: { moderators: [], reports: false },
		logger: { log() {}, warn() {}, error() {} }
	});
	await contrail.init(db);
	const changes = async () =>
		(await db.prepare('SELECT total_changes() AS n').first<{ n: number }>())!.n;
	const rows = async (table: string) =>
		(await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;
	const budget = { maxDrainMs: 20000, maxCandidates: 2000 };
	await db
		.prepare(
			`CREATE TRIGGER interrupt BEFORE INSERT ON source_position BEGIN SELECT RAISE(ABORT, 'checkpoint interrupted'); END`
		)
		.run();
	const start = await changes();
	await expect(contrail.ingest(budget, db)).rejects.toThrow('checkpoint interrupted');
	expect(await getLastCursor(db)).toBeNull();
	expect(await getServingSourcePosition(db)).toBeNull();
	expect(await rows('records_event')).toBe(
		Math.floor((Math.min(count, budget.maxCandidates) - 1) / 50) * 50
	);
	await db.prepare('DROP TRIGGER interrupt').run();
	const interrupted = await changes();
	for (let seq = 0; seq < count;) {
		await contrail.ingest(budget, db);
		seq = Math.min(count, seq + budget.maxCandidates);
		expect(await getLastCursor(db)).toBe(seq);
		expect((await getServingSourcePosition(db))?.position.cursor).toBe(String(seq));
	}
	const ingested = await changes();
	await refreshEventDuplicates(db);
	const deduped = await changes();
	await refreshEventDuplicates(db);
	const replay = await changes();
	for (const table of ['records_event', 'fts_event', 'fts_event_rows', 'event_dedup'])
		expect(await rows(table)).toBe(count);
	expect(await rows('event_dedup WHERE canonical IS NULL')).toBe(Math.ceil(count / 3));
	await contrail.retryBackfill({ maxAccounts: 5 }, db);
	const clean = await changes();
	// Model the recovery path of the pinned Contrail release, not evidence of its production trigger.
	await db
		.prepare(
			`INSERT OR REPLACE INTO _contrail_meta (key, value) VALUES ('backfill_derived_projections_dirty', '1')`
		)
		.run();
	await db
		.prepare(
			`CREATE TRIGGER interrupt_rebuild BEFORE INSERT ON _contrail_meta
		WHEN NEW.key = 'backfill_derived_projections_dirty' AND NEW.value = '0'
		BEGIN SELECT RAISE(ABORT, 'rebuild marker interrupted'); END`
		)
		.run();
	const dirty = await changes();
	await expect(contrail.retryBackfill({ maxAccounts: 5 }, db)).rejects.toThrow(
		'rebuild marker interrupted'
	);
	const interruptedRebuild = await changes();
	await db.prepare('DROP TRIGGER interrupt_rebuild').run();
	await contrail.retryBackfill({ maxAccounts: 5 }, db);
	const rebuilt = await changes();
	await contrail.retryBackfill({ maxAccounts: 5 }, db);
	const next = await changes();
	expect(await rows('fts_event')).toBe(count);
	expect(await rows('fts_event_rows')).toBe(count);
	expect(
		await rows(`fts_event f JOIN fts_event_rows m ON m.id = f.rowid
		JOIN records_event r ON r.uri = m.uri WHERE f.content MATCH 'Show'`)
	).toBe(count);
	expect(await getLastCursor(db)).toBe(count);
	expect(interruptedRebuild - dirty).toBeGreaterThan(count);
	expect(rebuilt - interruptedRebuild).toBeGreaterThan(count);
	expect(next - rebuilt).toBe(clean - replay);
	console.info({
		interrupted: interrupted - start,
		ingested: ingested - interrupted,
		deduped: deduped - ingested,
		replay: replay - deduped,
		clean: clean - replay,
		interruptedRebuild: interruptedRebuild - dirty,
		rebuilt: rebuilt - interruptedRebuild,
		next: next - rebuilt
	});
}, 120_000);
