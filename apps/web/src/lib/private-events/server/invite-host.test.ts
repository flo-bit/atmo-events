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

const { admitGuest, InviteHostError, isOnGuestList, readInvitedEvent, readInvitedPicture } =
	await import('./invite-host');

const HOST = 'did:plc:hosthosthosthosthosthost';
const GUEST = 'did:plc:guestguestguestguestgues';
const RKEY = '3lzzzzzzzzzzz';
const SPACE = privateEventSpace(HOST, RKEY);
const URI = eventUri(singleEvent(HOST, RKEY));
const CID = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
const OTHER_CID = 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy';
const BYTES = new Uint8Array([137, 80, 78, 71]);
const picture = (mimeType = 'image/png', cid = CID, size = BYTES.length) => ({
	role: 'thumbnail',
	content: { $type: 'blob', ref: { $link: cid }, mimeType, size }
});
const RECORD: Record<string, unknown> = {
	$type: EVENT_COLLECTION,
	name: 'Dinner',
	createdAt: '2026-11-07T00:00:00.000Z',
	startsAt: '2026-12-07T00:00:00.000Z',
	media: [picture()]
};

type Sent = {
	method: string;
	pathname: string;
	query: Record<string, string>;
	body?: unknown;
	/** Everything else a request carries, so that nothing about a visitor can ride along unseen. */
	headers: Record<string, string>;
	redirect: RequestRedirect | undefined;
	timeLimited: boolean;
};
/** What a request to the host's server carries besides its address, when all is well. */
const GUARDED = { headers: {}, redirect: 'manual', timeLimited: true } as const;
const JSON_BODY = { 'content-type': 'application/json' };
/** The signal of the last request, to see a use end when its time is up. */
let lastSignal: AbortSignal | undefined;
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
			...(init.body ? { body: JSON.parse(String(init.body)) } : {}),
			headers: Object.fromEntries(new Headers(init.headers)),
			redirect: init.redirect,
			timeLimited: init.signal instanceof AbortSignal && !init.signal.aborted
		};
		lastSignal = init.signal ?? undefined;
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
const LIST_MEMBERS = '/xrpc/com.atproto.memberspace.listMembers';
const GET_RECORD = '/xrpc/com.atproto.space.getRecord';
const GET_BLOB = '/xrpc/com.atproto.space.getBlob';

/** Who is on the host's list, as pages the host's server gives out. */
let memberPages: { did: string; read: boolean; write: boolean }[][];
/** The event's record as the host's server has it. */
let record: Record<string, unknown>;
/** What the host's server sends for a blob: here an SVG's type, which must never be passed on. */
let blob: () => Response;
const member = (did: string, read = true) => ({ did, read, write: read });

/** A page of the list as the reference PDS gives it out (@atproto/pds 0.6.1, listMembers.ts): the
 *  members after the cursor, and as the next cursor the last one's DID, on every page that has
 *  anyone on it. So a list is never over in one request: the last page asked for is empty. */
function stockListMembers(cursor: string | undefined) {
	const at = cursor ? memberPages.findIndex((page) => page.at(-1)?.did === cursor) + 1 : 0;
	const members = memberPages[at] ?? [];
	return { members, ...(members.length ? { cursor: members.at(-1)!.did } : {}) };
}

/** A host's server where the space is a single private event's, unless told otherwise. */
const byMethod =
	(policy: Record<string, unknown> | undefined = PRIVATE) =>
	(one: Sent) => {
		if (one.pathname === GET_SPACE) return Response.json({ space: SPACE, policy });
		if (one.pathname === PUT_MEMBERS) return Response.json({});
		if (one.pathname === GET_BLOB) return blob();
		if (one.pathname === LIST_MEMBERS) return Response.json(stockListMembers(one.query.cursor));
		return Response.json({ uri: URI, cid: 'bafyevent', value: record });
	};

