// The reads from the projection: an event's page (./event-page-projection.ts), and the event alone,
// its pictures and someone's events (./projection-reads.ts). One fake projection for both.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import type { SpacePerson } from '@atmo-dev/contrail-spaces';
import { SpacesRuntimeError } from '@atmo-dev/contrail-spaces/worker';
import { calendarSpaceUri } from '#lib/groups/calendar.js';
import {
	EVENT_COLLECTION,
	eventUri,
	privateEventSpace,
	RSVP_COLLECTION,
	singleEvent
} from '../ids';
import { GUEST_SCOPE, HOST_SCOPE } from '../scopes';
import { MAX_PICTURE_BYTES } from '../pictures';
import type { CallerSession } from './caller';
import type { Row } from './event-page-projection';

/** The projection: what each space holds, and who is let into which. */
const runtime = {
	getSpaceRecord: vi.fn(),
	listSpaceRecords: vi.fn(),
	getSpaceState: vi.fn(),
	syncSpace: vi.fn(),
	listSpaceMembers: vi.fn(),
	namePeople: vi.fn(),
	getSpaceBlob: vi.fn(),
	listSpaces: vi.fn()
};
const letIn = vi.fn<(did: string, space: string) => boolean>();
vi.mock('./projection', () => {
	class NotLetIn extends Error {}
	return {
		NotLetIn,
		projectionOn: () => true,
		projection: () => runtime,
		inSpace: async (
			caller: { did: string },
			space: string,
			read: (r: typeof runtime) => Promise<unknown>
		) => {
			if (!letIn(caller.did, space)) throw new NotLetIn();
			return read(runtime);
		}
	};
});

const { readPrivateEventPageFromProjection: readPage } = await import('./event-page-projection');
const { eventPictureFromProjection, eventsInSpaces } = await import('./projection-reads');

const HOST = 'did:plc:hosthosthosthosthosthost';
const GUEST = 'did:plc:guestguestguestguestgues';
const OTHER = 'did:plc:otherotherotherotherothe';
const RKEY = '3lzzzzzzzzzzz';
const OTHER_KEY = '3lyyyyyyyyyyy';
const EVENT = singleEvent(HOST, RKEY);
const SPACE = privateEventSpace(HOST, RKEY);
const OTHER_SPACE = privateEventSpace(HOST, OTHER_KEY);
const CID = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
const picture = {
	role: 'thumbnail',
	content: { $type: 'blob', ref: { $link: CID }, mimeType: 'image/webp', size: 1234 }
};
const record = (name = 'Dinner', extra: Record<string, unknown> = {}) => ({
	$type: EVENT_COLLECTION,
	name,
	createdAt: '2026-11-04T00:00:00.000Z',
	startsAt: '2026-11-07T00:00:00.000Z',
	...extra
});

const as = (did: string) =>
	({ did, scope: GUEST_SCOPE, handle: vi.fn() }) as unknown as CallerSession;
const someone = (i: number) => `did:plc:${String(i).padStart(24, 'a')}`;
const member = (did: string) => ({ did, read: true, write: true });

function row(did: string, collection: string, value: Record<string, unknown>, rkey = RKEY): Row {
	const uri = `${privateEventSpace(HOST, rkey)}/${did}/${collection}/${rkey}`;
	return { uri, did, rkey, cid: `cid-${did}-${rkey}`, value };
}
/** The host's event under this key; `did` for one written by someone else. */
const event = (value: Record<string, unknown> = record(), rkey = RKEY, did = HOST) =>
	row(did, EVENT_COLLECTION, value, rkey);
const answer = (did: string, status: string, rkey = RKEY, uri = eventUri(EVENT)) =>
	row(
		did,
		RSVP_COLLECTION,
		{ status: `${RSVP_COLLECTION}#${status}`, subject: { uri, cid: 'x' } },
		rkey
	);

