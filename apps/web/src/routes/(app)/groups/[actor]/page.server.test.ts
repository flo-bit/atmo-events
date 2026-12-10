import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';

const mocks = vi.hoisted(() => ({
	groupView: vi.fn(),
	listAuthoredEventsFromContrail: vi.fn(),
	ongoingQuery: vi.fn(),
	getProfileCounts: vi.fn(),
	callerSession: vi.fn(),
	requireGroupWriter: vi.fn(),
	listMembersOnlyEvents: vi.fn(),
	readCalendarSpace: vi.fn(),
	readRolesAsPerson: vi.fn(),
	pinnedGroup: vi.fn(),
	membersOnlyOnApproval: vi.fn()
}));
vi.mock('#lib/groups/server/context.js', () => ({
	groupView: mocks.groupView,
	requireGroupWriter: mocks.requireGroupWriter
}));
vi.mock('#lib/groups/server/calendar-read.js', async (importActual) => ({
	...(await importActual<typeof import('#lib/groups/server/calendar-read.js')>()),
	listMembersOnlyEvents: mocks.listMembersOnlyEvents
}));
vi.mock('#lib/groups/server/group-events.js', () => ({
	readCalendarSpace: mocks.readCalendarSpace,
	membersOnlyOnApproval: mocks.membersOnlyOnApproval
}));
vi.mock('#lib/groups/server/person.js', async (importActual) => ({
	...(await importActual<typeof import('#lib/groups/server/person.js')>()),
	readRolesAsPerson: mocks.readRolesAsPerson
}));
vi.mock('#lib/groups/server/member-rsvp.js', () => ({ pinnedGroup: mocks.pinnedGroup }));
vi.mock('#lib/private-events/server/caller.js', () => ({ callerSession: mocks.callerSession }));
vi.mock('#lib/contrail.js', () => ({
	listAuthoredEventsFromContrail: mocks.listAuthoredEventsFromContrail,
	flattenEventRecords: (records: unknown[]) => records
}));
vi.mock('#lib/contrail/ongoing.js', async (importActual) => ({
	EMPTY_ONGOING: (await importActual<typeof import('#lib/contrail/ongoing.js')>()).EMPTY_ONGOING,
	ongoingQuery: mocks.ongoingQuery
}));
vi.mock('#lib/server/profile-counts.js', () => ({ getProfileCounts: mocks.getProfileCounts }));
vi.mock('#lib/contrail/index.js', () => ({ getServerClient: () => ({}) }));

import {
	CONFIRMED_GROUPS_SCOPE,
	JOIN_REQUEST_SCOPE,
	YOUR_GROUPS_SCOPE
} from '#lib/groups/scopes.js';
import { GUEST_SCOPE } from '#lib/private-events/scopes.js';
import { GroupsError } from '@atmo-dev/groups';
import { load } from './+page.server';

const GROUP = 'did:plc:group';
const ALICE = 'did:plc:alice';
/** The group at its host, as this site checked it, and as a link was approved at. */
const PINNED = { did: GROUP, origin: 'https://host.example' };
const request = (query = '', did: string | null = null) =>
	({
		params: { actor: GROUP },
		locals: { did, session: did ? {} : null },
		url: new URL(`https://atmo.example/groups/${GROUP}${query}`),
		setHeaders: vi.fn()
	}) as unknown as Parameters<typeof load>[0];

beforeEach(() => {
	vi.resetAllMocks();
	Object.assign(env, { GROUP_HOST_URL: 'https://host.example' });
	Reflect.deleteProperty(env, 'SPACES_PDS_URL');
	mocks.groupView.mockResolvedValue({ did: GROUP, name: 'Knitters', description: null });
	mocks.listAuthoredEventsFromContrail.mockResolvedValue({ records: [] });
	mocks.ongoingQuery.mockResolvedValue({ events: [], total: 0, totalIsFloor: false });
	mocks.getProfileCounts.mockResolvedValue({ created: 0, rsvpd: 0 });
	mocks.pinnedGroup.mockResolvedValue(PINNED);
});

