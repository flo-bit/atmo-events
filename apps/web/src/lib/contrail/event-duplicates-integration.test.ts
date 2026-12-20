import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@atcute/client';
import { Contrail, createIngestEvent, ingestRecords } from '@atmo-dev/contrail';
import { createSqliteDatabase } from '@atmo-dev/contrail/sqlite';
import { config } from '../contrail.config';
import { eventAttendeesFromRecord, getViewerRsvpFromContrail } from '../contrail';
import { refreshCitySnapshot } from '../server/cities';
import {
	ensureEventDedupSchema,
	reconcileEvents,
	refreshEventDuplicates
} from '../server/event-duplicates';
import {
	PAGE_SIZE,
	cityQuery,
	eventsQuery,
	happeningNowQuery,
	hostingQuery,
	searchD1Query,
	type EventsPage
} from './queries';
import { decodeCursor } from './cursor';

// The real pipeline over real SQLite: published contrail, this app's config, and the copy
// filter's table filled the way the cron fills it.

const VENUE = 'did:plc:venuevenuevenuevenuevenu';
const MIRROR = 'did:plc:mirrormirrormirrormirror';
const LISTING = 'did:plc:listinglistinglistinglis';
const TOUR = 'did:plc:tourtourtourtourtourtour';
const FAN = (n: number) => `did:plc:fan${String(n).padStart(21, 'a')}` as const;
const EVENT = 'community.lexicon.calendar.event';
const RSVP = 'community.lexicon.calendar.rsvp';
const SHOWS = 30;

let db: ReturnType<typeof createSqliteDatabase>;
let contrail: Contrail;
let client: Client;
let clock = 0;

const uri = (did: string, rkey: string) => `at://${did}/${EVENT}/${rkey}` as const;
const pad = (n: number) => String(n).padStart(2, '0');

async function put(did: string, rkey: string, value: Record<string, unknown>) {
	await ingestRecords(
		db,
		[
			createIngestEvent({
				did,
				collection: EVENT,
				rkey,
				cid: `cid-${++clock}`,
				operation: 'create',
				timeUs: ++clock,
				value: { $type: EVENT, createdAt: '2026-10-01T00:00:00Z', ...value }
			})
		],
		contrail.config
	);
}
async function remove(did: string, rkey: string) {
	await ingestRecords(
		db,
		[createIngestEvent({ did, collection: EVENT, rkey, operation: 'delete', timeUs: ++clock })],
		contrail.config
	);
}
async function answer(n: number, subject: string, status = 'going', key?: string) {
	const rkey = key ?? `rsvp-${++clock}`;
	await ingestRecords(
		db,
		[
			createIngestEvent({
				did: FAN(n),
				collection: RSVP,
				rkey,
				cid: `cid-${++clock}`,
				operation: key ? 'update' : 'create',
				timeUs: ++clock,
				value: {
					$type: RSVP,
					createdAt: '2026-10-02T00:00:00Z',
					status: `${RSVP}#${status}`,
					subject: { uri: subject, cid: 'cid' }
				}
			})
		],
		contrail.config
	);
	return rkey;
}

async function qualify(subject: string) {
	for (let n = 1; n <= 4; n++) await answer(n, subject);
}

/** When show `n` starts: 02:00 UTC on a November night, which is 20:00 the evening before in
 * New Orleans. */
const starts = (n: number) => Date.UTC(2026, 10, 2 + (n % 27), 2);
const HOURS = 60 * 60 * 1000;
const utc = (ms: number) => new Date(ms).toISOString();
/** The same instant as a local time with its offset, as importers of US listings write it. */
const central = (ms: number) => new Date(ms - 6 * HOURS).toISOString().replace('.000Z', '-06:00');

