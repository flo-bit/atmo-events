import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import type { OAuthClientOptions, StoredState } from '@atcute/oauth-node-client';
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
	groupSignInAvailable,
	linkedGroups,
	startGroupLink,
	unlinkGroup
} from './sign-in';

const ALICE = 'did:plc:alice';
const BOB = 'did:plc:bob';
const GROUP = 'did:plc:group';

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
});

describe('finishGroupLink', () => {
	const params = (state: string) => new URLSearchParams({ state, code: 'c', iss: 'x' });
	const key = (group: string) => `group:session:${ALICE}/${group}`;

	it('refuses a state it does not know', async () => {
		expect(await finishGroupLink(params('nope'), ALICE)).toMatchObject({
			ok: false,
			groupDid: null
		});
	});

	it('refuses a browser signed in as someone else, and spends the state', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		expect(await finishGroupLink(params('s1'), BOB)).toMatchObject({ ok: false, groupDid: GROUP });
		expect(sessions.keys()).toEqual([]);
		expect(mocks.built.every(({ client }) => client.callback.mock.calls.length === 0)).toBe(true);
	});

	it('finishes the approval with the sign-in state it started with, and the session in memory only', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		const person = latest();
		approves({ did: GROUP });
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

	it('reports a refusal at the host as a failed link', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		mocks.callback.mockRejectedValue(new Error('access_denied'));
		expect(await finishGroupLink(params('s1'), ALICE)).toMatchObject({
			ok: false,
			groupDid: GROUP
		});
	});

	it('links the group for the person who started it, storing the session as the library made it', async () => {
		const made = { dpopKey: { kty: 'EC', d: 'k' }, authMethod: { method: 'none' }, tokenSet: {} };
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		approves({ did: GROUP }, made);
		expect(await finishGroupLink(params('s1'), ALICE)).toEqual({ ok: true, groupDid: GROUP });
		expect(await sessions.get(key(GROUP), 'json')).toEqual(made);
		expect(sessions.ttlOf(key(GROUP))).toBe(90 * 86_400);
	});

	it('keeps no new link it could not store, and revokes its grant', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		approves({ did: GROUP });
		vi.spyOn(sessions, 'put').mockRejectedValueOnce(new Error('storage down'));
		expect(await finishGroupLink(params('s1'), ALICE)).toMatchObject({
			ok: false,
			groupDid: GROUP
		});
		expect(finishing().client.revoke).toHaveBeenCalledWith(GROUP);
		expect(await linkedGroups(ALICE)).toEqual([]);
	});

	it('stores the new link and then revokes the one it replaces, through a client that holds only that one', async () => {
		const old = { tokenSet: { access_token: 'old' } };
		await sessions.put(key(GROUP), JSON.stringify(old));
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		approves({ did: GROUP });
		let storedWhenRevoked: unknown;
		mocks.revoke.mockImplementation(async () => {
			storedWhenRevoked = await sessions.get(key(GROUP), 'json');
		});
		expect(await finishGroupLink(params('s1'), ALICE)).toEqual({ ok: true, groupDid: GROUP });

		const revoking = latest();
		expect(revoking).not.toBe(finishing());
		expect(revoking.client.revoke).toHaveBeenCalledWith(GROUP);
		expect(await revoking.options.stores.sessions.get(GROUP as never)).toEqual(old);
		expect(finishing().client.revoke).not.toHaveBeenCalled();
		expect(storedWhenRevoked).toEqual({ new: true });
		expect(await sessions.get(key(GROUP), 'json')).toEqual({ new: true });
	});

	it('keeps the new link when revoking the one it replaced fails', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		await sessions.put(key(GROUP), '{}');
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		approves({ did: GROUP });
		mocks.revoke.mockRejectedValueOnce(new Error('offline'));
		expect(await finishGroupLink(params('s1'), ALICE)).toEqual({ ok: true, groupDid: GROUP });
		expect(latest().client.revoke).toHaveBeenCalledWith(GROUP);
		expect(console.warn).toHaveBeenCalled();
		expect(await sessions.get(key(GROUP), 'json')).toEqual({ new: true });
	});

	it('revokes nothing on a first link, nor when the link fails', async () => {
		await storedState('s1', { groupDid: GROUP, by: ALICE });
		await startGroupLink(GROUP, ALICE);
		approves({ did: GROUP });
		await finishGroupLink(params('s1'), ALICE);
		expect(mocks.revoke).not.toHaveBeenCalled();

		await sessions.put(key(GROUP), '{}');
		await storedState('s2', { groupDid: GROUP, by: ALICE });
		mocks.callback.mockRejectedValue(new Error('access_denied'));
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

	it('forgets a link even when the PDS cannot revoke it', async () => {
		await sessions.put(`group:session:${ALICE}/${GROUP}`, '{}');
		await startGroupLink(GROUP, ALICE);
		latest().client.revoke.mockRejectedValue(new Error('offline'));
		await unlinkGroup(GROUP, ALICE);
		expect(sessions.keys()).toEqual([]);
	});
});
