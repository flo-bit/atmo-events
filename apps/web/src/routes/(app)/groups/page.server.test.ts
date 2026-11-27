import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';

const mocks = vi.hoisted(() => ({
	browseLinked: vi.fn(),
	available: vi.fn()
}));
const setHeaders = vi.fn();
vi.mock('#lib/groups/server/browse.js', () => ({ browseLinked: mocks.browseLinked }));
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
	mocks.browseLinked.mockResolvedValue([]);
});

describe('the groups list', () => {
	it('is never stored, since the person’s linked groups lead it', async () => {
		await load(request());
		expect(setHeaders).toHaveBeenCalledWith({ 'cache-control': 'no-store' });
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
			'That took too long, so nothing changed. Try again.'
		);
		expect((await load(request('?link=other-account'))).notice).toBe(
			'That approval was made by a different account, so nothing changed. Try again.'
		);
		// To someone who was signed out by the time they came back, which is not another account.
		expect((await load(request('?link=signed-out'))).notice).toBe(
			'You were signed out before that finished, so nothing changed. Sign in and try again.'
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

	it('shows a linker their linked groups, and no one else', async () => {
		const BOB = 'did:plc:bob';
		const linked = {
			did: 'did:plc:private',
			name: 'p.example',
			handle: 'p.example',
			description: null
		};
		mocks.browseLinked.mockImplementation(async (did: string) => (did === ALICE ? [linked] : []));
		expect(await load(request('', ALICE))).toMatchObject({ linked: [linked] });
		expect((await load(request('', BOB))).linked).toEqual([]);
		expect((await load(request())).linked).toEqual([]);
		expect(mocks.browseLinked.mock.calls.map(([did]) => did)).toEqual([ALICE, BOB]);
	});

	it('says when the linked groups could not be loaded, rather than none', async () => {
		expect(await load(request('', ALICE))).toMatchObject({ linkedUnavailable: false });
		mocks.browseLinked.mockResolvedValue(null);
		expect(await load(request('', ALICE))).toMatchObject({
			linked: [],
			linkedUnavailable: true
		});
	});
});
