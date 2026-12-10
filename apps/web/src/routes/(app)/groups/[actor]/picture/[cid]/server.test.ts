import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GroupsError } from '@atmo-dev/groups';

// Which picture a public group's address serves, and how.
const GROUP = 'did:plc:groupgroupgroupgroupgrou';
const HOST = 'https://host.example';
const CID = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
const OTHER = 'bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const BYTES = new Uint8Array([82, 73, 70, 70]);
const group = { did: GROUP, handle: 'knit.example', pds: HOST };

const mocks = vi.hoisted(() => ({
	enabled: { value: true },
	resolveGroup: vi.fn(),
	isDeclared: vi.fn(),
	readCachedProfiles: vi.fn(),
	readPublicMeta: vi.fn(),
	readPublicPicture: vi.fn(),
	storeCachedProfile: vi.fn()
}));
vi.mock('#lib/groups/server/enabled.js', async (actual) => ({
	...(await actual<typeof import('#lib/groups/server/enabled.js')>()),
	groupsEnabled: () => mocks.enabled.value
}));
vi.mock('#lib/groups/server/group.js', () => ({
	resolveGroup: mocks.resolveGroup,
	isDeclared: mocks.isDeclared,
	readCachedProfiles: mocks.readCachedProfiles,
	readPublicMeta: mocks.readPublicMeta,
	readPublicPicture: mocks.readPublicPicture,
	storeCachedProfile: mocks.storeCachedProfile
}));

const { GET } = await import('./+server');

const get = (params: { actor?: string; cid?: string } = {}) =>
	GET({ params: { actor: GROUP, cid: CID, ...params } } as never);

/** The copy of the group's profile kept here names this picture. */
const kept = (avatar: { cid: string; type: string } | null) =>
	mocks.readCachedProfiles.mockResolvedValue(
		new Map([
			[GROUP, { name: 'Knitters', description: null, handle: null, ...(avatar ? { avatar } : {}) }]
		])
	);

/** The group's about record, read as anyone now, names this picture. */
const current = (avatar: { cid: string; type: string } | null) => ({
	profile: { name: 'Knitters', description: null, ...(avatar ? { avatar } : {}) },
	public: true
});

async function answer(res: Response) {
	return {
		status: res.status,
		body: new Uint8Array(await res.arrayBuffer()),
		headers: Object.fromEntries(res.headers)
	};
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.enabled.value = true;
	mocks.resolveGroup.mockImplementation(async (actor: string) => (actor === GROUP ? group : null));
	kept({ cid: CID, type: 'image/webp' });
	mocks.isDeclared.mockResolvedValue(true);
	mocks.readPublicMeta.mockResolvedValue(current({ cid: CID, type: 'image/webp' }));
	mocks.readPublicPicture.mockResolvedValue(BYTES);
	mocks.storeCachedProfile.mockResolvedValue(undefined);
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe("a public group's picture", () => {
	it('is served as the type its about record gives, read as anyone at its host', async () => {
		const served = await answer(await get());
		expect(served.status).toBe(200);
		expect(served.body).toEqual(BYTES);
		expect(served.headers).toMatchObject({
			'content-type': 'image/webp',
			'cache-control': 'public, max-age=300',
			'x-content-type-options': 'nosniff',
			'content-security-policy': "default-src 'none'; sandbox"
		});
		expect(mocks.readPublicPicture).toHaveBeenCalledWith(GROUP, HOST, CID);
	});
});

describe('what is not served', () => {
	const cases: [string, () => Promise<Response>][] = [
		['a CID that is not its about record’s', () => get({ cid: OTHER })],
		[
			'a group with no picture kept',
			() => {
				kept(null);
				return get();
			}
		],
		['something that is not a CID', () => get({ cid: '..%2F..%2Fxrpc' })],
		['an actor that names no one', () => get({ actor: 'no-one.example' })],
		[
			'a group at a host this site does not ask',
			() => {
				mocks.resolveGroup.mockResolvedValue({ ...group, pds: 'http://127.0.0.1:2583' });
				return get();
			}
		],
		[
			'a blob the host does not have, or that is too large',
			() => {
				mocks.readPublicPicture.mockResolvedValue(null);
				return get();
			}
		],
		[
			'a host that refuses this site',
			() => {
				mocks.readPublicPicture.mockRejectedValue(
					new GroupsError('refused', 'refused', {
						reason: 'app-not-authorized',
						status: 400,
						error: 'AppNotAuthorized'
					})
				);
				return get();
			}
		],
		[
			'a group the index does not list as declared, as one moderation hid',
			() => {
				mocks.isDeclared.mockResolvedValue(false);
				return get();
			}
		],
		[
			'groups turned off',
			() => {
				mocks.enabled.value = false;
				return get();
			}
		]
	];

	it.each(cases)('%s is a 404, never cached', async (_, asked) => {
		const res = await answer(await asked());
		expect(res.status).toBe(404);
		expect(res.headers).toMatchObject({
			'cache-control': 'no-store',
			'x-content-type-options': 'nosniff'
		});
	});

	it('is a 503, never cached, when the index cannot say whether it is declared', async () => {
		mocks.isDeclared.mockRejectedValue(new Error('index down'));
		const res = await get();
		expect(res.status).toBe(503);
		expect(res.headers.get('cache-control')).toBe('no-store');
		expect(mocks.readPublicPicture).not.toHaveBeenCalled();
	});

	it('reads no blob for a CID that is not its about record’s', async () => {
		await get({ cid: OTHER });
		expect(mocks.readPublicPicture).not.toHaveBeenCalled();
	});

	it('is a 404 for the picture a group replaced, and its kept copy names the new one', async () => {
		const now = current({ cid: OTHER, type: 'image/png' });
		mocks.readPublicMeta.mockResolvedValue(now);
		expect((await get()).status).toBe(404);
		expect(mocks.readPublicPicture).not.toHaveBeenCalled();
		expect(mocks.storeCachedProfile).toHaveBeenCalledWith(group, now);
	});

	it('is a 404 once the group turned private, read before its picture, and its kept copy goes', async () => {
		mocks.readPublicMeta.mockResolvedValue('closed');
		expect((await get()).status).toBe(404);
		expect(mocks.readPublicPicture).not.toHaveBeenCalled();
		expect(mocks.storeCachedProfile).toHaveBeenCalledWith(group, { profile: null, public: false });
	});

	it('is a 404 once the group is private or deleted, and its kept copy goes', async () => {
		mocks.readPublicPicture.mockResolvedValue('closed');
		expect((await get()).status).toBe(404);
		expect(mocks.storeCachedProfile).toHaveBeenCalledWith(group, { profile: null, public: false });
	});

	it('is not passed off as not there when the host does not answer', async () => {
		mocks.readPublicPicture.mockRejectedValue(new Error('502'));
		const res = await get();
		expect(res.status).toBe(503);
		expect(res.headers.get('cache-control')).toBe('no-store');
		expect(mocks.storeCachedProfile).not.toHaveBeenCalled();
	});
});
