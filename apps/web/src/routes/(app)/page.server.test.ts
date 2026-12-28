import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockClientGet = vi.hoisted(() => vi.fn(async () => ({ ok: false })));
vi.mock('#lib/contrail/index.js', () => ({
	ensureInit: vi.fn(),
	getServerClient: vi.fn(() => ({ get: mockClientGet })),
	profilesOf: vi.fn(async () => ({
		'did:plc:alice': [{ handle: 'alice.test' }],
		'did:plc:guest': [{ handle: 'guest.test', value: { avatar: {} } }]
	}))
}));
vi.mock('#lib/contrail.js', () => ({
	listDiscoverableEventsFromContrail: vi.fn(),
	getProfileBlobUrl: vi.fn((did: string) => `https://cdn.test/${did}`),
	listEventRecordsFromContrail: vi.fn(),
	flattenEventRecord: vi.fn((r: unknown) => r),
	flattenEventRecords: vi.fn((records: unknown[]) => records),
	withD1Retry: vi.fn((fn: () => unknown) => fn())
}));
// Keep a spy to guard against reintroducing the unused homepage query.
vi.mock('#lib/contrail/ongoing.js', () => ({ ongoingQuery: vi.fn() }));
vi.mock('#lib/server/cities.js', () => ({
	readCityCatalog: vi.fn(async () => null),
	readNearbyPage: vi.fn(),
	refreshCitySnapshot: vi.fn(),
	NEARBY_RADIUS_KM: 200
}));
vi.mock('#lib/contrail/queries.js', () => ({
	cityQuery: vi.fn(),
	weekendQuery: vi.fn(async () => ({ events: [] })),
	EMPTY_PAGE: { events: [], handles: {}, cursor: null }
}));
vi.mock('#lib/server/topic-counts.js', () => ({ readTopicCounts: vi.fn(async () => null) }));
vi.mock('#lib/server/edge-cache.js', () => ({
	cachedRead: vi.fn((_key: string, _ttl: number, fn: () => unknown) => fn())
}));
vi.mock('#lib/dedupe-by-uri.js', () => ({ dedupeByUri: vi.fn((e: unknown[]) => e) }));
// Private events: none unless a test grants them.
vi.mock('#lib/private-events/server/caller.js', () => ({ callerSession: vi.fn(async () => null) }));
vi.mock('#lib/private-events/server/events.js', () => ({ myPrivateEvents: vi.fn() }));
// Groups: off unless a test turns them on.
vi.mock('#lib/groups/server/enabled.js', async (importActual) => ({
	...(await importActual<typeof import('#lib/groups/server/enabled.js')>()),
	groupsEnabled: vi.fn(() => false)
}));
// A group's host and its members' servers, for the one test that reads them: the fake calendar
// (#lib/groups/server/__fixtures__/group-calendar.ts), answering through `network.fetch`.
const network = vi.hoisted(() => ({
	fetch: (async () => new Response(null, { status: 599 })) as typeof fetch
}));
vi.mock('#lib/atproto/network.js', () => ({
	atprotoNetwork: () => ({
		fetch: (input: RequestInfo | URL, init?: RequestInit) => network.fetch(input, init),
		isolated: false,
		assertUrl: () => {}
	})
}));
vi.mock('@svelte-atproto/oauth/network', async (importActual) => {
	const { didDocument, GROUP, HOST, MEMBER_PDS } =
		await import('#lib/groups/server/__fixtures__/group-calendar.js');
	return {
		...(await importActual<typeof import('@svelte-atproto/oauth/network')>()),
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
vi.mock('#lib/groups/server/known-group.js', () => ({ groupHostName: async () => 'Knitters' }));

import { env, waitUntil } from 'cloudflare:workers';
import {
	ANSWER_CID,
	CALENDAR,
	event as calendarEvent,
	fakeCalendar,
	GROUP,
	READY_POLICY
} from '#lib/groups/server/__fixtures__/group-calendar.js';
import { memoryKV } from '#lib/groups/server/__fixtures__/kv.js';
import { forgetGroups } from '#lib/groups/server/groups.js';
import { load } from './+page.server';
import { load as loadMine } from './my-events/+page.server';
import { GUEST_SCOPE } from '#lib/private-events/scopes.js';
import { groupsEnabled } from '#lib/groups/server/enabled.js';
import { callerSession } from '#lib/private-events/server/caller.js';
import { myPrivateEvents } from '#lib/private-events/server/events.js';
import { listDiscoverableEventsFromContrail } from '#lib/contrail.js';
import { ongoingQuery } from '#lib/contrail/ongoing.js';
import { profilesOf } from '#lib/contrail/index.js';
import { cachedRead } from '#lib/server/edge-cache.js';
import { readCityCatalog, readNearbyPage } from '#lib/server/cities.js';
import { cityQuery, weekendQuery } from '#lib/contrail/queries.js';
import { localWeekend } from '#lib/contrail/weekend.js';
import { readTopicCounts } from '#lib/server/topic-counts.js';

const mockDiscoverable = vi.mocked(listDiscoverableEventsFromContrail);

type LoadResult = {
	events: unknown[];
	handles: Record<string, string>;
	myUpcoming: { name: string }[];
	myPast: unknown[];
	privateEvents: Promise<{
		events: { href: string; group?: { name: string } }[];
		incomplete: boolean;
	}> | null;
};

const event = {
	uri: 'at://a/1',
	did: 'did:plc:alice',
	rkey: '1',
	name: 'an event',
	startsAt: '2026-07-01T00:00:00Z',
	createdAt: '2026-06-01T00:00:00Z'
};
const request = () =>
	({ locals: {}, request: {}, setHeaders: vi.fn() }) as unknown as Parameters<typeof load>[0];

beforeEach(() => {
	vi.clearAllMocks();
	mockDiscoverable.mockResolvedValue({
		records: [event],
		profiles: [{ did: 'did:plc:alice', handle: 'alice.test' }]
	} as never);
});

describe('home page load', () => {
	it('includes the public weekend page in the initial response and tolerates failure', async () => {
		vi.mocked(weekendQuery).mockResolvedValueOnce({ events: [event] } as never);
		const weekend = localWeekend();
		expect(await load(request())).toMatchObject({ weekend, weekendEvents: [event] });
		expect(weekendQuery).toHaveBeenCalledWith(expect.anything(), weekend);
		vi.mocked(weekendQuery).mockRejectedValueOnce(new Error('offline'));
		expect(await load(request())).toMatchObject({
			weekend: null,
			weekendEvents: [],
			upcoming: [event]
		});
	});

	it('seeds the request weekend across a clock change, even on local Sunday', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			vi.setSystemTime(new Date('2026-03-09T01:00:00Z'));
			const cf = { timezone: 'America/New_York' };
			const result = await load({ ...request(), request: { cf } } as never);
			expect(result).toMatchObject({
				weekend: `${Date.parse('2026-03-07T05:00:00Z')}:${Date.parse('2026-03-09T04:00:00Z')}`
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it('returns popular upcoming events with host handles', async () => {
		const data = (await load(request())) as unknown as LoadResult;
		expect(data.events).toEqual([event]);
		expect(data.handles).toEqual({ 'did:plc:alice': 'alice.test' });
		expect(mockDiscoverable.mock.calls[0][1]).toMatchObject({
			rsvpsGoingCountMin: 4,
			sort: 'startsAt',
			order: 'asc',
			limit: 20
		});
		expect(mockDiscoverable.mock.calls[0][1]).not.toHaveProperty('rsvpsCountMin');
		expect(mockDiscoverable.mock.calls[0][1]).toHaveProperty('hydrateRsvps', 3);
		expect(mockDiscoverable).toHaveBeenCalledTimes(2);
		const all = mockDiscoverable.mock.calls[1][1];
		expect(all).not.toHaveProperty('hydrateRsvps');
		expect(all).not.toHaveProperty('rsvpsGoingCountMin');
	});
	it('does not cache a directory read error as an empty result or suppress the other snapshot', async () => {
		vi.mocked(readCityCatalog).mockRejectedValueOnce(new Error('offline'));
		vi.mocked(readTopicCounts).mockResolvedValueOnce({ counts: { music: 5 } } as never);
		expect(await load(request())).toMatchObject({ cities: [], topicCounts: { music: 5 } });
		const index = vi.mocked(cachedRead).mock.calls.findIndex(([key]) => key === 'home:cities');
		await expect(vi.mocked(cachedRead).mock.results[index].value).rejects.toThrow('offline');
	});

	it('returns only public Going avatars and no attendee profiles or RSVP records', async () => {
		const guest = 'did:plc:guest';
		const interested = 'did:plc:other';
		mockDiscoverable.mockResolvedValueOnce({
			records: [
				{ ...event, rsvps: { going: [{ did: guest }], interested: [{ did: interested }] } }
			],
			profiles: [
				{ did: guest, handle: 'guest.test' },
				{ did: interested, handle: 'other.test' }
			]
		} as never);
		const data = (await load(request())) as unknown as LoadResult & {
			avatars: Record<string, string[]>;
		};
		expect(data.avatars[event.uri]).toEqual([`https://cdn.test/${guest}`]);
		expect(profilesOf).toHaveBeenCalledExactlyOnceWith(env.DB, [event.did, guest], {
			indexedOnly: true
		});
		expect(data.handles).not.toHaveProperty(guest);
		expect(data.handles).not.toHaveProperty(interested);
		expect(data.events[0]).not.toHaveProperty('rsvps');
	});
	it('does not fetch, cache, or return happening-now or recent-activity sections on the homepage', async () => {
		const data = await load(request());
		expect(ongoingQuery).not.toHaveBeenCalled();
		expect(mockClientGet).not.toHaveBeenCalled();
		const cacheKeys = vi.mocked(cachedRead).mock.calls.map(([key]) => key);
		expect(cacheKeys).not.toContain('home:ongoing');
		expect(cacheKeys).not.toContain('home:global-activity');
		expect(data).not.toHaveProperty('ongoing');
		expect(data).not.toHaveProperty('ongoingTotal');
		expect(data).not.toHaveProperty('ongoingTotalIsFloor');
		expect(data).not.toHaveProperty('recentActivity');
		expect(data).not.toHaveProperty('recentActivityIsPersonalized');
	});

	it('still returns the other homepage sections when discovery is unavailable', async () => {
		mockDiscoverable.mockResolvedValue(null as never);
		const data = (await load(request())) as unknown as LoadResult;
		expect(data.events).toEqual([]);
		expect(data.handles).toEqual({});
		expect(data.myUpcoming).toEqual([]);
		expect(data.myPast).toEqual([]);
		expect(data).not.toHaveProperty('recentActivity');
		expect(ongoingQuery).not.toHaveBeenCalled();
	});
});

describe('your own private events in Your events', () => {
	const ME = 'did:plc:mememememememememememememe';
	const dinner = {
		uri: 'at:space/did:plc:host/community.lexicon.calendar.collection/3ldinner/did:plc:host/community.lexicon.calendar.event/3ldinner',
		did: 'did:plc:host',
		rkey: '3ldinner',
		name: 'Dinner',
		startsAt: new Date(Date.now() + 86400000).toISOString(),
		createdAt: '2026-11-01T00:00:00Z'
	};
	const signedIn = () => {
		const setHeaders = vi.fn();
		const event = { locals: { did: ME, session: {} }, setHeaders };
		return { event: event as unknown as Parameters<typeof load>[0], setHeaders };
	};
	const turnOn = () => {
		vi.mocked(callerSession).mockResolvedValue({ did: ME, scope: GUEST_SCOPE } as never);
		vi.mocked(myPrivateEvents).mockResolvedValue({
			events: [
				{
					event: dinner,
					href: '/p/host.example.com/private/3ldinner'
				}
			],
			incomplete: false
		} as never);
	};

	it('streams them, linked to their own pages, without holding up the page, and keeps it from any cache', async () => {
		turnOn();
		let finish = () => {};
		vi.mocked(myPrivateEvents).mockReturnValue(
			new Promise(
				(resolve) =>
					(finish = () =>
						resolve({
							events: [{ event: dinner, href: '/p/host.example.com/private/3ldinner' }],
							incomplete: false
						} as never))
			)
		);
		const { event, setHeaders } = signedIn();
		const data = (await load(event)) as unknown as LoadResult;
		expect(data.myUpcoming).toEqual([]);
		expect(setHeaders).toHaveBeenCalledWith({ 'cache-control': 'private, no-store' });
		finish();
		expect(await data.privateEvents).toEqual({
			events: [{ event: dinner, href: '/p/host.example.com/private/3ldinner' }],
			incomplete: false
		});
	});

	it('keeps My events personal and uncached, with the same private read but no discovery queries', async () => {
		turnOn();
		const { event, setHeaders } = signedIn();
		const data = (await loadMine(event as never)) as unknown as LoadResult;
		expect(setHeaders).toHaveBeenCalledWith({ 'cache-control': 'private, no-store' });
		expect((await data.privateEvents)?.events).toHaveLength(1);
		expect(mockDiscoverable).not.toHaveBeenCalled();
		expect(cachedRead).not.toHaveBeenCalled();
	});
	it('redirects guests away from My events before reading anything', async () => {
		await expect(loadMine(request() as never)).rejects.toMatchObject({
			status: 303,
			location: '/'
		});
		expect(mockClientGet).not.toHaveBeenCalled();
	});
	it('reads none without a grant to read them, and asks their server nothing', async () => {
		turnOn();
		vi.mocked(callerSession).mockResolvedValue({ did: ME, scope: 'atproto' } as never);
		const { event, setHeaders } = signedIn();
		const data = (await load(event)) as unknown as LoadResult;
		expect(myPrivateEvents).not.toHaveBeenCalled();
		expect(data.privateEvents).toBeNull();
		// Their own events are on it all the same, so it is kept nowhere either.
		expect(setHeaders).toHaveBeenCalledWith({ 'cache-control': 'private, no-store' });
	});

	it('keeps the city directory without location and prevents shared caching', async () => {
		const city = { city: 'Berlin', country: 'DE', region: '' };
		vi.mocked(readCityCatalog).mockResolvedValueOnce([city] as never);
		const input = request();
		expect(await load(input)).toMatchObject({ nearby: null, cities: [city] });
		expect(cityQuery).not.toHaveBeenCalled();
		expect(input.setHeaders).toHaveBeenCalledWith({ 'cache-control': 'private, no-store' });
	});

	it('shows only the live city and its events, not the detected location or coordinates', async () => {
		const detected = { city: 'Potsdam', country: 'DE', region: '' };
		const city = { city: 'Berlin', country: 'DE', region: '', count: 1 };
		const cf = { ...detected, latitude: '52.4', longitude: '13.1' };
		vi.mocked(readNearbyPage).mockResolvedValueOnce({
			detected,
			matched: null,
			cities: [],
			nearby: [{ city, distanceKm: 28 }]
		});
		const handles = { [event.did]: 'alice.test' };
		vi.mocked(cityQuery).mockResolvedValueOnce({
			events: [event] as never,
			handles: {},
			cursor: null
		});
		const input = { ...request(), request: { cf } };
		const result = await load(input as never);
		expect(readNearbyPage).toHaveBeenCalledWith(expect.anything(), cf, '', { explicit: false });
		expect(vi.mocked(cityQuery).mock.calls[0][4]).toEqual({ profiles: false });
		expect(profilesOf).toHaveBeenCalledTimes(2);
		expect(vi.mocked(profilesOf).mock.calls.every(([, , options]) => options?.indexedOnly)).toBe(
			true
		);
		expect(result).toHaveProperty('nearby', { city: 'Berlin', events: [event], handles });
		expect(JSON.stringify(result)).not.toContain('Potsdam');
		expect(input.setHeaders).toHaveBeenCalledExactlyOnceWith({
			'cache-control': 'private, no-store'
		});
	});

	it('retains the directory and public rows when local event hydration fails', async () => {
		const city = { city: 'Berlin', country: 'DE', region: '', count: 1 };
		vi.mocked(readCityCatalog).mockResolvedValueOnce([city] as never);
		vi.mocked(readNearbyPage).mockResolvedValueOnce({
			detected: city,
			matched: city,
			cities: [],
			nearby: []
		});
		vi.mocked(cityQuery).mockRejectedValueOnce(new Error('offline'));
		const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const result = await load({ ...request(), request: { cf: city } } as never);
			expect(result).toMatchObject({
				nearby: null,
				cities: [{ city: 'Berlin' }],
				upcoming: [event]
			});
			expect(vi.mocked(cityQuery).mock.calls[0][4]).toEqual({ profiles: false });
		} finally {
			warning.mockRestore();
		}
	});

	it('asks their server nothing when the session can’t be read', async () => {
		turnOn();
		vi.mocked(callerSession).mockResolvedValue(null);
		const { event } = signedIn();
		await load(event);
		expect(myPrivateEvents).not.toHaveBeenCalled();
	});

	it('says some may be missing when some could not be read', async () => {
		turnOn();
		vi.mocked(myPrivateEvents).mockResolvedValue({ events: [], incomplete: true } as never);
		const data = (await load(signedIn().event)) as unknown as LoadResult;
		expect(await data.privateEvents).toEqual({ events: [], incomplete: true });
	});

	it('says some may be missing when theirs could not be read, and logs not whose', async () => {
		turnOn();
		vi.mocked(myPrivateEvents).mockRejectedValue(new Error(`503 for ${ME}`));
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const data = (await load(signedIn().event)) as unknown as LoadResult;
		expect(await data.privateEvents).toEqual({ events: [], incomplete: true });
		expect(String(vi.mocked(console.error).mock.calls)).not.toContain(ME);
	});

	it('keeps reading after it stops waiting, until the read is done', async () => {
		turnOn();
		let finish = () => {};
		vi.mocked(myPrivateEvents).mockReturnValue(
			new Promise((resolve) => (finish = () => resolve({ events: [] } as never)))
		);
		const data = (await load(signedIn().event)) as unknown as LoadResult;
		expect(waitUntil).toHaveBeenCalledOnce();
		let done = false;
		void vi.mocked(waitUntil).mock.calls[0][0].then(() => (done = true));
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(done).toBe(false);
		finish();
		await data.privateEvents;
		expect(done).toBe(true);
	});

	it('does not wait more than a few seconds for their server', async () => {
		vi.useFakeTimers();
		try {
			turnOn();
			vi.mocked(myPrivateEvents).mockReturnValue(new Promise(() => {}));
			const data = (await load(signedIn().event)) as unknown as LoadResult;
			await vi.advanceTimersByTimeAsync(4000);
			expect(await data.privateEvents).toEqual({ events: [], incomplete: true });
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('the members-only events of their groups in Your events', () => {
	const BOB = 'did:plc:bobbobbobbobbobbobbobbobbo';
	const CAROL = 'did:plc:carolcarolcarolcarolcarol';
	const supper = {
		uri: 'at:space/did:plc:group/community.lexicon.calendar.collection/self/did:plc:group/community.lexicon.calendar.event/3lsupper',
		did: 'did:plc:group',
		rkey: '3lsupper',
		name: 'Members supper',
		startsAt: new Date(Date.now() + 86400000).toISOString(),
		createdAt: '2026-11-01T00:00:00Z'
	};
	const SUPPER_HREF = '/groups/did:plc:group/events/3lsupper';
	const as = (did: string | null) => {
		vi.mocked(callerSession).mockResolvedValue(did ? ({ did, scope: GUEST_SCOPE } as never) : null);
		const setHeaders = vi.fn();
		const event = { locals: { did, session: did ? {} : null }, setHeaders };
		return { event: event as unknown as Parameters<typeof load>[0], setHeaders };
	};
	beforeEach(() => {
		vi.mocked(groupsEnabled).mockReturnValue(true);
		// Bob is going to the group's supper; nobody else is.
		vi.mocked(myPrivateEvents).mockImplementation(async (caller, wanted) => ({
			events:
				caller.did === BOB && wanted?.groups
					? [{ event: supper, href: SUPPER_HREF, group: { name: 'Knitters' } }]
					: [],
			incomplete: false
		}));
	});

	it('lists one they are going to, linked under the group, and keeps the page from any cache', async () => {
		const { event, setHeaders } = as(BOB);
		const data = (await load(event)) as unknown as LoadResult;
		expect(await data.privateEvents).toEqual({
			events: [{ event: supper, href: SUPPER_HREF, group: { name: 'Knitters' } }],
			incomplete: false
		});
		expect(setHeaders).toHaveBeenCalledWith({ 'cache-control': 'private, no-store' });
	});

	it.each([
		[
			'with groups off, and their private events all the same',
			false,
			GUEST_SCOPE,
			{ events: [], incomplete: false }
		],
		['without their grant to act for them in groups', true, 'atproto', null]
	])('reads none %s', async (_, on, scope, shown) => {
		vi.mocked(groupsEnabled).mockReturnValue(on);
		const { event } = as(BOB);
		vi.mocked(callerSession).mockResolvedValue({ did: BOB, scope } as never);
		const data = (await load(event)) as unknown as LoadResult;
		expect(data.privateEvents && (await data.privateEvents)).toEqual(shown);
		expect(vi.mocked(myPrivateEvents).mock.calls.every(([, wanted]) => !wanted?.groups)).toBe(true);
	});

	it("never shows one in another person's home page, a signed-out one, or the shared list and its cache", async () => {
		const bob = (await load(as(BOB).event)) as unknown as LoadResult;
		await bob.privateEvents;
		const carol = (await load(as(CAROL).event)) as unknown as LoadResult;
		const signedOut = (await load(as(null).event)) as unknown as LoadResult;
		// Each person's are read with their own sign-in.
		expect(vi.mocked(myPrivateEvents).mock.calls.map(([caller]) => caller.did)).toEqual([
			BOB,
			CAROL
		]);
		expect(await carol.privateEvents).toEqual({ events: [], incomplete: false });
		expect(signedOut.privateEvents).toBeNull();
		for (const data of [carol, signedOut]) {
			expect(JSON.stringify(data)).not.toContain('Members supper');
		}
		// The shared list is the same for everyone, and holds none of it.
		const keys = vi
			.mocked(cachedRead)
			.mock.calls.map(([key]) => key)
			.filter((key) => key.startsWith('home:'));
		expect(keys).toEqual(
			Array(3).fill(['home:rows:popular-4', 'home:rows:all', 'home:cities', 'home:topics']).flat()
		);
		const cached = await Promise.all(vi.mocked(cachedRead).mock.results.map((r) => r.value));
		expect(JSON.stringify(cached)).not.toContain('Members supper');
	});
});

// The home page, its private events and a group's calendar read for real, against the fake group
// host: only the clock and the requests are the test's. The clock moves only when the test moves it,
// and each event read waits until the test lets it finish; the rest runs in real time, and the test
// waits for it, in real time, before it moves the clock past what it is about.
describe('a busy group calendar in Your events', () => {
	const MEMBER = 'did:plc:member';
	const BUSY = 40;
	afterEach(() => {
		vi.useRealTimers();
		vi.mocked(myPrivateEvents).mockReset();
	});

	it("shows the page within its wait, and starts no more of the group's reads once its share is spent", async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
		vi.spyOn(console, 'info').mockImplementation(() => {});
		const actual = await vi.importActual<typeof import('#lib/private-events/server/events.js')>(
			'#lib/private-events/server/events.js'
		);
		vi.mocked(myPrivateEvents).mockImplementation(actual.myPrivateEvents);
		vi.mocked(groupsEnabled).mockReturnValue(true);
		Object.assign(env, { OAUTH_STATES: memoryKV(), GROUP_HOST_URL: 'https://host.example' });
		forgetGroups();
		const calendar = fakeCalendar();
		calendar.state.policy = READY_POLICY;
		calendar.state.readers.add(MEMBER);
		// They answered more of the group's events than its reads can get through in the wait.
		for (let i = 0; i < BUSY; i++) {
			calendar.state.events.set(`3lbusy${i}`, calendarEvent(`Busy ${i}`));
			calendar.state.rsvps.set(`${MEMBER}/3lbusy${i}`, {
				$type: 'community.lexicon.calendar.rsvp',
				status: 'community.lexicon.calendar.rsvp#going',
				subject: {
					uri: `${CALENDAR}/${GROUP}/community.lexicon.calendar.event/3lbusy${i}`,
					cid: ANSWER_CID
				}
			});
		}
		let inFlight = 0;
		let most = 0;
		let started = 0;
		const held: (() => void)[] = [];
		network.fetch = async (input, init) => {
			if (decodeURIComponent(String(input)).match(/getRecord.*rkey=3lbusy/)) {
				started++;
				most = Math.max(most, ++inFlight);
				await new Promise<void>((resolve) => held.push(resolve));
				inFlight--;
			}
			return calendar.fetch(input, init);
		};
		// Their PDS lists the group's calendar among the calendar spaces they wrote in.
		const pds = calendar.personHandle(MEMBER);
		vi.mocked(callerSession).mockResolvedValue({
			did: MEMBER,
			scope: GUEST_SCOPE,
			handle: async (pathname: string, init: RequestInit) =>
				pathname.includes('listSpaces')
					? Response.json({ spaces: [{ space: CALENDAR }] })
					: pds(pathname, init)
		} as never);
		/** Lets the work under way run, with the clock still, until `done`. That work is real (keys,
		 *  tokens, the fake host), so a busy machine slows it: bounded by real time, not by turns. */
		const settle = async (done: () => boolean) => {
			const until = performance.now() + 10_000;
			while (!done() && performance.now() < until) {
				await new Promise((resolve) => setImmediate(resolve));
			}
			expect(done()).toBe(true);
		};

		const data = (await load({
			locals: { did: MEMBER, session: {} },
			setHeaders: vi.fn()
		} as never)) as unknown as LoadResult;
		let shown: unknown;
		void data.privateEvents?.then((found) => (shown = found));
		// The group's first reads start, and hang.
		await settle(() => held.length >= 4);
		// The clock runs to just short of the page's 4 s wait: the group, not read in time, is left out
		// alone, and the page shows. Their own private events are read meanwhile, in real time: had
		// the clock passed the wait first, the page would rightly say some may be missing.
		await vi.advanceTimersByTimeAsync(3999);
		await settle(() => shown !== undefined);
		expect(shown).toEqual({ events: [], incomplete: false });
		// Its read, kept going past the wait, finishes what it started and starts nothing more.
		held.splice(0).forEach((finish) => finish());
		await Promise.all(vi.mocked(waitUntil).mock.calls.map(([kept]) => kept));
		expect(most).toBe(4);
		expect(started).toBe(4);
	}, 30_000); // The work is real, and a busy machine can stretch it past the default 5 s.
});
