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
	HOST,
	MEMBER_PDS,
	PINNED,
	READY_POLICY
} from './__fixtures__/group-calendar';
import { forgetGroups } from './groups';

const mocks = vi.hoisted(() => ({ networkFetch: vi.fn<typeof fetch>(), namePeople: vi.fn() }));
// Names from what atmo's index already holds: here, Carol's alone.
vi.mock('#lib/private-events/server/events.js', () => ({ namePeople: mocks.namePeople }));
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

import { readEventAnswers } from './calendar-read';
import { personAt } from './host';
import {
	deleteMembersOnlyRsvp,
	putMembersOnlyRsvp,
	readMembersOnlyEventPage,
	RsvpRefused
} from './member-rsvp';

const BOB = 'did:plc:bob';
const CAROL = 'did:plc:carol';
const DAN = 'did:plc:dan';
const EVENT_URI = `${CALENDAR}/${GROUP}/community.lexicon.calendar.event/r1`;
let calendar: ReturnType<typeof fakeCalendar>;
const bob = (scope = `atproto ${GUEST_SCOPE}`) => ({
	did: BOB,
	scope,
	handle: calendar.personHandle(BOB)
});
const writes = () =>
	calendar.state.sent.filter(([, nsid]) => nsid !== 'com.atproto.space.getDelegationToken');

beforeEach(() => {
	vi.resetAllMocks();
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'info').mockImplementation(() => {});
	forgetGroups();
	calendar = fakeCalendar();
	calendar.state.policy = READY_POLICY;
	calendar.state.events.set('r1', event('Supper'));
	calendar.state.readers.add(BOB);
	mocks.networkFetch.mockImplementation(calendar.fetch);
	mocks.namePeople.mockImplementation(
		async (dids: string[]) =>
			new Map(
				dids.map((did) => [
					did,
					did === CAROL ? { did, handle: 'carol.test', value: { displayName: 'Carol' } } : { did }
				])
			)
	);
	Object.assign(env, { OAUTH_STATES: memoryKV() });
});

async function shownCid(): Promise<string> {
	const page = await readMembersOnlyEventPage(bob(), PINNED, 'r1');
	return page!.event.cid!;
}