describe('a group page', () => {
	const NOTHING = {
		post: false,
		turnOnMembersOnly: false,
		membersOnly: false
	};
	const holder = (can: Partial<typeof NOTHING>) => {
		mocks.callerSession.mockResolvedValue({ did: ALICE, scope: 'atproto', handle: vi.fn() });
		mocks.groupView.mockResolvedValue({
			did: GROUP,
			name: 'Knitters',
			description: null,
			linked: { can: { ...NOTHING, ...can } }
		});
	};

	it('shows only its own notices, so a made-up ?link= is no notice at all', async () => {
		holder({ post: true });
		expect((await load(request('?link=linked', ALICE))).notice).toEqual(expect.any(String));
		for (const link of ['toString', 'constructor', '__proto__', 'nope']) {
			expect((await load(request(`?link=${link}`, ALICE))).notice).toBeNull();
		}
	});

	it('says it is linked only to the person who holds a working link', async () => {
		// Signed out, a person without a link, and one whose link no longer reads the group.
		expect((await load(request('?link=linked'))).notice).toBeNull();
		mocks.callerSession.mockResolvedValue({ did: ALICE, scope: 'atproto', handle: vi.fn() });
		mocks.groupView.mockResolvedValue({
			did: GROUP,
			name: 'Knitters',
			linked: null,
			hasLink: true
		});
		expect((await load(request('?link=linked', ALICE))).notice).toBeNull();
	});

	it('says the link is approved, to the person who holds it', async () => {
		holder({ post: true });
		expect((await load(request('?link=linked', ALICE))).notice).toBe(
			'Approved. You can now post its events here.'
		);
	});

	it('says why, and what to do, to someone whose link was just dropped for their role', async () => {
		mocks.callerSession.mockResolvedValue({ did: ALICE, scope: 'atproto', handle: vi.fn() });
		mocks.groupView.mockResolvedValue({
			did: GROUP,
			name: 'Knitters',
			linked: null,
			hasLink: false,
			roleRefused: true
		});
		const loaded = await load(request('', ALICE));
		expect(loaded.notice).toBe(
			"Your role in this group doesn't include posting events. An admin can change that at the group host; then try again here."
		);
		expect(loaded.noPosting).toBe(true);
	});

	it('says nothing changed, to someone without a link back from asking to post', async () => {
		mocks.callerSession.mockResolvedValue({ did: ALICE, scope: 'atproto', handle: vi.fn() });
		mocks.groupView.mockResolvedValue({ did: GROUP, name: 'Knitters', linked: null });
		expect((await load(request('?link=declined', ALICE))).notice).toBe(
			"Posting for this group wasn't approved at the group host, so nothing changed."
		);
		expect((await load(request('?link=unreachable', ALICE))).notice).toBe(
			"The group host couldn't be reached, so nothing changed. Try again shortly."
		);
		const noPosting = await load(request('?link=no-posting', ALICE));
		expect(noPosting.notice).toBe(
			"Your role in this group doesn't include posting events. An admin can change that at the group host; then try again here."
		);
		expect(noPosting.noPosting).toBe(true);
		expect((await load(request('?link=declined', ALICE))).noPosting).toBe(false);
		expect((await load(request('?link=declined'))).notice).toBeNull();
	});

	it('says nothing changed, to someone whose link no longer works back from a refusal', async () => {
		mocks.callerSession.mockResolvedValue({ did: ALICE, scope: 'atproto', handle: vi.fn() });
		mocks.groupView.mockResolvedValue({
			did: GROUP,
			name: 'Knitters',
			linked: null,
			hasLink: true
		});
		expect((await load(request('?link=not-approved', ALICE))).notice).toBe(
			"Posting for this group wasn't approved at the group host, so nothing changed."
		);
		expect((await load(request('?link=not-approved'))).notice).toBeNull();
	});

	it('says a link is as it was when the group host did not approve it again, or was down', async () => {
		holder({ post: true });
		expect((await load(request('?link=not-approved', ALICE))).notice).toBe(
			"Posting for this group wasn't approved again at the group host. What you had approved before is unchanged."
		);
		expect((await load(request('?link=unreachable', ALICE))).notice).toBe(
			"The group host couldn't be reached, so nothing changed. Try again shortly."
		);
	});

	it('says a link is as it was when asking to post was not approved, to someone who holds one', async () => {
		holder({ post: true });
		expect((await load(request('?link=declined', ALICE))).notice).toBe(
			"Posting for this group wasn't approved again at the group host. What you had approved before is unchanged."
		);
	});

	it("reads the group with the person's own session, and asks for what it lacks", async () => {
		const person = { did: ALICE, scope: 'atproto', handle: vi.fn() };
		mocks.callerSession.mockResolvedValue(person);
		mocks.groupView.mockResolvedValue({ did: GROUP, name: 'Knitters', askAccess: true });
		const page = await load(request('', ALICE));
		expect(mocks.groupView).toHaveBeenCalledWith(GROUP, ALICE, person);
		expect(page).toMatchObject({ you: ALICE, access: 'ask', spacesServer: null });
	});

	it('points someone whose server said no at the spaces server, when there is one', async () => {
		Object.assign(env, { SPACES_PDS_URL: 'https://spaces.example' });
		mocks.callerSession.mockResolvedValue({ did: ALICE, scope: 'atproto', handle: vi.fn() });
		mocks.groupView.mockResolvedValue({ did: GROUP, name: 'Knitters', askAccess: true });
		expect(await load(request(`?asked=${ALICE}`, ALICE))).toMatchObject({
			access: 'refused',
			spacesServer: { url: 'https://spaces.example/', host: 'spaces.example' }
		});
	});

	it('asks nothing of someone signed out, or who holds the permissions', async () => {
		expect((await load(request())).access).toBeNull();
		expect(mocks.groupView).toHaveBeenCalledWith(GROUP, null, null);
		mocks.callerSession.mockResolvedValue({ did: ALICE, scope: 'atproto', handle: vi.fn() });
		mocks.groupView.mockResolvedValue({ did: GROUP, name: 'Knitters', askAccess: false });
		expect((await load(request(`?asked=${ALICE}`, ALICE))).access).toBeNull();
	});

	it('has a join ask first of a sign-in granted before it listed their groups, not of one granted all', async () => {
		const granted = (scopes: readonly string[]) => ({
			did: ALICE,
			scope: ['atproto', ...scopes].join(' '),
			handle: vi.fn()
		});
		// The participate set as a person's PDS hands it back, expanded, with the rest joining asks.
		const before = [
			'space:org.atgrp.meta?authority=*&skey=self&action=read',
			'space:org.atgrp.members?authority=*&skey=self&collection=org.atgrp.confirmation',
			'rpc?lxm=org.atgrp.requestJoin&lxm=org.atgrp.cancelJoinRequest&lxm=org.atgrp.leaveGroup&aud=*',
			YOUR_GROUPS_SCOPE,
			JOIN_REQUEST_SCOPE,
			GUEST_SCOPE
		];
		mocks.groupView.mockResolvedValue({ did: GROUP, name: 'Knitters', askAccess: false });
		mocks.callerSession.mockResolvedValue(granted(before));
		expect(await load(request('', ALICE))).toMatchObject({ access: null, joinAsks: true });
		mocks.callerSession.mockResolvedValue(granted([...before, CONFIRMED_GROUPS_SCOPE]));
		expect((await load(request('', ALICE))).joinAsks).toBe(false);
	});
});

