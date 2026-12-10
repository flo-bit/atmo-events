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
	readOwnRsvp,
	upcoming
} from './calendar-read';

const BOB = 'did:plc:bob';
let calendar: ReturnType<typeof fakeCalendar>;
const bob = () => ({ did: BOB, scope: 'atproto', handle: calendar.personHandle(BOB) });
/** Bob's reader, at the group's host as pinned. */
const reader = () => personAt(bob()).reader(PINNED);
const asked = () => mocks.networkFetch.mock.calls.map(([input]) => new URL(String(input)));

beforeEach(() => {
	vi.resetAllMocks();
	forgetGroups();
	calendar = fakeCalendar();
	calendar.state.policy = READY_POLICY;
	mocks.networkFetch.mockImplementation(calendar.fetch);
	Object.assign(env, { OAUTH_STATES: memoryKV() });
});

describe("a group's members-only events", () => {
	it("are read through a link with the group's own session, and for a member at the group's host as pinned", async () => {
		calendar.state.readers.add(BOB);
		calendar.state.readers.add('group');
		calendar.state.events.set('r1', event('Supper'));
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
		calendar.state.readers.add(BOB);
		calendar.state.events.set('r1', {
			...event('Supper'),
			poster: 'https://elsewhere.example/p.png',
			media: [{ image: 'x' }],
			uris: [{ uri: 'https://elsewhere.example/i.png', name: 'Event Image' }]
		});
		calendar.state.events.set('r2', { name: 'Not an event' });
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

	it('say their calendar is no longer for members alone once anyone may read it, as read now', async () => {
		calendar.state.readers.add(BOB);
		calendar.state.events.set('r1', event('Supper'));
		calendar.state.policy = { ...READY_POLICY, publicRead: true };
		expect((await listMembersOnlyEvents(bob(), PINNED))?.privacy).toBe('public');
		// A policy of a kind this site does not read may let anyone read it.
		calendar.state.policy = { $type: 'com.example.policy' };
		expect((await listMembersOnlyEvents(bob(), PINNED))?.privacy).toBe('public');
	});

	it("are listed, but not as members-only, when their calendar's policy could not be read", async () => {
		vi.spyOn(console, 'info').mockImplementation(() => {});
		calendar.state.readers.add(BOB);
		calendar.state.events.set('r1', event('Supper'));
		mocks.networkFetch.mockImplementation(async (input, init) =>
			String(input).includes('com.atproto.space.policy')
				? new Response('', { status: 502 })
				: calendar.fetch(input, init)
		);
		const list = await listMembersOnlyEvents(bob(), PINNED);
		expect(list?.events).toHaveLength(1);
		expect(list?.privacy).toBe('unknown');
	});

	it('are null for someone the host keeps out, and while there is no space, alike', async () => {
		calendar.state.events.set('r1', event('Supper'));
		expect(await listMembersOnlyEvents(bob(), PINNED)).toBeNull();
		calendar.state.readers.add(BOB);
		calendar.state.policy = null;
		expect(await listMembersOnlyEvents(bob(), PINNED)).toBeNull();
	});

	it('say so when they stop at the limit with more to read, rather than stopping quietly', async () => {
		calendar.state.readers.add(BOB);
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
		expect(MEMBERS_ONLY_LIST_LIMIT).toBe(500);
	});

	it.each(['RepoDeactivated', 'RepoTakendown'])(
		'are none, not an outage, once the host answers that the group is %s',
		async (gone) => {
			calendar.state.events.set('r1', event('Supper'));
			calendar.state.readers.add(BOB);
			mocks.networkFetch.mockImplementation(async (input, init) =>
				String(input).includes('authorizeSpaceSync')
					? Response.json({ error: gone }, { status: 400 })
					: calendar.fetch(input, init)
			);
			expect(await listMembersOnlyEvents(bob(), PINNED)).toBeNull();
			expect(await readMembersOnlyEvent(reader(), GROUP, 'r1', CALENDAR)).toBeNull();
		}
	);

	it("throw a refusal by the reader's own server of what their sign-in grants, rather than read as none", async () => {
		calendar.state.events.set('r1', event('Supper'));
		calendar.state.readers.add(BOB);
		const refuse = () =>
			calendar.state.refuse.set(
				'com.atproto.space.getDelegationToken',
				Response.json({ error: 'ScopeMissing' }, { status: 403 })
			);
		const ungranted = expect.toSatisfy(isUngranted);
		refuse();
		await expect(listMembersOnlyEvents(bob(), PINNED)).rejects.toEqual(ungranted);
		refuse();
		await expect(readMembersOnlyEvent(reader(), GROUP, 'r1', CALENDAR)).rejects.toEqual(ungranted);
	});

	it('throw in an outage, rather than read as none', async () => {
		calendar.state.readers.add(BOB);
		mocks.networkFetch.mockImplementation(async (input, init) =>
			String(input).includes('listRecords')
				? new Response('', { status: 502 })
				: calendar.fetch(input, init)
		);
		await expect(listMembersOnlyEvents(bob(), PINNED)).rejects.toThrow();
	});

	it('are read one at a time, and null for one not there and a reader kept out alike', async () => {
		calendar.state.events.set('r1', event('Supper'));
		calendar.state.readers.add(BOB);
		expect(await readMembersOnlyEvent(reader(), GROUP, 'r1', CALENDAR)).toMatchObject({
			name: 'Supper'
		});
		expect(await readMembersOnlyEvent(reader(), GROUP, 'nope', CALENDAR)).toBeNull();
		calendar.state.readers.clear();
		expect(await readMembersOnlyEvent(reader(), GROUP, 'r1', CALENDAR)).toBeNull();
	});

	it("read a member's own RSVP only when it answers this event", async () => {
		calendar.state.readers.add(BOB);
		const rsvp = (uri: string) => ({
			$type: 'community.lexicon.calendar.rsvp',
			status: 'community.lexicon.calendar.rsvp#going',
			subject: { uri, cid: ANSWER_CID },
			createdAt: '2026-11-01T00:00:00.000Z'
		});
		calendar.state.rsvps.set(
			`${BOB}/r1`,
			rsvp(`${CALENDAR}/${GROUP}/community.lexicon.calendar.event/r1`)
		);
		expect(await readOwnRsvp(reader(), GROUP, BOB, 'r1', CALENDAR)).toBe('going');
		// The plain address under that key is the group's public event's, never this one's.
		calendar.state.rsvps.set(
			`${BOB}/r1`,
			rsvp(`at://${GROUP}/community.lexicon.calendar.event/r1`)
		);
		expect(await readOwnRsvp(reader(), GROUP, BOB, 'r1', CALENDAR)).toBeNull();
		// Not a strong ref: a subject with no well-formed CID is no answer.
		calendar.state.rsvps.set(`${BOB}/r1`, {
			...rsvp(`${CALENDAR}/${GROUP}/community.lexicon.calendar.event/r1`),
			subject: { uri: `${CALENDAR}/${GROUP}/community.lexicon.calendar.event/r1`, cid: 'c' }
		});
		expect(await readOwnRsvp(reader(), GROUP, BOB, 'r1', CALENDAR)).toBeNull();
		// Another event's, or another group's.
		calendar.state.rsvps.set(
			`${BOB}/r1`,
			rsvp(`${CALENDAR}/${GROUP}/community.lexicon.calendar.event/r2`)
		);
		expect(await readOwnRsvp(reader(), GROUP, BOB, 'r1', CALENDAR)).toBeNull();
		calendar.state.rsvps.set(
			`${BOB}/r1`,
			rsvp('at://did:plc:othergroup/community.lexicon.calendar.event/r1')
		);
		expect(await readOwnRsvp(reader(), GROUP, BOB, 'r1', CALENDAR)).toBeNull();
	});

	it("read a member's newest answer to the event, whatever its key, as atmo.garden writes them", async () => {
		calendar.state.readers.add(BOB);
		const answer = (status: string, createdAt: string) => ({
			$type: 'community.lexicon.calendar.rsvp',
			status: `community.lexicon.calendar.rsvp#${status}`,
			subject: { uri: `${CALENDAR}/${GROUP}/community.lexicon.calendar.event/r1`, cid: ANSWER_CID },
			createdAt
		});
		// atmo.garden gives each answer a fresh key and takes a person's newest.
		calendar.state.rsvps.set(`${BOB}/3lgardenolder`, answer('going', '2026-11-01T00:00:00.000Z'));
		calendar.state.rsvps.set(
			`${BOB}/3lgardennewer`,
			answer('interested', '2026-11-02T00:00:00.000Z')
		);
		expect(await readOwnRsvp(reader(), GROUP, BOB, 'r1', CALENDAR)).toBe('interested');
		// The same time: the greater key.
		calendar.state.rsvps.set(`${BOB}/3lgardenzzz`, answer('notgoing', '2026-11-02T00:00:00.000Z'));
		expect(await readOwnRsvp(reader(), GROUP, BOB, 'r1', CALENDAR)).toBe('notgoing');
		// A status this site does not know is passed over.
		calendar.state.rsvps.set(`${BOB}/3lgardennewest`, answer('maybe', '2026-11-03T00:00:00.000Z'));
		expect(await readOwnRsvp(reader(), GROUP, BOB, 'r1', CALENDAR)).toBe('notgoing');
	});

	it("skip all in the shared calendar that is not a valid event of the group's", async () => {
		calendar.state.readers.add(BOB);
		calendar.state.events.set('w1', event('Supper'));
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
		expect(list?.events.map((e) => [e.rkey, e.uri])).toEqual([
			['w1', `${CALENDAR}/${GROUP}/community.lexicon.calendar.event/w1`]
		]);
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
