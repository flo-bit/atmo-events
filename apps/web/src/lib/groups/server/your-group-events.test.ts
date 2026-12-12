import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { membersOnlyEventUri } from '../calendar';
import {
	ANSWER_CID,
	CALENDAR,
	event,
	fakeCalendar,
	GROUP,
	LISTING_SCOPE,
	READY_POLICY
} from './__fixtures__/group-calendar';
import { memoryKV } from './__fixtures__/kv';
import { forgetGroups } from './groups';

let calendar: ReturnType<typeof fakeCalendar>;
/** A group whose host never answers. */
const SLOW = 'did:plc:slowgroup';
/** Every request sent, by its address. */
const asked: URL[] = [];
/** Awaited before each request is answered. */
let beforeAnswer: (input: RequestInfo | URL) => Promise<void> = async () => {};

vi.mock('#lib/atproto/network.js', () => ({
	atprotoNetwork: () => ({
		fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
			if (
				String(input).includes(encodeURIComponent(SLOW)) ||
				String(init?.body ?? '').includes(SLOW)
			)
				return new Promise<Response>(() => {});
			asked.push(new URL(String(input)));
			await beforeAnswer(input);
			return calendar.fetch(input, init);
		},
		isolated: false,
		assertUrl: () => {}
	})
}));
// Where each account's repo is, and the key its host's answers are checked with. Both groups are at
// the group host, and everyone else at their PDS.
vi.mock('@svelte-atproto/oauth/network', async () => {
	const { didDocument, GROUP, HOST, MEMBER_PDS } = await import('./__fixtures__/group-calendar');
	const isGroup = (did: string) => did === GROUP || did === 'did:plc:slowgroup';
	return {
		createDidDocumentResolver: () => ({ resolve: async (did: string) => didDocument(did) }),
		createHandleResolver: () => ({ resolve: async () => null }),
		createActorResolver: () => ({
			resolve: async (did: string) => ({
				did,
				handle: did === GROUP ? 'knitters.example.com' : 'handle.invalid',
				pds: isGroup(did) ? HOST : MEMBER_PDS
			})
		})
	};
});
/** The group's public name as atmo has it, or null where it has none. */
let publicName: string | null;
vi.mock('./known-group', () => ({ groupHostName: async () => publicName }));

const { myGroupEvents } = await import('./your-group-events');

const MEMBER = 'did:plc:member';
const RSVP = 'community.lexicon.calendar.rsvp';
const member = () => ({
	did: MEMBER,
	scope: 'atproto',
	handle: calendar.personHandle(MEMBER)
});
const answer = (rkey: string, status: string) =>
	calendar.state.rsvps.set(`${MEMBER}/${rkey}`, {
		$type: RSVP,
		status: `${RSVP}#${status}`,
		subject: { uri: membersOnlyEventUri(GROUP, rkey, CALENDAR), cid: ANSWER_CID }
	});
const readAll = (spaces = [CALENDAR], deadline = Infinity, keepGoing?: () => void) =>
	myGroupEvents(member(), spaces, deadline, keepGoing);
const read = async (spaces = [CALENDAR], deadline = Infinity, keepGoing?: () => void) =>
	(await readAll(spaces, deadline, keepGoing)).events;

beforeEach(() => {
	publicName = 'Knitters';
	asked.length = 0;
	beforeAnswer = async () => {};
	forgetGroups();
	Object.assign(env, { OAUTH_STATES: memoryKV(), GROUP_HOST_URL: 'https://host.example' });
	calendar = fakeCalendar();
	calendar.state.policy = READY_POLICY;
	calendar.state.readers.add(MEMBER);
	calendar.state.events.set('3lsupper', event('Members supper'));
	calendar.state.events.set('3lpicnic', event('Members picnic'));
	calendar.state.events.set('3lquiz', event('Members quiz'));
	answer('3lsupper', 'going');
	answer('3lpicnic', 'interested');
	answer('3lquiz', 'notgoing');
	vi.spyOn(console, 'info').mockImplementation(() => {});
});

