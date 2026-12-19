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

const mocks = vi.hoisted(() => ({ networkFetch: vi.fn<typeof fetch>() }));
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

import { OwnEventRefused, putOwnMembersOnlyEvent, readOwnMembersOnlyEvent } from './member-event';

const ALICE = 'did:plc:alice';
const BOB = 'did:plc:bob';
const EVENT = 'community.lexicon.calendar.event';
const SCOPE = `atproto ${GUEST_SCOPE} ${MEMBER_EVENT_SCOPE}`;
let calendar: ReturnType<typeof fakeCalendar>;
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

	it("keeps the picture atmo.garden gave it, which this editor doesn't show", async () => {
		const picture = {
			role: 'header',
			content: { $type: 'blob', ref: { $link: ANSWER_CID }, mimeType: 'image/png', size: 1 }
		};
		const image = { name: 'Event Image', uri: 'https://garden.example/p.png' };
		const link = { name: 'Menu', uri: 'https://example.com/menu' };
		calendar.state.memberEvents.set(`${ALICE}/3lwalk`, {
			...event('Walk'),
			media: [picture],
			uris: [link, image]
		});
		await putOwnMembersOnlyEvent(person(), GROUP, {
			rkey: '3lwalk',
			// As the editor sends what it loaded, with a link changed and the image's own copy dropped
			// or put forward as a new one.
			record: {
				...event('Walk'),
				media: [{ ...picture, role: 'flyer' }],
				uris: [
					{ ...link, uri: 'https://example.com/new' },
					{ ...image, uri: 'https://x.test/y' }
				]
			}
		});
		expect(calendar.state.memberEvents.get(`${ALICE}/3lwalk`)).toMatchObject({
			media: [picture],
			uris: [{ ...link, uri: 'https://example.com/new' }, image]
		});
		// And none appears from nothing.
		calendar.state.memberEvents.set(`${ALICE}/3lwalk`, event('Walk'));
		await putOwnMembersOnlyEvent(person(), GROUP, {
			rkey: '3lwalk',
			record: { ...event('Walk'), media: [picture], uris: [image] }
		});
		const kept = calendar.state.memberEvents.get(`${ALICE}/3lwalk`)!;
		expect(kept).not.toHaveProperty('media');
		expect(kept).not.toHaveProperty('uris');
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

vi.mock('./projection', async (actual) => {
	const { projectedCalendar } = await import('./__fixtures__/projected-calendar');
	return {
		...(await actual<typeof import('./projection')>()),
		groupIndex: () => projectedCalendar(calendar.state)
	};
});