describe("a member's RSVP to a members-only event", () => {
	it('goes into their own repo in the calendar space, naming the event as they saw it', async () => {
		const cid = await shownCid();
		await putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'going', cid });
		expect(writes()).toEqual([
			[
				BOB,
				'com.atproto.space.putRecord',
				{
					space: CALENDAR,
					repo: BOB,
					collection: 'community.lexicon.calendar.rsvp',
					rkey: 'r1',
					record: {
						$type: 'community.lexicon.calendar.rsvp',
						status: 'community.lexicon.calendar.rsvp#going',
						subject: { uri: EVENT_URI, cid },
						createdAt: expect.any(String)
					}
				}
			]
		]);
		const page = await readMembersOnlyEventPage(bob(), PINNED, 'r1');
		expect(page?.viewerStatus).toBe('going');
		expect(page?.privacy).toBe('private');
		await deleteMembersOnlyRsvp(bob(), GROUP, 'r1');
		expect(calendar.state.rsvps.size).toBe(0);
	});

	it('is refused, unsent, without the guest grant, for an event changed since, or one gone', async () => {
		const cid = await shownCid();
		const refused = (caller: ReturnType<typeof bob>, rkey: string, seen: string | null) =>
			putMembersOnlyRsvp(caller, GROUP, { rkey, status: 'going', cid: seen }).catch(
				(e: RsvpRefused) => e.reason
			);
		expect(await refused(bob('atproto'), 'r1', cid)).toBe('no-grant');
		expect(await refused(bob(), 'r1', 'older')).toBe('changed');
		expect(await refused(bob(), 'gone', cid)).toBe('no-event');
		calendar.state.readers.clear();
		expect(await refused(bob(), 'r1', cid)).toBe('no-event');
		// Their own server's refusal of what their sign-in grants is theirs to allow.
		calendar.state.readers.add(BOB);
		calendar.state.refuse.set(
			'com.atproto.space.getDelegationToken',
			Response.json({ error: 'ScopeMissing' }, { status: 403 })
		);
		expect(await refused(bob(), 'r1', cid)).toBe('no-grant');
		expect(writes()).toEqual([]);
	});

	it("is refused, unsent, once the event's calendar is not for members alone, and still taken back", async () => {
		const cid = await shownCid();
		await putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'going', cid });
		calendar.state.sent.length = 0;
		calendar.state.policy = { ...READY_POLICY, publicRead: true };
		await expect(
			putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'interested', cid })
		).rejects.toMatchObject({ reason: 'not-private' });
		// Its policy unread: not taken for private.
		calendar.state.policy = READY_POLICY;
		mocks.networkFetch.mockImplementation((input, init) =>
			String(input).includes('getRecord') &&
			decodeURIComponent(String(input)).includes('collection=com.atproto.space.policy')
				? Promise.resolve(new Response('', { status: 502 }))
				: calendar.fetch(input, init)
		);
		await expect(
			putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'interested', cid })
		).rejects.toMatchObject({ reason: 'unchecked' });
		mocks.networkFetch.mockImplementation(calendar.fetch);
		expect(writes().filter(([, nsid]) => nsid === 'com.atproto.space.putRecord')).toEqual([]);
		// Taking an answer back stays open, whatever the policy says.
		calendar.state.policy = { ...READY_POLICY, publicRead: true };
		await deleteMembersOnlyRsvp(bob(), GROUP, 'r1');
		expect(calendar.state.rsvps.size).toBe(0);
	});

	it("shows the event's calendar as no longer private once anyone may read it", async () => {
		calendar.state.policy = { ...READY_POLICY, publicRead: true };
		const page = await readMembersOnlyEventPage(bob(), PINNED, 'r1');
		expect(page?.event).toMatchObject({ name: 'Supper' });
		expect(page?.privacy).toBe('public');
	});

	it("is read at the group's host and their own server, and written through their own session alone", async () => {
		const cid = await shownCid();
		mocks.networkFetch.mockClear();
		const sent: [string, string][] = [];
		const own = bob();
		const caller = {
			...own,
			handle: ((pathname, init) => {
				sent.push([init?.method ?? 'GET', new URL(pathname, 'https://pds.example').pathname]);
				return own.handle(pathname, init);
			}) as typeof own.handle
		};
		await putMembersOnlyRsvp(caller, GROUP, { rkey: 'r1', status: 'going', cid });
		// The write: one POST, through their own session, which goes to their own PDS.
		expect(sent.filter(([, path]) => !path.endsWith('getDelegationToken'))).toEqual([
			['POST', '/xrpc/com.atproto.space.putRecord']
		]);
		const urls = mocks.networkFetch.mock.calls.map(([input]) => new URL(String(input)));
		// Nothing written over the network to any host.
		expect(urls.filter((url) => url.pathname.includes('putRecord'))).toEqual([]);
		// The reads: the event and policy at the group's host, their own answers from their server.
		expect(new Set(urls.map((url) => url.origin))).toEqual(new Set([HOST, MEMBER_PDS]));
		expect(
			urls
				.filter((url) => url.pathname.endsWith('listRecords'))
				.every((url) => url.origin === MEMBER_PDS)
		).toBe(true);
	});

	it('says try again for an outage, ask again for a lost permission, and refused for a refusal', async () => {
		const cid = await shownCid();
		const failing = async (res: Response) => {
			calendar.state.refuse.set('com.atproto.space.putRecord', res);
			return putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'going', cid }).catch(
				(e: RsvpRefused) => e.reason
			);
		};
		expect(await failing(new Response('', { status: 502 }))).toBe('unchecked');
		expect(await failing(Response.json({ error: 'ScopeMissing' }, { status: 403 }))).toBe(
			'no-grant'
		);
		expect(await failing(Response.json({ error: 'InvalidRequest' }, { status: 400 }))).toBe(
			'refused'
		);
	});

	it('cannot be taken back without the guest grant', async () => {
		await expect(deleteMembersOnlyRsvp(bob('atproto'), GROUP, 'r1')).rejects.toMatchObject({
			reason: 'no-grant'
		});
		expect(writes()).toEqual([]);
	});
});

