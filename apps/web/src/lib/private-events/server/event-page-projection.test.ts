import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SpacesRuntimeError } from '@atmo-dev/contrail-spaces/worker';
import {
	EVENT_COLLECTION,
	eventUri,
	privateEventSpace,
	RSVP_COLLECTION,
	singleEvent
} from '../ids';
import type { CallerSession } from './caller';
import type { Row } from './event-page-projection';

/** The projection as the page sees it: what the space holds, and who was let in. */
const runtime = {
	getSpaceRecord: vi.fn(),
	listSpaceRecords: vi.fn(),
	getSpaceState: vi.fn(),
	syncSpace: vi.fn(),
	listSpaceMembers: vi.fn(),
	namePeople: vi.fn()
};
const letIn = vi.fn<(did: string) => boolean>();
vi.mock('./projection', () => {
	class NotLetIn extends Error {}
	return {
		NotLetIn,
		projectionOn: () => true,
		projection: () => runtime,
		inSpace: async (
			caller: { did: string },
			_space: string,
			read: (r: typeof runtime) => Promise<unknown>
		) => {
			if (!letIn(caller.did)) throw new NotLetIn();
			return read(runtime);
		}
	};
});

const { readPrivateEventPageFromProjection } = await import('./event-page-projection');

const HOST = 'did:plc:hosthosthosthosthosthost';
const GUEST = 'did:plc:guestguestguestguestgues';
const OTHER = 'did:plc:otherotherotherotherothe';
const RKEY = '3lzzzzzzzzzzz';
const EVENT = singleEvent(HOST, RKEY);
const SPACE = privateEventSpace(HOST, RKEY);
const EVENT_URI = eventUri(EVENT);
const RECORD = {
	$type: EVENT_COLLECTION,
	name: 'Dinner',
	createdAt: '2026-11-04T00:00:00.000Z',
	startsAt: '2026-11-07T00:00:00.000Z'
};

const as = (did: string) => ({ did, scope: '', handle: vi.fn() }) as unknown as CallerSession;

function row(did: string, collection: string, value: Record<string, unknown>, rkey = RKEY): Row {
	return { uri: `${SPACE}/${did}/${collection}/${rkey}`, did, rkey, cid: `cid-${did}`, value };
}
const answer = (did: string, status: string, rkey = RKEY, uri = EVENT_URI) =>
	row(
		did,
		RSVP_COLLECTION,
		{ status: `${RSVP_COLLECTION}#${status}`, subject: { uri, cid: 'x' } },
		rkey
	);

/** What the projection holds: the event, then the answers, `perPage` at a time. */
function holds(event: Row | null, answers: Row[] = [], perPage = 200) {
	runtime.getSpaceRecord.mockImplementation(async () => {
		if (!event) throw new SpacesRuntimeError('RecordNotFound', 404);
		return { record: event, references: {} };
	});
	runtime.listSpaceRecords.mockImplementation(async ({ cursor }: { cursor?: string }) => {
		const from = cursor ? Number(cursor) : 0;
		const records = answers.slice(from, from + perPage);
		const next = from + perPage < answers.length ? String(from + perPage) : undefined;
		return { records, references: {}, ...(next ? { cursor: next } : {}) };
	});
}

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
	runtime.namePeople.mockResolvedValue({});
	runtime.listSpaceMembers.mockResolvedValue({ members: [], capped: false, fetchedAt: '' });
});

