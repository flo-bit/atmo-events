import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	listUpcomingGroups: vi.fn(),
	listGroupServers: vi.fn(),
	listDeclaredGroups: vi.fn(),
	readGroupLabels: vi.fn(),
	resolveGroup: vi.fn(),
	linkedGroups: vi.fn(),
	actorGroups: vi.fn(),
	listConfirmedGroups: vi.fn(),
	groupHostOrigin: vi.fn(),
	requestedGroups: vi.fn()
}));
vi.mock('./group', () => ({
	listUpcomingGroups: mocks.listUpcomingGroups,
	listGroupServers: mocks.listGroupServers,
	listDeclaredGroups: mocks.listDeclaredGroups,
	readGroupLabels: mocks.readGroupLabels,
	resolveGroup: mocks.resolveGroup,
	groupHostOrigin: mocks.groupHostOrigin
}));
vi.mock('./groups', async (actual) => {
	const real = await actual<typeof import('./groups')>();
	return {
		...real,
		groups: () => ({
			...real.groups(),
			person: (caller: unknown) => ({
				getGroups: (origin: string) => mocks.actorGroups(caller, origin),
				listConfirmedGroups: (options: unknown) => mocks.listConfirmedGroups(caller, options)
			})
		})
	};
});
vi.mock('./sign-in', () => ({ linkedGroups: mocks.linkedGroups }));
vi.mock('./confirmation', () => ({ requestedGroups: mocks.requestedGroups }));

import { env } from 'cloudflare:workers';
import { GroupsError } from '@atmo-dev/groups';
import {
	browseDeclared,
	browseLinked,
	browseUpcoming,
	yourGroups,
	YOUR_GROUPS_LIMIT_MS
} from './browse';

const next = (title: string) => ({
	uri: `at://x/e/${title}`,
	title,
	startsAt: '2030-01-01T00:00:00.000Z'
});

beforeEach(() => {
	vi.resetAllMocks();
	vi.spyOn(console, 'error').mockImplementation(() => {});
	mocks.listUpcomingGroups.mockResolvedValue({ groups: [], cursor: null });
	mocks.listGroupServers.mockResolvedValue([]);
	mocks.readGroupLabels.mockResolvedValue(new Map());
});

/** A picture's CID, as cached for a group, and where it is served. */
const CID = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
const picture = (did: string) => `/groups/${did}/picture/${CID}`;

describe('browseUpcoming', () => {
	it('gives a group the address of the picture cached for it', async () => {
		mocks.listUpcomingGroups.mockResolvedValue({
			groups: [
				{ did: 'did:plc:a', handle: null, name: 'A', avatar: CID, next: next('one') },
				{ did: 'did:plc:b', handle: null, name: 'B', next: next('two') }
			],
			cursor: null
		});
		const { groups } = await browseUpcoming();
		expect(groups.map((group) => group.avatar)).toEqual([picture('did:plc:a'), undefined]);
	});

	it('names each group by its cached name, else its handle, else its DID', async () => {
		mocks.listUpcomingGroups.mockResolvedValue({
			groups: [
				{
					did: 'did:plc:a',
					server: 'https://a.example',
					handle: 'a.example',
					name: 'Knitters',
					next: next('Purl')
				},
				{
					did: 'did:plc:b',
					server: 'https://a.example',
					handle: 'b.example',
					name: null,
					next: next('Ride')
				},
				{ did: 'did:plc:c', server: '', handle: null, name: null, next: next('Walk') }
			],
			cursor: 'c2'
		});
		const page = await browseUpcoming();
		expect(page.groups.map((g) => [g.did, g.name, g.next.title])).toEqual([
			['did:plc:a', 'Knitters', 'Purl'],
			['did:plc:b', 'b.example', 'Ride'],
			['did:plc:c', 'did:plc:c', 'Walk']
		]);
		expect(page).toMatchObject({ cursor: 'c2', unavailable: false });
	});

	it("names the servers by host on the first page only, leaving out one it couldn't link to", async () => {
		mocks.listGroupServers.mockResolvedValue([
			{ server: 'https://pds.example:8443', groups: 4, upcoming: 1 },
			{ server: 'https://pds.example:443', groups: 2, upcoming: 0 }
		]);
		expect((await browseUpcoming()).servers).toEqual([
			{ server: 'https://pds.example:8443', host: 'pds.example:8443', groups: 4, upcoming: 1 }
		]);
		expect((await browseUpcoming('c2')).servers).toEqual([]);
		expect(mocks.listGroupServers).toHaveBeenCalledOnce();
		expect(mocks.listUpcomingGroups).toHaveBeenLastCalledWith('c2');
	});

	it('says when the index did not answer, and when the servers cannot be read, still listing', async () => {
		mocks.listUpcomingGroups.mockRejectedValueOnce(new Error('down'));
		expect(await browseUpcoming()).toMatchObject({ groups: [], cursor: null, unavailable: true });
		mocks.listGroupServers.mockRejectedValueOnce(new Error('down'));
		expect(await browseUpcoming()).toMatchObject({
			servers: [],
			serversUnavailable: true,
			unavailable: false
		});
		expect(await browseUpcoming()).toMatchObject({ serversUnavailable: false });
	});
});