describe("a group page's public events", () => {
	const event = (rkey: string, startsAt: string, endsAt?: string) => ({
		uri: `at://${GROUP}/community.lexicon.calendar.event/${rkey}`,
		did: GROUP,
		rkey,
		name: rkey,
		startsAt,
		...(endsAt ? { endsAt } : {}),
		createdAt: '2020-01-01T00:00:00Z'
	});

	it("reads them as a person's profile does: under way, coming and past, a few of each", async () => {
		const coming = Array.from({ length: 7 }, (_, i) =>
			event(`c${i}`, `2099-01-0${i + 1}T00:00:00Z`)
		);
		const over = event('over', '2020-01-01T00:00:00Z', '2020-01-02T00:00:00Z');
		// Began before now and still running: under way, never past.
		const running = event('running', '2020-01-01T00:00:00Z', '2099-01-01T00:00:00Z');
		mocks.listAuthoredEventsFromContrail.mockImplementation(async (_client, params) => ({
			records: params.order === 'asc' ? coming : [running, over]
		}));
		mocks.ongoingQuery.mockResolvedValue({ events: [running], total: 1, totalIsFloor: false });
		mocks.getProfileCounts.mockResolvedValue({ created: 9, rsvpd: 0 });
		const page = await load(request());
		expect(mocks.listAuthoredEventsFromContrail).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ actor: GROUP, order: 'asc', limit: 7 })
		);
		expect(mocks.ongoingQuery).toHaveBeenCalledWith(expect.anything(), { actor: GROUP });
		expect(page).toMatchObject({
			ongoingEvents: [running],
			hasMoreUpcoming: true,
			pastEvents: [over],
			hasMorePast: false,
			eventsCreated: 9
		});
		expect(page.upcomingEvents.map((e) => e.rkey)).toEqual(['c0', 'c1', 'c2', 'c3', 'c4', 'c5']);
	});

	it('still shows the page when the events under way, or the count, could not be read', async () => {
		mocks.ongoingQuery.mockRejectedValue(new Error('down'));
		mocks.getProfileCounts.mockResolvedValue(undefined);
		expect(await load(request())).toMatchObject({ ongoingEvents: [], eventsCreated: null });
	});
});