describe('readPrivateEventPageFromProjection', () => {
	it('shows a guest the event and who is going, and not the guest list', async () => {
		holds(row(HOST, EVENT_COLLECTION, RECORD), [
			answer(GUEST, 'going'),
			answer(OTHER, 'interested')
		]);
		runtime.namePeople.mockResolvedValue({
			[GUEST]: { did: GUEST, handle: 'guest.example.com', displayName: 'Gus' }
		});
		const page = await readPrivateEventPageFromProjection(as(GUEST), EVENT);
		expect(page?.event).toMatchObject({ name: 'Dinner', did: HOST, rkey: RKEY });
		expect(page?.viewerStatus).toBe('going');
		expect(page?.attendees.going).toEqual([expect.objectContaining({ did: GUEST, name: 'Gus' })]);
		expect(page?.attendees.interestedCount).toBe(1);
		expect(page?.guests).toBeNull();
		expect(page?.answersUnread).toBe(false);
		expect(runtime.listSpaceMembers).not.toHaveBeenCalled();
	});

	it('is null for someone not let in, as for an event that is not there', async () => {
		holds(row(HOST, EVENT_COLLECTION, RECORD));
		letIn.mockReturnValue(false);
		expect(await readPrivateEventPageFromProjection(as(OTHER), EVENT)).toBeNull();
		letIn.mockReturnValue(true);
		holds(null);
		expect(await readPrivateEventPageFromProjection(as(GUEST), EVENT)).toBeNull();
	});

	it('takes only the host’s own record as the event, and only an event', async () => {
		holds(row(GUEST, EVENT_COLLECTION, RECORD));
		expect(await readPrivateEventPageFromProjection(as(GUEST), EVENT)).toBeNull();
		holds(row(HOST, EVENT_COLLECTION, { name: 'No start' }));
		expect(await readPrivateEventPageFromProjection(as(GUEST), EVENT)).toBeNull();
	});

	it('throws when the projection fails, so "could not read" never passes for "none"', async () => {
		runtime.getSpaceRecord.mockRejectedValue(new SpacesRuntimeError('Unavailable', 503));
		await expect(readPrivateEventPageFromProjection(as(GUEST), EVENT)).rejects.toThrow();
	});

	it('counts an answer only under the event’s key and naming the event', async () => {
		holds(row(HOST, EVENT_COLLECTION, RECORD), [
			answer(GUEST, 'going', 'otherkey'),
			answer(OTHER, 'going', RKEY, `${SPACE}/${HOST}/${EVENT_COLLECTION}/otherkey`)
		]);
		const page = await readPrivateEventPageFromProjection(as(GUEST), EVENT);
		expect(page?.attendees.goingCount).toBe(0);
		expect(page?.viewerStatus).toBeNull();
	});

	it('shows the host every guest with their answer, and one whose server failed as unread', async () => {
		holds(row(HOST, EVENT_COLLECTION, RECORD), [answer(GUEST, 'notgoing')]);
		runtime.listSpaceMembers.mockResolvedValue({
			members: [
				{ did: GUEST, read: true, write: true },
				{ did: OTHER, read: true, write: true }
			],
			capped: true,
			fetchedAt: ''
		});
		runtime.getSpaceState.mockResolvedValue({
			lastSyncedAt: new Date().toISOString(),
			writers: [GUEST, OTHER],
			failedWriters: [OTHER]
		});
		const page = await readPrivateEventPageFromProjection(as(HOST), EVENT);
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

	it('reads the answers past the first 200', async () => {
		const many = Array.from({ length: 450 }, (_, i) =>
			answer(`did:plc:${String(i).padStart(24, 'a')}`, 'going')
		);
		holds(row(HOST, EVENT_COLLECTION, RECORD), many);
		const page = await readPrivateEventPageFromProjection(as(GUEST), EVENT);
		expect(runtime.listSpaceRecords).toHaveBeenCalledTimes(3);
		expect(runtime.listSpaceRecords).toHaveBeenCalledWith(
			expect.objectContaining({ collection: RSVP_COLLECTION, limit: 200, cursor: '400' })
		);
		expect(page?.attendees.goingCount).toBe(450);
		expect(page?.answersUnread).toBe(false);
	});

	it('says answers may be missing when it stops paging', async () => {
		const many = Array.from({ length: 12 }, (_, i) =>
			answer(`did:plc:${String(i).padStart(24, 'a')}`, 'going')
		);
		holds(row(HOST, EVENT_COLLECTION, RECORD), many, 1);
		const page = await readPrivateEventPageFromProjection(as(GUEST), EVENT);
		expect(runtime.listSpaceRecords).toHaveBeenCalledTimes(10);
		expect(page?.attendees.goingCount).toBe(10);
		expect(page?.answersUnread).toBe(true);
	});

	it('asks for a sync in the background when its copy is more than a minute old', async () => {
		holds(row(HOST, EVENT_COLLECTION, RECORD));
		await readPrivateEventPageFromProjection(as(GUEST), EVENT);
		expect(runtime.syncSpace).not.toHaveBeenCalled();

		runtime.getSpaceState.mockResolvedValue({
			lastSyncedAt: new Date(Date.now() - 120_000).toISOString(),
			writers: [],
			failedWriters: []
		});
		runtime.syncSpace.mockRejectedValue(new Error('busy'));
		const page = await readPrivateEventPageFromProjection(as(GUEST), EVENT);
		expect(runtime.syncSpace).toHaveBeenCalledWith({ userDid: GUEST, space: SPACE });
		expect(page).not.toBeNull();
	});

	it('takes out what would load from elsewhere when the page opens', async () => {
		holds(
			row(HOST, EVENT_COLLECTION, {
				...RECORD,
				bskyPostRef: { uri: 'at://x/app.bsky.feed.post/y', cid: 'z' },
				poster: { url: 'https://images.example.com/p.jpg' }
			})
		);
		const page = await readPrivateEventPageFromProjection(as(GUEST), EVENT);
		expect(page?.event).not.toHaveProperty('bskyPostRef');
		expect(page?.event).not.toHaveProperty('poster');
	});

	it('names the host from the public index, avatar as a blob', async () => {
		holds(row(HOST, EVENT_COLLECTION, RECORD));
		runtime.namePeople.mockResolvedValue({
			[HOST]: {
				did: HOST,
				handle: 'host.example.com',
				displayName: 'Hana',
				avatar: { cid: 'bafkreiavatar', mimeType: 'image/jpeg' }
			}
		});
		const page = await readPrivateEventPageFromProjection(as(GUEST), EVENT);
		expect(page?.host).toEqual({
			did: HOST,
			handle: 'host.example.com',
			value: {
				displayName: 'Hana',
				avatar: { $type: 'blob', ref: { $link: 'bafkreiavatar' }, mimeType: 'image/jpeg' }
			}
		});
	});
});