/** Show `n` as its venue publishes it: full address, a description, three hours long. */
const show = (n: number) => ({
	name: `Night Show #${pad(n)}`,
	startsAt: utc(starts(n)),
	endsAt: utc(starts(n) + 3 * HOURS),
	description: 'Doors at seven. Jazz from the delta.',
	locations: [
		{
			$type: 'community.lexicon.location.address',
			name: 'Chickie Wah Wah',
			street: '2828 Canal St.',
			locality: 'New Orleans',
			country: 'US'
		}
	],
	uris: [{ uri: `https://venue.example/shows/${n}`, name: 'Tickets' }]
});
/** The same show from a mirror: the instant written with an offset, the name spaced and cased
 * its own way, no description. */
const mirrored = (n: number) => ({
	...show(n),
	description: undefined,
	name: `night show  #${pad(n)}`,
	startsAt: central(starts(n)),
	endsAt: central(starts(n) + 3 * HOURS)
});
/** And from a listings site: no place and no end, only the link. */
const listed = (n: number) => ({
	name: show(n).name,
	startsAt: utc(starts(n)).replace('.000Z', '+00:00'),
	uris: [{ uri: `https://www.venue.example/shows/${n}/?utm_source=listing` }]
});

/** The native adapter returns SQLite run results; the cron's jobs read D1's meta.changes. */
function d1(native: typeof db): D1Database {
	return {
		...native,
		prepare(sql: string) {
			function wrap(
				statement: ReturnType<typeof native.prepare>
			): ReturnType<typeof native.prepare> {
				return {
					...statement,
					bind: (...values: unknown[]) => wrap(statement.bind(...values)),
					run: async () => {
						const result = (await statement.run()) as { changes: number };
						return { meta: { changes: result.changes } };
					}
				};
			}
			return wrap(native.prepare(sql));
		}
	} as unknown as D1Database;
}

async function walk(page: (cursor: string | null) => Promise<EventsPage>) {
	const pages: EventsPage[] = [];
	let cursor: string | null = null;
	do {
		const next = await page(cursor);
		pages.push(next);
		cursor = next.cursor ? decodeCursor(next.cursor)!.raw : null;
	} while (cursor && pages.length < 20);
	return pages;
}
const uris = (pages: EventsPage[]) => pages.flatMap(({ events }) => events.map((e) => e.uri));
const all = () => walk((cursor) => eventsQuery(client, { popular: false }, cursor));
const changes = async () =>
	(await db.prepare('SELECT total_changes() AS n').first<{ n: number }>())!.n;

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date('2026-10-28T12:00:00Z'));
	db = createSqliteDatabase(':memory:');
	contrail = new Contrail({ ...config, profiles: [] });
	await contrail.init(db);
	for (let n = 0; n < SHOWS; n++) {
		await put(MIRROR, `m${n}`, mirrored(n));
		await put(VENUE, `v${n}`, show(n));
		await put(LISTING, `l${n}`, listed(n));
	}
	// Not copies: the same tour name at the same instant in other towns, sharing a tour page.
	for (const [rkey, locality] of [
		['memphis', 'Memphis'],
		['mobile', 'Mobile']
	]) {
		await put(TOUR, rkey, {
			...show(0),
			locations: [{ $type: 'community.lexicon.location.address', name: 'Hall', locality }],
			uris: [{ uri: 'https://tour.example/dates' }]
		});
	}
	const handle = contrail.handler({ db });
	client = new Client({
		handler: (path, init) => handle(new Request(new URL(path, 'http://localhost'), init))
	});
});
afterEach(() => vi.useRealTimers());