describe("a group page's members-only events", () => {
	const SUPPER = { name: 'Supper', rkey: 'r1', startsAt: '2099-01-01T18:00:00.000Z' };
	const person = (scope: string) => ({ did: ALICE, scope, handle: vi.fn() });

	beforeEach(() => {
		mocks.listMembersOnlyEvents.mockResolvedValue({
			events: [SUPPER],
			cutOff: false,
			privacy: 'private'
		});
		mocks.readCalendarSpace.mockResolvedValue({ state: 'ready', posters: ['admin'] });
	});

	it('are listed for a member, read with their own access', async () => {
		const caller = person(`atproto ${GUEST_SCOPE}`);
		mocks.callerSession.mockResolvedValue(caller);
		mocks.groupView.mockResolvedValue({ did: GROUP, name: 'Knitters', member: true });
		const page = await load(request('', ALICE));
		expect(page.membersOnly).toEqual({
			events: [SUPPER],
			unread: false,
			stoppedAt: null,
			privacy: 'private'
		});
		expect(mocks.listMembersOnlyEvents).toHaveBeenCalledWith(caller, PINNED);
		expect(page).toMatchObject({ access: null, calendar: null });
	});

	it("are none for a member when the group's host is not one this site reads from", async () => {
		mocks.callerSession.mockResolvedValue(person(`atproto ${GUEST_SCOPE}`));
		mocks.groupView.mockResolvedValue({ did: GROUP, name: 'Knitters', member: true });
		mocks.pinnedGroup.mockResolvedValue(null);
		expect(await load(request('', ALICE))).toMatchObject({ membersOnly: null, access: null });
		expect(mocks.listMembersOnlyEvents).not.toHaveBeenCalled();
	});

	it('ask a member whose sign-in cannot open them, and read nothing', async () => {
		mocks.callerSession.mockResolvedValue(person('atproto'));
		mocks.groupView.mockResolvedValue({ did: GROUP, name: 'Knitters', member: true });
		const page = await load(request('', ALICE));
		expect(page).toMatchObject({ membersOnly: null, access: 'ask', accessForMembersOnly: true });
		expect(mocks.listMembersOnlyEvents).not.toHaveBeenCalled();
	});

	it('ask a member whose own server refuses what their sign-in grants, rather than hide them', async () => {
		mocks.callerSession.mockResolvedValue(person(`atproto ${GUEST_SCOPE}`));
		mocks.groupView.mockResolvedValue({ did: GROUP, name: 'Knitters', member: true });
		mocks.listMembersOnlyEvents.mockRejectedValue(
			new GroupsError('reauthorize', 'ScopeMissing', { reason: 'no-permission', status: 403 })
		);
		const page = await load(request('', ALICE));
		expect(page).toMatchObject({ membersOnly: null, access: 'ask', accessForMembersOnly: true });
		// The group host's refusal of them, which reads as none, is not theirs to allow.
		mocks.listMembersOnlyEvents.mockResolvedValue(null);
		expect(await load(request('', ALICE))).toMatchObject({ membersOnly: null, access: null });
	});

	it('leave the page the same for anyone outside the group, whether there are any or not', async () => {
		const outside = async (did: string | null, view: object) => {
			mocks.callerSession.mockResolvedValue(did ? person(`atproto ${GUEST_SCOPE}`) : null);
			mocks.groupView.mockResolvedValue({ did: GROUP, name: 'Knitters', ...view });
			return load(request('', did));
		};
		for (const [did, view] of [
			[null, {}],
			[ALICE, { member: false }],
			[ALICE, { member: null }],
			[ALICE, { member: false, linked: { can: { post: true } } }]
		] as const) {
			mocks.listMembersOnlyEvents.mockResolvedValue({ events: [SUPPER], cutOff: false });
			const some = await outside(did, view);
			mocks.listMembersOnlyEvents.mockResolvedValue(null);
			expect(await outside(did, view)).toEqual(some);
			expect(some).toMatchObject({ membersOnly: null, calendar: null });
		}
		expect(mocks.listMembersOnlyEvents).not.toHaveBeenCalled();
		expect(mocks.readCalendarSpace).not.toHaveBeenCalled();
	});

	it('are read as the group, with whether they are on, through a link that may post them', async () => {
		const writer = { did: GROUP, handle: vi.fn(), origin: PINNED.origin };
		mocks.requireGroupWriter.mockResolvedValue(writer);
		mocks.callerSession.mockResolvedValue(person('atproto'));
		mocks.groupView.mockResolvedValue({
			did: GROUP,
			name: 'Knitters',
			member: null,
			linked: { can: { turnOnMembersOnly: true, membersOnly: true } }
		});
		const page = await load(request('', ALICE));
		expect(page).toMatchObject({ membersOnly: { events: [SUPPER] }, calendar: 'ready' });
		expect(mocks.listMembersOnlyEvents).toHaveBeenCalledWith(writer, PINNED);
		expect(mocks.readCalendarSpace).toHaveBeenCalledWith(writer);
	});

	it('are read through their link for a member whose own roles may not read the calendar', async () => {
		const writer = { did: GROUP, handle: vi.fn(), origin: PINNED.origin };
		mocks.requireGroupWriter.mockResolvedValue(writer);
		const caller = person(`atproto ${GUEST_SCOPE}`);
		mocks.callerSession.mockResolvedValue(caller);
		mocks.groupView.mockResolvedValue({
			did: GROUP,
			name: 'Knitters',
			member: true,
			linked: { can: { membersOnly: true } }
		});
		mocks.listMembersOnlyEvents.mockImplementation(async (holder: unknown) =>
			holder === writer ? { events: [SUPPER], cutOff: false, privacy: 'private' } : null
		);
		const page = await load(request('', ALICE));
		expect(page).toMatchObject({ membersOnly: { events: [SUPPER], unread: false } });
		expect(mocks.listMembersOnlyEvents).toHaveBeenCalledWith(caller, PINNED);
		expect(mocks.listMembersOnlyEvents).toHaveBeenCalledWith(writer, PINNED);
	});

	it("keep what a member's own read said when the read through their link fails", async () => {
		vi.spyOn(console, 'info').mockImplementation(() => {});
		mocks.requireGroupWriter.mockRejectedValue(
			new GroupsError('reauthorize', 'ScopeMissing', { reason: 'no-permission', status: 403 })
		);
		mocks.callerSession.mockResolvedValue(person(`atproto ${GUEST_SCOPE}`));
		mocks.groupView.mockResolvedValue({
			did: GROUP,
			name: 'Knitters',
			member: true,
			linked: { can: { membersOnly: true } }
		});
		// Kept out of the calendar by the host: none, as for anyone it keeps out.
		mocks.listMembersOnlyEvents.mockResolvedValue(null);
		expect(await load(request('', ALICE))).toMatchObject({ membersOnly: null });
		// Their own server's refusal of their sign-in: theirs to allow.
		mocks.listMembersOnlyEvents.mockRejectedValue(
			new GroupsError('reauthorize', 'ScopeMissing', { reason: 'no-permission', status: 403 })
		);
		expect(await load(request('', ALICE))).toMatchObject({ membersOnly: null, access: 'ask' });
	});

	it("says whether they are on to a link that may turn them on, but can't read them yet", async () => {
		mocks.requireGroupWriter.mockResolvedValue({
			did: GROUP,
			handle: vi.fn(),
			origin: PINNED.origin
		});
		mocks.callerSession.mockResolvedValue(person('atproto'));
		mocks.readCalendarSpace.mockResolvedValue({ state: 'missing', posters: [] });
		mocks.groupView.mockResolvedValue({
			did: GROUP,
			name: 'Knitters',
			linked: { can: { turnOnMembersOnly: true, membersOnly: false } }
		});
		expect(await load(request('', ALICE))).toMatchObject({
			membersOnly: null,
			calendar: 'missing'
		});
	});

	it('say they could not be read, rather than that there are none', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.callerSession.mockResolvedValue(person(`atproto ${GUEST_SCOPE}`));
		mocks.groupView.mockResolvedValue({ did: GROUP, name: 'Knitters', member: true });
		mocks.listMembersOnlyEvents.mockRejectedValue(new Error('502'));
		expect((await load(request('', ALICE))).membersOnly).toEqual({
			events: [],
			unread: true,
			stoppedAt: null,
			privacy: 'unknown'
		});
	});

	it('say where the list stopped when it stopped at its limit', async () => {
		mocks.callerSession.mockResolvedValue(person(`atproto ${GUEST_SCOPE}`));
		mocks.groupView.mockResolvedValue({ did: GROUP, name: 'Knitters', member: true });
		mocks.listMembersOnlyEvents.mockResolvedValue({
			events: [SUPPER],
			cutOff: true,
			privacy: 'public'
		});
		expect((await load(request('', ALICE))).membersOnly).toEqual({
			events: [SUPPER],
			unread: false,
			stoppedAt: 500,
			privacy: 'public'
		});
	});
});

