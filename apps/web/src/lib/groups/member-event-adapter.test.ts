import { beforeEach, describe, expect, it, vi } from 'vitest';
import { error } from '@sveltejs/kit';

const mocks = vi.hoisted(() => ({
	saveOwnMembersOnlyEvent: vi.fn(),
	postMyMembersOnlyEvent: vi.fn(),
	putGroupEvent: vi.fn(),
	deleteGroupEvent: vi.fn(),
	uploadGroupBlob: vi.fn()
}));
vi.mock('./members-only.remote', () => ({
	saveOwnMembersOnlyEvent: mocks.saveOwnMembersOnlyEvent,
	postMyMembersOnlyEvent: mocks.postMyMembersOnlyEvent
}));
vi.mock('./group.remote', () => mocks);
vi.mock('#lib/components/editor/adapter.js', () => ({ createInAppAdapter: () => ({}) }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

import { createMemberEventAdapter } from './member-event-adapter';

const GROUP = 'did:plc:group';
const NO_IMAGE = 'A members-only event takes no image, so nothing was saved.';

beforeEach(() => vi.resetAllMocks());

describe("the adapter for a member's own event in a group", () => {
	const ALICE = 'did:plc:alice';
	const person = { isLoggedIn: true, did: ALICE, canPostToBluesky: false };
	const EVENT = 'community.lexicon.calendar.event';

	it("saves to the server as the person, with no image, listing, index or delete, and nothing the group's", async () => {
		mocks.saveOwnMembersOnlyEvent.mockResolvedValue({ uri: 'at:space/u', cid: 'c' });
		const adapter = createMemberEventAdapter(GROUP, person);
		expect(adapter.features).toEqual({
			delete: false,
			recurring: false,
			images: false,
			visibility: false
		});
		expect(adapter.linkedRecords).toBeUndefined();
		expect(
			await adapter.putRecord({ collection: EVENT, rkey: 'r', record: { name: 'x' } })
		).toEqual({ uri: 'at:space/u' });
		expect(mocks.saveOwnMembersOnlyEvent).toHaveBeenCalledWith({
			groupDid: GROUP,
			rkey: 'r',
			record: { name: 'x' },
			viewerDid: ALICE
		});
		const other = { collection: EVENT, rkey: 'r', record: {} };
		expect(() => adapter.createRecord(other)).toThrow();
		expect(() => adapter.deleteRecord(other)).toThrow();
		expect(() => adapter.uploadBlob(new Blob([new Uint8Array([1])]))).toThrow();
		await expect(
			adapter.putRecord({ collection: 'community.lexicon.calendar.rsvp', rkey: 'r', record: {} })
		).rejects.toThrow();
		for (const write of [mocks.putGroupEvent, mocks.deleteGroupEvent, mocks.uploadGroupBlob])
			expect(write).not.toHaveBeenCalled();
	});

	it("hands the page the server's words for a refusal, and still fails the save", async () => {
		const refused = vi.fn();
		const adapter = createMemberEventAdapter(GROUP, person, refused);
		const record = { collection: EVENT, rkey: 'r', record: {} };
		mocks.saveOwnMembersOnlyEvent.mockImplementation(async () => error(409, NO_IMAGE));
		await expect(adapter.putRecord(record)).rejects.toMatchObject({ status: 409 });
		mocks.saveOwnMembersOnlyEvent.mockImplementation(async () => error(502, 'down'));
		await expect(adapter.putRecord(record)).rejects.toMatchObject({ status: 502 });
		expect(refused.mock.calls).toEqual([[NO_IMAGE]]);
	});

	describe('for a new event', () => {
		it('posts through the server as the person, whichever write the editor makes, and removes nothing', async () => {
			mocks.postMyMembersOnlyEvent.mockResolvedValue({ uri: 'at:space/u', cid: 'c' });
			const adapter = createMemberEventAdapter(GROUP, person, () => {}, 'new');
			expect(
				await adapter.createRecord({ collection: EVENT, rkey: 'r', record: { name: 'x' } })
			).toEqual({
				uri: 'at:space/u',
				cid: 'c'
			});
			expect(
				await adapter.putRecord({ collection: EVENT, rkey: 'r', record: { name: 'x' } })
			).toEqual({
				uri: 'at:space/u'
			});
			expect(mocks.postMyMembersOnlyEvent).toHaveBeenCalledTimes(2);
			expect(mocks.postMyMembersOnlyEvent).toHaveBeenCalledWith({
				groupDid: GROUP,
				rkey: 'r',
				record: { name: 'x' },
				viewerDid: ALICE
			});
			// Never the edit's write, nor the group's.
			expect(mocks.saveOwnMembersOnlyEvent).not.toHaveBeenCalled();
			for (const write of [mocks.putGroupEvent, mocks.deleteGroupEvent, mocks.uploadGroupBlob])
				expect(write).not.toHaveBeenCalled();
			expect(() => adapter.deleteRecord({ collection: EVENT, rkey: 'r' })).toThrow();
			// A create with no key is not made up here: the page chose one.
			await expect(adapter.createRecord({ collection: EVENT, record: {} })).rejects.toThrow();
		});

		it("hands the page the server's words for a refusal, and still fails the save", async () => {
			const refused = vi.fn();
			const adapter = createMemberEventAdapter(GROUP, person, refused, 'new');
			mocks.postMyMembersOnlyEvent.mockImplementation(async () => error(409, 'Not for you.'));
			await expect(
				adapter.createRecord({ collection: EVENT, rkey: 'r', record: {} })
			).rejects.toMatchObject({ status: 409 });
			expect(refused.mock.calls).toEqual([['Not for you.']]);
		});
	});
});