describe('an answer atmo.garden wrote, under a key of its own', () => {
	// atmo.garden gives each answer a fresh key and reads a person's newest.
	const gardenAnswer = (status: string, createdAt: string) => ({
		$type: 'community.lexicon.calendar.rsvp',
		status: `community.lexicon.calendar.rsvp#${status}`,
		subject: { uri: EVENT_URI, cid: ANSWER_CID },
		createdAt
	});

	it('is theirs here, is changed in place, and makes no second answer', async () => {
		calendar.state.rsvps.set(`${BOB}/3lgarden`, gardenAnswer('interested', '2026-11-01T00:00:00Z'));
		expect((await readMembersOnlyEventPage(bob(), PINNED, 'r1'))?.viewerStatus).toBe('interested');
		const cid = await shownCid();
		await putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'going', cid });
		expect(writes().filter(([, nsid]) => nsid === 'com.atproto.space.putRecord')).toEqual([
			[BOB, 'com.atproto.space.putRecord', expect.objectContaining({ rkey: '3lgarden' })]
		]);
		expect([...calendar.state.rsvps.keys()]).toEqual([`${BOB}/3lgarden`]);
		expect((await readMembersOnlyEventPage(bob(), PINNED, 'r1'))?.viewerStatus).toBe('going');
	});

	it('is taken back with every other answer of theirs to the event, and none of another', async () => {
		calendar.state.rsvps.set(`${BOB}/3lolder`, gardenAnswer('going', '2026-11-01T00:00:00Z'));
		calendar.state.rsvps.set(`${BOB}/r1`, gardenAnswer('interested', '2026-11-02T00:00:00Z'));
		const other = {
			...gardenAnswer('going', '2026-11-02T00:00:00Z'),
			subject: { uri: `${CALENDAR}/${GROUP}/community.lexicon.calendar.event/r2`, cid: ANSWER_CID }
		};
		calendar.state.rsvps.set(`${BOB}/3lother`, other);
		await deleteMembersOnlyRsvp(bob(), GROUP, 'r1');
		expect([...calendar.state.rsvps.keys()]).toEqual([`${BOB}/3lother`]);
		expect((await readMembersOnlyEventPage(bob(), PINNED, 'r1'))?.viewerStatus).toBeNull();
	});

	it("writes over no record of another app's under the event's key, and takes none back", async () => {
		// Theirs under the event's key, answering another event.
		const other = {
			...gardenAnswer('going', '2026-11-01T00:00:00Z'),
			subject: { uri: `${CALENDAR}/${GROUP}/community.lexicon.calendar.event/r2`, cid: ANSWER_CID }
		};
		calendar.state.rsvps.set(`${BOB}/r1`, other);
		const cid = await shownCid();
		await putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'going', cid });
		expect(calendar.state.rsvps.get(`${BOB}/r1`)).toEqual(other);
		const fresh = [...calendar.state.rsvps.keys()].filter((key) => key !== `${BOB}/r1`);
		expect(fresh).toHaveLength(1);
		expect(fresh[0]).toMatch(new RegExp(`^${BOB}/[a-z2-7]{13}$`));
		expect((await readMembersOnlyEventPage(bob(), PINNED, 'r1'))?.viewerStatus).toBe('going');
		// Taken back: their answer to this event, not the record under its key.
		await deleteMembersOnlyRsvp(bob(), GROUP, 'r1');
		expect([...calendar.state.rsvps.keys()]).toEqual([`${BOB}/r1`]);
		// With no answer of theirs to the event, nothing at all.
		calendar.state.sent.length = 0;
		await deleteMembersOnlyRsvp(bob(), GROUP, 'r1');
		expect(writes().filter(([, nsid]) => nsid === 'com.atproto.space.deleteRecord')).toEqual([]);
		expect(calendar.state.rsvps.get(`${BOB}/r1`)).toEqual(other);
	});

	it('is found past the first hundred answers they wrote there', async () => {
		// Answers to other events first, as a busy member's repo may list them.
		for (let i = 0; i < 150; i++) {
			calendar.state.rsvps.set(`${BOB}/3lmany${i}`, {
				...gardenAnswer('going', '2026-11-01T00:00:00Z'),
				subject: {
					uri: `${CALENDAR}/${GROUP}/community.lexicon.calendar.event/other${i}`,
					cid: ANSWER_CID
				}
			});
		}
		calendar.state.rsvps.set(`${BOB}/3lgarden`, gardenAnswer('interested', '2026-11-01T00:00:00Z'));
		expect((await readMembersOnlyEventPage(bob(), PINNED, 'r1'))?.viewerStatus).toBe('interested');
		const cid = await shownCid();
		await putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'going', cid });
		expect(writes().filter(([, nsid]) => nsid === 'com.atproto.space.putRecord')).toEqual([
			[BOB, 'com.atproto.space.putRecord', expect.objectContaining({ rkey: '3lgarden' })]
		]);
		expect(calendar.state.rsvps.has(`${BOB}/r1`)).toBe(false);
	});

	it('is neither changed nor taken back when they wrote more answers there than are read', async () => {
		const cid = await shownCid();
		for (let i = 0; i <= 1000; i++) {
			calendar.state.rsvps.set(`${BOB}/3lmany${i}`, {
				...gardenAnswer('going', '2026-11-01T00:00:00Z'),
				subject: {
					uri: `${CALENDAR}/${GROUP}/community.lexicon.calendar.event/other${i}`,
					cid: ANSWER_CID
				}
			});
		}
		calendar.state.rsvps.set(`${BOB}/3lgarden`, gardenAnswer('interested', '2026-11-01T00:00:00Z'));
		const before = calendar.state.rsvps.size;
		await expect(
			putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'going', cid })
		).rejects.toMatchObject({ reason: 'unchecked' });
		await expect(deleteMembersOnlyRsvp(bob(), GROUP, 'r1')).rejects.toMatchObject({
			reason: 'unchecked'
		});
		expect(
			writes().filter(
				([, nsid]) =>
					nsid === 'com.atproto.space.putRecord' || nsid === 'com.atproto.space.deleteRecord'
			)
		).toEqual([]);
		expect(calendar.state.rsvps.size).toBe(before);
	});

	it('is still taken back from their own repo once the host keeps them out', async () => {
		calendar.state.rsvps.set(`${BOB}/r1`, gardenAnswer('going', '2026-11-01T00:00:00Z'));
		calendar.state.readers.clear();
		await deleteMembersOnlyRsvp(bob(), GROUP, 'r1');
		expect(calendar.state.rsvps.size).toBe(0);
	});
});

