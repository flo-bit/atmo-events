// A member's view of a members-only event, and their RSVP to it: a community.lexicon.calendar.rsvp
// written with their own session into their repo in the group's calendar space, as a guest answers
// a private event, never into their public repo, which would publish the event's address and who
// is going. The event is the group's own, or one a member wrote in their own repo there (as
// atmo.garden lets any member), named by its author and key. The server picks the space, the key
// (their answer's own, found by what it answers, whichever app made it; for a new answer a fresh
// TID, as atmo.garden gives each) and the subject (the event's URI and CID, read with the member's
// own access, which also proves the host lets them see it, and for a member's event only from a
// repo the calendar's authority lists as a writer).
import * as TID from '@atcute/tid';
import {
	isGroupsError,
	isRefusal,
	type GroupAt,
	type SpaceReader,
	type SpaceWriter
} from '@atmo-dev/groups';
import { createSpaceRepo } from '@atmo-dev/groups/space';
import { buildAttendee, type AttendeeInfo, type FlatEventRecord } from '#lib/contrail.js';
import { namePeople, type Person } from '#lib/private-events/server/events.js';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import { RSVP_COLLECTION, type RsvpStatus } from '#lib/private-events/ids.js';
import { holdsGuestGrant } from '#lib/private-events/scopes.js';
import { calendarSpaceUri, membersOnlyEventUri } from '../calendar';
import {
	isKeptOut,
	isUngranted,
	readCalendarPrivacy,
	readMembersOnlyEvent,
	readEventAnswers,
	readListedEventAnswers,
	readOwnAnswers,
	readOwnAnswersAtTheirServer,
	readWriters,
	writesThere,
	type CalendarPrivacy,
	type OwnAnswers
} from './calendar-read';
import { resolveGroup } from './group';
import { groups } from './groups';
import { errorKind } from './xrpc';

const REFUSALS = {
	'no-grant':
		"atmo doesn't have your permission to RSVP to members-only events yet, so nothing changed.",
	'no-event': "This event isn't there for you anymore, so nothing was saved.",
	changed: 'This event changed since you opened it. Reload to see the latest, then RSVP again.',
	unchecked: "Your RSVP couldn't be saved just now. Try again shortly.",
	'not-private':
		"This event's calendar isn't members-only anymore, so atmo won't save your RSVP there.",
	refused: "Your server didn't take the change, so nothing changed."
} as const;

/** In words a page can show; a server's own message is never kept. */
export class RsvpRefused extends Error {
	constructor(readonly reason: keyof typeof REFUSALS) {
		super(REFUSALS[reason]);
		this.name = 'RsvpRefused';
	}
}

/** A write their own server did not take, or a read of their own records there, in the page's
 *  words: an outage is worth trying again; a sign-in that no longer holds the permission is theirs
 *  to allow again; anything else, refused. */
function writeRefused(e: unknown): RsvpRefused {
	if (isUngranted(e) || isGroupsError(e, 'reauthorize')) return new RsvpRefused('no-grant');
	if (isGroupsError(e, 'unavailable') || !isGroupsError(e)) return new RsvpRefused('unchecked');
	return new RsvpRefused('refused');
}

/** The group at its host, when that is a group host this site asks; null at any other, where it
 *  has no event for anyone here. */
export async function pinnedGroup(groupDid: string): Promise<GroupAt | null> {
	const group = await resolveGroup(groupDid);
	const origin = group ? groups().allowedOrigin(group.pds) : null;
	return origin ? { did: groupDid, origin } : null;
}

export interface MembersOnlyAttendees {
	going: AttendeeInfo[];
	interested: AttendeeInfo[];
	goingCount: number;
	interestedCount: number;
}

export const NO_ATTENDEES: MembersOnlyAttendees = {
	going: [],
	interested: [],
	goingCount: 0,
	interestedCount: 0
};

