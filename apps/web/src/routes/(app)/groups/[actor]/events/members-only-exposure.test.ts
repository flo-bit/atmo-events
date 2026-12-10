// A members-only event never reaches the public index, so every public address answers for it as
// for an event that was never made: its page, its JSON, its picture card and the group's calendar
// feed. The index here holds only what the group's writes put in its public repo and tell it of,
// as the real one does. The calendar space beside it holds the members-only event, and lets the
// group's link and a member read it, so each public address is checked against a store a loader
// could find it in: one that read the space, as the group or as the member asking, would show it.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import {
	CALENDAR,
	fakeCalendar,
	GROUP,
	PINNED,
	READY_POLICY,
	event
} from '#lib/groups/server/__fixtures__/group-calendar.js';
import { memoryKV } from '#lib/groups/server/__fixtures__/kv.js';
import { forgetGroups } from '#lib/groups/server/groups.js';
import { GUEST_SCOPE } from '#lib/private-events/scopes.js';

const EVENT = 'community.lexicon.calendar.event';
const mocks = vi.hoisted(() => ({
	index: new Map<string, Record<string, unknown>>(),
	/** Public RSVPs the index holds, each with the event it answers. */
	rsvpIndex: [] as Record<string, unknown>[],
	notified: [] as string[],
	requireGroupWriter: vi.fn(),
	groupView: vi.fn(),
	callerSession: vi.fn()
}));
let calendar: ReturnType<typeof fakeCalendar>;

vi.mock('$app/server', () => ({
	command: (_schema: unknown, handler: unknown) =>
		Object.assign(handler as object, { __: { type: 'command' } }),
	getRequestEvent: () => ({ locals: { did: 'did:plc:alice' } })
}));
vi.mock('#lib/groups/server/context.js', () => ({
	requireGroupWriter: mocks.requireGroupWriter,
	requireStoredLink: vi.fn(),
	groupView: mocks.groupView
}));
vi.mock('#lib/groups/server/sign-in.js', () => ({ unlinkGroup: vi.fn() }));
// Reads of the calendar space go to the group's host as the fake keeps it.
vi.mock('#lib/atproto/network.js', () => ({
	atprotoNetwork: () => ({
		fetch: (input: RequestInfo | URL, init?: RequestInit) => calendar.fetch(input, init),
		isolated: false,
		assertUrl: () => {}
	})
}));
// Where each account's repo is, and the key its host's answers are checked with.
vi.mock('@svelte-atproto/oauth/network', async () => {
	const { didDocument } = await import('#lib/groups/server/__fixtures__/group-calendar.js');
	return {
		createDidDocumentResolver: () => ({ resolve: async (did: string) => didDocument(did) }),
		createHandleResolver: () => ({ resolve: async () => null })
	};
});
vi.mock('#lib/private-events/server/caller.js', () => ({ callerSession: mocks.callerSession }));
// The index fetches what it is told of from the group's public repo, and keeps it if it is there.
vi.mock('#lib/groups/server/group.js', () => ({
	notifyIndex: async (uri: string) => {
		mocks.notified.push(uri);
		const rkey = uri.split('/').pop()!;
		const value = calendar.state.publicRepo.get(rkey);
		if (uri.startsWith(`at://${GROUP}/${EVENT}/`) && value) {
			mocks.index.set(uri, { ...value, uri, did: GROUP, rkey, cid: 'c' });
		}
	},
	// The group, at its host.
	resolveGroup: async (did: string) => ({ did, handle: null, pds: 'https://host.example' })
}));
vi.mock('#lib/contrail/index.js', () => ({
	getServerClient: () => ({
		get: async () => ({ ok: true, data: { records: mocks.rsvpIndex } })
	})
}));
// A person's profile and search read the index alone, as the calendar feed does.
const indexed = () => ({ records: [...mocks.index.values()], profiles: [] });
vi.mock('#lib/contrail/queries.js', () => ({
	EMPTY_PAGE: { events: [], handles: {}, cursor: null },
	searchD1Query: async (_client: unknown, { term }: { term: string }) => ({
		events: [...mocks.index.values()].filter((e) => String(e.name).includes(term)),
		handles: {},
		cursor: null
	})
}));
vi.mock('#lib/contrail/ongoing.js', () => {
	const none = { events: [], total: 0, totalIsFloor: false };
	return {
		EMPTY_ONGOING: none,
		ongoingQuery: async () => none,
		withOngoing: async (page: object) => ({ ...page, ongoing: [], ongoingTotal: 0 })
	};
});
vi.mock('#lib/server/bluesky-profile.js', () => ({ getBlueskyProfile: async () => null }));
vi.mock('#lib/server/profile-counts.js', () => ({
	getProfileCounts: async () => ({ created: 0, rsvpd: 0 }),
	getCachedProfileCounts: async () => ({ created: 0, rsvpd: 0 })
}));
vi.mock('#lib/server/personal-events.js', () => ({ getPersonalEvents: async () => indexed() }));
vi.mock('#lib/groups/server/known-group.js', () => ({
	isKnownGroup: async () => false,
	groupHostName: async () => 'Knitters'
}));
vi.mock('#lib/actor.js', () => ({ getActor: async (actor: string) => actor }));
vi.mock('#lib/contrail.js', () => {
	const found = ({ did, rkey }: { did: string; rkey: string }) =>
		mocks.index.get(`at://${did}/community.lexicon.calendar.event/${rkey}`) ?? null;
	return {
		getEventRecordFromContrail: async (_client: unknown, q: { did: string; rkey: string }) =>
			found(q),
		listEventRecordsFromContrail: async () => ({
			records: [...mocks.index.values()],
			profiles: []
		}),
		flattenEventRecord: (record: unknown) => record,
		flattenEventRecords: (records: unknown[]) => records,
		withD1Retry: (read: () => Promise<unknown>) => read(),
		RSVP_HYDRATE_LIMIT: 50,
		getHostProfile: () => null,
		buildEventAttendees: () => ({ going: [], interested: [] }),
		getProfileBlobUrl: vi.fn(),
		getProfileFromContrail: async (_client: unknown, actor: string) => ({
			did: actor,
			handle: 'member.example'
		}),
		listAuthoredEventsFromContrail: async () => indexed(),
		listAttendingEventsFromContrail: async () =>
			mocks.rsvpIndex.map((rsvp) => rsvp.event).filter(Boolean),
		getRsvpStatus: vi.fn(),
		getViewerRsvpFromContrail: vi.fn(),
		listConferenceTalksFromContrail: vi.fn(),
		eventAttendeesFromRecord: () => ({ going: [], interested: [] })
	};
});

