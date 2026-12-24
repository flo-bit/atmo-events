import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';

const mocks = vi.hoisted(() => ({
	browseServers: vi.fn(),
	listGroups: vi.fn(),
	browseLinked: vi.fn(),
	yourGroups: vi.fn(),
	available: vi.fn(),
	callerSession: vi.fn()
}));
const setHeaders = vi.fn();
vi.mock('#lib/groups/server/browse.js', () => ({
	browseServers: mocks.browseServers,
	browseLinked: mocks.browseLinked,
	yourGroups: mocks.yourGroups
}));
vi.mock('#lib/groups/server/groups-list.js', () => ({ listGroups: mocks.listGroups }));
vi.mock('#lib/private-events/server/caller.js', () => ({ callerSession: mocks.callerSession }));
vi.mock('#lib/groups/server/sign-in.js', () => ({ groupSignInAvailable: mocks.available }));
import { load } from './+page.server';

const ALICE = 'did:plc:alice';
const request = (query = '', did: string | null = null) =>
	({
		locals: { did, session: did ? {} : null },
		url: new URL(`https://atmo.example/groups${query}`),
		setHeaders
	}) as unknown as Parameters<typeof load>[0];

beforeEach(() => {
	vi.resetAllMocks();
	setHeaders.mockClear();
	Object.assign(env, { GROUP_HOST_URL: 'https://host.example' });
	mocks.listGroups.mockResolvedValue({ groups: [{ did: 'did:plc:soon' }], cursor: '24' });
	mocks.browseServers.mockResolvedValue({
		servers: [{ server: 'https://pds.example', host: 'pds.example', groups: 4, upcoming: 1 }],
		unavailable: false
	});
	mocks.browseLinked.mockResolvedValue([]);
});