const refuse = (status: number, error?: string) => () =>
	Response.json(error ? { error, message: `about ${GUEST} in ${SPACE}` } : {}, { status });

let logged: { mock: { calls: unknown[][] } };
beforeEach(() => {
	vi.resetAllMocks();
	sent = [];
	memberPages = [[member('did:plc:someoneelse'), member(GUEST)]];
	record = RECORD;
	blob = () => new Response(BYTES, { headers: { 'content-type': 'image/svg+xml' } });
	answer = byMethod();
	mocks.restoreSession.mockResolvedValue({ did: HOST, session: hostSession, client: {} });
	mocks.getGrantInfo.mockResolvedValue({ did: HOST });
	logged = vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('the host’s session, used for someone holding a link', () => {
	it('reads exactly the link’s event record, from the host’s own repo', async () => {
		const record = await readInvitedEvent(await link());
		expect(record).toEqual({
			uri: URI,
			cid: 'bafyevent',
			collection: EVENT_COLLECTION,
			rkey: RKEY,
			value: RECORD
		});
		expect(mocks.restoreSession).toHaveBeenCalledExactlyOnceWith(HOST);
		expect(sent).toEqual([
			{
				method: 'GET',
				pathname: '/xrpc/com.atproto.space.getRecord',
				query: { space: SPACE, repo: HOST, collection: EVENT_COLLECTION, rkey: RKEY },
				...GUARDED
			}
		]);
	});

	it('adds exactly the signed-in guest to the link’s space, to read and write, after checking the space', async () => {
		await admitGuest(await link(), guest);
		expect(mocks.restoreSession).toHaveBeenCalledExactlyOnceWith(HOST);
		expect(sent).toEqual([
			{ method: 'GET', pathname: GET_SPACE, query: { space: SPACE }, ...GUARDED },
			{
				method: 'POST',
				pathname: '/xrpc/com.atproto.memberspace.putMembers',
				query: {},
				body: { space: SPACE, members: [{ did: GUEST, read: true, write: true }] },
				...GUARDED,
				headers: JSON_BODY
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
		await expect(isOnGuestList(forged, guest)).rejects.toBeInstanceOf(TypeError);
		await expect(readInvitedPicture(forged, CID)).rejects.toBeInstanceOf(TypeError);
		expect(mocks.restoreSession).not.toHaveBeenCalled();
		expect(sent).toEqual([]);
	});

	it('takes only the record it asked for', async () => {
		answer = () => Response.json({ uri: `${URI}x`, cid: 'bafyother', value: RECORD });
		await expect(readInvitedEvent(await link())).rejects.toMatchObject({ reason: 'unavailable' });
	});
});

describe('whether a visitor is on the list already, asked as the host', () => {
	const STRANGER = 'did:plc:strangerstrangerstranger';
	const LISTED_UNREAD = 'did:plc:listedbutmaynotread00000';
	const visitor = (did: string): CallerSession => ({ ...guest, did });
	const listRequest = (cursor?: string) => ({
		method: 'GET',
		pathname: LIST_MEMBERS,
		query: { space: SPACE, limit: '1000', ...(cursor ? { cursor } : {}) },
		...GUARDED
	});

	it('asks for the whole list of the link’s space, page by page, and names no one in what it sends', async () => {
		expect(await isOnGuestList(await link(), guest)).toBe(true);
		expect(mocks.restoreSession).toHaveBeenCalledExactlyOnceWith(HOST);
		// The reference PDS hands out a cursor with every page that has someone on it, so the list
		// ends with an empty page.
		expect(sent).toEqual([listRequest(), listRequest(GUEST)]);
		// The visitor's own session is not what asks.
		expect(guest.handle).not.toHaveBeenCalled();
	});

	it('sends the same requests, in full, for every visitor: member, listed without read, stranger, signed out', async () => {
		// Several pages, as the reference PDS pages them, with a member who may read on the first
		// and someone listed without the right to read on the second.
		memberPages = [
			[member('did:plc:aaaa'), member(GUEST), member('did:plc:bbbb')],
			[member('did:plc:cccc'), member(LISTED_UNREAD, false)],
			[member('did:plc:dddd')]
		];
		const everyone = [
			visitor(GUEST),
			visitor(LISTED_UNREAD),
			visitor(STRANGER),
			visitor('did:web:stranger.example.com'),
			// On the last page, and the very DID the last cursor names.
			visitor('did:plc:dddd'),
			null
		];
		const wires: Sent[][] = [];
		const answers: boolean[] = [];
		for (const who of everyone) {
			sent = [];
			answers.push(await isOnGuestList(await link(), who));
			wires.push(sent);
		}
		expect(answers).toEqual([true, false, false, false, true, false]);
		// Method, address, query, headers, redirect and time limit of every request, in order.
		for (const wire of wires) expect(wire).toEqual(wires[0]);
		expect(wires[0]).toEqual([
			listRequest(),
			listRequest('did:plc:bbbb'),
			listRequest(LISTED_UNREAD),
			listRequest('did:plc:dddd')
		]);
		// Nothing of a visitor is in them, beyond what the server's own cursors say.
		for (const did of [STRANGER, 'stranger.example.com']) {
			expect(JSON.stringify(wires)).not.toContain(did.split(':').at(-1));
		}
	});

	it('gives a server that puts one suspect on each page nothing to count', async () => {
		// A host's own server: it ignores the limit, lists each suspect alone without the right to
		// read, and invents cursors, to see how far the reading goes for each of them.
		const suspects = [
			'did:plc:suspect1',
			'did:plc:suspect2',
			'did:plc:suspect3',
			'did:plc:suspect4'
		];
		answer = (one) => {
			const at = one.query.cursor ? Number(one.query.cursor.slice(1)) : 0;
			return Response.json(
				at < suspects.length
					? { members: [member(suspects[at], false)], cursor: `p${at + 1}` }
					: { members: [] }
			);
		};
		const counts: number[] = [];
		const wires: Sent[][] = [];
		for (const did of [...suspects, STRANGER]) {
			sent = [];
			expect(await isOnGuestList(await link(), visitor(did))).toBe(false);
			counts.push(sent.length);
			wires.push(sent);
		}
		expect(counts).toEqual([5, 5, 5, 5, 5]);
		for (const wire of wires) expect(wire).toEqual(wires[0]);
	});

	it('reads the same pages when the suspects are listed with the right to read, until one is', async () => {
		// The same server cannot single out a non-member this way either: only for someone it
		// lists as a member does anything differ, and that is what follows, not what is read.
		const suspects = ['did:plc:suspect1', 'did:plc:suspect2'];
		answer = (one) => {
			const at = one.query.cursor ? Number(one.query.cursor.slice(1)) : 0;
			return Response.json(
				at < suspects.length
					? { members: [member(suspects[at])], cursor: `p${at + 1}` }
					: { members: [] }
			);
		};
		const wires: Sent[][] = [];
		for (const did of [...suspects, STRANGER]) {
			sent = [];
			await isOnGuestList(await link(), visitor(did));
			wires.push(sent);
		}
		expect(wires.map((wire) => wire.length)).toEqual([3, 3, 3]);
		for (const wire of wires) expect(wire).toEqual(wires[0]);
	});

	it('says no for someone who is not on it, or was taken off it', async () => {
		memberPages = [[member('did:plc:someoneelse')]];
		expect(await isOnGuestList(await link(), guest)).toBe(false);
		memberPages = [[]];
		expect(await isOnGuestList(await link(), guest)).toBe(false);
	});

	it('says no for someone listed without the right to read, wherever else they are listed', async () => {
		memberPages = [[member(GUEST, false)]];
		expect(await isOnGuestList(await link(), guest)).toBe(false);
		// An entry that may read counts, whatever order a server lists them in.
		memberPages = [[member(GUEST, false)], [member(GUEST)]];
		expect(await isOnGuestList(await link(), guest)).toBe(true);
		memberPages = [[member(GUEST)], [member(GUEST, false)]];
		expect(await isOnGuestList(await link(), guest)).toBe(true);
	});

	it('reads on through the pages, and stops at the fifth', async () => {
		memberPages = [[member('did:plc:a')], [member('did:plc:b')], [member(GUEST)]];
		expect(await isOnGuestList(await link(), guest)).toBe(true);
		expect(sent.map((one) => one.query.cursor)).toEqual([
			undefined,
			'did:plc:a',
			'did:plc:b',
			GUEST
		]);

		sent = [];
		memberPages = [
			...Array.from({ length: 6 }, (_, i) => [member(`did:plc:x${i}`)]),
			[member(GUEST)]
		];
		expect(await isOnGuestList(await link(), guest)).toBe(false);
		expect(sent).toHaveLength(5);
	});

	it('looks at no more of a page than it asked for, whatever the server sends', async () => {
		const crowd = Array.from({ length: 1000 }, (_, i) => member(`did:plc:crowd${i}`));
		// The visitor is the 1001st entry of a page that was to have a thousand.
		answer = () => Response.json({ members: [...crowd, member(GUEST)] });
		expect(await isOnGuestList(await link(), guest)).toBe(false);
		// As the thousandth, they are found.
		answer = () => Response.json({ members: [...crowd.slice(1), member(GUEST)] });
		expect(await isOnGuestList(await link(), guest)).toBe(true);
	});

	it('copes with a list that is not one', async () => {
		answer = () => Response.json({ members: [null, 5, { did: 7 }, 'x'] });
		expect(await isOnGuestList(await link(), guest)).toBe(false);
		answer = () => Response.json({});
		expect(await isOnGuestList(await link(), guest)).toBe(false);
	});
});

describe('a picture of the event, read as the host', () => {
	it('selects from the same filtered media as the private presentation', async () => {
		record = {
			...RECORD,
			media: [picture('image/svg+xml', OTHER_CID), { ...picture(), role: 'flyer' }]
		};
		expect(await readInvitedPicture(await link(), CID, 'bafyevent')).toEqual({
			bytes: BYTES,
			type: 'image/png'
		});
	});
	it('never grants the generated default to a tile, only an unmarked image beside it', async () => {
		const invite = await link();
		const generated = { ...picture(), atmoGenerated: 'default' };
		record = { ...RECORD, media: [generated] };
		expect(await readInvitedPicture(invite, CID, 'bafyevent')).toBeNull();
		// The native page still cites it.
		expect(await readInvitedPicture(invite, CID)).toEqual({ bytes: BYTES, type: 'image/png' });
		record = {
			...RECORD,
			media: [generated, { ...picture('image/png', OTHER_CID), role: 'flyer' }]
		};
		expect(await readInvitedPicture(invite, OTHER_CID, 'bafyevent')).toEqual({
			bytes: BYTES,
			type: 'image/png'
		});
	});
	it('requires the current event CID and selected cover on a tile read', async () => {
		const invite = await link();
		expect(await readInvitedPicture(invite, CID, 'old')).toBeNull();
		record = {
			...RECORD,
			media: [{ ...picture(), role: 'header' }, picture('image/png', OTHER_CID)]
		};
		expect(await readInvitedPicture(invite, CID, 'bafyevent')).toBeNull();
		expect(sent.every((entry) => entry.pathname === GET_RECORD)).toBe(true);
		expect(await readInvitedPicture(invite, OTHER_CID, 'bafyevent')).toEqual({
			bytes: BYTES,
			type: 'image/png'
		});
	});
	it('reads the event’s record, then exactly the blob it cites, from the host’s own repo', async () => {
		const found = await readInvitedPicture(await link(), CID);
		expect(found).toEqual({ bytes: BYTES, type: 'image/png' });
		expect(mocks.restoreSession).toHaveBeenCalledExactlyOnceWith(HOST);
		expect(sent).toEqual([
			{
				method: 'GET',
				pathname: GET_RECORD,
				query: { space: SPACE, repo: HOST, collection: EVENT_COLLECTION, rkey: RKEY },
				...GUARDED
			},
			{
				method: 'GET',
				pathname: GET_BLOB,
				query: { space: SPACE, repo: HOST, cid: CID },
				...GUARDED
			}
		]);
	});

	it('says the record’s image type, never what the host’s server sent', async () => {
		blob = () => new Response(BYTES, { headers: { 'content-type': 'text/html' } });
		expect((await readInvitedPicture(await link(), CID))?.type).toBe('image/png');
	});

	it('asks for no blob the event does not cite', async () => {
		expect(await readInvitedPicture(await link(), OTHER_CID)).toBeNull();
		record = { ...RECORD, media: undefined };
		expect(await readInvitedPicture(await link(), CID)).toBeNull();
		expect(sent.map((one) => one.pathname)).toEqual([GET_RECORD, GET_RECORD]);
	});

	it('asks for no blob the event cites in a way atmo would not serve', async () => {
		const cited = [
			picture('image/svg+xml'),
			picture('text/html'),
			picture('image/png', CID, 50 * 1024 * 1024),
			{ role: 'thumbnail', content: { ref: { $link: CID }, mimeType: 'image/png', size: 4 } },
			// Cited elsewhere in the record, but not as one of its pictures.
			null
		];
		for (const media of cited) {
			record = { ...RECORD, media: media ? [media] : [], poster: { ref: { $link: CID } } };
			expect(await readInvitedPicture(await link(), CID)).toBeNull();
		}
		expect(sent.every((one) => one.pathname === GET_RECORD)).toBe(true);
	});

	it('reads nothing when the host’s server has no such blob', async () => {
		blob = () => Response.json({ error: 'BlobNotFound' }, { status: 400 });
		expect(await readInvitedPicture(await link(), CID)).toBeNull();
		blob = () => new Response('gone', { status: 404 });
		expect(await readInvitedPicture(await link(), CID)).toBeNull();
	});

	it('reads no further than the size limit', async () => {
		blob = () => new Response(new Uint8Array(5 * 1024 * 1024 + 1));
		expect(await readInvitedPicture(await link(), CID)).toBeNull();
		blob = () => new Response(BYTES, { headers: { 'content-length': String(6 * 1024 * 1024) } });
		expect(await readInvitedPicture(await link(), CID)).toBeNull();
	});

	it('does not pass an outage off as no picture', async () => {
		blob = () => Response.json({ error: 'InternalServerError' }, { status: 500 });
		await expect(readInvitedPicture(await link(), CID)).rejects.toMatchObject({
			reason: 'unavailable'
		});
	});

	it('takes only the record it asked for before trusting what it cites', async () => {
		answer = () => Response.json({ uri: `${URI}x`, cid: 'bafyother', value: RECORD });
		await expect(readInvitedPicture(await link(), CID)).rejects.toMatchObject({
			reason: 'unavailable'
		});
		expect(sent.map((one) => one.pathname)).toEqual([GET_RECORD]);
	});
});

describe('a host’s server that is not to be trusted', () => {
	const uses = [
		['event read', GET_RECORD, async () => readInvitedEvent(await link())],
		['guest list read', LIST_MEMBERS, async () => isOnGuestList(await link(), guest)],
		['guest admission', GET_SPACE, async () => admitGuest(await link(), guest)],
		['guest admission', PUT_MEMBERS, async () => admitGuest(await link(), guest)],
		['picture read', GET_RECORD, async () => readInvitedPicture(await link(), CID)],
		['picture read', GET_BLOB, async () => readInvitedPicture(await link(), CID)]
	] as const;

	it('is never followed to a redirect’s target, on any request made as the host', async () => {
		for (const [, , run] of uses) await run();
		expect(sent.length).toBeGreaterThanOrEqual(6);
		for (const one of sent) expect(one.redirect).toBe('manual');
	});

	for (const [what, pathname, run] of uses) {
		it(`${what}: a redirect from ${pathname.split('.').at(-1)} is a failure, not an answer`, async () => {
			const honest = byMethod();
			for (const status of [301, 302, 303, 307, 308]) {
				sent = [];
				answer = (one) =>
					one.pathname === pathname
						? new Response(null, {
								status,
								headers: { location: 'https://elsewhere.example/anything' }
							})
						: honest(one);
				await expect(run()).rejects.toMatchObject({ reason: 'unavailable' });
				// Nothing was asked for after it.
				expect(sent.at(-1)?.pathname).toBe(pathname);
			}
		});
	}

	it('gives a picture’s route no bytes from a redirect', async () => {
		blob = () =>
			new Response(BYTES, { status: 302, headers: { location: 'https://elsewhere.example/' } });
		await expect(readInvitedPicture(await link(), CID)).rejects.toBeInstanceOf(InviteHostError);
	});

	it('reads no more than a set amount of any JSON answer, and says to try again past it', async () => {
		const honest = byMethod();
		// Just past the limit, and far past it; with and without a length said up front.
		const huge = JSON.stringify({ members: [], filler: 'x'.repeat(2 * 1024 * 1024) });
		for (const [, pathname, run] of uses) {
			if (pathname === GET_BLOB) continue;
			for (const sized of [true, false]) {
				sent = [];
				answer = (one) =>
					one.pathname === pathname
						? new Response(huge, {
								headers: {
									'content-type': 'application/json',
									...(sized ? { 'content-length': String(huge.length) } : {})
								}
							})
						: honest(one);
				await expect(run()).rejects.toMatchObject({ reason: 'unavailable' });
				expect(sent.at(-1)?.pathname).toBe(pathname);
			}
		}
		// Nor is the grant looked up for it: too long an answer says nothing about the grant.
		expect(mocks.getGrantInfo).not.toHaveBeenCalled();
	});

	it('reads no more of an error’s body either', async () => {
		blob = () =>
			new Response(JSON.stringify({ error: 'BlobNotFound', filler: 'x'.repeat(3 * 1024 * 1024) }), {
				status: 400
			});
		// Not taken for "no such blob": it was not read.
		await expect(readInvitedPicture(await link(), CID)).rejects.toMatchObject({
			reason: 'unavailable'
		});
	});

	it('has a time limit on every request, and one on the whole use', async () => {
		const timeout = vi.spyOn(AbortSignal, 'timeout');
		for (const [, , run] of uses) await run();
		for (const one of sent) expect(one.timeLimited).toBe(true);
		const limits = new Set(timeout.mock.calls.map(([ms]) => ms));
		// Each request, and each use with all its requests.
		expect([...limits].sort((a, b) => a - b)).toEqual([8_000, 20_000]);
		timeout.mockRestore();
	});

	it('stops waiting on a server that never answers, and says to try again', async () => {
		const real = AbortSignal.timeout.bind(AbortSignal);
		const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => real(20));
		// Answers when its request is aborted, and not before.
		answer = () =>
			new Promise<Response>((_resolve, reject) => {
				lastSignal!.addEventListener('abort', () => reject(lastSignal!.reason));
			});
		try {
			for (const [, , run] of uses) {
				await expect(run()).rejects.toMatchObject({ reason: 'unavailable' });
			}
		} finally {
			timeout.mockRestore();
		}
	});
});

describe('the host’s session, when it fails', () => {
	const each = [
		['read', async () => readInvitedEvent(await link())],
		['guest list', async () => isOnGuestList(await link(), guest)],
		['admission', async () => admitGuest(await link(), guest)],
		['picture', async () => readInvitedPicture(await link(), CID)]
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
