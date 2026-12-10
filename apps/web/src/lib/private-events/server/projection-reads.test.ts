import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SpacesRuntimeError } from '@atmo-dev/contrail-spaces/worker';
import { EVENT_COLLECTION, privateEventSpace, singleEvent } from '../ids';
import type { CallerSession } from './caller';

/** The projection: what each space holds, and who is let into which. */
const runtime = {
	getSpaceRecord: vi.fn(),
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

const { eventFromProjection, eventPictureFromProjection, eventsInSpaces } =
	await import('./projection-reads');

const HOST = 'did:plc:hosthosthosthosthosthost';
const GUEST = 'did:plc:guestguestguestguestgues';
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
const record = (name: string, extra: Record<string, unknown> = {}) => ({
	$type: EVENT_COLLECTION,
	name,
	createdAt: '2026-11-04T00:00:00.000Z',
	startsAt: '2026-11-07T00:00:00.000Z',
	...extra
});
const guest = { did: GUEST, scope: '', handle: vi.fn() } as unknown as CallerSession;

/** The event in each space, by the space's key. */
function holds(events: Record<string, Record<string, unknown>>) {
	runtime.getSpaceRecord.mockImplementation(async ({ uri }: { uri: string }) => {
		const rkey = uri.split('/').at(-1)!;
		const value = events[rkey];
		if (!value) throw new SpacesRuntimeError('RecordNotFound', 404);
		return { record: { uri, did: HOST, rkey, cid: `cid-${rkey}`, value }, references: {} };
	});
}

beforeEach(() => {
	for (const fn of Object.values(runtime)) fn.mockReset();
	letIn.mockReset();
	letIn.mockReturnValue(true);
});

describe('eventFromProjection', () => {
	it('is the event as a page takes it, and null for someone not let in', async () => {
		holds({ [RKEY]: record('Dinner') });
		expect(await eventFromProjection(guest, EVENT)).toMatchObject({
			name: 'Dinner',
			did: HOST,
			rkey: RKEY,
			cid: `cid-${RKEY}`
		});
		letIn.mockReturnValue(false);
		expect(await eventFromProjection(guest, EVENT)).toBeNull();
	});
});

describe('eventPictureFromProjection', () => {
	it('serves a picture the event cites, typed as the record says', async () => {
		holds({ [RKEY]: record('Dinner', { media: [picture] }) });
		runtime.getSpaceBlob.mockResolvedValue({
			bytes: new Uint8Array([1, 2, 3]),
			mimeType: 'text/html',
			size: 3
		});
		const found = await eventPictureFromProjection(guest, EVENT, CID);
		expect(found?.type).toBe('image/webp');
		expect([...found!.bytes]).toEqual([1, 2, 3]);
		expect(runtime.getSpaceBlob).toHaveBeenCalledWith(
			expect.objectContaining({ userDid: GUEST, space: SPACE, cid: CID, maxBytes: 5 * 1024 * 1024 })
		);
	});

	it('is null for a CID the event doesn’t cite, without asking for it', async () => {
		holds({ [RKEY]: record('Dinner', { media: [picture] }) });
		const other = 'bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
		expect(await eventPictureFromProjection(guest, EVENT, other)).toBeNull();
		expect(runtime.getSpaceBlob).not.toHaveBeenCalled();
	});

	it('is null for a blob that isn’t there or is too large, and for someone not let in', async () => {
		holds({ [RKEY]: record('Dinner', { media: [picture] }) });
		runtime.getSpaceBlob.mockRejectedValueOnce(new SpacesRuntimeError('BlobNotFound', 404));
		expect(await eventPictureFromProjection(guest, EVENT, CID)).toBeNull();
		runtime.getSpaceBlob.mockRejectedValueOnce(new SpacesRuntimeError('BlobTooLarge', 413));
		expect(await eventPictureFromProjection(guest, EVENT, CID)).toBeNull();
		letIn.mockReturnValue(false);
		expect(await eventPictureFromProjection(guest, EVENT, CID)).toBeNull();
	});

	it('throws when the host’s server fails, so an outage is not "no picture"', async () => {
		holds({ [RKEY]: record('Dinner', { media: [picture] }) });
		runtime.getSpaceBlob.mockRejectedValue(new SpacesRuntimeError('Unavailable', 503));
		await expect(eventPictureFromProjection(guest, EVENT, CID)).rejects.toThrow();
	});
});

describe('eventsInSpaces', () => {
	const projected = (...uris: string[]) => ({
		spaces: uris.map((uri) => ({ uri, authorityDid: HOST, type: '', read: false, status: 'idle' })),
		truncated: false
	});

	it('lists what the PDS lists and what the projection knows them in, once each', async () => {
		holds({ [RKEY]: record('Dinner'), [OTHER_KEY]: record('Lunch') });
		runtime.listSpaces.mockResolvedValue(projected(SPACE, OTHER_SPACE));
		const { found, incomplete } = await eventsInSpaces(guest, { spaces: [SPACE], cutOff: false });
		expect(found.map((f) => f.event.name).sort()).toEqual(['Dinner', 'Lunch']);
		expect(incomplete).toBe(false);
		expect(runtime.listSpaces).toHaveBeenCalledWith(
			expect.objectContaining({ userDid: GUEST, includeLapsed: true, includeInvited: true })
		);
	});

	it('leaves out a space they are no longer let into, and one with no event', async () => {
		holds({ [RKEY]: record('Dinner') });
		letIn.mockImplementation((_did, space) => space !== SPACE);
		runtime.listSpaces.mockResolvedValue(projected(SPACE, OTHER_SPACE));
		const { found, incomplete } = await eventsInSpaces(guest, { spaces: [], cutOff: false });
		expect(found).toEqual([]);
		expect(incomplete).toBe(false);
	});

	it('says it may be incomplete when a read fails or a list was cut off', async () => {
		holds({ [RKEY]: record('Dinner') });
		runtime.getSpaceRecord.mockRejectedValueOnce(new SpacesRuntimeError('Unavailable', 503));
		runtime.listSpaces.mockResolvedValue({ ...projected(SPACE), truncated: true });
		const { found, incomplete } = await eventsInSpaces(guest, { spaces: [], cutOff: false });
		expect(found).toEqual([]);
		expect(incomplete).toBe(true);
	});

	it('pages the projection’s list', async () => {
		holds({ [RKEY]: record('Dinner'), [OTHER_KEY]: record('Lunch') });
		runtime.listSpaces
			.mockResolvedValueOnce({ ...projected(SPACE), cursor: 'next' })
			.mockResolvedValueOnce(projected(OTHER_SPACE));
		const { found } = await eventsInSpaces(guest, { spaces: [], cutOff: false });
		expect(found).toHaveLength(2);
		expect(runtime.listSpaces).toHaveBeenLastCalledWith(
			expect.objectContaining({ cursor: 'next' })
		);
	});
});
