import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { error } from '@sveltejs/kit';
import { GUEST_SCOPE } from '#lib/private-events/scopes.js';

// Who gets a members-only event's picture, and how it is sent.
const GROUP = 'did:plc:group';
const ALICE = 'did:plc:alice';
const CID = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
const BYTES = new Uint8Array([137, 80, 78, 71]);

const mocks = vi.hoisted(() => ({
	groupView: vi.fn(),
	caller: vi.fn(),
	picture: vi.fn()
}));
vi.mock('#lib/groups/server/context.js', () => ({ groupView: mocks.groupView }));
vi.mock('#lib/private-events/server/caller.js', () => ({ callerSession: mocks.caller }));
vi.mock('#lib/groups/server/picture.js', () => ({ readMembersOnlyEventPicture: mocks.picture }));

const { GET } = await import('./+server');

const get = (params: Record<string, string> = {}, did: string | null = ALICE) =>
	GET({
		params: { actor: GROUP, author: ALICE, rkey: '3lwalk', cid: CID, ...params },
		locals: { did, session: {} }
	} as never);

beforeEach(() => {
	vi.resetAllMocks();
	Object.assign(env, { GROUP_HOST_URL: 'https://host.example' });
	vi.spyOn(console, 'error').mockImplementation(() => {});
	mocks.caller.mockResolvedValue({ did: ALICE, scope: `atproto ${GUEST_SCOPE}`, handle: vi.fn() });
	mocks.groupView.mockResolvedValue({ did: GROUP, member: true });
	mocks.picture.mockResolvedValue({ bytes: BYTES, type: 'image/png' });
});

describe("a members-only event's picture route", () => {
	it('hands on the bytes in the record’s type, for the viewer alone, to run nothing', async () => {
		const res = await get();
		expect(res.status).toBe(200);
		expect(new Uint8Array(await res.arrayBuffer())).toEqual(BYTES);
		expect(Object.fromEntries(res.headers)).toMatchObject({
			'content-type': 'image/png',
			'cache-control': 'private, max-age=60',
			'x-content-type-options': 'nosniff',
			'content-security-policy': "default-src 'none'; sandbox"
		});
		expect(mocks.picture).toHaveBeenCalledWith(
			expect.objectContaining({ did: ALICE }),
			GROUP,
			ALICE,
			'3lwalk',
			CID
		);
	});

	it('is the same 404 for a group that is unknown or concealed, not a 503', async () => {
		mocks.groupView.mockImplementation(() => error(404, 'Group not found'));
		const res = await get();
		expect(res.status).toBe(404);
		expect(res.headers.get('cache-control')).toBe('no-store');
		expect(mocks.picture).not.toHaveBeenCalled();
	});

	it.each([
		['is signed out', () => get({}, null)],
		['names no CID', () => get({ cid: 'not-a-cid' })],
		['names no DID as its author', () => get({ author: 'someone.example' })]
	])('is a 404 to someone who %s, and reads nothing', async (_why, run) => {
		const res = await run();
		expect(res.status).toBe(404);
		expect(mocks.picture).not.toHaveBeenCalled();
	});

	it('is the same 404 to a non-member, to a member whose own sign-in cannot read, and for no such picture', async () => {
		mocks.groupView.mockResolvedValue({ did: GROUP, member: false });
		expect((await get()).status).toBe(404);
		mocks.groupView.mockResolvedValue({ did: GROUP, member: null });
		expect((await get()).status).toBe(404);
		mocks.groupView.mockResolvedValue({ did: GROUP, member: true });
		mocks.caller.mockResolvedValue({ did: ALICE, scope: 'atproto', handle: vi.fn() });
		expect((await get()).status).toBe(404);
		mocks.caller.mockResolvedValue(null);
		expect((await get()).status).toBe(404);
		expect(mocks.picture).not.toHaveBeenCalled();
		mocks.caller.mockResolvedValue({
			did: ALICE,
			scope: `atproto ${GUEST_SCOPE}`,
			handle: vi.fn()
		});
		mocks.picture.mockResolvedValue(null);
		const res = await get();
		expect(res.status).toBe(404);
		expect(res.headers.get('cache-control')).toBe('no-store');
	});

	it('is a 503 that names nothing when the read fails', async () => {
		mocks.picture.mockRejectedValue(new Error('did:plc:alice at https://host.example went wrong'));
		const res = await get();
		expect(res.status).toBe(503);
		expect(await res.text()).toBe('This picture could not be read right now.');
		expect(res.headers.get('cache-control')).toBe('no-store');
	});
});
