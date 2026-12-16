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
	LISTING_SCOPE,
	PINNED,
	READY_POLICY
} from './__fixtures__/group-calendar';
import { createSpaceRepo, recordCid } from '@atmo-dev/groups/space';
import * as TID from '@atcute/tid';
import { forgetGroups, groups } from './groups';

const mocks = vi.hoisted(() => ({
	networkFetch: vi.fn<typeof fetch>(),
	namePeople: vi.fn(),
	/** Accounts whose DID is not found, as while the directory is down. */
	unresolvable: new Set<string>()
}));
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
			resolve: async (did: string) => {
				if (mocks.unresolvable.has(did)) throw new Error('no DID document');
				return { did, handle: 'handle.invalid', pds: pds(did) };
			}
		})
	};
});

import {
	LISTED_ANSWERS_LIMIT,
	OWN_PAGES_MAX,
	readEventAnswers,
	readListedEventAnswers
} from './calendar-read';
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
	calendar.state.sent.filter(([, nsid]) =>
		['createRecord', 'putRecord', 'deleteRecord'].some((write) => nsid.endsWith(`.${write}`))
	);

beforeEach(() => {
	vi.resetAllMocks();
	mocks.unresolvable.clear();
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
	it('goes into their own repo in the calendar space under a fresh TID, naming the event as they saw it', async () => {
		const cid = await shownCid();
		const key = await putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'going', cid });
		expect(TID.validate(key)).toBe(true);
		expect(key).not.toBe('r1');
		expect(writes()).toEqual([
			[
				BOB,
				'com.atproto.space.createRecord',
				{
					space: CALENDAR,
					repo: BOB,
					collection: 'community.lexicon.calendar.rsvp',
					rkey: key,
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
		expect(writes()).toEqual([]);
		// Taking an answer back stays open, whatever the policy says.
		calendar.state.policy = { ...READY_POLICY, publicRead: true };
		await deleteMembersOnlyRsvp(bob(), GROUP, 'r1');
		expect(calendar.state.rsvps.size).toBe(0);
	});

	it("reads the event and its policy at the group's host as pinned, and their answers with their own sign-in", async () => {
		const cid = await shownCid();
		const reads = async () => {
			mocks.networkFetch.mockClear();
			calendar.state.sent.length = 0;
			await putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'going', cid });
			const urls = mocks.networkFetch.mock.calls.map(([input]) => new URL(String(input)));
			const origins = (method: string) =>
				new Set(urls.filter((url) => url.pathname.endsWith(method)).map((url) => url.origin));
			const own = calendar.state.sent.filter(
				([, nsid]) => nsid === 'com.atproto.space.listRecords'
			);
			return { get: origins('getRecord'), list: origins('listRecords'), own: own.length };
		};
		// A create, then a put: the same reads.
		expect(await reads()).toEqual({ get: new Set([HOST]), list: new Set(), own: 1 });
		expect(await reads()).toEqual({ get: new Set([HOST]), list: new Set(), own: 1 });
	});

	it('says try again for an outage, ask again for a lost permission, and refused for a refusal', async () => {
		const cid = await shownCid();
		const failing = async (res: Response) => {
			calendar.state.refuse.set('com.atproto.space.createRecord', res);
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

	it('is refused, unsent, when their answers there are not read, rather than risk a second one', async () => {
		const cid = await shownCid();
		const refusedBy = async (res: Response) => {
			calendar.state.ownPage = () => res.clone();
			return putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'going', cid }).catch(
				(e: RsvpRefused) => e.reason
			);
		};
		expect(await refusedBy(new Response('busy', { status: 502 }))).toBe('unchecked');
		expect(await refusedBy(Response.json({ error: 'NotAuthorized' }, { status: 403 }))).toBe(
			'unchecked'
		);
		expect(await refusedBy(Response.json({ error: 'ScopeMissing' }, { status: 403 }))).toBe(
			'no-grant'
		);
		expect(writes()).toEqual([]);
		expect(calendar.state.rsvps.size).toBe(0);
	});

	it('saved from two pages at once makes two answers, of which the newest shows and counts, until the next save', async () => {
		const cid = await shownCid();
		// Both saves list before either writes.
		let bothAsked!: () => void;
		const asked = new Promise<void>((resolve) => (bothAsked = resolve));
		let lists = 0;
		const tab = () => ({
			...bob(),
			handle: async (pathname: string, init: RequestInit) => {
				if (pathname.includes('com.atproto.space.listRecords')) {
					if (++lists === 2) bothAsked();
					await asked;
				}
				return calendar.personHandle(BOB)(pathname, init);
			}
		});
		const keys = await Promise.all([
			putMembersOnlyRsvp(tab(), GROUP, { rkey: 'r1', status: 'going', cid }),
			putMembersOnlyRsvp(tab(), GROUP, { rkey: 'r1', status: 'going', cid })
		]);
		expect(new Set(keys).size).toBe(2);
		expect(calendar.state.rsvps.size).toBe(2);
		// Made at once: the later key is the newer.
		const [older, newest] = keys.toSorted();
		const page = await readMembersOnlyEventPage(bob(), PINNED, 'r1');
		expect(page).toMatchObject({
			viewerStatus: 'going',
			viewerKey: newest,
			attendees: { going: [{ did: BOB }], goingCount: 1 }
		});
		calendar.state.sent.length = 0;
		expect(await putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'interested', cid })).toBe(
			newest
		);
		expect(writes()).toEqual([
			[BOB, 'com.atproto.space.putRecord', expect.objectContaining({ rkey: newest })],
			[BOB, 'com.atproto.space.deleteRecord', expect.objectContaining({ rkey: older })]
		]);
		expect([...calendar.state.rsvps.keys()]).toEqual([`${BOB}/${newest}`]);
		expect(await readMembersOnlyEventPage(bob(), PINNED, 'r1')).toMatchObject({
			viewerStatus: 'interested',
			attendees: { goingCount: 0, interestedCount: 1 }
		});
		await deleteMembersOnlyRsvp(bob(), GROUP, 'r1');
		expect(calendar.state.rsvps.size).toBe(0);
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
				'com.atproto.space.createRecord',
				expect.objectContaining({
					rkey: key,
					record: expect.objectContaining({ subject: { uri: PICNIC_URI, cid } })
				})
			]
		]);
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
		const toGroups = await putMembersOnlyRsvp(bob(), GROUP, {
			rkey: PICNIC,
			status: 'going',
			cid: groupCid
		});
		const toTheirs = await putMembersOnlyRsvp(bob(), GROUP, {
			rkey: PICNIC,
			author: ALICE,
			status: 'notgoing',
			cid: theirCid
		});
		expect(toTheirs).not.toBe(toGroups);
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
			`${BOB}/${toGroups}`,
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

	it('is theirs here, is changed in place under its own key, found by what it answers, and makes no second answer', async () => {
		calendar.state.rsvps.set(`${BOB}/3lgarden`, gardenAnswer('interested', '2026-11-01T00:00:00Z'));
		const shown = await readMembersOnlyEventPage(bob(), PINNED, 'r1');
		expect(shown).toMatchObject({ viewerStatus: 'interested', viewerKey: '3lgarden' });
		const cid = shown!.event.cid!;
		expect(await putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'going', cid })).toBe(
			'3lgarden'
		);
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

	it('takes back a record of theirs naming the event that this site does not count', async () => {
		// Not an answer this site counts, but another app may.
		calendar.state.rsvps.set(`${BOB}/3lodd`, {
			...gardenAnswer('going', '2026-11-01T00:00:00Z'),
			status: 'community.lexicon.calendar.rsvp#maybe'
		});
		calendar.state.rsvps.set(`${BOB}/3lbadcid`, {
			...gardenAnswer('going', '2026-11-02T00:00:00Z'),
			subject: { uri: EVENT_URI, cid: 'not-a-cid' }
		});
		expect((await readMembersOnlyEventPage(bob(), PINNED, 'r1'))?.viewerStatus).toBeNull();
		await deleteMembersOnlyRsvp(bob(), GROUP, 'r1');
		expect(calendar.state.rsvps.size).toBe(0);
	});

	it('with several of theirs to the event, changes the newest and deletes the rest, none of another', async () => {
		calendar.state.rsvps.set(`${BOB}/3lolder`, gardenAnswer('going', '2026-11-01T00:00:00Z'));
		calendar.state.rsvps.set(`${BOB}/3lnewer`, gardenAnswer('interested', '2026-11-02T00:00:00Z'));
		calendar.state.rsvps.set(`${BOB}/3lodd`, {
			...gardenAnswer('going', '2026-11-03T00:00:00Z'),
			status: 'community.lexicon.calendar.rsvp#maybe'
		});
		const other = {
			...gardenAnswer('going', '2026-11-01T00:00:00Z'),
			subject: { uri: `${CALENDAR}/${GROUP}/community.lexicon.calendar.event/r2`, cid: ANSWER_CID }
		};
		calendar.state.rsvps.set(`${BOB}/3lother`, other);
		const cid = await shownCid();
		expect(await putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'notgoing', cid })).toBe(
			'3lnewer'
		);
		expect([...calendar.state.rsvps.keys()].sort()).toEqual([`${BOB}/3lnewer`, `${BOB}/3lother`]);
		expect(calendar.state.rsvps.get(`${BOB}/3lother`)).toEqual(other);
		expect((await readMembersOnlyEventPage(bob(), PINNED, 'r1'))?.viewerStatus).toBe('notgoing');
	});

	it('changed while two of theirs are dated after now, shows the change, the other gone', async () => {
		// Dated after now, as by an app whose clock runs ahead.
		calendar.state.rsvps.set(`${BOB}/3lahead1`, gardenAnswer('going', '2099-01-01T00:00:00Z'));
		calendar.state.rsvps.set(`${BOB}/3lahead2`, gardenAnswer('interested', '2099-01-02T00:00:00Z'));
		const cid = await shownCid();
		expect(await putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'notgoing', cid })).toBe(
			'3lahead2'
		);
		expect([...calendar.state.rsvps.keys()]).toEqual([`${BOB}/3lahead2`]);
		expect((await readMembersOnlyEventPage(bob(), PINNED, 'r1'))?.viewerStatus).toBe('notgoing');
	});

	it.each<[string, (cid: string) => ReturnType<typeof bob>]>([
		[
			'their server does not delete it',
			() => {
				calendar.state.refuse.set(
					'com.atproto.space.deleteRecord',
					new Response('busy', { status: 502 })
				);
				return bob();
			}
		],
		[
			'it changed since it was read',
			() => ({
				...bob(),
				// Changed just after the listing.
				handle: async (pathname: string, init: RequestInit) => {
					const answer = await calendar.personHandle(BOB)(pathname, init);
					if (pathname.includes('com.atproto.space.listRecords')) {
						calendar.state.rsvps.set(
							`${BOB}/3lolder`,
							gardenAnswer('notgoing', '2026-11-01T00:00:00Z')
						);
					}
					return answer;
				}
			})
		]
	])(
		'is saved, and says another of theirs to the event is left, when %s, which goes with the next save',
		async (_, given) => {
			calendar.state.rsvps.set(`${BOB}/3lolder`, gardenAnswer('going', '2026-11-01T00:00:00Z'));
			calendar.state.rsvps.set(
				`${BOB}/3lnewer`,
				gardenAnswer('interested', '2026-11-02T00:00:00Z')
			);
			const cid = await shownCid();
			await expect(
				putMembersOnlyRsvp(given(cid), GROUP, { rkey: 'r1', status: 'notgoing', cid })
			).rejects.toMatchObject({ reason: 'not-cleaned' });
			expect(calendar.state.rsvps.get(`${BOB}/3lnewer`)?.status).toBe(
				'community.lexicon.calendar.rsvp#notgoing'
			);
			expect(calendar.state.rsvps.has(`${BOB}/3lolder`)).toBe(true);
			expect((await readMembersOnlyEventPage(bob(), PINNED, 'r1'))?.viewerStatus).toBe('notgoing');
			calendar.state.refuse.delete('com.atproto.space.deleteRecord');
			expect(await putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'going', cid })).toBe(
				'3lnewer'
			);
			expect([...calendar.state.rsvps.keys()]).toEqual([`${BOB}/3lnewer`]);
		}
	);

	it('says so when one of theirs dated after now is left, and the page shows that one, until the next save', async () => {
		// A fixed clock, so both are dated after now.
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-12-14T12:00:00.000Z'));
		try {
			calendar.state.rsvps.set(`${BOB}/3lahead1`, gardenAnswer('going', '2099-01-01T00:00:00Z'));
			calendar.state.rsvps.set(
				`${BOB}/3lahead2`,
				gardenAnswer('interested', '2099-01-02T00:00:00Z')
			);
			const cid = await shownCid();
			calendar.state.refuse.set(
				'com.atproto.space.deleteRecord',
				new Response('busy', { status: 502 })
			);
			await expect(
				putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'notgoing', cid })
			).rejects.toMatchObject({ reason: 'not-cleaned' });
			// Saved, but the one left is newer and shows.
			expect(calendar.state.rsvps.get(`${BOB}/3lahead2`)).toMatchObject({
				status: 'community.lexicon.calendar.rsvp#notgoing',
				createdAt: '2026-12-14T12:00:00.000Z'
			});
			expect(await readMembersOnlyEventPage(bob(), PINNED, 'r1')).toMatchObject({
				viewerStatus: 'going',
				viewerKey: '3lahead1',
				attendees: { going: [{ did: BOB }], goingCount: 1 }
			});
			calendar.state.refuse.delete('com.atproto.space.deleteRecord');
			await putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'notgoing', cid });
			expect([...calendar.state.rsvps.keys()]).toEqual([`${BOB}/3lahead1`]);
			expect(await readMembersOnlyEventPage(bob(), PINNED, 'r1')).toMatchObject({
				viewerStatus: 'notgoing',
				attendees: { goingCount: 0 }
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it("writes over none of their answers to another event, under any key, the event's own included", async () => {
		const other = {
			...gardenAnswer('going', '2026-11-01T00:00:00Z'),
			subject: { uri: `${CALENDAR}/${GROUP}/community.lexicon.calendar.event/r2`, cid: ANSWER_CID }
		};
		calendar.state.rsvps.set(`${BOB}/r1`, other);
		calendar.state.rsvps.set(`${BOB}/3lother`, other);
		const cid = await shownCid();
		const save = () => putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'going', cid });
		const key = await save();
		expect(key).not.toBe('r1');
		expect(await save()).toBe(key);
		expect(calendar.state.rsvps.get(`${BOB}/r1`)).toEqual(other);
		expect(calendar.state.rsvps.get(`${BOB}/3lother`)).toEqual(other);
		expect(calendar.state.rsvps.size).toBe(3);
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

	it.each<[string, () => Response, string]>([
		[
			'their server refuses the next delete',
			() => Response.json({ error: 'ScopeMissing' }, { status: 403 }),
			'no-grant'
		],
		['their server is down for the next', () => new Response('busy', { status: 502 }), 'unchecked']
	])('says only part was removed, not that nothing changed, when %s', async (_, second, alone) => {
		calendar.state.rsvps.set(`${BOB}/3lgarden`, gardenAnswer('going', '2026-11-02T00:00:00Z'));
		calendar.state.rsvps.set(`${BOB}/3lother`, gardenAnswer('going', '2026-11-01T00:00:00Z'));
		// The first delete goes, the second fails.
		const failing = (from: number) => {
			let deletes = 0;
			return {
				...bob(),
				handle: async (pathname: string, init: RequestInit) =>
					pathname.includes('com.atproto.space.deleteRecord') && ++deletes >= from
						? second()
						: calendar.personHandle(BOB)(pathname, init)
			};
		};
		const partly = deleteMembersOnlyRsvp(failing(2), GROUP, 'r1');
		await expect(partly).rejects.toMatchObject({ reason: 'partly-removed' });
		await expect(partly).rejects.toThrow(/Try again to remove the rest/);
		expect([...calendar.state.rsvps.keys()]).toEqual([`${BOB}/3lgarden`]);
		// The first delete fails: the plain refusal.
		await expect(deleteMembersOnlyRsvp(failing(1), GROUP, 'r1')).rejects.toMatchObject({
			reason: alone
		});
		// Tried again, the rest goes.
		await deleteMembersOnlyRsvp(bob(), GROUP, 'r1');
		expect(calendar.state.rsvps.size).toBe(0);
	});

	describe('read from their own server, whatever the group host says', () => {
		const another = {
			...gardenAnswer('going', '2026-11-01T00:00:00Z'),
			subject: { uri: `${CALENDAR}/${GROUP}/community.lexicon.calendar.event/r2`, cid: ANSWER_CID }
		};
		const deletes = () => writes().filter(([, nsid]) => nsid === 'com.atproto.space.deleteRecord');
		const hostSays = {
			'still in the group': () => {},
			'taken out of the group': () => calendar.state.readers.clear(),
			'the calendar is gone': () => {
				calendar.state.policy = null;
			},
			'the group is not found': () => mocks.unresolvable.add(GROUP)
		};

		it.each(Object.entries(hostSays))(
			'%s: takes back each answer of theirs to the event, under any key, asking the host nothing',
			async (_, setUp) => {
				// Under r1, another app's answer to another event; two of theirs under other keys.
				calendar.state.rsvps.set(`${BOB}/r1`, another);
				calendar.state.rsvps.set(`${BOB}/3lgarden`, gardenAnswer('going', '2026-11-02T00:00:00Z'));
				calendar.state.rsvps.set(`${BOB}/3lother`, gardenAnswer('going', '2026-11-01T00:00:00Z'));
				setUp();
				calendar.state.sent.length = 0;
				mocks.networkFetch.mockClear();
				await deleteMembersOnlyRsvp(bob(), GROUP, 'r1');
				expect([...calendar.state.rsvps.keys()]).toEqual([`${BOB}/r1`]);
				expect(calendar.state.rsvps.get(`${BOB}/r1`)).toEqual(another);
				// Each is read again before its delete; nothing goes to the host.
				const again = (rkey: string) =>
					[BOB, 'com.atproto.space.getRecord', expect.objectContaining({ rkey })] as const;
				expect(calendar.state.sent).toEqual([
					[
						BOB,
						'com.atproto.space.listRecords',
						expect.objectContaining({
							space: CALENDAR,
							repo: BOB,
							collection: 'community.lexicon.calendar.rsvp'
						})
					],
					again('3lother'),
					[BOB, 'com.atproto.space.deleteRecord', expect.objectContaining({ rkey: '3lother' })],
					again('3lgarden'),
					[BOB, 'com.atproto.space.deleteRecord', expect.objectContaining({ rkey: '3lgarden' })]
				]);
				expect(mocks.networkFetch).not.toHaveBeenCalled();
			}
		);

		it('is refused, and deletes nothing, when their own server does not give their answers', async () => {
			calendar.state.rsvps.set(`${BOB}/r1`, gardenAnswer('going', '2026-11-01T00:00:00Z'));
			const refusedBy = async (answer: Response) => {
				calendar.state.refuse.set('com.atproto.space.listRecords', answer);
				return deleteMembersOnlyRsvp(bob(), GROUP, 'r1').catch((e: RsvpRefused) => e.reason);
			};
			expect(await refusedBy(new Response('busy', { status: 502 }))).toBe('unchecked');
			expect(await refusedBy(Response.json({ error: 'SpaceNotFound' }, { status: 400 }))).toBe(
				'refused'
			);
			expect(await refusedBy(Response.json({ error: 'ScopeMissing' }, { status: 403 }))).toBe(
				'no-grant'
			);
			expect(deletes()).toEqual([]);
			expect(calendar.state.rsvps.size).toBe(1);
		});
	});
});

