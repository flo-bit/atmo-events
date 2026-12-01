import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import {
	OAuthCallbackError,
	OAuthResponseError,
	type OAuthClientOptions,
	type StoredState
} from '@atcute/oauth-node-client';
import { memoryKV, type MemoryKV } from './__fixtures__/kv';

const mocks = vi.hoisted(() => ({
	networkFetch: vi.fn<typeof fetch>(),
	/** What each client built from now on answers a revoke with. */
	revoke: vi.fn(),
	/** What each client built from now on answers a callback with, given its own options. */
	callback: vi.fn(),
	built: [] as Array<{
		options: OAuthClientOptions;
		client: Record<string, ReturnType<typeof vi.fn>>;
	}>
}));

vi.mock('@atcute/oauth-node-client', async (importActual) => {
	const actual = await importActual<typeof import('@atcute/oauth-node-client')>();
	class OAuthClient {
		metadata: unknown;
		authorize = vi.fn(async () => ({
			url: new URL('https://host.example/oauth/authorize?request_uri=x'),
			stateId: 's1'
		}));
		callback: ReturnType<typeof vi.fn>;
		restore = vi.fn();
		revoke = vi.fn((did: string) => mocks.revoke(did));
		constructor(options: OAuthClientOptions) {
			this.metadata = { ...options.metadata, token_endpoint_auth_method: 'private_key_jwt' };
			this.callback = vi.fn((params: URLSearchParams) => mocks.callback(params, options));
			mocks.built.push({ options, client: this as never });
		}
	}
	return { ...actual, OAuthClient };
});
vi.mock('#lib/atproto/server/oauth.js', () => ({
	oauthRequestLock: (_name: string, operation: () => unknown) => operation()
}));
vi.mock('#lib/atproto/network.js', () => ({
	atprotoNetwork: () => ({ fetch: mocks.networkFetch, isolated: false, assertUrl: () => {} })
}));
vi.mock('@svelte-atproto/oauth/network', () => ({ createActorResolver: () => ({}) }));

import {
	finishGroupLink,
	GROUP_SESSION_SCOPE,
	groupClientMetadata,
	groupHandle,
	groupSession,
	groupSignInAvailable,
	linkedGroups,
	startGroupLink,
	unlinkGroup
} from './sign-in';

const ALICE = 'did:plc:alice';
const BOB = 'did:plc:bob';
const GROUP = 'did:plc:group';
/** What a group host grants an admin of all this site asks for: the calendar set handed back
 *  expanded, a grant for each collection, and the meta read made the group's. */
const GRANTED = [
	'atproto',
	`space:org.atgrp.meta?authority=${GROUP}&skey=self&action=read`,
	'repo:community.lexicon.calendar.event?action=create&action=update&action=delete',
	'repo:community.lexicon.calendar.rsvp?action=create&action=update&action=delete',
	'blob?accept=image/*'
].join(' ');
/** The group's new session, approved for all this site asks for. */
const postingSession = () => ({
	did: GROUP,
	getTokenInfo: vi.fn(async () => ({ scope: GRANTED }))
});

let sessions: MemoryKV;
let states: MemoryKV;

/** Each test has its own KV, so the clients it builds are its own; the last is the newest. */
function latest() {
	return mocks.built.at(-1)!;
}

/** The client that finished an approval: the only one whose callback was called. */
function finishing() {
	const called = mocks.built.filter(({ client }) => client.callback.mock.calls.length > 0);
	expect(called).toHaveLength(1);
	return called[0];
}

/** The host approves, as `session`, and the client keeps `stored` in its own sessions store, as
 *  the library's callback does. */
function approves<T extends { did: string }>(session: T, stored: unknown = { new: true }) {
	mocks.callback.mockImplementation(
		async (_params: URLSearchParams, options: OAuthClientOptions) => {
			await options.stores.sessions.set(session.did as never, stored as never);
			return { session, state: null };
		}
	);
}