/** What the projection holds: each space's event, then the answers, `perPage` at a time. */
function holds(events: Row[], answers: Row[] = [], perPage = 200) {
	runtime.getSpaceRecord.mockImplementation(async ({ uri }: { uri: string }) => {
		const found = events.find((e) => e.rkey === uri.split('/').at(-1));
		if (!found) throw new SpacesRuntimeError('RecordNotFound', 404);
		return { record: found, references: {} };
	});
	runtime.listSpaceRecords.mockImplementation(async ({ cursor }: { cursor?: string }) => {
		const from = cursor ? Number(cursor) : 0;
		const records = answers.slice(from, from + perPage);
		const next = from + perPage < answers.length ? String(from + perPage) : undefined;
		return { records, references: {}, ...(next ? { cursor: next } : {}) };
	});
}

/** Who the package can name. As the real one, it refuses more than 200 people in one call. */
let known: Record<string, SpacePerson> = {};

beforeEach(() => {
	for (const fn of Object.values(runtime)) fn.mockReset();
	letIn.mockReset();
	letIn.mockReturnValue(true);
	runtime.getSpaceState.mockResolvedValue({
		lastSyncedAt: new Date().toISOString(),
		writers: [],
		failedWriters: []
	});
	runtime.syncSpace.mockResolvedValue({ queued: true });
	known = {};
	runtime.namePeople.mockImplementation(async (dids: string[]) => {
		if (new Set(dids).size > 200) throw new TypeError('at most 200 people per call');
		return Object.fromEntries(dids.map((did) => [did, known[did] ?? { did }]));
	});
	runtime.listSpaceMembers.mockResolvedValue({ members: [], capped: false, fetchedAt: '' });
});

