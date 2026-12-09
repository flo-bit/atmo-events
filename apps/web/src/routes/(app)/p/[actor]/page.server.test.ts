import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What this route guarantees about the live band: it is an OPTIONAL section
// gathered by the same Promise.all as the reads a profile cannot render without,
// so a band failure must degrade to an empty band rather than reject and turn a
// valid profile into an error page. The band's own query body is pinned in
// lib/contrail/ongoing.test.ts.
vi.mock('#lib/server/bluesky-profile.js', () => ({ getBlueskyProfile: vi.fn() }));
vi.mock('#lib/server/personal-events.js', () => ({
	getPersonalEvents: vi.fn(async () => ({ upcoming: [], past: [] }))
}));
vi.mock('#lib/server/profile-counts.js', () => ({
	getCachedProfileCounts: vi.fn(async () => ({ created: 130, rsvpd: 42 }))
}));
vi.mock('#lib/contrail/index.js', () => ({
	getServerClient: vi.fn(() => ({}))
}));
vi.mock('#lib/contrail.js', () => ({
	getProfileFromContrail: vi.fn(),
	listAuthoredEventsFromContrail: vi.fn(),
	listAttendingEventsFromContrail: vi.fn(),
	flattenEventRecords: vi.fn((records: unknown[]) => records)
}));
vi.mock('#lib/contrail/ongoing.js', async () => {
	const actual = await vi.importActual<typeof import('#lib/contrail/ongoing.js')>(
		'#lib/contrail/ongoing.js'
	);
	return { EMPTY_ONGOING: actual.EMPTY_ONGOING, ongoingQuery: vi.fn() };
});
vi.mock('#lib/actor', () => ({ getActor: vi.fn(async () => 'did:plc:alice') }));
vi.mock('#lib/past-events.js', () => ({ hasEnded: vi.fn(() => true) }));
// Whether the account is a group this site knows: its declaration in the index, or a link to it
// the viewer holds.
vi.mock('#lib/groups/server/group.js', () => ({ isDeclared: vi.fn() }));
vi.mock('#lib/groups/server/sign-in.js', () => ({ hasGroupSession: vi.fn() }));

import { env } from 'cloudflare:workers';
import { load } from './+page.server';
import { isDeclared } from '#lib/groups/server/group.js';
import { hasGroupSession } from '#lib/groups/server/sign-in.js';
import { getBlueskyProfile } from '#lib/server/bluesky-profile.js';
import { getCachedProfileCounts } from '#lib/server/profile-counts.js';
import { getPersonalEvents } from '#lib/server/personal-events.js';
import {
	getProfileFromContrail,
	listAttendingEventsFromContrail,
	listAuthoredEventsFromContrail
} from '#lib/contrail.js';
import { ongoingQuery } from '#lib/contrail/ongoing.js';

const mockProfile = vi.mocked(getProfileFromContrail);
const mockAuthored = vi.mocked(listAuthoredEventsFromContrail);
const mockAttending = vi.mocked(listAttendingEventsFromContrail);
const mockOngoing = vi.mocked(ongoingQuery);

type LoadResult = {
	ongoingEvents: unknown[];
	ongoingTotal: number;
	ongoingTotalIsFloor: boolean;
	upcomingEvents: unknown[];
	actorProfile: unknown;
	actorDid: string;
};

const event = (uri: string, rkey = '1') => ({
	uri,
	did: 'did:plc:alice',
	rkey,
	name: 'an event',
	startsAt: '2026-07-01T00:00:00Z',
	createdAt: '2026-06-01T00:00:00Z'
});

function request(did?: string) {
	return {
		params: { actor: 'alice.test' },
		locals: { did }
	} as unknown as Parameters<typeof load>[0];
}

beforeEach(() => {
	vi.clearAllMocks();
	mockProfile.mockResolvedValue({ did: 'did:plc:alice', handle: 'alice.test' } as never);
	mockAuthored.mockResolvedValue({ records: [event('at://a/1')] } as never);
	mockAttending.mockResolvedValue([] as never);
	mockOngoing.mockResolvedValue({
		events: [event('at://live/1')],
		handles: {},
		total: 1,
		totalIsFloor: false
	});
});