describe('browseDeclared', () => {
	it('gives a group the address of the picture cached for it, as the linked list does', async () => {
		mocks.listDeclaredGroups.mockResolvedValue({ dids: ['did:plc:a', 'did:plc:b'], cursor: null });
		mocks.linkedGroups.mockResolvedValue(['did:plc:a', 'did:plc:b']);
		mocks.readGroupLabels.mockResolvedValue(
			new Map([
				['did:plc:a', { handle: 'a.example', name: 'A', description: null, avatar: CID }],
				['did:plc:b', { handle: 'b.example', name: 'B', description: null }]
			])
		);
		for (const groups of [
			(await browseDeclared({})).groups,
			(await browseLinked('did:plc:p')) ?? []
		]) {
			expect(groups.map((group) => group.avatar)).toEqual([picture('did:plc:a'), undefined]);
		}
	});

	it("lists the index's page, named from the database, or by handle or DID", async () => {
		mocks.listDeclaredGroups.mockResolvedValue({
			dids: ['did:plc:a', 'did:plc:b', 'did:plc:c'],
			cursor: 'c2'
		});
		mocks.readGroupLabels.mockResolvedValue(
			new Map([
				['did:plc:a', { handle: 'a.example', name: 'Knitters', description: 'Yarn' }],
				['did:plc:b', { handle: 'b.example', name: null, description: null }]
			])
		);
		const page = await browseDeclared({ server: 'https://pds.example', q: 'knit', cursor: 'c1' });
		expect(mocks.listDeclaredGroups).toHaveBeenCalledWith({
			server: 'https://pds.example',
			q: 'knit',
			cursor: 'c1'
		});
		expect(page).toEqual({
			groups: [
				{ did: 'did:plc:a', name: 'Knitters', handle: 'a.example', description: 'Yarn' },
				{ did: 'did:plc:b', name: 'b.example', handle: 'b.example', description: null },
				{ did: 'did:plc:c', name: 'did:plc:c', handle: null, description: null }
			],
			cursor: 'c2',
			unavailable: false
		});
	});

	it('says when the index did not answer, and lists by DID when the names cannot be read', async () => {
		mocks.listDeclaredGroups.mockRejectedValueOnce(new Error('down'));
		expect(await browseDeclared({ q: 'knit' })).toEqual({
			groups: [],
			cursor: null,
			unavailable: true
		});
		mocks.listDeclaredGroups.mockResolvedValue({ dids: ['did:plc:a'], cursor: null });
		mocks.readGroupLabels.mockRejectedValue(new Error('down'));
		expect((await browseDeclared({ q: 'knit' })).groups.map((g) => g.name)).toEqual(['did:plc:a']);
	});
});

