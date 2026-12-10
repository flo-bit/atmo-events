import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { policyJson } from '@atmo-dev/groups';
import {
	CALENDAR,
	event,
	fakeCalendar,
	GROUP,
	PINNED,
	READY_POLICY
} from './__fixtures__/group-calendar';
import { memoryKV } from './__fixtures__/kv';
import { forgetGroups } from './groups';
import { GUEST_SCOPE } from '#lib/private-events/scopes.js';

const mocks = vi.hoisted(() => ({ networkFetch: vi.fn<typeof fetch>() }));
vi.mock('#lib/atproto/network.js', () => ({
	atprotoNetwork: () => ({
		fetch: (input: RequestInfo | URL, init?: RequestInit) => mocks.networkFetch(input, init),
		isolated: false,
		assertUrl: () => {}
	})
}));
// Where each account's repo is, and the key its host's answers are checked with.
vi.mock('@svelte-atproto/oauth/network', async () => {
	const { didDocument, GROUP, HOST, MEMBER_PDS } = await import('./__fixtures__/group-calendar');
	return {
		createDidDocumentResolver: () => ({ resolve: async (did: string) => didDocument(did) }),
		createHandleResolver: () => ({ resolve: async () => null }),
		createActorResolver: () => ({
			resolve: async (did: string) => ({
				did,
				handle: 'handle.invalid',
				pds: did === GROUP ? HOST : MEMBER_PDS
			})
		})
	};
});

import { CALENDAR_POLICY } from './calendar-policy';
import {
	calendarOnApproval,
	calendarSpaceState,
	deleteMembersOnlyEvent,
	GroupEventRefused,
	membersOnlyOnApproval,
	putMembersOnlyEvent,
	readCalendarSpace,
	readMembersOnlyEventAsGroup,
	refuseMembersOnlyKey,
	turnOnMembersOnly
} from './group-events';

const EVENT = 'community.lexicon.calendar.event';
const CALENDAR_TYPE = 'community.lexicon.calendar.collection';
const AT = { createdAt: '2026-11-01T00:00:00.000Z' };
let calendar: ReturnType<typeof fakeCalendar>;
const writer = () => calendar.writer();
const nsids = () => calendar.state.sent.map(([, nsid]) => nsid);
const made = () => calendar.state.sent.filter(([, nsid]) => nsid.endsWith('createSpace'));
const policyChanges = () => calendar.state.sent.filter(([, nsid]) => nsid.endsWith('updateSpace'));
/** Why a call was refused, or undefined when it was not. */
const reasonOf = (run: Promise<unknown>) =>
	run.then(
		() => undefined,
		(e: { reason?: string }) => e.reason
	);

beforeEach(() => {
	vi.resetAllMocks();
	vi.spyOn(console, 'error').mockImplementation(() => {});
	forgetGroups();
	calendar = fakeCalendar();
	mocks.networkFetch.mockImplementation(calendar.fetch);
	Object.assign(env, { OAUTH_STATES: memoryKV() });
});

