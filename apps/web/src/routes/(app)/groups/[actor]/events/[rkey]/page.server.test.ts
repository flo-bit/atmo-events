// Who may see a members-only event's page. Everyone kept out gets what a made-up key gets.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { error } from '@sveltejs/kit';
import { GUEST_SCOPE } from '#lib/private-events/scopes.js';
import { GroupsError } from '@atmo-dev/groups';

const mocks = vi.hoisted(() => ({
	groupView: vi.fn(),
	requireGroupWriter: vi.fn(),
	callerSession: vi.fn(),
	readPage: vi.fn(),
	holdsOwn: vi.fn(),
	readAsGroup: vi.fn(),
	privacyAsGroup: vi.fn()
}));
vi.mock('#lib/groups/server/context.js', () => ({
	groupView: mocks.groupView,
	requireGroupWriter: mocks.requireGroupWriter
}));
vi.mock('#lib/private-events/server/caller.js', () => ({ callerSession: mocks.callerSession }));
vi.mock('#lib/groups/server/member-rsvp.js', () => ({
	readMembersOnlyEventPage: mocks.readPage,
	holdsOwnAnswerTo: mocks.holdsOwn,
	NO_ATTENDEES: { going: [], interested: [], goingCount: 0, interestedCount: 0 },
	// The group at its host, as a host this site asks.
	pinnedGroup: async (did: string) => ({ did, origin: 'https://host.example' })
}));
vi.mock('#lib/groups/server/group-events.js', () => ({
	readMembersOnlyEventAsGroup: mocks.readAsGroup,
	calendarPrivacyAsGroup: mocks.privacyAsGroup
}));

import { load } from './+page.server';
import { load as loadMemberEvent } from '../[author]/[rkey]/+page.server';

const GROUP = 'did:plc:group';
const BOB = 'did:plc:bob';
const RKEY = '3lsupper';
/** The same words whether the event is missing or kept from the viewer. */
const NOT_FOUND =
	'Event not found. If this is a members-only event, sign in as a member to see it.';
const EVENT = {
	$type: 'community.lexicon.calendar.event',
	name: 'Supper',
	createdAt: '2026-11-01T00:00:00.000Z',
	startsAt: '2099-01-01T18:00:00.000Z'
};
const setHeaders = vi.fn();

type Viewer = { did: string; scope: string } | null;
function request(viewer: Viewer, rkey = RKEY) {
	mocks.callerSession.mockResolvedValue(viewer && { ...viewer, handle: vi.fn() });
	return {
		params: { actor: GROUP, rkey },
		locals: { did: viewer?.did ?? null, session: viewer ? {} : null },
		url: new URL(`https://atmo.example/groups/${GROUP}/events/${rkey}`),
		setHeaders
	} as never;
}

const group = (view: Record<string, unknown> = {}) =>
	mocks.groupView.mockResolvedValue({
		did: GROUP,
		handle: 'knit.example',
		name: 'Knitters',
		member: null,
		linked: null,
		askAccess: false,
		...view
	});

/** Who the members' answers say is going, as the page reads them. */
const GOING = {
	going: [{ did: BOB, status: 'going', name: 'Bob', url: '/p/bob.test' }],
	interested: [],
	goingCount: 1,
	interestedCount: 0
};
const MEMBER = { did: BOB, scope: `atproto ${GUEST_SCOPE}` };

/** The group's calendar holds one event; the host lets in only `readers`, as read by `privacy`. */
function theCalendarHolds(readers: string[], privacy = 'private') {
	mocks.readPage.mockImplementation(async (caller: { did: string }, _g: string, rkey: string) =>
		readers.includes(caller.did) && rkey === RKEY
			? {
					event: { ...EVENT, rkey, did: GROUP, uri: 'u', cid: 'c' },
					viewerStatus: 'going',
					viewerKey: '3lgarden',
					privacy,
					attendees: GOING,
					answersPartial: false
				}
			: null
	);
	mocks.readAsGroup.mockImplementation(async (_w: unknown, rkey: string) =>
		rkey === RKEY ? { uri: 'u', cid: 'c', collection: EVENT.$type, rkey, value: EVENT } : null
	);
	mocks.privacyAsGroup.mockResolvedValue(privacy);
}

