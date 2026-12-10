import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { membersOnlyEventUri } from '../calendar';
import {
	ANSWER_CID,
	CALENDAR,
	event,
	fakeCalendar,
	GROUP,
	READY_POLICY
} from './__fixtures__/group-calendar';
import { memoryKV } from './__fixtures__/kv';
import { forgetGroups } from './groups';

let calendar: ReturnType<typeof fakeCalendar>;
/** A group whose host never answers. */
const SLOW = 'did:plc:slowgroup';
/** Whether a member's PDS answers a list of a repo with nothing there as "not found". */
let emptyIsNotFound = false;

vi.mock('#lib/atproto/network.js', () => ({
	atprotoNetwork: () => ({
		fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
			if (
				String(input).includes(encodeURIComponent(SLOW)) ||
				String(init?.body ?? '').includes(SLOW)
			)
				return new Promise<Response>(() => {});
			const answer = await calendar.fetch(input, init);
			if (emptyIsNotFound && String(input).includes('listRecords')) {
				const { records } = (await answer.clone().json()) as { records: unknown[] };
				if (records.length === 0)
					return Response.json({ error: 'RecordNotFound' }, { status: 400 });
			}
			return answer;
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
	emptyIsNotFound = false;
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
	it('lists those they are going to or interested in, read from the calendar, under the group', async () => {
		const found = await read();
		expect(found.map(({ event }) => event.name).sort()).toEqual([
			'Members picnic',
			'Members supper'
		]);
		expect(found.find(({ event }) => event.rkey === '3lsupper')).toMatchObject({
			href: `/groups/${encodeURIComponent(GROUP)}/events/3lsupper`,
			group: { name: 'Knitters' }
		});
	});

	it('names the group by its handle where atmo has no name for it', async () => {
		publicName = null;
		expect((await read()).map(({ group }) => group.name)).toEqual([
			'knitters.example.com',
			'knitters.example.com'
		]);
	});

	it('reads nothing of spaces that are not group calendars, or are their own', async () => {
		const own = `at:space/${MEMBER}/community.lexicon.calendar.collection/self`;
		const other = `at:space/${GROUP}/org.atgrp.members/self`;
		expect(await read([own, other])).toEqual([]);
		expect(calendar.state.sent).toEqual([]);
	});

	it('lists none where they answered nothing, however their server says so', async () => {
		calendar.state.rsvps.clear();
		expect(await read()).toEqual([]);
		emptyIsNotFound = true;
		expect(await read()).toEqual([]);
		// Read, not left out as unread.
		expect(console.info).not.toHaveBeenCalled();
	});

	it('leaves out an answer to an event in another calendar under the same key', async () => {
		calendar.state.rsvps.set(`${MEMBER}/3lsupper`, {
			$type: RSVP,
			status: `${RSVP}#going`,
			subject: { uri: membersOnlyEventUri(GROUP, '3lsupper', 'at:space/x/y/z'), cid: ANSWER_CID }
		});
		expect((await read()).map(({ event }) => event.name)).toEqual(['Members picnic']);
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
	});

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
		expect((await read()).map(({ event }) => event.name).sort()).toEqual([
			'Members picnic',
			'Members quiz',
			'Members supper'
		]);
		calendar.state.rsvps.set(
			`${MEMBER}/3lgardennewest`,
			garden('notgoing', '2026-11-03T00:00:00Z')
		);
		expect((await read()).map(({ event }) => event.name).sort()).toEqual([
			'Members picnic',
			'Members supper'
		]);
	});

	it('stops listing them once the member has left the group or lost access', async () => {
		calendar.state.readers.delete(MEMBER);
		expect(await read()).toEqual([]);
		expect(console.info).toHaveBeenCalledWith(
			expect.stringContaining("a group's calendar unread for Your events")
		);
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
});
