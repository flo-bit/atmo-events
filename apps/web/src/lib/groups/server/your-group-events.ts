// A member's own members-only events for Your events: those they have answered going or interested,
// in the calendar space of each group their own PDS lists among the calendar spaces they have
// written in, the group's own and those members posted there. Each is read with their own access
// at the group's host, so the host still decides: their own answers from their repo there, and
// the events from the host's listing of the calendar, or one by one from each author's repo
// without it. One they were taken out of, or that is gone, is left out, and so is a member's
// event in a repo the calendar's authority does not list as a writer there. Each group is read on
// its own, and one that fails or is slow is left out alone. Nothing here is kept, and nothing
// reaches the index.
import type { SpaceWriter } from '@atmo-dev/groups';
import { parseSpaceRecordUri, parseSpaceUri } from '@atmo-dev/groups/ids';
import type { FlatEventRecord } from '#lib/contrail.js';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import type { RsvpStatus } from '#lib/private-events/ids.js';
import { CALENDAR_SPACE_TYPE, calendarSpaceUri } from '../calendar';
import { GROUP_EVENT_COLLECTION, SELF_KEY } from '../ids';
import {
	listCalendar,
	listedEvents,
	MEMBERS_ONLY_LIST_LIMIT,
	readMembersOnlyEvent,
	readOwnAnswers,
	readWriters,
	writesThere
} from './calendar-read';
import { groupPath } from './context';
import { resolveGroup } from './group';
import { groups } from './groups';
import { groupHostName } from './known-group';
import { within } from './limits';
import { errorKind } from './xrpc';

const ANSWERS: RsvpStatus[] = ['going', 'interested'];

export interface MyGroupEvent {
	event: FlatEventRecord;
	/** Its page under the group: `…/events/<key>` for the group's own, `…/events/<author>/<key>`
	 *  for one a member posted. */
	href: string;
	/** The group, by its public name, else its handle, else its DID. */
	group: { name: string };
}

/** The group and key of a calendar space, in either address form a PDS may list it in: the
 *  package's, or the earlier `at://{authority}/space/{type}/{key}`. */
