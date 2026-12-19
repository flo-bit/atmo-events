import { beforeEach, describe, expect, it, vi } from 'vitest';
import { error } from '@sveltejs/kit';

// The in-app adapter the RSVP adapter starts from, as it is: its notify tells the public index
// about a write, and its writes go to the person's public repo.
const mocks = vi.hoisted(() => ({
	notify: vi.fn(),
	putRecord: vi.fn(),
	createRecord: vi.fn(),
	deleteRecord: vi.fn(),
	uploadBlob: vi.fn(),
	rsvpToMembersOnlyEvent: vi.fn(async () => ({ ok: true, saved: '3lsaved' })),
	cancelMembersOnlyRsvp: vi.fn(async () => ({ ok: true })),
	invalidateAll: vi.fn()
}));
vi.mock('#lib/contrail.js', () => ({ notifyContrailOfUpdate: mocks.notify }));
vi.mock('#lib/atproto/repo.remote.js', () => ({
	putRecord: mocks.putRecord,
	createRecord: mocks.createRecord,
	deleteRecord: mocks.deleteRecord,
	uploadBlob: mocks.uploadBlob
}));
vi.mock('@svelte-atproto/oauth/helper', () => ({ getRecord: vi.fn(), resolveHandle: vi.fn() }));
vi.mock('$app/navigation', () => ({ goto: vi.fn(), invalidateAll: mocks.invalidateAll }));
vi.mock('$app/paths', () => ({
	resolve: (path: string, params: Record<string, string>) =>
		path
			.replace('[actor]', params.actor)
			.replace('[author]', params.author)
			.replace('[rkey]', params.rkey)
}));
vi.mock('#lib/components/LoginModal.svelte', () => ({ atProtoLoginModalState: { show: vi.fn() } }));
vi.mock('./members-only.remote', () => ({
	rsvpToMembersOnlyEvent: mocks.rsvpToMembersOnlyEvent,
	cancelMembersOnlyRsvp: mocks.cancelMembersOnlyRsvp
}));

const { createMembersOnlyRsvpAdapter } = await import('./rsvp-adapter');

const GROUP = 'did:plc:group';
const BOB = 'did:plc:bob';
const RKEY = '3lsupper';
const EVENT_URI = `at:space/${GROUP}/community.lexicon.calendar.collection/self/${GROUP}/community.lexicon.calendar.event/${RKEY}`;
const RSVP = 'community.lexicon.calendar.rsvp';
const viewer = { isLoggedIn: true, did: BOB, canPostToBluesky: false };
const going = { status: `${RSVP}#going`, subject: { uri: EVENT_URI, cid: 'c' } };

beforeEach(() => vi.clearAllMocks());

