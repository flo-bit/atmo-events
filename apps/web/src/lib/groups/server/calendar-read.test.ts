import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { recordCid } from '@atmo-dev/groups/space';
import { memoryKV } from './__fixtures__/kv';
import {
	ANSWER_CID,
	CALENDAR,
	event,
	fakeCalendar,
	GROUP,
	HOST,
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

import { personAt } from './host';
import {
	isUngranted,
	listMembersOnlyEvents,
	MEMBERS_ONLY_LIST_LIMIT,
	readMembersOnlyEvent,
	readOwnAnswers,
	upcoming
} from './calendar-read';

const BOB = 'did:plc:bob';
let calendar: ReturnType<typeof fakeCalendar>;
const bob = () => ({ did: BOB, scope: 'atproto', handle: calendar.personHandle(BOB) });
/** Bob's reader, at the group's host as pinned. */
const reader = () => personAt(bob()).reader(PINNED);
const asked = () => mocks.networkFetch.mock.calls.map(([input]) => new URL(String(input)));
/** Bob's newest answer to `r1`. */
const ownStatus = async () =>
	(await readOwnAnswers(reader(), GROUP, BOB, CALENDAR)).byEvent.get('r1')?.[0]?.status ?? null;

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

/** The network, answering `fail` for a request whose URL has `part`, else as the fake host. */
const failing = (part: string, fail: () => Response) =>
	mocks.networkFetch.mockImplementation(async (input, init) =>
		decodeURIComponent(String(input)).includes(part) ? fail() : calendar.fetch(input, init)
	);

describe("a group's members-only events", () => {
	it("are read through a link with the group's own session, and for a member at the group's host as pinned", async () => {
		calendar.state.readers.add('group');
		// A link's reads, through its session, at the host it was approved at.
		const asGroup = await listMembersOnlyEvents(calendar.writer(), PINNED);
		expect(asGroup).toMatchObject({ events: [{ rkey: 'r1' }], cutOff: false, privacy: 'private' });
		expect(mocks.networkFetch).not.toHaveBeenCalled();

		// A person's, at the origin the page pinned, whatever else the group's document says.
		const elsewhere = { ...PINNED, origin: 'https://other-host.example' };
		await listMembersOnlyEvents(bob(), elsewhere).catch(() => null);
		expect(new Set(asked().map((url) => url.origin))).toEqual(new Set([elsewhere.origin]));
		mocks.networkFetch.mockClear();
		expect((await listMembersOnlyEvents(bob(), PINNED))?.events).toHaveLength(1);
		expect(new Set(asked().map((url) => url.origin))).toEqual(new Set([HOST]));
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
			privacy: 'private'
		});
		expect(list?.events[0]).not.toHaveProperty('poster');
		expect(list?.events[0]).not.toHaveProperty('media');
		// The member's own PDS signs the delegation for the group's calendar space.
		expect(calendar.state.sent).toEqual([
			[BOB, 'com.atproto.space.getDelegationToken', { space: CALENDAR }]
		]);
	});

	it.each([
		[
			'anyone may read it',
			() => (calendar.state.policy = { ...READY_POLICY, publicRead: true }),
			'public'
		],
		// A policy of a kind this site does not read may let anyone read it.
		[
			'its policy is of a kind not read here',
			() => (calendar.state.policy = { $type: 'com.example.policy' }),
			'public'
		],
		[
			'its policy could not be read',
			() => failing('com.atproto.space.policy', () => new Response('', { status: 502 })),
			'unknown'
		]
	])('are listed, but not as members-only, once %s', async (_, given, privacy) => {
		vi.spyOn(console, 'info').mockImplementation(() => {});
		given();
		expect(await listMembersOnlyEvents(bob(), PINNED)).toMatchObject({
			events: [{ rkey: 'r1' }],
			privacy
		});
	});

	const refusal =
		(error: string, status = 400) =>
		() =>
			Response.json({ error }, { status });

	it.each([
		['the host keeps the reader out', () => calendar.state.readers.clear()],
		['there is no space', () => (calendar.state.policy = null)],
		['the group is deactivated', () => failing('authorizeSpaceSync', refusal('RepoDeactivated'))]
	])('are none, alike, when %s', async (_, given) => {
		given();
		expect(await listMembersOnlyEvents(bob(), PINNED)).toBeNull();
		expect(await readMembersOnlyEvent(reader(), GROUP, 'r1', CALENDAR)).toBeNull();
	});

	it.each([
		[
			"the reader's own server refuses what their sign-in grants",
			() =>
				calendar.state.refuse.set(
					'com.atproto.space.getDelegationToken',
					Response.json({ error: 'ScopeMissing' }, { status: 403 })
				),
			expect.toSatisfy(isUngranted)
		],
		[
			'an outage',
			() => failing('listRecords', () => new Response('', { status: 502 })),
			expect.anything()
		]
	])('throw, rather than read as none, for %s', async (_, given, thrown) => {
		given();
		await expect(listMembersOnlyEvents(bob(), PINNED)).rejects.toEqual(thrown);
	});

	it('are none, read, where a host says a repo there holds nothing as "not found"', async () => {
		failing('listRecords', refusal('RecordNotFound'));
		expect(await listMembersOnlyEvents(bob(), PINNED)).toEqual({
			events: [],
			cutOff: false,
			privacy: 'private'
		});
		expect(await ownStatus()).toBeNull();
	});

	it('say so when they stop at the limit with more to read, rather than stopping quietly', async () => {
		let page = 0;
		mocks.networkFetch.mockImplementation(async (input, init) => {
			if (!String(input).includes('listRecords')) return calendar.fetch(input, init);
			page++;
			const records = await Promise.all(
				Array.from({ length: 100 }, async (_, i) => {
					const value = event(`Event ${page}.${i}`);
					const rkey = `p${page}r${i}`;
					return {
						collection: 'community.lexicon.calendar.event',
						rkey,
						cid: await recordCid(value),
						value
					};
				})
			);
			return Response.json({ records, cursor: `after-${page}` });
		});
		const list = await listMembersOnlyEvents(bob(), PINNED);
		// The page past the limit says there are more.
		expect(page).toBe(MEMBERS_ONLY_LIST_LIMIT / 100 + 1);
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

describe("a member's own answers in the calendar", () => {
	const EVENT_URI = `${CALENDAR}/${GROUP}/community.lexicon.calendar.event/r1`;
	const answer = (
		status: string,
		createdAt: string,
		subject = { uri: EVENT_URI, cid: ANSWER_CID }
	) => ({
		$type: 'community.lexicon.calendar.rsvp',
		status: `community.lexicon.calendar.rsvp#${status}`,
		subject,
		createdAt
	});

	it.each([
		['the space record of this event', EVENT_URI, ANSWER_CID, 'going'],
		// The plain address under that key is the group's public event's, never this one's.
		[
			"the group's public event under its key",
			`at://${GROUP}/community.lexicon.calendar.event/r1`,
			ANSWER_CID,
			null
		],
		// Not a strong ref.
		['this event, with no well-formed CID', EVENT_URI, 'c', null],
		['another event', `${CALENDAR}/${GROUP}/community.lexicon.calendar.event/r2`, ANSWER_CID, null],
		[
			"the group's event under its key in another calendar",
			`${CALENDAR.replace(/self$/, 'other')}/${GROUP}/community.lexicon.calendar.event/r1`,
			ANSWER_CID,
			null
		],
		// Anyone in the writer set may write an event record there.
		[
			"a member's event under its key",
			`${CALENDAR}/${BOB}/community.lexicon.calendar.event/r1`,
			ANSWER_CID,
			null
		]
	])('answer this event only when they name it: %s', async (_, uri, cid, expected) => {
		calendar.state.rsvps.set(
			`${BOB}/r1`,
			answer('going', '2026-11-01T00:00:00.000Z', { uri, cid })
		);
		expect(await ownStatus()).toBe(expected);
	});

	it('count their newest answer, whatever its key, as atmo.garden writes them', async () => {
		// atmo.garden gives each answer a fresh key and takes a person's newest.
		calendar.state.rsvps.set(`${BOB}/3lgardenolder`, answer('going', '2026-11-01T00:00:00.000Z'));
		calendar.state.rsvps.set(
			`${BOB}/3lgardennewer`,
			answer('interested', '2026-11-02T00:00:00.000Z')
		);
		expect(await ownStatus()).toBe('interested');
		// The same time: the greater key.
		calendar.state.rsvps.set(`${BOB}/3lgardenzzz`, answer('notgoing', '2026-11-02T00:00:00.000Z'));
		expect(await ownStatus()).toBe('notgoing');
		// A status this site does not know is passed over.
		calendar.state.rsvps.set(`${BOB}/3lgardennewest`, answer('maybe', '2026-11-03T00:00:00.000Z'));
		expect(await ownStatus()).toBe('notgoing');
	});
});