describe('readPrivateEventPageFromProjection', () => {
	it('shows a guest the event, who is going and the host by name, and not the guest list', async () => {
		const post = { uri: 'at://x/app.bsky.feed.post/y', cid: 'z' };
		holds(
			[event(record('Dinner', { bskyPostRef: post }))],
			[answer(GUEST, 'going'), answer(OTHER, 'interested')]
		);
		known = {
			[HOST]: {
				did: HOST,
				handle: 'host.example.com',
				displayName: 'Hana',
				avatar: { cid: 'bafkreiavatar', mimeType: 'image/jpeg' }
			},
			[GUEST]: { did: GUEST, displayName: 'Gus' }
		};
		const page = await readPage(as(GUEST), EVENT);
		expect(page?.event).toMatchObject({ name: 'Dinner', did: HOST, rkey: RKEY });
		// What would load from elsewhere as the page opens is taken out, as on the live page.
		expect(page?.event).not.toHaveProperty('bskyPostRef');
		expect(page?.host).toEqual({
			did: HOST,
			handle: 'host.example.com',
			value: {
				displayName: 'Hana',
				avatar: { $type: 'blob', ref: { $link: 'bafkreiavatar' }, mimeType: 'image/jpeg' }
			}
		});
		expect(page?.viewerStatus).toBe('going');
		expect(page?.attendees.going).toEqual([expect.objectContaining({ did: GUEST, name: 'Gus' })]);
		expect(page?.attendees.interestedCount).toBe(1);
		expect(page?.guests).toBeNull();
		expect(page?.answersUnread).toBe(false);
		expect(runtime.listSpaceMembers).not.toHaveBeenCalled();
	});

	it('is null for someone not let in, as for an event that is not there', async () => {
		holds([event()]);
		letIn.mockReturnValue(false);
		expect(await readPage(as(OTHER), EVENT)).toBeNull();
		letIn.mockReturnValue(true);
		holds([]);
		expect(await readPage(as(GUEST), EVENT)).toBeNull();
	});

	it('takes only the host’s own record as the event, and only an event', async () => {
		holds([event(record(), RKEY, GUEST)]);
		expect(await readPage(as(GUEST), EVENT)).toBeNull();
		holds([event({ name: 'No start' })]);
		expect(await readPage(as(GUEST), EVENT)).toBeNull();
	});

	it('throws when the projection fails, so "could not read" never passes for "none"', async () => {
		const outage = new SpacesRuntimeError('Unavailable', 503);
		runtime.getSpaceRecord.mockRejectedValue(outage);
		await expect(readPage(as(GUEST), EVENT)).rejects.toBe(outage);
	});

	it('counts an answer only under the event’s key and naming the event', async () => {
		holds(
			[event()],
			[
				answer(GUEST, 'going', 'otherkey'),
				answer(OTHER, 'going', RKEY, `${SPACE}/${HOST}/${EVENT_COLLECTION}/otherkey`)
			]
		);
		const page = await readPage(as(GUEST), EVENT);
		expect(page?.attendees.goingCount).toBe(0);
		expect(page?.viewerStatus).toBeNull();
	});

	it('shows the host every guest with their answer, and one whose server failed as unread', async () => {
		holds([event()], [answer(GUEST, 'notgoing')]);
		runtime.listSpaceMembers.mockResolvedValue({
			members: [member(GUEST), member(OTHER)],
			capped: true,
			fetchedAt: ''
		});
		runtime.getSpaceState.mockResolvedValue({
			lastSyncedAt: new Date().toISOString(),
			writers: [GUEST, OTHER],
			failedWriters: [OTHER]
		});
		const page = await readPage(as(HOST), EVENT);
		expect(runtime.listSpaceMembers).toHaveBeenCalledWith(
			expect.objectContaining({ space: SPACE })
		);
		expect(page?.guests).toEqual([
			expect.objectContaining({ did: GUEST, answer: 'notgoing', answerUnread: false }),
			expect.objectContaining({ did: OTHER, answer: null, answerUnread: true })
		]);
		expect(page?.guestsCapped).toBe(true);
		expect(page?.answersUnread).toBe(true);
		expect(page?.attendees.goingCount).toBe(0);
	});

	it('names more people than the package takes at once, a few calls at a time; one it can’t name shows as their DID', async () => {
		const guests = Array.from({ length: 650 }, (_, i) => someone(i));
		holds([event()]);
		runtime.listSpaceMembers.mockResolvedValue({
			members: guests.map(member),
			capped: false,
			fetchedAt: ''
		});
		known = {
			[guests[0]]: { did: guests[0], displayName: 'First' },
			[guests[649]]: { did: guests[649], displayName: 'Last' }
		};
		const name = runtime.namePeople.getMockImplementation()!;
		let open = 0;
		let most = 0;
		runtime.namePeople.mockImplementation(async (dids: string[]) => {
			most = Math.max(most, ++open);
			await new Promise((resolve) => setTimeout(resolve, 1));
			open--;
			return name(dids);
		});
		const page = await readPage(as(HOST), EVENT);
		expect(page?.guests?.map((g) => g.name)).toEqual(['First', ...guests.slice(1, 649), 'Last']);
		expect(most).toBeGreaterThan(1);
		expect(most).toBeLessThanOrEqual(3);
	});

	it('follows the answers’ cursor to the end', async () => {
		holds(
			[event()],
			[answer(GUEST, 'going'), answer(OTHER, 'going'), answer(someone(1), 'interested')],
			2
		);
		const page = await readPage(as(GUEST), EVENT);
		expect(page?.attendees.goingCount).toBe(2);
		expect(page?.attendees.interestedCount).toBe(1);
		expect(page?.answersUnread).toBe(false);
	});

	it('stops at its page limit, and says answers may be missing', async () => {
		const many = Array.from({ length: 12 }, (_, i) => answer(someone(i), 'going'));
		holds([event()], many, 1);
		const page = await readPage(as(GUEST), EVENT);
		expect(page?.attendees.goingCount).toBe(10);
		expect(page?.answersUnread).toBe(true);
	});

	it('asks for a sync in the background when its copy is more than a minute old', async () => {
		holds([event()]);
		await readPage(as(GUEST), EVENT);
		expect(runtime.syncSpace).not.toHaveBeenCalled();

		runtime.getSpaceState.mockResolvedValue({
			lastSyncedAt: new Date(Date.now() - 120_000).toISOString(),
			writers: [],
			failedWriters: []
		});
		runtime.syncSpace.mockRejectedValue(new Error('busy'));
		const page = await readPage(as(GUEST), EVENT);
		expect(runtime.syncSpace).toHaveBeenCalledWith({ userDid: GUEST, space: SPACE });
		expect(page).not.toBeNull();
	});
});

