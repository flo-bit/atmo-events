import { beforeEach, expect, it, vi } from 'vitest';
import { EVENT_COLLECTION } from '#lib/private-events/ids.js';
import { load } from './+page.server';

const mocks = vi.hoisted(() => ({ indexed: vi.fn(), get: vi.fn(), headers: vi.fn() }));
vi.mock('#lib/actor.js', () => ({ getActor: async (actor: string) => actor }));
vi.mock('#lib/contrail/index.js', () => ({ getServerClient: vi.fn() }));
vi.mock('#lib/contrail.js', async (original) => ({
	...(await original<typeof import('#lib/contrail.js')>()),
	getEventRecordFromContrail: mocks.indexed
}));
const did = 'did:plc:alicealicealicealicealic';
const rkey = '3kdinner';
const uri = `at://${did}/${EVENT_COLLECTION}/${rkey}`;
const value = {
	$type: EVENT_COLLECTION,
	name: 'Supper',
	startsAt: '2099-01-01T18:00:00Z',
	createdAt: '2029-01-01T00:00:00Z',
	atmoPage: {
		uri: `at://${did}/ing.dasl.masl/page`,
		cid: 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
	}
};
function request(viewer: string | null = did) {
	return load({
		params: { actor: did, rkey },
		locals: { did: viewer, client: { get: mocks.get } },
		setHeaders: mocks.headers
	} as never);
}
beforeEach(() => {
	vi.resetAllMocks();
	mocks.indexed.mockResolvedValue({
		uri,
		did,
		rkey,
		cid: 'stale',
		value: { ...value, name: 'Dinner', atmoPage: undefined }
	});
});

it('takes the complete owner edit and its CID together from the authorized PDS', async () => {
	mocks.get.mockResolvedValue({ ok: true, data: { uri, cid: 'fresh', value } });
	expect(await request()).toMatchObject({
		actorDid: did,
		rkey,
		eventData: { ...value, did, rkey, uri, cid: 'fresh' }
	});
	expect(mocks.get).toHaveBeenCalledWith('com.atproto.repo.getRecord', {
		params: { repo: did, collection: EVENT_COLLECTION, rkey }
	});
	expect(mocks.headers).toHaveBeenCalledWith({ 'cache-control': 'no-store' });
	expect(mocks.indexed).not.toHaveBeenCalled();
});

it.each([null, 'did:plc:bobbobbobbobbobbobbobbob'])(
	'never uses a visitor session to read another repo (%s)',
	async (viewer) => {
		expect(await request(viewer)).toMatchObject({ eventData: { name: 'Dinner', cid: 'stale' } });
		expect(mocks.get).not.toHaveBeenCalled();
	}
);

it.each([
	[{ ok: false, data: { error: 'RecordNotFound' } }, 404],
	[{ ok: false, data: { error: 'Unavailable' } }, 502],
	[{ ok: true, data: { uri, value } }, 502],
	[{ ok: true, data: { uri: `${uri}x`, cid: 'fresh', value } }, 502],
	[{ ok: true, data: { uri, cid: 'fresh', value: { ...value, $type: 'other.record' } } }, 502]
] as const)(
	'does not open a stale or blank owner form on an unusable read',
	async (found, status) => {
		mocks.get.mockResolvedValue(found);
		await expect(request()).rejects.toMatchObject({ status });
		expect(mocks.indexed).not.toHaveBeenCalled();
	}
);
