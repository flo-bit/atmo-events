import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { memoryKV, type MemoryKV } from './__fixtures__/kv';
import { MEMBERS_ONLY_SCOPES } from '../scopes';

const mocks = vi.hoisted(() => ({
	/** Who is signed in on the request. */
	signedIn: { did: null as string | null },
	delegated: {
		start: vi.fn(),
		finish: vi.fn(),
		has: vi.fn(),
		restore: vi.fn(),
		list: vi.fn(),
		revoke: vi.fn()
	},
	forgetHeldAtGroupHost: vi.fn(),
	clearRoleDropNote: vi.fn()
}));

vi.mock('$app/server', () => ({
	getRequestEvent: () => ({ locals: { did: mocks.signedIn.did } })
}));
// The sign-in library's delegated sessions, which have tests of their own: these are of what this
// site makes of their answers.
vi.mock('#lib/atproto/server/oauth.js', () => ({
	getAuth: () => ({ delegated: mocks.delegated })
}));
vi.mock('./group', () => ({ forgetHeldAtGroupHost: mocks.forgetHeldAtGroupHost }));
vi.mock('./role-note', () => ({ clearRoleDropNote: mocks.clearRoleDropNote }));

import {
	finishGroupLink,
	groupHandle,
	groupSession,
	groupSignInAvailable,
	hasGroupSession,
	linkedGroups,
	notePostRefused,
	postRefused,
	startGroupLink,
	unlinkGroup
} from './sign-in';

const ALICE = 'did:plc:alice';
const BOB = 'did:plc:bob';
const GROUP = 'did:plc:group';
const params = (state = 's1') => new URLSearchParams({ state, code: 'c' });
/** What a host grants a link that may post the group's public events. */
const POSTS = [
	'atproto',
	'repo:community.lexicon.calendar.event?action=create&action=update&action=delete'
];
/** What it grants a link that may only turn the group's members-only events on. */
const TURNS_ON = [
	'atproto',
	MEMBERS_ONLY_SCOPES[0].replace('authority=self', `authority=${GROUP}`)
];

beforeEach(() => {
	vi.resetAllMocks();
	mocks.signedIn.did = ALICE;
	mocks.forgetHeldAtGroupHost.mockResolvedValue(undefined);
	mocks.clearRoleDropNote.mockResolvedValue(undefined);
	mocks.delegated.has.mockResolvedValue(false);
	Object.assign(env, {
		OAUTH_PUBLIC_URL: 'https://atmo.example',
		CLIENT_ASSERTION_KEY: JSON.stringify({ kty: 'EC', kid: 'k' }),
		OAUTH_STATES: memoryKV(),
		GROUP_HOST_URL: 'https://host.example'
	});
	Reflect.deleteProperty(env, 'GROUPS');
});

describe('availability', () => {
	it.each(['OAUTH_PUBLIC_URL', 'CLIENT_ASSERTION_KEY', 'OAUTH_STATES', 'GROUP_HOST_URL'])(
		'is off without %s',
		(name) => {
			Reflect.deleteProperty(env, name);
			expect(groupSignInAvailable()).toBe(false);
		}
	);

	it('is on with groups turned on and no group host preferred', () => {
		Reflect.deleteProperty(env, 'GROUP_HOST_URL');
		Object.assign(env, { GROUPS: 'true' });
		expect(groupSignInAvailable()).toBe(true);
	});
});

describe('startGroupLink', () => {
	beforeEach(() => {
		mocks.delegated.start.mockResolvedValue({
			url: 'https://host.example/oauth/authorize?request_uri=x'
		});
	});

	it('authorizes as the group, for the person signed in, and gives where to send the browser', async () => {
		const url = await startGroupLink(GROUP, ALICE);
		expect(url.href).toBe('https://host.example/oauth/authorize?request_uri=x');
		// Nothing names the person: the library takes them from the request.
		expect(mocks.delegated.start).toHaveBeenCalledExactlyOnceWith({ account: GROUP });
	});

	it('notes where to go once approved, from a fixed set only', async () => {
		await startGroupLink(GROUP, ALICE, 'post');
		expect(mocks.delegated.start).toHaveBeenLastCalledWith({
			account: GROUP,
			state: { then: 'post' }
		});
		await startGroupLink(GROUP, ALICE, 'https://evil.example' as never);
		expect(mocks.delegated.start).toHaveBeenLastCalledWith({ account: GROUP });
	});

	it('starts nothing for anyone but the person signed in', async () => {
		await expect(startGroupLink(GROUP, BOB)).rejects.toThrow('only for the person signed in');
		mocks.signedIn.did = null;
		await expect(startGroupLink(GROUP, ALICE)).rejects.toThrow('only for the person signed in');
		expect(mocks.delegated.start).not.toHaveBeenCalled();
	});
});

