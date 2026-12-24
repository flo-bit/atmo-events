import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
	getRecord: vi.fn(),
	match: vi.fn(),
	// Not a group, unless a test says so.
	groupHost: vi.fn(async (): Promise<{ name: string | null } | null> => null),
	linkMayPost: vi.fn(async () => false)
}));
vi.mock('#lib/groups/server/known-group.js', () => ({ groupHost: mocks.groupHost }));
vi.mock('#lib/groups/server/sign-in.js', () => ({ linkMayPost: mocks.linkMayPost }));
vi.mock('#lib/contrail/index.js', () => ({ getServerClient: () => ({}) }));
vi.mock('#lib/contrail.js', () => ({
	getEventRecordFromContrail: mocks.getRecord,
	withD1Retry: (read: () => Promise<unknown>) => read(),
	RSVP_HYDRATE_LIMIT: 50,
	flattenEventRecord: vi.fn(),
	flattenEventRecords: vi.fn(),
	getHostProfile: vi.fn(),
	getProfileBlobUrl: vi.fn(),
	getProfileFromContrail: vi.fn(),
	getRsvpStatus: vi.fn(),
	getViewerRsvpFromContrail: vi.fn(),
	listConferenceTalksFromContrail: vi.fn(),
	eventAttendeesFromRecord: () => ({ going: [], interested: [], goingCount: 0, interestedCount: 0 })
}));
import { load } from './+page.server';
import { load as invitation } from '../../page/[rkey]/+page.server';
import { flattenEventRecord, getHostProfile, getViewerRsvpFromContrail } from '#lib/contrail.js';
const event = {
	params: { actor: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa', rkey: 'event' },
	locals: { did: null },
	url: new URL('https://atmo.rsvp/p/test/e/event')
} as Parameters<typeof load>[0];
afterEach(() => {
	vi.clearAllMocks();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});
describe('event visibility fails closed', () => {
	it('admits a signed-out viewer by resolved event DID, never by handle or embedded identity', async () => {
		const host = 'did:plc:257wekqxg4hyapkq6k47igmp';
		const other = event.params.actor;
		vi.stubEnv('VITE_EVENT_TILES', '1');
		vi.stubEnv('VITE_EVENT_TILE_CREATORS', host);
		for (const [did, author, expected] of [
			[host, host, true],
			[other, other, false],
			[other, host, false],
			[host, other, false]
		] as const) {
			const uri = `at://${did}/community.lexicon.calendar.event/event`;
			const value = {
				did: host,
				repo: host,
				handle: 'flo-bit.dev',
				uri: `at://${host}/community.lexicon.calendar.event/event`,
				name: 'Picnic',
				startsAt: '2030-07-12T18:00:00Z',
				atmoPage: {
					uri: `at://${author}/ing.dasl.masl/page`,
					cid: 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
				}
			};
			mocks.getRecord.mockResolvedValue({ uri, did, rkey: 'event', value });
			vi.mocked(flattenEventRecord).mockReturnValue({
				...value,
				cid: value.atmoPage.cid,
				uri,
				did,
				rkey: 'event'
			} as never);
			const result = await load({ ...event, params: { actor: 'flo-bit.dev', rkey: 'event' } });
			expect(result.pageRecord).toEqual(expected ? value : undefined);
			expect(result.eventViewport).toBe(false);
			expect(result.invitationPath).toBe(expected ? '/p/flo-bit.dev/page/event' : null);
			const page = await invitation({
				...event,
				params: { actor: 'flo-bit.dev', rkey: 'event' }
			} as never);
			expect(page.eventViewport).toBe(expected);
			expect(page.ogImage).toBe('https://atmo.rsvp/p/flo-bit.dev/e/event/og.png');
			expect(result.pageTitle).toBe('Picnic');
		}
	});
	it('uses the resolved record URI, not the route handle or viewer, for AT metadata', async () => {
		const uri = 'at://did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/community.lexicon.calendar.event/event';
		mocks.getRecord.mockResolvedValueOnce({ uri });
		vi.mocked(flattenEventRecord).mockReturnValueOnce({
			uri,
			did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa',
			name: 'Meetup',
			startsAt: '2026-11-03T12:00:00Z'
		} as never);
		const data = await load({ ...event, params: { actor: 'host.test', rkey: 'event' } });
		expect(data.atTags).toEqual({
			canonical: [uri],
			author: ['at://did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'],
			alternate: []
		});
	});

	it('parses the description on the server and uses plain text for the meta description', async () => {
		const uri = 'at://did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/community.lexicon.calendar.event/event';
		mocks.getRecord.mockResolvedValueOnce({ uri });
		vi.mocked(flattenEventRecord).mockReturnValueOnce({
			uri,
			did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa',
			name: 'Meetup',
			startsAt: '2026-11-03T12:00:00Z',
			description: '# Plan\n\nBring **snacks** <b>now</b>'
		} as never);
		const data = await load(event);
		expect(data.description?.markdown).toBe(true);
		expect(data.description?.children[0]).toMatchObject({ type: 'heading', depth: 1 });
		expect(data.pageDescription).toBe('Plan\n\nBring snacks <b>now</b>');
		expect(data.conferenceTalkDescriptions).toEqual({});
	});

	it('falls back to the event name without a description', async () => {
		const uri = 'at://did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/community.lexicon.calendar.event/event';
		mocks.getRecord.mockResolvedValueOnce({ uri });
		vi.mocked(flattenEventRecord).mockReturnValueOnce({
			uri,
			did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa',
			name: 'Meetup',
			startsAt: '2026-11-03T12:00:00Z',
			description: '  '
		} as never);
		const data = await load(event);
		expect(data.description).toBeNull();
		expect(data.pageDescription).toBe('Event: Meetup');
	});

	it("names a group that hosts it by the group's name, and a person as before", async () => {
		const did = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
		const uri = `at://${did}/community.lexicon.calendar.event/event`;
		const host = { did, handle: 'wardens.groups.example' };
		mocks.getRecord.mockResolvedValue({ uri });
		vi.mocked(flattenEventRecord).mockReturnValue({ uri, did, name: 'Walk' } as never);
		vi.mocked(getHostProfile).mockReturnValue(host);
		mocks.groupHost.mockResolvedValueOnce({ name: 'Fell wardens' });
		expect((await load(event)).hostProfile).toEqual({ ...host, displayName: 'Fell wardens' });
		// A group whose profile is not kept here shows as before.
		mocks.groupHost.mockResolvedValueOnce({ name: null });
		expect((await load(event)).hostProfile).toEqual(host);
		mocks.groupHost.mockResolvedValueOnce(null);
		expect((await load(event)).hostProfile).toEqual(host);
	});

	describe("a group's event: the Edit link for those who post for it", () => {
		const did = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
		const uri = `at://${did}/community.lexicon.calendar.event/event`;
		const alice = { ...event, locals: { did: 'did:plc:alice' } } as unknown as typeof event;
		beforeEach(() => {
			mocks.getRecord.mockResolvedValue({ uri });
			vi.mocked(flattenEventRecord).mockReturnValue({ uri, did, name: 'Walk' } as never);
			vi.mocked(getViewerRsvpFromContrail).mockResolvedValue(null as never);
			mocks.linkMayPost.mockResolvedValue(true);
		});

		it('is offered to someone signed in whose own link may post for the group', async () => {
			mocks.groupHost.mockResolvedValue({ name: 'Fell wardens' });
			expect((await load(alice)).canEditAsGroup).toBe(true);
			expect(mocks.linkMayPost).toHaveBeenCalledWith(did, 'did:plc:alice');
			mocks.linkMayPost.mockResolvedValue(false);
			expect((await load(alice)).canEditAsGroup).toBe(false);
		});

		it('is offered for a group whose profile is not kept here too', async () => {
			mocks.groupHost.mockResolvedValue({ name: null });
			expect((await load(alice)).canEditAsGroup).toBe(true);
		});

		it('is not offered to someone signed out, and their link is never looked up', async () => {
			mocks.groupHost.mockResolvedValue({ name: 'Fell wardens' });
			expect((await load(event)).canEditAsGroup).toBe(false);
			expect(mocks.linkMayPost).not.toHaveBeenCalled();
		});

		it("costs an ordinary event's page nothing: no link is looked up for an account that is no group", async () => {
			mocks.groupHost.mockResolvedValue(null);
			expect((await load(alice)).canEditAsGroup).toBe(false);
			expect(mocks.linkMayPost).not.toHaveBeenCalled();
		});
	});

	it('does not resurrect a hidden/missing event from the legacy cache', async () => {
		vi.stubGlobal('caches', { default: { match: mocks.match } });
		mocks.match.mockResolvedValue(Response.json({ value: { name: 'Old hidden event' } }));
		mocks.getRecord.mockResolvedValue(null);
		await expect(load(event)).rejects.toMatchObject({ status: 404 });
		expect(mocks.match).not.toHaveBeenCalled();
	});
	it('returns unavailable rather than stale event content during a database outage', async () => {
		vi.stubGlobal('caches', { default: { match: mocks.match } });
		mocks.getRecord.mockRejectedValue(new Error('D1 unavailable'));
		await expect(load(event)).rejects.toMatchObject({ status: 503 });
		expect(mocks.match).not.toHaveBeenCalled();
	});
});