describe("a member's RSVP to a members-only event", () => {
	it('goes to the server, tells the index nothing, and writes nothing to the public repo', async () => {
		const adapter = createMembersOnlyRsvpAdapter(GROUP, RKEY, viewer);
		const saved = await adapter.putRecord({ collection: RSVP, rkey: 'other', record: going });
		await adapter.deleteRecord({ collection: RSVP, rkey: 'other' });
		await adapter.notifyUpdate?.(EVENT_URI);
		// What it sends is checked where the page's RSVP button sends it
		// (members-only-event.browser.spec.ts).
		expect(mocks.rsvpToMembersOnlyEvent).toHaveBeenCalledOnce();
		expect(mocks.cancelMembersOnlyRsvp).toHaveBeenCalledWith({
			groupDid: GROUP,
			rkey: RKEY,
			viewerDid: BOB
		});
		expect(saved.uri).toBe(
			`at:space/${GROUP}/community.lexicon.calendar.collection/self/${BOB}/${RSVP}/3lsaved`
		);
		expect(mocks.notify).not.toHaveBeenCalled();
		for (const write of [mocks.putRecord, mocks.createRecord, mocks.deleteRecord]) {
			expect(write).not.toHaveBeenCalled();
		}
	});

	it("sends no key for the answer, not the view's own either, and takes the one the server gave", async () => {
		const adapter = createMembersOnlyRsvpAdapter(GROUP, RKEY, viewer);
		const saved = await adapter.putRecord({ collection: RSVP, rkey: 'other', record: going });
		expect(mocks.rsvpToMembersOnlyEvent).toHaveBeenCalledWith({
			groupDid: GROUP,
			rkey: RKEY,
			status: 'going',
			cid: 'c',
			viewerDid: BOB
		});
		expect(saved.uri).toMatch(new RegExp(`/${BOB}/${RSVP}/3lsaved$`));
	});

	it('writes nothing else, and reloads the page on a refusal', async () => {
		const adapter = createMembersOnlyRsvpAdapter(GROUP, RKEY, viewer);
		const collection = 'community.lexicon.calendar.event';
		await expect(adapter.putRecord({ collection, rkey: RKEY, record: going })).rejects.toThrow();
		await expect(adapter.deleteRecord({ collection, rkey: RKEY })).rejects.toThrow();
		expect(mocks.rsvpToMembersOnlyEvent).not.toHaveBeenCalled();
		expect(mocks.cancelMembersOnlyRsvp).not.toHaveBeenCalled();
		mocks.rsvpToMembersOnlyEvent.mockImplementationOnce(async () => error(409, 'changed'));
		const refused = adapter.putRecord({ collection: RSVP, rkey: RKEY, record: going });
		await expect(refused).rejects.toMatchObject({ status: 409 });
		expect(mocks.invalidateAll).toHaveBeenCalledOnce();
	});

	it('reloads the page when taking an answer back is refused, so it shows the event as it is now', async () => {
		const adapter = createMembersOnlyRsvpAdapter(GROUP, RKEY, viewer);
		mocks.cancelMembersOnlyRsvp.mockImplementationOnce(async () => error(409, 'unchecked'));
		const refused = adapter.deleteRecord({ collection: RSVP, rkey: RKEY });
		await expect(refused).rejects.toMatchObject({ status: 409 });
		expect(mocks.invalidateAll).toHaveBeenCalledOnce();
		// Not a refusal: no reload.
		mocks.cancelMembersOnlyRsvp.mockImplementationOnce(async () => {
			throw new TypeError('Failed to fetch');
		});
		await expect(adapter.deleteRecord({ collection: RSVP, rkey: RKEY })).rejects.toThrow(TypeError);
		expect(mocks.invalidateAll).toHaveBeenCalledOnce();
	});

	it('tells the page a refusal in its words once it has reloaded, and clears it as each request starts', async () => {
		const told: (string | null)[] = [];
		mocks.invalidateAll.mockImplementationOnce(async () => void told.push('reloaded'));
		const adapter = createMembersOnlyRsvpAdapter(GROUP, RKEY, viewer, GROUP, (message) =>
			told.push(message)
		);
		mocks.rsvpToMembersOnlyEvent.mockImplementationOnce(async () => error(409, 'In its words.'));
		await expect(
			adapter.putRecord({ collection: RSVP, rkey: RKEY, record: going })
		).rejects.toMatchObject({ status: 409 });
		expect(told).toEqual([null, 'reloaded', 'In its words.']);
		told.length = 0;
		mocks.cancelMembersOnlyRsvp.mockImplementationOnce(async () => {
			throw new TypeError('Failed to fetch');
		});
		await expect(adapter.deleteRecord({ collection: RSVP, rkey: RKEY })).rejects.toThrow(TypeError);
		await adapter.putRecord({ collection: RSVP, rkey: RKEY, record: going });
		expect(told).toEqual([null, null]);
	});

	it('links the event to its own members-only page, not a public one', () => {
		const adapter = createMembersOnlyRsvpAdapter(GROUP, RKEY, viewer);
		expect(adapter.urls?.event?.(GROUP, RKEY)).toBe(`/(app)/groups/${GROUP}/events/${RKEY}`);
	});

	it("names a member's event by its author too, under the group, and offers no edit of it to anyone else", async () => {
		const ALICE = 'did:plc:alice';
		const adapter = createMembersOnlyRsvpAdapter(GROUP, RKEY, viewer, ALICE);
		// The kit asks with the host it shows, the member: the address stays under the group.
		expect(adapter.urls?.event?.('alice.test', RKEY)).toBe(
			`/(app)/groups/${GROUP}/events/${ALICE}/${RKEY}`
		);
		expect(adapter.urls?.edit?.('alice.test', RKEY)).toBeNull();
		await adapter.putRecord({ collection: RSVP, rkey: 'other', record: going });
		await adapter.deleteRecord({ collection: RSVP, rkey: 'other' });
		expect(mocks.rsvpToMembersOnlyEvent).toHaveBeenCalledWith(
			expect.objectContaining({ groupDid: GROUP, rkey: RKEY, author: ALICE })
		);
		expect(mocks.cancelMembersOnlyRsvp).toHaveBeenCalledWith({
			groupDid: GROUP,
			rkey: RKEY,
			author: ALICE,
			viewerDid: BOB
		});
	});

	it("offers the author, and no one else, an edit of a member's own event, under the group", () => {
		const ALICE = 'did:plc:alice';
		const own = createMembersOnlyRsvpAdapter(GROUP, RKEY, { ...viewer, did: ALICE }, ALICE);
		expect(own.urls?.edit?.('alice.test', RKEY)).toBe(
			`/(app)/groups/${GROUP}/events/${ALICE}/${RKEY}/edit`
		);
		// Neither another member nor someone not signed in, nor an admin: the group's link cannot
		// write a member's repo.
		for (const other of [viewer, { ...viewer, did: null }]) {
			const adapter = createMembersOnlyRsvpAdapter(GROUP, RKEY, other, ALICE);
			expect(adapter.urls?.edit?.('alice.test', RKEY)).toBeNull();
		}
	});
});
