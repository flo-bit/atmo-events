import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { isGroupsError } from '@atmo-dev/groups';
import { createSpaceRepo, recordCid } from '@atmo-dev/groups/space';
import { memoryKV } from './__fixtures__/kv';
import {
	ANSWER_CID,
	CALENDAR,
	event,
	fakeCalendar,
	GROUP,
	HOST,
	LISTING_SCOPE,
	MEMBER_PDS,
	PINNED,
	READY_POLICY
} from './__fixtures__/group-calendar';
import { forgetGroups, groups } from './groups';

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
	isNoListing,
	isUngranted,
	listCalendar,
	listMembersOnlyEvents,
	MEMBER_CALENDARS_LIMIT,
	MEMBERS_ONLY_LIST_LIMIT,
	readMembersOnlyEvent,
	readOwnAnswers,
	upcoming
} from './calendar-read';

const BOB = 'did:plc:bob';
const ALICE = 'did:plc:alice';
const CAROL = 'did:plc:carol';
const EVENT = 'community.lexicon.calendar.event';
let calendar: ReturnType<typeof fakeCalendar>;
/** An event a member posts in the calendar as atmo.garden posts it: in their own repo there. */
const posts = (did: string, rkey: string, value: Record<string, unknown>) =>
	createSpaceRepo({ did, handle: calendar.personHandle(did) }).put(CALENDAR, EVENT, rkey, value);
/** The member repos the list asked for their events. */
const memberLists = () =>
	asked()
		.filter((url) => url.origin === MEMBER_PDS && url.pathname.endsWith('listRecords'))
		.map((url) => url.searchParams.get('repo'));
