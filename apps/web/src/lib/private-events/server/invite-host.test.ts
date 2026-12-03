import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EVENT_COLLECTION, eventUri, privateEventSpace, singleEvent } from '../ids';
import { GUEST_SCOPE } from '../scopes';
import type { CallerSession } from './caller';
import { createInvite, verifyInvite, type VerifiedInvite } from './invite-store';
import { inviteTestDb } from './invite-test-db';

const mocks = vi.hoisted(() => ({ restoreSession: vi.fn(), getGrantInfo: vi.fn() }));
vi.mock('#lib/atproto/server/oauth.js', () => ({
	getAuth: () => ({
		api: { restoreSession: mocks.restoreSession, getGrantInfo: mocks.getGrantInfo }
	})
}));

const { admitGuest, InviteHostError, readInvitedEvent } = await import('./invite-host');

const HOST = 'did:plc:hosthosthosthosthosthost';
const GUEST = 'did:plc:guestguestguestguestgues';
const RKEY = '3lzzzzzzzzzzz';
const SPACE = privateEventSpace(HOST, RKEY);
const URI = eventUri(singleEvent(HOST, RKEY));
const RECORD = { $type: EVENT_COLLECTION, name: 'Dinner', startsAt: '2026-12-07T00:00:00.000Z' };

type Sent = { method: string; pathname: string; query: Record<string, string>; body?: unknown };
let sent: Sent[];
let answer: (sent: Sent) => Response | Promise<Response>;

/** The host's stored session: every request it sends is recorded. */
const hostSession = {
	did: HOST,
	handle: async (pathname: string, init: RequestInit) => {
		const url = new URL(pathname, 'https://pds.example.com');
		const one: Sent = {
			method: init.method ?? 'GET',
			pathname: url.pathname,
			query: Object.fromEntries(url.searchParams),
			...(init.body ? { body: JSON.parse(String(init.body)) } : {})
		};
		sent.push(one);
		return answer(one);
	}
};

const guest: CallerSession = { did: GUEST, scope: GUEST_SCOPE, handle: vi.fn() };

async function link(): Promise<VerifiedInvite> {
	const { db } = inviteTestDb();
	const made = await createInvite(db, { hostDid: HOST, eventKey: RKEY });
	return (await verifyInvite(db, made.id, made.secret))!;
}

const PRIVATE = { $type: 'com.atproto.memberspace.policy', publishPolicy: true };
const GET_SPACE = '/xrpc/com.atproto.space.getSpace';
const PUT_MEMBERS = '/xrpc/com.atproto.memberspace.putMembers';

/** A host's server where the space is a single private event's, unless told otherwise. */
const byMethod =
	(policy: Record<string, unknown> | undefined = PRIVATE) =>
	(one: Sent) =>
		one.pathname === GET_SPACE
			? Response.json({ space: SPACE, policy })
			: one.pathname === PUT_MEMBERS
				? Response.json({})
				: Response.json({ uri: URI, cid: 'bafyevent', value: RECORD });

const refuse = (status: number, error?: string) => () =>
	Response.json(error ? { error, message: `about ${GUEST} in ${SPACE}` } : {}, { status });

