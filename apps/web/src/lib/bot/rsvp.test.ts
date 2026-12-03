import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '@atcute/client';
import type { Did } from '@atcute/lexicons';

const mocks = vi.hoisted(() => ({
	restoreSession: vi.fn(),
	getGrantInfo: vi.fn(),
	viewerRsvp: vi.fn()
}));
vi.mock('#lib/atproto/server/oauth.js', () => ({
	getAuth: () => ({
		api: { restoreSession: mocks.restoreSession, getGrantInfo: mocks.getGrantInfo }
	})
}));
vi.mock('#lib/contrail.js', () => ({
	getViewerRsvpFromContrail: mocks.viewerRsvp,
	getRsvpStatus: (status?: string) => status?.split('#')[1]
}));
import { rsvpOnBehalf } from './rsvp';
import { RSVP_COLLECTION, RSVP_GOING_STATUS } from './config';

const alice = 'did:plc:alice' as Did;
const event = { uri: 'at://did:plc:host/event/1', cid: 'cid' } as Parameters<
	typeof rsvpOnBehalf
>[2];
const server = { post: vi.fn(async () => ({ ok: true })) };
const serverClient = server as unknown as Client;
const created = { ok: true, status: 200, data: { uri: 'at://did:plc:alice/rsvp/1' } };

type Answer = { ok: boolean; status: number; data?: object; headers?: Headers };
type Sent = { pathname: string; redirect: RequestRedirect | undefined; timeLimited: boolean };
/** Every request the person's session was asked to send. */
let sent: Sent[];
/** What `restoreSession` hands out: the person's session, whose server answers as `post` says.
 *  `post` hears each write as the bot's client was asked for it: its name, and its input. */
function restored(post: (nsid: string, options: { input: unknown }) => Promise<Answer>) {
	const handle = async (pathname: string, init: RequestInit) => {
		sent.push({
			pathname,
			redirect: init.redirect,
			timeLimited: init.signal instanceof AbortSignal && !init.signal.aborted
		});
		const answer = await post(pathname.replace('/xrpc/', ''), {
			input: JSON.parse(String(init.body))
		});
		const headers = new Headers(answer.headers);
		headers.set('content-type', 'application/json');
		return new Response(JSON.stringify(answer.data ?? {}), { status: answer.status, headers });
	};
	return { did: alice, session: { handle }, client: { post: unusedClient } };
}
/** The session's own client, which follows redirects and waits without end: never used. */
const unusedClient = vi.fn();

beforeEach(() => {
	vi.clearAllMocks();
	sent = [];
	mocks.viewerRsvp.mockResolvedValue(null);
});

describe('the reply bot acting for a person', () => {
	it('restores their session through the OAuth library, and writes with that session', async () => {
		const post = vi.fn(async () => created);
		mocks.restoreSession.mockResolvedValue(restored(post));
		expect(await rsvpOnBehalf(serverClient, alice, event)).toBe('ok');
		expect(mocks.restoreSession).toHaveBeenCalledExactlyOnceWith(alice);
		expect(post).toHaveBeenCalledExactlyOnceWith('com.atproto.repo.createRecord', {
			input: {
				repo: alice,
				collection: RSVP_COLLECTION,
				record: expect.objectContaining({
					status: RSVP_GOING_STATUS,
					subject: { uri: event.uri, cid: event.cid }
				})
			}
		});
	});
	it('writes without following a redirect and within a time limit, never with the session’s own client', async () => {
		mocks.restoreSession.mockResolvedValue(restored(vi.fn(async () => created)));
		expect(await rsvpOnBehalf(serverClient, alice, event)).toBe('ok');
		expect(sent).toEqual([
			{ pathname: '/xrpc/com.atproto.repo.createRecord', redirect: 'manual', timeLimited: true }
		]);
		expect(unusedClient).not.toHaveBeenCalled();
	});
	it('takes a redirect from their server for a failure to retry, and goes nowhere', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		for (const status of [301, 302, 307, 308]) {
			sent = [];
			const post = vi.fn(async () => ({
				ok: false,
				status,
				headers: new Headers({ location: 'https://elsewhere.example/anything' })
			}));
			mocks.restoreSession.mockResolvedValue(restored(post));
			expect(await rsvpOnBehalf(serverClient, alice, event)).toBe('error');
			expect(sent).toHaveLength(1);
		}
		// Nothing was indexed as written, and no one is told to sign in again.
		expect(server.post).not.toHaveBeenCalled();
		expect(mocks.getGrantInfo).not.toHaveBeenCalled();
		error.mockRestore();
	});
	it('asks them to sign in when there is no usable grant', async () => {
		mocks.restoreSession.mockResolvedValue(null);
		expect(await rsvpOnBehalf(serverClient, alice, event)).toBe('no-token');
		expect(mocks.viewerRsvp).not.toHaveBeenCalled();
	});
	it('retries later when it is not known whether the grant is gone, without logging the error itself', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		const busy = Object.assign(new Error('atproto-oauth: session lock busy'), {
			name: 'SessionLockError'
		});
		mocks.restoreSession.mockRejectedValue(busy);
		expect(await rsvpOnBehalf(serverClient, alice, event)).toBe('error');
		expect(error).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'SessionLockError');
		error.mockRestore();
	});
	it('flips an earlier answer instead of adding a second record', async () => {
		const post = vi.fn(async () => created);
		mocks.restoreSession.mockResolvedValue(restored(post));
		mocks.viewerRsvp.mockResolvedValue({
			rkey: 'old',
			value: { status: `${RSVP_COLLECTION}#interested` }
		});
		expect(await rsvpOnBehalf(serverClient, alice, event)).toBe('ok');
		expect(post).toHaveBeenCalledExactlyOnceWith(
			'com.atproto.repo.putRecord',
			expect.objectContaining({ input: expect.objectContaining({ rkey: 'old' }) })
		);
	});
});

