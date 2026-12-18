import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { COPY_SCHEMA } from './invite-copies';
import { env } from 'cloudflare:workers';
import type { GrantInfo } from '@svelte-atproto/oauth/server';
import { EVENT_COLLECTION, eventUri, singleEvent } from '../ids';
import { GUEST_SCOPE, HOST_SCOPE } from '../scopes';
import type { CallerSession } from './caller';
import { createInvite, revokeInvites, verifyInvite, isVerifiedInvite } from './invite-store';
import { inviteTestDb } from './invite-test-db';

const mocks = vi.hoisted(() => ({
	dev: { value: false },
	getGrantInfo: vi.fn(),
	readInvitedEvent: vi.fn(),
	isOnGuestList: vi.fn(),
	readInvitedPicture: vi.fn(),
	admitGuest: vi.fn(),
	readPrivateEvent: vi.fn(),
	ownPrivateSpace: vi.fn(),
	readPrivateEventForEdit: vi.fn(),
	putPrivateRsvp: vi.fn(),
	callers: new Map<unknown, unknown>()
}));
vi.mock('$app/env', () => ({
	get dev() {
		return mocks.dev.value;
	}
}));
vi.mock('#lib/atproto/server/oauth.js', () => ({
	getAuth: () => ({ api: { getGrantInfo: mocks.getGrantInfo } })
}));
vi.mock('./invite-host', async (original) => ({
	...(await original<typeof import('./invite-host')>()),
	readInvitedEvent: mocks.readInvitedEvent,
	isOnGuestList: mocks.isOnGuestList,
	readInvitedPicture: mocks.readInvitedPicture,
	admitGuest: mocks.admitGuest
}));
vi.mock('./events', async (original) => ({
	...(await original<typeof import('./events')>()),
	readPrivateEvent: mocks.readPrivateEvent,
	ownPrivateSpace: mocks.ownPrivateSpace,
	readPrivateEventForEdit: mocks.readPrivateEventForEdit,
	putPrivateRsvp: mocks.putPrivateRsvp,
	namePeople: async (dids: string[]) =>
		new Map(dids.map((did) => [did, { did, handle: 'host.example.com' }]))
}));
vi.mock('./people', () => ({ verifiedHandle: async () => 'host.example.com' }));
vi.mock('./caller', () => ({
	callerSession: async (session: unknown) => mocks.callers.get(session) ?? null
}));

const { InviteHostError } = await import('./invite-host');
const { PrivateEventRefused } = await import('./events');
const {
	answerInvite,
	copyInviteLink,
	createInviteLink,
	grantLasts,
	inviteLinksOf,
	openInvite,
	readInvitePicture,
	revokeInviteLinks
} = await import('./invites');

const HOST = 'did:plc:hosthosthosthosthosthost';
const GUEST = 'did:plc:guestguestguestguestgues';
const RKEY = '3lzzzzzzzzzzz';
const ADDRESS = singleEvent(HOST, RKEY);
const URI = eventUri(ADDRESS);
const HREF = `/p/host.example.com/private/${RKEY}`;
const CID = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
const KEY = 'k'.repeat(64);
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-02T00:00:00Z');
const RECORD = {
	$type: EVENT_COLLECTION,
	name: 'Dinner',
	createdAt: '2026-12-01T00:00:00.000Z',
	startsAt: '2026-12-07T18:00:00.000Z',
	media: [
		// One atmo would serve, and one it would not (no blob).
		{
			role: 'thumbnail',
			content: { $type: 'blob', ref: { $link: CID }, mimeType: 'image/webp', size: 1234 }
		},
		{ role: 'thumbnail', content: {} }
	]
};
const BYTES = new Uint8Array([1, 2, 3, 4]);

const hostCaller: CallerSession = { did: HOST, scope: HOST_SCOPE, handle: vi.fn() };
const guestCaller: CallerSession = { did: GUEST, scope: GUEST_SCOPE, handle: vi.fn() };
const ungranted: CallerSession = { did: GUEST, scope: 'atproto', handle: vi.fn() };

let made: Awaited<ReturnType<typeof inviteTestDb>>;
let link: { id: string; secret: string };
const limit = { link: vi.fn(), person: vi.fn() };

/** A request with its own session and cookie jar. */
function request(
	caller: CallerSession | null,
	jar = new Map<string, string>(),
	address = '192.0.2.7'
) {
	const session = caller ? { of: caller.did } : null;
	if (session) mocks.callers.set(session, caller);
	const options = new Map<string, unknown>();
	const deleted = new Map<string, unknown>();
	return {
		jar,
		options,
		locals: { session: session as never },
		deleted,
		cookies: {
			get: (name: string) => jar.get(name),
			set: (name: string, value: string, opts: unknown) => {
				jar.set(name, value);
				options.set(name, opts);
			},
			delete: (name: string, opts: unknown) => {
				jar.delete(name);
				deleted.set(name, opts);
			}
		},
		getClientAddress: () => address
	};
}

function grant(issuedDaysAgo: number, over: Partial<GrantInfo> = {}): GrantInfo {
	const issued = NOW - issuedDaysAgo * DAY;
	const session = 730 * DAY;
	return {
		refreshable: true,
		assumed: { session, refresh: 90 * DAY, source: 'reference-pds' },
		estimate: {
			sessionEndsAt: new Date(issued + session),
			refreshableUntil: new Date(NOW + 90 * DAY),
			usableUntil: new Date(NOW + 90 * DAY),
			usableUntilIfRefreshed: new Date(issued + session)
		},
		...over
	} as GrantInfo;
}

