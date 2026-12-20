import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ byDid: vi.fn(), enabled: vi.fn() }));
vi.mock('./directory-list', () => ({ directoryGroupsByDid: mocks.byDid }));
vi.mock('./enabled', () => ({ groupsEnabled: mocks.enabled }));
import { groupNames } from './event-groups';

const listed = (did: string, name: string) => [did, { did, name }] as const;

beforeEach(() => {
	vi.resetAllMocks();
	mocks.enabled.mockReturnValue(true);
	mocks.byDid.mockResolvedValue(new Map([listed('did:plc:g', 'Knitters')]));
});

describe('groupNames', () => {
	it("names the groups among the events' authors by DID, for those the directory lists", async () => {
		const names = await groupNames([
			{ did: 'did:plc:g' },
			{ did: 'did:plc:person' },
			{ did: 'did:plc:g' }
		]);
		expect(names).toEqual({ 'did:plc:g': 'Knitters' });
		expect(mocks.byDid).toHaveBeenCalledWith(['did:plc:g', 'did:plc:person', 'did:plc:g']);
	});

	it('reads nothing with groups off, or no events', async () => {
		expect(await groupNames([])).toEqual({});
		mocks.enabled.mockReturnValue(false);
		expect(await groupNames([{ did: 'did:plc:g' }])).toEqual({});
		expect(mocks.byDid).not.toHaveBeenCalled();
	});
});
