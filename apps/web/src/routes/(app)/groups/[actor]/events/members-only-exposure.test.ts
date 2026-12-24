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
vi.mock('#lib/groups/server/sign-in.js', () => ({
	unlinkGroup: vi.fn(),
	linkMayPost: async () => false
}));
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
	}),
	// No profiles indexed: people are named by their handles.
	profilesOf: async () => ({})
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
	groupHostName: async () => 'Knitters',
	groupHost: async () => ({ name: 'Knitters' })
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
		getViewerRsvpFromContrail: async () => null,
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
		const repoWrites = calendar.state.sent.filter(([, nsid]) =>
			nsid.startsWith('com.atproto.repo.put')
		);
		expect(repoWrites.map(([, , body]) => body.rkey)).toEqual([OPEN]);
	});

	const page = (did: string | null) => (rkey: string) =>
		eventPage({
			params: { actor: GROUP, rkey },
			locals: { did, session: did ? {} : null },
			url: new URL(`https://atmo.example/p/${GROUP}/e/${rkey}`)
		} as never);
	// The site's own picture, which a card falls back to while none is rendered.
	const assets = async () => new Response('png', { status: 200 });

	it.each([
		['its public page, signed out', page(null), expect.objectContaining({ pageTitle: 'Open day' })],
		[
			'its public page, signed in as a member',
			page(MEMBER),
			expect.objectContaining({ pageTitle: 'Open day' })
		],
		[
			'its JSON',
			(rkey: string) => eventJson({ params: { actor: GROUP, rkey } } as never),
			[200, expect.stringContaining('Open day')]
		],
		[
			'its picture card',
			(rkey: string) =>
				eventCard({
					params: { actor: GROUP, rkey },
					request: new Request(`https://atmo.example/p/${GROUP}/e/${rkey}/og.png`),
					fetch: assets
				} as never),
			[200, expect.anything()]
		]
	])('answers at %s as for a key never used', async (_, read, shown) => {
		const made = await answer(() => read(MADE_UP));
		expect(made).toMatchObject({ status: 404 });
		expect(await answer(() => read(SECRET))).toEqual(made);
		// The public event next to it is shown there, so the address is the right one.
		expect(await answer(() => read(OPEN))).toEqual(shown);
	});

	it("leaves it out of the group's calendar feed", async () => {
		const feed = await (await calendarFeed({ params: { actor: GROUP } } as never)).text();
		expect(feed).toContain('Open day');
		expect(feed).not.toContain('Members supper');
		expect(feed).not.toContain(SECRET);
	});

	// Outsiders never reach a read there; ./[rkey]/page.server.test.ts checks what they are told.
	it('shows it on its own page to a member, read from the space', async () => {
		mocks.callerSession.mockResolvedValue({
			did: MEMBER,
			scope: `atproto ${GUEST_SCOPE}`,
			handle: calendar.personHandle(MEMBER)
		});
		mocks.groupView.mockResolvedValue({
			did: GROUP,
			handle: 'knit.example',
			name: 'Knitters',
			member: true,
			linked: null,
			askAccess: false
		});
		vi.spyOn(console, 'info').mockImplementation(() => {});
		const shown = await membersOnlyPage({
			params: { actor: GROUP, rkey: SECRET },
			locals: { did: MEMBER, session: {} },
			url: new URL(`https://atmo.example/groups/${GROUP}/events/${SECRET}`),
			setHeaders: () => {}
		} as never);
		expect(shown).toMatchObject({
			view: 'event',
			eventData: { name: 'Members supper', uri: `${CALENDAR}/${GROUP}/${EVENT}/${SECRET}` }
		});
	});
});

