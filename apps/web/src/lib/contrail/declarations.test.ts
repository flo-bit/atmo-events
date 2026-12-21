// The groups list's reads, against contrail's own tables and indexes as it makes them, so the
// query plans checked here are the ones the Worker's database would use.
import { describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { Contrail, queryRecords, resolveConfig, type Database } from '@atmo-dev/contrail';
import { createSqliteDatabase } from '@atmo-dev/contrail/sqlite';
import { servedConfig } from '../contrail.config';
import {
	cachedProfiles,
	cacheProfile,
	DECLARED_PAGE,
	ensureGroupSchema,
	groupLabels,
	groupServers,
	NEXT_EVENT_LOOKAHEAD,
	PROFILE_FRESH_MS,
	storeNextEvents,
	UPCOMING_PER_SERVER,
	upcomingGroups
} from '../groups/server/declared';

/** What this site's group host answers to listRepos: the accounts it holds. */
const host = vi.hoisted(() => ({ holds: [] as string[], down: false }));
vi.mock('#lib/atproto/network.js', () => ({
	atprotoNetwork: () => ({
		fetch: async () =>
			host.down
				? new Response(null, { status: 502 })
				: Response.json({ repos: host.holds.map((did) => ({ did })) }),
		isolated: false,
		assertUrl: () => {}
	})
}));

const DECLARATION = 'org.atgrp.declaration';
const EVENT = 'community.lexicon.calendar.event';
const NOW = '2030-06-01T12:00:00.000Z';

/** When a cached profile was read at its group's host. */
const CHECKED = Date.parse(NOW);

/** `minutes` from NOW. */
const at = (minutes: number) => new Date(Date.parse(NOW) + minutes * 60_000).toISOString();

async function setup(): Promise<Database> {
	const db = createSqliteDatabase(':memory:');
	await new Contrail(servedConfig(true)).init(db);
	await ensureGroupSchema(db);
	return db;
}

const run = (db: Database, sql: string, ...values: unknown[]) =>
	db
		.prepare(sql)
		.bind(...values)
		.run();

/** Rows `db` has written since it was opened. */
const totalChanges = async (db: Database) =>
	(await db.prepare('SELECT total_changes() AS n').first<{ n: number }>())!.n;

/** A declared group at `pds` (null: not resolved yet), with its declaration indexed at `time`. */
async function declare(
	db: Database,
	did: string,
	{
		pds = 'https://a.example',
		handle = null,
		time = 1,
		rkey = 'self'
	}: { pds?: string | null; handle?: string | null; time?: number; rkey?: string } = {}
) {
	await run(
		db,
		`INSERT INTO records_declaration (uri, did, rkey, cid, record, time_us, indexed_at)
		VALUES (?, ?, ?, 'cid', '{}', ?, 1)`,
		`at://${did}/${DECLARATION}/${rkey}`,
		did,
		rkey,
		time
	);
	if (pds) {
		await run(
			db,
			'INSERT OR IGNORE INTO identities (did, handle, pds, resolved_at) VALUES (?, ?, ?, 1)',
			did,
			handle,
			pds
		);
	}
}

/** A public event in `did`'s repo. */
async function event(
	db: Database,
	did: string,
	rkey: string,
	startsAt: string,
	record: Record<string, unknown> = {}
) {
	await run(
		db,
		`INSERT INTO records_event (uri, did, rkey, cid, record, time_us, indexed_at)
		VALUES (?, ?, ?, 'cid', ?, 1, 1)`,
		`at://${did}/${EVENT}/${rkey}`,
		did,
		rkey,
		JSON.stringify({ name: `${rkey} event`, startsAt, ...record })
	);
}

const hide = (db: Database, subject: string) =>
	run(db, "INSERT INTO moderation_hidden (subject, kind) VALUES (?, 'takedown')", subject);

/** `count` declared groups at `pds`, each with one event, the first at `from` minutes and each
 *  next a minute later: <prefix>000, <prefix>001, … */
async function groupsAt(db: Database, pds: string, prefix: string, count: number, from: number) {
	const dids: string[] = [];
	for (let i = 0; i < count; i++) {
		const did = `did:plc:${prefix}${String(i).padStart(3, '0')}`;
		await declare(db, did, { pds });
		await event(db, did, 'e', at(from + i));
		dids.push(did);
	}
	return dids;
}

/** The statements `db` runs, with the plan SQLite makes for each. */
function planned(db: Database) {
	const plans: string[][] = [];
	const spy: Database = {
		...db,
		prepare(sql: string) {
			const statement = (values: unknown[]) => ({
				bind: (...next: unknown[]) => statement(next),
				all: async <T>() => {
					const plan = await db
						.prepare(`EXPLAIN QUERY PLAN ${sql}`)
						.bind(...values)
						.all<{ detail: string }>();
					plans.push((plan.results ?? []).map((row) => row.detail));
					return db
						.prepare(sql)
						.bind(...values)
						.all<T>();
				},
				first: <T>() =>
					db
						.prepare(sql)
						.bind(...values)
						.first<T>(),
				run: async () => {
					const plan = await db
						.prepare(`EXPLAIN QUERY PLAN ${sql}`)
						.bind(...values)
						.all<{ detail: string }>();
					plans.push((plan.results ?? []).map((row) => row.detail));
					return db
						.prepare(sql)
						.bind(...values)
						.run();
				}
			});
			return statement([]) as ReturnType<Database['prepare']>;
		}
	};
	return { spy, plans };
}

async function allPages(db: Database) {
	const pages: string[][] = [];
	let cursor: string | null = null;
	do {
		const page = await upcomingGroups(db, NOW, cursor);
		pages.push(page.groups.map((group) => group.did));
		cursor = page.cursor;
	} while (cursor && pages.length < 20);
	return pages;
}

describe('the groups with an event coming', () => {
	it('lists them by their next event, soonest first, named by cached name or handle', async () => {
		const db = await setup();
		await declare(db, 'did:plc:later', { handle: 'later.example' });
		await event(db, 'did:plc:later', 'past', at(-60));
		await event(db, 'did:plc:later', 'far', at(600));
		await event(db, 'did:plc:later', 'next', at(30));
		await declare(db, 'did:plc:soon', { pds: 'https://b.example', handle: 'handle.invalid' });
		await event(db, 'did:plc:soon', 'one', at(5));
		await cacheProfile(db, 'did:plc:soon', { name: 'Riders', description: null, handle: null });
		await declare(db, 'did:plc:unresolved', { pds: null });
		await event(db, 'did:plc:unresolved', 'one', at(10));
		await storeNextEvents(db, NOW);

		const page = await upcomingGroups(db, NOW);
		expect(page.groups).toEqual([
			{
				did: 'did:plc:soon',
				server: 'https://b.example',
				handle: null,
				name: 'Riders',
				next: { uri: `at://did:plc:soon/${EVENT}/one`, title: 'one event', startsAt: at(5) }
			},
			{
				did: 'did:plc:unresolved',
				server: '',
				handle: null,
				name: null,
				next: {
					uri: `at://did:plc:unresolved/${EVENT}/one`,
					title: 'one event',
					startsAt: at(10)
				}
			},
			{
				did: 'did:plc:later',
				server: 'https://a.example',
				handle: 'later.example',
				name: null,
				next: { uri: `at://did:plc:later/${EVENT}/next`, title: 'next event', startsAt: at(30) }
			}
		]);
		expect(page.cursor).toBeNull();
	});

	it('leaves out groups with only past events, hidden ones, and events the list does not count', async () => {
		const db = await setup();
		await declare(db, 'did:plc:past');
		await event(db, 'did:plc:past', 'gone', at(-1));
		await declare(db, 'did:plc:hidden');
		await event(db, 'did:plc:hidden', 'e', at(1));
		await hide(db, 'did:plc:hidden');
		await declare(db, 'did:plc:unlisted');
		await event(db, 'did:plc:unlisted', 'e', at(1), { preferences: { showInDiscovery: false } });
		await declare(db, 'did:plc:talks');
		await event(db, 'did:plc:talks', 'e', at(1), {
			additionalData: { parentEvent: { uri: `at://did:plc:conf/${EVENT}/c` } }
		});
		await declare(db, 'did:plc:other-key', { rkey: 'other' });
		await event(db, 'did:plc:other-key', 'e', at(1));
		// Not declared: an account with an event is not a group.
		await event(db, 'did:plc:person', 'e', at(1));
		// Its soonest event is hidden, so its next one is the one after.
		await declare(db, 'did:plc:moderated');
		await event(db, 'did:plc:moderated', 'taken-down', at(2));
		await event(db, 'did:plc:moderated', 'kept', at(3));
		await hide(db, `at://did:plc:moderated/${EVENT}/taken-down`);
		await storeNextEvents(db, NOW);

		const page = await upcomingGroups(db, NOW);
		expect(page.groups.map((group) => [group.did, group.next.title])).toEqual([
			['did:plc:moderated', 'kept event']
		]);
		expect(await groupServers(db, NOW)).toEqual([
			{ server: 'https://a.example', groups: 4, upcoming: 1 }
		]);
	});

	it(`looks through no more than a group's next ${NEXT_EVENT_LOOKAHEAD} events for one that counts`, async () => {
		const db = await setup();
		const unlisted = { preferences: { showInDiscovery: false } };
		// Many events hidden from discovery first, then one shown: past the look-ahead, not found.
		await declare(db, 'did:plc:flood');
		for (let i = 0; i < NEXT_EVENT_LOOKAHEAD; i++) {
			await event(db, 'did:plc:flood', `hidden${i}`, at(1 + i), unlisted);
		}
		await event(db, 'did:plc:flood', 'shown', at(500));
		// One fewer hidden: the shown one is within it.
		await declare(db, 'did:plc:within');
		for (let i = 0; i < NEXT_EVENT_LOOKAHEAD - 1; i++) {
			await event(db, 'did:plc:within', `hidden${i}`, at(1 + i), unlisted);
		}
		await event(db, 'did:plc:within', 'shown', at(500));
		await storeNextEvents(db, NOW);

		const page = await upcomingGroups(db, NOW);
		expect(page.groups.map((group) => [group.did, group.next.title])).toEqual([
			['did:plc:within', 'shown event']
		]);
		expect(await groupServers(db, NOW)).toEqual([
			{ server: 'https://a.example', groups: 2, upcoming: 1 }
		]);
		// Once enough of the hidden ones have started, the shown one counts.
		const later = new Date(Date.parse(at(2))).toISOString();
		await storeNextEvents(db, later);
		expect((await upcomingGroups(db, later)).groups.map((group) => group.did)).toEqual([
			'did:plc:flood',
			'did:plc:within'
		]);
	});

	it.each([
		{ servers: 'a server', server: 'https://busy.example' },
		// groupsAt declares an account with no identity when its server is ''.
		{ servers: 'accounts not resolved, as one server,', server: '' }
	])(
		`leaves the groups of $servers past ${UPCOMING_PER_SERVER} for the next page, and pages through the rest`,
		async ({ server }) => {
			const db = await setup();
			const busy = await groupsAt(db, server, 'b', 40, 1);
			const quiet = await groupsAt(db, 'https://quiet.example', 'q', 3, 500);
			await storeNextEvents(db, NOW);

			const pages = await allPages(db);
			expect(pages).toEqual([[...busy.slice(0, 15), ...quiet], busy.slice(15, 30), busy.slice(30)]);
			// Accounts not resolved yet have no server row to send anyone to.
			expect(await groupServers(db, NOW)).toEqual([
				...(server ? [{ server, groups: 40, upcoming: 40 }] : []),
				{ server: 'https://quiet.example', groups: 3, upcoming: 3 }
			]);
		}
	);

	/** Every group on the pages, once each: what repeats, and what is missing of `expected`. */
	const onceEach = (pages: string[][], expected: string[]) => {
		const seen = pages.flat();
		return {
			repeated: seen.filter((did, i) => seen.indexOf(did) !== i),
			missing: expected.filter((did) => !seen.includes(did))
		};
	};

	it('lists no group whose declaration is gone, by the name cached for it before', async () => {
		const db = await setup();
		// Made private or unlisted since its name was cached: its group host took the declaration
		// down, and the index has heard.
		await event(db, 'did:plc:private', 'e', at(1));
		await cacheProfile(db, 'did:plc:private', {
			name: 'Knitters',
			description: null,
			handle: null
		});
		await run(
			db,
			"INSERT INTO identities (did, handle, pds, resolved_at) VALUES ('did:plc:private', 'knit.example', 'https://a.example', 1)"
		);
		await storeNextEvents(db, NOW);
		expect((await upcomingGroups(db, NOW)).groups).toEqual([]);
		expect(await groupServers(db, NOW)).toEqual([]);
	});

	it.each([
		{
			between: 'a group’s next event starts',
			// The first two of the busy server's events have started by the time page 2 is read.
			change: async () => at(2.5),
			added: [] as string[]
		},
		{
			between: 'groups and events are added',
			change: async (db: Database, busy: string[]) => {
				// A group of the busy server's with an event sooner than all of them, and one later.
				await declare(db, 'did:plc:b-sooner', { pds: 'https://busy.example' });
				await event(db, 'did:plc:b-sooner', 'e', at(0.5));
				await declare(db, 'did:plc:o-later', { pds: 'https://other.example' });
				await event(db, 'did:plc:o-later', 'e', at(500));
				// And a new event sooner than its next for a group page 1 showed.
				await event(db, busy[3], 'sooner', at(0.25));
				// The job runs before the next page is read.
				await storeNextEvents(db, NOW);
				return NOW;
			},
			added: ['did:plc:o-later']
		}
	])(
		'shows each group once when $between between one page and the next',
		async ({ change, added }) => {
			const db = await setup();
			const busy = await groupsAt(db, 'https://busy.example', 'b', 20, 1);
			const other = await groupsAt(db, 'https://other.example', 'o', 20, 100);
			await storeNextEvents(db, NOW);
			const first = await upcomingGroups(db, NOW);
			expect(first.groups.map((group) => group.did)).toEqual([
				...busy.slice(0, 15),
				...other.slice(0, 15)
			]);
			const asOf = await change(db, busy);
			const pages = [first.groups.map((group) => group.did)];
			let cursor = first.cursor;
			while (cursor && pages.length < 5) {
				const page = await upcomingGroups(db, asOf, cursor);
				pages.push(page.groups.map((group) => group.did));
				cursor = page.cursor;
			}
			expect(cursor).toBeNull();
			expect(onceEach(pages, [...busy, ...other, ...added])).toEqual({ repeated: [], missing: [] });
			// One placed before where page 1 ended shows on none of the pages after it.
			expect(pages.flat()).not.toContain('did:plc:b-sooner');
		}
	);

	it('takes a page after the first only as of a time in the day before now, so a crafted one lists no past events', async () => {
		const db = await setup();
		// A group whose only event started 30 hours ago.
		await groupsAt(db, 'https://a.example', 'p', 1, -60 * 30);
		const [soon] = await groupsAt(db, 'https://a.example', 's', 1, 10);
		await storeNextEvents(db, NOW);
		const cursor = (when: string) =>
			btoa(JSON.stringify({ at: when, last: ['', ''], behind: {} })).replace(/=+$/, '');
		const listed = async (when: string) =>
			(await upcomingGroups(db, NOW, cursor(when))).groups.map((group) => group.did);
		expect(await listed(at(-60 * 31))).toEqual([soon]);
		expect(await listed(at(-60 * 48))).toEqual([soon]);
		expect(await listed(at(60))).toEqual([soon]);
		// An honest one, read some minutes before, is taken as it is.
		expect(await listed(at(-60 * 20))).toEqual([soon]);
		expect(await listed(at(-60 * 23 - 59))).toEqual([soon]);
	});

	it('finds each next event in one step of an index, and reads only the declarations whole', async () => {
		const db = await setup();
		await groupsAt(db, 'https://a.example', 'a', 3, 1);
		const { spy, plans } = planned(db);
		await storeNextEvents(spy, NOW);
		// The job's: each group's events by contrail's index on their DID, then each by its key.
		const job = plans.splice(0).find((plan) => plan.includes('SCAN d'))!;
		expect(job).toContain('SEARCH c USING INDEX idx_event_did (did=?)');
		expect(job).toContain('SEARCH e USING INDEX sqlite_autoindex_records_event_1 (uri=?)');
		expect(job.filter((step) => step.startsWith('SCAN d'))).toEqual(['SCAN d']);
		expect(job.filter((step) => /^SCAN (e|i|mh)\b/.test(step))).toEqual([]);
		await upcomingGroups(spy, NOW);
		await groupServers(spy, NOW);
		expect(plans).toHaveLength(2);
		for (const plan of plans) {
			// A page's: each group's stored next event by its key, and that event by its key.
			expect(plan).toContain('SEARCH ne USING INDEX sqlite_autoindex_group_next_events_1 (did=?)');
			expect(plan).toContain('SEARCH e USING INDEX sqlite_autoindex_records_event_1 (uri=?)');
			expect(plan.filter((step) => step.startsWith('SCAN d'))).toEqual(['SCAN d']);
			// Events, stored next events, identities, moderation and profiles only by key.
			expect(plan.filter((step) => /^SCAN (e|ne|i|mh|p)\b/.test(step))).toEqual([]);
		}
	});
});

describe('the next events the scheduled job stores', () => {
	it("lists each group by the next event the job stored for it, and reads no group's events to find it", async () => {
		const db = await setup();
		const [first, second] = await groupsAt(db, 'https://a.example', 'a', 2, 10);
		await storeNextEvents(db, NOW);
		// Since the job ran: a new group with an event sooner than both, and a sooner event for the
		// second group.
		await declare(db, 'did:plc:new');
		await event(db, 'did:plc:new', 'e', at(1));
		await event(db, second, 'sooner', at(2));
		const { spy, plans } = planned(db);
		const listed = async () =>
			(await upcomingGroups(spy, NOW)).groups.map((group) => [group.did, group.next.startsAt]);
		expect(await listed()).toEqual([
			[first, at(10)],
			[second, at(11)]
		]);
		expect(await groupServers(spy, NOW)).toEqual([
			{ server: 'https://a.example', groups: 3, upcoming: 2 }
		]);
		for (const plan of plans) {
			expect(plan.filter((step) => /idx_event_did/.test(step))).toEqual([]);
		}
		// The job's next run finds them.
		await storeNextEvents(db, NOW);
		expect(await listed()).toEqual([
			['did:plc:new', at(1)],
			[second, at(2)],
			[first, at(10)]
		]);
	});

	it('writes nothing on a run that finds what the last one stored, and forgets groups with none', async () => {
		const db = await setup();
		const [kept, gone, hidden] = await groupsAt(db, 'https://a.example', 'a', 3, 10);
		const stored = async () =>
			(
				await db.prepare('SELECT did FROM group_next_events ORDER BY did').all<{ did: string }>()
			).results?.map((row) => row.did);
		await storeNextEvents(db, NOW);
		expect(await stored()).toEqual([kept, gone, hidden]);
		const before = await totalChanges(db);
		await storeNextEvents(db, at(1));
		expect(await totalChanges(db)).toBe(before);
		// One group's only event removed, another's declaration taken down: their rows go.
		await run(db, 'DELETE FROM records_event WHERE did = ?', gone);
		await hide(db, hidden);
		await storeNextEvents(db, at(2));
		expect(await stored()).toEqual([kept]);
	});
});

describe("this site's own group host", () => {
	const HOME = 'https://groups.example';

	it('counts and places only the accounts it holds, of those that name it', async () => {
		const db = await setup();
		const real = await groupsAt(db, HOME, 'r', 3, 50);
		// Accounts whose DID documents name the host, each with an event sooner than any real group.
		const claims = await groupsAt(db, HOME, 'x', 30, 1);
		const elsewhere = await groupsAt(db, 'https://other.example', 'o', 2, 60);
		await storeNextEvents(db, NOW);
		const home = { origin: HOME, held: real };

		const page = await upcomingGroups(db, NOW, null, home);
		expect(page.groups.map((group) => group.did)).toEqual([...real, ...elsewhere]);
		expect(page.cursor).toBeNull();
		expect(await groupServers(db, NOW, undefined, home)).toEqual([
			{ server: HOME, groups: 3, upcoming: 3 },
			{ server: 'https://other.example', groups: 2, upcoming: 2 }
		]);
		// Without asking the host, they would have taken its places and its row.
		const unasked = await upcomingGroups(db, NOW);
		expect(unasked.groups.slice(0, UPCOMING_PER_SERVER)).toEqual(
			claims.slice(0, UPCOMING_PER_SERVER).map((did) => expect.objectContaining({ did }))
		);
	});

	it('takes as many accounts as the host may say it holds, in values the database accepts', async () => {
		const db = await setup();
		const real = await groupsAt(db, HOME, 'r', 2, 50);
		await groupsAt(db, HOME, 'x', 2, 1);
		await storeNextEvents(db, NOW);
		// 30,000 held accounts of the longest a DID is taken at, far past one bound value's 2 MB.
		const others = Array.from({ length: 30_000 }, (_, i) => `did:web:${'h'.repeat(480)}${i}`);
		const home = {
			origin: HOME,
			held: [...others.slice(0, 15_000), ...real, ...others.slice(15_000)]
		};
		const bound: unknown[] = [];
		const spy: Database = {
			...db,
			prepare: (sql: string) => {
				const statement = db.prepare(sql);
				return {
					...statement,
					bind: (...values: unknown[]) => {
						bound.push(...values);
						return statement.bind(...values);
					}
				} as ReturnType<Database['prepare']>;
			}
		};
		expect((await upcomingGroups(spy, NOW, null, home)).groups.map((group) => group.did)).toEqual(
			real
		);
		expect(await groupServers(spy, NOW, undefined, home)).toEqual([
			{ server: HOME, groups: 2, upcoming: 2 }
		]);
		const longest = Math.max(
			...bound.map((value) => (typeof value === 'string' ? value.length : 0))
		);
		expect(longest).toBeLessThanOrEqual(1_000_000);
	});

	it('shows none of the groups that name it while it has not said which it holds', async () => {
		const db = await setup();
		await groupsAt(db, HOME, 'r', 3, 1);
		const elsewhere = await groupsAt(db, 'https://other.example', 'o', 2, 60);
		await storeNextEvents(db, NOW);
		const home = { origin: HOME, held: [] };
		expect((await upcomingGroups(db, NOW, null, home)).groups.map((group) => group.did)).toEqual(
			elsewhere
		);
		expect(await groupServers(db, NOW, undefined, home)).toEqual([
			{ server: 'https://other.example', groups: 2, upcoming: 2 }
		]);
	});
});

describe('the servers with declared groups', () => {
	it('counts each server’s declared groups and those with an event coming, busiest first', async () => {
		const db = await setup();
		await groupsAt(db, 'https://busy.example', 'b', 3, 1);
		await declare(db, 'did:plc:quiet-b', { pds: 'https://busy.example/' });
		await declare(db, 'did:plc:quiet-c', { pds: 'https://many.example' });
		await declare(db, 'did:plc:quiet-d', { pds: 'https://many.example' });
		await declare(db, 'did:plc:quiet-e', { pds: 'https://many.example' });
		await groupsAt(db, 'https://few.example', 'f', 1, 1);
		await declare(db, 'did:plc:unresolved', { pds: null });
		await declare(db, 'did:plc:hidden', { pds: 'https://hidden.example' });
		await hide(db, 'did:plc:hidden');
		await storeNextEvents(db, NOW);
		expect(await groupServers(db, NOW)).toEqual([
			{ server: 'https://busy.example', groups: 4, upcoming: 3 },
			{ server: 'https://few.example', groups: 1, upcoming: 1 },
			{ server: 'https://many.example', groups: 3, upcoming: 0 }
		]);
	});
});

/** One page of rsvp.atmo.declaration.listDeclared, as contrail serves it. */
async function listDeclared(db: Database, query: Record<string, string> = {}, cursor?: string) {
	const served = servedConfig(true);
	const resolved = resolveConfig(served);
	const source = await served.collections.declaration.pipelineQueries!.listDeclared(
		db,
		new URLSearchParams(query),
		resolved
	);
	return queryRecords(db, resolved, {
		collection: 'declaration',
		source,
		limit: DECLARED_PAGE,
		cursor
	});
}

const dids = (page: { records: { did: string }[] }) => page.records.map((record) => record.did);

describe('rsvp.atmo.declaration.listDeclared', () => {
	it('limits public names to visible declarations across approved hosts and withdraws hidden ones', async () => {
		const db = await setup();
		const a = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
		const b = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb';
		const blocked = 'did:plc:cccccccccccccccccccccccc';
		const other = 'did:plc:dddddddddddddddddddddddd';
		await declare(db, a, { time: 5, handle: 'knitter.test' });
		await cacheProfile(db, a, { name: 'Stale label', description: null, handle: null });
		await declare(db, 'did:plc:eeeeeeeeeeeeeeeeeeeeeeee', { pds: 'https://preferred.example' });
		await declare(db, b, { pds: 'https://b.example', time: 10 });
		await declare(db, blocked, { pds: 'https://blocked.example' });
		await declare(db, other, { rkey: 'extra' });
		const settings = {
			GROUPS: env.GROUPS,
			GROUP_DIRECTORY: env.GROUP_DIRECTORY,
			GROUP_HOSTS_BLOCKED: env.GROUP_HOSTS_BLOCKED,
			GROUP_HOST_URL: env.GROUP_HOST_URL
		};
		const projection = await import('../groups/server/projection');
		const { refreshDirectory } = await import('../groups/server/directory');
		const refreshPublic = vi.fn();
		const unlistPublic = vi.fn();
		const listPublic = vi.fn(({ groups }: { groups: string[] }) => ({
			groups: groups.map((did) => ({ did, name: did === a ? 'Z Knit Club' : 'A Knit Club' }))
		}));
		const runtime = vi
			.spyOn(projection, 'directoryIndex')
			.mockReturnValue({ refreshPublic, unlistPublic, listPublic } as never);
		try {
			Object.assign(env, {
				GROUPS: 'false',
				GROUP_HOST_URL: undefined,
				GROUP_DIRECTORY: 'true',
				GROUP_HOSTS_BLOCKED: 'https://blocked.example'
			});
			await refreshDirectory(db);
			expect(runtime).not.toHaveBeenCalled();
			env.GROUPS = 'true';
			env.GROUP_HOST_URL = 'https://preferred.example';
			const before = Date.now();
			await refreshDirectory(db);
			expect(runtime).toHaveBeenCalledWith(['https://a.example', 'https://b.example']);
			expect(refreshPublic.mock.calls[0][0].groups.sort()).toEqual([a, b]);
			expect(refreshPublic.mock.calls[0][0].now).toBeGreaterThanOrEqual(before);
			expect(dids(await listDeclared(db, { q: 'KNIT CLUB' }))).toEqual([b, a]);
			expect(dids(await listDeclared(db, { q: 'Stale label' }))).toEqual([]);
			listPublic.mockImplementationOnce(() => {
				throw new Error('D1 unavailable');
			});
			expect(dids(await listDeclared(db, { q: 'knit' }))).toEqual([a]);
			await hide(db, b);
			expect(dids(await listDeclared(db, { q: 'knit' }))).toEqual([a]);
			await refreshDirectory(db);
			expect(unlistPublic).toHaveBeenCalledWith({ group: b });
			await run(db, 'DELETE FROM records_declaration WHERE did=?', a);
			await refreshDirectory(db);
			expect(unlistPublic).toHaveBeenCalledWith({ group: a });
		} finally {
			runtime.mockRestore();
			Object.assign(env, settings);
		}
	});
	it('names the groups list and event cards from the public directory, with how each lets people join', async () => {
		const db = await setup();
		const a = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
		const b = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb';
		const unlisted = 'did:plc:cccccccccccccccccccccccc';
		await declare(db, a);
		await declare(db, b, { pds: 'https://b.example' });
		await declare(db, unlisted);
		// A picture shows only while a group page's cached profile cites the same one.
		await cacheProfile(db, a, {
			name: 'Stale label',
			description: null,
			handle: null,
			avatar: { cid: 'bafkreia', type: 'image/png' }
		});
		await cacheProfile(db, unlisted, { name: 'Cached only', description: null, handle: null });
		const settings = {
			DB: env.DB,
			GROUPS: env.GROUPS,
			GROUP_DIRECTORY: env.GROUP_DIRECTORY,
			GROUP_HOST_URL: env.GROUP_HOST_URL
		};
		const projection = await import('../groups/server/projection');
		const { listedGroupNames, listGroups } = await import('../groups/server/groups-list');
		// `db` is set up already, so the app's own start of contrail has nothing to do.
		const contrail = await import('#lib/contrail/index.js');
		const init = vi.spyOn(contrail, 'ensureInit').mockResolvedValue(undefined as never);
		const listPublic = vi.fn(({ groups }: { groups: string[] }) => ({
			groups: groups
				.filter((did) => did !== unlisted)
				.map((did) =>
					did === a
						? {
								did,
								name: 'Knitters',
								description: 'Wool',
								avatar: { cid: 'bafkreia', mimeType: 'image/png', size: 1 },
								joinPolicy: 'approval'
							}
						: { did, name: 'Bakers', joinPolicy: null }
				)
		}));
		const runtime = vi.spyOn(projection, 'directoryIndex').mockReturnValue({ listPublic } as never);
		try {
			Object.assign(env, { DB: db, GROUPS: 'true', GROUP_HOST_URL: undefined });
			env.GROUP_DIRECTORY = 'true';
			expect((await listGroups({ query: 'knitters bakers wool' })).groups).toEqual([]);
			// With a picture and a description first, among groups with no event.
			expect((await listGroups()).groups).toEqual([
				{
					did: a,
					name: 'Knitters',
					description: 'Wool',
					avatar: `/groups/${a}/picture/bafkreia`,
					join: 'approval'
				},
				{ did: b, name: 'Bakers', description: null, avatar: null, join: null }
			]);
			expect((await listGroups({ query: 'wool' })).groups.map(({ did }) => did)).toEqual([a]);
			expect([...(await listedGroupNames([a, unlisted]))]).toEqual([[a, 'Knitters']]);
		} finally {
			runtime.mockRestore();
			init.mockRestore();
			Object.assign(env, settings);
		}
	});
	it("shows a person's linked groups with the directory's description and join rule, and a private one with neither, nor what was cached of it", async () => {
		const db = await setup();
		const listedGroup = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
		const unread = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb';
		// Private now: its host deleted its declaration, but a profile cached while it was public stays.
		const secret = 'did:plc:cccccccccccccccccccccccc';
		await declare(db, listedGroup, { handle: 'knit.example' });
		await declare(db, unread, { handle: 'unread.example' });
		await ensureGroupSchema(db);
		await run(
			db,
			'INSERT INTO identities (did, handle, pds, resolved_at) VALUES (?, ?, ?, 1)',
			secret,
			'secret.example',
			'https://a.example'
		);
		await cacheProfile(db, secret, {
			name: 'Old name',
			description: 'Old words',
			handle: null,
			avatar: { cid: 'bafkreis', type: 'image/png' }
		});
		const settings = {
			DB: env.DB,
			GROUPS: env.GROUPS,
			GROUP_DIRECTORY: env.GROUP_DIRECTORY,
			GROUP_HOST_URL: env.GROUP_HOST_URL
		};
		const projection = await import('../groups/server/projection');
		const signIn = await import('../groups/server/sign-in');
		const { browseLinked } = await import('../groups/server/browse');
		const contrail = await import('#lib/contrail/index.js');
		const init = vi.spyOn(contrail, 'ensureInit').mockResolvedValue(undefined as never);
		const links = vi.spyOn(signIn, 'linkedGroups').mockResolvedValue([listedGroup, unread, secret]);
		const listPublic = vi.fn(({ groups }: { groups: string[] }) => ({
			groups: groups
				.filter((did) => did === listedGroup)
				.map((did) => ({ did, name: 'Knitters', description: 'Wool', joinPolicy: 'open' }))
		}));
		const runtime = vi.spyOn(projection, 'directoryIndex').mockReturnValue({ listPublic } as never);
		try {
			Object.assign(env, { DB: db, GROUPS: 'true', GROUP_HOST_URL: undefined });
			env.GROUP_DIRECTORY = 'true';
			expect(await browseLinked('did:plc:alice')).toEqual([
				{
					did: listedGroup,
					name: 'Knitters',
					handle: 'knit.example',
					description: 'Wool',
					join: 'open'
				},
				{
					did: unread,
					name: 'unread.example',
					handle: 'unread.example',
					description: null,
					join: null
				},
				{
					did: secret,
					name: 'secret.example',
					handle: 'secret.example',
					description: null,
					join: null
				}
			]);
			// The directory was asked of the declared groups alone: never of the private one.
			expect(listPublic.mock.calls.flatMap(([{ groups }]) => groups)).not.toContain(secret);
			// With the directory off, the profiles group pages cached while public, as before.
			env.GROUP_DIRECTORY = undefined;
			expect((await browseLinked('did:plc:alice'))?.[2]).toEqual({
				did: secret,
				name: 'Old name',
				handle: 'secret.example',
				description: 'Old words',
				join: null,
				avatar: `/groups/${secret}/picture/bafkreis`
			});
		} finally {
			links.mockRestore();
			runtime.mockRestore();
			init.mockRestore();
			Object.assign(env, settings);
		}
	});
	it('withdraws nothing while the preferred host does not say what it holds', async () => {
		const db = await setup();
		const held = 'did:plc:eeeeeeeeeeeeeeeeeeeeeeee';
		await declare(db, held, { pds: 'https://preferred.example' });
		const settings = {
			GROUPS: env.GROUPS,
			GROUP_DIRECTORY: env.GROUP_DIRECTORY,
			GROUP_HOST_URL: env.GROUP_HOST_URL
		};
		const projection = await import('../groups/server/projection');
		const { refreshDirectory } = await import('../groups/server/directory');
		const { forgetHeldAtGroupHost } = await import('../groups/server/group');
		const refreshPublic = vi.fn();
		const unlistPublic = vi.fn();
		const runtime = vi
			.spyOn(projection, 'directoryIndex')
			.mockReturnValue({ refreshPublic, unlistPublic } as never);
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			Object.assign(env, {
				GROUPS: 'true',
				GROUP_DIRECTORY: 'true',
				GROUP_HOST_URL: 'https://preferred.example'
			});
			host.holds = [held];
			forgetHeldAtGroupHost();
			await refreshDirectory(db);
			expect(refreshPublic.mock.calls[0][0].groups).toEqual([held]);
			host.down = true;
			forgetHeldAtGroupHost();
			await refreshDirectory(db);
			expect(unlistPublic).not.toHaveBeenCalled();
			expect(warn).toHaveBeenCalledWith(expect.stringContaining('no directory withdrawals'));
			// Once the host answers again and no longer holds it, it is withdrawn.
			host.down = false;
			host.holds = [];
			forgetHeldAtGroupHost();
			await refreshDirectory(db);
			expect(unlistPublic).toHaveBeenCalledWith({ group: held });
		} finally {
			host.down = false;
			host.holds = [];
			forgetHeldAtGroupHost();
			runtime.mockRestore();
			warn.mockRestore();
			Object.assign(env, settings);
		}
	});
	it('lists only the declaration at rkey self, so an account counts once, newest first', async () => {
		const db = await setup();
		await declare(db, 'did:plc:old', { time: 100 });
		await declare(db, 'did:plc:flood', { time: 200 });
		await declare(db, 'did:plc:flood', { time: 300, rkey: 'extra' });
		await declare(db, 'did:plc:other', { time: 500, rkey: 'not-self' });
		expect(dids(await listDeclared(db))).toEqual(['did:plc:flood', 'did:plc:old']);
	});

	it(`lists every group at one server, ${DECLARED_PAGE} a page, with or without an event coming`, async () => {
		const db = await setup();
		for (let i = 0; i < 60; i++) {
			await declare(db, `did:plc:f${String(i).padStart(3, '0')}`, {
				pds: 'https://flood.example',
				time: 1000 - i
			});
		}
		await declare(db, 'did:plc:elsewhere', { pds: 'https://small.example', time: 5000 });
		const first = await listDeclared(db, { server: 'https://flood.example' });
		expect(first.records).toHaveLength(DECLARED_PAGE);
		const second = await listDeclared(db, { server: 'https://flood.example' }, first.cursor);
		expect(dids(second)).toHaveLength(10);
		expect(second.cursor).toBeUndefined();
		expect(new Set([...dids(first), ...dids(second)]).has('did:plc:elsewhere')).toBe(false);
		// Only an exact origin names a server.
		const loose = await listDeclared(db, { server: 'https://flood.example/' });
		expect(dids(loose)).toContain('did:plc:elsewhere');
	});

	it("lists one server's groups without reading every account contrail knows", async () => {
		const db = await setup();
		await declare(db, 'did:plc:a', { pds: 'https://a.example' });
		const { spy, plans } = planned(db);
		expect(dids(await listDeclared(spy, { server: 'https://a.example' }))).toEqual(['did:plc:a']);
		const steps = plans.flat();
		expect(steps.filter((step) => /^SCAN i\b/.test(step))).toEqual([]);
		expect(steps.some((step) => /^SEARCH i (EXISTS )?USING .*\(did=\?\)/.test(step))).toBe(true);
	});

	it("lists this site's group host's own groups in full pages, only those it holds", async () => {
		const HOME = 'https://groups.example';
		const db = await setup();
		const held: string[] = [];
		for (let i = 0; i < 60; i++) {
			const did = `did:plc:h${String(i).padStart(3, '0')}`;
			await declare(db, did, { pds: HOME, time: 1000 - 2 * i });
			held.push(did);
			// An account whose DID document names the host, which the host does not hold.
			await declare(db, `did:plc:x${String(i).padStart(3, '0')}`, { pds: HOME, time: 999 - 2 * i });
		}
		host.holds = held;
		Object.assign(env, { GROUP_HOST_URL: `${HOME}/` });
		try {
			const first = await listDeclared(db, { server: HOME });
			expect(dids(first)).toEqual(held.slice(0, DECLARED_PAGE));
			const second = await listDeclared(db, { server: HOME }, first.cursor);
			expect(dids(second)).toEqual(held.slice(DECLARED_PAGE));
			expect(second.cursor).toBeUndefined();
		} finally {
			Reflect.deleteProperty(env, 'GROUP_HOST_URL');
		}
	});

	it('finds groups by handle or by cached name, in any case, at one server or all', async () => {
		const db = await setup();
		await declare(db, 'did:plc:knit', { handle: 'knitters.groups.example', time: 3 });
		await declare(db, 'did:plc:named', { handle: 'g1.groups.example', time: 2 });
		await cacheProfile(db, 'did:plc:named', {
			name: 'Night Knit',
			description: null,
			handle: null
		});
		await declare(db, 'did:plc:far', {
			pds: 'https://far.example',
			handle: 'knit.far.example',
			time: 1
		});
		await declare(db, 'did:plc:other', { handle: 'riders.groups.example' });
		await declare(db, 'did:plc:invalid', { handle: 'handle.invalid' });

		expect(dids(await listDeclared(db, { q: 'KNIT' }))).toEqual([
			'did:plc:knit',
			'did:plc:named',
			'did:plc:far'
		]);
		expect(dids(await listDeclared(db, { q: '@night' }))).toEqual(['did:plc:named']);
		expect(dids(await listDeclared(db, { q: 'knit', server: 'https://a.example' }))).toEqual([
			'did:plc:knit',
			'did:plc:named'
		]);
		expect(dids(await listDeclared(db, { q: 'invalid' }))).toEqual([]);
		// LIKE's wildcards are only themselves.
		expect(dids(await listDeclared(db, { q: '%' }))).toEqual([]);
		expect(dids(await listDeclared(db, { q: 'g_.groups' }))).toEqual([]);
	});

	it('finds a group by a handle as long as a full address, which a LIKE pattern cannot hold on D1', async () => {
		const db = await setup();
		const handle = 'a-group-with-a-rather-long-name.groups.example.com';
		expect(handle.length).toBeGreaterThan(48);
		await declare(db, 'did:plc:long', { handle });
		await declare(db, 'did:plc:short', { handle: 'a-group.groups.example.com' });
		// D1 refuses a LIKE pattern over 50 bytes; the local database has no such limit, so the same
		// refusal is made here for any statement with a LIKE that binds a value that long.
		const limited = {
			prepare: (sql: string) => {
				const statement = db.prepare(sql);
				return new Proxy(statement, {
					get: (target, key, receiver) =>
						key === 'bind'
							? (...values: unknown[]) => {
									const long = values.some((v) => typeof v === 'string' && v.length > 50);
									if (long && /\bLIKE\b/.test(sql))
										throw new Error('LIKE or GLOB pattern too complex');
									return target.bind(...values);
								}
							: Reflect.get(target, key, receiver)
				});
			}
		} as unknown as Database;
		expect(dids(await listDeclared(limited, { q: handle }))).toEqual(['did:plc:long']);
		expect(dids(await listDeclared(limited, { q: `@${handle.toUpperCase()}` }))).toEqual([
			'did:plc:long'
		]);
		expect(dids(await listDeclared(limited, { q: `${handle}-more` }))).toEqual([]);
		expect(dids(await listDeclared(limited, { q: 'a-group' }))).toEqual([
			'did:plc:long',
			'did:plc:short'
		]);
	});

	it('finds no group that is hidden or not declared, whatever its cached name', async () => {
		const db = await setup();
		await declare(db, 'did:plc:hidden', { handle: 'knit-hidden.example' });
		await hide(db, 'did:plc:hidden');
		// A cached profile of a group whose declaration is gone: unlisted, or private now.
		await cacheProfile(db, 'did:plc:unlisted', {
			name: 'Knitters',
			description: null,
			handle: null
		});
		await run(
			db,
			"INSERT INTO identities (did, handle, pds, resolved_at) VALUES ('did:plc:unlisted', 'knit.example', 'https://a.example', 1)"
		);
		expect(dids(await listDeclared(db, { q: 'knit' }))).toEqual([]);
	});
});