function calendarOf(uri: string): { groupDid: string; key: string } | null {
	const space = parseSpaceUri(uri.replace(/^at:\/\/([^/]+)\/space\//, 'at:space/$1/'));
	return space?.type === CALENDAR_SPACE_TYPE ? { groupDid: space.authority, key: space.key } : null;
}

export interface MyGroupEvents {
	events: MyGroupEvent[];
	/** A group's calendar held more of their answers than are read, so one they are going to may be
	 *  missing. Not set for a group that could not be read, which is left out alone. */
	cutOff: boolean;
}

const NONE: MyGroupEvents = { events: [], cutOff: false };

/** A group's events read at once: each is a request to its host. */
const EVENT_READS_AT_ONCE = 4;

/** Theirs in one group's calendar, `self`, as the event's own page reads it: a few events at a
 *  time, and none started past `deadline`, when what it read could no longer be shown. */
async function inGroup(
	caller: CallerSession,
	groupDid: string,
	key: string,
	deadline: number
): Promise<MyGroupEvents> {
	if (key !== SELF_KEY) return NONE;
	const space = calendarSpaceUri(groupDid);
	const group = await resolveGroup(groupDid);
	// At a host this site does not ask, there is no event for anyone here, as on its page.
	const origin = group ? groups().allowedOrigin(group.pds) : null;
	if (!group || !origin) return NONE;
	// One for the group, so its reads share one credential. A member taken out is refused it
	// here, and this throws.
	const reader = groups().person(caller).reader({ did: groupDid, origin });
	/** Each with its page and the group's name. */
	const named = async (events: FlatEventRecord[]): Promise<MyGroupEvent[]> => {
		if (events.length === 0) return [];
		// Named as the rest of the site names a group: the handle came with its host, just looked up.
		const name = (await groupHostName(groupDid)) ?? group.handle ?? groupDid;
		return events.map((event) => ({
			event,
			// The DIDs as they are, as the group page links the same event.
			href: groupPath(
				groupDid,
				`events/${event.did === groupDid ? '' : `${event.did}/`}${encodeURIComponent(event.rkey)}`
			),
			group: { name }
		}));
	};
	// Each event they answered, by their newest answer to it, whichever app wrote it.
	const own = await readOwnAnswers(reader, caller.did, space);
	const answered = [...own.byEventUri]
		.filter(([, answers]) => {
			const status = answers[0]?.status;
			return status != null && ANSWERS.includes(status);
		})
		.flatMap(([uri]) => {
			const ref = parseSpaceRecordUri(uri);
			return ref ? [{ uri, author: ref.repo, rkey: ref.rkey }] : [];
		});
	if (answered.length === 0) return { events: [], cutOff: own.cutOff };
	// The calendar's events in one listing at its host, the group's and members' alike; without
	// one, each event from its author's repo.
	const listed = await listCalendar(caller, { did: groupDid, origin }, space, {
		collection: GROUP_EVENT_COLLECTION,
		max: MEMBERS_ONLY_LIST_LIMIT,
		until: deadline
	});
	const events: FlatEventRecord[] = [];
	if (listed) {
		const byUri = new Map(
			listedEvents(groupDid, listed.records).map((event) => [event.uri, event])
		);
		const unlisted = answered.filter(({ uri }) => !byUri.has(uri));
		events.push(...answered.flatMap(({ uri }) => byUri.get(uri) ?? []));
		// All of them listed: one not among them is not there. Past the most listed, it may be
		// among those left, and is read from its author's repo.
		if (!listed.cutOff) return { events: await named(events), cutOff: own.cutOff };
		answered.length = 0;
		answered.push(...unlisted);
	}
	// A member's event is read only from a repo the authority lists as a writer: asked once, and
	// only when they answered one.
	let writers: Promise<SpaceWriter[] | null> | undefined;
	const writes = async (author: string) => {
		if (author === groupDid) return true;
		writers ??= readWriters(reader, space);
		const tracked = await writers;
		return tracked !== null && writesThere(tracked, author);
	};
	const readNext = async () => {
		for (
			let next = answered.shift();
			next !== undefined && Date.now() < deadline;
			next = answered.shift()
		) {
			const { author, rkey } = next;
			const event = await writes(author)
				.then((writer) =>
					writer ? readMembersOnlyEvent(reader, groupDid, rkey, space, author) : null
				)
				.catch((e) => {
					console.info(`[groups] a members-only event unread for Your events: ${errorKind(e)}`);
					return null;
				});
			if (event) events.push(event);
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(EVENT_READS_AT_ONCE, answered.length) }, readNext)
	);
	return { events: await named(events), cutOff: own.cutOff };
}

/** The members-only events they are going to or interested in, from the listed `spaces` that are
 *  groups' calendars. A group not read by `deadline` (ms since the epoch; Infinity waits for each)
 *  is left out, as is one whose read fails; `keepGoing` is handed each read still running then,
 *  which starts no more event reads.
 *  `cutOff` when a group read held more of their answers than are read. Never throws. */
export async function myGroupEvents(
	caller: CallerSession,
	spaces: string[],
	deadline: number,
	keepGoing: (reading: Promise<unknown>) => void = () => {}
): Promise<MyGroupEvents> {
	const groups = new Map<string, { groupDid: string; key: string }>();
	for (const uri of spaces) {
		const calendar = calendarOf(uri);
		if (calendar && calendar.groupDid !== caller.did)
			groups.set(`${calendar.groupDid} ${calendar.key}`, calendar);
	}
	if (groups.size === 0) return NONE;
	const found = await Promise.all(
		[...groups.values()].map(async ({ groupDid, key }) => {
			const reading = inGroup(caller, groupDid, key, deadline).catch((e): MyGroupEvents => {
				console.info(`[groups] a group's calendar unread for Your events: ${errorKind(e)}`);
				return NONE;
			});
			if (!Number.isFinite(deadline)) return reading;
			const events = await within(reading, deadline - Date.now(), () => 'late' as const);
			if (events !== 'late') return events;
			keepGoing(reading);
			console.info("[groups] a group's calendar too slow for Your events");
			return NONE;
		})
	);
	return {
		events: found.flatMap((group) => group.events),
		cutOff: found.some((group) => group.cutOff)
	};
}