const { putGroupEvent } = await import('#lib/groups/group.remote.js');
const { load: eventPage } = await import('../../../p/[actor]/e/[rkey]/+page.server');
const { GET: eventJson } = await import('../../../p/[actor]/e/[rkey]/data.json/+server');
const { GET: eventCard } = await import('../../../p/[actor]/e/[rkey]/og.png/+server');
const { GET: calendarFeed } = await import('../../../p/[actor]/e/calendar/+server');
const { load: membersOnlyPage } = await import('./[rkey]/+page.server');
const { GET: personFeed } = await import('../../../p/[actor]/calendar.ics/+server');
const { load: profilePage } = await import('../../../p/[actor]/+page.server');
const { load: searchPage } = await import('../../../search/+page.server');
const { pinnedGroup, readMembersOnlyEventPage, putMembersOnlyRsvp } =
	await import('#lib/groups/server/member-rsvp.js');
const { myGroupEvents } = await import('#lib/groups/server/your-group-events.js');

const MEMBER = 'did:plc:member';
const SECRET = '3lsecret';
const MADE_UP = '3lmadeup';
const OPEN = '3lopen';

const answer = async (run: () => unknown) =>
	Promise.resolve()
		.then(run)
		.then(
			async (value) => (value instanceof Response ? [value.status, await value.text()] : value),
			(e: unknown) => e
		);

beforeEach(async () => {
	mocks.index.clear();
	mocks.rsvpIndex.length = 0;
	mocks.notified.length = 0;
	Object.assign(env, { OAUTH_STATES: memoryKV(), GROUP_HOST_URL: 'https://host.example' });
	forgetGroups();
	calendar = fakeCalendar();
	calendar.state.policy = READY_POLICY;
	calendar.state.readers.add('group');
	calendar.state.readers.add(MEMBER);
	mocks.requireGroupWriter.mockResolvedValue(calendar.writer());
	mocks.callerSession.mockResolvedValue({
		did: MEMBER,
		scope: 'atproto',
		handle: calendar.personHandle(MEMBER)
	});
	await putGroupEvent({
		groupDid: GROUP,
		rkey: SECRET,
		record: event('Members supper'),
		placement: 'members'
	});
	await putGroupEvent({ groupDid: GROUP, rkey: OPEN, record: event('Open day') });
});

