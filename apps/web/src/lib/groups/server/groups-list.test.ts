// The groups list against contrail's own tables and the cached profiles, in a real database, over a
// stand-in for Contrail's public directory: listPublic as Contrail answers it, by name, each word
// of a search in the name or description, a cursor of its own, and only the hosts it was opened
// with.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { Contrail, type Database } from '@atmo-dev/contrail';
import { createSqliteDatabase } from '@atmo-dev/contrail/sqlite';
import { servedConfig } from '../../contrail.config';

interface Listed {
	did: string;
	name: string;
	description?: string;
	avatar?: { cid: string; mimeType: string; size: number };
	joinPolicy: string | null;
}

const site = vi.hoisted(() => ({
	/** This site's own group host and the accounts it holds; none unless a test sets one. */
	home: null as { origin: string; held: string[] } | null,
	directory: true,
	/** What Contrail's directory lists, and each one's host. */
	listed: [] as Listed[],
	hosts: new Map<string, string>()
}));
const contrail = vi.hoisted(() => ({
	directoryIndex: vi.fn(),
	listPublic: vi.fn()
}));

vi.mock('#lib/contrail/index.js', () => ({ ensureInit: vi.fn(async () => {}) }));
vi.mock('./enabled', () => ({
	directoryEnabled: () => site.directory,
	groupsEnabled: () => true
}));
vi.mock('./group', () => ({
	home: async () => site.home,
	groupHostOrigin: () => site.home?.origin ?? null,
	heldAtGroupHost: async () => site.home?.held ?? null
}));
vi.mock('./projection', () => ({ directoryIndex: contrail.directoryIndex }));
/** A group host this site does not ask. */
const BLOCKED = 'https://blocked.example';
vi.mock('./groups', () => ({
	groups: () => ({ allowedOrigin: (origin: string) => (origin === BLOCKED ? null : origin) })
}));

import { cacheProfile, ensureGroupSchema } from './declared';
import { GROUPS_PAGE, listedGroupNames, listGroups } from './groups-list';