describe('profile page load', () => {
	it.each(['...', '{did', 'atproto.wi..'])(
		'answers not found for an invalid actor: %s',
		async (actor) => {
			const event = { params: { actor }, locals: {} } as unknown as Parameters<typeof load>[0];
			await expect(load(event)).rejects.toMatchObject({ status: 404 });
			expect(mockProfile).not.toHaveBeenCalled();
		}
	);

	it('returns DID-based AT metadata for a handle-addressed profile', async () => {
		const uri = 'at://did:plc:alice/app.bsky.actor.profile/self';
		mockProfile.mockResolvedValueOnce({ did: 'did:plc:alice', uri } as never);
		const data = await load(request());
		expect(data?.atTags).toEqual({ alternate: [uri], me: ['at://did:plc:alice'] });
	});

	it('loads the combined calendar only for the authenticated profile owner', async () => {
		const personalEvents = { upcoming: [event('at://interested/1')], past: [] };
		vi.mocked(getPersonalEvents).mockResolvedValueOnce(personalEvents as never);
		const data = await load(request('did:plc:alice'));
		expect(data?.personalEvents).toEqual(personalEvents);
		expect(getPersonalEvents).toHaveBeenCalledWith(expect.anything(), 'did:plc:alice');
	});

	it.each([undefined, 'did:plc:viewer'])(
		'does not load a personal calendar for viewer %s',
		async (did) => {
			const data = await load(request(did));
			expect(data?.personalEvents).toBeNull();
			expect(getPersonalEvents).not.toHaveBeenCalled();
		}
	);

	it('does not request public enrichment for a locally hidden profile', async () => {
		mockProfile.mockResolvedValue(null);
		await expect(load(request())).rejects.toMatchObject({ status: 404 });
		expect(getBlueskyProfile).not.toHaveBeenCalled();
		expect(getCachedProfileCounts).not.toHaveBeenCalled();
		expect(getPersonalEvents).not.toHaveBeenCalled();
	});

	it('includes optional modern profile data after the moderation gate', async () => {
		vi.mocked(getBlueskyProfile).mockResolvedValueOnce({
			did: 'did:plc:alice',
			pronouns: 'they/them',
			links: [{ url: 'https://work.test/' }]
		});
		const data = await load(request());
		expect(data?.blueskyProfile?.pronouns).toBe('they/them');
		expect(data?.eventCounts).toEqual({ created: 130, rsvpd: 42 });
		expect(data?.blueskyProfile?.links).toEqual([{ url: 'https://work.test/' }]);
	});
	it('returns the band when the band read succeeds', async () => {
		const data = (await load(request())) as unknown as LoadResult;

		expect(data.ongoingEvents).toHaveLength(1);
		expect(data.ongoingTotal).toBe(1);
	});

	// The regression this guards: `ongoingQuery` sat bare in the Promise.all, so a
	// thrown band read rejected the gather and the whole profile 500'd — while the
	// profile, upcoming, past and attending reads had all succeeded.
	it('renders the profile with an empty band when the band read throws', async () => {
		mockOngoing.mockRejectedValue(new Error('D1 unavailable'));

		const data = (await load(request())) as unknown as LoadResult;

		expect(data.ongoingEvents).toEqual([]);
		expect(data.ongoingTotal).toBe(0);
		expect(data.ongoingTotalIsFloor).toBe(false);
		// the rest of the page is intact, which is the whole point
		expect(data.actorProfile).toEqual({ did: 'did:plc:alice', handle: 'alice.test' });
		expect(data.actorDid).toBe('did:plc:alice');
		expect(data.upcomingEvents).toHaveLength(1);
	});

	// A band failure is optional; a profile read failure is not. Without this, a
	// blanket catch could be "fixed" in a way that also swallowed real errors.
	it('still fails when a read the profile cannot render without throws', async () => {
		mockProfile.mockRejectedValue(new Error('D1 unavailable'));

		await expect(load(request())).rejects.toThrow('D1 unavailable');
	});
});

describe("a group's handle or DID at a person's profile address", () => {
	const declared = vi.mocked(isDeclared);
	const linked = vi.mocked(hasGroupSession);
	const TO_GROUP = { status: 307, location: '/groups/did:plc:alice' };

	beforeEach(() => {
		Reflect.deleteProperty(env, 'GROUP_HOST_URL');
		declared.mockResolvedValue(false);
		linked.mockResolvedValue(false);
	});
	afterEach(() => Reflect.deleteProperty(env, 'GROUP_HOST_URL'));
	const groupsOn = () => Object.assign(env, { GROUP_HOST_URL: 'https://host.example' });

	it('shows the profile, looking nothing up, with groups off', async () => {
		declared.mockResolvedValue(true);
		linked.mockResolvedValue(true);
		const data = await load(request('did:plc:viewer'));
		expect(data?.actorDid).toBe('did:plc:alice');
		expect(declared).not.toHaveBeenCalled();
		expect(linked).not.toHaveBeenCalled();
	});

	it("leads to the group's page for an account the index holds a declaration of, before reading the profile", async () => {
		groupsOn();
		declared.mockResolvedValue(true);
		await expect(load(request())).rejects.toMatchObject(TO_GROUP);
		expect(declared).toHaveBeenCalledWith('did:plc:alice');
		expect(mockProfile).not.toHaveBeenCalled();
		expect(getBlueskyProfile).not.toHaveBeenCalled();
	});

	it("leads to the group's page for a viewer who holds a link to it, though it is not declared", async () => {
		groupsOn();
		linked.mockResolvedValue(true);
		await expect(load(request('did:plc:viewer'))).rejects.toMatchObject(TO_GROUP);
		expect(linked).toHaveBeenCalledWith('did:plc:alice', 'did:plc:viewer');
	});

	it('shows the profile of an account that is no group this site knows', async () => {
		groupsOn();
		expect((await load(request('did:plc:viewer')))?.actorDid).toBe('did:plc:alice');
		// Signed out, there is no link to look for.
		expect((await load(request()))?.actorDid).toBe('did:plc:alice');
		expect(linked).toHaveBeenCalledTimes(1);
	});

	it('shows the profile when the index or the links cannot say', async () => {
		groupsOn();
		declared.mockRejectedValue(new Error('index down'));
		linked.mockRejectedValue(new Error('store down'));
		expect((await load(request('did:plc:viewer')))?.actorDid).toBe('did:plc:alice');
	});
});