let logged: { mock: { calls: unknown[][] } };
beforeEach(() => {
	vi.resetAllMocks();
	sent = [];
	answer = byMethod();
	mocks.restoreSession.mockResolvedValue({ did: HOST, session: hostSession, client: {} });
	mocks.getGrantInfo.mockResolvedValue({ did: HOST });
	logged = vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('the host’s session, used for someone holding a link', () => {
	it('reads exactly the link’s event record, from the host’s own repo', async () => {
		const record = await readInvitedEvent(await link());
		expect(record).toEqual({ uri: URI, cid: 'bafyevent', rkey: RKEY, value: RECORD });
		expect(mocks.restoreSession).toHaveBeenCalledExactlyOnceWith(HOST);
		expect(sent).toEqual([
			{
				method: 'GET',
				pathname: '/xrpc/com.atproto.space.getRecord',
				query: { space: SPACE, repo: HOST, collection: EVENT_COLLECTION, rkey: RKEY }
			}
		]);
	});

	it('adds exactly the signed-in guest to the link’s space, to read and write, after checking the space', async () => {
		await admitGuest(await link(), guest);
		expect(mocks.restoreSession).toHaveBeenCalledExactlyOnceWith(HOST);
		expect(sent).toEqual([
			{ method: 'GET', pathname: GET_SPACE, query: { space: SPACE } },
			{
				method: 'POST',
				pathname: '/xrpc/com.atproto.memberspace.putMembers',
				query: {},
				body: { space: SPACE, members: [{ did: GUEST, read: true, write: true }] }
			}
		]);
		// The guest's own session is not what adds them.
		expect(guest.handle).not.toHaveBeenCalled();
	});

	it('adds no one to a space that is no longer a single private event’s', async () => {
		for (const policy of [
			{ ...PRIVATE, publicRead: true },
			{ ...PRIVATE, publishMembers: true },
			{ $type: 'com.atproto.managedspace.policy' },
			// A default argument would stand in for `undefined`: no policy at all is `{}` here.
			{}
		]) {
			sent = [];
			answer = byMethod(policy);
			await expect(admitGuest(await link(), guest)).rejects.toMatchObject({ reason: 'gone' });
			expect(sent.map((one) => one.pathname)).toEqual([GET_SPACE]);
		}
	});

	it('does nothing to add the host to their own event', async () => {
		await admitGuest(await link(), { ...guest, did: HOST });
		expect(mocks.restoreSession).not.toHaveBeenCalled();
		expect(sent).toEqual([]);
	});

	it('restores the session anew for each use, and keeps none', async () => {
		const invite = await link();
		await readInvitedEvent(invite);
		await admitGuest(invite, guest);
		expect(mocks.restoreSession).toHaveBeenCalledTimes(2);
	});

	it('refuses a link that was not proven, whatever it names', async () => {
		const forged = { hostDid: HOST, eventKey: RKEY };
		await expect(readInvitedEvent(forged)).rejects.toBeInstanceOf(TypeError);
		await expect(admitGuest(forged, guest)).rejects.toBeInstanceOf(TypeError);
		// A copy of a proven one is not proven either.
		await expect(admitGuest({ ...(await link()) }, guest)).rejects.toBeInstanceOf(TypeError);
		expect(mocks.restoreSession).not.toHaveBeenCalled();
		expect(sent).toEqual([]);
	});

	it('takes only the record it asked for', async () => {
		answer = () => Response.json({ uri: `${URI}x`, cid: 'bafyother', value: RECORD });
		await expect(readInvitedEvent(await link())).rejects.toMatchObject({ reason: 'unavailable' });
	});
});

describe('the host’s session, when it fails', () => {
	const each = [
		['read', async () => readInvitedEvent(await link())],
		['admission', async () => admitGuest(await link(), guest)]
	] as const;

	for (const [name, run] of each) {
		it(`${name}: no stored grant means the host must sign in again`, async () => {
			mocks.restoreSession.mockResolvedValue(null);
			await expect(run()).rejects.toMatchObject({ reason: 'host-away' });
			expect(sent).toEqual([]);
		});

		it(`${name}: a restore that could not be decided is a retry, not a gone grant`, async () => {
			mocks.restoreSession.mockRejectedValue(
				Object.assign(new Error('busy'), { name: 'SessionLockError' })
			);
			await expect(run()).rejects.toMatchObject({ reason: 'unavailable' });
			expect(mocks.getGrantInfo).not.toHaveBeenCalled();
		});

		it(`${name}: a 401 with the grant still stored is a retry`, async () => {
			answer = refuse(401, 'invalid_token');
			await expect(run()).rejects.toMatchObject({ reason: 'unavailable' });
			expect(mocks.getGrantInfo).toHaveBeenCalledExactlyOnceWith(HOST);
		});

		it(`${name}: a 401 with the grant gone from storage means sign in again`, async () => {
			answer = refuse(401, 'invalid_token');
			mocks.getGrantInfo.mockResolvedValue(null);
			await expect(run()).rejects.toMatchObject({ reason: 'host-away' });
		});

		it(`${name}: a 401 while storage cannot be read is a retry`, async () => {
			answer = refuse(401);
			mocks.getGrantInfo.mockRejectedValue(new Error('d1 down'));
			await expect(run()).rejects.toMatchObject({ reason: 'unavailable' });
		});

		it(`${name}: a request that never went out is sorted the same way`, async () => {
			answer = () => {
				throw new TypeError('fetch failed');
			};
			await expect(run()).rejects.toMatchObject({ reason: 'unavailable' });
			mocks.getGrantInfo.mockResolvedValue(null);
			await expect(run()).rejects.toMatchObject({ reason: 'host-away' });
		});

		it(`${name}: a grant without the scope means sign in again`, async () => {
			answer = refuse(403, 'ScopeMissingError');
			await expect(run()).rejects.toMatchObject({ reason: 'host-away' });
		});

		it(`${name}: any other refusal, a rate limit and an outage are retries`, async () => {
			for (const response of [refuse(403, 'Forbidden'), refuse(429), refuse(500), refuse(400)]) {
				answer = response;
				await expect(run()).rejects.toMatchObject({ reason: 'unavailable' });
			}
		});

		it(`${name}: an event or space that is not there is gone`, async () => {
			for (const error of ['RecordNotFound', 'SpaceNotFound', 'SpaceDeleted']) {
				answer = refuse(400, error);
				await expect(run()).rejects.toMatchObject({ reason: 'gone' });
			}
		});

		it(`${name}: logs the operation and the failure's kind, and no one's name`, async () => {
			answer = refuse(500, 'InternalServerError');
			await expect(run()).rejects.toBeInstanceOf(InviteHostError);
			const lines = logged.mock.calls.map((call: unknown[]) => call.join(' ')).join('\n');
			expect(lines).toContain('[invites]');
			for (const secret of [HOST, GUEST, RKEY, SPACE, 'about']) {
				expect(lines).not.toContain(secret);
			}
		});
	}
});