describe('the groups list', () => {
	it('lists the groups of every host by default, a page at a time', async () => {
		const page = await load(request('?cursor=24'));
		expect(mocks.listGroups).toHaveBeenCalledWith({ query: null, cursor: '24', host: null });
		expect(mocks.browseServers).not.toHaveBeenCalled();
		expect(page).toMatchObject({
			pageTitle: 'Groups',
			view: 'directory',
			server: null,
			q: null,
			directory: [{ did: 'did:plc:soon' }],
			directoryUnavailable: false,
			servers: [],
			groups: [],
			cursor: '24'
		});
	});

	it('says the groups list could not be read, rather than that there are no groups', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.listGroups.mockRejectedValue(new Error('D1 down at://did:plc:secret'));
		const page = await load(request());
		expect(page).toMatchObject({ directory: [], directoryUnavailable: true, cursor: null });
		expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('secret');
	});

	it('lists the servers, with their counts, only for "by host"', async () => {
		const page = await load(request('?by=host'));
		expect(mocks.listGroups).not.toHaveBeenCalled();
		expect(page).toMatchObject({
			pageTitle: 'Groups by host',
			view: 'host',
			directory: [],
			servers: [{ server: 'https://pds.example', groups: 4, upcoming: 1 }],
			serversUnavailable: false
		});
		mocks.browseServers.mockResolvedValue({ servers: [], unavailable: true });
		expect(await load(request('?by=host'))).toMatchObject({
			servers: [],
			serversUnavailable: true
		});
	});

	it('is never stored, since the person’s own groups lead it', async () => {
		await load(request());
		expect(setHeaders).toHaveBeenCalledWith({ 'cache-control': 'no-store' });
		await load(request('?server=https%3A%2F%2Fpds.example&q=knit'));
		expect(setHeaders).toHaveBeenLastCalledWith({ 'cache-control': 'no-store' });
	});

	it("shows one server's groups from the same list, for an origin, and is a 404 for anything else", async () => {
		const page = await load(request('?server=https%3A%2F%2Fpds.example&cursor=24'));
		expect(mocks.listGroups).toHaveBeenCalledWith({
			query: null,
			cursor: '24',
			host: 'https://pds.example'
		});
		expect(mocks.browseServers).not.toHaveBeenCalled();
		expect(page).toMatchObject({
			pageTitle: 'Groups at pds.example',
			view: 'server',
			server: { origin: 'https://pds.example', host: 'pds.example' },
			directory: [],
			directoryUnavailable: false,
			servers: [],
			groups: [{ did: 'did:plc:soon' }],
			cursor: '24',
			unavailable: false
		});

		for (const server of ['', 'pds.example', 'https://pds.example/', 'ftp://pds.example']) {
			await expect(load(request(`?${new URLSearchParams({ server })}`))).rejects.toMatchObject({
				status: 404
			});
		}
	});

	it("searches every host's groups or one server's with the same search, and reads a blank search as none", async () => {
		const page = await load(request(`?${new URLSearchParams({ q: '  @Knit ' })}`));
		expect(mocks.listGroups).toHaveBeenLastCalledWith({ query: 'Knit', cursor: null, host: null });
		expect(page).toMatchObject({ q: 'Knit', server: null, directory: [{ did: 'did:plc:soon' }] });

		await load(request(`?${new URLSearchParams({ q: ' @Knit ', server: 'https://pds.example' })}`));
		expect(mocks.listGroups).toHaveBeenLastCalledWith({
			query: 'Knit',
			cursor: null,
			host: 'https://pds.example'
		});

		mocks.listGroups.mockClear();
		expect(await load(request('?q=%20%20'))).toMatchObject({ q: null });
		expect(mocks.listGroups).toHaveBeenCalledWith({ query: null, cursor: null, host: null });
	});

	it("says one server's groups could not be read, rather than that it has none", async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.listGroups.mockRejectedValue(new Error('D1 down at://did:plc:secret'));
		const page = await load(request('?server=https%3A%2F%2Fpds.example'));
		expect(page).toMatchObject({
			groups: [],
			unavailable: true,
			cursor: null,
			directoryUnavailable: false
		});
		expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('secret');
	});

	it('says they left a group, back from leaving one they no longer see', async () => {
		expect((await load(request('?left'))).notice).toBe('You left that group.');
	});

	it('shows only its own notices, so a made-up ?link= is no notice at all', async () => {
		expect((await load(request('?link=failed'))).notice).toEqual(expect.any(String));
		expect((await load(request('?link=other-group'))).notice).toMatch(/not the one/);
		expect((await load(request('?link=no-posting'))).notice).toMatch(
			/role in that group doesn't include posting/
		);
		// A host that gave no answer, and an approval that took too long, are not refusals.
		expect((await load(request('?link=unreachable'))).notice).toBe(
			"The group host couldn't be reached, so nothing changed. Try again shortly."
		);
		expect((await load(request('?link=expired'))).notice).toBe(
			'That approval didn’t go through, so nothing changed. Try again from here.'
		);
		expect((await load(request('?link=no-approver'))).notice).toBe(
			"That group host didn't say who approved, so atmo can't use the approval. Nothing changed."
		);
		expect((await load(request('?link=other-account'))).notice).toBe(
			'That approval was made by a different account, so nothing changed. Try again.'
		);
		// To someone who was signed out by the time they came back, which is not another account.
		expect((await load(request('?link=signed-out'))).notice).toBe(
			'You were signed out before that finished, so nothing changed. Sign in and try again.'
		);
		expect((await load(request('?link=blocked'))).notice).toBe(
			'Groups at that group host can’t be used on this site.'
		);
		expect((await load(request('?link=not-here'))).notice).toBe(
			'That isn’t a group at a group host atmo can use.'
		);
		for (const link of ['toString', 'constructor', '__proto__', 'nope']) {
			expect((await load(request(`?link=${link}`))).notice).toBeNull();
		}
	});
});

