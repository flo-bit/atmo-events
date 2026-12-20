import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';

const mocks = vi.hoisted(() => ({
	groupView: vi.fn(),
	caller: vi.fn(),
	posting: vi.fn(),
	spaceState: vi.fn(),
	writer: vi.fn()
}));
vi.mock('#lib/groups/server/context.js', async (importActual) => ({
	...(await importActual<typeof import('#lib/groups/server/context.js')>()),
	groupView: mocks.groupView,
	requireGroupWriter: mocks.writer
}));
vi.mock('#lib/private-events/server/caller.js', () => ({ callerSession: mocks.caller }));
vi.mock('#lib/groups/server/member-event.js', () => ({ readMemberPosting: mocks.posting }));
vi.mock('#lib/groups/server/group-events.js', async (importActual) => ({
	...(await importActual<typeof import('#lib/groups/server/group-events.js')>()),
	calendarSpaceState: mocks.spaceState
}));

import { GUEST_SCOPE } from '#lib/private-events/scopes.js';
import { MEMBER_EVENT_SCOPE } from '#lib/groups/scopes.js';
import { load } from './+page.server';

const GROUP = 'did:plc:group';
const ALICE = 'did:plc:alice';
const request = (query = '') =>
	({
		params: { actor: GROUP },
		locals: { did: ALICE },
		url: new URL(`https://rsvp.example/groups/${GROUP}/events/new${query}`),
		setHeaders: vi.fn()
	}) as unknown as Parameters<typeof load>[0];

/** A group as a person sees it with no working link. */
const view = (state: object) => ({
	did: GROUP,
	handle: 'knit.example',
	name: 'Knitters',
	linked: null,
	hasLink: false,
	...state
});

/** What the form says of posting as themselves, from a load that went that way. */
const ownOf = async (query = '') => ((await load(request(query))) as { own: unknown }).own;

/** The person's own sign-in, as the scope it holds. */
const signedIn = (scope: string) =>
	mocks.caller.mockResolvedValue({ did: ALICE, scope, handle: vi.fn() });
const CAN = { post: true, membersOnly: true, turnOnMembersOnly: true };
const NONE = { post: false, membersOnly: false, turnOnMembersOnly: false };

beforeEach(() => {
	vi.resetAllMocks();
	Object.assign(env, { GROUP_HOST_URL: 'https://host.example' });
	mocks.caller.mockResolvedValue(null);
});

describe('the form for a new group event', () => {
	it.each([
		['that could not be read just now', { hasLink: true }],
		['that needs approving again', { hasLink: true, relink: true }],
		['that cannot post', { hasLink: true, cannotPost: true }]
	])('goes to the group page, not a 404, for a link %s', async (_why, state) => {
		mocks.groupView.mockResolvedValue(view(state));
		await expect(load(request())).rejects.toMatchObject({
			status: 303,
			location: `/groups/${GROUP}`
		});
	});

	it('is a 404 to someone with no link', async () => {
		mocks.groupView.mockResolvedValue(view({}));
		await expect(load(request())).rejects.toMatchObject({ status: 404 });
	});
});