describe('what a list shows of a group', () => {
	it('names it by its cached profile, with the handle and server contrail holds, or the cached handle', async () => {
		const db = await setup();
		await declare(db, 'did:plc:a', { handle: 'a.example' });
		await cacheProfile(db, 'did:plc:a', {
			name: 'A',
			description: 'About A',
			handle: 'old.example'
		});
		await declare(db, 'did:plc:invalid', { handle: 'handle.invalid' });
		await cacheProfile(db, 'did:plc:invalid', {
			name: 'I',
			description: null,
			handle: 'i.example'
		});
		// Not resolved by contrail yet, so its server is not known.
		await declare(db, 'did:plc:bare', { handle: null, pds: null });
		const AT = 'https://a.example';
		expect(await groupLabels(db, ['did:plc:a', 'did:plc:invalid', 'did:plc:bare'])).toEqual(
			new Map([
				['did:plc:a', { handle: 'a.example', name: 'A', description: 'About A', pds: AT }],
				['did:plc:invalid', { handle: 'i.example', name: 'I', description: null, pds: AT }],
				['did:plc:bare', { handle: null, name: null, description: null, pds: null }]
			])
		);
	});

	it('keeps a cached profile, writes nothing for the same one again, and removes it', async () => {
		const db = await setup();
		const knitters = { name: 'Knitters', description: 'Yarn', handle: 'knit.example' };
		await cacheProfile(db, 'did:plc:g', knitters, CHECKED);
		const written = await totalChanges(db);
		await cacheProfile(db, 'did:plc:g', { ...knitters }, CHECKED);
		expect(await totalChanges(db)).toBe(written);
		await cacheProfile(db, 'did:plc:g', { ...knitters, name: 'Purl' }, CHECKED);
		expect((await cachedProfiles(db, ['did:plc:g', 'did:plc:none'])).get('did:plc:g')).toEqual({
			...knitters,
			name: 'Purl',
			checkedAt: CHECKED
		});
		await cacheProfile(db, 'did:plc:g', null);
		expect(await cachedProfiles(db, ['did:plc:g'])).toEqual(new Map());
	});

	it('keeps when a profile was read, and writes the same one again once that is half PROFILE_FRESH_MS old', async () => {
		const db = await setup();
		const knitters = { name: 'Knitters', description: null, handle: null };
		const checkedAt = async () =>
			(await cachedProfiles(db, ['did:plc:g'])).get('did:plc:g')?.checkedAt;
		await cacheProfile(db, 'did:plc:g', knitters, CHECKED);
		const half = CHECKED + PROFILE_FRESH_MS / 2;
		await cacheProfile(db, 'did:plc:g', knitters, half - 1);
		expect(await checkedAt()).toBe(CHECKED);
		await cacheProfile(db, 'did:plc:g', knitters, half);
		expect(await checkedAt()).toBe(half);
	});

	it("keeps a cached profile's website", async () => {
		const db = createSqliteDatabase(':memory:');
		await new Contrail(servedConfig(true)).init(db);
		await ensureGroupSchema(db);
		const knitters = { name: 'Knitters', description: null, handle: null };
		await cacheProfile(db, 'did:plc:g', { ...knitters, website: 'https://knit.example/' }, CHECKED);
		expect((await cachedProfiles(db, ['did:plc:g'])).get('did:plc:g')).toEqual({
			...knitters,
			website: 'https://knit.example/',
			checkedAt: CHECKED
		});
		// Its website taken away is a change too.
		await cacheProfile(db, 'did:plc:g', knitters, CHECKED);
		expect((await cachedProfiles(db, ['did:plc:g'])).get('did:plc:g')).toEqual({
			...knitters,
			checkedAt: CHECKED
		});
	});

	it("keeps a cached profile's picture, and gives the lists its CID", async () => {
		const db = createSqliteDatabase(':memory:');
		await new Contrail(servedConfig(true)).init(db);
		await ensureGroupSchema(db);
		const cid = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
		const avatar = { cid, type: 'image/webp' };
		const knitters = { name: 'Knitters', description: null, handle: null };
		await cacheProfile(db, 'did:plc:g', { ...knitters, avatar }, CHECKED);
		expect((await cachedProfiles(db, ['did:plc:g'])).get('did:plc:g')).toEqual({
			...knitters,
			avatar,
			checkedAt: CHECKED
		});
		await declare(db, 'did:plc:g');
		await event(db, 'did:plc:g', 'one', at(5));
		await storeNextEvents(db, NOW);
		expect((await groupLabels(db, ['did:plc:g'])).get('did:plc:g')?.avatar).toBe(cid);
		expect((await upcomingGroups(db, NOW)).groups[0]).toMatchObject({
			name: 'Knitters',
			avatar: cid
		});

		// Its picture taken away is a change too.
		await cacheProfile(db, 'did:plc:g', knitters, CHECKED);
		expect((await cachedProfiles(db, ['did:plc:g'])).get('did:plc:g')).toEqual({
			...knitters,
			checkedAt: CHECKED
		});
	});
});