describe('a write their server refuses', () => {
	const refused = (status: number, data: object = {}, headers = new Headers()) => {
		const post = vi.fn(async () => ({ ok: false, status, data, headers }));
		mocks.restoreSession.mockResolvedValue(restored(post));
	};
	let error: ReturnType<typeof vi.spyOn>;
	beforeEach(() => {
		error = vi.spyOn(console, 'error').mockImplementation(() => {});
	});

	it('means signed out on a 401 only when the grant is gone from storage', async () => {
		refused(401, { error: 'invalid_token' });
		mocks.getGrantInfo.mockResolvedValue(null);
		expect(await rsvpOnBehalf(serverClient, alice, event)).toBe('no-token');
		expect(mocks.getGrantInfo).toHaveBeenCalledExactlyOnceWith(alice);
	});
	it('is retried on a 401 while a grant is still stored: a failed refresh, or a newer sign-in', async () => {
		refused(401, { error: 'invalid_token' });
		mocks.getGrantInfo.mockResolvedValue({ issuedAt: new Date() });
		expect(await rsvpOnBehalf(serverClient, alice, event)).toBe('error');
	});
	it('is retried on a 401 when storage cannot say whether the grant is there', async () => {
		refused(401);
		mocks.getGrantInfo.mockRejectedValue(new Error('unavailable'));
		expect(await rsvpOnBehalf(serverClient, alice, event)).toBe('error');
	});
	it.each([
		['insufficient_scope in the body', { error: 'insufficient_scope' }, new Headers()],
		[
			'an insufficient_scope challenge',
			{},
			new Headers({ 'www-authenticate': 'DPoP error="insufficient_scope"' })
		],
		['the reference PDS’s ScopeMissingError', { error: 'ScopeMissingError' }, new Headers()]
	])('means a missing permission on a 403 with %s', async (_name, data, headers) => {
		refused(403, data, headers);
		expect(await rsvpOnBehalf(serverClient, alice, event)).toBe('no-token');
		expect(mocks.getGrantInfo).not.toHaveBeenCalled();
	});
	it('is retried on any other 403, which does not prove a missing permission', async () => {
		refused(403, { error: 'AccountTakedown' });
		expect(await rsvpOnBehalf(serverClient, alice, event)).toBe('error');
		expect(mocks.getGrantInfo).not.toHaveBeenCalled();
	});
	it('is retried when the request never went out, as after a newer sign-in', async () => {
		const gone = Object.assign(new Error('session was deleted by another process'), {
			name: 'TokenRefreshError'
		});
		const post = vi.fn(async () => {
			throw gone;
		});
		mocks.restoreSession.mockResolvedValue(restored(post));
		expect(await rsvpOnBehalf(serverClient, alice, event)).toBe('error');
		expect(error).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'TokenRefreshError');
	});
	it('is retried on a server error, logging the status and nothing from the response', async () => {
		refused(500, { error: 'InternalServerError', message: 'secret detail' });
		expect(await rsvpOnBehalf(serverClient, alice, event)).toBe('error');
		expect(error).toHaveBeenCalledExactlyOnceWith('[bot] RSVP write failed:', 500);
	});
});