/** The host approves as `session`, through the client's own fetch as the library's callback does:
 *  its answer to the code names `member`, when given, as the member who approved; an answer to a
 *  refresh names `refreshedBy`. */
function approvesBy(
	member: string | undefined,
	session: { did: string } = postingSession(),
	refreshedBy?: string
) {
	mocks.networkFetch.mockImplementation(async (input, init) => {
		const body = await new Request(input, init).text();
		const named = body.includes('grant_type=authorization_code') ? member : refreshedBy;
		return Response.json({
			access_token: 'a',
			token_type: 'DPoP',
			sub: session.did,
			scope: GRANTED,
			...(named ? { member: named } : {})
		});
	});
	mocks.callback.mockImplementation(
		async (_params: URLSearchParams, options: OAuthClientOptions) => {
			const token = (grant: string) =>
				options.fetch!('https://host.example/oauth/token', {
					method: 'POST',
					headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
					body: `grant_type=${grant}&code=c`
				});
			await token('authorization_code');
			await token('refresh_token');
			await options.stores.sessions.set(session.did as never, { new: true } as never);
			return { session, state: null };
		}
	);
}

/** Every write and delete under the person's links, from now on. */
function writesTo(person: string) {
	const put = vi.spyOn(sessions, 'put');
	const del = vi.spyOn(sessions, 'delete');
	const prefix = `group:session:${person}/`;
	return () =>
		[
			...put.mock.calls.map(([key]) => `put ${key}`),
			...del.mock.calls.map(([key]) => `delete ${key}`)
		].filter((call) => call.includes(prefix));
}

async function storedState(id: string, userState: unknown) {
	const state = { userState, expiresAt: Date.now() + 60_000 } as unknown as StoredState;
	await sessions.put(`group:state:${id}`, JSON.stringify(state));
}

beforeEach(() => {
	mocks.built.length = 0;
	mocks.callback.mockReset();
	mocks.revoke.mockReset();
	sessions = memoryKV();
	states = memoryKV();
	Object.assign(env, {
		OAUTH_PUBLIC_URL: 'https://atmo.example',
		CLIENT_ASSERTION_KEY: JSON.stringify({ kty: 'EC', kid: 'k' }),
		OAUTH_SESSIONS: sessions,
		OAUTH_STATES: states,
		GROUP_HOST_URL: 'https://host.example'
	});
});

describe('availability', () => {
	it.each(['OAUTH_PUBLIC_URL', 'CLIENT_ASSERTION_KEY', 'OAUTH_SESSIONS', 'GROUP_HOST_URL'])(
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
		Reflect.deleteProperty(env, 'GROUPS');
	});
});