describe('finishGroupLink', () => {
	it('links the group, and says where the link was started to go', async () => {
		mocks.delegated.finish.mockResolvedValue({
			ok: true,
			owner: ALICE,
			account: GROUP,
			scope: POSTS,
			state: { then: 'post' }
		});
		const query = params();
		expect(await finishGroupLink(query)).toEqual({
			ok: true,
			groupDid: GROUP,
			then: 'post',
			canPost: true
		});
		expect(mocks.delegated.finish).toHaveBeenCalledExactlyOnceWith(query);

		mocks.delegated.finish.mockResolvedValue({
			ok: true,
			owner: ALICE,
			account: GROUP,
			scope: POSTS
		});
		expect(await finishGroupLink(params())).toEqual({ ok: true, groupDid: GROUP, canPost: true });
	});

	it('says one that may only turn members-only events on cannot post yet', async () => {
		mocks.delegated.finish.mockResolvedValue({
			ok: true,
			owner: ALICE,
			account: GROUP,
			scope: TURNS_ON,
			state: { then: 'post' }
		});
		expect(await finishGroupLink(params())).toEqual({
			ok: true,
			groupDid: GROUP,
			then: 'post',
			canPost: false
		});
	});

	it('takes no destination it does not know from the stored state', async () => {
		mocks.delegated.finish.mockResolvedValue({
			ok: true,
			owner: ALICE,
			account: GROUP,
			scope: POSTS,
			state: { then: 'https://evil.example' }
		});
		expect(await finishGroupLink(params())).not.toHaveProperty('then');
	});

	it('clears the note of an earlier drop for the role, for that person and group only, and forgets the list of groups at the host', async () => {
		mocks.delegated.finish.mockResolvedValue({
			ok: true,
			owner: ALICE,
			account: GROUP,
			scope: POSTS
		});
		await finishGroupLink(params());
		expect(mocks.clearRoleDropNote).toHaveBeenCalledExactlyOnceWith(GROUP, ALICE);
		expect(mocks.forgetHeldAtGroupHost).toHaveBeenCalledTimes(1);
	});

	it('still links the group when neither can be done', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		mocks.clearRoleDropNote.mockRejectedValue(new Error('KV unavailable'));
		mocks.forgetHeldAtGroupHost.mockRejectedValue(new Error('KV unavailable'));
		mocks.delegated.finish.mockResolvedValue({
			ok: true,
			owner: ALICE,
			account: GROUP,
			scope: POSTS
		});
		expect(await finishGroupLink(params())).toMatchObject({ ok: true, canPost: true });
	});

	it.each([
		['a state it does not know, or another browser, as one that ended', 'invalid_state', 'expired'],
		['a browser signed out by then as signed out', 'signed_out', 'signed-out'],
		['a browser signed in as someone else', 'owner_mismatch', 'other-account'],
		['a host that gave no answer, or a link that could not be stored', 'unavailable', 'unreachable']
	] as const)('refuses %s', async (_what, reason, cause) => {
		mocks.delegated.finish.mockResolvedValue({ ok: false, reason, account: GROUP });
		const result = await finishGroupLink(params());
		expect(result).toMatchObject({ ok: false, groupDid: GROUP, cause });
		expect(result).not.toHaveProperty('then');
		expect(mocks.clearRoleDropNote).not.toHaveBeenCalled();
	});

	it('names no group for a state that named none', async () => {
		mocks.delegated.finish.mockResolvedValue({ ok: false, reason: 'invalid_state' });
		expect(await finishGroupLink(params())).toMatchObject({ groupDid: null, cause: 'expired' });
	});

	it.each([
		['the person declining', { reason: 'denied', code: 'access_denied' }, 'denied: access_denied'],
		["the host's refusal at the token step", { reason: 'failed' }, 'failed']
	])('reports %s as a failed link, with no cause', async (_what, answer, reason) => {
		mocks.delegated.finish.mockResolvedValue({
			ok: false,
			account: GROUP,
			owner: ALICE,
			state: { then: 'post' },
			...answer
		});
		expect(await finishGroupLink(params())).toEqual({
			ok: false,
			groupDid: GROUP,
			then: 'post',
			reason
		});
	});

	it('says which account was approved instead of the group', async () => {
		mocks.delegated.finish.mockResolvedValue({
			ok: false,
			reason: 'account_mismatch',
			account: GROUP,
			authorized: 'did:plc:other',
			owner: ALICE
		});
		expect(await finishGroupLink(params())).toEqual({
			ok: false,
			groupDid: GROUP,
			approvedAs: 'did:plc:other',
			reason: `did:plc:other was authorized, not ${GROUP}`
		});
	});

	it('reports an approval the host says another member made as another account, and clears no note', async () => {
		mocks.delegated.finish.mockResolvedValue({
			ok: false,
			reason: 'rejected',
			rejection: 'other-member',
			account: GROUP,
			owner: ALICE,
			state: { then: 'post' }
		});
		expect(await finishGroupLink(params())).toMatchObject({
			ok: false,
			groupDid: GROUP,
			then: 'post',
			cause: 'other-account'
		});
		expect(mocks.clearRoleDropNote).not.toHaveBeenCalled();
		expect(mocks.delegated.has).not.toHaveBeenCalled();
	});

	it('reports an approval from a host that names no member as having no approver', async () => {
		mocks.delegated.finish.mockResolvedValue({
			ok: false,
			reason: 'rejected',
			rejection: 'no-member',
			account: GROUP,
			owner: ALICE,
			state: { then: 'post' }
		});
		expect(await finishGroupLink(params())).toMatchObject({
			ok: false,
			groupDid: GROUP,
			cause: 'no-approver'
		});
		expect(mocks.delegated.has).not.toHaveBeenCalled();
	});

	describe('an approval that cannot post, which the library revoked and did not store', () => {
		beforeEach(() => {
			mocks.delegated.finish.mockResolvedValue({
				ok: false,
				reason: 'rejected',
				rejection: 'cannot-post',
				account: GROUP,
				owner: ALICE,
				state: { then: 'post' }
			});
		});

		it('is no failure: it says the person has no link, with the note of an earlier drop cleared', async () => {
			expect(await finishGroupLink(params())).toEqual({
				ok: true,
				groupDid: GROUP,
				then: 'post',
				canPost: false,
				dropped: true
			});
			expect(mocks.clearRoleDropNote).toHaveBeenCalledExactlyOnceWith(GROUP, ALICE);
		});

		it('says the link they already had is kept', async () => {
			mocks.delegated.has.mockResolvedValue(true);
			expect(await finishGroupLink(params())).toEqual({
				ok: true,
				groupDid: GROUP,
				then: 'post',
				canPost: false,
				kept: true
			});
			expect(mocks.delegated.has).toHaveBeenCalledExactlyOnceWith(GROUP);
		});

		it('takes a link that cannot be read as none', async () => {
			vi.spyOn(console, 'warn').mockImplementation(() => {});
			mocks.delegated.has.mockRejectedValue(new Error('D1 unavailable'));
			expect(await finishGroupLink(params())).toMatchObject({ ok: true, dropped: true });
		});
	});

	it('reports an approval not kept for a reason it does not know as a failed link', async () => {
		mocks.delegated.finish.mockResolvedValue({
			ok: false,
			reason: 'rejected',
			account: GROUP,
			owner: ALICE
		});
		expect(await finishGroupLink(params())).toEqual({
			ok: false,
			groupDid: GROUP,
			reason: 'the approval was not kept'
		});
	});
});