export interface MembersOnlyEventPage {
	event: FlatEventRecord;
	/** Who posted it, for a member's event; null for the group's own. */
	host: Person | null;
	viewerStatus: RsvpStatus | null;
	/** The key of their own answer, which a save keeps. */
	viewerKey: string | null;
	/** Whether its calendar is still for members alone, as read now. */
	privacy: CalendarPrivacy;
	/** Who is going and interested, for members: each member's answer sits in their own repo. */
	attendees: MembersOnlyAttendees;
	/** Some answers could not be read, so there may be more than these. */
	answersPartial: boolean;
}

/** The members going and interested, and the member who posted it (`host`), named from what atmo's
 *  index already holds and their own handles, so the index never learns who answered a
 *  members-only event, or who posted one. */
async function attendeesOf(
	answers: Map<string, RsvpStatus>,
	host: string | null
): Promise<{ attendees: MembersOnlyAttendees; host: Person | null }> {
	const shown = [...answers].filter(
		(entry): entry is [string, 'going' | 'interested'] => entry[1] !== 'notgoing'
	);
	if (shown.length === 0 && !host) return { attendees: NO_ATTENDEES, host: null };
	const people = await namePeople([...shown.map(([did]) => did), ...(host ? [host] : [])], {
		indexedOnly: true
	});
	const going: AttendeeInfo[] = [];
	const interested: AttendeeInfo[] = [];
	for (const [did, status] of shown) {
		const attendee = buildAttendee(did, status, [people.get(did) ?? { did }]);
		(status === 'going' ? going : interested).push(attendee);
	}
	return {
		attendees: shown.length
			? { going, interested, goingCount: going.length, interestedCount: interested.length }
			: NO_ATTENDEES,
		host: host ? (people.get(host) ?? { did: host }) : null
	};
}

/** The calendar's writers, for an event `author` posted: null when it is the group's own, which
 *  needs no list; else the list, once it says they write there. Throws `NotThere` when the reader
 *  is kept out or the list does not have them, as a page answers an event that is not there. */
async function authorWriters(
	reader: SpaceReader,
	groupDid: string,
	space: string,
	author: string
): Promise<SpaceWriter[] | null> {
	if (author === groupDid) return null;
	const writers = await readWriters(reader, space);
	if (!writers || !writesThere(writers, author)) throw new NotThere();
	return writers;
}

class NotThere extends Error {
	constructor() {
		super('not there');
		this.name = 'NotThere';
	}
}

/** Null when the member may not see it, or it is not there, alike: for a member's event, also
 *  when the calendar's authority does not list `author` as a writer there, before their repo is
 *  asked anything. The event is read from its author's repo in the calendar, and the other
 *  members' answers from the host's listing of it (or from each member's repo, without one), all
 *  with this member's own access. */
export async function readMembersOnlyEventPage(
	caller: CallerSession,
	group: GroupAt,
	rkey: string,
	author = group.did
): Promise<MembersOnlyEventPage | null> {
	const reader = groups().person(caller).reader(group);
	const space = calendarSpaceUri(group.did);
	let writers: SpaceWriter[] | null;
	try {
		writers = await authorWriters(reader, group.did, space, author);
	} catch (e) {
		if (e instanceof NotThere) return null;
		throw e;
	}
	const event = await readMembersOnlyEvent(reader, group.did, rkey, space, author);
	if (!event) return null;
	const [own, privacy, answers] = await Promise.all([
		// Their own, read once, for their RSVP and the roster alike: undefined when unread.
		readOwnAnswers(reader, caller.did, space).then(
			(found) => found.byEventUri.get(event.uri)?.[0] ?? null,
			(e) => {
				if (!isKeptOut(e)) console.info(`[groups] an RSVP unread: ${errorKind(e)}`);
				return undefined;
			}
		),
		readCalendarPrivacy(reader, group.did, space),
		// Everyone else's, from the host's listing of the calendar; where that is not to be had,
		// from each writer's repo. Theirs is read above either way, so it shows before the host's
		// index or the authority's list of writers has it, as just after their first answer. The
		// list read for the author serves.
		readListedEventAnswers(caller, group, space, { event: event.uri, except: caller.did }).then(
			(listed) =>
				listed ??
				readEventAnswers(reader, group.did, space, {
					event: event.uri,
					except: caller.did,
					...(writers ? { writers: Promise.resolve(writers) } : {})
				})
		)
	]);
	if (own) answers.byMember.set(caller.did, own.status);
	const named = await attendeesOf(answers.byMember, author === group.did ? null : author);
	return {
		event,
		host: named.host,
		viewerStatus: own?.status ?? null,
		viewerKey: own?.key ?? null,
		privacy,
		attendees: named.attendees,
		answersPartial: answers.partial || own === undefined
	};
}