describe('turning members-only events on', () => {
	it("makes the group's one calendar space, private, with the policy the host needs", async () => {
		await turnOnMembersOnly(writer());
		expect(made()).toEqual([
			[
				'group',
				'com.atproto.space.createSpace',
				{ spaceType: CALENDAR_TYPE, skey: 'self', policy: policyJson(CALENDAR_POLICY) }
			]
		]);
		// It looked first.
		expect(nsids()[0]).toBe('com.atproto.space.getSpace');
		// The policy atmo.garden makes too.
		expect(CALENDAR_POLICY).toEqual({
			publicRead: false,
			unlisted: false,
			grants: [
				{
					role: 'admin',
					// An admin may hold no other role, as a group's creator holds only `admin`.
					read: true,
					write: true,
					permissions: [`space:${CALENDAR_TYPE}?collection=${EVENT}`]
				},
				// In its writer set, so members see each other's RSVPs.
				{ role: 'member', read: true, write: true, permissions: [] }
			]
		});
		expect(await calendarSpaceState(writer())).toBe('ready');
	});

	it("lets the roles that post the group's public events post its members-only ones, and no one else", async () => {
		calendar.state.roles.set('admin', { ...AT, permissions: ['repo:*'] });
		calendar.state.roles.set('member', { ...AT, default: true, permissions: [] });
		calendar.state.roles.set('event-writer', { ...AT, permissions: [`repo:${EVENT}`] });
		calendar.state.roles.set('steward', { ...AT, permissions: ['repo:*'] });
		// Not a role every member holds, whatever it may do.
		calendar.state.roles.set('people', { ...AT, default: true, permissions: [`repo:${EVENT}`] });
		// Not one that may only make events, nor one whose writes are only in spaces.
		calendar.state.roles.set('drafter', { ...AT, permissions: [`repo:${EVENT}?action=create`] });
		calendar.state.roles.set('labeller', {
			...AT,
			permissions: ['space:*?collection=*', 'space:*?collection=com.atproto.label.record']
		});
		await turnOnMembersOnly(writer());
		const [admin, member] = CALENDAR_POLICY.grants;
		// As admin's.
		const posts = { read: true, write: true, permissions: admin.permissions };
		const policy = {
			...CALENDAR_POLICY,
			grants: [admin, { role: 'event-writer', ...posts }, { role: 'steward', ...posts }, member]
		};
		expect(made()[0][2].policy).toEqual(policyJson(policy));
		await expect(readCalendarSpace(writer())).resolves.toMatchObject({
			state: 'ready',
			posters: ['admin', 'event-writer', 'steward']
		});
	});

	it("makes nothing in an outage reading the group's roles, and the space for admins alone when the link may not read them", async () => {
		calendar.state.roles.set('event-writer', { ...AT, permissions: [`repo:${EVENT}`] });
		const failingRoles = (status: number, error: string) => {
			const linked = writer();
			const handle: typeof linked.handle = async (pathname, init) =>
				pathname.includes('listRecords') && pathname.includes('org.atgrp.role')
					? Response.json({ error }, { status })
					: linked.handle(pathname, init);
			return { ...linked, handle };
		};
		// A calendar made now would leave the event-writer role out for good.
		expect(await reasonOf(turnOnMembersOnly(failingRoles(500, 'InternalServerError')))).toBe(
			'roles-unchecked'
		);
		expect(made()).toEqual([]);
		await turnOnMembersOnly(failingRoles(403, 'NotAuthorized'));
		expect(made()[0][2].policy).toEqual(policyJson(CALENDAR_POLICY));
	});

	// The calendar another app made first, atmo.garden or one like it, with a policy of its own.
	const OTHER_POLICY = {
		$type: 'org.atgrp.policy',
		publicRead: false,
		grants: [
			{
				role: 'admin',
				permissions: [`space:${CALENDAR_TYPE}?collection=${EVENT}&collection=com.example.wiki.page`]
			},
			{ role: 'member', read: true }
		]
	};

	it('uses a calendar another app made already, makes none, changes no policy, and posts there', async () => {
		// Members' own records reach every member, as in atmo.garden's.
		calendar.state.policy = {
			...OTHER_POLICY,
			grants: [OTHER_POLICY.grants[0], { role: 'member', read: true, write: true }]
		};
		await expect(turnOnMembersOnly(writer())).resolves.toMatchObject({
			state: 'ready',
			space: CALENDAR
		});
		expect(made()).toEqual([]);
		expect(policyChanges()).toEqual([]);
		await putMembersOnlyEvent(writer(), { rkey: 'r1', record: event('Supper') });
		expect(calendar.state.events.has('r1')).toBe(true);
	});

	const postsOnly = (permission: string) => ({
		...OTHER_POLICY,
		grants: [
			{ role: 'admin', permissions: [permission] },
			{ role: 'member', read: true }
		]
	});

	it.each([
		['anyone may read', { ...READY_POLICY, publicRead: true }, 'calendar-space-public'],
		[
			'its members may not read',
			{ ...READY_POLICY, grants: [{ ...READY_POLICY.grants[0], read: true }] },
			'calendar-space-unusable'
		],
		[
			'lets no role post, only read',
			postsOnly(`space:${CALENDAR_TYPE}?collection=${EVENT}&action=read`),
			'calendar-space-not-granted'
		],
		[
			'lets a role post only under another key',
			postsOnly(`space:${CALENDAR_TYPE}?skey=other&collection=${EVENT}`),
			'calendar-space-not-granted'
		]
	])(
		'refuses, making nothing and changing nothing, a calendar already there that %s',
		async (_, policy, reason) => {
			calendar.state.policy = policy;
			expect(await reasonOf(turnOnMembersOnly(writer()))).toBe(reason);
			expect(made()).toEqual([]);
			expect(policyChanges()).toEqual([]);
		}
	);

	it.each([
		[
			'anyone may read after all',
			Response.json({ space: CALENDAR, policy: { ...READY_POLICY, publicRead: true } }),
			'calendar-space-public'
		],
		['could not be checked after', new Response('', { status: 502 }), 'calendar-space-unchecked']
	])('refuses a calendar it made that %s', async (_, answer, reason) => {
		const linked = calendar.writer(async (pathname, init) =>
			calendar.state.policy && pathname.includes('getSpace')
				? answer.clone()
				: calendar.groupHandle(pathname, init)
		);
		expect(await reasonOf(turnOnMembersOnly(linked))).toBe(reason);
		expect(made()).toHaveLength(1);
	});

	it('throws any other refusal', async () => {
		calendar.state.refuse.set(
			'com.atproto.space.createSpace',
			Response.json({ error: 'NotAuthorized' }, { status: 403 })
		);
		await expect(turnOnMembersOnly(writer())).rejects.toMatchObject({ error: 'NotAuthorized' });
	});
});