describe('the form for a new event of their own, by a member', () => {
	const member = { member: true };

	it('is what a member with no link gets, whatever the address says', async () => {
		signedIn(`atproto ${GUEST_SCOPE} ${MEMBER_EVENT_SCOPE}`);
		mocks.groupView.mockResolvedValue(view(member));
		mocks.posting.mockResolvedValue('ready');
		const data = await load(request());
		expect(data).toMatchObject({
			postingAs: 'me',
			canPostAs: { group: false, member: true },
			rkey: expect.any(String),
			own: { view: 'edit', did: ALICE }
		});
		expect(mocks.posting).toHaveBeenCalledWith(expect.objectContaining({ did: ALICE }), GROUP);
		expect(mocks.writer).not.toHaveBeenCalled();
	});

	it('is a 404 to someone who is no member and holds no link, as before', async () => {
		signedIn('atproto');
		mocks.groupView.mockResolvedValue(view({ member: false }));
		await expect(load(request('?as=me'))).rejects.toMatchObject({ status: 404 });
		mocks.groupView.mockResolvedValue(view({ member: null }));
		await expect(load(request('?as=me'))).rejects.toMatchObject({ status: 404 });
	});

	it('is a 404 to a member whose own sign-in could not be read', async () => {
		mocks.caller.mockResolvedValue(null);
		mocks.groupView.mockResolvedValue(view(member));
		await expect(load(request())).rejects.toMatchObject({ status: 404 });
	});

	it('asks for what reading the calendar takes first, then for the permission to post, then checks the calendar', async () => {
		mocks.groupView.mockResolvedValue(view(member));
		signedIn('atproto');
		expect(await ownOf()).toMatchObject({ view: 'grant', did: ALICE });
		signedIn(`atproto ${GUEST_SCOPE}`);
		expect(await ownOf()).toMatchObject({ view: 'allow-posting', did: ALICE });
		expect(mocks.posting).not.toHaveBeenCalled();
	});

	it.each([
		['not-private', 'can be read by more than its members'],
		['no-write', "doesn't let you post events of your own"],
		['unavailable', "isn't open to you"]
	])('says why when the calendar is %s, and shows no editor', async (state, words) => {
		signedIn(`atproto ${GUEST_SCOPE} ${MEMBER_EVENT_SCOPE}`);
		mocks.groupView.mockResolvedValue(view(member));
		mocks.posting.mockResolvedValue(state);
		const own = await ownOf();
		expect(own).toMatchObject({ view: 'unavailable', reason: expect.stringContaining(words) });
	});

	it('goes to their own post when a link that cannot post is all they hold', async () => {
		signedIn(`atproto ${GUEST_SCOPE} ${MEMBER_EVENT_SCOPE}`);
		mocks.groupView.mockResolvedValue(
			view({ ...member, linked: { can: NONE, meta: {}, listed: true }, hasLink: true })
		);
		mocks.posting.mockResolvedValue('ready');
		expect(await load(request())).toMatchObject({ postingAs: 'me', canPostAs: { group: false } });
	});

	it('is still a 403 to a link that cannot post for someone who is no member', async () => {
		mocks.groupView.mockResolvedValue(
			view({ member: false, linked: { can: NONE, meta: {}, listed: true }, hasLink: true })
		);
		await expect(load(request())).rejects.toMatchObject({ status: 403 });
	});
});

describe('the form for a new event, for one who may post it as the group or as themselves', () => {
	beforeEach(() => {
		signedIn(`atproto ${GUEST_SCOPE} ${MEMBER_EVENT_SCOPE}`);
		mocks.groupView.mockResolvedValue(
			view({ member: true, linked: { can: CAN, meta: {}, listed: true }, hasLink: true })
		);
		mocks.writer.mockResolvedValue({ did: GROUP });
		mocks.spaceState.mockResolvedValue('ready');
		mocks.posting.mockResolvedValue('ready');
	});

	it('is the group by default, as it was, with the choice offered', async () => {
		expect(await load(request())).toMatchObject({
			postingAs: 'group',
			canPostAs: { group: true, member: true },
			postsPublic: true,
			membersOnlyUnavailable: null
		});
		expect(mocks.posting).not.toHaveBeenCalled();
	});

	it('is their own on ?as=me, with the choice still offered', async () => {
		expect(await load(request('?as=me'))).toMatchObject({
			postingAs: 'me',
			canPostAs: { group: true, member: true },
			own: { view: 'edit' }
		});
		expect(mocks.spaceState).not.toHaveBeenCalled();
	});

	it('takes any other value of the choice as the group', async () => {
		expect(await load(request('?as=group'))).toMatchObject({ postingAs: 'group' });
		expect(await load(request('?as=ME'))).toMatchObject({ postingAs: 'group' });
	});

	it('offers a link-holder who is no member only the group', async () => {
		mocks.groupView.mockResolvedValue(
			view({ member: false, linked: { can: CAN, meta: {}, listed: true }, hasLink: true })
		);
		expect(await load(request('?as=me'))).toMatchObject({
			postingAs: 'group',
			canPostAs: { group: true, member: false }
		});
	});
});