describe("a member's own members-only events, for Your events", () => {
	it.each([
		['its name as atmo has it', 'Knitters', 'Knitters'],
		['its handle, where atmo has no name for it', null, 'knitters.example.com']
	])(
		'lists those they are going to or interested in, under the group, named by %s',
		async (_, name, shown) => {
			publicName = name;
			const found = await read();
			expect(found.map(({ event }) => event.name).sort()).toEqual([
				'Members picnic',
				'Members supper'
			]);
			expect(found.find(({ event }) => event.rkey === '3lsupper')).toMatchObject({
				href: `/groups/${GROUP}/events/3lsupper`,
				group: { name: shown }
			});
		}
	);

	it('reads each calendar once, in either address form, and nothing of spaces that are not group calendars or are their own', async () => {
		const legacy = `at://${GROUP}/space/community.lexicon.calendar.collection/self`;
		expect(await read([legacy])).toHaveLength(2);
		expect(await read([CALENDAR, legacy])).toHaveLength(2);
		calendar.state.sent.length = 0;
		const own = `at:space/${MEMBER}/community.lexicon.calendar.collection/self`;
		const other = `at:space/${GROUP}/org.atgrp.members/self`;
		expect(await read([own, other])).toEqual([]);
		expect(calendar.state.sent).toEqual([]);
	});

	it('says so when they wrote more answers in a calendar than are read', async () => {
		expect((await readAll()).cutOff).toBe(false);
		for (let i = 0; i <= 1000; i++) {
			calendar.state.rsvps.set(`${MEMBER}/3lmany${i}`, {
				$type: RSVP,
				status: `${RSVP}#going`,
				subject: { uri: membersOnlyEventUri(GROUP, `other${i}`, CALENDAR), cid: ANSWER_CID }
			});
		}
		expect((await readAll()).cutOff).toBe(true);
		// 1,001 records: a second or two alone, and past the default five in a full run on a busy machine.
	}, 30_000);

	it('lists one answered in atmo.garden, under a key of its own, by the newest answer', async () => {
		calendar.state.rsvps.delete(`${MEMBER}/3lquiz`);
		const garden = (status: string, createdAt: string) => ({
			$type: RSVP,
			status: `${RSVP}#${status}`,
			subject: { uri: membersOnlyEventUri(GROUP, '3lquiz', CALENDAR), cid: ANSWER_CID },
			createdAt
		});
		calendar.state.rsvps.set(`${MEMBER}/3lgardenold`, garden('notgoing', '2026-11-01T00:00:00Z'));
		calendar.state.rsvps.set(`${MEMBER}/3lgardennew`, garden('going', '2026-11-02T00:00:00Z'));
		expect((await read()).map(({ event }) => event.name)).toContain('Members quiz');
	});

	it('lists one a member posted there, under its author, and none in a repo the calendar does not list as a writer', async () => {
		const ALICE = 'did:plc:alice';
		const MALLORY = 'did:plc:mallory';
		for (const did of [ALICE, MALLORY]) {
			calendar.state.memberEvents.set(`${did}/3lwalk`, event(`Walk by ${did}`));
			calendar.state.rsvps.set(`${MEMBER}/3l${did.slice(8)}`, {
				$type: RSVP,
				status: `${RSVP}#going`,
				subject: { uri: membersOnlyEventUri(GROUP, '3lwalk', CALENDAR, did), cid: ANSWER_CID }
			});
		}
		calendar.state.offWriters.add(MALLORY);
		const found = await read();
		expect(found.find(({ event }) => event.did === ALICE)).toMatchObject({
			event: { name: `Walk by ${ALICE}`, rkey: '3lwalk' },
			href: `/groups/${GROUP}/events/${ALICE}/3lwalk`
		});
		expect(found.map(({ event }) => event.did)).not.toContain(MALLORY);
		expect(found).toHaveLength(3);
	});

	it('stops listing them once the member has left the group or lost access', async () => {
		calendar.state.readers.delete(MEMBER);
		expect(await read()).toEqual([]);
	});

	it('leaves out an event the group has since taken down', async () => {
		calendar.state.events.delete('3lsupper');
		expect((await read()).map(({ event }) => event.name)).toEqual(['Members picnic']);
	});

	it('leaves out a group that is too slow, and shows the rest by the deadline', async () => {
		const slow = `at:space/${SLOW}/community.lexicon.calendar.collection/self`;
		const keepGoing = vi.fn();
		const found = await read([slow, CALENDAR], Date.now() + 200, keepGoing);
		expect(found.map(({ event }) => event.name).sort()).toEqual([
			'Members picnic',
			'Members supper'
		]);
		expect(keepGoing).toHaveBeenCalledOnce();
	});

	it('reads a few events at a time, and starts none once the deadline has passed', async () => {
		for (let i = 0; i < 24; i++) {
			calendar.state.events.set(`3lmany${i}`, event(`Many ${i}`));
			answer(`3lmany${i}`, 'going');
		}
		let inFlight = 0;
		let most = 0;
		let started = 0;
		beforeAnswer = async (input) => {
			const url = decodeURIComponent(String(input));
			if (!url.includes('getRecord') || !url.includes('calendar.event')) return;
			started++;
			most = Math.max(most, ++inFlight);
			await new Promise((resolve) => setTimeout(resolve, 30));
			inFlight--;
		};
		const keepGoing = vi.fn();
		await read([CALENDAR], Date.now() + 100, keepGoing);
		// What was running at the deadline finishes, and nothing more is started.
		await keepGoing.mock.calls[0]?.[0];
		expect(most).toBe(4);
		expect(started).toBeLessThan(26);
	});
});

