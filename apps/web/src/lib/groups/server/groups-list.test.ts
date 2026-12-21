// The groups list against contrail's own tables and the cached profiles, in a real database. The
// names come from readGroupLabels, here as with GROUP_DIRECTORY off (the profiles group pages
// cache), with a join rule where a test gives one, as the public directory does with it on.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { Contrail, type Database } from '@atmo-dev/contrail';
import { createSqliteDatabase } from '@atmo-dev/contrail/sqlite';
import { servedConfig } from '../../contrail.config';

vi.mock('#lib/contrail/index.js', () => ({ ensureInit: vi.fn(async () => {}) }));
const joins = vi.hoisted(() => new Map<string, string | null>());
/** This site's own group host and the accounts it holds; none unless a test sets one. */
const site = vi.hoisted(() => ({ home: null as { origin: string; held: string[] } | null }));
vi.mock('./group', async () => {
	const { groupLabels } = await import('./declared');
	const { env } = await import('cloudflare:workers');
	return {
		home: async () => site.home,
		readGroupLabels: async (dids: string[]) => {
			const labels = await groupLabels(env.DB, dids);
			for (const [did, label] of labels)
				if (joins.has(did)) label.join = joins.get(did) as 'open' | null;
			return labels;
		}
	};
});
/** A group host this site does not ask. */
const BLOCKED = 'https://blocked.example';
vi.mock('./groups', () => ({
	groups: () => ({ allowedOrigin: (origin: string) => (origin === BLOCKED ? null : origin) })
}));

import { cacheProfile, ensureGroupSchema } from './declared';
import { GROUPS_PAGE, listedGroupNames, listGroups } from './groups-list';