describe('the group client', () => {
	it("is its own client, sharing only the library key, named with the web manifest's name and icon", () => {
		groupClientMetadata();
		expect(latest().options.metadata).toEqual({
			client_id: 'https://atmo.example/oauth/group/client-metadata.json',
			redirect_uris: ['https://atmo.example/oauth/group/callback'],
			jwks_uri: 'https://atmo.example/oauth/jwks.json',
			scope: GROUP_SESSION_SCOPE,
			client_name: 'atmo.rsvp',
			logo_uri: 'https://atmo.example/icon-192.png'
		});
		expect((latest().options as { keyset?: unknown }).keyset).toEqual([{ kty: 'EC', kid: 'k' }]);
	});

	it('takes the public address as an origin, as the library does', () => {
		Object.assign(env, { OAUTH_PUBLIC_URL: 'https://atmo.example/' });
		expect(groupClientMetadata()).toMatchObject({
			client_id: 'https://atmo.example/oauth/group/client-metadata.json',
			redirect_uris: ['https://atmo.example/oauth/group/callback'],
			jwks_uri: 'https://atmo.example/oauth/jwks.json',
			logo_uri: 'https://atmo.example/icon-192.png'
		});
	});

	it('waits on the group host at most the time limit', async () => {
		groupClientMetadata();
		const send = latest().options.fetch;
		expect(send).toEqual(expect.any(Function));
		const limit = new AbortController();
		const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
		try {
			mocks.networkFetch.mockImplementation(
				(_input, init) =>
					new Promise((_resolve, reject) => {
						const signal = init?.signal;
						if (signal?.aborted) reject(signal.reason);
						signal?.addEventListener('abort', () => reject(signal.reason));
					})
			);
			const pending = send!('https://host.example/oauth/par', { method: 'POST' });
			limit.abort(new DOMException('The operation timed out.', 'TimeoutError'));
			await expect(pending).rejects.toMatchObject({ name: 'TimeoutError' });
		} finally {
			timeout.mockRestore();
		}
	});

	it('keeps sign-in state under its prefix in OAUTH_SESSIONS, never in the library store', async () => {
		await startGroupLink(GROUP, ALICE);
		const { options } = latest();

		await options.stores.states.set('s1', { issuer: 'x' } as unknown as StoredState);
		expect(sessions.keys()).toEqual(['group:state:s1']);
		expect(sessions.ttlOf('group:state:s1')).toBe(600);
		expect(states.keys()).toEqual([]);
	});

	it("files each person's sessions under that person", async () => {
		await startGroupLink(GROUP, ALICE);
		await latest().options.stores.sessions.set(GROUP as never, {} as never);
		expect(sessions.keys()).toEqual([`group:session:${ALICE}/${GROUP}`]);
	});

	it('keeps each session as long as the group host keeps its grant unused, from each refresh', async () => {
		await startGroupLink(GROUP, ALICE);
		await latest().options.stores.sessions.set(GROUP as never, {} as never);
		expect(sessions.ttlOf(`group:session:${ALICE}/${GROUP}`)).toBe(90 * 86_400);
	});
});

describe('startGroupLink', () => {
	it('authorizes as the group, which the host gets as the login hint, and notes who started it', async () => {
		const url = await startGroupLink(GROUP, ALICE);
		const { client } = latest();

		expect(client.authorize).toHaveBeenCalledWith(
			expect.objectContaining({
				target: { type: 'account', identifier: GROUP },
				scope: GROUP_SESSION_SCOPE,
				state: { groupDid: GROUP, by: ALICE }
			})
		);
		// The client's own authorization URL, with nothing added: the host keeps no other hint.
		expect(url.toString()).toBe('https://host.example/oauth/authorize?request_uri=x');
	});

	it('notes where to go once approved, from a fixed set only', async () => {
		await startGroupLink(GROUP, ALICE, 'post');
		expect(latest().client.authorize).toHaveBeenCalledWith(
			expect.objectContaining({ state: { groupDid: GROUP, by: ALICE, then: 'post' } })
		);
		await startGroupLink(GROUP, ALICE, 'https://elsewhere.example/' as never);
		expect(latest().client.authorize).toHaveBeenLastCalledWith(
			expect.objectContaining({ state: { groupDid: GROUP, by: ALICE } })
		);
	});
});