describe('their own answers, read whole before any of them is changed or taken back', () => {
	const RSVP = 'community.lexicon.calendar.rsvp';
	const answerTo = (to: string, status = 'going', createdAt = '2026-11-01T00:00:00.000Z') => ({
		$type: RSVP,
		status: `${RSVP}#${status}`,
		subject: {
			uri: `${CALENDAR}/${GROUP}/community.lexicon.calendar.event/${to}`,
			cid: ANSWER_CID
		},
		createdAt
	});
	const lists = () =>
		calendar.state.sent.filter(([, nsid]) => nsid === 'com.atproto.space.listRecords');
	/** The cursor after the first page: its last record's address. */
	const FIRST_CURSOR = `${CALENDAR}/${BOB}/${RSVP}/3lm051`;

	// 152 records, 100 a page: an answer to the event on the first page and one on the second.
	beforeEach(() => {
		calendar.state.rsvps.set(`${BOB}/3lzfirst`, answerTo('r1', 'going', '2026-11-02T00:00:00Z'));
		for (let i = 0; i < 150; i++) {
			calendar.state.rsvps.set(`${BOB}/3lm${String(i).padStart(3, '0')}`, answerTo(`other${i}`));
		}
		calendar.state.rsvps.set(`${BOB}/3lasecond`, answerTo('r1', 'interested'));
	});

	it('are found on every page, for a save to leave one answer and Remove to take back all', async () => {
		const cid = await shownCid();
		calendar.state.sent.length = 0;
		expect(await putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'notgoing', cid })).toBe(
			'3lzfirst'
		);
		expect(lists().map(([, , query]) => [query.limit, query.cursor ?? null])).toEqual([
			['100', null],
			['100', FIRST_CURSOR]
		]);
		expect(calendar.state.rsvps.has(`${BOB}/3lasecond`)).toBe(false);
		calendar.state.rsvps.set(`${BOB}/3lasecond`, answerTo('r1', 'interested'));
		await deleteMembersOnlyRsvp(bob(), GROUP, 'r1');
		expect(calendar.state.rsvps.size).toBe(150);
		expect(calendar.state.rsvps.has(`${BOB}/3lzfirst`)).toBe(false);
	});

	type Page = Record<string, unknown> & { records: Record<string, unknown>[] };
	it.each<[string, (page: Page, first: Page) => Record<string, unknown> | Response]>([
		['an outage', () => new Response('busy', { status: 502 })],
		['"nothing there"', () => Response.json({ error: 'RecordNotFound' }, { status: 400 })],
		['no list of records', () => ({})],
		['a cursor that comes round again', (page) => ({ ...page, cursor: FIRST_CURSOR })],
		['an empty page that names a further one', () => ({ records: [], cursor: 'more' })],
		['a cursor that is no string', (page) => ({ ...page, cursor: 7 })],
		[
			'a record without its CID',
			(page) => ({
				...page,
				records: page.records.map((record) => ({ ...record, cid: undefined }))
			})
		],
		[
			"a value that is not its CID's",
			(page) => ({
				...page,
				records: page.records.map((record) => ({ ...record, cid: ANSWER_CID }))
			})
		],
		[
			'the answer to the event from the first page again',
			(page, first) => ({ ...page, records: [...page.records, first.records[0]] })
		]
	])(
		'are not taken as read, so nothing changes, with %s after a page with an answer to the event',
		async (_, second) => {
			const cid = await shownCid();
			let first!: Page;
			calendar.state.ownPage = (n, page) => {
				if (n === 0) first = page as Page;
				return n === 1 ? second(page as Page, first) : page;
			};
			const before = new Map(calendar.state.rsvps);
			calendar.state.sent.length = 0;
			await expect(deleteMembersOnlyRsvp(bob(), GROUP, 'r1')).rejects.toMatchObject({
				reason: 'unchecked'
			});
			await expect(
				putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'notgoing', cid })
			).rejects.toMatchObject({ reason: 'unchecked' });
			expect(writes()).toEqual([]);
			expect(calendar.state.rsvps).toEqual(before);
		}
	);

	it('are not taken as read past the most pages a listing of the most answers takes', async () => {
		const value = answerTo('elsewhere');
		const cid = await recordCid(value);
		// A server that never ends: one record a page, always a cursor.
		calendar.state.ownPage = (n) => ({
			records: [{ collection: RSVP, rkey: `3lpage${String(n).padStart(4, '0')}`, cid, value }],
			cursor: `page${n}`
		});
		calendar.state.sent.length = 0;
		await expect(deleteMembersOnlyRsvp(bob(), GROUP, 'r1')).rejects.toMatchObject({
			reason: 'unchecked'
		});
		expect(lists()).toHaveLength(OWN_PAGES_MAX);
		expect(writes()).toEqual([]);
	});

	it('are none when the first page says there is nothing there', async () => {
		calendar.state.rsvps.clear();
		calendar.state.ownPage = (n, page) =>
			n === 0 ? Response.json({ error: 'RepoNotFound' }, { status: 400 }) : page;
		await deleteMembersOnlyRsvp(bob(), GROUP, 'r1');
		expect(writes()).toEqual([]);
		const cid = await shownCid();
		const key = await putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'going', cid });
		expect([...calendar.state.rsvps.keys()]).toEqual([`${BOB}/${key}`]);
	});
});