describe("who is going, on a members-only event's page", () => {
	const answer = (did: string, status: string, event = 'r1') =>
		calendar.state.rsvps.set(`${did}/3l${did.slice(8)}${event}`, {
			$type: 'community.lexicon.calendar.rsvp',
			status: `community.lexicon.calendar.rsvp#${status}`,
			subject: {
				uri: `${CALENDAR}/${GROUP}/community.lexicon.calendar.event/${event}`,
				cid: ANSWER_CID
			},
			createdAt: '2026-11-01T00:00:00.000Z'
		});

	it("is read from each member's own answer, and named without the index learning of them", async () => {
		answer(BOB, 'going');
		answer(CAROL, 'interested');
		answer(DAN, 'notgoing');
		answer(DAN, 'going', 'r2');
		const page = await readMembersOnlyEventPage(bob(), PINNED, 'r1');
		expect(page?.attendees).toMatchObject({
			going: [{ did: BOB, name: BOB }],
			interested: [{ did: CAROL, name: 'Carol', handle: 'carol.test' }],
			goingCount: 1,
			interestedCount: 1
		});
		expect(page?.answersPartial).toBe(false);
		expect(mocks.namePeople).toHaveBeenCalledWith(expect.arrayContaining([BOB, CAROL]), {
			indexedOnly: true
		});
		expect(mocks.namePeople.mock.calls[0][0]).toHaveLength(2);
	});

	it('shows their own answer as just saved, and none from no one', async () => {
		const cid = await shownCid();
		expect((await readMembersOnlyEventPage(bob(), PINNED, 'r1'))?.attendees.goingCount).toBe(0);
		expect(mocks.namePeople).not.toHaveBeenCalled();
		await putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'interested', cid });
		expect((await readMembersOnlyEventPage(bob(), PINNED, 'r1'))?.attendees).toMatchObject({
			interested: [{ did: BOB }],
			goingCount: 0
		});
	});

	it('says there may be more when a member wrote more answers there than are read', async () => {
		for (let i = 0; i <= 1000; i++) answer(CAROL, 'going', `other${i}`);
		const page = await readMembersOnlyEventPage(bob(), PINNED, 'r1');
		expect(page?.answersPartial).toBe(true);
	});

	it("shows the answers read in time, and no longer waits on a member's server that hangs", async () => {
		answer(BOB, 'going');
		answer(CAROL, 'interested');
		const hangs = (input: RequestInfo | URL) =>
			decodeURIComponent(String(input)).includes(`repo=${CAROL}`) &&
			String(input).includes('listRecords');
		mocks.networkFetch.mockImplementation((input, init) =>
			hangs(input) ? new Promise<Response>(() => {}) : calendar.fetch(input, init)
		);
		const started = Date.now();
		const found = await readEventAnswers(personAt(bob()).reader(PINNED), GROUP, 'r1', CALENDAR, {
			waitMs: 200
		});
		expect(Date.now() - started).toBeLessThan(2000);
		expect([...found.byMember]).toEqual([[BOB, 'going']]);
		expect(found.partial).toBe(true);
	});

	it("reads a few members' answers at a time", async () => {
		for (let i = 0; i < 20; i++) answer(`did:plc:member${i}`, 'going');
		let inFlight = 0;
		let most = 0;
		mocks.networkFetch.mockImplementation(async (input, init) => {
			const theirs = String(input).includes('listRecords');
			if (theirs) most = Math.max(most, ++inFlight);
			try {
				await new Promise((resolve) => setTimeout(resolve, 5));
				return await calendar.fetch(input, init);
			} finally {
				if (theirs) inFlight--;
			}
		});
		const found = await readEventAnswers(personAt(bob()).reader(PINNED), GROUP, 'r1', CALENDAR, {
			atOnce: 4
		});
		expect(found.byMember.size).toBe(20);
		expect(found.partial).toBe(false);
		expect(most).toBeLessThanOrEqual(4);
	});

	it("says there may be more when a member's answers or the list of writers could not be read", async () => {
		answer(CAROL, 'going');
		calendar.state.refuse.set('com.atproto.space.listWriters', new Response('', { status: 502 }));
		const page = await readMembersOnlyEventPage(bob(), PINNED, 'r1');
		expect(page?.event).toMatchObject({ name: 'Supper' });
		expect(page?.answersPartial).toBe(true);
	});
});
