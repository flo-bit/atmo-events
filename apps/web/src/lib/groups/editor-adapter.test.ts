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
		const noRole =
			'You can no longer post as Knitters. Ask an admin for a role that can post events.';
		expect(refused.mock.calls).toEqual([[noRole], [noRole], [noRole]]);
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

	it('writes as the group', async () => {
		mocks.putGroupEvent.mockResolvedValue({ uri: 'at://u', cid: 'c' });
		const adapter = createGroupAdapter(GROUP, viewer);
		await adapter.putRecord({
			collection: 'community.lexicon.calendar.event',
			rkey: 'r',
			record: { name: 'Meet' }
		});
		expect(mocks.putGroupEvent).toHaveBeenCalledWith({
			groupDid: GROUP,
			rkey: 'r',
			record: { name: 'Meet' }
		});
	});
});