describe('finishing a link started to post', () => {
	const params = (state: string) => new URLSearchParams({ state, code: 'c', iss: 'x' });
	/** The host approves for `scope`. */
	const approved = (scope: string) =>
		approves({ did: GROUP, getTokenInfo: vi.fn(async () => ({ scope })) });
	const NO_POSTING_SCOPE = `atproto space:org.atgrp.meta?authority=${GROUP}&skey=self&action=read`;

	it('says where to go and whether the approval lets atmo post events as the group', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE, then: 'post' });
		await startGroupLink(GROUP, ALICE);
		approved(GRANTED);
		expect(await finishGroupLink(params('s1'), ALICE)).toEqual({
			ok: true,
			groupDid: GROUP,
			then: 'post',
			canPost: true
		});

		await storedState('s2', { groupDid: GROUP, by: ALICE, then: 'post' });
		approved(NO_POSTING_SCOPE);
		expect(await finishGroupLink(params('s2'), ALICE)).toMatchObject({
			ok: true,
			groupDid: GROUP,
			then: 'post',
			canPost: false
		});
	});

	it('keeps no link that lets atmo do nothing for the group: revokes it at the host and stores nothing', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE, then: 'post' });
		await startGroupLink(GROUP, ALICE);
		approved(NO_POSTING_SCOPE);
		expect(await finishGroupLink(params('s1'), ALICE)).toEqual({
			ok: true,
			groupDid: GROUP,
			then: 'post',
			canPost: false,
			dropped: true
		});
		expect(finishing().client.revoke).toHaveBeenCalledWith(GROUP);
		expect(sessions.keys().filter((key) => !key.startsWith('group:state:'))).toEqual([]);
		expect(await linkedGroups(ALICE)).toEqual([]);
	});

	it('keeps no link whose approval cannot be read: revokes it at the host and stores nothing', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE, then: 'post' });
		await startGroupLink(GROUP, ALICE);
		approves({
			did: GROUP,
			getTokenInfo: vi.fn(async () => {
				throw new Error('token info unavailable');
			})
		});
		const writes = writesTo(ALICE);
		expect(await finishGroupLink(params('s1'), ALICE)).toEqual({
			ok: true,
			groupDid: GROUP,
			then: 'post',
			canPost: false,
			dropped: true
		});
		expect(finishing().client.revoke).toHaveBeenCalledWith(GROUP);
		expect(writes()).toEqual([]);
		expect(await linkedGroups(ALICE)).toEqual([]);
	});

	it('keeps no link whose only repo grant cannot be decoded: revokes it at the host and stores nothing', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE, then: 'post' });
		await startGroupLink(GROUP, ALICE);
		approved('atproto repo:%E0%A4%A');
		const writes = writesTo(ALICE);
		expect(await finishGroupLink(params('s1'), ALICE)).toEqual({
			ok: true,
			groupDid: GROUP,
			then: 'post',
			canPost: false,
			dropped: true
		});
		expect(finishing().client.revoke).toHaveBeenCalledWith(GROUP);
		expect(writes()).toEqual([]);
		expect(await linkedGroups(ALICE)).toEqual([]);
	});

	it('keeps no link that cannot post when it was not asked for to post either', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		approved(NO_POSTING_SCOPE);
		expect(await finishGroupLink(params('s1'), ALICE)).toEqual({
			ok: true,
			groupDid: GROUP,
			canPost: false,
			dropped: true
		});
		expect(mocks.revoke).toHaveBeenCalledWith(GROUP);
		expect(await linkedGroups(ALICE)).toEqual([]);
	});

	it('takes no destination it does not know from the stored state', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE, then: '//elsewhere.example' });
		await startGroupLink(GROUP, ALICE);
		approved(GRANTED);
		expect(await finishGroupLink(params('s1'), ALICE)).toEqual({
			ok: true,
			groupDid: GROUP,
			canPost: true
		});
	});

	it('says where to go after a refusal only to the person who started it', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE, then: 'post' });
		await startGroupLink(GROUP, ALICE);
		mocks.callback.mockRejectedValue(new OAuthCallbackError('access_denied'));
		expect(await finishGroupLink(params('s1'), ALICE)).toMatchObject({ ok: false, then: 'post' });

		await storedState('s2', { groupDid: GROUP, by: ALICE, then: 'post' });
		expect(await finishGroupLink(params('s2'), BOB)).not.toHaveProperty('then');
	});
});

