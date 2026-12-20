// A member changing the event they posted in the group's calendar, as atmo.garden lets any member:
// their own record in their own repo there, written with their own session and never as the group.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { GUEST_SCOPE } from '#lib/private-events/scopes.js';
import { memoryKV } from './__fixtures__/kv';
import {
	ANSWER_CID,
	CALENDAR,
	event,
	fakeCalendar,
	GROUP,
	READY_POLICY
} from './__fixtures__/group-calendar';
import { MEMBER_EVENT_SCOPE } from '../scopes';
import { forgetGroups } from './groups';
import { indexFault, indexTold } from './__fixtures__/projected-calendar';

const mocks = vi.hoisted(() => ({
	networkFetch: vi.fn<typeof fetch>(),
	roles: vi.fn<() => Promise<string[] | null>>()
}));
vi.mock('#lib/atproto/network.js', () => ({
	atprotoNetwork: () => ({
		fetch: (input: RequestInfo | URL, init?: RequestInit) => mocks.networkFetch(input, init),
		isolated: false,
		assertUrl: () => {}
	})
}));
// Where each account's repo is, and the key its host's answers are checked with. The group is at
// its host, and everyone else at their PDS.
vi.mock('@svelte-atproto/oauth/network', async () => {
	const { didDocument, GROUP, HOST, MEMBER_PDS } = await import('./__fixtures__/group-calendar');
	const pds = (did: string) => (did === GROUP ? HOST : MEMBER_PDS);
	return {
		createDidDocumentResolver: () => ({ resolve: async (did: string) => didDocument(did) }),
		createHandleResolver: () => ({ resolve: async () => null }),
		createActorResolver: () => ({
			resolve: async (did: string) => ({ did, handle: 'handle.invalid', pds: pds(did) })
		})
	};
});

import {
	OwnEventRefused,
	postOwnMembersOnlyEvent,
	putOwnMembersOnlyEvent,
	readMemberPosting,
	readOwnMembersOnlyEvent
} from './member-event';

const ALICE = 'did:plc:alice';
const BOB = 'did:plc:bob';
const EVENT = 'community.lexicon.calendar.event';
const SCOPE = `atproto ${GUEST_SCOPE} ${MEMBER_EVENT_SCOPE}`;
let calendar: ReturnType<typeof fakeCalendar>;
const cover = {
	role: 'thumbnail',
	content: { $type: 'blob', ref: { $link: ANSWER_CID }, mimeType: 'image/png', size: 1 },
	aspect_ratio: { width: 1, height: 1 }
};
const person = (did = ALICE, scope = SCOPE) => ({
	did,
	scope,
	handle: calendar.personHandle(did)
});
const writes = () =>
	calendar.state.sent.filter(([, nsid]) =>
		['createRecord', 'putRecord', 'deleteRecord'].some((write) => nsid.endsWith(`.${write}`))
	);
const refusal = (run: Promise<unknown>) =>
	run.then(
		() => null,
		(e: OwnEventRefused) => e.reason
	);

beforeEach(() => {
	vi.resetAllMocks();
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'info').mockImplementation(() => {});
	indexFault.changed = null;
	forgetGroups();
	calendar = fakeCalendar();
	calendar.state.policy = READY_POLICY;
	calendar.state.events.set('g1', event('Group supper'));
	calendar.state.memberEvents.set(`${ALICE}/3lwalk`, event('Walk'));
	calendar.state.memberEvents.set(`${BOB}/3lbob`, event('Bob walk'));
	calendar.state.readers.add(ALICE);
	calendar.state.readers.add(BOB);
	mocks.networkFetch.mockImplementation(calendar.fetch);
	mocks.roles.mockResolvedValue(['member']);
	Object.assign(env, { OAUTH_STATES: memoryKV() });
});

