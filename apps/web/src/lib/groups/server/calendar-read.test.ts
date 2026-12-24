import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';

import { createSpaceRepo } from '@atmo-dev/groups/space';
import { memoryKV } from './__fixtures__/kv';
import {
	ANSWER_CID,
	CALENDAR,
	event,
	fakeCalendar,
	GROUP,
	PINNED,
	READY_POLICY
} from './__fixtures__/group-calendar';
import { forgetGroups } from './groups';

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
	const { didDocument } = await import('./__fixtures__/group-calendar');
	return {
		createDidDocumentResolver: () => ({ resolve: async (did: string) => didDocument(did) }),
		createHandleResolver: () => ({ resolve: async () => null })
	};
});

import {
	indexedEvent,
	indexedAnswers,
	listMembersOnlyEvents,
	MEMBERS_ONLY_LIST_LIMIT,
	upcoming
} from './calendar-read';

const BOB = 'did:plc:bob';
const ALICE = 'did:plc:alice';
const EVENT = 'community.lexicon.calendar.event';
let calendar: ReturnType<typeof fakeCalendar>;
/** An event a member posts in the calendar as atmo.garden posts it: in their own repo there. */
const posts = (did: string, rkey: string, value: Record<string, unknown>) =>
	createSpaceRepo({ did, handle: calendar.personHandle(did) }).put(CALENDAR, EVENT, rkey, value);