describe("a person's links", () => {
	it('are read, listed and removed for the person signed in, through the library', async () => {
		const session = { did: GROUP };
		mocks.delegated.restore.mockResolvedValue({ did: GROUP, owner: ALICE, session });
		mocks.delegated.has.mockResolvedValue(true);
		mocks.delegated.list.mockResolvedValue([GROUP]);

		expect(await groupSession(GROUP, ALICE)).toBe(session);
		// Not refreshed on restore: the session refreshes itself on first use.
		expect(mocks.delegated.restore).toHaveBeenCalledExactlyOnceWith(GROUP, { refresh: false });
		expect(await hasGroupSession(GROUP, ALICE)).toBe(true);
		expect(await linkedGroups(ALICE)).toEqual([GROUP]);
		await unlinkGroup(GROUP, ALICE);
		expect(mocks.delegated.revoke).toHaveBeenCalledExactlyOnceWith(GROUP);
	});

	it('remember a public post the host refused for the role, until the group is approved again or unlinked', async () => {
		expect(await postRefused(GROUP, ALICE)).toBe(false);
		await notePostRefused(GROUP, ALICE);
		expect(await postRefused(GROUP, ALICE)).toBe(true);
		expect(await postRefused(GROUP, BOB)).toBe(false);
		expect(await postRefused('did:plc:other', ALICE)).toBe(false);
		// It ends as an unused link's session would, and nothing renews it.
		expect((env.OAUTH_STATES as MemoryKV).ttlOf(`group:post-refused:${ALICE}/${GROUP}`)).toBe(
			90 * 86_400
		);

		mocks.delegated.finish.mockResolvedValue({
			ok: true,
			owner: ALICE,
			account: GROUP,
			scope: POSTS
		});
		await finishGroupLink(params());
		expect(await postRefused(GROUP, ALICE)).toBe(false);

		await notePostRefused(GROUP, ALICE);
		await unlinkGroup(GROUP, ALICE);
		expect(await postRefused(GROUP, ALICE)).toBe(false);
	});

	it('are none for a group never linked', async () => {
		mocks.delegated.restore.mockResolvedValue(null);
		expect(await groupSession(GROUP, ALICE)).toBeNull();
	});

	it('are never read, listed or removed for anyone but the person signed in', async () => {
		for (const signedIn of [BOB, null]) {
			mocks.signedIn.did = signedIn;
			for (const act of [
				() => groupSession(GROUP, ALICE),
				() => hasGroupSession(GROUP, ALICE),
				() => linkedGroups(ALICE),
				() => unlinkGroup(GROUP, ALICE)
			]) {
				await expect(act()).rejects.toThrow('only for the person signed in');
			}
		}
		for (const asked of Object.values(mocks.delegated)) expect(asked).not.toHaveBeenCalled();
	});

	it('are not used or listed where signing in as a group is not offered, but one made before still shows and comes off', async () => {
		Reflect.deleteProperty(env, 'CLIENT_ASSERTION_KEY');
		expect(await groupSession(GROUP, ALICE)).toBeNull();
		expect(await linkedGroups(ALICE)).toEqual([]);
		for (const asked of Object.values(mocks.delegated)) expect(asked).not.toHaveBeenCalled();

		mocks.delegated.has.mockResolvedValue(true);
		expect(await hasGroupSession(GROUP, ALICE)).toBe(true);
		await unlinkGroup(GROUP, ALICE);
		expect(mocks.delegated.revoke).toHaveBeenCalledExactlyOnceWith(GROUP);
	});

	it('are none with groups off, with nothing asked', async () => {
		Reflect.deleteProperty(env, 'GROUP_HOST_URL');
		expect(await hasGroupSession(GROUP, ALICE)).toBe(false);
		for (const asked of Object.values(mocks.delegated)) expect(asked).not.toHaveBeenCalled();
	});

	it('let what the library throws through: a link that could not be read or removed', async () => {
		mocks.delegated.restore.mockRejectedValue(new Error('D1 unavailable'));
		await expect(groupSession(GROUP, ALICE)).rejects.toThrow('D1 unavailable');
		mocks.delegated.revoke.mockRejectedValue(new Error('not removed'));
		await expect(unlinkGroup(GROUP, ALICE)).rejects.toThrow('not removed');
	});
});