describe('Popular', () => {
	const subject = uri(VENUE, 'v1');
	const popular = async () =>
		uris(await walk((cursor) => eventsQuery(client, { popular: true }, cursor)));

	it('requires four Going records, through updates and deletes', async () => {
		await answer(1, subject, 'interested');
		await answer(2, subject, 'notgoing');
		expect(await popular()).toEqual([]);
		for (const n of [3, 4, 5]) await answer(n, subject);
		expect(await popular()).toEqual([]);
		expect(uris(await all())).toContain(subject);

		const fourth = await answer(6, subject);
		expect(await popular()).toEqual([subject]);
		await answer(6, subject, 'interested', fourth);
		expect(await popular()).toEqual([]);
		await answer(6, subject, 'going', fourth);
		expect(await popular()).toEqual([subject]);
		await ingestRecords(
			db,
			[
				createIngestEvent({
					did: FAN(6),
					collection: RSVP,
					rkey: fourth,
					operation: 'delete',
					timeUs: ++clock
				})
			],
			contrail.config
		);
		expect(await popular()).toEqual([]);
	});

	it('counts Going keys, not accounts or latest status, without changing event detail', async () => {
		await answer(1, subject);
		await answer(1, subject);
		await answer(2, subject);
		await answer(2, subject);
		await answer(1, subject, 'interested');
		await answer(2, subject, 'notgoing');
		expect(await popular()).toEqual([subject]);
		const detail = await client.get('rsvp.atmo.event.getRecord', {
			params: { uri: subject, hydrateRsvps: 5 }
		});
		if (!detail.ok) throw new Error('Missing event');
		expect(detail.data).toMatchObject({ rsvpsCount: 6, rsvpsGoingCount: 4 });
		const attendees = eventAttendeesFromRecord(detail.data);
		expect(attendees.going.map((a) => a.did).sort()).toEqual([FAN(1), FAN(2)]);
		expect(attendees.interested.map((a) => a.did)).toEqual([FAN(1)]);
		const viewer = await getViewerRsvpFromContrail(client, {
			eventUri: subject,
			actor: FAN(2)
		});
		expect(viewer?.value.status).toBe(`${RSVP}#notgoing`);
	});

	it('uses Contrail’s materialized count, which omits hidden records and accounts on recount', async () => {
		await answer(1, subject);
		const key = await answer(2, subject);
		await answer(3, subject);
		const hide = db.prepare("INSERT INTO moderation_hidden (subject, kind, cid) VALUES (?, ?, '')");
		await hide.bind(`at://${FAN(2)}/${RSVP}/${key}`, 'record').run();
		await hide.bind(FAN(3), 'account').run();
		// Ingesting a new answer recomputes the materialized counters for this event.
		await answer(4, subject);
		await answer(5, subject);
		expect(await popular()).toEqual([]);
		await answer(6, subject);
		expect(await popular()).toEqual([subject]);
	});

	it('keeps moderated, unlisted and child events out even with four Going records', async () => {
		await put(VENUE, 'private', { ...show(2), preferences: { showInDiscovery: false } });
		await put(VENUE, 'talk', { ...show(3), additionalData: { parentEvent: { uri: subject } } });
		for (const target of [subject, uri(VENUE, 'private'), uri(VENUE, 'talk')]) {
			await qualify(target);
		}
		expect(await popular()).toEqual([subject]);
		await db
			.prepare("INSERT INTO moderation_hidden (subject, kind, cid) VALUES (?, 'record', '')")
			.bind(subject)
			.run();
		expect(await popular()).toEqual([]);
	});

	it('filters before the keyset cut, keeping full pages in chronological order', async () => {
		for (let n = 0; n < PAGE_SIZE + 3; n++) {
			const target = uri(VENUE, `v${n}`);
			if (n === 1) await answer(1, target);
			else await qualify(target);
		}
		const pages = await walk((cursor) => eventsQuery(client, { popular: true }, cursor));
		expect(pages.map((page) => page.events.length)).toEqual([PAGE_SIZE, 2]);
		expect(uris(pages)).toEqual(
			Array.from({ length: PAGE_SIZE + 3 }, (_, n) => uri(VENUE, `v${n}`)).filter(
				(u) => u !== subject
			)
		);
	});
});