describe('a members-only event and the public index', () => {
	it('is written to the calendar space alone, and the index is told nothing of it', () => {
		expect(calendar.state.events.has(SECRET)).toBe(true);
		expect(calendar.state.publicRepo.has(SECRET)).toBe(false);
		expect(mocks.notified).toEqual([`at://${GROUP}/${EVENT}/${OPEN}`]);
		expect([...mocks.index.keys()]).toEqual([`at://${GROUP}/${EVENT}/${OPEN}`]);
		const repoWrites = calendar.state.sent.filter(([, nsid]) =>
			nsid.startsWith('com.atproto.repo.put')
		);
		expect(repoWrites.map(([, , body]) => body.rkey)).toEqual([OPEN]);
	});

	it('is not made public under its key', async () => {
		const copy = putGroupEvent({ groupDid: GROUP, rkey: SECRET, record: event('Members supper') });
		await expect(copy).rejects.toMatchObject({ status: 409 });
		expect(calendar.state.publicRepo.has(SECRET)).toBe(false);
		expect(mocks.notified).toEqual([`at://${GROUP}/${EVENT}/${OPEN}`]);
	});

	it.each([
		[
			'its public page, signed out',
			(rkey: string) =>
				eventPage({
					params: { actor: GROUP, rkey },
					locals: { did: null, session: null },
					url: new URL(`https://atmo.example/p/${GROUP}/e/${rkey}`)
				} as never)
		],
		[
			'its public page, signed in as a member',
			(rkey: string) =>
				eventPage({
					params: { actor: GROUP, rkey },
					locals: { did: MEMBER, session: {} },
					url: new URL(`https://atmo.example/p/${GROUP}/e/${rkey}`)
				} as never)
		],
		['its JSON', (rkey: string) => eventJson({ params: { actor: GROUP, rkey } } as never)],
		[
			'its picture card',
			(rkey: string) =>
				eventCard({
					params: { actor: GROUP, rkey },
					request: new Request(`https://atmo.example/p/${GROUP}/e/${rkey}/og.png`),
					fetch
				} as never)
		]
	])('answers at %s as for a key never used', async (_, read) => {
		const made = await answer(() => read(MADE_UP));
		expect(made).toMatchObject({ status: 404 });
		expect(await answer(() => read(SECRET))).toEqual(made);
		// The public event next to it is there, so the address is the right one.
		expect(await answer(() => read(OPEN))).not.toEqual(made);
		// And the members-only one is in the space, for any loader that read it.
		expect(calendar.state.events.get(SECRET)).toMatchObject({ name: 'Members supper' });
	});

	it("leaves it out of the group's calendar feed", async () => {
		const res = await calendarFeed({ params: { actor: GROUP } } as never);
		const feed = await res.text();
		expect(feed).toContain('Open day');
		expect(feed).not.toContain('Members supper');
		expect(feed).not.toContain(SECRET);
	});
});

// A member going to it sees it in their own Your events, read with their own access; nothing of
// that reaches the index, so their calendar feed, profile and search, which read only the index,
// show the public event beside it and never this one.
describe("a member's RSVP to a members-only event", () => {
	const bob = () => ({
		did: MEMBER,
		scope: `atproto ${GUEST_SCOPE}`,
		handle: calendar.personHandle(MEMBER)
	});

	beforeEach(async () => {
		vi.spyOn(console, 'info').mockImplementation(() => {});
		const page = await readMembersOnlyEventPage(bob(), PINNED, SECRET);
		await putMembersOnlyRsvp(bob(), GROUP, {
			rkey: SECRET,
			status: 'going',
			cid: page!.event.cid ?? null
		});
		// And a public RSVP to the open day, which the index does hold.
		mocks.rsvpIndex.push({
			value: { status: 'community.lexicon.calendar.rsvp#going' },
			event: mocks.index.get(`at://${GROUP}/${EVENT}/${OPEN}`)
		});
	});

	it('is in their own Your events, read with their access', async () => {
		const { events: found } = await myGroupEvents(bob(), [CALENDAR], Infinity);
		expect(found.map(({ event }) => event.name)).toEqual(['Members supper']);
	});

	it('tells the index nothing, and writes nothing to their public repo', () => {
		expect(mocks.notified).toEqual([`at://${GROUP}/${EVENT}/${OPEN}`]);
		expect([...mocks.index.keys()]).toEqual([`at://${GROUP}/${EVENT}/${OPEN}`]);
		const publicWrites = calendar.state.sent.filter(
			([who, nsid]) => who === MEMBER && nsid.startsWith('com.atproto.repo.')
		);
		expect(publicWrites).toEqual([]);
	});

	it.each([
		[
			'their calendar feed',
			async () =>
				(await personFeed({ params: { actor: MEMBER } } as never)).text() as Promise<string>
		],
		[
			'their own profile, signed in as them',
			async () =>
				JSON.stringify(
					await profilePage({
						params: { actor: MEMBER },
						locals: { did: MEMBER, session: {} },
						fetch
					} as never)
				)
		],
		[
			'search',
			async () =>
				JSON.stringify([
					await searchPage({ url: new URL('https://atmo.example/search?q=Members') } as never),
					await searchPage({ url: new URL('https://atmo.example/search?q=Open') } as never)
				])
		]
	])('is left out of %s', async (_, read) => {
		const shown = await read();
		expect(shown).toContain('Open day');
		expect(shown).not.toContain('Members supper');
		expect(shown).not.toContain(SECRET);
	});
});

