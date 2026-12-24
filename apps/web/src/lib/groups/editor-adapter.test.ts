import { beforeEach, describe, expect, it, vi } from 'vitest';
import { error } from '@sveltejs/kit';

const mocks = vi.hoisted(() => ({
	putGroupEvent: vi.fn(),
	deleteGroupEvent: vi.fn(),
	uploadGroupBlob: vi.fn()
}));
vi.mock('./group.remote', () => mocks);
vi.mock('#lib/components/editor/adapter.js', () => ({ createInAppAdapter: () => ({}) }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

import { createGroupAdapter, groupViewer } from './editor-adapter';
import { ROLE_REFUSED } from './refusals';

const GROUP = 'did:plc:group';
const viewer = groupViewer({ did: GROUP, handle: 'knit.example', name: 'Knitters' });
const NO_IMAGE = "A picture on this event can't be used here, so nothing was saved.";

beforeEach(() => vi.resetAllMocks());

describe('the group editor adapter', () => {
	it('hands the page the reason for a refusal, naming the group for a role, and still fails the write', async () => {
		const refused = vi.fn();
		const adapter = createGroupAdapter(GROUP, viewer, refused);
		for (const write of Object.values(mocks)) {
			write.mockImplementation(async () => error(403, ROLE_REFUSED));
		}
		const record = { collection: 'community.lexicon.calendar.event', rkey: 'r', record: {} };
		await expect(adapter.putRecord(record)).rejects.toMatchObject({ status: 403 });
		await expect(adapter.deleteRecord(record)).rejects.toMatchObject({ status: 403 });
		await expect(adapter.uploadBlob(new Blob([new Uint8Array([1])]))).rejects.toMatchObject({
			status: 403
		});
		// A members-only event the server would not save, in the server's words.
		mocks.putGroupEvent.mockImplementation(async () => error(409, NO_IMAGE));
		await expect(adapter.putRecord(record)).rejects.toMatchObject({ status: 409 });
		const noRole =
			'You can no longer post as Knitters. Ask an admin for a role that can post events.';
		expect(refused.mock.calls).toEqual([[noRole], [noRole], [noRole], [NO_IMAGE]]);
	});

	it('leaves any other failure to the editor', async () => {
		const refused = vi.fn();
		mocks.putGroupEvent.mockImplementation(async () => error(502, 'Saving the event failed'));
		const adapter = createGroupAdapter(GROUP, viewer, refused);
		await expect(
			adapter.putRecord({ collection: 'community.lexicon.calendar.event', rkey: 'r', record: {} })
		).rejects.toMatchObject({ status: 502 });
		expect(refused).not.toHaveBeenCalled();
	});

	it("sends a public event's write for the group, with no placement, its listing left to the editor", async () => {
		mocks.putGroupEvent.mockResolvedValue({ uri: 'at://u', cid: 'c' });
		for (const adapter of [
			createGroupAdapter(GROUP, viewer),
			createGroupAdapter(GROUP, viewer, undefined, 'everyone')
		]) {
			expect(adapter.features).toEqual({ delete: true, recurring: false });
			const record = { name: 'Meet', preferences: { showInDiscovery: false } };
			await adapter.putRecord({
				collection: 'community.lexicon.calendar.event',
				rkey: 'r',
				record
			});
			expect(mocks.putGroupEvent).toHaveBeenLastCalledWith({ groupDid: GROUP, rkey: 'r', record });
		}
	});

	it('writes a members-only event to where it is, with an image to the group, but no listing or index', async () => {
		mocks.putGroupEvent.mockResolvedValue({ uri: 'at:space/u', cid: 'c' });
		mocks.uploadGroupBlob.mockResolvedValue({ $type: 'blob' });
		const adapter = createGroupAdapter(GROUP, viewer, undefined, 'members');
		expect(adapter.features).toEqual({
			delete: true,
			recurring: false,
			images: true,
			visibility: false
		});
		expect(adapter.linkedRecords).toBeUndefined();
		const record = { collection: 'community.lexicon.calendar.event', rkey: 'r', record: {} };
		await adapter.putRecord(record);
		await adapter.createRecord(record);
		await adapter.deleteRecord(record);
		const sent = { groupDid: GROUP, rkey: 'r', placement: 'members' };
		expect(mocks.putGroupEvent.mock.calls).toEqual([
			[{ ...sent, record: {} }],
			[{ ...sent, record: {} }]
		]);
		expect(mocks.deleteGroupEvent).toHaveBeenCalledWith(sent);
		// The picture goes to the group as a public event's does; only the record that cites it, in
		// the calendar space, decides who may read it.
		await adapter.uploadBlob(new Blob([new Uint8Array([1])], { type: 'image/png' }));
		expect(mocks.uploadGroupBlob).toHaveBeenCalledWith({
			groupDid: GROUP,
			bytes: [1],
			mimeType: 'image/png'
		});
	});
});
