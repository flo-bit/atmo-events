import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';

const mocks = vi.hoisted(() => ({
	resolveGroup: vi.fn(),
	isDeclared: vi.fn(),
	available: vi.fn(),
	startGroupLink: vi.fn(),
	finishGroupLink: vi.fn(),
	hasGroupSession: vi.fn(),
	groupHostInfo: vi.fn()
}));
vi.mock('#lib/groups/server/groups.js', async (actual) => {
	const real = await actual<typeof import('#lib/groups/server/groups.js')>();
	return { ...real, groups: () => ({ ...real.groups(), hostInfo: mocks.groupHostInfo }) };
});
vi.mock('#lib/groups/server/group.js', () => ({
	resolveGroup: mocks.resolveGroup,
	isDeclared: mocks.isDeclared
}));
vi.mock('#lib/groups/server/sign-in.js', () => ({
	linkDestination: (value: unknown) => (value === 'post' ? 'post' : undefined),
	groupSignInAvailable: mocks.available,
	startGroupLink: mocks.startGroupLink,
	finishGroupLink: mocks.finishGroupLink,
	hasGroupSession: mocks.hasGroupSession
}));

import { GroupsError } from '@atmo-dev/groups';
import { POST } from './link/+server';
import { GET } from './callback/+server';

const GROUP = 'did:plc:group';
const ALICE = 'did:plc:alice';

function linkRequest(group: string, did: string | null, then?: string) {
	const body = new FormData();
	body.set('group', group);
	if (then !== undefined) body.set('then', then);
	return {
		request: new Request('https://atmo.example/oauth/group/link', { method: 'POST', body }),
		locals: { did }
	} as unknown as Parameters<typeof POST>[0];
}

const callback = (did: string | null) =>
	({
		url: new URL('https://atmo.example/oauth/group/callback?state=s&code=c'),
		locals: { did }
	}) as unknown as Parameters<typeof GET>[0];

