import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	listUpcomingGroups: vi.fn(),
	listGroupServers: vi.fn(),
	readGroupLabels: vi.fn(),
	resolveGroup: vi.fn(),
	linkedGroups: vi.fn(),
	actorGroups: vi.fn(),
	listConfirmedGroups: vi.fn(),
	groupHostOrigin: vi.fn(),
	heldAtGroupHost: vi.fn()
}));
vi.mock('./group', () => ({
	listUpcomingGroups: mocks.listUpcomingGroups,
	listGroupServers: mocks.listGroupServers,
	readGroupLabels: mocks.readGroupLabels,
	resolveGroup: mocks.resolveGroup,
	groupHostOrigin: mocks.groupHostOrigin,
	heldAtGroupHost: mocks.heldAtGroupHost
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

import { env } from 'cloudflare:workers';
import { GroupsError } from '@atmo-dev/groups';
import { browseLinked, browseUpcoming, yourGroups, YOUR_GROUPS_LIMIT_MS } from './browse';
import type { GroupLabel } from './declared';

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
/** What a group the groups list says nothing more of shows beyond its name. */
const NOTHING = { description: null, join: null };
/** A group as readGroupLabels gives one the groups list does not name: with GROUP_DIRECTORY on, a
 *  private group, or one Contrail's directory does not list (no name, no description, no join rule,
 *  no picture, whatever was cached before); with it off, one with no cached public profile. */
const unnamed = (handle: string | null): GroupLabel => ({
	handle,
	name: null,
	description: null,
	join: null,
	pds: 'https://host.example'
});
/** One it names, with what it says of the group. */
const named = (
	name: string,
	description: string | null,
	join: 'open' | 'approval' | null
): GroupLabel => ({
	handle: null,
	name,
	description,
	join,
	avatar: CID,
	pds: 'https://host.example'
});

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
			{ did: 'did:plc:public', name: 'Knitters', handle: 'p.example', ...NOTHING },
			{ did: 'did:plc:named', name: 'Riders', handle: null, ...NOTHING },
			{ did: 'did:plc:unlisted', name: 'u.example', handle: 'u.example', ...NOTHING }
		]);
		expect(mocks.resolveGroup).toHaveBeenCalledExactlyOnceWith('did:plc:unlisted');
		expect(await browseLinked('did:plc:bob')).toEqual([]);
	});

	it('takes a description and join rule from the groups list for a group it names, and shows a private or unlisted one all the same, with none', async () => {
		mocks.linkedGroups.mockResolvedValue(['did:plc:public', 'did:plc:private', 'did:plc:unlisted']);
		mocks.readGroupLabels.mockResolvedValue(
			new Map([
				['did:plc:public', named('Knitters', 'Wool', 'approval')],
				['did:plc:private', unnamed('private.example')]
			])
		);
		mocks.resolveGroup.mockResolvedValue({ did: 'did:plc:unlisted', handle: 'u.example' });
		expect(await browseLinked('did:plc:alice')).toEqual([
			{
				did: 'did:plc:public',
				name: 'Knitters',
				handle: null,
				description: 'Wool',
				join: 'approval',
				avatar: picture('did:plc:public')
			},
			{ did: 'did:plc:private', name: 'private.example', handle: 'private.example', ...NOTHING },
			{ did: 'did:plc:unlisted', name: 'u.example', handle: 'u.example', ...NOTHING }
		]);
	});

	it('takes no description or join rule from a label the groups list does not name the group by', async () => {
		mocks.linkedGroups.mockResolvedValue(['did:plc:a']);
		mocks.readGroupLabels.mockResolvedValue(
			new Map([['did:plc:a', { ...unnamed('a.example'), description: 'Stray', join: 'open' }]])
		);
		expect(await browseLinked('did:plc:alice')).toEqual([
			{ did: 'did:plc:a', name: 'a.example', handle: 'a.example', ...NOTHING }
		]);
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
	/** What the preferred host lists for the person. */
	let listed: { did: string; handle: string; displayName: string | null }[];
	const group = (did: string) => ({ did, handle: `${did.slice(8)}.example`, displayName: null });

	beforeEach(() => {
		listed = [];
		mocks.groupHostOrigin.mockReturnValue(HERE);
		mocks.heldAtGroupHost.mockResolvedValue([]);
		mocks.listConfirmedGroups.mockImplementation(async ({ confirmedIn }) => ({
			groups: confirmedIn,
			cutOff: false
		}));
		mocks.actorGroups.mockImplementation(async () => ({ groups: listed, cutOff: false }));
	});

	it('names each group as the host shows it to a member, or by its handle', async () => {
		listed = [
			{ did: 'did:plc:a', handle: 'a.groups.example', displayName: ' Knitters ' },
			{ did: 'did:plc:b', handle: 'b.groups.example', displayName: null },
			{ did: 'did:plc:c', handle: 'c.groups.example', displayName: '  ' }
		];
		expect(await listOf(person())).toEqual([
			{ did: 'did:plc:a', name: 'Knitters', handle: 'a.groups.example', ...NOTHING },
			{ did: 'did:plc:b', name: 'b.groups.example', handle: 'b.groups.example', ...NOTHING },
			{ did: 'did:plc:c', name: 'c.groups.example', handle: 'c.groups.example', ...NOTHING }
		]);
	});

	it('gives a group, listed or not, the address of the picture cached for it', async () => {
		listed = [group('did:plc:a'), group('did:plc:b')];
		mocks.readGroupLabels.mockResolvedValue(
			new Map([
				['did:plc:a', { handle: 'a.example', name: null, description: null, avatar: CID }],
				['did:plc:q', { handle: 'q.example', name: 'Q', description: null, avatar: CID }]
			])
		);
		const groups = (await listOf(person(undefined, ['did:plc:q']))) ?? [];
		expect(groups.map(({ did, avatar }) => [did, avatar])).toEqual([
			['did:plc:a', picture('did:plc:a')],
			['did:plc:b', undefined],
			['did:plc:q', picture('did:plc:q')]
		]);
	});

	it('takes a description and join rule from the groups list for a group it names, and keeps a private one with its host name alone', async () => {
		listed = [
			{ did: 'did:plc:public', handle: 'p.example', displayName: 'Knitters at the host' },
			{ did: 'did:plc:private', handle: 'secret.example', displayName: 'Secret circle' }
		];
		mocks.readGroupLabels.mockResolvedValue(
			new Map([
				['did:plc:public', named('Knitters', 'Wool', 'open')],
				['did:plc:private', unnamed('secret.example')],
				['did:plc:far', named('Far choir', 'Songs', null)],
				['did:plc:hush', unnamed(null)]
			])
		);
		const groups = await listOf(person(undefined, ['did:plc:far', 'did:plc:hush', 'did:plc:none']));
		expect(groups).toEqual([
			{
				did: 'did:plc:public',
				name: 'Knitters at the host',
				handle: 'p.example',
				description: 'Wool',
				join: 'open',
				avatar: picture('did:plc:public')
			},
			// Private: the host's own name for a member, and nothing from the groups list.
			{ did: 'did:plc:private', name: 'Secret circle', handle: 'secret.example', ...NOTHING },
			{
				did: 'did:plc:far',
				name: 'Far choir',
				handle: null,
				description: 'Songs',
				join: null,
				avatar: picture('did:plc:far')
			},
			// Confirmed in, and not named by the groups list or known here at all: shown still.
			{ did: 'did:plc:hush', name: 'did:plc:hush', handle: null, ...NOTHING },
			{ did: 'did:plc:none', name: 'did:plc:none', handle: null, ...NOTHING }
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
		listed = [group('did:plc:a')];
		// Joined before the listing was asked: their PDS would refuse it, so it is not asked.
		const before = person(`atproto ${YOURS} ${CONFIRM}`, ['did:plc:q']);
		expect((await listOf(before))?.map((g) => g.did)).toEqual(['did:plc:a']);
		expect(mocks.listConfirmedGroups).not.toHaveBeenCalled();
		expect(await yourGroups(person(`atproto ${CONFIRM}`, ['did:plc:q']))).toBeNull();
	});

	it("merges the preferred host's list and the groups they confirmed in at any host, each once, asking no other host", async () => {
		listed = [{ did: 'did:plc:a', handle: 'a.example', displayName: 'Knitters' }];
		mocks.heldAtGroupHost.mockResolvedValue(['did:plc:a']);
		mocks.readGroupLabels.mockResolvedValue(
			new Map([['did:plc:c', { name: 'Choir', handle: 'c.example', description: null }]])
		);
		const groups = await listOf(person(undefined, ['did:plc:a', 'did:plc:c', 'did:plc:c']));
		expect(groups).toEqual([
			{ did: 'did:plc:a', name: 'Knitters', handle: 'a.example', ...NOTHING },
			{ did: 'did:plc:c', name: 'Choir', handle: 'c.example', ...NOTHING }
		]);
		expect(mocks.actorGroups.mock.calls.map(([, origin]) => origin)).toEqual([HERE]);
		expect(mocks.resolveGroup).not.toHaveBeenCalled();
	});

	it('shows a group they confirmed in that nothing here names by its DID', async () => {
		expect(await listOf(person(undefined, ['did:plc:q']))).toEqual([
			{ did: 'did:plc:q', name: 'did:plc:q', handle: null, ...NOTHING }
		]);
	});

	it('leaves out a group they confirmed in at the preferred host once its whole list leaves it out', async () => {
		// Their PDS still lists the members space after they left, their confirmation gone.
		listed = [group('did:plc:a')];
		mocks.heldAtGroupHost.mockResolvedValue(['did:plc:a', 'did:plc:left']);
		const groups = await listOf(person(undefined, ['did:plc:a', 'did:plc:left', 'did:plc:far']));
		expect(groups?.map((g) => g.did)).toEqual(['did:plc:a', 'did:plc:far']);
	});

	it('leaves out a group they confirmed in whose host, as the index knows it, is blocked, asking no one', async () => {
		Object.assign(env, { GROUP_HOSTS_BLOCKED: 'https://blocked.example' });
		const at = (pds: string) => ({ handle: null, name: null, description: null, pds });
		mocks.readGroupLabels.mockResolvedValue(
			new Map([
				['did:plc:bad', at('https://blocked.example/')],
				['did:plc:ok', at('https://other.example')]
			])
		);
		try {
			const groups = await listOf(person(undefined, ['did:plc:bad', 'did:plc:ok', 'did:plc:new']));
			// A group the index never resolved is shown: its host is not known without a lookup.
			expect(groups?.map((g) => g.did)).toEqual(['did:plc:ok', 'did:plc:new']);
			expect(mocks.resolveGroup).not.toHaveBeenCalled();
			expect(mocks.actorGroups.mock.calls.map(([, origin]) => origin)).toEqual([HERE]);
		} finally {
			Reflect.deleteProperty(env, 'GROUP_HOSTS_BLOCKED');
		}
	});

	it('keeps a group they confirmed in when the host listed only part of their groups, or its held list did not come', async () => {
		mocks.heldAtGroupHost.mockResolvedValue(['did:plc:more']);
		mocks.actorGroups.mockResolvedValue({ groups: [group('did:plc:a')], cutOff: true });
		expect((await listOf(person(undefined, ['did:plc:more'])))?.map((g) => g.did)).toEqual([
			'did:plc:a',
			'did:plc:more'
		]);
		mocks.heldAtGroupHost.mockResolvedValue(null);
		mocks.actorGroups.mockResolvedValue({ groups: [], cutOff: false });
		expect((await listOf(person(undefined, ['did:plc:more'])))?.map((g) => g.did)).toEqual([
			'did:plc:more'
		]);
	});

	it('takes a host without the list as none from it, quietly', async () => {
		mocks.actorGroups.mockRejectedValue(
			new GroupsError('unavailable', 'no such method', {
				status: 501,
				error: 'MethodNotImplemented'
			})
		);
		const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
		expect(await listOf(person(undefined, []))).toEqual([]);
		expect(warned).not.toHaveBeenCalled();
	});

	it('works with no preferred host, from the groups they confirmed in', async () => {
		mocks.groupHostOrigin.mockReturnValue(null);
		expect((await listOf(person(undefined, ['did:plc:c'])))?.map((g) => g.did)).toEqual([
			'did:plc:c'
		]);
		expect(mocks.actorGroups).not.toHaveBeenCalled();
		expect(mocks.heldAtGroupHost).not.toHaveBeenCalled();
		expect(await yourGroups(person(`atproto ${YOURS}`))).toBeNull();
	});

	it(`waits on the host no longer than ${YOUR_GROUPS_LIMIT_MS} ms, and leaves out only its groups`, async () => {
		vi.useFakeTimers();
		try {
			vi.spyOn(console, 'info').mockImplementation(() => {});
			mocks.actorGroups.mockReturnValue(new Promise(() => {}));
			const pending = listOf(person(undefined, ['did:plc:c']));
			await vi.advanceTimersByTimeAsync(YOUR_GROUPS_LIMIT_MS);
			expect((await pending)?.map((g) => g.did)).toEqual(['did:plc:c']);
		} finally {
			vi.useRealTimers();
		}
	});
});
