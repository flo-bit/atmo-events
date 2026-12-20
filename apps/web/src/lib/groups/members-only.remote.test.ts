import { beforeEach, describe, expect, it, vi } from 'vitest';

const ALICE = 'did:plc:alice';
const BOB = 'did:plc:bob';
const GROUP = 'did:plc:group';

const mocks = vi.hoisted(() => ({
	put: vi.fn(async () => '3lsaved'),
	remove: vi.fn(async () => {}),
	post: vi.fn(async () => ({ uri: 'at:space/u', cid: 'c' }))
}));
vi.mock('$app/server', () => ({
	command: (_schema: unknown, handler: unknown) =>
		Object.assign(handler as object, { __: { type: 'command' } }),
	getRequestEvent: () => ({ locals: { session: {} } })
}));
vi.mock('./server/enabled', () => ({ requireGroupsEnabled: () => {} }));
// Signed in now as Bob.
vi.mock('#lib/private-events/server/caller.js', () => ({
	callerSession: async () => ({ did: 'did:plc:bob', scope: 'atproto', handle: vi.fn() })
}));
vi.mock('./server/member-rsvp', async (actual) => ({
	...(await actual<typeof import('./server/member-rsvp')>()),
	putMembersOnlyRsvp: mocks.put,
	deleteMembersOnlyRsvp: mocks.remove
}));

vi.mock('./server/member-event', async (actual) => ({
	...(await actual<typeof import('./server/member-event')>()),
	postOwnMembersOnlyEvent: mocks.post
}));

const { cancelMembersOnlyRsvp, postMyMembersOnlyEvent, rsvpToMembersOnlyEvent } =
	await import('./members-only.remote');
const going = { groupDid: GROUP, rkey: 'r1', status: 'going' as const, cid: 'c' };

beforeEach(() => vi.clearAllMocks());

describe("an RSVP sent from a members-only event's page", () => {
	it('is refused, unsent, when the page was loaded for another account than the one signed in now', async () => {
		const refused = { status: 409, body: { message: expect.stringContaining('another account') } };
		await expect(rsvpToMembersOnlyEvent({ ...going, viewerDid: ALICE })).rejects.toMatchObject(
			refused
		);
		await expect(
			cancelMembersOnlyRsvp({ groupDid: GROUP, rkey: 'r1', viewerDid: ALICE })
		).rejects.toMatchObject(refused);
		expect(mocks.put).not.toHaveBeenCalled();
		expect(mocks.remove).not.toHaveBeenCalled();
	});

	it('goes as the account signed in, the one the page was loaded for', async () => {
		await rsvpToMembersOnlyEvent({ ...going, viewerDid: BOB });
		await cancelMembersOnlyRsvp({ groupDid: GROUP, rkey: 'r1', viewerDid: BOB });
		expect(mocks.put).toHaveBeenCalledWith(expect.objectContaining({ did: BOB }), GROUP, {
			rkey: 'r1',
			status: 'going',
			cid: 'c'
		});
		expect(mocks.remove).toHaveBeenCalledWith(
			expect.objectContaining({ did: BOB }),
			GROUP,
			'r1',
			undefined
		);
	});
});

describe('a new event of their own, sent from the new event page', () => {
	const own = { groupDid: GROUP, rkey: '3lnew', record: { name: 'Swim' } };

	it('is refused, unsent, when the page was loaded for another account than the one signed in now', async () => {
		await expect(postMyMembersOnlyEvent({ ...own, viewerDid: ALICE })).rejects.toMatchObject({
			status: 409,
			body: { message: expect.stringContaining('another account') }
		});
		expect(mocks.post).not.toHaveBeenCalled();
	});

	it('goes as the account signed in, to the group asked for', async () => {
		await postMyMembersOnlyEvent({ ...own, viewerDid: BOB });
		expect(mocks.post).toHaveBeenCalledWith(expect.objectContaining({ did: BOB }), GROUP, {
			rkey: '3lnew',
			record: { name: 'Swim' }
		});
	});

	it('shows a refusal in its own words, as a 409', async () => {
		const { OwnEventRefused } = await import('./server/member-event');
		mocks.post.mockRejectedValueOnce(new OwnEventRefused('not-private'));
		await expect(postMyMembersOnlyEvent({ ...own, viewerDid: BOB })).rejects.toMatchObject({
			status: 409,
			body: { message: expect.stringContaining("isn't members-only anymore") }
		});
	});
});