/** listPublic as Contrail's directory answers it, for the hosts it was opened with. */
function directoryAt(hosts: string[]) {
	return {
		listPublic: (input: { query?: string; limit?: number; cursor?: string; groups?: string[] }) => {
			contrail.listPublic(input);
			const words = (input.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
			const key = (entry: Listed) => [entry.name.toLowerCase(), entry.did].join('\n');
			let after: string | null = null;
			if (input.cursor !== undefined) {
				if (!input.cursor.startsWith('c:')) throw new TypeError('invalid directory cursor');
				after = input.cursor.slice(2);
			}
			const found = site.listed
				.filter(
					(entry) =>
						hosts.includes(site.hosts.get(entry.did)!) &&
						(!input.groups || input.groups.includes(entry.did)) &&
						words.every((word) =>
							`${entry.name}\n${entry.description ?? ''}`.toLowerCase().includes(word)
						) &&
						(after === null || key(entry) > after)
				)
				.sort((a, b) => (key(a) < key(b) ? -1 : 1));
			const limit = input.limit ?? (input.groups ? input.groups.length : 20);
			const page = found.slice(0, limit);
			return Promise.resolve({
				groups: page.map((group) => ({ ...group, space: 'at://x', checkedAt: 1 })),
				...(found.length > limit ? { cursor: `c:${key(page.at(-1)!)}` } : {})
			});
		}
	};
}

const START = Date.parse('2030-06-01T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const HOST = 'https://host.example';
let db: Database;
let run = 0;

beforeEach(async () => {
	// Each test is a new minute or more, so what one lists is not what the last left kept.
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(START + run++ * 10 * 60 * 1000);
	db = createSqliteDatabase(':memory:');
	await new Contrail(servedConfig(true)).init(db);
	await ensureGroupSchema(db);
	site.home = null;
	site.directory = true;
	site.listed = [];
	site.hosts.clear();
	contrail.listPublic.mockReset();
	contrail.directoryIndex.mockReset().mockImplementation(directoryAt);
	Object.assign(env, { DB: db });
	vi.spyOn(console, 'info').mockImplementation(() => {});
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const did = (name: string) => `did:plc:${name}`;

interface Group {
	name?: string;
	description?: string;
	/** Its picture's CID in the directory. */
	avatar?: string;
	/** The picture a group page cached for it. */
	cached?: string;
	join?: string | null;
	declared?: boolean;
	/** In Contrail's directory. */
	listed?: boolean;
	/** Its server; a group host the site asks unless told. */
	host?: string;
}

/** A group with a declaration, an identity at its group host and an entry in the directory, named
 *  for its DID unless told. */
async function group(id: string, more: Group = {}) {
	const host = more.host ?? HOST;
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
		.bind(did(id), host)
		.run();
	if (more.listed !== false) {
		site.listed.push({
			did: did(id),
			name: more.name ?? id,
			...(more.description ? { description: more.description } : {}),
			...(more.avatar ? { avatar: { cid: more.avatar, mimeType: 'image/png', size: 1 } } : {}),
			joinPolicy: more.join ?? null
		});
		site.hosts.set(did(id), host);
	}
	if (more.cached) {
		await cacheProfile(db, did(id), {
			name: 'Cached name',
			description: null,
			handle: null,
			avatar: { cid: more.cached, type: 'image/png' }
		});
	}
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
	it("lists a page of Contrail's directory in its name order, of the hosts the declarations name", async () => {
		await group('b', { name: 'banjo club' });
		await group('a', { name: 'Archers' });
		await group('c', { name: 'Chess', host: 'https://other.example' });
		await group('blocked', { name: 'Blocked', host: BLOCKED });
		expect(await names()).toEqual(['Archers', 'banjo club', 'Chess']);
		// Every host a visible declaration names that this site asks, once each, and no more.
		expect(contrail.directoryIndex).toHaveBeenCalledWith([HOST, 'https://other.example']);
		expect(contrail.listPublic).toHaveBeenCalledWith({ query: undefined, limit: GROUPS_PAGE });
	});

	it('keeps of the page only the groups with a visible declaration here, and logs how many it left out', async () => {
		await group('shown', { name: 'Shown' });
		await group('undeclared', { name: 'Undeclared', declared: false });
		await group('account', { name: 'Account hidden' });
		await group('declaration', { name: 'Declaration hidden' });
		await hide(did('account'));
		await hide(`at://${did('declaration')}/x/self`);
		expect(await names()).toEqual(['Shown']);
		expect(vi.mocked(console.info).mock.calls.flat().join('\n')).toContain('3 of a directory page');
	});

	it("lists only the accounts this site's own group host says it holds", async () => {
		await group('held', { name: 'Held' });
		await group('claims', { name: 'Claims the host' });
		site.home = { origin: HOST, held: [did('held')] };
		expect(await names()).toEqual(['Held']);
		expect(await names({ host: HOST })).toEqual(['Held']);
	});

	it('says how each group lets people join, its description, and a picture only when a group page cached the same one', async () => {
		await group('a', {
			name: 'A',
			join: 'approval',
			avatar: 'bafkreia',
			cached: 'bafkreia',
			description: 'About A'
		});
		await group('b', { name: 'B', avatar: 'bafkreib' });
		await group('c', {
			name: 'C',
			join: 'something-new',
			avatar: 'bafkreic',
			cached: 'bafkreiold'
		});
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

	it("marks each card with its group's next event, else its latest, and keeps the name order", async () => {
		await group('a');
		await group('b');
		await group('c');
		await event('a', -4, {}, 'Gone');
		const last = await event('a', -2, {}, 'Latest');
		const next = await event('c', 4, {}, 'Soon');
		await event('c', 40, {}, 'Far');
		await event('c', -4, {}, 'Before');
		const [a, b, c] = (await listGroups()).groups;
		expect([a.name, b.name, c.name]).toEqual(['a', 'b', 'c']);
		expect(a.last).toEqual({ title: 'Latest', startsAt: last });
		expect(a.next).toBeUndefined();
		expect(b.next).toBeUndefined();
		expect(b.last).toBeUndefined();
		expect(c.next).toEqual({ title: 'Soon', startsAt: next });
		expect(c.last).toBeUndefined();
	});

	it('counts only public events: not hidden from discovery, not a part of a conference, not hidden by moderation', async () => {
		await group('a');
		await group('b');
		await group('c');
		await event('a', 1, { preferences: { showInDiscovery: false } });
		await event('b', 1, { additionalData: { parentEvent: { uri: 'at://x/y/z' } } });
		await event('c', 1, {}, 'Hidden talk');
		await event('c', 5, {}, 'Open talk');
		const talk = await db
			.prepare(`SELECT uri FROM records_event WHERE json_extract(record, '$.name') = 'Hidden talk'`)
			.first<{ uri: string }>();
		await hide(talk!.uri);
		const [a, b, c] = (await listGroups()).groups;
		expect(a.next).toBeUndefined();
		expect(b.next).toBeUndefined();
		expect(c.next?.title).toBe('Open talk');
	});

	it('says an event under way is on now, and shows an event coming before a long one under way', async () => {
		await group('now');
		await group('season');
		const hour = 60 * 60 * 1000;
		await event(
			'now',
			-hour / DAY,
			{ endsAt: new Date(Date.now() + hour).toISOString() },
			'Under way'
		);
		await event(
			'season',
			-60,
			{ endsAt: new Date(Date.now() + 60 * DAY).toISOString() },
			'Exhibition'
		);
		const [now, season] = (await listGroups()).groups;
		expect(now.next).toMatchObject({ title: 'Under way', onNow: true });
		expect(season.next).toMatchObject({ title: 'Exhibition', onNow: true });
		await event('season', 2, {}, 'Talk');
		vi.setSystemTime(Date.now() + 61_000);
		expect((await listGroups()).groups[1].next).toEqual({
			title: 'Talk',
			startsAt: expect.any(String)
		});
	});

	it("searches with Contrail's search: every word, in the name or description, in any case", async () => {
		await group('a', { name: 'Knitting circle', description: 'Wool and needles' });
		await group('b', { name: 'Chess', description: 'we also KNIT sometimes' });
		await group('c', { name: 'Über Berlin' });
		await event('a', 2, {}, 'Purl');
		const found = (await listGroups({ query: 'knit' })).groups;
		expect(found.map((entry) => entry.name)).toEqual(['Chess', 'Knitting circle']);
		expect(found[1].next?.title).toBe('Purl');
		expect(await names({ query: 'KNIT wool' })).toEqual(['Knitting circle']);
		expect(contrail.listPublic).toHaveBeenLastCalledWith({
			query: 'knit wool',
			limit: GROUPS_PAGE
		});
		expect(await names({ query: 'über' })).toEqual(['Über Berlin']);
		expect(await names({ query: 'nothing here' })).toEqual([]);
		expect(await names({ query: '   ' })).toHaveLength(3);
	});

	it("pages with Contrail's cursor, to the end, and fails on a cursor that is not one", async () => {
		const total = GROUPS_PAGE * 2 + 5;
		for (let n = 0; n < total; n++) await group(`g${String(n).padStart(3, '0')}`);
		const first = await listGroups();
		expect(first.groups).toHaveLength(GROUPS_PAGE);
		const second = await listGroups({ cursor: first.cursor });
		const third = await listGroups({ cursor: second.cursor });
		expect(third.groups).toHaveLength(5);
		expect(third.cursor).toBeNull();
		const seen = [...first.groups, ...second.groups, ...third.groups].map((entry) => entry.did);
		expect(new Set(seen).size).toBe(total);
		await expect(listGroups({ cursor: 'drop table' })).rejects.toThrow('invalid directory cursor');
	});

	it('fits a page exactly without offering another', async () => {
		for (let n = 0; n < GROUPS_PAGE; n++) await group(`g${n}`);
		expect((await listGroups()).cursor).toBeNull();
	});

	it("lists one group host's groups alone, from Contrail's directory opened for that host", async () => {
		const OTHER = 'https://other.example';
		await group('quiet', { name: 'Quiet knitters' });
		await group('active', { name: 'Chess', description: 'we knit too' });
		await group('elsewhere', { name: 'Elsewhere knitters', host: OTHER });
		expect(await names({ host: HOST })).toEqual(['Chess', 'Quiet knitters']);
		expect(contrail.directoryIndex).toHaveBeenLastCalledWith([HOST]);
		expect(await names({ host: HOST, query: 'quiet knit' })).toEqual(['Quiet knitters']);
		expect(await names({ host: OTHER })).toEqual(['Elsewhere knitters']);
		expect(await names({ host: OTHER, query: 'chess' })).toEqual([]);
	});

	it('lists nothing, and logs why, for a group host this site does not ask, or one that is no origin', async () => {
		await group('a', { name: 'Archers' });
		await group('blocked', { name: 'Blocked', host: BLOCKED });
		expect(await names({ host: BLOCKED })).toEqual([]);
		for (const host of ['host.example', 'https://host.example/', 'ftp://host.example']) {
			expect(await listGroups({ host })).toEqual({ groups: [], cursor: null });
		}
		expect(contrail.directoryIndex).not.toHaveBeenCalled();
		const said = vi.mocked(console.info).mock.calls.flat().join('\n');
		expect(said).toContain('not a host this site asks');
	});

	it('is empty, and says why, with no declared group, or with the directory off', async () => {
		expect(await listGroups()).toEqual({ groups: [], cursor: null });
		expect(contrail.directoryIndex).not.toHaveBeenCalled();
		await group('a');
		site.directory = false;
		expect(await listGroups()).toEqual({ groups: [], cursor: null });
		expect(contrail.directoryIndex).not.toHaveBeenCalled();
		const said = vi.mocked(console.info).mock.calls.flat().join('\n');
		expect(said).toContain('no declared group');
		expect(said).toContain('GROUP_DIRECTORY is off');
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
		contrail.directoryIndex.mockImplementationOnce(() => ({
			listPublic: () => Promise.reject(new Error('D1 down'))
		}));
		await expect(listGroups()).rejects.toThrow('D1 down');
		expect(await names()).toEqual(['a']);
	});
});

describe('listedGroupNames', () => {
	it("names the groups among the accounts from Contrail's directory, once each, and leaves out the rest", async () => {
		await group('a', { name: 'Alpha', join: 'open' });
		await group('undeclared', { name: 'Undeclared', declared: false });
		await group('unlisted', { name: 'Unlisted', listed: false });
		const found = await listedGroupNames([
			did('a'),
			did('a'),
			did('undeclared'),
			did('unlisted'),
			did('person')
		]);
		expect([...found]).toEqual([[did('a'), 'Alpha']]);
		expect(contrail.listPublic).toHaveBeenCalledWith({ groups: [did('a'), did('unlisted')] });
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

	it('asks nothing for no accounts, or with the directory off, which it logs', async () => {
		const prepare = vi.spyOn(db, 'prepare');
		expect((await listedGroupNames([])).size).toBe(0);
		site.directory = false;
		await group('a');
		prepare.mockClear();
		expect((await listedGroupNames([did('a')])).size).toBe(0);
		expect(prepare).not.toHaveBeenCalled();
		expect(vi.mocked(console.info).mock.calls.flat().join('\n')).toContain(
			'GROUP_DIRECTORY is off'
		);
	});

	it('is empty, with a warning that says no more than that, when the database fails', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		vi.spyOn(db, 'prepare').mockImplementation(() => {
			throw new Error('D1 down at://did:plc:secret');
		});
		expect((await listedGroupNames([did('a')])).size).toBe(0);
		expect(warn).toHaveBeenCalled();
		expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
	});
});