// A member's RSVP to it is read with their own access; nothing of it reaches the index, so their
// calendar feed, profile and search, which read only the index, show the public event beside it
// and never this one.
describe("a member's RSVP to a members-only event", () => {
	const bob = () => ({
		did: MEMBER,
		scope: `atproto ${GUEST_SCOPE}`,
		handle: calendar.personHandle(MEMBER)
	});

	let saved: string;
	beforeEach(async () => {
		vi.spyOn(console, 'info').mockImplementation(() => {});
		const page = await readMembersOnlyEventPage(bob(), PINNED, SECRET);
		saved = await putMembersOnlyRsvp(bob(), GROUP, {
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

	it('is in the calendar space, the index is told nothing, and nothing goes to their public repo', () => {
		expect(calendar.state.rsvps.has(`${MEMBER}/${saved}`)).toBe(true);
		expect(mocks.notified).toEqual([`at://${GROUP}/${EVENT}/${OPEN}`]);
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

// An event a member posted in the calendar, as atmo.garden lets any member: atmo never writes it
// anywhere, and a member's answer to it, like their answer to the group's, stays in the space.
describe('an event a member posted in the calendar', () => {
	const ALICE = 'did:plc:alice';
	const PICNIC = '3lpicnic';
	const bob = () => ({
		did: MEMBER,
		scope: `atproto ${GUEST_SCOPE}`,
		handle: calendar.personHandle(MEMBER)
	});

	beforeEach(() => {
		vi.spyOn(console, 'info').mockImplementation(() => {});
		calendar.state.memberEvents.set(`${ALICE}/${PICNIC}`, event('Members picnic'));
		mocks.notified.length = 0;
		calendar.state.sent.length = 0;
	});

	it("answers at its author's public page as for a key never used", async () => {
		const page = (rkey: string) =>
			answer(() =>
				eventPage({
					params: { actor: ALICE, rkey },
					locals: { did: MEMBER, session: {} },
					url: new URL(`https://atmo.example/p/${ALICE}/e/${rkey}`)
				} as never)
			);
		const made = await page(MADE_UP);
		expect(made).toMatchObject({ status: 404 });
		expect(await page(PICNIC)).toEqual(made);
	});

	it('takes an answer in the calendar space, telling the index nothing and writing nothing public', async () => {
		const shown = await readMembersOnlyEventPage(bob(), PINNED, PICNIC, ALICE);
		expect(shown?.event).toMatchObject({ name: 'Members picnic', did: ALICE });
		const key = await putMembersOnlyRsvp(bob(), GROUP, {
			rkey: PICNIC,
			author: ALICE,
			status: 'going',
			cid: shown!.event.cid ?? null
		});
		expect(calendar.state.rsvps.has(`${MEMBER}/${key}`)).toBe(true);
		expect(mocks.notified).toEqual([]);
		expect(calendar.state.sent.filter(([, nsid]) => nsid.startsWith('com.atproto.repo.'))).toEqual(
			[]
		);
	});
});

// The same group at a group host other than the one the site prefers: its members-only events are
// read there, and not at all once its host is blocked.
it('reads a group at another group host there, and nothing, asking that host nothing, once it is blocked', async () => {
	vi.spyOn(console, 'info').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
	const bob = {
		did: MEMBER,
		scope: `atproto ${GUEST_SCOPE}`,
		handle: calendar.personHandle(MEMBER)
	};
	Object.assign(env, { GROUP_HOST_URL: 'https://preferred.example' });
	// Pinned to the group's own host, not the one the site prefers.
	expect(await pinnedGroup(GROUP)).toEqual(PINNED);
	const page = await readMembersOnlyEventPage(bob, PINNED, SECRET);
	expect(page?.event.name).toBe('Members supper');
	Object.assign(env, { GROUP_HOSTS_BLOCKED: 'host.example' });
	const asked = vi.spyOn(calendar, 'fetch');
	try {
		// No page pins it there, and a read pinned there before is refused before it is sent.
		expect(await pinnedGroup(GROUP)).toBeNull();
		await expect(readMembersOnlyEventPage(bob, PINNED, SECRET)).rejects.toThrow();
		await expect(
			putMembersOnlyRsvp(bob, GROUP, {
				rkey: SECRET,
				status: 'going',
				cid: page!.event.cid ?? null
			})
		).rejects.toMatchObject({ reason: 'no-event' });
		expect((await myGroupEvents(bob, [CALENDAR], Infinity)).events).toEqual([]);
		expect(asked).not.toHaveBeenCalled();
	} finally {
		Reflect.deleteProperty(env, 'GROUP_HOSTS_BLOCKED');
	}
});

vi.mock('#lib/groups/server/projection.js', async (actual) => {
	const { projectedCalendar } =
		await import('#lib/groups/server/__fixtures__/projected-calendar.js');
	const { groups } = await import('#lib/groups/server/groups.js');
	return {
		...(await actual<typeof import('#lib/groups/server/projection.js')>()),
		groupIndex: (origin: string) => {
			if (!groups().allowedOrigin(origin)) throw new Error('blocked');
			return projectedCalendar(calendar.state);
		}
	};
});