describe('groupHandle', () => {
	it('sends as the group, and logs each write by its method, never the token', async () => {
		const info = vi.spyOn(console, 'info').mockImplementation(() => {});
		const session = {
			did: GROUP,
			handle: vi.fn(async () => new Response('{}', { status: 200 }))
		};
		const handle = groupHandle(session as never, ALICE);
		await handle('/xrpc/com.atproto.repo.getRecord?repo=x', { method: 'GET' });
		expect(info).not.toHaveBeenCalled();
		await handle('/xrpc/com.atproto.repo.createRecord', { method: 'POST', body: '{}' });
		expect(info).toHaveBeenCalledExactlyOnceWith(
			`[groups] ${GROUP} com.atproto.repo.createRecord for ${ALICE}: 200`
		);
	});
	it('does not follow a redirect, and gives each request a time limit', async () => {
		const session = {
			did: GROUP,
			handle: vi.fn<(p: string, i: RequestInit) => Promise<Response>>(
				async () => new Response(null, { status: 302 })
			)
		};
		const handle = groupHandle(session as never, ALICE);
		const res = await handle('/xrpc/org.atgrp.getGroup', { method: 'GET' });
		expect(res.status).toBe(302);
		const init = session.handle.mock.calls[0][1];
		expect(init.redirect).toBe('manual');
		expect(init.signal).toBeInstanceOf(AbortSignal);
	});
});
