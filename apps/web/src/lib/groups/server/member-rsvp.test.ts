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
import { createSpaceRepo } from '@atmo-dev/groups/space';
import * as TID from '@atcute/tid';
import { forgetGroups, groups } from './groups';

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
		await expect(deleteMembersOnlyRsvp(bob('atproto'), GROUP, 'r1')).rejects.toMatchObject({
			reason: 'no-grant'
		});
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
		// The page says so too.
		expect((await readMembersOnlyEventPage(bob(), PINNED, 'r1'))?.privacy).toBe('public');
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

	it("reads the event at the group's host as pinned, the answer the page showed at their server, and lists none", async () => {
		const cid = await shownCid();
		const reads = async (answer?: string) => {
			mocks.networkFetch.mockClear();
			await putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'going', cid, answer });
			const urls = mocks.networkFetch.mock.calls.map(([input]) => new URL(String(input)));
			const origins = (method: string) =>
				new Set(urls.filter((url) => url.pathname.endsWith(method)).map((url) => url.origin));
			return { get: origins('getRecord'), list: origins('listRecords') };
		};
		expect(await reads()).toEqual({ get: new Set([HOST]), list: new Set() });
		expect(await reads('3lgarden')).toEqual({ get: new Set([HOST, MEMBER_PDS]), list: new Set() });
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
});

