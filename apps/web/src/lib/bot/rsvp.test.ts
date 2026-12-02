import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '@atcute/client';
import type { Did } from '@atcute/lexicons';

const mocks = vi.hoisted(() => ({
	restoreSession: vi.fn(),
	viewerRsvp: vi.fn()
}));
vi.mock('#lib/atproto/server/oauth.js', () => ({
	getAuth: () => ({ api: { restoreSession: mocks.restoreSession } })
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

beforeEach(() => {
	vi.clearAllMocks();
	mocks.viewerRsvp.mockResolvedValue(null);
});

describe('the reply bot acting for a person', () => {
	it("restores their session through the OAuth library, and writes with that session's client", async () => {
		const post = vi.fn(async () => created);
		mocks.restoreSession.mockResolvedValue({ did: alice, session: {}, client: { post } });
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
		mocks.restoreSession.mockResolvedValue({ did: alice, session: {}, client: { post } });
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
	it('asks them to sign in again when their server refuses the write', async () => {
		const post = vi.fn(async () => ({ ok: false, status: 401, data: {} }));
		mocks.restoreSession.mockResolvedValue({ did: alice, session: {}, client: { post } });
		expect(await rsvpOnBehalf(serverClient, alice, event)).toBe('no-token');
	});
});