const bob = () => ({ did: BOB, scope: 'atproto', handle: calendar.personHandle(BOB) });
/** Bob's reader, at the group's host as pinned. */
const reader = () => groups().person(bob()).reader(PINNED);
const asked = () => mocks.networkFetch.mock.calls.map(([input]) => new URL(String(input)));
/** Bob's newest answer to the group's `r1`, or to `author`'s. */
const ownStatus = async (author = GROUP) =>
	(await readOwnAnswers(reader(), BOB, CALENDAR)).byEventUri.get(
		`${CALENDAR}/${author}/community.lexicon.calendar.event/r1`
	)?.[0]?.status ?? null;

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
			membersPartial: false,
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
			membersPartial: false,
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
		expect(memberLists()).toEqual([]);
	});

	it("read at most a few writers' repos, the reader's own first, and say others may be missing", async () => {
		// Writers the authority lists before Bob, each holding nothing of the kind.
		calendar.state.moreWriters = Array.from(
			{ length: MEMBER_CALENDARS_LIMIT + 2 },
			(_, i) => `did:plc:writer${i}`
		);
		await posts(BOB, '3lmine', event('Mine'));
		const list = await listMembersOnlyEvents(bob(), PINNED);
		expect(list?.events.map((e) => e.rkey)).toEqual(['r1', '3lmine']);
		expect(list?.membersPartial).toBe(true);
		expect(memberLists()).toHaveLength(MEMBER_CALENDARS_LIMIT);
		expect(memberLists()[0]).toBe(BOB);
	});

	it.each([
		["a member's repo", `repo=${ALICE}`],
		['the list of writers', 'listWriters']
	])(
		'show what was read, and say others may be missing, when %s could not be read',
		async (_, part) => {
			vi.spyOn(console, 'info').mockImplementation(() => {});
			await posts(ALICE, '3lpicnic', event('Picnic'));
			await posts(CAROL, '3lquiz', event('Quiz'));
			failing(part, () => new Response('', { status: 502 }));
			const list = await listMembersOnlyEvents(bob(), PINNED);
			expect(list?.membersPartial).toBe(true);
			expect(list?.events.map((e) => e.rkey)).toEqual(
				part === 'listWriters' ? ['r1'] : ['r1', '3lquiz']
			);
		}
	);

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

	it("count an answer to a member's event for that event alone", async () => {
		const theirs = `${CALENDAR}/${ALICE}/${EVENT}/r1`;
		calendar.state.rsvps.set(
			`${BOB}/3lgarden`,
			answer('going', '2026-11-01T00:00:00.000Z', { uri: theirs, cid: ANSWER_CID })
		);
		expect(await ownStatus(ALICE)).toBe('going');
		expect(await ownStatus()).toBeNull();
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

describe("a group's calendar, read in one listing at its host", () => {
	const LISTING = 'org.atgrp.internal.listSpaceRecords';
	/** Bob, with a sign-in that holds the host's listing. */
	const lister = () => ({ ...bob(), scope: LISTING_SCOPE });
	/** The listing's pages asked for, as `[limit, cursor]`. */
	const pages = () =>
		asked()
			.filter((url) => url.pathname.endsWith(LISTING))
			.map((url) => [url.searchParams.get('limit'), url.searchParams.get('cursor')]);
	/** What reading each repo asks instead: the authority's writers, and a repo's records. */
	const repoReads = () =>
		asked().filter((url) => /listWriters$|listRecords$/.test(url.pathname) && !isPolicy(url));
	const isPolicy = (url: URL) => url.searchParams.get('collection') === 'com.atproto.space.policy';
	const many = (count: number) => {
		calendar.state.events.clear();
		for (let i = 0; i < count; i++) calendar.state.events.set(`e${i}`, event(`Event ${i}`));
	};

	it("gives a member the group's events and every member's in one read, however many wrote there", async () => {
		// More writers than a read of each repo would ask.
		const writers = Array.from(
			{ length: MEMBER_CALENDARS_LIMIT + 3 },
			(_, i) => `did:plc:writer${i}`
		);
		for (const did of writers) await posts(did, '3lwalk', event(`Walk by ${did}`));
		await posts(ALICE, '3lnostart', { $type: EVENT, name: 'No start' });
		calendar.state.events.set('w3', { ...event('Bad start'), startsAt: 7 });
		mocks.networkFetch.mockClear();
		const list = await listMembersOnlyEvents(lister(), PINNED);
		expect(list).toMatchObject({ cutOff: false, membersPartial: false, privacy: 'private' });
		// Only valid events, each by its author and at its own address.
		expect(list?.events.map((e) => [e.did, e.rkey, e.uri]).sort()).toEqual(
			[
				[GROUP, 'r1', `${CALENDAR}/${GROUP}/${EVENT}/r1`],
				...writers.map((did) => [did, '3lwalk', `${CALENDAR}/${did}/${EVENT}/3lwalk`])
			].sort()
		);
		expect(pages()).toEqual([['100', null]]);
		// No list of writers, and no member's repo: the listing and the policy, at the host alone.
		expect(repoReads()).toEqual([]);
		expect(new Set(asked().map((url) => url.origin))).toEqual(new Set([HOST]));
		// Their own server vouched for that one method, at that host.
		expect(calendar.state.sent).toContainEqual([
			BOB,
			'com.atproto.server.getServiceAuth',
			expect.objectContaining({ aud: 'did:web:host.example#atgrp', lxm: LISTING })
		]);
	});

	it('leaves out a repo the calendar no longer lets write, and no picture of any kind', async () => {
		await posts(ALICE, '3lpicnic', {
			...event('Picnic'),
			poster: 'https://elsewhere.example/p.png'
		});
		await posts(CAROL, '3lquiz', event('Quiz'));
		calendar.state.offWriters.add(CAROL);
		const list = await listMembersOnlyEvents(lister(), PINNED);
		expect(list?.events.map((e) => e.rkey).sort()).toEqual(['3lpicnic', 'r1']);
		expect(list?.events.find((e) => e.did === ALICE)).not.toHaveProperty('poster');
	});

	it.each([
		['someone who is not a member', () => calendar.state.readers.clear()],
		[
			// The host would hand them a credential, and its listing still says no.
			'a member whose role the calendar gives no read',
			() => calendar.state.memberships.set(BOB, ['helper'])
		],
		[
			// The listing would answer them by their role; the host refuses them a credential.
			'a member the host gives no credential for the calendar',
			() => {
				calendar.state.memberships.set(BOB, ['member']);
				calendar.state.readers.delete(BOB);
			}
		],
		['a calendar that is not there', () => (calendar.state.policy = null)]
	])('is none for %s, and no repo is read instead', async (_, given) => {
		vi.spyOn(console, 'info').mockImplementation(() => {});
		await posts(ALICE, '3lpicnic', event('Picnic'));
		given();
		mocks.networkFetch.mockClear();
		expect(await listMembersOnlyEvents(lister(), PINNED)).toBeNull();
		// The host answered: that is the answer.
		expect(pages()).toHaveLength(1);
		expect(repoReads()).toEqual([]);
	});

	it("throws, as reading each repo does, when the reader's own server refuses what their sign-in grants", async () => {
		calendar.state.refuse.set(
			'com.atproto.space.getDelegationToken',
			Response.json({ error: 'ScopeMissing' }, { status: 403 })
		);
		await expect(listMembersOnlyEvents(lister(), PINNED)).rejects.toSatisfy(isUngranted);
	});

	it('lists them, though not as members-only, when only the policy could not be read', async () => {
		vi.spyOn(console, 'info').mockImplementation(() => {});
		failing('com.atproto.space.policy', () => new Response('', { status: 502 }));
		expect(await listMembersOnlyEvents(lister(), PINNED)).toMatchObject({
			events: [{ rkey: 'r1' }],
			privacy: 'unknown'
		});
	});

	it.each([
		['an outage', () => new Response('', { status: 502 })],
		[
			'a host that does not know the caller',
			() => Response.json({ error: 'AuthMissing' }, { status: 401 })
		],
		[
			'a parameter the host does not take',
			() => Response.json({ error: 'InvalidRequest' }, { status: 400 })
		]
	])('throws for %s, rather than reading each repo', async (_, answer) => {
		failing(LISTING, answer);
		await expect(listMembersOnlyEvents(lister(), PINNED)).rejects.toSatisfy(
			(e: unknown) => isGroupsError(e) && !isNoListing(e)
		);
		expect(repoReads()).toEqual([]);
	});

	it.each([
		['is down', () => new Response('', { status: 502 })],
		['says their session is over', () => Response.json({ error: 'ExpiredToken' }, { status: 401 })]
	])("throws when the person's own server %s, rather than reading each repo", async (_, answer) => {
		calendar.state.refuse.set('com.atproto.server.getServiceAuth', answer());
		await expect(listMembersOnlyEvents(lister(), PINNED)).rejects.toSatisfy(
			(e: unknown) => isGroupsError(e) && !isNoListing(e)
		);
		expect(pages()).toEqual([]);
		expect(repoReads()).toEqual([]);
	});

	it('throws for a record that is not what its CID says, as an answer not to be trusted', async () => {
		const honest = calendar.fetch;
		mocks.networkFetch.mockImplementation(async (input, init) => {
			const answer = await honest(input, init);
			if (!String(input).includes(LISTING)) return answer;
			const body = (await answer.json()) as { records: { value: Record<string, unknown> }[] };
			body.records[0].value.name = 'Changed on the way';
			return Response.json(body);
		});
		await expect(listMembersOnlyEvents(lister(), PINNED)).rejects.toSatisfy(
			(e: unknown) => isGroupsError(e, 'unavailable') && !isNoListing(e)
		);
		expect(repoReads()).toEqual([]);
	});

	describe('falls back to reading each repo', () => {
		beforeEach(async () => {
			await posts(ALICE, '3lpicnic', event('Picnic'));
			mocks.networkFetch.mockClear();
			calendar.state.sent.length = 0;
		});
		const fallenBack = async (caller: ReturnType<typeof bob>) => {
			const list = await listMembersOnlyEvents(caller, PINNED);
			expect(list?.events.map((e) => [e.did, e.rkey])).toEqual([
				[GROUP, 'r1'],
				[ALICE, '3lpicnic']
			]);
			expect(list).toMatchObject({ cutOff: false, membersPartial: false, privacy: 'private' });
			expect(memberLists()).toEqual([ALICE]);
		};
		const authAsked = () =>
			calendar.state.sent.filter(([, nsid]) => nsid === 'com.atproto.server.getServiceAuth');

		it('for a sign-in granted before the listing was asked for, which asks nothing for it', async () => {
			await fallenBack(bob());
			expect(pages()).toEqual([]);
			expect(authAsked()).toEqual([]);
		});

		it("when the person's own server will not vouch for it, whatever the session says", async () => {
			calendar.state.noListingAuth.add(BOB);
			await fallenBack(lister());
			expect(authAsked()).toHaveLength(1);
			expect(pages()).toEqual([]);
		});

		it('at a host that has no such method, which is not asked for one again for a while', async () => {
			calendar.state.listing = false;
			await fallenBack(lister());
			expect(pages()).toHaveLength(1);
			mocks.networkFetch.mockClear();
			await fallenBack(lister());
			expect(pages()).toEqual([]);
		});

		it.each([
			['404 XRPCNotSupported', () => Response.json({ error: 'XRPCNotSupported' }, { status: 404 })],
			['a bare 404', () => new Response('Not Found', { status: 404 })]
		])('at a server that answers %s for it', async (_, answer) => {
			failing(LISTING, answer);
			await fallenBack(lister());
		});

		it('when the host stops having the method part way through, with nothing of the listing kept', async () => {
			for (let i = 0; i < 120; i++)
				calendar.state.others.set(`o${i}`, { collection: EVENT, value: event(`Other ${i}`) });
			const honest = calendar.fetch;
			mocks.networkFetch.mockImplementation(async (input, init) =>
				String(input).includes(LISTING) && String(input).includes('cursor=')
					? Response.json({ error: 'MethodNotImplemented' }, { status: 501 })
					: honest(input, init)
			);
			const list = await listMembersOnlyEvents(lister(), PINNED);
			expect(pages()).toHaveLength(2);
			// Each repo's own read, whole: the group's 121 events and Alice's.
			expect(list?.events).toHaveLength(122);
			expect(memberLists()).toEqual([ALICE]);
		});

		it('and still keeps out whoever the host keeps out of the repos', async () => {
			calendar.state.listing = false;
			calendar.state.readers.clear();
			expect(await listMembersOnlyEvents(lister(), PINNED)).toBeNull();
		});
	});

	describe('a page at a time', () => {
		it.each([
			['names no cursor', 'absent' as const],
			['names a null one', 'null' as const]
		])('until a last page that %s', async (_, lastCursor) => {
			calendar.state.lastCursor = lastCursor;
			many(250);
			const list = await listMembersOnlyEvents(lister(), PINNED);
			expect(list?.events).toHaveLength(250);
			expect(list?.cutOff).toBe(false);
			expect(pages()).toEqual([
				['100', null],
				['100', '100'],
				['100', '200']
			]);
		});

		it('through the empty page a host names after a last page that was full', async () => {
			many(200);
			const list = await listMembersOnlyEvents(lister(), PINNED);
			expect(list?.events).toHaveLength(200);
			expect(list?.cutOff).toBe(false);
			expect(pages()).toEqual([
				['100', null],
				['100', '100'],
				['100', '200']
			]);
		});

		it('up to the most a list reads, saying so only when there is more', async () => {
			many(MEMBERS_ONLY_LIST_LIMIT);
			const all = await listMembersOnlyEvents(lister(), PINNED);
			expect(all?.events).toHaveLength(MEMBERS_ONLY_LIST_LIMIT);
			// A further page was named, and held nothing.
			expect(all?.cutOff).toBe(false);
			expect(pages().at(-1)).toEqual(['1', String(MEMBERS_ONLY_LIST_LIMIT)]);

			calendar.state.events.set('onemore', event('One more'));
			mocks.networkFetch.mockClear();
			const cut = await listMembersOnlyEvents(lister(), PINNED);
			expect(cut?.events).toHaveLength(MEMBERS_ONLY_LIST_LIMIT);
			expect(cut?.cutOff).toBe(true);
			expect(pages()).toHaveLength(MEMBERS_ONLY_LIST_LIMIT / 100 + 1);
		});

		it('ends at a page with nothing on it, though it names a further one', async () => {
			many(3);
			const honest = calendar.fetch;
			let page = 0;
			mocks.networkFetch.mockImplementation(async (input, init) => {
				if (!String(input).includes(LISTING)) return honest(input, init);
				const answer = (await (await honest(input, init)).json()) as { records: unknown[] };
				return Response.json(
					page++ === 0 ? { ...answer, cursor: 'more' } : { records: [], cursor: `more${page}` }
				);
			});
			const listed = await listCalendar(lister(), PINNED, CALENDAR, {
				collection: EVENT,
				max: 500
			});
			expect(listed).toMatchObject({ cutOff: false });
			expect(listed?.records).toHaveLength(3);
			expect(pages()).toHaveLength(2);
		});

		it('follows a host that names a new page each time only so far, and takes no more than it asked for', async () => {
			many(3);
			const honest = calendar.fetch;
			let page = 0;
			mocks.networkFetch.mockImplementation(async (input, init) => {
				if (!String(input).includes(LISTING)) return honest(input, init);
				const url = new URL(String(input));
				url.searchParams.delete('cursor');
				url.searchParams.set('limit', '100');
				const answer = (await (await honest(url, init)).json()) as object;
				return Response.json({ ...answer, cursor: `page${page++}` });
			});
			// The same three records on every page.
			const same = await listCalendar(lister(), PINNED, CALENDAR, { collection: EVENT, max: 200 });
			expect(same?.records).toHaveLength(3);
			expect(same?.cutOff).toBe(true);
			expect(pages()).toHaveLength(4);
			// And more on a page than was asked for.
			const over = await listCalendar(lister(), PINNED, CALENDAR, { collection: EVENT, max: 2 });
			expect(over?.records).toHaveLength(2);
			expect(over?.cutOff).toBe(true);
		});

		it('asks for no further page once its time is up, and says there is more', async () => {
			many(250);
			const listed = await listCalendar(lister(), PINNED, CALENDAR, {
				collection: EVENT,
				max: 500,
				until: Date.now() - 1
			});
			expect(listed?.records).toHaveLength(100);
			expect(listed?.cutOff).toBe(true);
			expect(pages()).toHaveLength(1);
		});

		it('stops at a cursor it has already followed, each record once', async () => {
			many(3);
			const honest = calendar.fetch;
			mocks.networkFetch.mockImplementation(async (input, init) => {
				const answer = await honest(input, init);
				if (!String(input).includes(LISTING)) return answer;
				return Response.json({ ...((await answer.json()) as object), cursor: 'again' });
			});
			const listed = await listCalendar(lister(), PINNED, CALENDAR, {
				collection: EVENT,
				max: 500
			});
			expect(listed?.records).toHaveLength(3);
			expect(listed?.cutOff).toBe(false);
			expect(pages()).toHaveLength(2);
		});
	});
});