describe("a member's own members-only events, from the host's listing of the calendar", () => {
	const LISTING = 'org.atgrp.internal.listSpaceRecords';
	const ALICE = 'did:plc:alice';
	const lister = () => ({ ...member(), scope: LISTING_SCOPE });
	const listed = async () => (await myGroupEvents(lister(), [CALENDAR], Infinity)).events;
	/** Events read one by one from a repo, and the authority's list of writers. */
	const repoReads = () =>
		asked.filter(
			(url) =>
				url.pathname.endsWith('listWriters') ||
				(url.pathname.endsWith('getRecord') &&
					url.searchParams.get('collection') === 'community.lexicon.calendar.event')
		);
	const answersWalk = () => {
		calendar.state.memberEvents.set(`${ALICE}/3lwalk`, event('Walk'));
		calendar.state.rsvps.set(`${MEMBER}/3lwalkanswer`, {
			$type: RSVP,
			status: `${RSVP}#going`,
			subject: { uri: membersOnlyEventUri(GROUP, '3lwalk', CALENDAR, ALICE), cid: ANSWER_CID }
		});
	};

	it("are the group's and members' they answered, in one read of the calendar's events", async () => {
		answersWalk();
		const found = await listed();
		expect(found.map(({ event }) => event.name).sort()).toEqual([
			'Members picnic',
			'Members supper',
			'Walk'
		]);
		expect(found.find(({ event }) => event.did === ALICE)).toMatchObject({
			href: `/groups/${GROUP}/events/${ALICE}/3lwalk`,
			group: { name: 'Knitters' }
		});
		expect(asked.filter((url) => url.pathname.endsWith(LISTING))).toHaveLength(1);
		expect(repoReads()).toEqual([]);
	});

	it('leave out one taken down since, and one in a repo the calendar no longer lets write', async () => {
		answersWalk();
		calendar.state.events.delete('3lsupper');
		calendar.state.offWriters.add(ALICE);
		expect((await listed()).map(({ event }) => event.name)).toEqual(['Members picnic']);
	});

	it('reads one they answered from its repo when the calendar holds more events than are listed', async () => {
		answersWalk();
		// Newer than the three they answered, which the listing then stops short of.
		for (let i = 0; i < 500; i++) calendar.state.events.set(`3lnew${i}`, event(`Newer ${i}`));
		const found = await myGroupEvents(lister(), [CALENDAR], Infinity);
		expect(found.events.map(({ event }) => event.name).sort()).toEqual([
			'Members picnic',
			'Members supper',
			'Walk'
		]);
		expect(found.cutOff).toBe(false);
		expect(repoReads().length).toBeGreaterThan(0);
	});

	it('are none once the host keeps them out, with no repo read instead', async () => {
		// Their own answers are still theirs to read; the calendar's events are not.
		const honest = calendar.fetch;
		calendar.fetch = async (input, init) =>
			String(input).includes(LISTING)
				? Response.json({ error: 'NotAuthorized' }, { status: 401 })
				: honest(input, init);
		expect(await listed()).toEqual([]);
		expect(repoReads()).toEqual([]);
	});

	it.each([
		['a host that has no such method', () => (calendar.state.listing = false)],
		[
			'a person whose own server will not vouch for it',
			() => calendar.state.noListingAuth.add(MEMBER)
		]
	])('are read one by one instead for %s', async (_, given) => {
		answersWalk();
		given();
		expect((await listed()).map(({ event }) => event.name).sort()).toEqual([
			'Members picnic',
			'Members supper',
			'Walk'
		]);
		expect(repoReads().length).toBeGreaterThan(0);
	});
});
