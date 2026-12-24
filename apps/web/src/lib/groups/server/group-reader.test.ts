import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { GUEST_SCOPE } from '#lib/private-events/scopes.js';
import { fakeCalendar, GROUP, HOST } from './__fixtures__/group-calendar';

const mocks = vi.hoisted(() => ({ networkFetch: vi.fn<typeof fetch>() }));
vi.mock('#lib/atproto/network.js', () => ({
	atprotoNetwork: () => ({
		fetch: (input: RequestInfo | URL, init?: RequestInit) => mocks.networkFetch(input, init),
		isolated: false,
		assertUrl: () => {}
	})
}));
vi.mock('@svelte-atproto/oauth/network', async () => {
	const { didDocument } = await import('./__fixtures__/group-calendar');
	return {
		createDidDocumentResolver: () => ({ resolve: async (did: string) => didDocument(did) }),
		createHandleResolver: () => ({ resolve: async () => null }),
		createActorResolver: () => ({ resolve: vi.fn() })
	};
});

import { isMember } from './group-reader';
import { forgetGroups } from './groups';

const BOB = 'did:plc:bob';
const AT = { did: GROUP, origin: HOST };
let calendar: ReturnType<typeof fakeCalendar>;
const bob = () => ({ did: BOB, scope: GUEST_SCOPE, handle: calendar.personHandle(BOB) }) as never;

beforeEach(() => {
	forgetGroups();
	Object.assign(env, { GROUP_HOST_URL: HOST });
	calendar = fakeCalendar();
	mocks.networkFetch.mockReset().mockImplementation(calendar.fetch);
});

describe('whether the host counts them a member now', () => {
	it('is yes with a membership there', async () => {
		calendar.state.membersSpaceReaders.add(BOB);
		calendar.state.memberships.set(BOB, ['member']);
		expect(await isMember(bob(), AT)).toBe(true);
	});

	it('is no when the host lets them read the members space and has no membership of theirs', async () => {
		calendar.state.membersSpaceReaders.add(BOB);
		calendar.state.memberships.delete(BOB);
		expect(await isMember(bob(), AT)).toBe(false);
	});

	it('is no when the host refuses them the members space', async () => {
		calendar.state.membersSpaceReaders.delete(BOB);
		expect(await isMember(bob(), AT)).toBe(false);
	});

	it('is not answered while the host is down', async () => {
		mocks.networkFetch.mockImplementation(async () => new Response(null, { status: 503 }));
		await expect(isMember(bob(), AT)).rejects.toMatchObject({ kind: 'unavailable' });
	});
});