describe('finishGroupLink', () => {
	const params = (state: string) => new URLSearchParams({ state, code: 'c', iss: 'x' });
	const key = (group: string) => `group:session:${ALICE}/${group}`;
	const NO_POSTING_SCOPE = `atproto space:org.atgrp.meta?authority=${GROUP}&skey=self&action=read`;
	const noPostingSession = () => ({
		did: GROUP,
		getTokenInfo: vi.fn(async () => ({ scope: NO_POSTING_SCOPE }))
	});

	it('refuses a state it does not know, as one that ended: it took too long', async () => {
		expect(await finishGroupLink(params('nope'), ALICE)).toMatchObject({
			ok: false,
			groupDid: null,
			cause: 'expired'
		});
	});

	it('refuses a browser signed in as someone else, and spends the state', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		expect(await finishGroupLink(params('s1'), BOB)).toMatchObject({
			ok: false,
			groupDid: GROUP,
			cause: 'other-account'
		});
		expect(sessions.keys()).toEqual([]);
		expect(mocks.callback).not.toHaveBeenCalled();
	});

	it('refuses a browser signed out by then as signed out, not as another account', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		expect(await finishGroupLink(params('s1'), null)).toMatchObject({
			ok: false,
			groupDid: GROUP,
			cause: 'signed-out'
		});
		expect(sessions.keys()).toEqual([]);
		expect(mocks.callback).not.toHaveBeenCalled();
	});

	it('finishes the approval with the sign-in state it started with, and the session in memory only', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		const person = latest();
		approves(postingSession());
		await finishGroupLink(params('s1'), ALICE);

		const { options } = finishing();
		expect(await options.stores.states.get('s1')).toMatchObject({ userState: { by: ALICE } });
		expect(options.stores.sessions).not.toBe(person.options.stores.sessions);
		await options.stores.sessions.set('did:plc:x' as never, {} as never);
		expect(sessions.keys()).not.toContain(key('did:plc:x'));
	});

	it('revokes a session that is not the group', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		approves({ did: 'did:plc:other' });

		expect(await finishGroupLink(params('s1'), ALICE)).toMatchObject({ ok: false });
		expect(finishing().client.revoke).toHaveBeenCalledWith('did:plc:other');
	});

	it('keeps a link to the group approved instead, and revokes only the new grant', async () => {
		const OTHER = 'did:plc:other';
		const old = { tokenSet: { access_token: 'old' } };
		await sessions.put(key(OTHER), JSON.stringify(old));
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		approves({ did: OTHER });
		const writes = writesTo(ALICE);

		expect(await finishGroupLink(params('s1'), ALICE)).toMatchObject({
			ok: false,
			groupDid: GROUP,
			approvedAs: OTHER
		});
		const { client, options } = finishing();
		expect(client.revoke).toHaveBeenCalledTimes(1);
		expect(client.revoke).toHaveBeenCalledWith(OTHER);
		expect(await options.stores.sessions.get(OTHER as never)).toEqual({ new: true });
		expect(mocks.revoke).toHaveBeenCalledTimes(1);
		expect(writes()).toEqual([]);
		expect(await sessions.get(key(OTHER), 'json')).toEqual(old);
		expect(await linkedGroups(ALICE)).toEqual([OTHER]);
	});

	it('keeps no link the host says another member approved: revokes it, and the link they had stays', async () => {
		const old = { tokenSet: { access_token: 'old' } };
		await sessions.put(key(GROUP), JSON.stringify(old));
		await storedState('s1', { groupDid: GROUP, by: ALICE, then: 'post' });
		await startGroupLink(GROUP, ALICE);
		approvesBy(BOB);
		const writes = writesTo(ALICE);

		expect(await finishGroupLink(params('s1'), ALICE)).toMatchObject({
			ok: false,
			groupDid: GROUP,
			then: 'post',
			cause: 'other-account'
		});
		const { client } = finishing();
		expect(client.revoke).toHaveBeenCalledTimes(1);
		expect(client.revoke).toHaveBeenCalledWith(GROUP);
		expect(mocks.revoke).toHaveBeenCalledTimes(1);
		expect(writes()).toEqual([]);
		expect(await sessions.get(key(GROUP), 'json')).toEqual(old);
	});

	it('links the group when the host names the person here as the one who approved, or names no one', async () => {
		for (const [state, member] of [
			['s1', ALICE],
			['s2', undefined]
		] as const) {
			await storedState(state, { groupDid: GROUP, by: ALICE });
			await startGroupLink(GROUP, ALICE);
			// Only the answer to the code counts, not one to a refresh.
			approvesBy(member, postingSession(), BOB);
			expect(await finishGroupLink(params(state), ALICE), state).toMatchObject({
				ok: true,
				groupDid: GROUP
			});
			expect(await linkedGroups(ALICE)).toEqual([GROUP]);
			expect(mocks.revoke).not.toHaveBeenCalled();
			await sessions.delete(key(GROUP));
		}
	});

	it('reports a refusal at the host as a failed link', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		mocks.callback.mockRejectedValue(new OAuthCallbackError('access_denied'));
		const refused = await finishGroupLink(params('s1'), ALICE);
		expect(refused).toMatchObject({ ok: false, groupDid: GROUP });
		expect(refused).not.toHaveProperty('cause');
	});

	it("reports the host's refusal at the token step as a failed link, and its server error as unreachable", async () => {
		const tokenAnswer = (status: number) =>
			new OAuthResponseError(new Response('{}', { status }), 'server_error');
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		mocks.callback.mockRejectedValue(tokenAnswer(400));
		const refused = await finishGroupLink(params('s1'), ALICE);
		expect(refused).toMatchObject({ ok: false, groupDid: GROUP });
		expect(refused).not.toHaveProperty('cause');

		await storedState('s2', { groupDid: GROUP, by: ALICE });
		mocks.callback.mockRejectedValue(tokenAnswer(503));
		expect(await finishGroupLink(params('s2'), ALICE)).toMatchObject({
			ok: false,
			groupDid: GROUP,
			cause: 'unreachable'
		});
	});

	it('reports a host that gave no answer as unreachable, apart from a refusal', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		mocks.callback.mockRejectedValue(new TypeError('fetch failed'));
		expect(await finishGroupLink(params('s1'), ALICE)).toMatchObject({
			ok: false,
			groupDid: GROUP,
			cause: 'unreachable'
		});
	});

	it('links the group for the person who started it, storing the session as the library made it', async () => {
		const made = { dpopKey: { kty: 'EC', d: 'k' }, authMethod: { method: 'none' }, tokenSet: {} };
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		approves(postingSession(), made);
		expect(await finishGroupLink(params('s1'), ALICE)).toEqual({
			ok: true,
			groupDid: GROUP,
			canPost: true
		});
		expect(await sessions.get(key(GROUP), 'json')).toEqual(made);
		expect(sessions.ttlOf(key(GROUP))).toBe(90 * 86_400);
	});

	it('keeps no new link it could not store, and revokes its grant', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		approves(postingSession());
		vi.spyOn(sessions, 'put').mockRejectedValueOnce(new Error('storage down'));
		expect(await finishGroupLink(params('s1'), ALICE)).toMatchObject({
			ok: false,
			groupDid: GROUP,
			cause: 'unreachable'
		});
		expect(finishing().client.revoke).toHaveBeenCalledWith(GROUP);
		expect(await linkedGroups(ALICE)).toEqual([]);
	});

	it('still links the group when the note of an earlier drop cannot be cleared', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		approves(postingSession());
		vi.spyOn(sessions, 'delete').mockRejectedValue(new Error('storage down'));
		expect(await finishGroupLink(params('s1'), ALICE)).toEqual({
			ok: true,
			groupDid: GROUP,
			canPost: true
		});
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining('could not be cleared'),
			expect.any(Error)
		);
	});

	it('clears the note of an earlier drop for the role, for that person and group only', async () => {
		const note = (person: string, group: string) => `group:role-dropped:${person}/${group}`;
		for (const noted of [note(ALICE, GROUP), note(ALICE, 'did:plc:other'), note(BOB, GROUP)]) {
			await sessions.put(noted, '1');
		}
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		approves(postingSession());
		expect(await finishGroupLink(params('s1'), ALICE)).toMatchObject({ ok: true, canPost: true });
		expect(sessions.keys().filter((key) => key.startsWith('group:role-dropped:'))).toEqual([
			note(ALICE, 'did:plc:other'),
			note(BOB, GROUP)
		]);
	});

	it('stores the new link and then revokes the one it replaces, through a client that holds only that one', async () => {
		const old = { tokenSet: { access_token: 'old' } };
		await sessions.put(key(GROUP), JSON.stringify(old));
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		approves(postingSession());
		let storedWhenRevoked: unknown;
		mocks.revoke.mockImplementation(async () => {
			storedWhenRevoked = await sessions.get(key(GROUP), 'json');
		});
		expect(await finishGroupLink(params('s1'), ALICE)).toEqual({
			ok: true,
			groupDid: GROUP,
			canPost: true
		});

		const revoking = latest();
		expect(revoking).not.toBe(finishing());
		expect(revoking.client.revoke).toHaveBeenCalledWith(GROUP);
		expect(await revoking.options.stores.sessions.get(GROUP as never)).toEqual(old);
		expect(finishing().client.revoke).not.toHaveBeenCalled();
		expect(storedWhenRevoked).toEqual({ new: true });
		expect(await sessions.get(key(GROUP), 'json')).toEqual({ new: true });
	});

	it('leaves the link it was to replace untouched, and revokes only the new grant, when the new one cannot post', async () => {
		const old = { tokenSet: { access_token: 'old' } };
		await sessions.put(key(GROUP), JSON.stringify(old));
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		approves(noPostingSession());
		const writes = writesTo(ALICE);
		expect(await finishGroupLink(params('s1'), ALICE)).toEqual({
			ok: true,
			groupDid: GROUP,
			canPost: false,
			kept: true
		});

		const { client, options } = finishing();
		expect(client.revoke).toHaveBeenCalledTimes(1);
		expect(client.revoke).toHaveBeenCalledWith(GROUP);
		expect(await options.stores.sessions.get(GROUP as never)).toEqual({ new: true });
		// No other client revoked anything: the old grant stays good.
		expect(mocks.revoke).toHaveBeenCalledTimes(1);
		expect(writes()).toEqual([]);
		expect(await sessions.get(key(GROUP), 'json')).toEqual(old);
		expect(await linkedGroups(ALICE)).toEqual([GROUP]);
	});

	it('takes a link that cannot be read, once the new one cannot post, as none', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		approves(noPostingSession());
		const read = sessions.get.bind(sessions);
		vi.spyOn(sessions, 'get').mockImplementation(((name: string, type?: 'text' | 'json') =>
			name === key(GROUP)
				? Promise.reject(new Error('storage down'))
				: read(name, type as never)) as never);
		expect(await finishGroupLink(params('s1'), ALICE)).toEqual({
			ok: true,
			groupDid: GROUP,
			canPost: false,
			dropped: true
		});
		expect(console.warn).toHaveBeenCalled();
		expect(finishing().client.revoke).toHaveBeenCalledWith(GROUP);
	});

	it('leaves alone a link another approval stored while this one, which cannot post, was finishing', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		const other = { tokenSet: { access_token: 'other tab' } };
		const writes = writesTo(ALICE);
		approves({
			did: GROUP,
			getTokenInfo: vi.fn(async () => {
				// The other approval lands while this one is checked.
				await sessions.put(key(GROUP), JSON.stringify(other));
				return { scope: NO_POSTING_SCOPE };
			})
		});
		expect(await finishGroupLink(params('s1'), ALICE)).toEqual({
			ok: true,
			groupDid: GROUP,
			canPost: false,
			kept: true
		});
		// Only the other approval's own write, nothing from this one.
		expect(writes()).toEqual([`put ${key(GROUP)}`]);
		expect(mocks.revoke).toHaveBeenCalledTimes(1);
		expect(await finishing().options.stores.sessions.get(GROUP as never)).toEqual({ new: true });
		expect(await sessions.get(key(GROUP), 'json')).toEqual(other);
	});

	it('keeps the new link when revoking the one it replaced fails', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		await sessions.put(key(GROUP), '{}');
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		approves(postingSession());
		mocks.revoke.mockRejectedValueOnce(new Error('offline'));
		expect(await finishGroupLink(params('s1'), ALICE)).toEqual({
			ok: true,
			groupDid: GROUP,
			canPost: true
		});
		expect(latest().client.revoke).toHaveBeenCalledWith(GROUP);
		expect(console.warn).toHaveBeenCalled();
		expect(await sessions.get(key(GROUP), 'json')).toEqual({ new: true });
	});

	it('revokes nothing on a first link, nor when the link fails', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		approves(postingSession());
		await finishGroupLink(params('s1'), ALICE);
		expect(mocks.revoke).not.toHaveBeenCalled();

		await sessions.put(key(GROUP), '{}');
		await storedState('s2', { groupDid: GROUP, by: ALICE });
		mocks.callback.mockRejectedValue(new OAuthCallbackError('access_denied'));
		await finishGroupLink(params('s2'), ALICE);
		expect(mocks.revoke).not.toHaveBeenCalled();
		expect(await sessions.get(key(GROUP), 'text')).toBe('{}');
	});
});