describe("the calendar space's state", () => {
	const [ADMIN_GRANT] = READY_POLICY.grants;
	it.each([
		['missing', null],
		['ready', READY_POLICY],
		['readable', { ...READY_POLICY, publicRead: true }],
		['readable', { $type: 'com.atproto.memberspace.policy' }],
		['unusable', { ...READY_POLICY, grants: [{ role: 'member', read: true }] }],
		['unusable', { ...READY_POLICY, grants: [ADMIN_GRANT] }],
		// Each RSVP in it reaches every member, as in the calendar atmo makes.
		[
			'ready',
			{ ...READY_POLICY, grants: [ADMIN_GRANT, { role: 'member', read: true, write: true }] }
		],
		[
			'unusable',
			{
				...READY_POLICY,
				grants: [
					{ role: 'admin', permissions: [`space:${CALENDAR_TYPE}?collection=x`] },
					{ role: 'member', read: true }
				]
			}
		]
	])('is %s', async (expected, policy) => {
		calendar.state.policy = policy;
		expect(await calendarSpaceState(writer())).toBe(expected);
	});

	it("counts members as reading it by the group's default role, whatever it is named", async () => {
		const people = { ...READY_POLICY, grants: [ADMIN_GRANT, { role: 'people', read: true }] };
		calendar.state.policy = people;
		// Not while the group's roles say no role is everyone's.
		calendar.state.roles.set('people', AT);
		expect(await calendarSpaceState(writer())).toBe('unusable');
		calendar.state.roles.set('people', { ...AT, default: true });
		expect(await calendarSpaceState(writer())).toBe('ready');
		// Nor when the roles could not be read.
		calendar.state.membersSpaceReaders.clear();
		expect(await calendarSpaceState(writer())).toBe('unusable');
		// And never one anyone may read.
		calendar.state.membersSpaceReaders.add('group');
		calendar.state.policy = { ...people, publicRead: true };
		expect(await calendarSpaceState(writer())).toBe('readable');
	});

	it('names the roles its policy lets post events as the group', async () => {
		const permission = (actions: string) => `space:${CALENDAR_TYPE}?collection=${EVENT}&${actions}`;
		calendar.state.policy = {
			...READY_POLICY,
			grants: [
				...READY_POLICY.grants,
				{
					role: 'organizer',
					permissions: [permission('action=read&action=create&action=update&action=delete')]
				},
				{ role: 'helper', permissions: [permission('action=read')] }
			]
		};
		expect(await readCalendarSpace(writer())).toEqual({
			state: 'ready',
			posters: ['admin', 'organizer'],
			space: CALENDAR
		});
	});

	it('is unchecked in an outage, and throws a refused link, as a write would', async () => {
		calendar.state.refuse.set('com.atproto.space.getSpace', new Response('', { status: 502 }));
		expect(await calendarSpaceState(writer())).toBe('unchecked');
		calendar.state.refuse.set(
			'com.atproto.space.getSpace',
			Response.json({ error: 'ScopeMissing' }, { status: 403 })
		);
		await expect(calendarSpaceState(writer())).rejects.toMatchObject({ error: 'ScopeMissing' });
	});
});