describe('browseLinked', () => {
	it("lists the person's own links, named from the database, looking up only a group it knows nothing of", async () => {
		mocks.linkedGroups.mockImplementation(async (did: string) =>
			did === 'did:plc:alice' ? ['did:plc:public', 'did:plc:named', 'did:plc:unlisted'] : []
		);
		mocks.readGroupLabels.mockResolvedValue(
			new Map([
				['did:plc:public', { handle: 'p.example', name: 'Knitters', description: null }],
				['did:plc:named', { handle: null, name: 'Riders', description: null }]
			])
		);
		mocks.resolveGroup.mockResolvedValue({ did: 'did:plc:unlisted', handle: 'u.example' });
		expect(await browseLinked('did:plc:alice')).toEqual([
			{ did: 'did:plc:public', name: 'Knitters', handle: 'p.example', description: null },
			{ did: 'did:plc:named', name: 'Riders', handle: null, description: null },
			{ did: 'did:plc:unlisted', name: 'u.example', handle: 'u.example', description: null }
		]);
		expect(mocks.resolveGroup).toHaveBeenCalledExactlyOnceWith('did:plc:unlisted');
		expect(await browseLinked('did:plc:bob')).toEqual([]);
	});

	it('is null, not an empty list, when the links cannot be listed', async () => {
		mocks.linkedGroups.mockRejectedValue(new Error('down'));
		expect(await browseLinked('did:plc:alice')).toBeNull();
	});
});

/** What came of the lists, in a test where some list comes. */
async function listOf(caller: Parameters<typeof yourGroups>[0]) {
	const yours = await yourGroups(caller);
	expect(yours).not.toBe('unavailable');
	return yours === 'unavailable' ? null : yours;
}