describe('copies of an event in the shared lists', () => {
	it('lists every record until the cron has looked at them', async () => {
		expect(uris(await all())).toHaveLength(SHOWS * 3 + 2);
	});

	it('lists one copy of each event, in full pages, each event on one page only', async () => {
		await refreshEventDuplicates(db);
		const pages = await all();
		const listedUris = uris(pages);
		// One per show (the venue's: the most complete), and both look-alikes.
		expect(listedUris).toHaveLength(SHOWS + 2);
		expect(new Set(listedUris).size).toBe(listedUris.length);
		expect(pages.map(({ events }) => events.length)).toEqual([PAGE_SIZE, SHOWS + 2 - PAGE_SIZE]);
		expect(listedUris.filter((u) => u.startsWith(`at://${VENUE}/`))).toHaveLength(SHOWS);
		expect(listedUris.filter((u) => u.startsWith(`at://${TOUR}/`))).toHaveLength(2);
	});

	it('continues a walk from a cursor made before the copies were collapsed again', async () => {
		await refreshEventDuplicates(db);
		const first = await eventsQuery(client, { popular: false }, null);
		// Nothing changed in between: a second run decides the same and moves nothing.
		await refreshEventDuplicates(db);
		const second = await eventsQuery(client, { popular: false }, decodeCursor(first.cursor!)!.raw);
		const seen = [...first.events, ...second.events].map((e) => e.uri);
		expect(seen).toHaveLength(SHOWS + 2);
		expect(new Set(seen).size).toBe(seen.length);
		expect(second.cursor).toBeNull();
	});

	it('keeps every record on its own account`s list and its own page', async () => {
		await refreshEventDuplicates(db);
		const pages = await walk((cursor) => hostingQuery(client, { actor: MIRROR as never }, cursor));
		expect(uris(pages)).toHaveLength(SHOWS);
		const copy = await client.get('rsvp.atmo.event.getRecord', {
			params: { uri: uri(LISTING, 'l3') }
		});
		expect(copy.ok && copy.data.uri).toBe(uri(LISTING, 'l3'));
	});

	it('collapses search results, the live band and city lists the same way', async () => {
		await refreshEventDuplicates(db);
		const found = await walk((cursor) => searchD1Query(client, { term: 'night show' }, cursor));
		expect(uris(found)).toHaveLength(SHOWS + 2);

		// Shows 0 and 27 are on, and so are the two look-alikes in other towns.
		vi.setSystemTime(new Date(starts(0) + HOURS / 2));
		const live = await walk((cursor) => happeningNowQuery(client, cursor));
		expect(uris(live).sort()).toEqual(
			[uri(VENUE, 'v0'), uri(VENUE, 'v27'), uri(TOUR, 'memphis'), uri(TOUR, 'mobile')].sort()
		);

		vi.setSystemTime(new Date('2026-10-28T12:00:00Z'));
		await refreshCitySnapshot(d1(db));
		const scope = { city: 'new orleans', country: 'us', region: '' };
		const city = await walk((cursor) => cityQuery(client, scope, cursor, db));
		expect(uris(city)).toHaveLength(SHOWS);
		expect(city.map(({ events }) => events.length)).toEqual([PAGE_SIZE, SHOWS - PAGE_SIZE]);
	});

	it('fills city pages from a snapshot taken before the copies were collapsed', async () => {
		// The snapshot lists the venue's and the mirror's record of every show.
		await refreshCitySnapshot(d1(db));
		await refreshEventDuplicates(db);
		const scope = { city: 'new orleans', country: 'us', region: '' };
		const city = await walk((cursor) => cityQuery(client, scope, cursor, db));
		expect(uris(city)).toHaveLength(SHOWS);
		expect(new Set(uris(city)).size).toBe(SHOWS);
		expect(city[0].events).toHaveLength(PAGE_SIZE);
		expect(uris(city).every((u) => u.startsWith(`at://${VENUE}/`))).toBe(true);
	});

	it('lists the copy people answered instead, once they have', async () => {
		await refreshEventDuplicates(db);
		expect(uris(await all())).toContain(uri(VENUE, 'v5'));
		await qualify(uri(MIRROR, 'm5'));
		await refreshEventDuplicates(db);
		const listedUris = uris(await all());
		expect(listedUris).toContain(uri(MIRROR, 'm5'));
		expect(listedUris).not.toContain(uri(VENUE, 'v5'));
		expect(listedUris).toHaveLength(SHOWS + 2);
		// Popular also shows the qualifying copy.
		const popular = await eventsQuery(client, { popular: true }, null);
		expect(popular.events.map((e) => e.uri)).toEqual([uri(MIRROR, 'm5')]);
	});

	it('leaves the copy check off the popular list, where only answered events are', async () => {
		await qualify(uri(MIRROR, 'm6'));
		await qualify(uri(VENUE, 'v6'));
		await refreshEventDuplicates(db);
		// "All" lists one of the two; "Popular" shows both, as before this change.
		const listed = uris(await all());
		expect(listed.filter((u) => u.endsWith('/m6') || u.endsWith('/v6'))).toHaveLength(1);
		const popular = await eventsQuery(client, { popular: true }, null);
		expect(popular.events.map((e) => e.uri).sort()).toEqual(
			[uri(MIRROR, 'm6'), uri(VENUE, 'v6')].sort()
		);
	});

	it('lists a copy again the moment the listed one is deleted, before the next cron tick', async () => {
		await refreshEventDuplicates(db);
		await remove(VENUE, 'v7');
		const before = uris(await all());
		// Both remaining copies show until the cron decides between them.
		expect(before).toContain(uri(MIRROR, 'm7'));
		expect(before).toContain(uri(LISTING, 'l7'));
		await refreshEventDuplicates(db);
		const afterTick = uris(await all());
		expect(afterTick).toContain(uri(MIRROR, 'm7'));
		expect(afterTick).not.toContain(uri(LISTING, 'l7'));
		expect(afterTick).toHaveLength(SHOWS + 2);
	});

	it('lists a copy again when the listed one is taken out of discovery', async () => {
		await refreshEventDuplicates(db);
		await put(VENUE, 'v9', { ...show(9), preferences: { showInDiscovery: false } });
		expect(uris(await all())).toContain(uri(MIRROR, 'm9'));
		await refreshEventDuplicates(db);
		const listedUris = uris(await all());
		expect(listedUris).toContain(uri(MIRROR, 'm9'));
		expect(listedUris).not.toContain(uri(VENUE, 'v9'));
		expect(listedUris).not.toContain(uri(LISTING, 'l9'));
	});

	it('writes each new copy once, including its listing decision, and none on replay', async () => {
		await ensureEventDedupSchema(db);
		const before = await changes();
		await refreshEventDuplicates(db);
		const filled = await changes();
		await refreshEventDuplicates(db);
		// Claim, daily pruning marker and checkpoint with release. No new horizon on replay.
		expect(filled - before).toBe(SHOWS * 3 + 2 + 3);
		const replay = await changes();
		expect(replay - filled).toBe(2);
		vi.setSystemTime(Date.now() + 60_000);
		await refreshEventDuplicates(db);
		expect((await changes()) - replay).toBe(2);
		expect(uris(await all())).toHaveLength(SHOWS + 2);
	});

	it('never writes provisional winners for a known oversized first fill', async () => {
		const copies: string[] = [];
		for (let i = 0; i < 201; i++) {
			await put(VENUE, `large${i}`, show(100));
			copies.push(uri(VENUE, `large${i}`));
		}
		await ensureEventDedupSchema(db);
		const before = await changes();
		await reconcileEvents(db, copies);
		expect((await changes()) - before).toBe(201);
		expect(
			await db.prepare('SELECT COUNT(*) AS n FROM event_dedup WHERE canonical IS NULL').first()
		).toEqual({ n: 201 });
	});

	it('bounds writes when many independent buckets change winners together', async () => {
		const copies: string[] = [];
		const winners: string[] = [];
		for (let showId = 100; showId < 104; showId++) {
			for (let i = 0; i < 90; i++) {
				const rkey = `copy${showId}-${i}`;
				await put(VENUE, rkey, show(showId));
				copies.push(uri(VENUE, rkey));
				if (i === 89) winners.push(uri(VENUE, rkey));
			}
		}
		await reconcileEvents(db, copies);
		for (const winner of winners) await answer(1, winner);
		const measured = { ...db };
		await ensureEventDedupSchema(measured);
		const sizes: number[] = [];
		measured.batch = async (statements) => {
			const before = await changes();
			const result = await db.batch(statements);
			sizes.push((await changes()) - before);
			return result;
		};
		await reconcileEvents(measured, [], winners);
		expect(Math.max(...sizes)).toBeLessThanOrEqual(100);
		expect(sizes.reduce((a, b) => a + b, 0)).toBe(360);
		const kept = await db
			.prepare('SELECT uri FROM event_dedup WHERE canonical IS NULL ORDER BY uri')
			.all<{ uri: string }>();
		expect(kept.results.map((row) => row.uri)).toEqual(winners);

		// These membership changes also have to relist 89 neighbours per bucket. Each
		// deletion and its relists belong together, not all four buckets in one batch.
		sizes.length = 0;
		for (const winner of winners) await remove(VENUE, winner.split('/').at(-1)!);
		await reconcileEvents(measured, winners);
		expect(sizes).toEqual([90, 90, 90, 90]);
	});

	it('relists a restored copy whose winner moved before its delete was consumed', async () => {
		await refreshEventDuplicates(db);
		await remove(MIRROR, 'm7');
		await put(VENUE, 'v7', show(8));
		// Only the move reached this step. The mirror then replaces its delete with a create.
		await reconcileEvents(db, [uri(VENUE, 'v7')]);
		await put(MIRROR, 'm7', mirrored(7));
		await refreshEventDuplicates(db);
		const restored = uris(await all());
		expect(restored).toContain(uri(MIRROR, 'm7'));
		expect(restored).not.toContain(uri(LISTING, 'l7'));
		expect(restored).toHaveLength(SHOWS + 2);
	});

	it('rechecks a restored copy after its only connection to the winner moves away', async () => {
		const event = (...links: string[]) => ({
			name: 'Bridge',
			startsAt: utc(starts(7)),
			uris: links.map((key) => ({ uri: `https://venue.example/${key}` }))
		});
		await put(VENUE, 'a', event('x'));
		await put(MIRROR, 'b', event('y'));
		await put(LISTING, 'c', event('x', 'y'));
		await answer(1, uri(VENUE, 'a'));
		await refreshEventDuplicates(db);
		expect(uris(await all())).not.toContain(uri(MIRROR, 'b'));
		// Checkpoint past the original RSVP so it cannot force another recount.
		vi.setSystemTime(Date.now() + 180_000);
		await refreshEventDuplicates(db);
		await remove(MIRROR, 'b');
		await put(LISTING, 'c', show(8));
		await reconcileEvents(db, [uri(LISTING, 'c')]);
		await put(MIRROR, 'b', event('y'));
		await refreshEventDuplicates(db);
		expect(uris(await all())).toEqual(expect.arrayContaining([uri(VENUE, 'a'), uri(MIRROR, 'b')]));
	});

	it('cannot tear a winner swap if the triggering RSVP disappears before retry', async () => {
		const winners: string[] = [];
		for (const showId of [100, 101]) {
			for (let i = 0; i < 90; i++) await put(VENUE, `swap${showId}-${pad(i)}`, show(showId));
			winners.push(uri(VENUE, `swap${showId}-89`));
		}
		await refreshEventDuplicates(db);
		await answer(1, winners[0]);
		const lost = await answer(2, winners[1]);
		const interrupted = { ...db };
		await ensureEventDedupSchema(interrupted);
		interrupted.batch = async (statements) => {
			await db.batch(statements);
			throw new Error('lost recount response');
		};
		await expect(refreshEventDuplicates(interrupted)).rejects.toThrow('lost recount response');
		await ingestRecords(
			db,
			[
				createIngestEvent({
					did: FAN(2),
					collection: RSVP,
					rkey: lost,
					operation: 'delete',
					timeUs: ++clock
				})
			],
			contrail.config
		);
		await refreshEventDuplicates(db);
		const kept = (
			await db
				.prepare(
					`SELECT uri FROM event_dedup WHERE canonical IS NULL AND uri LIKE '%/swap%' ORDER BY uri`
				)
				.all<{ uri: string }>()
		).results;
		expect(kept.map((row) => row.uri)).toEqual([winners[0], uri(VENUE, 'swap101-00')]);
	});

	it('recovers both buckets if interrupted just after moving a listed event', async () => {
		await refreshEventDuplicates(db);
		vi.setSystemTime(Date.now() + 180_000);
		await put(VENUE, 'v7', show(8));
		const position = () =>
			db.prepare('SELECT changes_at, changes_uri FROM event_dedup_state').first();
		const before = await position();
		const interrupted = { ...db };
		await ensureEventDedupSchema(interrupted);
		// Lose the response to the first data batch, not schema initialization.
		interrupted.batch = async (statements) => {
			await db.batch(statements);
			throw new Error('lost batch response');
		};
		await expect(refreshEventDuplicates(interrupted)).rejects.toThrow('lost batch response');
		expect(await position()).toEqual(before);
		await refreshEventDuplicates(db);
		const recovered = uris(await all());
		expect(recovered).toContain(uri(MIRROR, 'm7'));
		expect(recovered).not.toContain(uri(LISTING, 'l7'));
		expect(recovered).toHaveLength(SHOWS + 2);
	});

	it('does not publish an expired builder’s stale rows or roll back a newer checkpoint', async () => {
		const paused = { ...db };
		await ensureEventDedupSchema(paused);
		let newerPosition: unknown;
		const position = () =>
			db.prepare('SELECT changes_at, changes_uri, pruned_at FROM event_dedup_state').first();
		paused.batch = async (statements) => {
			// Tick two gets a new lease and finishes before the first data batch reaches D1.
			if (!newerPosition) {
				vi.setSystemTime(Date.now() + 180_000);
				await put(VENUE, 'v7', show(8));
				await refreshEventDuplicates(db);
				newerPosition = await position();
			}
			return db.batch(statements);
		};
		await refreshEventDuplicates(paused);
		expect(await position()).toEqual(newerPosition);
		expect(uris(await all())).toContain(uri(MIRROR, 'm7'));
	});

	it('keeps the steps it finished when a later one fails', async () => {
		// The fourth read of the change feed fails: the three steps before it are not lost.
		let reads = 0;
		const failing = {
			...db,
			prepare(sql: string) {
				if (sql.includes('FROM record_versions') && ++reads > 9) throw new Error('D1 reset');
				return db.prepare(sql);
			}
		} as typeof db;
		const position = async () =>
			Number(
				(
					await db
						.prepare('SELECT changes_at FROM event_dedup_state WHERE id = 1')
						.first<{ changes_at: number }>()
				)?.changes_at
			);
		await expect(refreshEventDuplicates(failing, { limit: 5 })).rejects.toThrow('D1 reset');
		expect(await position()).toBeGreaterThan(0);
		const rows = () => db.prepare('SELECT COUNT(*) AS n FROM event_dedup').first<{ n: number }>();
		expect((await rows())?.n).toBeGreaterThan(0);
		// And the next run picks up from there and finishes.
		await refreshEventDuplicates(db, { limit: 5 });
		expect((await rows())?.n).toBe(SHOWS * 3 + 2);
		expect(uris(await all())).toHaveLength(SHOWS + 2);
	});

	it('follows the index in steps and forgets events that are over', async () => {
		// Three rows a step: several steps within one run, and nothing skipped between them.
		await refreshEventDuplicates(db, { limit: 3 });
		expect(uris(await all())).toHaveLength(SHOWS + 2);
		const rows = () => db.prepare('SELECT COUNT(*) AS n FROM event_dedup').first<{ n: number }>();
		expect((await rows())?.n).toBe(SHOWS * 3 + 2);
		vi.setSystemTime(new Date('2026-12-31T12:00:00Z'));
		await refreshEventDuplicates(db);
		expect((await rows())?.n).toBe(0);
	});
});