describe('eventPictureFromProjection', () => {
	const guest = as(GUEST);

	it('serves a picture the event cites, typed as the record says', async () => {
		holds([event(record('Dinner', { media: [picture] }))]);
		runtime.getSpaceBlob.mockResolvedValue({
			bytes: new Uint8Array([1, 2, 3]),
			mimeType: 'text/html',
			size: 3
		});
		const found = await eventPictureFromProjection(guest, EVENT, CID);
		expect(found?.type).toBe('image/webp');
		expect([...found!.bytes]).toEqual([1, 2, 3]);
		expect(runtime.getSpaceBlob).toHaveBeenCalledWith(
			expect.objectContaining({
				userDid: GUEST,
				space: SPACE,
				cid: CID,
				maxBytes: MAX_PICTURE_BYTES
			})
		);
	});

	it('is null for a CID the event doesn’t cite, without asking for it', async () => {
		holds([event(record('Dinner', { media: [picture] }))]);
		const other = 'bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
		expect(await eventPictureFromProjection(guest, EVENT, other)).toBeNull();
		expect(runtime.getSpaceBlob).not.toHaveBeenCalled();
	});

	it('is null for a blob that isn’t there or is too large, and for someone not let in', async () => {
		holds([event(record('Dinner', { media: [picture] }))]);
		runtime.getSpaceBlob.mockRejectedValueOnce(new SpacesRuntimeError('BlobNotFound', 404));
		expect(await eventPictureFromProjection(guest, EVENT, CID)).toBeNull();
		runtime.getSpaceBlob.mockRejectedValueOnce(new SpacesRuntimeError('BlobTooLarge', 413));
		expect(await eventPictureFromProjection(guest, EVENT, CID)).toBeNull();
		letIn.mockReturnValue(false);
		expect(await eventPictureFromProjection(guest, EVENT, CID)).toBeNull();
	});

	it('throws when the host’s server fails, so an outage is not "no picture"', async () => {
		holds([event(record('Dinner', { media: [picture] }))]);
		const outage = new SpacesRuntimeError('Unavailable', 503);
		runtime.getSpaceBlob.mockRejectedValue(outage);
		await expect(eventPictureFromProjection(guest, EVENT, CID)).rejects.toBe(outage);
	});
});