beforeEach(async () => {
	vi.resetAllMocks();
	mocks.callers.clear();
	mocks.dev.value = false;
	made = inviteTestDb();
	link = await createInvite(made.db, { hostDid: HOST, eventKey: RKEY });
	made.queries.length = 0;
	limit.link.mockResolvedValue({ success: true });
	limit.person.mockResolvedValue({ success: true });
	Object.assign(env, {
		INVITES_DB: made.db,
		INVITE_COPY_KEYS: undefined,
		COOKIE_SECRET: KEY,
		INVITE_LINK_RATE_LIMITER: { limit: limit.link },
		INVITE_PERSON_RATE_LIMITER: { limit: limit.person }
	});
	mocks.readInvitedEvent.mockResolvedValue({
		uri: URI,
		cid: 'bafyevent',
		rkey: RKEY,
		value: RECORD
	});
	mocks.admitGuest.mockResolvedValue(undefined);
	mocks.isOnGuestList.mockResolvedValue(false);
	mocks.readInvitedPicture.mockResolvedValue({ bytes: BYTES, type: 'image/webp' });
	mocks.readPrivateEvent.mockResolvedValue(null);
	mocks.ownPrivateSpace.mockResolvedValue('at:space/x');
	mocks.putPrivateRsvp.mockResolvedValue(undefined);
	mocks.readPrivateEventForEdit.mockResolvedValue({ ...RECORD, did: HOST, rkey: RKEY });
	mocks.getGrantInfo.mockResolvedValue(grant(1));
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('whether a host’s sign-in will last until the event ends (an estimate)', () => {
	const until = NOW + 30 * DAY;
	it('probably, when the grant’s assumed end is after the event', () => {
		expect(grantLasts(grant(1), until, NOW)).toBe('probably');
	});
	it('asks for a new sign-in when the stored one ends first', () => {
		expect(grantLasts(grant(720), until, NOW)).toBe('sign-in');
	});
	it('asks for a new sign-in when nothing is stored, or its times are unknown', () => {
		expect(grantLasts(null, until, NOW)).toBe('sign-in');
		const unknown = grant(1);
		unknown.estimate.usableUntilIfRefreshed = null;
		expect(grantLasts(unknown, until, NOW)).toBe('sign-in');
	});
	it('says so when even a new sign-in would end before the event', () => {
		expect(grantLasts(grant(1), NOW + 800 * DAY, NOW)).toBe('too-far');
	});
	it('asks for a new sign-in from a grant that cannot be refreshed', () => {
		const short = grant(0, { refreshable: false });
		short.estimate.usableUntilIfRefreshed = new Date(NOW + 60 * 60 * 1000);
		expect(grantLasts(short, until, NOW)).toBe('sign-in');
	});
});

describe('a host making a link', () => {
	it('gets its address once, with the secret in the fragment, and a verifier is stored', async () => {
		const answer = await createInviteLink(hostCaller, RKEY, 'https://atmo.example', NOW);
		if (answer.state !== 'made') throw new Error(answer.state);
		const url = new URL(answer.url);
		expect(url.origin + url.pathname).toBe(`https://atmo.example/invite/${answer.link.id}`);
		expect(url.search).toBe('');
		const invite = await verifyInvite(made.db, answer.link.id, url.hash.slice(1));
		expect(invite).toEqual({ hostDid: HOST, eventKey: RKEY });
		expect(mocks.readPrivateEventForEdit).toHaveBeenCalledWith(hostCaller, RKEY);
		expect(mocks.getGrantInfo).toHaveBeenCalledExactlyOnceWith(HOST);
	});

	it('gets none for an event that is not theirs or not there', async () => {
		mocks.readPrivateEventForEdit.mockResolvedValue(null);
		await expect(createInviteLink(guestCaller, RKEY, 'https://atmo.example')).rejects.toThrow(
			new PrivateEventRefused('no-event').message
		);
		mocks.readPrivateEventForEdit.mockRejectedValue(new PrivateEventRefused('no-grant'));
		await expect(createInviteLink(ungranted, RKEY, 'https://atmo.example')).rejects.toThrow(
			new PrivateEventRefused('no-grant').message
		);
		expect(await inviteLinksOf(guestCaller, RKEY)).toEqual([]);
	});

	it('gets none for a space that is not a single private event’s own', async () => {
		for (const reason of ['not-private', 'not-single', 'no-event', 'unchecked'] as const) {
			mocks.ownPrivateSpace.mockRejectedValue(new PrivateEventRefused(reason));
			await expect(createInviteLink(hostCaller, RKEY, 'https://atmo.example', NOW)).rejects.toThrow(
				new PrivateEventRefused(reason).message
			);
		}
		expect(mocks.ownPrivateSpace).toHaveBeenCalledWith(hostCaller, RKEY, 'no-event');
		// Refused before the grant is looked at, and nothing was stored.
		expect(mocks.getGrantInfo).not.toHaveBeenCalled();
		expect(await inviteLinksOf(hostCaller, RKEY)).toHaveLength(1);
	});

	it('is asked to sign in again first when the grant will not last to the event’s end', async () => {
		mocks.getGrantInfo.mockResolvedValue(grant(729));
		const before = await inviteLinksOf(hostCaller, RKEY);
		expect(await createInviteLink(hostCaller, RKEY, 'https://atmo.example', NOW)).toEqual({
			state: 'sign-in'
		});
		mocks.getGrantInfo.mockResolvedValue(null);
		expect(await createInviteLink(hostCaller, RKEY, 'https://atmo.example', NOW)).toEqual({
			state: 'sign-in'
		});
		expect(await inviteLinksOf(hostCaller, RKEY)).toEqual(before);
	});

	it('measures to the event’s end, or a day past its start without one', async () => {
		// Ends in 3 days by the estimate: the event starts in 5.
		mocks.getGrantInfo.mockResolvedValue(grant(727));
		expect((await createInviteLink(hostCaller, RKEY, 'https://a.example', NOW)).state).toBe(
			'sign-in'
		);
		mocks.readPrivateEventForEdit.mockResolvedValue({
			...RECORD,
			did: HOST,
			rkey: RKEY,
			startsAt: '2026-12-02T12:00:00.000Z',
			endsAt: '2026-12-04T12:00:00.000Z'
		});
		expect((await createInviteLink(hostCaller, RKEY, 'https://a.example', NOW)).state).toBe('made');
		mocks.readPrivateEventForEdit.mockResolvedValue({
			...RECORD,
			did: HOST,
			rkey: RKEY,
			startsAt: '2026-12-02T12:00:00.000Z',
			endsAt: '2026-12-06T12:00:00.000Z'
		});
		expect((await createInviteLink(hostCaller, RKEY, 'https://a.example', NOW)).state).toBe(
			'sign-in'
		);
	});

	it('is refused, not given a link, when the grant cannot be read', async () => {
		mocks.getGrantInfo.mockRejectedValue(new Error('d1 down'));
		await expect(createInviteLink(hostCaller, RKEY, 'https://atmo.example')).rejects.toThrow(
			new PrivateEventRefused('unchecked').message
		);
	});

	it('sees their working links, and revokes one of their own', async () => {
		expect(await inviteLinksOf(hostCaller, RKEY)).toEqual([
			{ id: link.id, createdAt: expect.any(Number), recovery: 'unavailable' }
		]);
		// Someone else naming the same link changes nothing.
		await revokeInviteLinks(guestCaller, { rkey: RKEY, id: link.id });
		expect(await inviteLinksOf(hostCaller, RKEY)).toHaveLength(1);
		await revokeInviteLinks(hostCaller, { rkey: RKEY, id: link.id });
		expect(await inviteLinksOf(hostCaller, RKEY)).toEqual([]);
	});

	it('is told when their links could not be read, not that there are none', async () => {
		Object.assign(env, { INVITES_DB: undefined });
		expect(await inviteLinksOf(hostCaller, RKEY)).toBeNull();
	});
});

describe('host-only encrypted copies', () => {
	const origin = 'https://atmo.example';
	const key = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
	const original = key();
	const rotated = key();
	const keys = (...values: string[]) =>
		Object.assign(env, { INVITE_COPY_KEYS: JSON.stringify(values) });
	const copy = (id: string, caller = hostCaller, rkey = RKEY) =>
		copyInviteLink(caller, { id, rkey }, origin);
	async function create() {
		const answer = await createInviteLink(hostCaller, RKEY, origin, NOW);
		if (answer.state !== 'made') throw new Error(answer.state);
		return {
			id: answer.link.id,
			recovery: answer.link.recovery,
			url: answer.url,
			secret: new URL(answer.url).hash.slice(1)
		};
	}
	beforeEach(() => {
		keys(original);
		const sql = readFileSync(
			new URL('../../../../migrations/invites/0003_invite_copies.sql', import.meta.url),
			'utf8'
		);
		expect(
			sql
				.replace(/^--.*$/gm, '')
				.replace(/\s+/g, ' ')
				.trim()
		).toBe((COPY_SCHEMA.join('; ') + ';').replace(/\s+/g, ' '));
		made.sqlite.exec(sql);
	});

	it('recovers the exact URL for a fresh host session, never on a listing or a legacy link', async () => {
		const fresh = await create();
		expect(fresh.recovery).toBe('saved');
		const listing = await inviteLinksOf(hostCaller, RKEY);
		expect(listing).toEqual(
			expect.arrayContaining([
				{ id: fresh.id, createdAt: NOW, recovery: 'saved' },
				{ id: link.id, createdAt: expect.any(Number), recovery: 'legacy' }
			])
		);
		const stored = JSON.stringify(
			made.sqlite
				.prepare('SELECT * FROM invite_links LEFT JOIN invite_copies ON id = link_id')
				.all()
		);
		expect(stored.includes(fresh.secret) || stored.includes(original)).toBe(false);
		await expect(copy(link.id)).rejects.toThrow(PrivateEventRefused);
		expect(await verifyInvite(made.db, link.id, link.secret)).toBeTruthy();
		const session = { ...hostCaller, handle: vi.fn() };
		expect((await copy(fresh.id, session)).url === fresh.url).toBe(true);
		expect(mocks.readPrivateEventForEdit).toHaveBeenLastCalledWith(session, RKEY);
		expect(mocks.ownPrivateSpace).toHaveBeenLastCalledWith(session, RKEY, 'no-event');
	});

	it('requires a current host grant, event, private policy and matching row', async () => {
		const { id } = await create();
		mocks.readPrivateEventForEdit.mockRejectedValueOnce(new PrivateEventRefused('no-grant'));
		await expect(copy(id, ungranted)).rejects.toThrow(PrivateEventRefused);
		mocks.readPrivateEventForEdit.mockResolvedValueOnce(null);
		await expect(copy(id)).rejects.toThrow(PrivateEventRefused);
		mocks.ownPrivateSpace.mockRejectedValueOnce(new PrivateEventRefused('not-private'));
		await expect(copy(id)).rejects.toThrow(PrivateEventRefused);
		mocks.readPrivateEventForEdit.mockResolvedValueOnce({ did: GUEST, rkey: RKEY });
		await expect(copy(id, { ...hostCaller, did: GUEST })).rejects.toThrow(PrivateEventRefused);
		mocks.readPrivateEventForEdit.mockResolvedValueOnce({ did: HOST, rkey: 'other' });
		await expect(copy(id, hostCaller, 'other')).rejects.toThrow(PrivateEventRefused);
	});

	it('rotates without rewriting or invalidating links and fails closed on a missing version', async () => {
		const first = await create();
		keys(rotated, original);
		const second = await create();
		expect((await copy(first.id)).url === first.url).toBe(true);
		keys(rotated);
		expect((await copy(second.id)).url === second.url).toBe(true);
		await expect(copy(first.id)).rejects.toThrow(PrivateEventRefused);
		expect(
			(await inviteLinksOf(hostCaller, RKEY))?.find((row) => row.id === first.id)?.recovery
		).toBe('unavailable');
		expect(await verifyInvite(made.db, first.id, first.secret)).toBeTruthy();
		keys(original, rotated);
		expect((await copy(first.id)).url === first.url).toBe(true);
	});

	it('still creates once-visible links without a usable key or migration, without logging failures', async () => {
		const cookie = key();
		Object.assign(env, { COOKIE_SECRET: cookie });
		for (const raw of [undefined, '{invalid', '["short"]', JSON.stringify([cookie])]) {
			Object.assign(env, { INVITE_COPY_KEYS: raw });
			const fresh = await create();
			expect(fresh.recovery).toBe('unavailable');
			await expect(copy(fresh.id)).rejects.toThrow(PrivateEventRefused);
			expect(await verifyInvite(made.db, fresh.id, fresh.secret)).toBeTruthy();
			expect(
				(await inviteLinksOf(hostCaller, RKEY))?.every((row) => row.recovery === 'unavailable')
			).toBe(true);
		}
		keys(original);
		made.sqlite.exec('DROP TRIGGER forget_invite_copy; DROP TABLE invite_copies');
		const fresh = await create();
		expect(fresh.recovery).toBe('unavailable');
		await expect(copy(fresh.id)).rejects.toThrow(PrivateEventRefused);
		expect(await verifyInvite(made.db, fresh.id, fresh.secret)).toBeTruthy();
		expect(console.error).not.toHaveBeenCalled();
	});

	it('does not release a fragment when revoked during recovery', async () => {
		const { id } = await create();
		const prepare = made.db.prepare.bind(made.db);
		let revoked = false;
		vi.spyOn(made.db, 'prepare').mockImplementation((sql) => {
			if (sql.startsWith('SELECT verifier')) {
				made.sqlite.prepare('UPDATE invite_links SET revoked_at = 1 WHERE id = ?').run(id);
				revoked = true;
			}
			return prepare(sql);
		});
		await expect(copy(id)).rejects.toThrow(PrivateEventRefused);
		expect(revoked).toBe(true);
	});

	it('rejects tampering with ciphertext, host, event or verifier', async () => {
		const { id } = await create();
		for (const [sql, caller, rkey] of [
			["UPDATE invite_links SET host_did = 'other'", { ...hostCaller, did: 'other' }, RKEY],
			["UPDATE invite_links SET event_key = 'other'", hostCaller, 'other'],
			["UPDATE invite_links SET verifier = 'invalid'", hostCaller, RKEY],
			[
				"UPDATE invite_copies SET ciphertext = replace(hex(zeroblob(40)), '0', 'A')",
				hostCaller,
				RKEY
			]
		] as const) {
			made.sqlite.exec('SAVEPOINT original; ' + sql);
			mocks.readPrivateEventForEdit.mockResolvedValueOnce({ did: caller.did, rkey });
			await expect(copy(id, caller, rkey)).rejects.toThrow(PrivateEventRefused);
			made.sqlite.exec('ROLLBACK TO original; RELEASE original');
		}
	});

	it('revocation removes copies even with recovery disabled and stops pending proof', async () => {
		const first = await create();
		await create();
		const req = request(null);
		expect((await openInvite(req, { id: first.id, secret: first.secret })).state).toBe('event');
		keys();
		await revokeInviteLinks(hostCaller, { rkey: RKEY, id: first.id });
		expect(made.sqlite.prepare('SELECT link_id FROM invite_copies').all()).toHaveLength(1);
		keys(original);
		await expect(copy(first.id)).rejects.toThrow(PrivateEventRefused);
		expect((await openInvite(req, { id: first.id, secret: null })).state).toBe('invalid');
		await revokeInviteLinks(hostCaller, { rkey: RKEY });
		expect(made.sqlite.prepare('SELECT link_id FROM invite_copies').all()).toHaveLength(0);
	});
});

describe('opening a link', () => {
	it('shows a signed-out holder the event, read with the host’s session, and no guest list', async () => {
		const req = request(null);
		const view = await openInvite(req, link);
		if (view.state !== 'event') throw new Error(view.state);
		expect(view.eventData).toMatchObject({
			name: 'Dinner',
			did: HOST,
			rkey: RKEY,
			cid: 'bafyevent'
		});
		expect(view.actorDid).toBe(HOST);
		expect(view.hostProfile).toEqual({ did: HOST, handle: 'host.example.com' });
		expect(view.granted).toBeNull();
		// Nothing about other people.
		expect(Object.keys(view).sort()).toEqual(
			['actorDid', 'description', 'eventData', 'granted', 'hostProfile', 'rkey', 'state'].sort()
		);
		// Its pictures, those atmo serves itself, for the page to load from the link's own route.
		expect(view.eventData.media).toEqual([RECORD.media[0]]);
		// The guest list is read for someone signed out too, who is on none: the host's server
		// sees the same requests whether or not the opener is signed in.
		expect(mocks.isOnGuestList).toHaveBeenCalledExactlyOnceWith(
			mocks.readInvitedEvent.mock.calls[0][0],
			null
		);
		const [invite] = mocks.readInvitedEvent.mock.calls[0];
		expect(isVerifiedInvite(invite)).toBe(true);
		expect(invite).toEqual({ hostDid: HOST, eventKey: RKEY });
		// Opening adds no one.
		expect(mocks.admitGuest).not.toHaveBeenCalled();
		expect(mocks.putPrivateRsvp).not.toHaveBeenCalled();
	});

	it('gives the preview nothing that would load from another service by itself', async () => {
		const menu = { name: 'Menu', uri: 'https://example.com/menu' };
		mocks.readInvitedEvent.mockResolvedValue({
			uri: URI,
			cid: 'bafyevent',
			rkey: RKEY,
			value: {
				...RECORD,
				// On now, so the view would play the stream at once; and no description, so it would
				// open the comments at once.
				startsAt: new Date(Date.now() - 60_000).toISOString(),
				endsAt: new Date(Date.now() + 3_600_000).toISOString(),
				bskyPostRef: { uri: 'at://did:plc:x/app.bsky.feed.post/1', cid: 'c', showComments: true },
				uris: [
					{ name: 'Live', uri: 'https://stream.place/host.example.com' },
					menu,
					{ name: 'Event Image', uri: 'https://images.example.com/flyer.jpg' }
				],
				poster: { url: 'https://images.example.com/poster.jpg' }
			}
		});
		const view = await openInvite(request(null), link);
		if (view.state !== 'event') throw new Error(view.state);
		expect(view.eventData).not.toHaveProperty('bskyPostRef');
		expect(view.eventData).not.toHaveProperty('poster');
		expect(view.eventData.uris).toEqual([menu]);
		expect(JSON.stringify(view)).not.toMatch(/stream\.place|app\.bsky\.feed\.post|images\.example/);
	});

	it('answers the same for a wrong secret, an unknown id, a malformed and a revoked link', async () => {
		const wrong = 'A'.repeat(43);
		const views = [
			await openInvite(request(null), { id: link.id, secret: wrong }),
			await openInvite(request(null), { id: 'A'.repeat(22), secret: link.secret }),
			await openInvite(request(null), { id: 'nope', secret: link.secret }),
			await openInvite(request(null), { id: link.id, secret: 'nope' }),
			await openInvite(request(null), { id: link.id, secret: null })
		];
		await revokeInvites(made.db, { hostDid: HOST, eventKey: RKEY, id: link.id });
		views.push(await openInvite(request(null), link));
		for (const view of views) expect(view).toEqual({ state: 'invalid' });
		expect(mocks.readInvitedEvent).not.toHaveBeenCalled();
	});

	it('looks nothing up and counts nothing for what is not a link’s id', async () => {
		expect(await openInvite(request(null), { id: '../../x', secret: link.secret })).toEqual({
			state: 'invalid'
		});
		expect(made.queries).toEqual([]);
		expect(limit.link).not.toHaveBeenCalled();
	});

	it('counts each attempt per person before the link is looked up, and a proven link’s use before the host’s session', async () => {
		const order: string[] = [];
		limit.person.mockImplementation(async () => (order.push('person'), { success: true }));
		limit.link.mockImplementation(async () => (order.push('link'), { success: true }));
		mocks.readInvitedEvent.mockImplementation(async () => {
			order.push('host session');
			return { uri: URI, cid: 'bafyevent', rkey: RKEY, value: RECORD };
		});
		const queried = () => made.queries.length;
		limit.person.mockImplementationOnce(async () => {
			expect(queried()).toBe(0);
			order.push('person');
			return { success: true };
		});
		limit.link.mockImplementationOnce(async () => {
			// The link was looked up and proven before it is counted.
			expect(queried()).toBe(1);
			order.push('link');
			return { success: true };
		});
		await openInvite(request(null), link);
		expect(order).toEqual(['person', 'link', 'host session']);
		expect(limit.link).toHaveBeenCalledExactlyOnceWith({ key: `link:${link.id}` });
		expect(limit.person).toHaveBeenCalledExactlyOnceWith({ key: 'ip:192.0.2.7' });
		await openInvite(request(guestCaller), link);
		expect(limit.person).toHaveBeenLastCalledWith({ key: `did:${GUEST}` });

		// Answering counts the same way, before the guest is added.
		order.length = 0;
		mocks.admitGuest.mockImplementation(async () => void order.push('host session'));
		await answerInvite(request(guestCaller), { ...link, status: 'going', cid: 'bafyevent' });
		expect(order).toEqual(['person', 'link', 'host session']);
	});

	it('keeps a proven link over its limit away from the host’s session', async () => {
		limit.link.mockResolvedValue({ success: false });
		expect(await openInvite(request(null), link)).toEqual({ state: 'busy' });
		expect(
			await answerInvite(request(guestCaller), { ...link, status: 'going', cid: 'bafyevent' })
		).toEqual({ state: 'busy' });
		expect(mocks.readInvitedEvent).not.toHaveBeenCalled();
		expect(mocks.admitGuest).not.toHaveBeenCalled();
		expect(mocks.putPrivateRsvp).not.toHaveBeenCalled();
		limit.link.mockRejectedValue(new Error('down'));
		expect(await openInvite(request(null), link)).toEqual({ state: 'unavailable' });
		expect(mocks.readInvitedEvent).not.toHaveBeenCalled();
	});

	it('counts nothing against a link for an attempt that proves nothing', async () => {
		const pending = request(null);
		await openInvite(pending, link);
		const other = await createInvite(made.db, { hostDid: HOST, eventKey: 'another' });
		const [[cookie, value]] = [...pending.jar];
		limit.link.mockClear();
		mocks.readInvitedEvent.mockClear();

		const going = { status: 'going' as const, cid: 'bafyevent' };
		const attempts = [
			// A wrong secret, an unknown id, a malformed secret, no secret and no pending invitation.
			() => openInvite(request(null), { id: link.id, secret: 'A'.repeat(43) }),
			() => openInvite(request(null), { id: 'A'.repeat(22), secret: link.secret }),
			() => openInvite(request(null), { id: link.id, secret: 'nope' }),
			() => openInvite(request(null), { id: link.id, secret: null }),
			// Another link's secret, and another link's pending invitation.
			() => openInvite(request(null), { id: link.id, secret: other.secret }),
			() =>
				openInvite(request(null, new Map([[cookie, value.replace(link.id, other.id)]])), {
					id: other.id,
					secret: null
				}),
			// The same through an answer, signed in.
			() => answerInvite(request(guestCaller), { id: link.id, secret: 'A'.repeat(43), ...going }),
			() => answerInvite(request(guestCaller), { id: link.id, secret: null, ...going })
		];
		for (const attempt of attempts) expect(await attempt()).toEqual({ state: 'invalid' });
		await revokeInvites(made.db, { hostDid: HOST, eventKey: RKEY, id: link.id });
		expect(await openInvite(request(null), link)).toEqual({ state: 'invalid' });
		expect(await openInvite(request(null, pending.jar), { id: link.id, secret: null })).toEqual({
			state: 'invalid'
		});

		expect(limit.link).not.toHaveBeenCalled();
		// Each was counted against the person, and none reached the host's session.
		expect(limit.person).toHaveBeenCalledTimes(1 + attempts.length + 2);
		expect(mocks.readInvitedEvent).not.toHaveBeenCalled();
		expect(mocks.admitGuest).not.toHaveBeenCalled();
	});

	it('cannot be locked for its holders by someone who knows only its id, from many addresses', async () => {
		// Limiters that count, with the limits of wrangler.jsonc.
		const counts = new Map<string, number>();
		const counting = (max: number) => ({
			limit: async ({ key }: { key: string }) => {
				counts.set(key, (counts.get(key) ?? 0) + 1);
				return { success: counts.get(key)! <= max };
			}
		});
		Object.assign(env, {
			INVITE_PERSON_RATE_LIMITER: counting(30),
			INVITE_LINK_RATE_LIMITER: counting(120)
		});

		// Ten addresses, each trying as often as its own limit allows and then some: 400 attempts
		// in the minute, where 120 on the link would once have been enough.
		const answers = new Map<string, number>();
		for (let address = 0; address < 10; address++) {
			for (let attempt = 0; attempt < 40; attempt++) {
				const view = await openInvite(request(null, new Map(), `198.51.100.${address}`), {
					id: link.id,
					secret: 'A'.repeat(43)
				});
				answers.set(view.state, (answers.get(view.state) ?? 0) + 1);
			}
		}
		// Each address got 30 "doesn't work" and then its own "too many tries".
		expect(Object.fromEntries(answers)).toEqual({ invalid: 300, busy: 100 });
		expect(counts.get(`link:${link.id}`)).toBeUndefined();
		// One read of the links' database for each attempt within a person's limit, and no more.
		expect(made.queries).toHaveLength(300);
		expect(mocks.readInvitedEvent).not.toHaveBeenCalled();

		// Someone the host invited, in the same minute: they see the event, and can answer.
		expect((await openInvite(request(null), link)).state).toBe('event');
		expect(
			(await answerInvite(request(guestCaller), { ...link, status: 'going', cid: 'bafyevent' }))
				.state
		).toBe('answered');
		expect(counts.get(`link:${link.id}`)).toBe(2);
	});

	it('does not count someone over their own limit against the link’s', async () => {
		limit.person.mockResolvedValue({ success: false });
		for (let i = 0; i < 5; i++) {
			expect(await openInvite(request(null), link)).toEqual({ state: 'busy' });
		}
		expect(
			await answerInvite(request(guestCaller), { ...link, status: 'going', cid: null })
		).toEqual({ state: 'busy' });
		expect(limit.person).toHaveBeenCalledTimes(6);
		expect(limit.link).not.toHaveBeenCalled();
		// Nothing is looked up for them either.
		expect(made.queries).toEqual([]);
		expect(mocks.readInvitedEvent).not.toHaveBeenCalled();
	});

	it('refuses without either rate limiter outside development, counting nothing, and runs without them in it', async () => {
		for (const missing of ['INVITE_LINK_RATE_LIMITER', 'INVITE_PERSON_RATE_LIMITER']) {
			Object.assign(env, {
				INVITE_LINK_RATE_LIMITER: { limit: limit.link },
				INVITE_PERSON_RATE_LIMITER: { limit: limit.person },
				[missing]: undefined
			});
			expect(await openInvite(request(null), link)).toEqual({ state: 'unavailable' });
			expect(
				await answerInvite(request(guestCaller), { ...link, status: 'going', cid: null })
			).toEqual({ state: 'unavailable' });
		}
		expect(limit.link).not.toHaveBeenCalled();
		expect(limit.person).not.toHaveBeenCalled();
		// Refused before the link is looked up, too.
		expect(made.queries).toEqual([]);
		expect(mocks.readInvitedEvent).not.toHaveBeenCalled();
		expect(mocks.admitGuest).not.toHaveBeenCalled();
		mocks.dev.value = true;
		expect((await openInvite(request(null), link)).state).toBe('event');
	});

	it('says to try again when a rate limiter fails', async () => {
		limit.person.mockRejectedValue(new Error('down'));
		expect(await openInvite(request(null), link)).toEqual({ state: 'unavailable' });
		expect(mocks.readInvitedEvent).not.toHaveBeenCalled();
	});

	it('says the host must sign in again when their session is gone, and not that the link is bad', async () => {
		mocks.readInvitedEvent.mockRejectedValue(new InviteHostError('host-away'));
		expect(await openInvite(request(null), link)).toEqual({ state: 'host-away' });
	});

	it('says to try again for a failure that may pass, and that the event is gone when it is', async () => {
		mocks.readInvitedEvent.mockRejectedValue(new InviteHostError('unavailable'));
		expect(await openInvite(request(null), link)).toEqual({ state: 'unavailable' });
		mocks.readInvitedEvent.mockRejectedValue(new InviteHostError('gone'));
		expect(await openInvite(request(null), link)).toEqual({ state: 'gone' });
		// A record that is not an event is not shown.
		mocks.readInvitedEvent.mockResolvedValue({
			uri: URI,
			cid: 'c',
			rkey: RKEY,
			value: { name: 1 }
		});
		expect(await openInvite(request(null), link)).toEqual({ state: 'gone' });
	});

	it('says to try again when the links’ database cannot be read', async () => {
		Object.assign(env, {
			INVITES_DB: {
				prepare: () => {
					throw new Error('down');
				}
			}
		});
		expect(await openInvite(request(null), link)).toEqual({ state: 'unavailable' });
	});

	it('tells a signed-in holder whether their sign-in covers private events', async () => {
		expect(await openInvite(request(guestCaller), link)).toMatchObject({ granted: true });
		expect(await openInvite(request(ungranted), link)).toMatchObject({ granted: false });
	});

	it('never uses the visitor’s own session: the host’s server learns nothing of who opened it', async () => {
		// Also for someone who would be let in with their own access.
		mocks.readPrivateEvent.mockResolvedValue({ name: 'Dinner' });
		for (const visitor of [guestCaller, ungranted]) {
			expect((await openInvite(request(visitor), link)).state).toBe('event');
			expect(visitor.handle).not.toHaveBeenCalled();
		}
		expect(mocks.readPrivateEvent).not.toHaveBeenCalled();
		expect(mocks.putPrivateRsvp).not.toHaveBeenCalled();
		expect(mocks.admitGuest).not.toHaveBeenCalled();
		// The event came through the host's session each time.
		expect(mocks.readInvitedEvent).toHaveBeenCalledTimes(2);
	});

	it('sends someone on the guest list to the event’s own page, by asking as the host', async () => {
		mocks.isOnGuestList.mockResolvedValue(true);
		expect(await openInvite(request(guestCaller), link)).toEqual({ state: 'member', href: HREF });
		const [invite, visitor] = mocks.isOnGuestList.mock.calls[0];
		expect(isVerifiedInvite(invite)).toBe(true);
		expect(invite).toEqual({ hostDid: HOST, eventKey: RKEY });
		// The request's own session, never a DID from its input.
		expect(visitor).toBe(guestCaller);
		// Their own access is not used to find out, and nothing else is read for them here.
		expect(guestCaller.handle).not.toHaveBeenCalled();
		expect(mocks.readPrivateEvent).not.toHaveBeenCalled();
		expect(mocks.readInvitedEvent).not.toHaveBeenCalled();
		expect(mocks.admitGuest).not.toHaveBeenCalled();
	});

	it('shows someone who is not on the list, or was taken off it, the plain preview', async () => {
		mocks.isOnGuestList.mockResolvedValue(false);
		const view = await openInvite(request(guestCaller), link);
		expect(view.state).toBe('event');
		expect(view).not.toHaveProperty('href');
		expect(mocks.isOnGuestList).toHaveBeenCalledOnce();
	});

	it('uses the host’s session the same way for everyone who is not on the list, signed in or not', async () => {
		const order: string[] = [];
		mocks.isOnGuestList.mockImplementation(async () => (order.push('list'), false));
		mocks.readInvitedEvent.mockImplementation(async () => {
			order.push('event');
			return { uri: URI, cid: 'bafyevent', rkey: RKEY, value: RECORD };
		});
		for (const visitor of [null, guestCaller, ungranted]) {
			order.length = 0;
			expect((await openInvite(request(visitor), link)).state).toBe('event');
			expect(order).toEqual(['list', 'event']);
		}
	});

	it('looks for no one on the list for a link that is not proven, or over its limit', async () => {
		await openInvite(request(guestCaller), { id: link.id, secret: 'A'.repeat(43) });
		limit.link.mockResolvedValue({ success: false });
		await openInvite(request(guestCaller), link);
		expect(mocks.isOnGuestList).not.toHaveBeenCalled();
	});

	it('says what went wrong when the guest list cannot be read, and not that the link is bad', async () => {
		for (const reason of ['host-away', 'unavailable', 'gone'] as const) {
			mocks.isOnGuestList.mockRejectedValue(new InviteHostError(reason));
			expect(await openInvite(request(guestCaller), link)).toEqual({ state: reason });
		}
		expect(mocks.readInvitedEvent).not.toHaveBeenCalled();
	});

	it('sends the host to the event’s own page, without their session or anyone else’s', async () => {
		expect(await openInvite(request(hostCaller), link)).toEqual({ state: 'member', href: HREF });
		expect(hostCaller.handle).not.toHaveBeenCalled();
		expect(mocks.readPrivateEvent).not.toHaveBeenCalled();
		expect(mocks.readInvitedEvent).not.toHaveBeenCalled();
		expect(mocks.isOnGuestList).not.toHaveBeenCalled();
	});
});

describe('a pending invitation, and when it is left', () => {
	const PENDING = '__Host-invite_pending';

	it('is left only once the event is about to be shown', async () => {
		let jarAtRead = -1;
		const req = request(null);
		mocks.readInvitedEvent.mockImplementation(async () => {
			jarAtRead = req.jar.size;
			return { uri: URI, cid: 'bafyevent', rkey: RKEY, value: RECORD };
		});
		expect((await openInvite(req, link)).state).toBe('event');
		expect(jarAtRead).toBe(0);
		expect(req.jar.has(PENDING)).toBe(true);
	});

	it('is not left by a proven link that is over its limit, so it opens no pictures either', async () => {
		limit.link.mockResolvedValue({ success: false });
		const req = request(null);
		expect(await openInvite(req, link)).toEqual({ state: 'busy' });
		expect(req.jar.size).toBe(0);
		limit.link.mockResolvedValue({ success: true });
		expect(await readInvitePicture(req, { id: link.id, cid: CID, held: false })).toEqual({
			state: 'none'
		});
	});

	it('is not left when no event is shown: the host away, a failure, an event that is gone', async () => {
		for (const reason of ['host-away', 'unavailable', 'gone'] as const) {
			const req = request(guestCaller);
			mocks.readInvitedEvent.mockRejectedValue(new InviteHostError(reason));
			expect(await openInvite(req, link)).toEqual({ state: reason });
			expect(req.jar.size).toBe(0);
		}
		// Nor for a record that is not an event.
		mocks.readInvitedEvent.mockResolvedValue({
			uri: URI,
			cid: 'c',
			rkey: RKEY,
			value: { name: 1 }
		});
		const req = request(null);
		expect(await openInvite(req, link)).toEqual({ state: 'gone' });
		expect(req.jar.size).toBe(0);
	});

	it('is not left for the host or a guest sent on to the event, and one they hold is ended', async () => {
		// Opened signed out first, in this browser, and then signed in.
		const first = request(null);
		await openInvite(first, link);
		expect(first.jar.has(PENDING)).toBe(true);
		const flags = { path: '/', httpOnly: true, secure: true, sameSite: 'lax' };

		const asHost = request(hostCaller, new Map(first.jar));
		expect((await openInvite(asHost, link)).state).toBe('member');
		expect(asHost.jar.size).toBe(0);
		expect(asHost.deleted.get(PENDING)).toEqual(flags);

		mocks.isOnGuestList.mockResolvedValue(true);
		const asGuest = request(guestCaller, new Map(first.jar));
		expect((await openInvite(asGuest, link)).state).toBe('member');
		expect(asGuest.jar.size).toBe(0);
		expect(asGuest.deleted.get(PENDING)).toEqual(flags);
		// Also on the way back from a sign-in, by the pending invitation alone.
		const back = request(guestCaller, new Map(first.jar));
		expect((await openInvite(back, { id: link.id, secret: null })).state).toBe('member');
		expect(back.jar.size).toBe(0);
	});

	it('is not made to last longer by being used', async () => {
		const first = request(null);
		await openInvite(first, link);
		const [[, value]] = [...first.jar];
		const back = request(guestCaller, first.jar);
		expect((await openInvite(back, { id: link.id, secret: null })).state).toBe('event');
		// The same cookie, not set again.
		expect(back.options.size).toBe(0);
		expect(back.jar.get(PENDING)).toBe(value);
	});
});

describe('a pending invitation, through a sign-in', () => {
	it('is left in an HttpOnly cookie by a proven secret, and opens the link without it', async () => {
		const req = request(null);
		await openInvite(req, link);
		const [[name, value]] = [...req.jar];
		expect(name).toBe('__Host-invite_pending');
		expect(req.options.get(name)).toEqual({
			path: '/',
			httpOnly: true,
			secure: true,
			sameSite: 'lax',
			maxAge: 1800
		});
		expect(value.startsWith(`${link.id}.`)).toBe(true);
		expect(value).not.toContain(link.secret);

		// Back from the sign-in: no fragment, the same browser.
		const back = request(guestCaller, req.jar);
		expect((await openInvite(back, { id: link.id, secret: null })).state).toBe('event');
	});

	it('is not left by a wrong secret, and opens nothing in another browser', async () => {
		const req = request(null);
		await openInvite(req, { id: link.id, secret: 'A'.repeat(43) });
		expect(req.jar.size).toBe(0);
		expect(await openInvite(request(guestCaller), { id: link.id, secret: null })).toEqual({
			state: 'invalid'
		});
	});

	it('opens only its own link', async () => {
		const other = await createInvite(made.db, { hostDid: HOST, eventKey: 'another' });
		const req = request(null);
		await openInvite(req, link);
		expect(await openInvite(request(null, req.jar), { id: other.id, secret: null })).toEqual({
			state: 'invalid'
		});
		// Its token under the other link's id opens nothing either.
		const [[name, value]] = [...req.jar];
		const swapped = new Map([[name, value.replace(link.id, other.id)]]);
		expect(await openInvite(request(null, swapped), { id: other.id, secret: null })).toEqual({
			state: 'invalid'
		});
	});

	it('stops when the link is revoked', async () => {
		const req = request(null);
		await openInvite(req, link);
		await revokeInvites(made.db, { hostDid: HOST, eventKey: RKEY, id: link.id });
		expect(await openInvite(request(guestCaller, req.jar), { id: link.id, secret: null })).toEqual({
			state: 'invalid'
		});
	});
});

describe('answering through a link', () => {
	const going = { status: 'going' as const, cid: 'bafyevent' };

	it('adds the signed-in person with the host’s session, then saves their answer with their own', async () => {
		const order: string[] = [];
		mocks.admitGuest.mockImplementation(async () => void order.push('admit'));
		mocks.putPrivateRsvp.mockImplementation(async () => void order.push('rsvp'));
		const req = request(guestCaller);
		expect(await answerInvite(req, { ...link, ...going })).toEqual({
			state: 'answered',
			href: HREF
		});
		expect(order).toEqual(['admit', 'rsvp']);
		const [invite, admitted] = mocks.admitGuest.mock.calls[0];
		expect(isVerifiedInvite(invite)).toBe(true);
		expect(invite).toEqual({ hostDid: HOST, eventKey: RKEY });
		expect(admitted).toBe(guestCaller);
		expect(mocks.putPrivateRsvp).toHaveBeenCalledExactlyOnceWith(guestCaller, ADDRESS, going);
		// The pending invitation is used up, deleted with the flags it was set with.
		expect(req.jar.size).toBe(0);
		expect(req.deleted.get('__Host-invite_pending')).toEqual({
			path: '/',
			httpOnly: true,
			secure: true,
			sameSite: 'lax'
		});
	});

	it('adds the person for any answer, also Not going', async () => {
		await answerInvite(request(guestCaller), { ...link, status: 'notgoing', cid: 'bafyevent' });
		expect(mocks.admitGuest).toHaveBeenCalledOnce();
		expect(mocks.putPrivateRsvp).toHaveBeenCalledWith(guestCaller, ADDRESS, {
			status: 'notgoing',
			cid: 'bafyevent'
		});
	});

	it('takes the person from the session alone: input naming another changes nothing', async () => {
		const input = { ...link, ...going, did: HOST, host: GUEST, rkey: 'another', member: HOST };
		await answerInvite(request(guestCaller), input);
		expect(mocks.admitGuest.mock.calls[0][0]).toEqual({ hostDid: HOST, eventKey: RKEY });
		expect(mocks.admitGuest.mock.calls[0][1]).toBe(guestCaller);
	});

	it('does nothing for someone signed out', async () => {
		expect(await answerInvite(request(null), { ...link, ...going })).toEqual({
			state: 'signed-out'
		});
		expect(made.queries).toEqual([]);
		expect(mocks.admitGuest).not.toHaveBeenCalled();
	});

	it('re-checks the link: a wrong, unknown or revoked one adds no one', async () => {
		expect(
			await answerInvite(request(guestCaller), { ...link, secret: 'A'.repeat(43), ...going })
		).toEqual({ state: 'invalid' });
		expect(await answerInvite(request(guestCaller), { ...link, secret: null, ...going })).toEqual({
			state: 'invalid'
		});
		await revokeInvites(made.db, { hostDid: HOST, eventKey: RKEY, id: link.id });
		expect(await answerInvite(request(guestCaller), { ...link, ...going })).toEqual({
			state: 'invalid'
		});
		expect(mocks.admitGuest).not.toHaveBeenCalled();
		expect(mocks.putPrivateRsvp).not.toHaveBeenCalled();
	});

	it('is limited per person before anything is done', async () => {
		limit.person.mockResolvedValue({ success: false });
		expect(await answerInvite(request(guestCaller), { ...link, ...going })).toEqual({
			state: 'busy'
		});
		expect(limit.person).toHaveBeenCalledWith({ key: `did:${GUEST}` });
		expect(mocks.admitGuest).not.toHaveBeenCalled();
	});

	it('does not add someone whose sign-in does not cover private events', async () => {
		expect(await answerInvite(request(ungranted), { ...link, ...going })).toEqual({
			state: 'no-grant'
		});
		expect(mocks.admitGuest).not.toHaveBeenCalled();
		expect(mocks.putPrivateRsvp).not.toHaveBeenCalled();
	});

	it('says the host must sign in again, or to try again, and saves no answer', async () => {
		for (const reason of ['host-away', 'unavailable', 'gone'] as const) {
			mocks.admitGuest.mockRejectedValue(new InviteHostError(reason));
			expect(await answerInvite(request(guestCaller), { ...link, ...going })).toEqual({
				state: reason
			});
		}
		expect(mocks.putPrivateRsvp).not.toHaveBeenCalled();
	});

	it('keeps them added when the answer fails, says it was not saved, and ends the pending invitation', async () => {
		for (const failure of [new PrivateEventRefused('changed'), new Error('network')]) {
			mocks.putPrivateRsvp.mockRejectedValue(failure);
			const opened = request(null);
			await openInvite(opened, link);
			expect(opened.jar.size).toBe(1);
			const req = request(guestCaller, opened.jar);
			expect(await answerInvite(req, { id: link.id, secret: null, ...going })).toEqual({
				state: 'not-saved',
				href: HREF
			});
			// They are a guest now: the event's own page is where they answer.
			expect(req.jar.size).toBe(0);
		}
		expect(mocks.admitGuest).toHaveBeenCalledTimes(2);
	});

	it('leaves the pending invitation when they were not added', async () => {
		mocks.admitGuest.mockRejectedValue(new InviteHostError('unavailable'));
		const opened = request(null);
		await openInvite(opened, link);
		const req = request(guestCaller, opened.jar);
		await answerInvite(req, { id: link.id, secret: null, ...going });
		expect(req.jar.size).toBe(1);
	});

	it('takes no pending invitation signed under another cookie secret', async () => {
		const opened = request(null);
		await openInvite(opened, link);
		Object.assign(env, { COOKIE_SECRET: 'r'.repeat(64) });
		const req = request(guestCaller, opened.jar);
		expect(await answerInvite(req, { id: link.id, secret: null, ...going })).toEqual({
			state: 'invalid'
		});
		expect(mocks.admitGuest).not.toHaveBeenCalled();
		// The link itself still works.
		expect((await answerInvite(req, { ...link, ...going })).state).toBe('answered');
	});

	it('works with the pending invitation in place of the secret', async () => {
		const req = request(null);
		await openInvite(req, link);
		const back = request(guestCaller, req.jar);
		expect((await answerInvite(back, { id: link.id, secret: null, ...going })).state).toBe(
			'answered'
		);
	});

	it('logs nothing that names the link, its secret or a person', async () => {
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.putPrivateRsvp.mockRejectedValue(new Error(`about ${GUEST}`));
		await answerInvite(request(guestCaller), { ...link, ...going });
		Object.assign(env, {
			INVITES_DB: {
				prepare: () => {
					throw new Error(link.secret);
				}
			}
		});
		await openInvite(request(guestCaller), link);
		const lines = logged.mock.calls.map((call) => call.join(' ')).join('\n');
		expect(lines).toContain('[invites]');
		for (const secret of [link.id, link.secret, HOST, GUEST, RKEY]) {
			expect(lines).not.toContain(secret);
		}
	});
});

describe('a picture on a link’s page', () => {
	const ask = { cid: CID, held: false };
	/** A browser that showed the link's secret, and so holds its pending invitation. */
	async function opened(caller: CallerSession | null = null) {
		const first = request(null);
		await openInvite(first, link);
		limit.link.mockClear();
		limit.person.mockClear();
		mocks.isOnGuestList.mockClear();
		made.queries.length = 0;
		return request(caller, first.jar);
	}

	it('requires live pending proof for the exact tile event, even with an ETag', async () => {
		const input = { id: link.id, cid: CID, held: true, eventCid: 'version', uri: URI };
		expect(await readInvitePicture(request(null), input)).toEqual({ state: 'none' });
		const req = await opened();
		expect(await readInvitePicture(req, { ...input, uri: URI + 'x' })).toEqual({ state: 'none' });
		expect(mocks.readInvitedPicture).not.toHaveBeenCalled();
		expect((await readInvitePicture(req, input)).state).toBe('picture');
		expect(mocks.readInvitedPicture).toHaveBeenCalledWith(expect.anything(), CID, 'version');
	});

	it('is read with the host’s session for a browser that showed the link’s secret', async () => {
		const req = await opened();
		expect(await readInvitePicture(req, { id: link.id, ...ask })).toEqual({
			state: 'picture',
			bytes: BYTES,
			type: 'image/webp'
		});
		const [invite, cid] = mocks.readInvitedPicture.mock.calls[0];
		expect(isVerifiedInvite(invite)).toBe(true);
		expect(invite).toEqual({ hostDid: HOST, eventKey: RKEY });
		expect(cid).toBe(CID);
		expect(mocks.readInvitedPicture).toHaveBeenCalledOnce();
	});

	it('is the same for someone signed in, whose own session is not used', async () => {
		const req = await opened(guestCaller);
		expect((await readInvitePicture(req, { id: link.id, ...ask })).state).toBe('picture');
		expect(guestCaller.handle).not.toHaveBeenCalled();
		expect(mocks.readPrivateEvent).not.toHaveBeenCalled();
		expect(mocks.isOnGuestList).not.toHaveBeenCalled();
	});

	it('is not there without a pending invitation, with another link’s, or a forged one', async () => {
		const other = await createInvite(made.db, { hostDid: HOST, eventKey: 'another' });
		const req = await opened();
		const [[name, value]] = [...req.jar];
		const jars = [
			new Map<string, string>(),
			// This link's pending invitation, asked for another link's picture.
			req.jar,
			new Map([[name, value.replace(link.id, other.id)]]),
			new Map([[name, `${other.id}.${Date.now() + 60_000}.${'A'.repeat(43)}`]]),
			new Map([[name, 'nonsense']])
		];
		const ids = [link.id, other.id, other.id, other.id, link.id];
		for (const [i, jar] of jars.entries()) {
			expect(await readInvitePicture(request(null, jar), { id: ids[i], ...ask })).toEqual({
				state: 'none'
			});
		}
		expect(mocks.readInvitedPicture).not.toHaveBeenCalled();
		expect(limit.link).not.toHaveBeenCalled();
	});

	it('is never proven by a secret, which an address must not carry', async () => {
		// Nothing in the input can be one: the only proof looked at is the cookie.
		const input = { id: link.id, ...ask, secret: link.secret } as never;
		expect(await readInvitePicture(request(null), input)).toEqual({ state: 'none' });
		expect(mocks.readInvitedPicture).not.toHaveBeenCalled();
	});

	it('is not there once the pending invitation is over, or was signed under another secret', async () => {
		const req = await opened();
		Object.assign(env, { COOKIE_SECRET: 'r'.repeat(64) });
		expect(await readInvitePicture(req, { id: link.id, ...ask })).toEqual({ state: 'none' });
		Object.assign(env, { COOKIE_SECRET: KEY });
		vi.useFakeTimers({ now: Date.now() + 31 * 60_000 });
		try {
			expect(await readInvitePicture(req, { id: link.id, ...ask })).toEqual({ state: 'none' });
		} finally {
			vi.useRealTimers();
		}
		expect(mocks.readInvitedPicture).not.toHaveBeenCalled();
	});

	it('is not there for a revoked link, also for a browser that has the picture already', async () => {
		const req = await opened();
		await revokeInvites(made.db, { hostDid: HOST, eventKey: RKEY, id: link.id });
		expect(await readInvitePicture(req, { id: link.id, ...ask })).toEqual({ state: 'none' });
		expect(await readInvitePicture(req, { id: link.id, cid: CID, held: true })).toEqual({
			state: 'none'
		});
		expect(mocks.readInvitedPicture).not.toHaveBeenCalled();
	});

	it('is not there for a CID the event does not cite, as the host’s session finds', async () => {
		mocks.readInvitedPicture.mockResolvedValue(null);
		const req = await opened();
		expect(await readInvitePicture(req, { id: link.id, ...ask })).toEqual({ state: 'none' });
	});

	it('looks nothing up for what is not a link’s id or a blob’s CID', async () => {
		const req = await opened();
		for (const input of [
			{ id: '../x', cid: CID },
			{ id: link.id, cid: '../../etc' },
			{ id: link.id, cid: 'bafy' },
			{ id: link.id, cid: `${CID}?x=1` }
		]) {
			expect(await readInvitePicture(req, { ...input, held: false })).toEqual({ state: 'none' });
		}
		expect(made.queries).toEqual([]);
		expect(limit.person).not.toHaveBeenCalled();
		expect(mocks.readInvitedPicture).not.toHaveBeenCalled();
	});

	it('says to try again when the host’s session is gone or fails, and never why', async () => {
		const req = await opened();
		for (const reason of ['host-away', 'unavailable'] as const) {
			mocks.readInvitedPicture.mockRejectedValue(new InviteHostError(reason));
			expect(await readInvitePicture(req, { id: link.id, ...ask })).toEqual({
				state: 'unavailable'
			});
		}
		mocks.readInvitedPicture.mockRejectedValue(new InviteHostError('gone'));
		expect(await readInvitePicture(req, { id: link.id, ...ask })).toEqual({ state: 'none' });
	});

	it('tells a browser that has the picture so, without the host’s session or the link’s limit', async () => {
		const req = await opened();
		expect(await readInvitePicture(req, { id: link.id, cid: CID, held: true })).toEqual({
			state: 'unchanged'
		});
		expect(mocks.readInvitedPicture).not.toHaveBeenCalled();
		expect(limit.link).not.toHaveBeenCalled();
		// Without a pending invitation, saying they have it gets them nothing.
		expect(await readInvitePicture(request(null), { id: link.id, cid: CID, held: true })).toEqual({
			state: 'none'
		});
	});

	it('counts under keys of its own, so a page’s pictures cost opening and answering nothing', async () => {
		const req = await opened();
		const order: string[] = [];
		limit.person.mockImplementation(async () => (order.push('person'), { success: true }));
		limit.link.mockImplementation(async () => (order.push('link'), { success: true }));
		mocks.readInvitedPicture.mockImplementation(async () => {
			order.push('host session');
			return { bytes: BYTES, type: 'image/webp' };
		});
		await readInvitePicture(req, { id: link.id, ...ask });
		expect(order).toEqual(['person', 'link', 'host session']);
		expect(limit.person).toHaveBeenCalledExactlyOnceWith({ key: 'pictures:ip:192.0.2.7' });
		expect(limit.link).toHaveBeenCalledExactlyOnceWith({ key: `link-pictures:${link.id}` });
		await readInvitePicture(await opened(guestCaller), { id: link.id, ...ask });
		expect(limit.person).toHaveBeenLastCalledWith({ key: `pictures:did:${GUEST}` });
	});

	it('is limited per person before anything is looked up, and per link before the host’s session', async () => {
		const req = await opened();
		limit.person.mockResolvedValue({ success: false });
		expect(await readInvitePicture(req, { id: link.id, ...ask })).toEqual({ state: 'busy' });
		expect(made.queries).toEqual([]);
		expect(limit.link).not.toHaveBeenCalled();
		limit.person.mockResolvedValue({ success: true });
		limit.link.mockResolvedValue({ success: false });
		expect(await readInvitePicture(req, { id: link.id, ...ask })).toEqual({ state: 'busy' });
		expect(mocks.readInvitedPicture).not.toHaveBeenCalled();
	});

	it('counts nothing against a link for a request that proves nothing', async () => {
		for (let i = 0; i < 5; i++) await readInvitePicture(request(null), { id: link.id, ...ask });
		expect(limit.person).toHaveBeenCalledTimes(5);
		expect(limit.link).not.toHaveBeenCalled();
	});

	it('refuses without its rate limiters outside development, before anything is looked up', async () => {
		const req = await opened();
		Object.assign(env, { INVITE_LINK_RATE_LIMITER: undefined });
		expect(await readInvitePicture(req, { id: link.id, ...ask })).toEqual({
			state: 'unavailable'
		});
		expect(made.queries).toEqual([]);
		expect(mocks.readInvitedPicture).not.toHaveBeenCalled();
	});

	it('is gone with the pending invitation once they answer, and the event’s own page takes over', async () => {
		const req = await opened(guestCaller);
		await answerInvite(req, { id: link.id, secret: null, status: 'going', cid: 'bafyevent' });
		expect(req.jar.size).toBe(0);
		expect(await readInvitePicture(req, { id: link.id, ...ask })).toEqual({ state: 'none' });
	});

	it('logs nothing that names the link, the picture or a person', async () => {
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		const req = await opened(guestCaller);
		Object.assign(env, {
			INVITES_DB: {
				prepare: () => {
					throw new Error(`${link.id} ${CID}`);
				}
			}
		});
		expect(await readInvitePicture(req, { id: link.id, ...ask })).toEqual({
			state: 'unavailable'
		});
		const lines = logged.mock.calls.map((call) => call.join(' ')).join('\n');
		expect(lines).toContain('[invites]');
		for (const secret of [link.id, CID, HOST, GUEST, RKEY]) expect(lines).not.toContain(secret);
	});
});
