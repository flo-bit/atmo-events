// Who is offered the form to edit an event a member posted in a group's calendar: its author, and
// no one else. Everyone else gets what a made-up key gets.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { GroupsError } from '@atmo-dev/groups';
import { MEMBER_EVENT_SCOPE } from '#lib/groups/scopes.js';
import { GUEST_SCOPE } from '#lib/private-events/scopes.js';

const mocks = vi.hoisted(() => ({
	groupView: vi.fn(),
	callerSession: vi.fn(),
	readOwn: vi.fn()
}));
vi.mock('#lib/groups/server/context.js', () => ({ groupView: mocks.groupView }));
vi.mock('#lib/private-events/server/caller.js', () => ({ callerSession: mocks.callerSession }));
vi.mock('#lib/groups/server/member-event.js', () => ({ readOwnMembersOnlyEvent: mocks.readOwn }));
vi.mock('#lib/private-events/server/spaces-server.js', () => ({ spacesServer: () => null }));

import { load } from './+page.server';

const GROUP = 'did:plc:group';
const ALICE = 'did:plc:alice';
const BOB = 'did:plc:bob';
const RKEY = '3lwalk';
const NOT_FOUND =
	'Event not found. If this is a members-only event, sign in as a member to see it.';
const VALUE = {
	$type: 'community.lexicon.calendar.event',
	name: 'Walk',
	createdAt: '2026-11-01T00:00:00.000Z',
	startsAt: '2099-01-01T18:00:00.000Z'
};
const STORED = {
	uri: `at:space/${GROUP}/community.lexicon.calendar.collection/self/${ALICE}/${VALUE.$type}/${RKEY}`,
	cid: 'c',
	collection: VALUE.$type,
	rkey: RKEY,
	value: VALUE
};
const setHeaders = vi.fn();

type Viewer = { did: string; scope: string } | null;
const ALLOWED = { did: ALICE, scope: `atproto ${GUEST_SCOPE} ${MEMBER_EVENT_SCOPE}` };
const NOT_YET = { did: ALICE, scope: `atproto ${GUEST_SCOPE}` };

function request(viewer: Viewer, author = ALICE) {
	mocks.callerSession.mockResolvedValue(viewer && { ...viewer, handle: vi.fn() });
	return {
		params: { actor: GROUP, author, rkey: RKEY },
		locals: { did: viewer?.did ?? null, session: viewer ? {} : null },
		url: new URL(`https://atmo.example/groups/${GROUP}/events/${author}/${RKEY}/edit`),
		setHeaders
	} as never;
}
const group = (view: Record<string, unknown> = {}) =>
	mocks.groupView.mockResolvedValue({
		did: GROUP,
		handle: 'knit.example',
		name: 'Knitters',
		member: true,
		linked: null,
		askAccess: false,
		...view
	});
const answer = (viewer: Viewer, author?: string) =>
	(load as (e: never) => Promise<unknown>)(request(viewer, author)).catch((e: unknown) => e);

beforeEach(() => {
	vi.resetAllMocks();
	Object.assign(env, { GROUP_HOST_URL: 'https://host.example' });
	vi.spyOn(console, 'error').mockImplementation(() => {});
	mocks.readOwn.mockResolvedValue(STORED);
	group();
});

describe("the form to edit a member's own event in a group", () => {
	it('shows the author their event whole, as stored, never cached', async () => {
		expect(await answer(ALLOWED)).toMatchObject({
			view: 'edit',
			author: ALICE,
			rkey: RKEY,
			eventData: { ...VALUE, did: ALICE, rkey: RKEY, cid: 'c' }
		});
		// Read with their own access, from their own repo, never through a link.
		expect(mocks.readOwn).toHaveBeenCalledWith(
			expect.objectContaining({ did: ALICE }),
			GROUP,
			RKEY
		);
		expect(setHeaders).toHaveBeenCalledWith({ 'cache-control': 'no-store' });
	});

	it('is not shown to anyone else: another member, an admin with a link, or someone signed out', async () => {
		// The author's address, with another's sign-in.
		group({ linked: { can: { post: true, membersOnly: true } }, admin: true });
		for (const viewer of [{ ...ALLOWED, did: BOB }, null]) {
			expect(await answer(viewer)).toMatchObject({ status: 404, body: { message: NOT_FOUND } });
		}
		expect(mocks.readOwn).not.toHaveBeenCalled();
	});

	it("sends the group's own event to the form that needs a link", async () => {
		expect(await answer(ALLOWED, GROUP)).toMatchObject({
			status: 308,
			location: `/groups/${GROUP}/events/${RKEY}/edit`
		});
	});

	it('is a 404 once they cannot read the calendar, as the event itself is', async () => {
		// No longer a member, and nothing to ask of them.
		group({ member: false });
		expect(await answer(ALLOWED)).toMatchObject({ status: 404, body: { message: NOT_FOUND } });
		// The host keeps them out, or the calendar lists them no more.
		group();
		mocks.readOwn.mockResolvedValue(null);
		expect(await answer(ALLOWED)).toMatchObject({ status: 404, body: { message: NOT_FOUND } });
	});

	it('asks to read first for a member whose sign-in lacks it, and says so for an outage', async () => {
		expect(await answer({ did: ALICE, scope: 'atproto' })).toMatchObject({ view: 'grant' });
		group({ member: null, askAccess: true });
		expect(await answer({ did: ALICE, scope: 'atproto' })).toMatchObject({ view: 'grant' });
		group();
		mocks.readOwn.mockRejectedValue(
			new GroupsError('reauthorize', 'New grant needed', { reason: 'no-permission' })
		);
		expect(await answer(ALLOWED)).toMatchObject({ view: 'grant' });
		mocks.readOwn.mockRejectedValue(new Error('down'));
		expect(await answer(ALLOWED)).toMatchObject({ status: 503 });
	});

	it('asks for the permission to write their own events only once they set out to edit one', async () => {
		expect(await answer(NOT_YET)).toMatchObject({ view: 'allow-editing', did: ALICE });
		// Not for an event that is not there: no hint of it.
		mocks.readOwn.mockResolvedValue(null);
		expect(await answer(NOT_YET)).toMatchObject({ status: 404 });
	});
});