describe('linked groups', () => {
	it("lists only the person's own links", async () => {
		await sessions.put(`group:session:${ALICE}/${GROUP}`, '{}');
		await sessions.put(`group:session:${BOB}/did:plc:other`, '{}');
		await sessions.put('group:state:s1', '{}');
		expect(await linkedGroups(ALICE)).toEqual([GROUP]);
		expect(await linkedGroups(BOB)).toEqual(['did:plc:other']);
	});

	it('lets the person link the group again after unlinking it, and post as the group through it', async () => {
		/** Approves at the host: the library stores the session under the group, as it does. */
		async function link(state: string) {
			await storedState(state, { groupDid: GROUP, by: ALICE });
			await startGroupLink(GROUP, ALICE);
			approves(postingSession(), { state });
			const params = new URLSearchParams({ state, code: 'c', iss: 'x' });
			expect(await finishGroupLink(params, ALICE)).toEqual({
				ok: true,
				groupDid: GROUP,
				canPost: true
			});
		}

		await link('s1');
		// The person's own client, built to start the link; each approval is finished in its own.
		const person = mocks.built[0];
		await unlinkGroup(GROUP, ALICE);
		expect(person.client.revoke).toHaveBeenCalledWith(GROUP);
		expect(await linkedGroups(ALICE)).toEqual([]);
		expect(await groupSession(GROUP, ALICE)).toBeNull();

		await link('s2');
		expect(await linkedGroups(ALICE)).toEqual([GROUP]);
		const posted = new Response('{}', { status: 200 });
		const restored = { did: GROUP, handle: vi.fn(async () => posted) };
		person.client.restore.mockResolvedValue(restored);
		const session = await groupSession(GROUP, ALICE);
		expect(person.client.restore).toHaveBeenCalledWith(GROUP, { refresh: false });
		const init = { method: 'POST', body: '{}' };
		const send = groupHandle(session as never, ALICE);
		expect(await send('/xrpc/com.atproto.repo.createRecord', init)).toBe(posted);
		expect(restored.handle).toHaveBeenCalledWith('/xrpc/com.atproto.repo.createRecord', init);
	});

	it('forgets a link even when the PDS cannot revoke it', async () => {
		await sessions.put(`group:session:${ALICE}/${GROUP}`, '{}');
		await startGroupLink(GROUP, ALICE);
		latest().client.revoke.mockRejectedValue(new Error('offline'));
		await unlinkGroup(GROUP, ALICE);
		expect(sessions.keys()).toEqual([]);
	});
});