beforeEach(() => {
	vi.resetAllMocks();
	mocks.available.mockReturnValue(true);
	Object.assign(env, { GROUP_HOST_URL: 'https://h.example' });
	Reflect.deleteProperty(env, 'GROUP_HOSTS_BLOCKED');
	mocks.resolveGroup.mockResolvedValue({
		did: GROUP,
		handle: 'knit.example',
		pds: 'https://h.example'
	});
	mocks.hasGroupSession.mockResolvedValue(false);
	mocks.isDeclared.mockResolvedValue(true);
	mocks.groupHostInfo.mockImplementation(async (origin: string) => ({
		origin,
		did: `did:web:${new URL(origin).host}`
	}));
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('with groups off', () => {
	it('answers 404 to the link and the callback', async () => {
		mocks.available.mockReturnValue(false);
		await expect(POST(linkRequest(GROUP, ALICE))).rejects.toMatchObject({ status: 404 });
		await expect(GET(callback(ALICE))).rejects.toMatchObject({ status: 404 });
		expect(mocks.startGroupLink).not.toHaveBeenCalled();
		expect(mocks.finishGroupLink).not.toHaveBeenCalled();
	});
});

describe('starting a link', () => {
	it('sends a signed-out browser to sign in first', async () => {
		await expect(POST(linkRequest(GROUP, null))).rejects.toMatchObject({
			status: 303,
			location: '/login'
		});
		expect(mocks.startGroupLink).not.toHaveBeenCalled();
	});

	it('starts a link for a group at any group host, not only the one the site names', async () => {
		mocks.resolveGroup.mockResolvedValue({
			did: GROUP,
			handle: null,
			pds: 'https://other.example'
		});
		mocks.startGroupLink.mockResolvedValue(new URL('https://other.example/oauth/authorize?x=1'));
		await expect(POST(linkRequest('@knit.example', ALICE))).rejects.toMatchObject({
			location: 'https://other.example/oauth/authorize?x=1'
		});
		expect(mocks.resolveGroup).toHaveBeenCalledWith('knit.example');
		expect(mocks.groupHostInfo).toHaveBeenCalledWith('https://other.example');
		expect(mocks.startGroupLink).toHaveBeenCalledWith(GROUP, ALICE, undefined);
	});

	it.each([
		['no group at all', null],
		['a server that is no group host this site asks', 'http://10.0.0.1'],
		['a server on localhost', 'https://localhost']
	])('refuses %s', async (_why, pds) => {
		mocks.resolveGroup.mockResolvedValue(pds ? { did: GROUP, handle: null, pds } : null);
		await expect(POST(linkRequest(GROUP, ALICE))).rejects.toMatchObject({
			location: '/groups?link=not-here'
		});
		expect(mocks.startGroupLink).not.toHaveBeenCalled();
	});

	it('refuses an account at a server that is no group host, as joining does', async () => {
		mocks.groupHostInfo.mockRejectedValue(
			new GroupsError('not-a-group-host', 'names no #atgrp service there')
		);
		for (const then of [undefined, 'post']) {
			await expect(POST(linkRequest(GROUP, ALICE, then))).rejects.toMatchObject({
				location: '/groups?link=not-here'
			});
		}
		expect(mocks.groupHostInfo).toHaveBeenCalledWith('https://h.example');
		expect(mocks.startGroupLink).not.toHaveBeenCalled();
	});

	it("starts no link when the host can't be checked, and says so as when it can't be reached", async () => {
		mocks.groupHostInfo.mockRejectedValue(new Error('timed out'));
		await expect(POST(linkRequest(GROUP, ALICE, 'post'))).rejects.toMatchObject({
			location: `/groups/${GROUP}?link=unreachable`
		});
		expect(mocks.startGroupLink).not.toHaveBeenCalled();
	});

	it('refuses a group at a blocked host, and says so', async () => {
		Object.assign(env, { GROUP_HOSTS_BLOCKED: 'https://h.example' });
		await expect(POST(linkRequest(GROUP, ALICE))).rejects.toMatchObject({
			location: '/groups?link=blocked'
		});
		expect(mocks.startGroupLink).not.toHaveBeenCalled();
	});

	it("sends the browser to the group's host for the signed-in person", async () => {
		mocks.startGroupLink.mockResolvedValue(new URL('https://h.example/oauth/authorize?x=1'));
		await expect(POST(linkRequest(GROUP, ALICE))).rejects.toMatchObject({
			status: 303,
			location: 'https://h.example/oauth/authorize?x=1'
		});
		expect(mocks.startGroupLink).toHaveBeenCalledWith(GROUP, ALICE, undefined);
	});

	it('passes on where to go once approved', async () => {
		mocks.startGroupLink.mockResolvedValue(new URL('https://h.example/oauth/authorize?x=1'));
		await expect(POST(linkRequest(GROUP, ALICE, 'post'))).rejects.toMatchObject({ status: 303 });
		expect(mocks.startGroupLink).toHaveBeenLastCalledWith(GROUP, ALICE, 'post');
	});

	it("goes back to the group's page when the host can't be reached, for someone asking to post in a declared group", async () => {
		mocks.startGroupLink.mockRejectedValue(new Error('timed out'));
		await expect(POST(linkRequest(GROUP, ALICE, 'post'))).rejects.toMatchObject({
			location: `/groups/${GROUP}?link=unreachable`
		});
		expect(mocks.isDeclared).toHaveBeenCalledWith(GROUP);
	});

	it("goes back to the groups list when the host can't be reached, for someone asking to post in a group that isn't declared, unless they hold a link", async () => {
		mocks.startGroupLink.mockRejectedValue(new Error('timed out'));
		mocks.isDeclared.mockResolvedValue(false);
		await expect(POST(linkRequest(GROUP, ALICE, 'post'))).rejects.toMatchObject({
			location: '/groups?link=unreachable'
		});
		// Nor can the page be shown while the index can't say.
		mocks.isDeclared.mockRejectedValue(new Error('down'));
		await expect(POST(linkRequest(GROUP, ALICE, 'post'))).rejects.toMatchObject({
			location: '/groups?link=unreachable'
		});
		mocks.hasGroupSession.mockResolvedValue(true);
		await expect(POST(linkRequest(GROUP, ALICE, 'post'))).rejects.toMatchObject({
			location: `/groups/${GROUP}?link=unreachable`
		});
	});

	it("goes back to the groups list when the host can't be reached, or to the group's page for someone it links", async () => {
		mocks.startGroupLink.mockRejectedValue(new Error('timed out'));
		await expect(POST(linkRequest(GROUP, ALICE))).rejects.toMatchObject({
			location: '/groups?link=unreachable'
		});
		mocks.hasGroupSession.mockResolvedValue(true);
		await expect(POST(linkRequest(GROUP, ALICE))).rejects.toMatchObject({
			location: `/groups/${GROUP}?link=unreachable`
		});
		expect(mocks.hasGroupSession).toHaveBeenCalledWith(GROUP, ALICE);
	});
});

describe('the callback', () => {
	it('opens the group once it is linked', async () => {
		mocks.finishGroupLink.mockResolvedValue({ ok: true, groupDid: GROUP });
		await expect(GET(callback(ALICE))).rejects.toMatchObject({
			location: `/groups/${GROUP}?link=linked`
		});
		// Who is signed in is the sign-in library's to read, from the request.
		expect(mocks.finishGroupLink.mock.calls[0]).toHaveLength(1);
	});

	it('opens the form for a new event as the group, once approved for posting', async () => {
		mocks.finishGroupLink.mockResolvedValue({
			ok: true,
			groupDid: GROUP,
			then: 'post',
			canPost: true
		});
		await expect(GET(callback(ALICE))).rejects.toMatchObject({
			location: `/groups/${GROUP}/events/new`
		});
	});

	it("goes back to the group's page, to say so, when the approval doesn't let atmo post", async () => {
		mocks.finishGroupLink.mockResolvedValue({
			ok: true,
			groupDid: GROUP,
			then: 'post',
			canPost: false
		});
		await expect(GET(callback(ALICE))).rejects.toMatchObject({
			location: `/groups/${GROUP}?link=linked`
		});
	});

	it("goes back to the group's page, to say what to do next, when a link that could not post was dropped", async () => {
		mocks.finishGroupLink.mockResolvedValue({
			ok: true,
			groupDid: GROUP,
			then: 'post',
			canPost: false,
			dropped: true
		});
		await expect(GET(callback(ALICE))).rejects.toMatchObject({
			location: `/groups/${GROUP}?link=no-posting`
		});
	});

	it('says on the list, which leads with the link kept, when approving again could not post', async () => {
		mocks.finishGroupLink.mockResolvedValue({
			ok: true,
			groupDid: GROUP,
			then: 'post',
			canPost: false,
			kept: true
		});
		await expect(GET(callback(ALICE))).rejects.toMatchObject({
			location: '/groups?link=no-posting'
		});
	});

	it("says so on the list instead when, without the link, the group's page would be a 404", async () => {
		const dropped = { ok: true, groupDid: GROUP, then: 'post', canPost: false, dropped: true };
		mocks.finishGroupLink.mockResolvedValue(dropped);
		mocks.isDeclared.mockResolvedValueOnce(false);
		await expect(GET(callback(ALICE))).rejects.toMatchObject({
			location: '/groups?link=no-posting'
		});
		expect(mocks.isDeclared).toHaveBeenCalledWith(GROUP);
		// Nor can the page be shown while the index can't say.
		mocks.isDeclared.mockRejectedValueOnce(new Error('down'));
		await expect(GET(callback(ALICE))).rejects.toMatchObject({
			location: '/groups?link=no-posting'
		});
	});

	it("goes back to the group's page on a refusal to someone who asked there to post", async () => {
		mocks.finishGroupLink.mockResolvedValue({
			ok: false,
			groupDid: GROUP,
			then: 'post',
			reason: 'denied'
		});
		await expect(GET(callback(ALICE))).rejects.toMatchObject({
			location: `/groups/${GROUP}?link=declined`
		});
	});

	it("goes back to the list on a refusal to someone who asked to post in a group that isn't declared, unless they hold a link", async () => {
		mocks.finishGroupLink.mockResolvedValue({
			ok: false,
			groupDid: GROUP,
			then: 'post',
			reason: 'denied'
		});
		mocks.isDeclared.mockResolvedValue(false);
		await expect(GET(callback(ALICE))).rejects.toMatchObject({
			location: '/groups?link=failed'
		});
		expect(mocks.isDeclared).toHaveBeenCalledWith(GROUP);
		// Nor can the page be shown while the index can't say.
		mocks.isDeclared.mockRejectedValue(new Error('down'));
		await expect(GET(callback(ALICE))).rejects.toMatchObject({
			location: '/groups?link=failed'
		});
		mocks.hasGroupSession.mockResolvedValue(true);
		await expect(GET(callback(ALICE))).rejects.toMatchObject({
			location: `/groups/${GROUP}?link=declined`
		});
	});

	it("goes back to the list on a refusal, since the group's page may be a 404", async () => {
		mocks.finishGroupLink.mockResolvedValue({ ok: false, groupDid: GROUP, reason: 'x' });
		await expect(GET(callback(ALICE))).rejects.toMatchObject({
			location: '/groups?link=failed'
		});
	});

	it('says on the list when it took too long, or the host gave no answer', async () => {
		mocks.finishGroupLink.mockResolvedValue({
			ok: false,
			groupDid: null,
			cause: 'expired',
			reason: 'x'
		});
		await expect(GET(callback(ALICE))).rejects.toMatchObject({
			location: '/groups?link=expired'
		});
		const unreachable = { ok: false, groupDid: GROUP, cause: 'unreachable', reason: 'x' };
		mocks.finishGroupLink.mockResolvedValue(unreachable);
		await expect(GET(callback(ALICE))).rejects.toMatchObject({
			location: '/groups?link=unreachable'
		});
		// On the group's page, to someone who asked there to post, or whose link it was approving again.
		mocks.finishGroupLink.mockResolvedValue({ ...unreachable, then: 'post' });
		await expect(GET(callback(ALICE))).rejects.toMatchObject({
			location: `/groups/${GROUP}?link=unreachable`
		});
		mocks.finishGroupLink.mockResolvedValue(unreachable);
		mocks.hasGroupSession.mockResolvedValue(true);
		await expect(GET(callback(ALICE))).rejects.toMatchObject({
			location: `/groups/${GROUP}?link=unreachable`
		});
	});

	it('says on the list that they were signed out by the time the group host sent them back', async () => {
		mocks.finishGroupLink.mockResolvedValue({
			ok: false,
			groupDid: GROUP,
			cause: 'signed-out',
			reason: 'x'
		});
		await expect(GET(callback(null))).rejects.toMatchObject({
			status: 303,
			location: '/groups?link=signed-out'
		});
		expect(mocks.hasGroupSession).not.toHaveBeenCalled();
	});

	it('says on the list when a different account finished it, even to one holding a link', async () => {
		mocks.finishGroupLink.mockResolvedValue({
			ok: false,
			groupDid: GROUP,
			cause: 'other-account',
			reason: 'x'
		});
		mocks.hasGroupSession.mockResolvedValue(true);
		await expect(GET(callback(ALICE))).rejects.toMatchObject({
			location: '/groups?link=other-account'
		});
	});

	it('says on the list when the host did not say who approved, even to one holding a link', async () => {
		mocks.finishGroupLink.mockResolvedValue({
			ok: false,
			groupDid: GROUP,
			cause: 'no-approver',
			reason: 'x'
		});
		mocks.hasGroupSession.mockResolvedValue(true);
		await expect(GET(callback(ALICE))).rejects.toMatchObject({
			location: '/groups?link=no-approver'
		});
	});

	it("goes back to the group's page on a refusal to someone whose link it was approving again", async () => {
		mocks.finishGroupLink.mockResolvedValue({ ok: false, groupDid: GROUP, reason: 'denied' });
		mocks.hasGroupSession.mockResolvedValue(true);
		await expect(GET(callback(ALICE))).rejects.toMatchObject({
			location: `/groups/${GROUP}?link=not-approved`
		});
		expect(mocks.hasGroupSession).toHaveBeenCalledWith(GROUP, ALICE);
	});

	it('says so when another group was approved than the one asked for', async () => {
		mocks.finishGroupLink.mockResolvedValue({
			ok: false,
			groupDid: GROUP,
			approvedAs: 'did:plc:other',
			reason: 'x'
		});
		await expect(GET(callback(ALICE))).rejects.toMatchObject({
			location: '/groups?link=other-group'
		});
	});
});
