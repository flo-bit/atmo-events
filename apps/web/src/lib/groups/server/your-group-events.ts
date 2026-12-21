// A member's own members-only events for Your events: those they have answered going or interested,
// in the calendar space of each group their own PDS lists among the calendar spaces they have
// written in. Use a single authorized Groups snapshot per group. A failed or slow group is left out independently of the others.

import { parseSpaceUri } from '@atmo-dev/groups/ids';
import type { FlatEventRecord } from '#lib/contrail.js';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import type { GroupsRuntime } from '@atmo-dev/contrail-groups';
import { groupIndex, OpenDeferred, readIndexedCalendar } from './projection';
import { RSVP_COLLECTION, type RsvpStatus } from '#lib/private-events/ids.js';
import { CALENDAR_SPACE_TYPE, calendarSpaceUri } from '../calendar';
import { GROUP_EVENT_COLLECTION, SELF_KEY } from '../ids';
import { indexedAnswers, indexedEvent } from './calendar-read';
import { groupPath } from './context';
import { lookUpGroup } from './group';
import { groups } from './groups';
import { groupHostName } from './known-group';
import { within } from './limits';
import { errorKind } from './xrpc';

const ANSWERS: RsvpStatus[] = ['going', 'interested'];

/** How many calendars one request may open cold. Opening one asks the group's host and writes
 *  several rows, about 3 database round trips each once the reads of a turn are shared, and the
 *  Free plan allows 50 per request. The rest are read on a later visit, when these are warm. */
export const COLD_OPENS_PER_REQUEST = 6;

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
	 *  missing. Not set for a group that could not be read, which is `unread`. */
	cutOff: boolean;
	/** A group's calendar could not be read: the database refused the read (as past the Free plan's
	 *  50 queries a request, when one failed read fails every read sent with it), its host did not
	 *  answer in time, or its recheck failed. The group is left out, and the page says some of their
	 *  events may be missing, not that there are none. Not set for a group the person may no longer
	 *  read, or one at a host this site does not ask: nothing is missing there. */
	unread: boolean;
}

const NONE: MyGroupEvents = { events: [], cutOff: false, unread: false };
/** A group left out because it could not be read. */
const UNREAD: MyGroupEvents = { events: [], cutOff: false, unread: true };

type PendingGroup = MyGroupEvents & {
	still?: () => ReturnType<GroupsRuntime['recheck']>;
};

async function inGroup(
	caller: CallerSession,
	groupDid: string,
	key: string,
	opens: { left: number }
): Promise<PendingGroup> {
	if (key !== SELF_KEY) return NONE;
	const space = calendarSpaceUri(groupDid);
	const { group, failed } = await lookUpGroup(groupDid);
	// A lookup that failed says nothing of the group: it is left out and said so.
	if (failed) return UNREAD;
	// At a host this site does not ask, there is no event for anyone here, as on its page.
	const origin = group ? groups().allowedOrigin(group.pds) : null;
	if (!group || !origin) return NONE;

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
	const index = groupIndex(origin);

	const snapshot = await readIndexedCalendar(
		index,
		caller,
		groupDid,
		space,
		[
			{ collection: GROUP_EVENT_COLLECTION, pages: 10 },
			{ collection: RSVP_COLLECTION, did: caller.did, pages: 5 }
		],
		opens
	);
	if (!snapshot) return NONE;
	const [events, answers] = snapshot.lists;
	const latest = indexedAnswers(space, answers.records, groupDid);
	const show = events.records.flatMap((row) => {
		const event = indexedEvent(groupDid, row);
		const own = event && latest.get(event.uri)?.get(caller.did);
		return own && ANSWERS.includes(own.status) ? [event] : [];
	});
	const result = await named(show);
	return {
		events: result,
		cutOff: !!(events.after || answers.after),
		unread: false,
		still: () => index.recheck(snapshot)
	};
}

/** The members-only events they are going to or interested in, from the listed `spaces` that are
 *  groups' calendars. A group not read by `deadline` (ms since the epoch; Infinity waits for each)
 *  is left out, as is one whose read fails; `keepGoing` is handed each read still running then,
 *  which starts no more event reads.
 *  `cutOff` when a group read held more of their answers than are read; `unread` when a group
 *  could not be read at all, which is left out alone.
 *  Wait for the parallel private event read before checking access to the combined result. */
export async function myGroupEvents(
	caller: CallerSession,
	spaces: string[],
	deadline: number,
	keepGoing: (reading: Promise<unknown>) => void = () => {},
	privateRead?: Promise<unknown>
): Promise<MyGroupEvents> {
	const groups = new Map<string, { groupDid: string; key: string }>();
	for (const uri of spaces) {
		const calendar = calendarOf(uri);
		if (calendar && calendar.groupDid !== caller.did)
			groups.set(`${calendar.groupDid} ${calendar.key}`, calendar);
	}
	if (groups.size === 0) return NONE;
	const opens = { left: COLD_OPENS_PER_REQUEST };
	const pending: PendingGroup[] = await Promise.all(
		[...groups.values()].map(async ({ groupDid, key }) => {
			const reading = inGroup(caller, groupDid, key, opens).catch((e): MyGroupEvents => {
				// Not read this time, which the list says, as for one with more answers than are read.
				if (e instanceof OpenDeferred) return { events: [], cutOff: true, unread: false };
				console.info(`[groups] a group's calendar unread for Your events: ${errorKind(e)}`);
				return UNREAD;
			});
			if (!Number.isFinite(deadline)) return reading;
			const events = await within(reading, deadline - Date.now(), () => 'late' as const);
			if (events !== 'late') return events;
			keepGoing(reading);
			console.info("[groups] a group's calendar too slow for Your events");
			return UNREAD;
		})
	);
	// A leave or takedown can land while another calendar or private event is loading.
	// Check the original revision and leave gate only once all those reads have settled.
	await privateRead;
	const found = await Promise.all(
		pending.map(async (group) => {
			if (!group.still) return group;
			try {
				const since = await group.still();
				if (since === 'same') return group;
				// Closed to them now: nothing of it. Moved on while they waited (an answer, a new event),
				// or the index could not say: what was read is not to be relied on, which the page says
				// rather than dropping it.
				return since === 'closed' ? NONE : UNREAD;
			} catch {
				// Whether they may still read it could not be told, so nothing of it is shown.
				return UNREAD;
			}
		})
	);
	return {
		events: found.flatMap((group) => group.events),
		cutOff: found.some((group) => group.cutOff),
		unread: found.some((group) => group.unread)
	};
}