const START = Date.parse('2030-06-01T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
let db: Database;
let run = 0;

beforeEach(async () => {
	// Each test is a new minute or more, so what one lists is not what the last left kept.
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(START + run++ * 10 * 60 * 1000);
	db = createSqliteDatabase(':memory:');
	await new Contrail(servedConfig(true)).init(db);
	await ensureGroupSchema(db);
	joins.clear();
	site.home = null;
	Object.assign(env, { DB: db });
});
afterEach(() => {
	vi.useRealTimers();
});

const did = (name: string) => `did:plc:${name}`;

interface Group {
	name?: string;
	description?: string | null;
	avatar?: string | null;
	join?: string | null;
	declared?: boolean;
	/** Its server; a group host the site asks unless told. */
	host?: string;
}

/** A group with a declaration, an identity at its group host and a cached profile, named for its
 *  DID unless told; null for no profile. */
async function group(
	id: string,
	{ name = id, ...more }: Omit<Group, 'name'> & { name?: string | null } = {}
) {
	if (more.declared !== false) {
		await db
			.prepare(
				`INSERT INTO records_declaration (uri, did, rkey, cid, record, time_us, indexed_at)
				VALUES (?, ?, 'self', 'cid', '{}', 1, 1)`
			)
			.bind(`at://${did(id)}/x/self`, did(id))
			.run();
	}
	await db
		.prepare(`INSERT INTO identities (did, handle, pds, resolved_at) VALUES (?, NULL, ?, 1)`)
		.bind(did(id), more.host ?? 'https://host.example')
		.run();
	if (name === null) return;
	await cacheProfile(db, did(id), {
		name,
		description: more.description ?? null,
		handle: null,
		...(more.avatar ? { avatar: { cid: more.avatar, type: 'image/png' } } : {})
	});
	if (more.join !== undefined) joins.set(did(id), more.join);
}

let eventNo = 0;
async function event(
	id: string,
	days: number,
	extra: Record<string, unknown> = {},
	title = `Event ${eventNo}`
) {
	const startsAt = new Date(Date.now() + days * DAY).toISOString();
	await db
		.prepare(
			`INSERT INTO records_event (uri, did, rkey, cid, record, time_us, indexed_at)
			VALUES (?, ?, ?, 'cid', ?, 1, 1)`
		)
		.bind(
			`at://${did(id)}/community.lexicon.calendar.event/e${eventNo}`,
			did(id),
			`e${eventNo++}`,
			JSON.stringify({ name: title, startsAt, ...extra })
		)
		.run();
	return startsAt;
}

/** Hides a subject as moderation does: an account by its DID, a record by its URI. */
const hide = (subject: string, kind = 'takedown') =>
	db
		.prepare(`INSERT INTO moderation_hidden (subject, kind, cid) VALUES (?, ?, '')`)
		.bind(subject, kind)
		.run();

const names = async (options: Parameters<typeof listGroups>[0] = {}) =>
	(await listGroups(options)).groups.map((entry) => entry.name);

describe('listGroups', () => {
	it('lists the groups with a cached profile and a visible declaration, by name', async () => {
		await group('b', { name: 'banjo club' });
		await group('a', { name: 'Archers' });
		await group('c', { name: 'Chess' });
		await group('hidden', { name: 'Hidden', declared: false });
		expect(await names()).toEqual(['Archers', 'banjo club', 'Chess']);
	});

	it('leaves out a group with no name, and one at a group host this site does not ask', async () => {
		await group('a', { name: 'Archers' });
		await group('nameless', { name: null });
		await group('blocked', { name: 'Blocked', host: BLOCKED });
		await group('nowhere', { name: 'Nowhere', host: '' });
		expect(await names()).toEqual(['Archers']);
	});

	it('says how each group lets people join, as the directory says, and its picture and description', async () => {
		await group('a', { name: 'A', join: 'approval', avatar: 'bafkreia', description: 'About A' });
		await group('b', { name: 'B' });
		await group('c', { name: 'C', join: 'something-new' });
		expect((await listGroups()).groups).toEqual([
			{
				did: did('a'),
				name: 'A',
				description: 'About A',
				avatar: `/groups/${did('a')}/picture/bafkreia`,
				join: 'approval'
			},
			{ did: did('b'), name: 'B', description: null, avatar: null, join: null },
			{ did: did('c'), name: 'C', description: null, avatar: null, join: null }
		]);
	});

	it('puts groups with an event coming first, the soonest first, then those with a past event, the latest first, then the rest', async () => {
		for (const id of ['quiet', 'old', 'older', 'soon', 'later']) await group(id);
		await event('later', 9);
		await event('soon', 2);
		await event('soon', 5);
		await event('old', -3);
		await event('older', -30);
		await event('older', -40);
		expect(await names()).toEqual(['soon', 'later', 'old', 'older', 'quiet']);
	});

	it("shows a group's next event when it has one coming, else its latest, with the title", async () => {
		await group('a');
		await group('b');
		const next = await event('a', 4, {}, 'Soon');
		await event('a', 40, {}, 'Far');
		await event('a', -4, {}, 'Gone');
		const last = await event('b', -2, {}, 'Latest');
		await event('b', -20, {}, 'Earlier');
		const [a, b] = (await listGroups()).groups;
		expect(a.next).toEqual({ title: 'Soon', startsAt: next });
		expect(a.last).toBeUndefined();
		expect(b.last).toEqual({ title: 'Latest', startsAt: last });
		expect(b.next).toBeUndefined();
	});

	it('counts only public events: not hidden from discovery, not a part of a conference', async () => {
		await group('a');
		await group('b');
		await group('c');
		await event('a', 1, { preferences: { showInDiscovery: false } });
		await event('b', 1, { additionalData: { parentEvent: { uri: 'at://x/y/z' } } });
		await event('c', 3);
		expect(await names()).toEqual(['c', 'a', 'b']);
		expect((await listGroups()).groups.slice(1).every((entry) => !entry.next)).toBe(true);
	});

	it('leaves out a group whose account or declaration moderation hides, and an event it hides', async () => {
		await group('shown', { name: 'Shown' });
		await group('account', { name: 'Account hidden' });
		await group('declaration', { name: 'Declaration hidden' });
		await event('shown', 1, {}, 'Hidden talk');
		await event('shown', 5, {}, 'Open talk');
		await event('account', 1);
		await hide(did('account'));
		await hide(`at://${did('declaration')}/x/self`);
		const talk = await db
			.prepare(`SELECT uri FROM records_event WHERE json_extract(record, '$.name') = 'Hidden talk'`)
			.first<{ uri: string }>();
		await hide(talk!.uri);
		const { groups } = await listGroups();
		expect(groups.map((entry) => entry.name)).toEqual(['Shown']);
		expect(groups[0].next?.title).toBe('Open talk');
		expect(await names({ query: 'hidden' })).toEqual([]);
	});

	it('does not count an event written by an account that is no group in the list', async () => {
		await group('a');
		await event('someone', 1);
		expect(await names()).toEqual(['a']);
	});

	it('puts those with a picture and a description first among groups with no event, each by name', async () => {
		await group('plain', { name: 'Zed' });
		await group('onlypic', { name: 'Ann', avatar: 'bafkreia' });
		await group('onlytext', { name: 'Bea', description: 'text' });
		await group('both', { name: 'Yan', avatar: 'bafkreib', description: 'text' });
		await group('active', { name: 'Zzz' });
		await event('active', 2);
		expect(await names()).toEqual(['Zzz', 'Yan', 'Ann', 'Bea', 'Zed']);
	});

	it('searches names and descriptions for every word, whatever the case, and treats % _ and quotes as text', async () => {
		await group('a', { name: 'Knitting circle', description: 'Wool and needles' });
		await group('b', { name: 'Chess', description: 'we also KNIT sometimes' });
		await group('c', { name: '100% Wool_club' });
		await group('d', { name: "O'Brien" });
		expect(await names({ query: 'knit' })).toEqual(['Chess', 'Knitting circle']);
		expect(await names({ query: 'KNIT wool' })).toEqual(['Knitting circle']);
		expect(await names({ query: '%' })).toEqual(['100% Wool_club']);
		expect(await names({ query: '_club' })).toEqual(['100% Wool_club']);
		expect(await names({ query: "o'brien" })).toEqual(["O'Brien"]);
		expect(await names({ query: 'nothing here' })).toEqual([]);
		expect(await names({ query: '   ' })).toHaveLength(4);
	});

	it('searches handles too, but not one that is invalid', async () => {
		await group('a', { name: 'Knitters' });
		await group('b', { name: 'Chess' });
		const handle = (id: string, value: string) =>
			db.prepare(`UPDATE identities SET handle = ? WHERE did = ?`).bind(value, did(id)).run();
		await handle('a', 'purl.example.com');
		await handle('b', 'handle.invalid');
		expect(await names({ query: 'Purl.Example' })).toEqual(['Knitters']);
		expect(await names({ query: 'knit example' })).toEqual(['Knitters']);
		expect(await names({ query: 'invalid' })).toEqual([]);
	});

	it('finds a name with letters past ASCII as it is written: only ASCII letters match in any case, as SQLite cases only those', async () => {
		await group('a', { name: 'Über Berlin', description: 'Café Ölmühle' });
		await group('b', { name: 'Uber drivers' });
		expect(await names({ query: 'Über' })).toEqual(['Über Berlin']);
		expect(await names({ query: 'über' })).toEqual([]);
		expect(await names({ query: 'BERLIN café' })).toEqual(['Über Berlin']);
		expect(await names({ query: 'ölmühle' })).toEqual([]);
		expect(await names({ query: 'Ölmühle' })).toEqual(['Über Berlin']);
	});

	it('reads no more than eight words, or two hundred characters, of a search', async () => {
		await group('a', { name: 'one two three four five six seven eight' });
		expect(await names({ query: 'one two three four five six seven eight nine' })).toEqual([
			'one two three four five six seven eight'
		]);
		await group('b', { name: 'b' });
		expect(await names({ query: `b ${' '.repeat(300)}nomatch` })).toEqual(['b']);
	});

	it('pages with a cursor that is a place in the list, to the end, and ignores a cursor that is not one', async () => {
		const total = GROUPS_PAGE * 2 + 5;
		for (let n = 0; n < total; n++) await group(`g${String(n).padStart(3, '0')}`);
		const first = await listGroups();
		expect(first.groups).toHaveLength(GROUPS_PAGE);
		expect(first.cursor).toBe(String(GROUPS_PAGE));
		const second = await listGroups({ cursor: first.cursor });
		const third = await listGroups({ cursor: second.cursor });
		expect(third.groups).toHaveLength(5);
		expect(third.cursor).toBeNull();
		const seen = [...first.groups, ...second.groups, ...third.groups].map((entry) => entry.did);
		expect(new Set(seen).size).toBe(total);
		const same = await listGroups({ cursor: 'drop table' });
		expect(same.groups.map((entry) => entry.did)).toEqual(first.groups.map((entry) => entry.did));
	});

	it('takes a cursor only at the start of a page, and no deeper than the list goes', async () => {
		for (let n = 0; n < GROUPS_PAGE + 2; n++) await group(`g${String(n).padStart(2, '0')}`);
		const first = (await listGroups()).groups.map((entry) => entry.did);
		for (const cursor of ['5', '25', '999999', '0024000', '-1']) {
			expect((await listGroups({ cursor })).groups.map((entry) => entry.did)).toEqual(first);
		}
		expect((await listGroups({ cursor: String(GROUPS_PAGE) })).groups).toHaveLength(2);
	});

	it('counts an event under way as the one that is on now, not as a past one', async () => {
		await group('now');
		await group('soon');
		await group('past');
		const hour = 60 * 60 * 1000;
		await event(
			'now',
			-hour / DAY,
			{ endsAt: new Date(Date.now() + hour).toISOString() },
			'Under way'
		);
		await event('soon', 3);
		await event('past', -5, { endsAt: new Date(Date.now() - 4 * DAY).toISOString() });
		const [first, second, third] = (await listGroups()).groups;
		expect([first.name, second.name, third.name]).toEqual(['now', 'soon', 'past']);
		expect(first.next).toMatchObject({ title: 'Under way', onNow: true });
		expect(second.next?.onNow).toBeUndefined();
		expect(third.last).toBeDefined();
	});

	it('puts a group whose only event has been on for over a day after those with one coming, the one ending first first', async () => {
		await group('season');
		await group('festival');
		await group('soon');
		await group('later');
		await group('past');
		await event(
			'season',
			-400,
			{ endsAt: new Date(Date.now() + 700 * DAY).toISOString() },
			'Season'
		);
		await event('festival', -3, { endsAt: new Date(Date.now() + 2 * DAY).toISOString() });
		await event('soon', 1);
		await event('later', 30);
		await event('past', -1);
		expect(await names()).toEqual(['soon', 'later', 'festival', 'season', 'past']);
		const season = (await listGroups()).groups.find((entry) => entry.name === 'season');
		expect(season?.next).toMatchObject({ title: 'Season', onNow: true });
	});

	it("shows a group's event coming before its long event under way", async () => {
		await group('a');
		await event('a', -60, { endsAt: new Date(Date.now() + 60 * DAY).toISOString() }, 'Exhibition');
		await event('a', 2, {}, 'Talk');
		expect((await listGroups()).groups[0].next).toEqual({
			title: 'Talk',
			startsAt: expect.any(String)
		});
	});

	it('looks at the events of the groups a search found, not those of every group', async () => {
		await group('a', { name: 'Knitters' });
		await group('b', { name: 'Chess' });
		await event('a', 2, {}, 'Purl');
		await event('b', 1, {}, 'Rook');
		const found = (await listGroups({ query: 'knit' })).groups;
		expect(found.map((entry) => entry.name)).toEqual(['Knitters']);
		expect(found[0].next?.title).toBe('Purl');
	});

	it("lists one group host's groups alone, with the same search, order and pages", async () => {
		const OTHER = 'https://other.example';
		await group('quiet', { name: 'Quiet knitters' });
		await group('active', { name: 'Chess', description: 'we knit too' });
		await group('nameless', { name: null });
		await group('elsewhere', { name: 'Elsewhere knitters', host: OTHER });
		await event('active', 2);
		await event('elsewhere', 1);
		const at = (host: string, query: string | null = null) => names({ host, query });
		// By activity, as the whole list is, and no unnamed group by its handle.
		expect(await at('https://host.example')).toEqual(['Chess', 'Quiet knitters']);
		expect(await at('https://host.example', 'KNIT')).toEqual(['Chess', 'Quiet knitters']);
		expect(await at('https://host.example', 'quiet knit')).toEqual(['Quiet knitters']);
		expect(await at(OTHER)).toEqual(['Elsewhere knitters']);
		expect(await at(OTHER, 'chess')).toEqual([]);
		expect(await names()).toEqual(['Elsewhere knitters', 'Chess', 'Quiet knitters']);

		for (let n = 0; n < GROUPS_PAGE + 1; n++) await group(`o${n}`, { host: OTHER });
		vi.setSystemTime(Date.now() + 61_000);
		const first = await listGroups({ host: OTHER });
		expect(first.groups).toHaveLength(GROUPS_PAGE);
		expect(first.cursor).toBe(String(GROUPS_PAGE));
		const second = await listGroups({ host: OTHER, cursor: first.cursor });
		expect(second.groups).toHaveLength(2);
		expect(second.cursor).toBeNull();
	});

	it('lists nothing for a group host this site does not ask, one with no groups, or one that is no origin', async () => {
		await group('a', { name: 'Archers' });
		await group('blocked', { name: 'Blocked', host: BLOCKED });
		expect(await names({ host: BLOCKED })).toEqual([]);
		expect(await names({ host: 'https://empty.example' })).toEqual([]);
		for (const host of ['host.example', 'https://host.example/', 'ftp://host.example']) {
			expect(await listGroups({ host })).toEqual({ groups: [], cursor: null });
		}
	});

	it("lists only the accounts this site's own group host says it holds, on that host's list too", async () => {
		await group('held', { name: 'Held' });
		await group('claims', { name: 'Claims the host' });
		site.home = { origin: 'https://host.example', held: [did('held')] };
		expect(await names({ host: 'https://host.example' })).toEqual(['Held']);
	});

	it('fits a page exactly without offering another', async () => {
		for (let n = 0; n < GROUPS_PAGE; n++) await group(`g${n}`);
		expect((await listGroups()).cursor).toBeNull();
	});

	it('keeps a page a minute, and reads again after', async () => {
		await group('a');
		expect(await names()).toEqual(['a']);
		await group('b');
		expect(await names()).toEqual(['a']);
		vi.setSystemTime(Date.now() + 61_000);
		expect(await names()).toEqual(['a', 'b']);
	});

	it('does not keep a failure', async () => {
		await group('a');
		const prepare = vi.spyOn(db, 'prepare').mockImplementationOnce(() => {
			throw new Error('D1 down');
		});
		await expect(listGroups()).rejects.toThrow('D1 down');
		prepare.mockRestore();
		expect(await names()).toEqual(['a']);
	});

	it('is empty, not a failure, with no group at all', async () => {
		expect(await listGroups()).toEqual({ groups: [], cursor: null });
	});
});

describe('listedGroupNames', () => {
	it('names the groups among the accounts, once each, and leaves out the rest', async () => {
		await group('a', { name: 'Alpha', join: 'open' });
		await group('hidden', { name: 'Hidden', declared: false });
		const found = await listedGroupNames([did('a'), did('a'), did('hidden'), did('person')]);
		expect([...found]).toEqual([[did('a'), 'Alpha']]);
	});

	it('names no group whose account or declaration moderation hides', async () => {
		await group('shown', { name: 'Shown' });
		await group('account', { name: 'Account hidden' });
		await group('declaration', { name: 'Declaration hidden' });
		await hide(did('account'));
		await hide(`at://${did('declaration')}/x/self`);
		const found = await listedGroupNames([did('shown'), did('account'), did('declaration')]);
		expect([...found]).toEqual([[did('shown'), 'Shown']]);
	});

	it('looks at no more than a hundred accounts', async () => {
		for (let n = 0; n < 101; n++) await group(`g${n}`);
		const found = await listedGroupNames(Array.from({ length: 101 }, (_, n) => did(`g${n}`)));
		expect(found.size).toBe(100);
	});

	it('asks nothing for no accounts, and is empty, with a warning that says no more than the kind, when the database fails', async () => {
		const prepare = vi.spyOn(db, 'prepare');
		expect((await listedGroupNames([])).size).toBe(0);
		expect(prepare).not.toHaveBeenCalled();
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		prepare.mockImplementation(() => {
			throw new Error('D1 down at://did:plc:secret');
		});
		expect((await listedGroupNames([did('a')])).size).toBe(0);
		expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
	});
});