describe('the most answers of theirs in the calendar that atmo reads', () => {
	const RSVP = 'community.lexicon.calendar.rsvp';
	const answerTo = (to: string, status = 'going') => ({
		$type: RSVP,
		status: `${RSVP}#${status}`,
		subject: {
			uri: `${CALENDAR}/${GROUP}/community.lexicon.calendar.event/${to}`,
			cid: ANSWER_CID
		},
		createdAt: '2026-11-01T00:00:00.000Z'
	});
	/** `n` answers of Bob's to other events. */
	const answered = (n: number) => {
		for (let i = 0; i < n; i++) {
			calendar.state.rsvps.set(`${BOB}/3lm${String(i).padStart(4, '0')}`, answerTo(`other${i}`));
		}
	};
	const lists = () =>
		calendar.state.sent.filter(([, nsid]) => nsid === 'com.atproto.space.listRecords');

	it('takes a new answer at 999, and Remove right after reads all 1,000 and takes it back', async () => {
		answered(999);
		const cid = await shownCid();
		const key = await putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'going', cid });
		expect(calendar.state.rsvps.size).toBe(1000);
		calendar.state.sent.length = 0;
		await deleteMembersOnlyRsvp(bob(), GROUP, 'r1');
		// Ten full pages, then the empty one.
		expect(lists()).toHaveLength(11);
		expect(calendar.state.rsvps.has(`${BOB}/${key}`)).toBe(false);
		expect(calendar.state.rsvps.size).toBe(999);
	}, 60_000);

	it('takes no new answer at 1,000, and says why, but changes and takes back one there', async () => {
		answered(1000);
		const cid = await shownCid();
		const refused = putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'going', cid });
		await expect(refused).rejects.toMatchObject({ reason: 'full' });
		await expect(refused).rejects.toThrow(/You have 1,000 RSVPs in this group's calendar/);
		expect(writes()).toEqual([]);
		// Remove still works at 1,000.
		await deleteMembersOnlyRsvp(bob(), GROUP, 'r1');
		// An answer on the fifth page can still be changed and taken back.
		calendar.state.rsvps.set(`${BOB}/3lm0550`, answerTo('r1', 'interested'));
		expect(await putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'going', cid })).toBe(
			'3lm0550'
		);
		expect(calendar.state.rsvps.size).toBe(1000);
		await deleteMembersOnlyRsvp(bob(), GROUP, 'r1');
		expect(calendar.state.rsvps.size).toBe(999);
	}, 60_000);

	it('changes nothing at 1,001, which another app made, and the page says there may be more', async () => {
		answered(1001);
		calendar.state.rsvps.set(`${BOB}/3lm0500`, answerTo('r1', 'interested'));
		const page = await readMembersOnlyEventPage(bob(), PINNED, 'r1');
		expect(page?.answersPartial).toBe(true);
		const cid = page!.event.cid!;
		calendar.state.sent.length = 0;
		await expect(
			putMembersOnlyRsvp(bob(), GROUP, { rkey: 'r1', status: 'going', cid })
		).rejects.toMatchObject({ reason: 'over-limit' });
		await expect(deleteMembersOnlyRsvp(bob(), GROUP, 'r1')).rejects.toMatchObject({
			reason: 'over-limit'
		});
		expect(writes()).toEqual([]);
		expect(calendar.state.rsvps.size).toBe(1001);
	}, 60_000);
});