const bob = () => ({ did: BOB, scope: 'atproto', handle: calendar.personHandle(BOB) });
beforeEach(() => {
	vi.resetAllMocks();
	forgetGroups();
	calendar = fakeCalendar();
	calendar.state.policy = READY_POLICY;
	calendar.state.events.set('r1', event('Supper'));
	calendar.state.readers.add(BOB);
	mocks.networkFetch.mockImplementation(calendar.fetch);
	Object.assign(env, { OAUTH_STATES: memoryKV() });
});
describe("a group's members-only events", () => {
	it('rejects records from another calendar even with a matching author, key and RSVP subject', () => {
		const other = CALENDAR.replace(/self$/, 'other');
		const row = {
			did: BOB,
			rkey: 'r1',
			timeUs: 0,
			cid: ANSWER_CID,
			value: event('Supper'),
			uri: `${other}/${BOB}/${EVENT}/r1`
		};
		expect(indexedEvent(GROUP, row)).toBeNull();
		const rsvp = 'community.lexicon.calendar.rsvp';
		const answer = {
			...row,
			uri: `${other}/${BOB}/${rsvp}/r1`,
			value: {
				status: `${rsvp}#going`,
				subject: { uri: `${CALENDAR}/${BOB}/${EVENT}/r1`, cid: ANSWER_CID }
			}
		};
		expect(indexedAnswers(CALENDAR, [answer], GROUP).size).toBe(0);
		expect(
			indexedAnswers(CALENDAR, [{ ...answer, uri: answer.uri.replace(other, CALENDAR) }], GROUP)
				.size
		).toBe(1);
	});

	it("are read through a link with the group's own session, and for a member at the group's host as pinned", async () => {
		calendar.state.readers.add('group');
		// A link's reads, through its session, at the host it was approved at.
		const asGroup = await listMembersOnlyEvents(calendar.writer(), PINNED);
		expect(asGroup).toMatchObject({ events: [{ rkey: 'r1' }], cutOff: false, privacy: 'private' });
		expect(mocks.networkFetch).not.toHaveBeenCalled();

		expect((await listMembersOnlyEvents(bob(), PINNED))?.events).toHaveLength(1);
		expect(mocks.networkFetch).not.toHaveBeenCalled();
	});
	it('says whether a member may still read the list, for the page to ask before it shows it', async () => {
		const list = await listMembersOnlyEvents(bob(), PINNED);
		expect(await list?.still?.()).toBe(true);
		// Removed since the list was read.
		calendar.state.readers.clear();
		expect(await list?.still?.()).toBe(false);
	});
	it('keeps nonmembers out without requesting a live listing', async () => {
		calendar.state.readers.clear();
		expect(await listMembersOnlyEvents(bob(), PINNED)).toBeNull();
		expect(mocks.networkFetch).not.toHaveBeenCalled();
	});
	it('are listed for someone the host lets read the space, with no picture of any kind', async () => {
		calendar.state.events.set('r1', {
			...event('Supper'),
			poster: 'https://elsewhere.example/p.png',
			media: [{ image: 'x' }],
			uris: [{ uri: 'https://elsewhere.example/i.png', name: 'Event Image' }]
		});
		const list = await listMembersOnlyEvents(bob(), PINNED);
		expect(list).toEqual({
			events: [
				expect.objectContaining({
					name: 'Supper',
					rkey: 'r1',
					did: GROUP,
					uri: `${CALENDAR}/${GROUP}/community.lexicon.calendar.event/r1`,
					uris: []
				})
			],
			cutOff: false,
			membersPartial: false,
			privacy: 'private',
			still: expect.any(Function)
		});
		expect(list?.events[0]).not.toHaveProperty('poster');
		expect(list?.events[0]).not.toHaveProperty('media');
	});
	it("lists a member's read with the pictures an event cites that atmo serves, and no other picture", async () => {
		const picture = {
			role: 'thumbnail',
			content: { $type: 'blob', ref: { $link: ANSWER_CID }, mimeType: 'image/png', size: 1 }
		};
		const vector = {
			role: 'flyer',
			content: { $type: 'blob', ref: { $link: ANSWER_CID }, mimeType: 'image/svg+xml', size: 1 }
		};
		calendar.state.events.set('r1', {
			...event('Supper'),
			poster: 'https://elsewhere.example/p.png',
			media: [picture, vector],
			uris: [{ uri: 'https://elsewhere.example/i.png', name: 'Event Image' }]
		});
		const list = await listMembersOnlyEvents(bob(), PINNED);
		expect(list?.events[0]).toMatchObject({ media: [picture], uris: [] });
		expect(list?.events[0]).not.toHaveProperty('poster');
		// Through a link, which the picture route does not serve, there is none to show.
		calendar.state.readers.add('group');
		const asGroup = await listMembersOnlyEvents(calendar.writer(), PINNED);
		expect(asGroup?.events[0]).not.toHaveProperty('media');
	});
	it('reports a truncated snapshot', async () => {
		for (let i = 0; i < MEMBERS_ONLY_LIST_LIMIT; i++)
			calendar.state.events.set('r' + (i + 2), event('Test'));
		const list = await listMembersOnlyEvents(bob(), PINNED);
		expect(list?.events).toHaveLength(MEMBERS_ONLY_LIST_LIMIT);
		expect(list?.cutOff).toBe(true);
	});
	it("skip all in the shared calendar that is not a valid event of the group's", async () => {
		// What another app writes there besides events, and events it wrote wrong.
		calendar.state.others.set('page1', {
			collection: 'com.example.wiki.page',
			value: { $type: 'com.example.wiki.page', title: 'Minutes', startsAt: '2099-01-01T00:00:00Z' }
		});
		calendar.state.events.set('w2', {
			$type: 'community.lexicon.calendar.event',
			name: 'No start'
		});
		calendar.state.events.set('w3', { ...event('Bad start'), startsAt: 7 });
		calendar.state.events.set('w4', { ...event('Bad mode'), mode: { not: 'a string' } });
		calendar.state.events.set('w5', {
			...event('Not a record type'),
			$type: 'com.example.wiki.page'
		});
		const list = await listMembersOnlyEvents(bob(), PINNED);
		expect(list?.events.map((e) => e.rkey)).toEqual(['r1']);
	});

	it('include those members posted in their own repos there, each by its author, and only valid events', async () => {
		await posts(ALICE, '3lpicnic', event('Picnic'));
		await posts(ALICE, '3lnostart', { $type: EVENT, name: 'No start' });
		const list = await listMembersOnlyEvents(bob(), PINNED);
		expect(list?.events.map((e) => [e.did, e.rkey, e.uri])).toEqual([
			[GROUP, 'r1', `${CALENDAR}/${GROUP}/${EVENT}/r1`],
			[ALICE, '3lpicnic', `${CALENDAR}/${ALICE}/${EVENT}/3lpicnic`]
		]);
		expect(list?.membersPartial).toBe(false);
		// Through a link, as the group: its own alone, and the list says others may be missing.
		calendar.state.readers.add('group');
		mocks.networkFetch.mockClear();
		expect(await listMembersOnlyEvents(calendar.writer(), PINNED)).toMatchObject({
			events: [{ did: GROUP, rkey: 'r1' }],
			membersPartial: true
		});
	});
	it('keep only those not over yet, soonest first', () => {
		const at = (rkey: string, startsAt: string, endsAt?: string) =>
			({ rkey, startsAt, endsAt }) as never;
		const now = Date.parse('2026-06-01T00:00:00Z');
		expect(
			upcoming(
				[
					at('late', '2026-09-01T00:00:00Z'),
					at('past', '2026-01-01T00:00:00Z'),
					at('ended', '2026-05-01T00:00:00Z', '2026-05-02T00:00:00Z'),
					at('soon', '2026-07-01T00:00:00Z'),
					at('ongoing', '2026-05-01T00:00:00Z', '2026-06-02T00:00:00Z')
				],
				now
			).map((e: { rkey: string }) => e.rkey)
		).toEqual(['ongoing', 'soon', 'late']);
	});
});

vi.mock('./projection', async (actual) => {
	const { projectedCalendar } = await import('./__fixtures__/projected-calendar');
	return {
		...(await actual<typeof import('./projection')>()),
		groupIndex: () => projectedCalendar(calendar.state)
	};
});
