// A picture of a members-only group event, read with a member's own access and handed on only
// while they can read the event that cites it.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { blobCid } from '@atmo-dev/groups/space';
import { memoryKV } from './__fixtures__/kv';
import { CALENDAR, event, fakeCalendar, GROUP, READY_POLICY } from './__fixtures__/group-calendar';
import { forgetGroups } from './groups';
import { indexFault } from './__fixtures__/projected-calendar';

const mocks = vi.hoisted(() => ({ networkFetch: vi.fn<typeof fetch>() }));
vi.mock('#lib/atproto/network.js', () => ({
	atprotoNetwork: () => ({
		fetch: (input: RequestInfo | URL, init?: RequestInit) => mocks.networkFetch(input, init),
		isolated: false,
		assertUrl: () => {}
	})
}));
// Where each account's repo is, and the key its host's answers are checked with.
vi.mock('@svelte-atproto/oauth/network', async () => {
	const { didDocument } = await import('./__fixtures__/group-calendar');
	return {
		createDidDocumentResolver: () => ({ resolve: async (did: string) => didDocument(did) }),
		createHandleResolver: () => ({ resolve: async () => null }),
		createActorResolver: () => ({
			resolve: async (did: string) => ({
				did,
				handle: 'handle.invalid',
				pds: did === 'did:plc:group' ? 'https://host.example' : 'https://pds.example'
			})
		})
	};
});

import { readMembersOnlyEventPicture } from './picture';

const ALICE = 'did:plc:alice';
const BOB = 'did:plc:bob';
let calendar: ReturnType<typeof fakeCalendar>;
const person = (did = BOB) => ({
	did,
	scope: 'atproto',
	handle: calendar.personHandle(did)
});

const BYTES = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
let CID: string;
beforeAll(async () => {
	CID = await blobCid(BYTES);
});
const cover = (cid: string, mimeType = 'image/png', size = BYTES.length) => ({
	role: 'thumbnail',
	content: { $type: 'blob', ref: { $link: cid }, mimeType, size },
	aspect_ratio: { width: 1, height: 1 }
});
const read = (author: string, rkey: string, cid = CID, who = person()) =>
	readMembersOnlyEventPicture(who, GROUP, author, rkey, cid);

beforeEach(() => {
	vi.resetAllMocks();
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'info').mockImplementation(() => {});
	indexFault.changed = null;
	forgetGroups();
	calendar = fakeCalendar();
	calendar.state.policy = READY_POLICY;
	calendar.state.readers.add(ALICE);
	calendar.state.readers.add(BOB);
	// The group's own event, and a member's, each with a cover kept in the repo of whoever posted it.
	calendar.state.events.set('g1', { ...event('Group supper'), media: [cover(CID)] });
	calendar.state.memberEvents.set(`${ALICE}/3lwalk`, { ...event('Walk'), media: [cover(CID)] });
	calendar.state.blobs.set(`${GROUP}/${CID}`, BYTES);
	calendar.state.blobs.set(`${ALICE}/${CID}`, BYTES);
	calendar.state.memberEvents.set(`${ALICE}/3lplain`, event('No picture'));
	mocks.networkFetch.mockImplementation(calendar.fetch);
	Object.assign(env, { OAUTH_STATES: memoryKV() });
});

describe("a members-only event's picture", () => {
	it("is the group's own picture, read from the group's repo in the calendar space, as its type says", async () => {
		const found = await read(GROUP, 'g1');
		expect(found?.type).toBe('image/png');
		expect(Array.from(found!.bytes)).toEqual(Array.from(BYTES));
	});

	it("is a member's own picture, read from their repo there", async () => {
		const found = await read(ALICE, '3lwalk');
		expect(Array.from(found!.bytes)).toEqual(Array.from(BYTES));
		const asked = mocks.networkFetch.mock.calls
			.map(([input]) => String(input))
			.filter((url) => url.includes('getBlob'));
		expect(asked).toHaveLength(1);
		expect(decodeURIComponent(asked[0])).toContain(`repo=${ALICE}`);
		expect(decodeURIComponent(asked[0])).toContain(`space=${CALENDAR}`);
	});

	it('is nothing for a reader the host keeps out, and the file is never asked for', async () => {
		calendar.state.readers.delete(BOB);
		expect(await read(ALICE, '3lwalk')).toBeNull();
		expect(
			mocks.networkFetch.mock.calls.filter(([input]) => String(input).includes('getBlob'))
		).toHaveLength(0);
	});

	it('is nothing for an event that is not there, is another author, or cites no such picture', async () => {
		expect(await read(ALICE, 'gone')).toBeNull();
		// Another author's key is another event.
		expect(await read(BOB, '3lwalk')).toBeNull();
		expect(await read(GROUP, '3lwalk')).toBeNull();
		// An event citing no picture serves none, even one that is in the space.
		expect(await read(ALICE, '3lplain')).toBeNull();
		// A file in the space that no event of the one asked cites.
		const other = await blobCid(new Uint8Array([9, 9, 9]));
		calendar.state.blobs.set(`${ALICE}/${other}`, new Uint8Array([9, 9, 9]));
		expect(await read(ALICE, '3lwalk', other)).toBeNull();
		expect(await read(ALICE, '3lplain', CID)).toBeNull();
	});

	it('is nothing when the file is not there, or what comes is not the file the CID names', async () => {
		calendar.state.blobs.delete(`${ALICE}/${CID}`);
		await expect(read(ALICE, '3lwalk')).resolves.toBeNull();
		calendar.state.blobs.set(`${ALICE}/${CID}`, new Uint8Array([1, 2, 3]));
		await expect(read(ALICE, '3lwalk')).rejects.toBeDefined();
	});

	it('is served only in a type atmo shows as an image, from the record, never what a server says', async () => {
		calendar.state.memberEvents.set(`${ALICE}/3lsvg`, {
			...event('Vector'),
			media: [cover(CID, 'image/svg+xml')]
		});
		expect(await read(ALICE, '3lsvg')).toBeNull();
	});

	it('is not served larger than atmo serves', async () => {
		const big = new Uint8Array(5 * 1024 * 1024 + 1).fill(7);
		const bigCid = await blobCid(big);
		calendar.state.memberEvents.set(`${ALICE}/3lbig`, {
			...event('Big'),
			media: [cover(bigCid, 'image/png', 1000)]
		});
		calendar.state.blobs.set(`${ALICE}/${bigCid}`, big);
		expect(await read(ALICE, '3lbig', bigCid)).toBeNull();
	});
});

vi.mock('./projection', async (actual) => {
	const { projectedCalendar } = await import('./__fixtures__/projected-calendar');
	return {
		...(await actual<typeof import('./projection')>()),
		groupIndex: () => projectedCalendar(calendar.state)
	};
});