describe('making a group from the list', () => {
	const signedIn = () =>
		({
			locals: { did: 'did:plc:alice' },
			url: new URL('https://atmo.example/groups'),
			setHeaders
		}) as unknown as Parameters<typeof load>[0];

	it("points at the group host's own page for making one", async () => {
		mocks.available.mockReturnValue(true);
		expect(await load(signedIn())).toMatchObject({ newGroupUrl: 'https://host.example/new' });
	});

	it('offers none to make with groups on and no group host preferred, and still lists groups', async () => {
		mocks.available.mockReturnValue(true);
		Reflect.deleteProperty(env, 'GROUP_HOST_URL');
		Object.assign(env, { GROUPS: 'true' });
		try {
			expect(await load(signedIn())).toMatchObject({ newGroupUrl: null, canLink: true });
		} finally {
			Reflect.deleteProperty(env, 'GROUPS');
		}
	});

	it("leads with the person's own groups, on the whole list's first page only", async () => {
		const person = { did: ALICE, scope: 'atproto', handle: vi.fn() };
		mocks.callerSession.mockResolvedValue(person);
		mocks.yourGroups.mockResolvedValue([
			{ did: 'did:plc:group', name: 'Knitters', handle: 'knit.example' }
		]);
		expect(await load(request('', ALICE))).toMatchObject({
			yourGroups: [{ did: 'did:plc:group', name: 'Knitters' }],
			access: 'ask'
		});
		expect(mocks.yourGroups).toHaveBeenCalledWith(person);

		mocks.yourGroups.mockClear();
		expect(await load(request('?cursor=c', ALICE))).toMatchObject({ yourGroups: null });
		expect(await load(request('?server=https%3A%2F%2Fpds.example', ALICE))).toMatchObject({
			yourGroups: null
		});
		expect(await load(request('?q=knit', ALICE))).toMatchObject({ yourGroups: null });
		expect(mocks.yourGroups).not.toHaveBeenCalled();
	});

	it('shows a linker their linked groups without the membership permission, and no one else', async () => {
		const BOB = 'did:plc:bob';
		const linked = {
			did: 'did:plc:private',
			name: 'p.example',
			handle: 'p.example',
			description: null
		};
		mocks.browseLinked.mockImplementation(async (did: string) => (did === ALICE ? [linked] : []));
		// A sign-in without the permission that lists a person's groups at the host.
		mocks.callerSession.mockImplementation(async () => ({ scope: 'atproto', handle: vi.fn() }));
		mocks.yourGroups.mockResolvedValue(null);
		expect(await load(request('', ALICE))).toMatchObject({ yourGroups: null, linked: [linked] });
		expect((await load(request('', BOB))).linked).toEqual([]);
		expect((await load(request())).linked).toEqual([]);
		expect(mocks.browseLinked.mock.calls.map(([did]) => did)).toEqual([ALICE, BOB]);
		// Only on the whole list's first page.
		expect((await load(request('?q=knit', ALICE))).linked).toEqual([]);
	});

	it('says when the linked groups or the servers could not be loaded, rather than none', async () => {
		expect(await load(request('', ALICE))).toMatchObject({
			linkedUnavailable: false,
			serversUnavailable: false
		});
		mocks.browseLinked.mockResolvedValue(null);
		expect(await load(request('', ALICE))).toMatchObject({
			linked: [],
			linkedUnavailable: true
		});
	});

	it('shows a group once, in "Your groups", and not again in the directory below', async () => {
		mocks.callerSession.mockResolvedValue({ did: ALICE, scope: 'atproto', handle: vi.fn() });
		mocks.yourGroups.mockResolvedValue([{ did: 'did:plc:soon', name: 'Soon', handle: null }]);
		mocks.listGroups.mockResolvedValue({
			groups: [{ did: 'did:plc:soon' }, { did: 'did:plc:other' }],
			cursor: null
		});
		expect((await load(request('', ALICE))).directory).toEqual([{ did: 'did:plc:other' }]);
	});

	it('shows a linked group once, in "Your groups", when that lists it', async () => {
		mocks.callerSession.mockResolvedValue({ did: ALICE, scope: 'atproto', handle: vi.fn() });
		mocks.yourGroups.mockResolvedValue([{ did: 'did:plc:a', name: 'A', handle: 'a.example' }]);
		mocks.browseLinked.mockResolvedValue([
			{ did: 'did:plc:a', name: 'A', handle: 'a.example', description: null },
			{ did: 'did:plc:b', name: 'B', handle: 'b.example', description: null }
		]);
		const page = await load(request('', ALICE));
		expect(page.linked.map((group) => group.did)).toEqual(['did:plc:b']);
	});

	it("says the person's groups could not be loaded when the group host did not answer", async () => {
		mocks.callerSession.mockResolvedValue({ did: ALICE, scope: 'atproto', handle: vi.fn() });
		mocks.yourGroups.mockResolvedValue('unavailable');
		expect(await load(request('', ALICE))).toMatchObject({
			yourGroups: null,
			yourGroupsUnavailable: true
		});
	});

	it('asks a signed-out visitor nothing', async () => {
		expect(await load(request())).toMatchObject({ yourGroups: null, access: null });
		expect(mocks.callerSession).not.toHaveBeenCalled();
	});
});