describe("a member's own event in a group's calendar", () => {
	it('is read for them from their own repo there, as stored', async () => {
		expect(await readOwnMembersOnlyEvent(person(), GROUP, '3lwalk')).toMatchObject({
			rkey: '3lwalk',
			uri: `${CALENDAR}/${ALICE}/${EVENT}/3lwalk`,
			value: event('Walk')
		});
	});

	it('is read by no one else, from no one else, nor once the host keeps them out', async () => {
		// Bob's own key is not in Alice's repo, and Alice cannot name Bob's.
		expect(await readOwnMembersOnlyEvent(person(), GROUP, '3lbob')).toBeNull();
		expect(await readOwnMembersOnlyEvent(person(), GROUP, 'g1')).toBeNull();
		expect(await readOwnMembersOnlyEvent(person(), GROUP, 'gone')).toBeNull();
		calendar.state.readers.delete(ALICE);
		expect(await readOwnMembersOnlyEvent(person(), GROUP, '3lwalk')).toBeNull();
		calendar.state.readers.add(ALICE);
		// A repo the calendar's authority does not list as a writer is not theirs to edit there.
		calendar.state.offWriters.add(ALICE);
		expect(await readOwnMembersOnlyEvent(person(), GROUP, '3lwalk')).toBeNull();
	});

	it('is saved over, under the same key in the same space, with their own session, never as the group', async () => {
		const record = { ...event('Walk on the fell', '2099-02-02T10:00:00.000Z'), $type: EVENT };
		const saved = await putOwnMembersOnlyEvent(person(), GROUP, { rkey: '3lwalk', record });
		expect(saved.uri).toBe(`${CALENDAR}/${ALICE}/${EVENT}/3lwalk`);
		expect(writes()).toEqual([
			[
				ALICE,
				'com.atproto.space.putRecord',
				{ space: CALENDAR, repo: ALICE, collection: EVENT, rkey: '3lwalk', record }
			]
		]);
		expect(calendar.state.memberEvents.get(`${ALICE}/3lwalk`)).toEqual(record);
		// Nothing of anyone else's changed, and the group wrote nothing.
		expect(calendar.state.memberEvents.get(`${BOB}/3lbob`)).toEqual(event('Bob walk'));
		expect(calendar.state.events.get('g1')).toEqual(event('Group supper'));
		expect(calendar.state.publicRepo.size).toBe(0);
		expect(calendar.state.sent.some(([who]) => who === 'group')).toBe(false);
	});

	it('tells the index whose write it was, with their own delegation to read it back by', async () => {
		indexTold.length = 0;
		await putOwnMembersOnlyEvent(person(), GROUP, {
			rkey: '3lwalk',
			record: event('Walk on the fell')
		});
		expect(indexTold).toEqual([
			{ group: GROUP, space: CALENDAR, repo: ALICE, delegation: expect.any(Function) }
		]);
	});

	const other = {
		...cover,
		content: {
			...cover.content,
			ref: { $link: 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku' }
		}
	};

	it('saves the pictures the editor sends, as a change to the cover is', async () => {
		calendar.state.memberEvents.set(`${ALICE}/3lwalk`, { ...event('Walk'), media: [cover] });
		await putOwnMembersOnlyEvent(person(), GROUP, {
			rkey: '3lwalk',
			record: { ...event('Walk'), media: [{ ...cover, content: { ...cover.content, size: 2 } }] }
		});
		expect(calendar.state.memberEvents.get(`${ALICE}/3lwalk`)).toMatchObject({
			media: [{ content: { size: 2 } }]
		});
		// And a cover taken away is gone, not put back.
		await putOwnMembersOnlyEvent(person(), GROUP, { rkey: '3lwalk', record: event('Walk') });
		expect(calendar.state.memberEvents.get(`${ALICE}/3lwalk`)).not.toHaveProperty('media');
	});

	it('lets media the record already holds stay as it is, but takes no other that atmo would not serve', async () => {
		// A valid image as the lexicon has it, in a type atmo never shows, as another app may write it.
		const vector = {
			...cover,
			role: 'flyer',
			content: { ...cover.content, mimeType: 'image/svg+xml' }
		};
		calendar.state.memberEvents.set(`${ALICE}/3lwalk`, {
			...event('Walk'),
			media: [cover, vector]
		});
		const put = (media: unknown) =>
			refusal(
				putOwnMembersOnlyEvent(person(), GROUP, {
					rkey: '3lwalk',
					record: { ...event('Walk'), media } as Record<string, unknown>
				})
			);
		expect(await put([cover, vector])).toBeNull();
		expect(await put([other, vector])).toBeNull();
		expect(await put([cover, { ...vector, role: 'banner' }])).toBe('not-a-picture');
		expect(await put([cover, { ...vector, alt: 'a different one' }])).toBe('not-a-picture');
		expect(await put('not a list')).toBe('not-an-event');
		expect(await put([{ role: 'video' }])).toBe('not-an-event');
	});

	it("keeps the links to pictures atmo.garden gave it, which this editor doesn't show", async () => {
		const image = { name: 'Event Image', uri: 'https://garden.example/p.png' };
		const link = { name: 'Menu', uri: 'https://example.com/menu' };
		calendar.state.memberEvents.set(`${ALICE}/3lwalk`, { ...event('Walk'), uris: [link, image] });
		await putOwnMembersOnlyEvent(person(), GROUP, {
			rkey: '3lwalk',
			// As the editor sends what it loaded, with a link changed and the image's own copy dropped
			// or put forward as a new one.
			record: {
				...event('Walk'),
				uris: [
					{ ...link, uri: 'https://example.com/new' },
					{ ...image, uri: 'https://x.test/y' }
				]
			}
		});
		expect(calendar.state.memberEvents.get(`${ALICE}/3lwalk`)).toMatchObject({
			uris: [{ ...link, uri: 'https://example.com/new' }, image]
		});
		// And none appears from nothing.
		calendar.state.memberEvents.set(`${ALICE}/3lwalk`, event('Walk'));
		await putOwnMembersOnlyEvent(person(), GROUP, {
			rkey: '3lwalk',
			record: { ...event('Walk'), uris: [image] }
		});
		expect(calendar.state.memberEvents.get(`${ALICE}/3lwalk`)).not.toHaveProperty('uris');
	});

	it('is refused, unsent, without the permission, for an event not theirs or not there, or one with no start', async () => {
		const put = (rkey: string, record: Record<string, unknown>, who = person()) =>
			refusal(putOwnMembersOnlyEvent(who, GROUP, { rkey, record }));
		expect(await put('3lwalk', event('x'), person(ALICE, `atproto ${GUEST_SCOPE}`))).toBe(
			'no-grant'
		);
		// Only their own record is read, so another member's event, or the group's, is "not there".
		expect(await put('3lbob', event('x'))).toBe('no-event');
		expect(await put('g1', event('x'))).toBe('no-event');
		expect(await put('gone', event('x'))).toBe('no-event');
		const noStart: Record<string, unknown> = { ...event('x') };
		delete noStart.startsAt;
		expect(await put('3lwalk', noStart)).toBe('not-an-event');
		calendar.state.readers.delete(ALICE);
		expect(await put('3lwalk', event('x'))).toBe('no-event');
		expect(writes()).toEqual([]);
	});

	it('is refused, unsent, once the calendar is not for members alone, or that cannot be told', async () => {
		const put = () =>
			refusal(putOwnMembersOnlyEvent(person(), GROUP, { rkey: '3lwalk', record: event('x') }));
		calendar.state.policy = { ...READY_POLICY, publicRead: true };
		expect(await put()).toBe('not-private');
		calendar.state.policy = READY_POLICY;
		mocks.networkFetch.mockImplementation((input, init) =>
			decodeURIComponent(String(input)).includes('collection=com.atproto.space.policy')
				? Promise.resolve(new Response('', { status: 502 }))
				: calendar.fetch(input, init)
		);
		expect(await put()).toBe('unchecked');
		expect(writes()).toEqual([]);
	});

	it('says try again for an outage, allow again for a lost permission, and refused for a refusal', async () => {
		const failing = async (res: Response) => {
			calendar.state.refuse.set('com.atproto.space.putRecord', res);
			return refusal(
				putOwnMembersOnlyEvent(person(), GROUP, { rkey: '3lwalk', record: event('x') })
			);
		};
		expect(await failing(new Response('', { status: 502 }))).toBe('unchecked');
		expect(await failing(Response.json({ error: 'ScopeMissing' }, { status: 403 }))).toBe(
			'no-grant'
		);
		expect(await failing(Response.json({ error: 'InvalidRequest' }, { status: 400 }))).toBe(
			'refused'
		);
		expect(calendar.state.memberEvents.get(`${ALICE}/3lwalk`)).toEqual(event('Walk'));
	});
});

/** The calendar's policy as atmo.garden makes it: members read and write there. */
const MEMBERS_WRITE_POLICY = {
	...READY_POLICY,
	grants: [READY_POLICY.grants[0], { role: 'member', read: true, write: true }]
};

describe("a member posting an event of their own in a group's calendar", () => {
	beforeEach(() => {
		calendar.state.policy = MEMBERS_WRITE_POLICY;
	});

	it('is written into their own repo in the calendar space with their own session, never as the group', async () => {
		const record = event('Dawn swim', '2099-03-03T06:00:00.000Z');
		const saved = await postOwnMembersOnlyEvent(person(), GROUP, { rkey: '3lnew', record });
		expect(saved.uri).toBe(`${CALENDAR}/${ALICE}/${EVENT}/3lnew`);
		expect(writes()).toEqual([
			[
				ALICE,
				'com.atproto.space.putRecord',
				{ space: CALENDAR, repo: ALICE, collection: EVENT, rkey: '3lnew', record }
			]
		]);
		expect(calendar.state.memberEvents.get(`${ALICE}/3lnew`)).toEqual(record);
		// Nothing of anyone else's changed, nothing was public, and the group wrote nothing.
		expect(calendar.state.memberEvents.get(`${BOB}/3lbob`)).toEqual(event('Bob walk'));
		expect(calendar.state.events.get('g1')).toEqual(event('Group supper'));
		expect(calendar.state.publicRepo.size).toBe(0);
		expect(calendar.state.sent.some(([who]) => who === 'group')).toBe(false);
	});

	it('is the same event a read of their own repo then returns, as a page would show it', async () => {
		await postOwnMembersOnlyEvent(person(), GROUP, { rkey: '3lnew', record: event('Dawn swim') });
		expect(await readOwnMembersOnlyEvent(person(), GROUP, '3lnew')).toMatchObject({
			rkey: '3lnew',
			value: event('Dawn swim')
		});
	});

	it('tells the index whose write it was, with their own delegation to read it back by', async () => {
		indexTold.length = 0;
		await postOwnMembersOnlyEvent(person(), GROUP, { rkey: '3lnew', record: event('Dawn swim') });
		expect(indexTold).toEqual([
			{ group: GROUP, space: CALENDAR, repo: ALICE, delegation: expect.any(Function) }
		]);
	});

	it('is taken whether or not the index hears of it', async () => {
		indexFault.changed = new Error('index down');
		await expect(
			postOwnMembersOnlyEvent(person(), GROUP, { rkey: '3lnew', record: event('Dawn swim') })
		).resolves.toMatchObject({ uri: `${CALENDAR}/${ALICE}/${EVENT}/3lnew` });
		expect(calendar.state.memberEvents.has(`${ALICE}/3lnew`)).toBe(true);
	});

	it('writes over only their own record when the same key is sent again, as a retry does', async () => {
		await postOwnMembersOnlyEvent(person(), GROUP, { rkey: '3lnew', record: event('Dawn swim') });
		await postOwnMembersOnlyEvent(person(), GROUP, { rkey: '3lnew', record: event('Dawn swim') });
		expect(calendar.state.memberEvents.get(`${ALICE}/3lnew`)).toEqual(event('Dawn swim'));
		// Another member's event under the same key is a different record.
		calendar.state.memberEvents.set(`${BOB}/3lnew`, event('Bob swim'));
		await postOwnMembersOnlyEvent(person(), GROUP, { rkey: '3lnew', record: event('Dawn swim') });
		expect(calendar.state.memberEvents.get(`${BOB}/3lnew`)).toEqual(event('Bob swim'));
	});

	it('is refused, unsent, without the permission, with no start, under the reserved key, or with a picture atmo would not serve', async () => {
		const post = (record: Record<string, unknown>, who = person(), rkey = '3lnew') =>
			refusal(postOwnMembersOnlyEvent(who, GROUP, { rkey, record }));
		expect(await post(event('x'), person(ALICE, `atproto ${GUEST_SCOPE}`))).toBe('no-grant');
		const noStart: Record<string, unknown> = { ...event('x') };
		delete noStart.startsAt;
		expect(await post(noStart)).toBe('not-an-event');
		expect(await post(event('x'), person(), 'self')).toBe('not-an-event');
		// Media that is no picture atmo would serve, in the way an event cites one.
		expect(await post({ ...event('x'), media: [{ role: 'header' }] })).toBe('not-an-event');
		expect(await post({ ...event('x'), media: 'one' })).toBe('not-an-event');
		expect(
			await post({
				...event('x'),
				media: [{ ...cover, content: { ...cover.content, mimeType: 'image/svg+xml' } }]
			})
		).toBe('not-a-picture');
		expect(writes()).toEqual([]);
	});

	it('is written with the picture it cites, in their own repo, never a public one', async () => {
		const record = { ...event('Dawn swim'), media: [cover] };
		await postOwnMembersOnlyEvent(person(), GROUP, { rkey: '3lnew', record });
		expect(calendar.state.memberEvents.get(`${ALICE}/3lnew`)).toMatchObject({ media: [cover] });
		expect(calendar.state.publicRepo.size).toBe(0);
	});

	it('is refused, unsent, once the calendar is not for members alone, is not there, or cannot be told', async () => {
		const post = () =>
			refusal(postOwnMembersOnlyEvent(person(), GROUP, { rkey: '3lnew', record: event('x') }));
		calendar.state.policy = { ...MEMBERS_WRITE_POLICY, publicRead: true };
		expect(await post()).toBe('not-private');
		calendar.state.policy = MEMBERS_WRITE_POLICY;
		mocks.networkFetch.mockImplementation((input, init) =>
			decodeURIComponent(String(input)).includes('collection=com.atproto.space.policy')
				? Promise.resolve(new Response('', { status: 502 }))
				: calendar.fetch(input, init)
		);
		expect(await post()).toBe('unchecked');
		mocks.networkFetch.mockImplementation(calendar.fetch);
		// Kept out by the host, as someone who is no member is: not open to them, so not worth a retry.
		calendar.state.readers.delete(ALICE);
		expect(await post()).toBe('no-calendar');
		calendar.state.readers.add(ALICE);
		// No policy published there: not turned on.
		calendar.state.policy = null;
		expect(await post()).toBe('no-calendar');
		expect(writes()).toEqual([]);
	});

	it('is refused, unsent, once no role of theirs may write there, though they still read and their server would take it', async () => {
		const post = () =>
			refusal(postOwnMembersOnlyEvent(person(), GROUP, { rkey: '3lnew', record: event('x') }));
		// Their role lost its write: they still read the calendar, hold the permission, and their own
		// server takes any record, but the host would leave them out as a writer.
		mocks.roles.mockResolvedValue(['guest']);
		expect(await readOwnMembersOnlyEvent(person(), GROUP, '3lwalk')).toMatchObject({
			rkey: '3lwalk'
		});
		expect(await post()).toBe('no-write');
		// The role kept, but the calendar's policy no longer lets members write.
		mocks.roles.mockResolvedValue(['member']);
		calendar.state.policy = READY_POLICY;
		expect(await post()).toBe('no-write');
		// Their roles unread: not taken as a yes.
		calendar.state.policy = MEMBERS_WRITE_POLICY;
		mocks.roles.mockRejectedValue(new Error('index down'));
		expect(await post()).toBe('unchecked');
		mocks.roles.mockResolvedValue(null);
		expect(await post()).toBe('no-calendar');
		expect(writes()).toEqual([]);
		expect(calendar.state.memberEvents.has(`${ALICE}/3lnew`)).toBe(false);
	});

	it('reads the policy and their roles at once, and writes only once both are in', async () => {
		calendar.state.policy = MEMBERS_WRITE_POLICY;
		let answerRoles: (roles: string[]) => void = () => {};
		mocks.roles.mockImplementation(() => new Promise((resolve) => (answerRoles = resolve)));
		let policyAsked = false;
		let policyDone = false;
		mocks.networkFetch.mockImplementation(async (input, init) => {
			const isPolicy = decodeURIComponent(String(input)).includes(
				'collection=com.atproto.space.policy'
			);
			if (isPolicy) {
				policyAsked = true;
				// Their roles were asked for before the policy was in.
				expect(mocks.roles).toHaveBeenCalledOnce();
			}
			const res = await calendar.fetch(input, init);
			if (isPolicy) policyDone = true;
			return res;
		});
		const posting = postOwnMembersOnlyEvent(person(), GROUP, { rkey: '3lnew', record: event('x') });
		await vi.waitFor(() => expect(policyDone).toBe(true));
		expect(policyAsked).toBe(true);
		// The policy is in, their roles are not: nothing written yet.
		expect(writes()).toEqual([]);
		answerRoles(['member']);
		await posting;
		expect(calendar.state.memberEvents.has(`${ALICE}/3lnew`)).toBe(true);
	});

	it('takes the policy before their roles, as one after the other would', async () => {
		const post = () =>
			refusal(postOwnMembersOnlyEvent(person(), GROUP, { rkey: '3lnew', record: event('x') }));
		// Roles unread, but the calendar is public: that is the answer, as before.
		mocks.roles.mockRejectedValue(new Error('index down'));
		calendar.state.policy = { ...MEMBERS_WRITE_POLICY, publicRead: true };
		expect(await post()).toBe('not-private');
		calendar.state.policy = null;
		expect(await post()).toBe('no-calendar');
		expect(writes()).toEqual([]);
	});

	it('says allow again for a lost permission and try again for an outage, as an edit does', async () => {
		const failing = async (res: Response) => {
			calendar.state.refuse.set('com.atproto.space.putRecord', res);
			return refusal(
				postOwnMembersOnlyEvent(person(), GROUP, { rkey: '3lnew', record: event('x') })
			);
		};
		expect(await failing(new Response('', { status: 502 }))).toBe('unchecked');
		expect(await failing(Response.json({ error: 'ScopeMissing' }, { status: 403 }))).toBe(
			'no-grant'
		);
		expect(await failing(Response.json({ error: 'InvalidRequest' }, { status: 400 }))).toBe(
			'refused'
		);
		expect(calendar.state.memberEvents.has(`${ALICE}/3lnew`)).toBe(false);
	});
});

describe('whether a member may post an event of their own now', () => {
	it('is ready for a member whose role writes in a calendar for members alone', async () => {
		calendar.state.policy = MEMBERS_WRITE_POLICY;
		expect(await readMemberPosting(person(), GROUP)).toBe('ready');
	});

	it('is no-write when no role of theirs is a writer there', async () => {
		// READY_POLICY lets members read only, as a calendar made before members could write.
		expect(await readMemberPosting(person(), GROUP)).toBe('no-write');
		calendar.state.policy = MEMBERS_WRITE_POLICY;
		mocks.roles.mockResolvedValue(['guest']);
		expect(await readMemberPosting(person(), GROUP)).toBe('no-write');
		mocks.roles.mockResolvedValue(['admin', 'member']);
		expect(await readMemberPosting(person(), GROUP)).toBe('ready');
	});

	it('is not-private for a calendar anyone can read', async () => {
		calendar.state.policy = { ...MEMBERS_WRITE_POLICY, publicRead: true };
		expect(await readMemberPosting(person(), GROUP)).toBe('not-private');
	});

	it('is unavailable with no calendar, when kept out, with no roles, or on an outage', async () => {
		calendar.state.policy = MEMBERS_WRITE_POLICY;
		mocks.roles.mockResolvedValue(null);
		expect(await readMemberPosting(person(), GROUP)).toBe('unavailable');
		mocks.roles.mockRejectedValue(new Error('index down'));
		expect(await readMemberPosting(person(), GROUP)).toBe('unavailable');
		mocks.roles.mockResolvedValue(['member']);
		calendar.state.readers.delete(ALICE);
		expect(await readMemberPosting(person(), GROUP)).toBe('unavailable');
		calendar.state.readers.add(ALICE);
		calendar.state.policy = null;
		expect(await readMemberPosting(person(), GROUP)).toBe('unavailable');
	});
});

// Their roles, as the index holds them; this file has no membership records to read them from.
vi.mock('./person', async (actual) => ({
	...(await actual<typeof import('./person')>()),
	readRolesAsPerson: () => mocks.roles()
}));

vi.mock('./projection', async (actual) => {
	const { projectedCalendar } = await import('./__fixtures__/projected-calendar');
	return {
		...(await actual<typeof import('./projection')>()),
		groupIndex: () => projectedCalendar(calendar.state)
	};
});