describe('a link approved before members-only events were turned on', () => {
	const BOB = 'did:plc:bob';
	const bob = () => ({
		did: BOB,
		scope: `atproto ${GUEST_SCOPE}`,
		handle: calendar.personHandle(BOB)
	});
	const onApproval = () => membersOnlyOnApproval(bob(), PINNED);

	beforeEach(async () => {
		vi.spyOn(console, 'info').mockImplementation(() => {});
		const writes = { ...AT, permissions: [`repo:${EVENT}`] };
		calendar.state.roles.set('event-writer', writes);
		await turnOnMembersOnly(writer());
		// Made after they were turned on, so the calendar's policy does not name it.
		calendar.state.roles.set('late-writer', writes);
		calendar.state.readers.add(BOB);
		calendar.state.membersSpaceReaders.add(BOB);
	});

	it.each([
		[['member', 'event-writer'], 'ready'],
		[['member', 'late-writer'], 'no-role']
	])(
		"would post them once approved again, for roles %j: %s, as read with the person's own sign-in",
		async (roles, expected) => {
			calendar.state.memberships.set(BOB, roles);
			const before = calendar.state.sent.length;
			expect(await onApproval()).toBe(expected);
			expect(calendar.state.sent.slice(before).every(([who]) => who === BOB)).toBe(true);
		}
	);

	it("counts members by the group's default role, as setting the calendar up does, when it isn't `member`", async () => {
		const [admin] = READY_POLICY.grants;
		calendar.state.policy = {
			...READY_POLICY,
			grants: [admin, { ...admin, role: 'event-writer' }, { role: 'people', read: true }]
		};
		calendar.state.roles.set('people', { ...AT, default: true });
		calendar.state.memberships.set(BOB, ['people', 'event-writer']);
		expect(await readCalendarSpace(writer())).toMatchObject({ state: 'ready' });
		expect(await onApproval()).toBe('ready');
	});

	it('says neither when the calendar is not one for members-only events, or the roles are unread, and throws when it is unread', async () => {
		calendar.state.memberships.set(BOB, ['member', 'event-writer']);
		const ready = calendar.state.policy!;
		calendar.state.policy = { ...ready, publicRead: true };
		expect(await onApproval()).toBeNull();
		calendar.state.policy = ready;
		calendar.state.memberships.delete(BOB);
		expect(await onApproval()).toBeNull();
		calendar.state.memberships.set(BOB, ['member', 'event-writer']);
		calendar.state.membersSpaceReaders.delete(BOB);
		expect(await onApproval()).toBeNull();
		calendar.state.readers.delete(BOB);
		await expect(onApproval()).rejects.toThrow();
	});

	it("is asked for a page only with a sign-in that may read the calendar, and is null when it can't be read", async () => {
		calendar.state.memberships.set(BOB, ['member', 'event-writer']);
		expect(await calendarOnApproval(bob(), GROUP)).toBe('ready');
		const sent = calendar.state.sent.length;
		expect(await calendarOnApproval({ ...bob(), scope: 'atproto' }, GROUP)).toBeNull();
		expect(await calendarOnApproval(null, GROUP)).toBeNull();
		expect(calendar.state.sent).toHaveLength(sent);
		calendar.state.readers.delete(BOB);
		expect(await calendarOnApproval(bob(), GROUP)).toBeNull();
	});
});