describe("a group page's calendar setup, for a link that turned it on but can't post yet", () => {
	const linkedFor = (can: object) => {
		mocks.requireGroupWriter.mockResolvedValue({
			did: GROUP,
			handle: vi.fn(),
			origin: PINNED.origin
		});
		mocks.callerSession.mockResolvedValue({ did: ALICE, scope: 'atproto', handle: vi.fn() });
		mocks.groupView.mockResolvedValue({
			did: GROUP,
			name: 'Knitters',
			linked: { can: { turnOnMembersOnly: true, membersOnly: false, ...can } }
		});
	};

	beforeEach(() => {
		mocks.readCalendarSpace.mockResolvedValue({ state: 'ready', posters: ['admin'] });
	});

	it('is ready, to approve once more, for a role the policy lets post', async () => {
		linkedFor({});
		mocks.readRolesAsPerson.mockResolvedValue(['member', 'admin']);
		expect((await load(request('', ALICE))).calendar).toBe('ready');
		// With their own sign-in, at the host the link was approved at.
		expect(mocks.readRolesAsPerson).toHaveBeenCalledWith(
			expect.objectContaining({ did: ALICE }),
			PINNED
		);
	});

	it("says the person's role can't post, rather than to approve again, for any other", async () => {
		linkedFor({});
		mocks.readRolesAsPerson.mockResolvedValue(['member', 'organizer']);
		expect((await load(request('', ALICE))).calendar).toBe('no-role');
	});

	it('stays ready when the roles could not be read', async () => {
		vi.spyOn(console, 'info').mockImplementation(() => {});
		linkedFor({});
		mocks.readRolesAsPerson.mockRejectedValue(new Error('502'));
		expect((await load(request('', ALICE))).calendar).toBe('ready');
		mocks.readRolesAsPerson.mockResolvedValue(null);
		expect((await load(request('', ALICE))).calendar).toBe('ready');
	});

	it('reads no roles for a link that already posts, or a calendar not ready', async () => {
		linkedFor({ membersOnly: true });
		expect((await load(request('', ALICE))).calendar).toBe('ready');
		linkedFor({});
		mocks.readCalendarSpace.mockResolvedValue({ state: 'unusable', posters: [] });
		expect((await load(request('', ALICE))).calendar).toBe('unusable');
		expect(mocks.readRolesAsPerson).not.toHaveBeenCalled();
	});

	it('says, back from the group host, whether members-only events are on now', async () => {
		mocks.readRolesAsPerson.mockResolvedValue(['admin']);
		const notice = async (link: string) => (await load(request(`?link=${link}`, ALICE))).notice;
		linkedFor({ membersOnly: true });
		expect(await notice('linked')).toBe('Done. Members-only events are on for Knitters.');
		expect((await load(request('?link=linked', ALICE))).noticeDone).toBe(true);
		// Approved for less than the calendar.
		linkedFor({});
		expect(await notice('linked')).toMatch(
			/^Approved, but .* members-only events aren't on yet\.$/
		);
		expect((await load(request('?link=linked', ALICE))).noticeDone).toBe(false);
		expect(await notice('not-approved')).toBe(
			"Members-only events aren't on yet: the group host wasn't approved."
		);
		expect(await notice('unreachable')).toMatch(/^Members-only events aren't on yet: .* reached/);
		// Not yet turned on: the link's own notice.
		mocks.readCalendarSpace.mockResolvedValue({ state: 'missing', posters: [] });
		expect(await notice('linked')).toMatch(
			/^Approved, but your role in this group doesn't include/
		);
	});
});

describe("a group page's calendar setup, for a member's link approved before it was turned on", () => {
	const linkedFor = (scope: string, member: boolean | null = true) => {
		mocks.callerSession.mockResolvedValue({ did: ALICE, scope, handle: vi.fn() });
		mocks.groupView.mockResolvedValue({
			did: GROUP,
			name: 'Knitters',
			member,
			linked: { can: { post: true, turnOnMembersOnly: false, membersOnly: false } }
		});
	};
	const member = `atproto ${GUEST_SCOPE}`;

	it('is ready, to approve once more, when their role may post to the calendar, as read with their own sign-in', async () => {
		linkedFor(member);
		mocks.membersOnlyOnApproval.mockResolvedValue('ready');
		expect((await load(request('', ALICE))).calendar).toBe('ready');
		expect(mocks.membersOnlyOnApproval).toHaveBeenCalledWith(
			expect.objectContaining({ did: ALICE }),
			PINNED
		);
		// Their link may not read it.
		expect(mocks.readCalendarSpace).not.toHaveBeenCalled();
	});

	it("says their role can't post, and keeps the link's own notice, for a role the calendar doesn't name", async () => {
		linkedFor(member);
		mocks.membersOnlyOnApproval.mockResolvedValue('no-role');
		expect((await load(request('', ALICE))).calendar).toBe('no-role');
		expect((await load(request('?link=linked', ALICE))).notice).toBe(
			'Approved. You can now post its events here.'
		);
	});

	it("is not asked of one who isn't a member or whose sign-in can't read it, and is nothing when unread", async () => {
		vi.spyOn(console, 'info').mockImplementation(() => {});
		linkedFor(member, null);
		expect((await load(request('', ALICE))).calendar).toBeNull();
		linkedFor('atproto');
		expect((await load(request('', ALICE))).calendar).toBeNull();
		expect(mocks.membersOnlyOnApproval).not.toHaveBeenCalled();
		linkedFor(member);
		mocks.membersOnlyOnApproval.mockRejectedValue(new Error('502'));
		expect((await load(request('', ALICE))).calendar).toBeNull();
		// Nor at a host this site does not ask.
		mocks.membersOnlyOnApproval.mockResolvedValue('ready');
		mocks.pinnedGroup.mockResolvedValue(null);
		expect((await load(request('', ALICE))).calendar).toBeNull();
	});
});