// The same group at a group host other than the one the site prefers: its members-only events
// work alike there, and not at all once its host is blocked.
describe('a group at another group host', () => {
	const bob = () => ({
		did: MEMBER,
		scope: `atproto ${GUEST_SCOPE}`,
		handle: calendar.personHandle(MEMBER)
	});

	beforeEach(() => {
		vi.spyOn(console, 'info').mockImplementation(() => {});
		Object.assign(env, { GROUP_HOST_URL: 'https://preferred.example' });
	});

	it('lets a member read one, RSVP to it, and find it in Your events', async () => {
		// Pinned to the group's own host, not the one the site prefers.
		expect(await pinnedGroup(GROUP)).toEqual(PINNED);
		const page = await readMembersOnlyEventPage(bob(), PINNED, SECRET);
		expect(page?.event.name).toBe('Members supper');
		await putMembersOnlyRsvp(bob(), GROUP, {
			rkey: SECRET,
			status: 'going',
			cid: page!.event.cid ?? null
		});
		const { events: found } = await myGroupEvents(bob(), [CALENDAR], Infinity);
		expect(found.map(({ event }) => event.name)).toEqual(['Members supper']);
	});

	it('reads nothing there, and asks the host nothing, once its host is blocked', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const page = await readMembersOnlyEventPage(bob(), PINNED, SECRET);
		Object.assign(env, { GROUP_HOSTS_BLOCKED: 'host.example' });
		const asked = vi.spyOn(calendar, 'fetch');
		try {
			// No page pins it there, and a read pinned there before is refused before it is sent.
			expect(await pinnedGroup(GROUP)).toBeNull();
			await expect(readMembersOnlyEventPage(bob(), PINNED, SECRET)).rejects.toThrow();
			await expect(
				putMembersOnlyRsvp(bob(), GROUP, {
					rkey: SECRET,
					status: 'going',
					cid: page!.event.cid ?? null
				})
			).rejects.toMatchObject({ reason: 'no-event' });
			expect((await myGroupEvents(bob(), [CALENDAR], Infinity)).events).toEqual([]);
			expect(asked).not.toHaveBeenCalled();
		} finally {
			Reflect.deleteProperty(env, 'GROUP_HOSTS_BLOCKED');
		}
	});
});

// Another app, a wiki, writes into the group's calendar too: records of its own, and events of
// its own that are not valid ones.
describe('the shared calendar, where another app writes too', () => {
	const WIKI_EVENT = '3lwikisupper';
	const BROKEN = '3lbroken';
	const PAGE = '3lwikipage';

	beforeEach(() => {
		calendar.state.events.set(WIKI_EVENT, event('Wiki supper'));
		calendar.state.events.set(BROKEN, { $type: EVENT, name: 'No start' });
		calendar.state.others.set(PAGE, {
			collection: 'com.example.wiki.page',
			value: { $type: 'com.example.wiki.page', name: 'Minutes', startsAt: '2099-01-01T00:00:00Z' }
		});
	});

	const asPerson = (did: string | null, member: boolean | null) => (rkey: string) => {
		mocks.callerSession.mockResolvedValue(
			did && { did, scope: `atproto ${GUEST_SCOPE}`, handle: calendar.personHandle(did) }
		);
		mocks.groupView.mockResolvedValue({
			did: GROUP,
			handle: 'knit.example',
			name: 'Knitters',
			member,
			linked: null,
			askAccess: false
		});
		return membersOnlyPage({
			params: { actor: GROUP, rkey },
			locals: { did, session: did ? {} : null },
			url: new URL(`https://atmo.example/groups/${GROUP}/events/${rkey}`),
			setHeaders: () => {}
		} as never);
	};

	it("shows a member the group's valid events there, and the rest as a key never used", async () => {
		const member = asPerson(MEMBER, true);
		expect(await answer(() => member(WIKI_EVENT))).toMatchObject({
			view: 'event',
			eventData: {
				name: 'Wiki supper',
				uri: `${CALENDAR}/${GROUP}/${EVENT}/${WIKI_EVENT}`
			}
		});
		const made = await answer(() => member(MADE_UP));
		expect(made).toMatchObject({ status: 404 });
		for (const rkey of [BROKEN, PAGE]) expect(await answer(() => member(rkey))).toEqual(made);
	});
});
