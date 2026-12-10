// A member's own members-only events for Your events: those they have answered going or interested,
// in the calendar space of each group their own PDS lists among the calendar spaces they have
// written in, the group's own and those members posted there. Each is read with their own access
// at the group's host, so the host still decides; one they were taken out of, or that is gone, is
// left out, and so is a member's event in a repo the calendar's authority does not list as a
// writer there. Each group is read on its own, and one that fails or is slow is left out alone.
// Nothing here is kept, and nothing reaches the index.
import type { SpaceWriter } from '@atmo-dev/groups';
import { parseSpaceRecordUri, parseSpaceUri } from '@atmo-dev/groups/ids';
import type { FlatEventRecord } from '#lib/contrail.js';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import type { RsvpStatus } from '#lib/private-events/ids.js';
import { CALENDAR_SPACE_TYPE, calendarSpaceUri } from '../calendar';
import { SELF_KEY } from '../ids';
import { readMembersOnlyEvent, readOwnAnswers, readWriters, writesThere } from './calendar-read';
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
	// Each event they answered, by their newest answer to it, whichever app wrote it.
	const own = await readOwnAnswers(reader, caller.did, space);
	const answered = [...own.byEventUri]
		.filter(([, answers]) => {
			const status = answers[0]?.status;
			return status != null && ANSWERS.includes(status);
		})
		.flatMap(([uri]) => {
			const named = parseSpaceRecordUri(uri);
			return named ? [{ author: named.repo, rkey: named.rkey }] : [];
		});
	if (answered.length === 0) return { events: [], cutOff: own.cutOff };
	// A member's event is read only from a repo the authority lists as a writer: asked once, and
	// only when they answered one.
	let writers: Promise<SpaceWriter[] | null> | undefined;
	const writes = async (author: string) => {
		if (author === groupDid) return true;
		writers ??= readWriters(reader, space);
		const listed = await writers;
		return listed !== null && writesThere(listed, author);
	};
	const events: FlatEventRecord[] = [];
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
	const [, publicName] = await Promise.all([
		Promise.all(Array.from({ length: Math.min(EVENT_READS_AT_ONCE, answered.length) }, readNext)),
		groupHostName(groupDid)
	]);
	// Named as the rest of the site names a group: the handle came with its host, just looked up.
	const name = publicName ?? group.handle ?? groupDid;
	return {
		events: events.map((event) => ({
			event,
			// The DIDs as they are, as the group page links the same event.
			href: groupPath(
				groupDid,
				`events/${event.did === groupDid ? '' : `${event.did}/`}${encodeURIComponent(event.rkey)}`
			),
			group: { name }
		})),
		cutOff: own.cutOff
	};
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