describe('an event a member posted in the calendar, as atmo.garden lets any member', () => {
	const ALICE = 'did:plc:alice';
	const MALLORY = 'did:plc:mallory';
	const PICNIC = '3lpicnic';
	const PICNIC_URI = `${CALENDAR}/${ALICE}/community.lexicon.calendar.event/${PICNIC}`;
	/** As atmo.garden's saveEvent writes it: in the member's own repo in the calendar. */
	const posts = (did: string, rkey: string, value: Record<string, unknown>) =>
		createSpaceRepo({ did, handle: calendar.personHandle(did) }).put(
			CALENDAR,
			'community.lexicon.calendar.event',
			rkey,
			value
		);
	const asked = () =>
		mocks.networkFetch.mock.calls.map(([input]) => decodeURIComponent(String(input)));

	beforeEach(async () => {
		await posts(ALICE, PICNIC, event('Picnic'));
		calendar.state.sent.length = 0;
	});

	it('is shown by its author, hosted by them, answered as atmo.garden answers it, and taken back', async () => {
		const page = await readMembersOnlyEventPage(bob(), PINNED, PICNIC, ALICE);
		expect(page).toMatchObject({
			event: { name: 'Picnic', did: ALICE, rkey: PICNIC, uri: PICNIC_URI },
			host: { did: ALICE }
		});
		const cid = page!.event.cid!;
		calendar.state.sent.length = 0;
		const key = await putMembersOnlyRsvp(bob(), GROUP, {
			rkey: PICNIC,
			author: ALICE,
			status: 'going',
			cid
		});
		// The subject atmo.garden's rsvp writes: the event's space address by its author, and its CID.
		expect(writes()).toEqual([
			[
				BOB,
				'com.atproto.space.putRecord',
				expect.objectContaining({
					rkey: key,
					record: expect.objectContaining({ subject: { uri: PICNIC_URI, cid } })
				})
			]
		]);
		// A TID of its own, the same each time, and never the event's key, which the group's event
		// under that key answers under.
		expect(TID.validate(key)).toBe(true);
		expect(key).not.toBe(PICNIC);
		expect(
			await putMembersOnlyRsvp(bob(), GROUP, {
				rkey: PICNIC,
				author: ALICE,
				status: 'interested',
				cid
			})
		).toBe(key);
		expect((await readMembersOnlyEventPage(bob(), PINNED, PICNIC, ALICE))?.viewerStatus).toBe(
			'interested'
		);
		await deleteMembersOnlyRsvp(bob(), GROUP, PICNIC, ALICE);
		expect(calendar.state.rsvps.size).toBe(0);
	});

	it("is kept apart from the group's own event under the same key, and counts atmo.garden's answers", async () => {
		calendar.state.events.set(PICNIC, event('Group picnic'));
		const groupCid = (await readMembersOnlyEventPage(bob(), PINNED, PICNIC))!.event.cid!;
		const theirCid = (await readMembersOnlyEventPage(bob(), PINNED, PICNIC, ALICE))!.event.cid!;
		await putMembersOnlyRsvp(bob(), GROUP, { rkey: PICNIC, status: 'going', cid: groupCid });
		await putMembersOnlyRsvp(bob(), GROUP, {
			rkey: PICNIC,
			author: ALICE,
			status: 'notgoing',
			cid: theirCid
		});
		// Carol answered in atmo.garden, under a fresh key.
		calendar.state.rsvps.set(`${CAROL}/3lgarden`, {
			$type: 'community.lexicon.calendar.rsvp',
			status: 'community.lexicon.calendar.rsvp#going',
			subject: { uri: PICNIC_URI, cid: theirCid },
			createdAt: '2026-11-01T00:00:00.000Z'
		});
		expect((await readMembersOnlyEventPage(bob(), PINNED, PICNIC))?.viewerStatus).toBe('going');
		const theirs = await readMembersOnlyEventPage(bob(), PINNED, PICNIC, ALICE);
		expect(theirs).toMatchObject({
			viewerStatus: 'notgoing',
			attendees: { going: [{ did: CAROL }], goingCount: 1 }
		});
		await deleteMembersOnlyRsvp(bob(), GROUP, PICNIC, ALICE);
		expect([...calendar.state.rsvps.keys()].sort()).toEqual([
			`${BOB}/${PICNIC}`,
			`${CAROL}/3lgarden`
		]);
	});

	it('is not there, alike, in a repo the calendar does not list as a writer, which is never asked', async () => {
		await posts(MALLORY, PICNIC, event('Picnic'));
		calendar.state.offWriters.add(MALLORY);
		await posts(ALICE, '3lnostart', {
			$type: 'community.lexicon.calendar.event',
			name: 'No start'
		});
		calendar.state.sent.length = 0;
		mocks.networkFetch.mockClear();
		for (const [author, rkey] of [
			[MALLORY, PICNIC],
			[ALICE, '3lmadeup'],
			[ALICE, '3lnostart'],
			['not-a-did', PICNIC]
		]) {
			expect(await readMembersOnlyEventPage(bob(), PINNED, rkey, author)).toBeNull();
			await expect(
				putMembersOnlyRsvp(bob(), GROUP, { rkey, author, status: 'going', cid: ANSWER_CID })
			).rejects.toMatchObject({ reason: 'no-event' });
		}
		expect(asked().filter((url) => url.includes(MALLORY))).toEqual([]);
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

	it('is theirs here, is changed in place by the key the page shows, and makes no second answer', async () => {
		calendar.state.rsvps.set(`${BOB}/3lgarden`, gardenAnswer('interested', '2026-11-01T00:00:00Z'));
		const shown = await readMembersOnlyEventPage(bob(), PINNED, 'r1');
		expect(shown).toMatchObject({ viewerStatus: 'interested', viewerKey: '3lgarden' });
		const cid = shown!.event.cid!;
		await putMembersOnlyRsvp(bob(), GROUP, {
			rkey: 'r1',
			status: 'going',
			cid,
			answer: '3lgarden'
		});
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

	it('takes no key from the page that is not their answer to the event, and writes over nothing else', async () => {
		// Theirs, answering another event.
		const other = {
			...gardenAnswer('going', '2026-11-01T00:00:00Z'),
			subject: { uri: `${CALENDAR}/${GROUP}/community.lexicon.calendar.event/r2`, cid: ANSWER_CID }
		};
		calendar.state.rsvps.set(`${BOB}/3lother`, other);
		const cid = await shownCid();
		for (const answer of ['3lother', '3lnothing']) {
			await putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'going', cid, answer });
		}
		expect(calendar.state.rsvps.get(`${BOB}/3lother`)).toEqual(other);
		expect([...calendar.state.rsvps.keys()].sort()).toEqual([`${BOB}/3lother`, `${BOB}/r1`]);
	});

	it('takes back their answer to this event, and none of another under its key', async () => {
		const other = {
			...gardenAnswer('going', '2026-11-01T00:00:00Z'),
			subject: { uri: `${CALENDAR}/${GROUP}/community.lexicon.calendar.event/r2`, cid: ANSWER_CID }
		};
		calendar.state.rsvps.set(`${BOB}/r1`, other);
		calendar.state.rsvps.set(`${BOB}/3lgarden`, gardenAnswer('going', '2026-11-01T00:00:00Z'));
		await deleteMembersOnlyRsvp(bob(), GROUP, 'r1');
		expect([...calendar.state.rsvps.keys()]).toEqual([`${BOB}/r1`]);
		// With no answer of theirs to the event, nothing at all.
		calendar.state.sent.length = 0;
		await deleteMembersOnlyRsvp(bob(), GROUP, 'r1');
		expect(writes().filter(([, nsid]) => nsid === 'com.atproto.space.deleteRecord')).toEqual([]);
		expect(calendar.state.rsvps.get(`${BOB}/r1`)).toEqual(other);
	});

	it('is not taken back when they wrote more answers there than are read', async () => {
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
		await expect(deleteMembersOnlyRsvp(bob(), GROUP, 'r1')).rejects.toMatchObject({
			reason: 'unchecked'
		});
		expect(writes().filter(([, nsid]) => nsid === 'com.atproto.space.deleteRecord')).toEqual([]);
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
		// Theirs, as just read, and everyone else's.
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
		const found = await readEventAnswers(groups().person(bob()).reader(PINNED), GROUP, CALENDAR, {
			event: EVENT_URI,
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
		const found = await readEventAnswers(groups().person(bob()).reader(PINNED), GROUP, CALENDAR, {
			event: EVENT_URI,
			atOnce: 4
		});
		expect(found.byMember.size).toBe(20);
		expect(found.partial).toBe(false);
		expect(most).toBeLessThanOrEqual(4);
	});

	it("reads the viewer's own answers once, and says there may be more when that read fails", async () => {
		answer(BOB, 'going');
		answer(CAROL, 'interested');
		const ownReads = () =>
			mocks.networkFetch.mock.calls.filter(([input]) => {
				const url = decodeURIComponent(String(input));
				return url.includes('listRecords') && url.includes(`repo=${BOB}`);
			}).length;
		const page = await readMembersOnlyEventPage(bob(), PINNED, 'r1');
		expect(page?.attendees).toMatchObject({ goingCount: 1, interestedCount: 1 });
		expect(ownReads()).toBe(1);
		mocks.networkFetch.mockImplementation((input, init) =>
			decodeURIComponent(String(input)).includes(`repo=${BOB}`)
				? Promise.resolve(new Response('', { status: 502 }))
				: calendar.fetch(input, init)
		);
		expect(await readMembersOnlyEventPage(bob(), PINNED, 'r1')).toMatchObject({
			viewerStatus: null,
			attendees: { goingCount: 0, interestedCount: 1 },
			answersPartial: true
		});
	});

	it("says there may be more when a member's answers or the list of writers could not be read", async () => {
		answer(CAROL, 'going');
		calendar.state.refuse.set('com.atproto.space.listWriters', new Response('', { status: 502 }));
		const page = await readMembersOnlyEventPage(bob(), PINNED, 'r1');
		expect(page?.event).toMatchObject({ name: 'Supper' });
		expect(page?.answersPartial).toBe(true);
	});
});