describe('yourGroups', () => {
	const ALICE = 'did:plc:alice';
	const YOURS = 'rpc:org.atgrp.internal.getActorGroups?aud=*';
	const CONFIRM =
		'space:org.atgrp.members?authority=*&skey=self&collection=org.atgrp.confirmation&action=read&action=create&action=delete';
	const CONFIRMED = 'space:org.atgrp.members?authority=*&action=read_self';
	const HERE = 'https://host.example';
	/** The person, with the groups their own PDS lists them as having written a confirmation in. */
	const person = (
		scope = `atproto ${YOURS} ${CONFIRM} ${CONFIRMED}`,
		confirmedIn: string[] = []
	) => ({ did: ALICE, scope, handle: vi.fn(), confirmedIn });
	/** Each group's host, as its DID document names it. */
	const hostOf: Record<string, string> = {};
	/** What each host lists for the person. */
	const listedAt: Record<string, { did: string; handle: string; displayName: string | null }[]> =
		{};
	const group = (did: string) => ({ did, handle: `${did.slice(8)}.example`, displayName: null });

	beforeEach(() => {
		Reflect.deleteProperty(env, 'GROUP_HOSTS_BLOCKED');
		for (const key of Object.keys(hostOf)) delete hostOf[key];
		for (const key of Object.keys(listedAt)) delete listedAt[key];
		mocks.groupHostOrigin.mockReturnValue(HERE);
		mocks.listConfirmedGroups.mockImplementation(async ({ confirmedIn }) => ({
			groups: confirmedIn,
			cutOff: false
		}));
		mocks.linkedGroups.mockResolvedValue([]);
		mocks.requestedGroups.mockResolvedValue([]);
		mocks.resolveGroup.mockImplementation(async (did: string) =>
			hostOf[did] ? { did, handle: `${did.slice(8)}.example`, pds: hostOf[did] } : null
		);
		mocks.actorGroups.mockImplementation(async (_caller, origin: string) => {
			const listed = listedAt[origin];
			if (!listed) throw new Error(`${origin} down`);
			return { groups: listed, cutOff: false };
		});
	});

	it('names each group as the host shows it to a member, or by its handle', async () => {
		listedAt[HERE] = [
			{ did: 'did:plc:a', handle: 'a.groups.example', displayName: ' Knitters ' },
			{ did: 'did:plc:b', handle: 'b.groups.example', displayName: null },
			{ did: 'did:plc:c', handle: 'c.groups.example', displayName: '  ' }
		];
		expect((await listOf(person()))?.groups).toEqual([
			{ did: 'did:plc:a', name: 'Knitters', handle: 'a.groups.example' },
			{ did: 'did:plc:b', name: 'b.groups.example', handle: 'b.groups.example' },
			{ did: 'did:plc:c', name: 'c.groups.example', handle: 'c.groups.example' }
		]);
	});

	it('gives a group, listed or not, the address of the picture cached for it', async () => {
		listedAt[HERE] = [group('did:plc:a'), group('did:plc:b')];
		// At a host whose list does not come, so shown from their PDS's listing alone.
		hostOf['did:plc:q'] = 'https://b.example';
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		mocks.readGroupLabels.mockResolvedValue(
			new Map([
				['did:plc:a', { handle: 'a.example', name: null, description: null, avatar: CID }],
				['did:plc:q', { handle: 'q.example', name: 'Q', description: null, avatar: CID }]
			])
		);
		const groups = (await listOf(person(undefined, ['did:plc:q'])))?.groups ?? [];
		expect(groups.map(({ did, avatar }) => [did, avatar])).toEqual([
			['did:plc:a', picture('did:plc:a')],
			['did:plc:b', undefined],
			['did:plc:q', picture('did:plc:q')]
		]);
	});

	it('asks nothing of a sign-in that can ask for no list, and says when every list fails', async () => {
		expect(await yourGroups(person('atproto'))).toBeNull();
		expect(mocks.actorGroups).not.toHaveBeenCalled();

		mocks.actorGroups.mockRejectedValue(new Error('host down'));
		mocks.listConfirmedGroups.mockRejectedValue(new Error('their PDS is down'));
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		expect(await yourGroups(person())).toBe('unavailable');
	});

	it('asks their PDS for the groups they confirmed in only when their sign-in lets it list them', async () => {
		listedAt[HERE] = [group('did:plc:a')];
		// Joined before the listing was asked: their PDS would refuse it, so it is not asked.
		const before = person(`atproto ${YOURS} ${CONFIRM}`, ['did:plc:q']);
		expect((await listOf(before))?.groups.map((g) => g.did)).toEqual(['did:plc:a']);
		expect(mocks.listConfirmedGroups).not.toHaveBeenCalled();
		expect(await yourGroups(person(`atproto ${CONFIRM}`, ['did:plc:q']))).toBeNull();
	});

	it("merges the preferred host's list, the groups they confirmed in, and the lists at the hosts those name, each group once", async () => {
		listedAt[HERE] = [{ did: 'did:plc:a', handle: 'a.example', displayName: 'Knitters' }];
		Object.assign(hostOf, {
			'did:plc:a': `${HERE}/`,
			'did:plc:c': 'https://b.example',
			'did:plc:d': 'https://c.example/',
			'did:plc:e': 'https://b.example',
			'did:plc:f': 'https://b.example'
		});
		listedAt['https://b.example'] = [
			{ did: 'did:plc:c', handle: 'c.example', displayName: 'Choir' },
			group('did:plc:f')
		];
		listedAt['https://c.example'] = [group('did:plc:d')];
		mocks.linkedGroups.mockResolvedValue(['did:plc:d']);
		// A request still waiting: it names a host to ask, but is no group of theirs by itself.
		mocks.requestedGroups.mockResolvedValue(['did:plc:e']);
		mocks.readGroupLabels.mockResolvedValue(new Map());

		const groups = (await listOf(person(undefined, ['did:plc:a', 'did:plc:c'])))?.groups;
		expect(groups).toEqual([
			{ did: 'did:plc:a', name: 'Knitters', handle: 'a.example' },
			{ did: 'did:plc:c', name: 'Choir', handle: 'c.example' },
			{ did: 'did:plc:f', name: 'f.example', handle: 'f.example' },
			{ did: 'did:plc:d', name: 'd.example', handle: 'd.example' }
		]);
		const asked = mocks.actorGroups.mock.calls.map(([, origin]) => origin);
		expect(asked.sort()).toEqual(['https://b.example', 'https://c.example', HERE]);
	});

	it("looks up only the groups not on the preferred host's list, however many are there", async () => {
		const many = Array.from({ length: 12 }, (_, i) => `did:plc:here${i}`);
		listedAt[HERE] = many.map((did) => group(did));
		for (const did of many) hostOf[did] = HERE;
		hostOf['did:plc:zz'] = 'https://b.example';
		listedAt['https://b.example'] = [
			{ did: 'did:plc:zz', handle: 'zz.example', displayName: 'Tarn club' }
		];
		// As their PDS lists them, the one elsewhere last.
		const groups = (await listOf(person(undefined, [...many, 'did:plc:zz'])))?.groups;
		expect(groups?.at(-1)).toEqual({ did: 'did:plc:zz', name: 'Tarn club', handle: 'zz.example' });
		expect(groups).toHaveLength(13);
		expect(mocks.resolveGroup).toHaveBeenCalledExactlyOnceWith('did:plc:zz');
		expect(mocks.actorGroups.mock.calls.map(([, origin]) => origin)).toEqual([
			HERE,
			'https://b.example'
		]);
	});

	it('takes from a host other than the preferred one only the groups that name it as their host', async () => {
		listedAt[HERE] = [];
		hostOf['did:plc:c'] = 'https://b.example';
		hostOf['did:plc:d'] = 'https://c.example';
		listedAt['https://b.example'] = [
			group('did:plc:c'),
			{ did: 'did:plc:d', handle: 'd.example', displayName: 'Not theirs to name' },
			group('did:plc:nowhere')
		];
		mocks.requestedGroups.mockResolvedValue(['did:plc:c']);
		expect((await listOf(person()))?.groups.map((g) => g.did)).toEqual(['did:plc:c']);
	});

	it("shows a group they confirmed in by its cached name when its host's list does not come", async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		listedAt[HERE] = [];
		hostOf['did:plc:q'] = 'https://quiet.example';
		mocks.readGroupLabels.mockResolvedValue(
			new Map([['did:plc:q', { name: 'Quilters', handle: 'q.example', description: null }]])
		);
		expect((await listOf(person(undefined, ['did:plc:q'])))?.groups).toEqual([
			{ did: 'did:plc:q', name: 'Quilters', handle: 'q.example' }
		]);
		expect(mocks.actorGroups.mock.calls.map(([, origin]) => origin)).toEqual([
			HERE,
			'https://quiet.example'
		]);
	});

	it("leaves out a group they confirmed in once its host's whole list leaves it out", async () => {
		// Their PDS still lists both members spaces after they left, their confirmations gone.
		listedAt[HERE] = [group('did:plc:a')];
		hostOf['did:plc:a'] = HERE;
		hostOf['did:plc:left'] = HERE;
		hostOf['did:plc:gone'] = 'https://b.example';
		listedAt['https://b.example'] = [];
		const groups = (await listOf(person(undefined, ['did:plc:a', 'did:plc:left', 'did:plc:gone'])))
			?.groups;
		expect(groups?.map((g) => g.did)).toEqual(['did:plc:a']);
	});

	it('keeps a group they confirmed in when its host listed only part of their groups', async () => {
		hostOf['did:plc:more'] = HERE;
		mocks.actorGroups.mockResolvedValue({ groups: [group('did:plc:a')], cutOff: true });
		const groups = (await listOf(person(undefined, ['did:plc:more'])))?.groups;
		expect(groups?.map((g) => g.did)).toEqual(['did:plc:a', 'did:plc:more']);
	});

	it('leaves out a group they confirmed in at a host this site does not ask', async () => {
		Object.assign(env, { GROUP_HOSTS_BLOCKED: 'bad.example' });
		listedAt[HERE] = [];
		hostOf['did:plc:x'] = 'https://bad.example';
		hostOf['did:plc:y'] = 'http://plain.example';
		expect((await listOf(person(undefined, ['did:plc:x', 'did:plc:y'])))?.groups).toEqual([]);
		expect(mocks.actorGroups.mock.calls.map(([, origin]) => origin)).toEqual([HERE]);
	});

	it('asks at most 4 other hosts', async () => {
		const dids = ['g1', 'g2', 'g3', 'g4', 'g5', 'g6'].map((n) => `did:plc:${n}`);
		dids.forEach((did, i) => {
			hostOf[did] = `https://h${i}.example`;
			listedAt[`https://h${i}.example`] = [group(did)];
		});
		mocks.linkedGroups.mockResolvedValue(dids);
		listedAt[HERE] = [];
		const groups = (await listOf(person()))?.groups;
		expect(mocks.actorGroups).toHaveBeenCalledTimes(5);
		expect(groups).toHaveLength(4);
	});

	it('counts the groups another host lists past the 8 looked up, but for one shown anyway', async () => {
		const listed = Array.from({ length: 10 }, (_, i) => `did:plc:g${i}`);
		for (const did of ['did:plc:c', ...listed]) hostOf[did] = 'https://b.example';
		listedAt[HERE] = [group('did:plc:here')];
		listedAt['https://b.example'] = ['did:plc:c', ...listed, 'did:plc:here'].map(group);
		mocks.requestedGroups.mockResolvedValue(['did:plc:c']);
		const yours = await listOf(person());
		expect(yours?.groups).toHaveLength(10);
		expect(yours?.notShown).toBe(2);
	});

	it('hides only the groups of a host that fails', async () => {
		listedAt[HERE] = [group('did:plc:a')];
		hostOf['did:plc:c'] = 'https://b.example';
		hostOf['did:plc:d'] = 'https://down.example';
		listedAt['https://b.example'] = [group('did:plc:c')];
		mocks.linkedGroups.mockResolvedValue(['did:plc:c', 'did:plc:d']);
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		expect((await listOf(person()))?.groups.map((g) => g.did)).toEqual(['did:plc:a', 'did:plc:c']);
	});

	it('takes a host without the list as none from it, quietly', async () => {
		mocks.actorGroups.mockRejectedValue(
			new GroupsError('unavailable', 'no such method', {
				status: 501,
				error: 'MethodNotImplemented'
			})
		);
		const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
		expect((await listOf(person(undefined, [])))?.groups).toEqual([]);
		expect(warned).not.toHaveBeenCalled();
	});

	it('works with no preferred host, from what the person has here', async () => {
		mocks.groupHostOrigin.mockReturnValue(null);
		hostOf['did:plc:c'] = 'https://b.example';
		listedAt['https://b.example'] = [group('did:plc:c')];
		mocks.requestedGroups.mockResolvedValue(['did:plc:c']);
		expect((await listOf(person()))?.groups.map((g) => g.did)).toEqual(['did:plc:c']);
	});

	it(`waits on no host past ${YOUR_GROUPS_LIMIT_MS} ms, and leaves out only that host's groups`, async () => {
		vi.useFakeTimers();
		try {
			listedAt[HERE] = [group('did:plc:a')];
			hostOf['did:plc:s'] = 'https://slow.example';
			mocks.linkedGroups.mockResolvedValue(['did:plc:s']);
			mocks.actorGroups.mockImplementation(async (_caller, origin: string) =>
				origin === HERE ? { groups: listedAt[HERE], cutOff: false } : new Promise(() => {})
			);
			const pending = listOf(person());
			await vi.advanceTimersByTimeAsync(YOUR_GROUPS_LIMIT_MS);
			expect((await pending)?.groups.map((g) => g.did)).toEqual(['did:plc:a']);
		} finally {
			vi.useRealTimers();
		}
	});
});