describe('an answer of theirs changed between its read and its change', () => {
	const RSVP = 'community.lexicon.calendar.rsvp';
	const answerTo = (to: string, status = 'going', createdAt = '2026-11-01T00:00:00.000Z') => ({
		$type: RSVP,
		status: `${RSVP}#${status}`,
		subject: {
			uri: `${CALENDAR}/${GROUP}/community.lexicon.calendar.event/${to}`,
			cid: ANSWER_CID
		},
		createdAt
	});
	/** Bob, with `change` run just after his records are listed. */
	const racing = (change: () => void) => ({
		...bob(),
		handle: async (pathname: string, init: RequestInit) => {
			const answer = await calendar.personHandle(BOB)(pathname, init);
			if (pathname.includes('com.atproto.space.listRecords')) change();
			return answer;
		}
	});
	const toAnother = answerTo('r2');
	const changedTo = (key: string, value: Record<string, unknown>) => () =>
		calendar.state.rsvps.set(`${BOB}/${key}`, value);

	it.each([
		['put under its key to another event', toAnother],
		['changed in place', answerTo('r1', 'notgoing')]
	])('is not written over by a save once it is %s', async (_, value) => {
		calendar.state.rsvps.set(`${BOB}/3lgarden`, answerTo('r1', 'interested'));
		const cid = await shownCid();
		calendar.state.sent.length = 0;
		await expect(
			putMembersOnlyRsvp(racing(changedTo('3lgarden', value)), GROUP, {
				rkey: 'r1',
				status: 'going',
				cid
			})
		).rejects.toMatchObject({ reason: 'answer-changed' });
		expect(writes()).toEqual([]);
		expect(calendar.state.rsvps.get(`${BOB}/3lgarden`)).toEqual(value);
	});

	it('is not deleted after a save once it answers another event', async () => {
		calendar.state.rsvps.set(
			`${BOB}/3lnewer`,
			answerTo('r1', 'interested', '2026-11-02T00:00:00Z')
		);
		calendar.state.rsvps.set(`${BOB}/3lolder`, answerTo('r1', 'going'));
		const cid = await shownCid();
		const saved = await putMembersOnlyRsvp(racing(changedTo('3lolder', toAnother)), GROUP, {
			rkey: 'r1',
			status: 'going',
			cid
		});
		expect(saved).toBe('3lnewer');
		expect(calendar.state.rsvps.get(`${BOB}/3lolder`)).toEqual(toAnother);
		expect(writes().filter(([, nsid]) => nsid.endsWith('deleteRecord'))).toEqual([]);
	});

	it('is not taken back once it answers another event, and stops Remove once changed in place', async () => {
		calendar.state.rsvps.set(`${BOB}/3lgarden`, answerTo('r1', 'going', '2026-11-02T00:00:00Z'));
		calendar.state.rsvps.set(`${BOB}/3lother`, answerTo('r1', 'interested'));
		await deleteMembersOnlyRsvp(racing(changedTo('3lother', toAnother)), GROUP, 'r1');
		expect([...calendar.state.rsvps]).toEqual([[`${BOB}/3lother`, toAnother]]);

		const changed = answerTo('r1', 'notgoing');
		calendar.state.rsvps.set(`${BOB}/3lgarden`, answerTo('r1', 'going'));
		calendar.state.sent.length = 0;
		await expect(
			deleteMembersOnlyRsvp(racing(changedTo('3lgarden', changed)), GROUP, 'r1')
		).rejects.toMatchObject({ reason: 'answer-changed' });
		expect(writes()).toEqual([]);
		expect(calendar.state.rsvps.get(`${BOB}/3lgarden`)).toEqual(changed);
	});

	/** Bob, whose `n`th read of one of his records (from 1) is answered by `as` instead. */
	const readingBack = (n: number, as: (found: Record<string, unknown>) => Response) => {
		let reads = 0;
		return {
			...bob(),
			handle: async (pathname: string, init: RequestInit) => {
				const answer = await calendar.personHandle(BOB)(pathname, init);
				if (!pathname.includes('com.atproto.space.getRecord') || ++reads !== n) return answer;
				return as(await answer.json());
			}
		};
	};
	const noValue = (found: Record<string, unknown>) =>
		Response.json({ uri: found.uri, cid: found.cid });
	const noBlob = () => Response.json({ error: 'BlobNotFound' }, { status: 400 });

	it.each([
		['without its value', noValue, 'unchecked'],
		['as a blob not found', noBlob, 'refused']
	])(
		'stops Remove when one is read back %s, before or after another goes',
		async (_, as, first) => {
			const garden = answerTo('r1', 'going', '2026-11-02T00:00:00Z');
			const other = answerTo('r1', 'interested');
			calendar.state.rsvps.set(`${BOB}/3lgarden`, garden);
			calendar.state.rsvps.set(`${BOB}/3lother`, other);
			await expect(deleteMembersOnlyRsvp(readingBack(1, as), GROUP, 'r1')).rejects.toMatchObject({
				reason: first
			});
			expect(calendar.state.rsvps.size).toBe(2);
			await expect(deleteMembersOnlyRsvp(readingBack(2, as), GROUP, 'r1')).rejects.toMatchObject({
				reason: 'partly-removed'
			});
			expect([...calendar.state.rsvps]).toEqual([[`${BOB}/3lgarden`, garden]]);
		}
	);

	it('saves nothing when theirs is read back without its value', async () => {
		calendar.state.rsvps.set(`${BOB}/3lgarden`, answerTo('r1', 'interested'));
		const cid = await shownCid();
		calendar.state.sent.length = 0;
		await expect(
			putMembersOnlyRsvp(readingBack(1, noValue), GROUP, { rkey: 'r1', status: 'going', cid })
		).rejects.toMatchObject({ reason: 'unchecked' });
		expect(writes()).toEqual([]);
	});

	it('says another is left after a save when it is read back without its value', async () => {
		calendar.state.rsvps.set(
			`${BOB}/3lnewer`,
			answerTo('r1', 'interested', '2026-11-02T00:00:00Z')
		);
		const older = answerTo('r1', 'going');
		calendar.state.rsvps.set(`${BOB}/3lolder`, older);
		const cid = await shownCid();
		await expect(
			putMembersOnlyRsvp(readingBack(2, noValue), GROUP, { rkey: 'r1', status: 'going', cid })
		).rejects.toMatchObject({ reason: 'not-cleaned' });
		expect(calendar.state.rsvps.get(`${BOB}/3lolder`)).toEqual(older);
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

describe("who is going, read from the host's listing of the calendar", () => {
	const LISTING = 'org.atgrp.internal.listSpaceRecords';
	const RSVP = 'community.lexicon.calendar.rsvp';
	/** Bob, with a sign-in that also holds the host's listing. */
	const lister = () => bob(`${LISTING_SCOPE} ${GUEST_SCOPE}`);
	const answer = (
		did: string,
		status: string,
		{
			to = 'r1',
			key,
			createdAt = '2026-11-01T00:00:00.000Z'
		}: { to?: string; key?: string; createdAt?: string } = {}
	) =>
		calendar.state.rsvps.set(`${did}/${key ?? `3l${did.slice(8)}${to}`}`, {
			$type: RSVP,
			status: `${RSVP}#${status}`,
			subject: {
				uri: `${CALENDAR}/${GROUP}/community.lexicon.calendar.event/${to}`,
				cid: ANSWER_CID
			},
			createdAt
		});
	const asked = () => mocks.networkFetch.mock.calls.map(([input]) => new URL(String(input)));
	const pages = () => asked().filter((url) => url.pathname.endsWith(LISTING));
	/** Other members' repos asked for their answers, and the authority's list of writers. */
	const repoReads = () =>
		asked().filter(
			(url) =>
				url.pathname.endsWith('listWriters') ||
				(url.pathname.endsWith('listRecords') &&
					url.searchParams.get('collection') === RSVP &&
					url.searchParams.get('repo') !== BOB)
		);

	it("is every member's newest valid answer to the event in one read, the viewer's own from their repo", async () => {
		answer(BOB, 'going');
		answer(CAROL, 'going', { key: '3lold', createdAt: '2026-11-01T00:00:00.000Z' });
		answer(CAROL, 'interested', { key: '3lnew', createdAt: '2026-11-02T00:00:00.000Z' });
		answer(DAN, 'notgoing');
		answer(DAN, 'going', { to: 'r2' });
		// What another app may have written there: no answer of anyone's.
		calendar.state.rsvps.set('did:plc:erin/3lbad', {
			$type: RSVP,
			status: 'com.example#maybe',
			subject: { uri: EVENT_URI, cid: ANSWER_CID }
		});
		calendar.state.rsvps.set('did:plc:frank/3lnocid', {
			$type: RSVP,
			status: `${RSVP}#going`,
			subject: { uri: EVENT_URI }
		});
		const page = await readMembersOnlyEventPage(lister(), PINNED, 'r1');
		expect(page?.attendees).toMatchObject({
			going: [{ did: BOB }],
			interested: [{ did: CAROL, name: 'Carol' }],
			goingCount: 1,
			interestedCount: 1
		});
		expect(page).toMatchObject({ viewerStatus: 'going', answersPartial: false });
		// One listing, of the answers that name this event; no writers, no other member's repo.
		expect(pages().map((url) => Object.fromEntries(url.searchParams))).toEqual([
			{
				group: GROUP,
				space: CALENDAR,
				collection: RSVP,
				limit: '100',
				field: 'subject.uri',
				equals: EVENT_URI
			}
		]);
		expect(repoReads()).toEqual([]);
	});

	it("shows the viewer's own answer before the host's listing has it", async () => {
		answer(BOB, 'going');
		const honest = calendar.fetch;
		// The host's index has not read Bob's repo yet.
		mocks.networkFetch.mockImplementation(async (input, init) =>
			String(input).includes(LISTING) ? Response.json({ records: [] }) : honest(input, init)
		);
		expect(await readMembersOnlyEventPage(lister(), PINNED, 'r1')).toMatchObject({
			viewerStatus: 'going',
			attendees: { goingCount: 1 },
			answersPartial: false
		});
	});

	it.each([
		['a sign-in granted before the listing was asked for', () => bob()],
		[
			'a person whose own server will not vouch for it',
			() => {
				calendar.state.noListingAuth.add(BOB);
				return lister();
			}
		],
		[
			'a host that has no such method',
			() => {
				calendar.state.listing = false;
				return lister();
			}
		]
	])("reads each member's repo instead for %s", async (_, given) => {
		answer(CAROL, 'interested');
		const page = await readMembersOnlyEventPage(given(), PINNED, 'r1');
		expect(page).toMatchObject({ attendees: { interestedCount: 1 }, answersPartial: false });
		expect(repoReads().map((url) => url.searchParams.get('repo') ?? 'writers')).toEqual([
			'writers',
			CAROL
		]);
	});

	it.each([
		['refuses the listing', () => Response.json({ error: 'NotAuthorized' }, { status: 401 })],
		['is down', () => new Response('', { status: 502 })]
	])('says there may be more when the host %s, and reads no repo around it', async (_, fail) => {
		answer(CAROL, 'interested');
		const honest = calendar.fetch;
		mocks.networkFetch.mockImplementation(async (input, init) =>
			String(input).includes(LISTING) ? fail() : honest(input, init)
		);
		const page = await readMembersOnlyEventPage(lister(), PINNED, 'r1');
		expect(page).toMatchObject({ attendees: { interestedCount: 0 }, answersPartial: true });
		expect(repoReads()).toEqual([]);
	});

	it('reads a page at a time, and says there may be more past the most it reads', async () => {
		for (let i = 0; i < 250; i++) answer(`did:plc:member${i}`, 'going');
		const some = await readListedEventAnswers(lister(), PINNED, CALENDAR, { event: EVENT_URI });
		expect(some?.byMember.size).toBe(250);
		expect(some?.partial).toBe(false);
		expect(pages().map((url) => url.searchParams.get('cursor'))).toEqual([null, '100', '200']);

		for (let i = 250; i <= LISTED_ANSWERS_LIMIT; i++) answer(`did:plc:member${i}`, 'going');
		const most = await readListedEventAnswers(lister(), PINNED, CALENDAR, {
			event: EVENT_URI,
			waitMs: 20_000
		});
		expect(most?.byMember.size).toBe(LISTED_ANSWERS_LIMIT);
		expect(most?.partial).toBe(true);
	}, 30_000);

	it('shows the answers listed in time, and no longer waits on a host that hangs', async () => {
		for (let i = 0; i < 150; i++) answer(`did:plc:member${i}`, 'going');
		const honest = calendar.fetch;
		mocks.networkFetch.mockImplementation((input, init) =>
			String(input).includes(LISTING) && String(input).includes('cursor=')
				? new Promise<Response>(() => {})
				: honest(input, init)
		);
		const started = Date.now();
		const found = await readListedEventAnswers(lister(), PINNED, CALENDAR, {
			event: EVENT_URI,
			waitMs: 300
		});
		expect(Date.now() - started).toBeLessThan(2000);
		expect(found?.byMember.size).toBe(100);
		expect(found?.partial).toBe(true);
	});
});
