// The RSVP commands with the page loaded for one account and the command sent signed in as another,
// as a page left open while another tab signs in as someone else sends it.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ALICE = 'did:plc:alice';
const BOB = 'did:plc:bob';
const GROUP = 'did:plc:group';

const mocks = vi.hoisted(() => ({
	put: vi.fn(async () => '3lsaved'),
	remove: vi.fn(async () => {})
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

const { cancelMembersOnlyRsvp, rsvpToMembersOnlyEvent } = await import('./members-only.remote');
const going = { groupDid: GROUP, rkey: 'r1', status: 'going' as const, cid: 'c' };

beforeEach(() => vi.clearAllMocks());

describe("an RSVP sent from a members-only event's page", () => {
	it('is refused, unsent, when the page was loaded for another account than the one signed in now', async () => {
		// Loaded for Alice; another tab has since signed in as Bob.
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