/** `cid` is the event's as the page showed it, so no one answers a version they never saw. `author`
 *  is who posted it, the group by default. The subject is the event's space address and CID, as
 *  atmo.garden writes it, so each app counts the other's answers. Their answer to the event, as read
 *  now by what it answers, is changed under its own key, whichever app made it; with none, a new
 *  one goes under a fresh TID, as atmo.garden makes one. Their other records naming the event are
 *  then deleted, so it is their one answer there. Gives the key it went under. */
export async function putMembersOnlyRsvp(
	caller: CallerSession,
	groupDid: string,
	input: {
		rkey: string;
		author?: string;
		status: RsvpStatus;
		cid: string | null;
	}
): Promise<string> {
	const author = input.author ?? groupDid;
	if (!holdsGuestGrant(caller.scope)) throw new RsvpRefused('no-grant');
	const group = await pinnedGroup(groupDid).catch((e) => {
		console.error(`[groups] the group unread for an RSVP: ${errorKind(e)}`);
		throw new RsvpRefused('unchecked');
	});
	const space = calendarSpaceUri(groupDid);
	// At a host this site does not ask: there is no event there for it to answer.
	if (!group) throw new RsvpRefused('no-event');
	const reader = groups().person(caller).reader(group);
	const unread = (e: unknown): never => {
		if (e instanceof NotThere) throw new RsvpRefused('no-event');
		if (isUngranted(e)) throw new RsvpRefused('no-grant');
		if (isGroupsError(e, 'not-a-group-host')) throw new RsvpRefused('no-event');
		console.error(`[groups] a members-only event unread for an RSVP: ${errorKind(e)}`);
		throw new RsvpRefused('unchecked');
	};
	await authorWriters(reader, groupDid, space, author).catch(unread);
	const event = await readMembersOnlyEvent(reader, groupDid, input.rkey, space, author).catch(
		unread
	);
	if (!event?.cid) throw new RsvpRefused('no-event');
	if (input.cid !== event.cid) throw new RsvpRefused('changed');
	const eventUri = membersOnlyEventUri(groupDid, input.rkey, space, author);
	// Their answers as read now, for the one to change; and the calendar's policy as published now:
	// an answer goes in only while the calendar is for its members alone, since it says who is going
	// to what to whoever may read it.
	const [own, privacy] = await Promise.all([
		readOwnAnswers(reader, caller.did, space).catch((e) => {
			if (isUngranted(e)) throw new RsvpRefused('no-grant');
			console.error(`[groups] a member's answers unread for an RSVP: ${errorKind(e)}`);
			throw new RsvpRefused('unchecked');
		}),
		readCalendarPrivacy(reader, groupDid, space)
	]);
	if (privacy === 'public') throw new RsvpRefused('not-private');
	if (privacy !== 'private') throw new RsvpRefused('unchecked');
	// Past the most read, theirs may be among those left, and a new one would be a second answer.
	if (own.cutOff) throw new RsvpRefused('unchecked');
	const theirs = own.byEventUri.get(eventUri)?.[0];
	const key = theirs?.key ?? TID.now();
	const repo = createSpaceRepo(caller);
	try {
		const record = {
			$type: RSVP_COLLECTION,
			status: `${RSVP_COLLECTION}#${input.status}`,
			subject: { uri: eventUri, cid: event.cid },
			createdAt: new Date().toISOString()
		};
		if (theirs) await repo.put(space, RSVP_COLLECTION, key, record);
		else await repo.create(space, RSVP_COLLECTION, record, key);
	} catch (e) {
		console.error(`[groups] a members-only RSVP not saved: ${errorKind(e)}`);
		throw writeRefused(e);
	}
	// Any other of theirs to the event goes: one another app left, one dated later than now that
	// would still be taken for their newest, one two saves at once made. The answer is saved by
	// now, so one not deleted is only logged, and goes with their next save or Remove.
	for (const other of own.keysByEventUri.get(eventUri) ?? []) {
		if (other === key) continue;
		await repo.delete(space, RSVP_COLLECTION, other).catch((e: unknown) => {
			if (isRefusal(e, 'record-not-found')) return;
			console.error(`[groups] another members-only RSVP to the event not deleted: ${errorKind(e)}`);
		});
	}
	return key;
}