const answer = (viewer: Viewer, rkey?: string) =>
	(load as (e: never) => Promise<unknown>)(request(viewer, rkey)).catch((e: unknown) => e);

beforeEach(() => {
	vi.resetAllMocks();
	Object.assign(env, { GROUP_HOST_URL: 'https://host.example' });
	vi.spyOn(console, 'error').mockImplementation(() => {});
	theCalendarHolds([BOB]);
	// Nobody has an RSVP of their own to it, unless a test says so.
	mocks.holdsOwn.mockResolvedValue(false);
});

describe("a members-only event's page", () => {
	it('shows a member the event, their own RSVP and who is going, never cached', async () => {
		group({ member: true });
		expect(await answer(MEMBER)).toMatchObject({
			view: 'event',
			pageTitle: 'Supper',
			viewerRsvpStatus: 'going',
			// Their answer's own key, which atmo.garden may have chosen: a save keeps it.
			viewerRsvpRkey: '3lgarden',
			calendarPrivacy: 'private',
			attendees: GOING,
			canRsvp: true,
			canEdit: false
		});
		expect(mocks.readPage).toHaveBeenCalledWith(
			expect.objectContaining({ did: BOB }),
			{ did: GROUP, origin: 'https://host.example' },
			RKEY,
			GROUP
		);
		expect(setHeaders).toHaveBeenCalledWith({ 'cache-control': 'no-store' });
	});

	it.each(['public', 'unknown'])(
		'offers no new RSVP once its calendar reads as %s, and keeps theirs to take back',
		async (privacy) => {
			group({ member: true });
			expect(((await answer(MEMBER)) as { eventData: object }).eventData).not.toHaveProperty(
				'rsvpExpected'
			);
			theCalendarHolds([BOB], privacy);
			expect(await answer(MEMBER)).toMatchObject({
				calendarPrivacy: privacy,
				// The kit's RSVP box then shows only an answer already there, with Remove.
				eventData: { name: 'Supper', rsvpExpected: false },
				viewerRsvpStatus: 'going'
			});
		}
	);

	it.each([
		['someone whose link may post them', { did: BOB, scope: 'atproto' }, { member: null }],
		// As an admin's alone may not on a host that follows the spec.
		[
			'a member whose own roles may not read the calendar, through their link',
			MEMBER,
			{ member: true }
		]
	])('shows it to %s, read as the group', async (_, viewer, view) => {
		theCalendarHolds([], 'public');
		group({ ...view, linked: { can: { membersOnly: true } } });
		mocks.requireGroupWriter.mockResolvedValue({ did: GROUP, handle: vi.fn() });
		expect(await answer(viewer)).toMatchObject({
			view: 'event',
			calendarPrivacy: 'public',
			// Members' answers are read with a member's own access, never as the group.
			attendees: { goingCount: 0, interestedCount: 0 },
			viewerRsvpStatus: null,
			canEdit: true
		});
		// At a key the calendar does not have, the link finds nothing either.
		expect(await answer(viewer, '3lmadeup')).toMatchObject({
			status: 404,
			body: { message: NOT_FOUND }
		});
	});

	it.each([
		['whose own server refuses what their sign-in grants', MEMBER, true],
		['whose sign-in cannot open it', { did: BOB, scope: 'atproto' }, false]
	])('asks a member %s for that first, at any key', async (_, viewer, reads) => {
		group({ member: true });
		mocks.readPage.mockRejectedValue(
			new GroupsError('reauthorize', 'x', {
				reason: 'no-permission',
				error: 'ScopeMissing',
				source: 'own-server'
			})
		);
		const real = await answer(viewer);
		expect(real).toMatchObject({ view: 'grant', access: 'ask' });
		expect(await answer(viewer, '3lmadeup')).toEqual(real);
		expect(mocks.readPage.mock.calls.length > 0).toBe(reads);
	});

	it.each([
		['someone signed out', null, {}],
		['someone outside the group', { did: 'did:plc:carol', scope: `atproto ${GUEST_SCOPE}` }, {}],
		[
			'a member the host no longer lets in',
			{ did: 'did:plc:dana', scope: `atproto ${GUEST_SCOPE}` },
			{ member: true }
		],
		[
			'someone whose link may not post them',
			{ did: BOB, scope: 'atproto' },
			{ linked: { can: {} } }
		]
	])('tells %s what it tells them at a made-up key', async (_, viewer, view) => {
		group(view);
		const made = await answer(viewer, '3lmadeup');
		const real = await answer(viewer);
		expect(real).toEqual(made);
		if (viewer) expect(real).toMatchObject({ status: 404, body: { message: NOT_FOUND } });
		else
			expect(real).toEqual({
				pageTitle: 'Members-only event',
				group: expect.anything(),
				view: 'signed-out'
			});
	});

	describe('for someone kept out who still has an RSVP of their own to it', () => {
		const FORMER = { did: 'did:plc:dana', scope: `atproto ${GUEST_SCOPE}` };

		it.each([
			['a former member', { member: null }],
			['a member the host no longer lets in', { member: true }]
		])(
			'offers %s only the take-back, saying nothing of the event or the group',
			async (_, view) => {
				group(view);
				mocks.holdsOwn.mockImplementation(
					async (_c: unknown, g: string, rkey: string, author: string) =>
						g === GROUP && rkey === RKEY && author === GROUP
				);
				// Exactly this: no name, handle, title or anything the group or event holds.
				expect(await answer(FORMER)).toEqual({
					pageTitle: 'Members-only event',
					view: 'take-back',
					did: FORMER.did,
					groupDid: GROUP,
					rkey: RKEY,
					author: GROUP
				});
				expect(mocks.holdsOwn).toHaveBeenCalledWith(
					expect.objectContaining({ did: FORMER.did }),
					GROUP,
					RKEY,
					GROUP
				);
				// The same refusal as ever where they have no answer of their own.
				expect(await answer(FORMER, '3lmadeup')).toMatchObject({
					status: 404,
					body: { message: NOT_FOUND }
				});
			}
		);

		it('looks for it at the author of a member-posted event, not the group', async () => {
			group({ member: null });
			mocks.holdsOwn.mockImplementation(
				async (_c: unknown, _g: string, rkey: string, author: string) =>
					rkey === '3lpicnic' && author === 'did:plc:alice'
			);
			const res = await (loadMemberEvent as (e: never) => Promise<unknown>)({
				...(request(FORMER, '3lpicnic') as object),
				params: { actor: GROUP, author: 'did:plc:alice', rkey: '3lpicnic' }
			} as never);
			expect(res).toMatchObject({ view: 'take-back', author: 'did:plc:alice', rkey: '3lpicnic' });
		});

		it('is never looked for for someone signed out, and a failed look is the usual not-found', async () => {
			group({ member: null });
			mocks.holdsOwn.mockResolvedValue(true);
			await answer(null);
			expect(mocks.holdsOwn).not.toHaveBeenCalled();
			mocks.holdsOwn.mockResolvedValue(false);
			expect(await answer(FORMER)).toMatchObject({ status: 404, body: { message: NOT_FOUND } });
		});

		it('does not look at all while the group is one they cannot see', async () => {
			mocks.groupView.mockImplementation(async () => error(404, 'Group not found'));
			mocks.holdsOwn.mockResolvedValue(true);
			expect(await answer(FORMER)).toMatchObject({ status: 404 });
			expect(mocks.holdsOwn).not.toHaveBeenCalled();
		});
	});

	it("tells anyone a group they can't see is not found, at any key", async () => {
		mocks.groupView.mockImplementation(async () => error(404, 'Group not found'));
		for (const viewer of [null, { did: 'did:plc:carol', scope: GUEST_SCOPE }]) {
			expect(await answer(viewer)).toEqual(await answer(viewer, '3lmadeup'));
			expect(await answer(viewer)).toMatchObject({ status: 404 });
		}
	});

	it('does not pass an outage off as not there, and logs not whose or which', async () => {
		group({ member: true });
		mocks.readPage.mockRejectedValue(new Error(`fetch failed for ${BOB} at ${RKEY}`));
		expect(await answer({ did: BOB, scope: GUEST_SCOPE })).toMatchObject({ status: 503 });
		const logged = String(vi.mocked(console.error).mock.calls);
		for (const secret of [BOB, RKEY, GROUP]) expect(logged).not.toContain(secret);
	});
});