describe('a members-only event', () => {
	const put = (rkey: string, record: Record<string, unknown>) =>
		reasonOf(putMembersOnlyEvent(writer(), { rkey, record }));

	beforeEach(() => {
		calendar.state.policy = READY_POLICY;
	});

	it('goes into the calendar space as the group, never its public repo', async () => {
		const saved = await putMembersOnlyEvent(writer(), { rkey: 'r1', record: event('Supper') });
		expect(saved).toEqual({ uri: `${CALENDAR}/${GROUP}/${EVENT}/r1`, cid: 'cid' });
		expect(calendar.state.publicRepo.size).toBe(0);
		expect(nsids()).not.toContain('com.atproto.repo.putRecord');
		expect(calendar.state.sent.at(-1)).toEqual([
			'group',
			'com.atproto.space.putRecord',
			{ repo: GROUP, space: CALENDAR, collection: EVENT, rkey: 'r1', record: event('Supper') }
		]);
	});

	it.each([
		['missing', null, 'no-calendar-space'],
		['readable', { ...READY_POLICY, publicRead: true }, 'calendar-space-readable'],
		['unusable', { ...READY_POLICY, grants: [READY_POLICY.grants[0]] }, 'calendar-space-unusable']
	])('is refused, unsent, when the space is %s', async (_, policy, reason) => {
		calendar.state.policy = policy;
		expect(await put('r1', event('Supper'))).toBe(reason);
		expect(nsids()).not.toContain('com.atproto.space.putRecord');
	});

	it('is refused, unsent, when it is no event, carries an image, which would be public, or is keyed `self`', async () => {
		expect(await put('r1', { name: 'No start or date' })).toBe('not-an-event');
		// A valid event, as the lexicon has it, with no start: no page would show it.
		const noStart: Record<string, unknown> = { ...event('Supper') };
		delete noStart.startsAt;
		expect(await put('r1', noStart)).toBe('not-an-event');
		const image = {
			role: 'thumbnail',
			content: {
				$type: 'blob',
				ref: { $link: 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku' },
				mimeType: 'image/png',
				size: 1
			}
		};
		expect(await put('r1', { ...event('Supper'), media: [image] })).toBe('has-image');
		// The key private events give the one event in a space of their own.
		expect(await put('self', event('Supper'))).toBe('reserved-key');
		expect(calendar.state.sent).toEqual([]);
	});

	it('does not copy a public event of the same key into the space', async () => {
		calendar.state.publicRepo.set('r1', event('Open day'));
		expect(await put('r1', event('Supper'))).toBe('moved');
		expect(calendar.state.events.size).toBe(0);
	});

	it('is deleted from the space, and read back as stored, with the group session alone', async () => {
		calendar.state.readers.add('group');
		calendar.state.events.set('r1', { ...event('Supper'), poster: 'kept' });
		expect((await readMembersOnlyEventAsGroup(writer(), 'r1'))?.value).toMatchObject({
			name: 'Supper',
			poster: 'kept'
		});
		await deleteMembersOnlyEvent(writer(), 'r1');
		expect(calendar.state.events.size).toBe(0);
		expect(nsids()).toEqual(['com.atproto.space.getRecord', 'com.atproto.space.deleteRecord']);
		expect(mocks.networkFetch).not.toHaveBeenCalled();
		calendar.state.readers.clear();
		expect(await readMembersOnlyEventAsGroup(writer(), 'r1')).toBeNull();
	});
});

describe('a public save over a members-only key', () => {
	beforeEach(() => {
		calendar.state.policy = READY_POLICY;
		calendar.state.readers.add('group');
		calendar.state.events.set('r1', event('Supper'));
	});

	it('is refused when the calendar space has an event under that key', async () => {
		expect(await reasonOf(refuseMembersOnlyKey(writer(), 'r1'))).toBe('members-only');
	});

	it.each([
		['a key the space does not have', () => calendar.state.events.clear()],
		['no space', () => (calendar.state.policy = null)],
		[
			// Approved before the calendar was made.
			'a link whose scope does not read the calendar',
			() =>
				(calendar.state.groupScope = calendar.state.groupScope
					.split(' ')
					.filter((s) => !s.startsWith(`space:${CALENDAR_TYPE}`))
					.join(' '))
		],
		// Its role's read taken away since.
		['a link the host keeps out', () => calendar.state.readers.clear()],
		[
			'any other refusal, which no clash can be',
			() =>
				calendar.state.refuse.set(
					'com.atproto.space.getRecord',
					Response.json({ error: 'InvalidRequest', message: 'x' }, { status: 400 })
				)
		]
	])('goes ahead with %s', async (_, given) => {
		given();
		await expect(refuseMembersOnlyKey(writer(), 'r1')).resolves.toBeUndefined();
	});

	it('is refused when the space could not be checked, and throws a refused link', async () => {
		calendar.state.refuse.set('com.atproto.space.getRecord', new Response('', { status: 502 }));
		expect(await reasonOf(refuseMembersOnlyKey(writer(), 'r1'))).toBe('key-unchecked');
		calendar.state.refuse.set(
			'com.atproto.space.getRecord',
			Response.json({ error: 'invalid_token' }, { status: 401 })
		);
		await expect(refuseMembersOnlyKey(writer(), 'r1')).rejects.not.toBeInstanceOf(
			GroupEventRefused
		);
	});
});