/** Their answers in the calendar, to take one back: read as any read of the calendar is, with a
 *  credential from its host; kept out of it, as once taken out of the group or when the calendar
 *  or the group is gone, or with no group host to ask (`group` null: the group not found, or at a
 *  host this site does not ask), read from their own server with their own sign-in, which asks no
 *  host. Unread there too, refused, so nothing is deleted that was not read as theirs to the event. */
async function answersToTakeBack(
	caller: CallerSession,
	group: GroupAt | null,
	space: string
): Promise<OwnAnswers> {
	if (group) {
		try {
			return await readOwnAnswers(groups().person(caller).reader(group), caller.did, space);
		} catch (e) {
			if (isUngranted(e)) throw new RsvpRefused('no-grant');
			if (!isKeptOut(e)) {
				console.error(`[groups] a member's answers unread to take one back: ${errorKind(e)}`);
				throw new RsvpRefused('unchecked');
			}
		}
	}
	try {
		return await readOwnAnswersAtTheirServer(caller, space);
	} catch (e) {
		console.error(`[groups] a member's answers unread at their own server: ${errorKind(e)}`);
		throw writeRefused(e);
	}
}

/** Takes back every answer of theirs to the event (by `author`, the group by default), whichever
 *  app wrote it and under whatever key, so none is left to read as theirs: every record of theirs
 *  there that names the event, even one this site would not count (a status it does not know, a
 *  malformed CID), which another app may. With none found, nothing, so a record of another app's
 *  under the event's key stays. */
export async function deleteMembersOnlyRsvp(
	caller: CallerSession,
	groupDid: string,
	rkey: string,
	author = groupDid
): Promise<void> {
	if (!holdsGuestGrant(caller.scope)) throw new RsvpRefused('no-grant');
	const group = await pinnedGroup(groupDid).catch((e) => {
		console.error(`[groups] the group unread to take back an RSVP: ${errorKind(e)}`);
		throw new RsvpRefused('unchecked');
	});
	const space = calendarSpaceUri(groupDid);
	const eventUri = membersOnlyEventUri(groupDid, rkey, space, author);
	// Their answers are on their own server wherever the group is, or whether it is found at all.
	const found = await answersToTakeBack(caller, group, space);
	// Past the most read, an answer of theirs may be among those left, and would stay.
	if (found.cutOff) throw new RsvpRefused('unchecked');
	for (const key of found.keysByEventUri.get(eventUri) ?? []) {
		try {
			await createSpaceRepo(caller).delete(space, RSVP_COLLECTION, key);
		} catch (e) {
			if (isRefusal(e, 'record-not-found')) continue;
			console.error(`[groups] a members-only RSVP not deleted: ${errorKind(e)}`);
			throw writeRefused(e);
		}
	}
}