describe("an event a member posted, at its author's address", () => {
	const ALICE = 'did:plc:alice';
	const PICNIC = '3lpicnic';
	const at = (viewer: Viewer, author: string, rkey = PICNIC) =>
		(loadMemberEvent as (e: never) => Promise<unknown>)({
			...(request(viewer, rkey) as object),
			params: { actor: GROUP, author, rkey }
		} as never).catch((e: unknown) => e);

	beforeEach(() => {
		// Bob may read Alice's picnic; the server decides it is hers and a writer's.
		mocks.readPage.mockImplementation(
			async (caller: { did: string }, _g: unknown, rkey: string, author: string) =>
				caller.did === BOB && author === ALICE && rkey === PICNIC
					? {
							event: { ...EVENT, name: 'Picnic', rkey, did: ALICE, uri: 'u', cid: 'c' },
							host: { did: ALICE, handle: 'alice.test', value: { displayName: 'Alice' } },
							viewerStatus: null,
							viewerKey: null,
							privacy: 'private',
							attendees: GOING,
							answersPartial: false
						}
					: null
		);
	});

	it('shows it to a member, hosted by the member, to answer and never to edit here', async () => {
		group({ member: true, linked: { can: { membersOnly: true } } });
		expect(await at(MEMBER, ALICE)).toMatchObject({
			view: 'event',
			pageTitle: 'Picnic',
			actorDid: ALICE,
			hostProfile: { did: ALICE, handle: 'alice.test', displayName: 'Alice' },
			canRsvp: true,
			canEdit: false
		});
		expect(mocks.readPage).toHaveBeenCalledWith(
			expect.objectContaining({ did: BOB }),
			{ did: GROUP, origin: 'https://host.example' },
			PICNIC,
			ALICE
		);
	});

	it('tells anyone the server does not show it to what a made-up address tells them, and never reads it as the group', async () => {
		const made = async (viewer: Viewer) => at(viewer, 'did:plc:nobody', '3lmadeup');
		for (const [viewer, view] of [
			[{ did: 'did:plc:carol', scope: `atproto ${GUEST_SCOPE}` }, { member: true }],
			// A link may post the group's own; a member's is read with a member's own access alone.
			[{ did: BOB, scope: 'atproto' }, { linked: { can: { membersOnly: true } } }]
		] as const) {
			group(view);
			expect(await at(viewer, ALICE)).toEqual(await made(viewer));
			expect(await at(viewer, ALICE)).toMatchObject({ status: 404, body: { message: NOT_FOUND } });
		}
		expect(mocks.readAsGroup).not.toHaveBeenCalled();
	});

	it("sends the group's own event to its one address, before anything is read", async () => {
		group({ member: true });
		expect(await at(MEMBER, GROUP, RKEY)).toMatchObject({
			status: 308,
			location: `/groups/${GROUP}/events/${RKEY}`
		});
		expect(mocks.readPage).not.toHaveBeenCalled();
	});
});