describe('eventsInSpaces', () => {
	const guest = as(GUEST);
	const projected = (...uris: string[]) => ({
		spaces: uris.map((uri) => ({ uri, authorityDid: HOST, type: '', read: false, status: 'idle' })),
		truncated: false
	});

	it('checks current scopes before using a lease from a previous session', async () => {
		holds([event()]);
		const foreign = privateEventSpace(OTHER, OTHER_KEY);
		runtime.listSpaces.mockResolvedValue(projected(SPACE, foreign));
		const { found } = await eventsInSpaces(
			{ ...as(HOST), scope: HOST_SCOPE },
			{ spaces: [SPACE], cutOff: false }
		);
		expect(found.map((f) => f.address)).toEqual([EVENT]);
		expect(letIn).toHaveBeenCalledTimes(1);
		expect(letIn).toHaveBeenCalledWith(HOST, SPACE);
	});
	it('queues only stale events and keeps them visible if scheduling fails', async () => {
		holds([event(), event(record('Lunch'), OTHER_KEY)]);
		runtime.listSpaces.mockResolvedValue(projected(SPACE, OTHER_SPACE));
		runtime.getSpaceState.mockImplementation(async ({ space }) => ({
			lastSyncedAt: new Date(space === SPACE ? 0 : Date.now()).toISOString()
		}));
		runtime.syncSpace.mockRejectedValue(new Error('busy'));
		const { found } = await eventsInSpaces(guest, { spaces: [], cutOff: false });
		expect(found).toHaveLength(2);
		expect(runtime.syncSpace).toHaveBeenCalledTimes(1);
		expect(runtime.syncSpace).toHaveBeenCalledWith({ userDid: GUEST, space: SPACE });
	});
	it('lists what the PDS lists and what the projection knows them in, once each', async () => {
		holds([event(), event(record('Lunch'), OTHER_KEY)]);
		runtime.listSpaces
			.mockResolvedValueOnce({ ...projected(SPACE), cursor: 'next' })
			.mockResolvedValueOnce(projected(OTHER_SPACE));
		const { found, incomplete } = await eventsInSpaces(guest, { spaces: [SPACE], cutOff: false });
		expect(found).toEqual([
			{ address: EVENT, event: expect.objectContaining({ name: 'Dinner', did: HOST, rkey: RKEY }) },
			{ address: singleEvent(HOST, OTHER_KEY), event: expect.objectContaining({ name: 'Lunch' }) }
		]);
		expect(incomplete).toBe(false);
		expect(runtime.listSpaces).toHaveBeenCalledWith(
			expect.objectContaining({ userDid: GUEST, includeLapsed: true, includeInvited: true })
		);
		expect(runtime.listSpaces).toHaveBeenLastCalledWith(
			expect.objectContaining({ cursor: 'next' })
		);
	});

	it('leaves out a space they are no longer let into, and one with no event', async () => {
		holds([event()]);
		letIn.mockImplementation((_did, space) => space !== SPACE);
		runtime.listSpaces.mockResolvedValue(projected(SPACE, OTHER_SPACE));
		const { found, incomplete } = await eventsInSpaces(guest, { spaces: [], cutOff: false });
		expect(found).toEqual([]);
		expect(incomplete).toBe(false);
	});

	it.each([
		['the PDS’s list was cut off', { pds: true, projection: false, fails: false }],
		['the projection’s list was cut off', { pds: false, projection: true, fails: false }],
		['a read failed', { pds: false, projection: false, fails: true }]
	])('says it may be incomplete when %s', async (_, cut) => {
		holds([event()]);
		if (cut.fails) runtime.getSpaceRecord.mockRejectedValueOnce(new Error('unavailable'));
		runtime.listSpaces.mockResolvedValue({ ...projected(SPACE), truncated: cut.projection });
		const { found, incomplete } = await eventsInSpaces(guest, { spaces: [], cutOff: cut.pds });
		expect(found).toHaveLength(cut.fails ? 0 : 1);
		expect(incomplete).toBe(true);
	});

	it('lists a private event keyed `self` at another host, and leaves out a group’s calendar the projection refuses', async () => {
		const calendar = calendarSpaceUri('did:plc:groupgroupgroupgroupgrou');
		const selfKeyed = privateEventSpace(OTHER, 'self');
		const groups = env.GROUPS;
		Object.assign(env, { GROUPS: 'true' });
		try {
			holds([event(record('Self'), 'self', OTHER)]);
			// As `inSpace` answers for a space whose published policy is a group's.
			letIn.mockImplementation((_did, space) => space !== calendar);
			runtime.listSpaces.mockResolvedValue(projected(calendar));
			const { found, incomplete } = await eventsInSpaces(guest, {
				spaces: [calendar, selfKeyed],
				cutOff: false
			});
			expect(found).toEqual([
				{ address: singleEvent(OTHER, 'self'), event: expect.objectContaining({ name: 'Self' }) }
			]);
			expect(incomplete).toBe(false);
		} finally {
			Object.assign(env, { GROUPS: groups });
		}
	});

	it('reads only a few spaces at once, and every one in the end', async () => {
		const keys = Array.from({ length: 20 }, (_, i) => `3l${String(i).padStart(11, 'a')}`);
		runtime.getSpaceState.mockResolvedValue({ lastSyncedAt: null });
		holds(keys.map((key) => event(record(key), key)));
		const read = runtime.getSpaceRecord.getMockImplementation()!;
		let open = 0;
		let most = 0;
		runtime.getSpaceRecord.mockImplementation(async (input) => {
			most = Math.max(most, ++open);
			await new Promise((resolve) => setTimeout(resolve, 1));
			open--;
			return read(input);
		});
		runtime.listSpaces.mockResolvedValue(projected());
		const spaces = keys.map((key) => privateEventSpace(HOST, key));
		const { found } = await eventsInSpaces(guest, { spaces, cutOff: false });
		expect(found).toHaveLength(20);
		expect(runtime.syncSpace).toHaveBeenCalledTimes(6);
		expect(most).toBeGreaterThan(1);
		expect(most).toBeLessThanOrEqual(6);
	});
});
