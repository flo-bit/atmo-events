// A member's view of a members-only event, and their RSVP to it: a community.lexicon.calendar.rsvp
// written with their own session into their repo in the group's calendar space, as a guest answers
// a private event, never into their public repo, which would publish the event's address and who
// is going. The server picks the space, the key (the member's own answer's, as the page showed it
// and atmo.garden may have given it, once read back as theirs to the event, else the event's) and
// the subject (the event's URI and CID, read with the member's own access, which also proves the
// host lets them see it).
import { isGroupsError, isRefusal, type GroupAt, type SpaceReader } from '@atmo-dev/groups';
import { createSpaceRepo } from '@atmo-dev/groups/space';
import { buildAttendee, type AttendeeInfo, type FlatEventRecord } from '#lib/contrail.js';
import { namePeople } from '#lib/private-events/server/events.js';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import { RSVP_COLLECTION, type RsvpStatus } from '#lib/private-events/ids.js';
import { holdsGuestGrant } from '#lib/private-events/scopes.js';
import { calendarSpaceUri, membersOnlyEventUri } from '../calendar';
import {
	answerOf,
	isKeptOut,
	isUngranted,
	readCalendarPrivacy,
	readMembersOnlyEvent,
	readEventAnswers,
	readOwnAnswers,
	type CalendarPrivacy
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

/** A write their own server did not take, in the page's words: an outage is worth trying again;
 *  a sign-in that no longer holds the permission is theirs to allow again; anything else, refused. */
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

/** The members going and interested, named from what atmo's index already holds and their own
 *  handles, so the index never learns who answered a members-only event. */
async function attendeesOf(answers: Map<string, RsvpStatus>): Promise<MembersOnlyAttendees> {
	const shown = [...answers].filter(
		(entry): entry is [string, 'going' | 'interested'] => entry[1] !== 'notgoing'
	);
	if (shown.length === 0) return NO_ATTENDEES;
	const people = await namePeople(
		shown.map(([did]) => did),
		{ indexedOnly: true }
	);
	const going: AttendeeInfo[] = [];
	const interested: AttendeeInfo[] = [];
	for (const [did, status] of shown) {
		const attendee = buildAttendee(did, status, [people.get(did) ?? { did }]);
		(status === 'going' ? going : interested).push(attendee);
	}
	return { going, interested, goingCount: going.length, interestedCount: interested.length };
}

/** Null when the member may not see it, or it is not there, alike. Every member's answer is read
 *  from their own repo in the calendar, with this member's own access. */
export async function readMembersOnlyEventPage(
	caller: CallerSession,
	group: GroupAt,
	rkey: string
): Promise<MembersOnlyEventPage | null> {
	const reader = groups().person(caller).reader(group);
	const space = calendarSpaceUri(group.did);
	const event = await readMembersOnlyEvent(reader, group.did, rkey, space);
	if (!event) return null;
	const [own, privacy, answers] = await Promise.all([
		// Their own, read once, for their RSVP and the roster alike: undefined when unread.
		readOwnAnswers(reader, group.did, caller.did, space).then(
			(found) => found.byEvent.get(rkey)?.[0] ?? null,
			(e) => {
				if (!isKeptOut(e)) console.info(`[groups] an RSVP unread: ${errorKind(e)}`);
				return undefined;
			}
		),
		readCalendarPrivacy(reader, group.did, space),
		// Everyone else's. Theirs is read above even when the authority's list of writers does not
		// have them yet, as just after their first answer.
		readEventAnswers(reader, group.did, rkey, space, { except: caller.did })
	]);
	if (own) answers.byMember.set(caller.did, own.status);
	return {
		event,
		viewerStatus: own?.status ?? null,
		viewerKey: own?.key ?? null,
		privacy,
		attendees: await attendeesOf(answers.byMember),
		answersPartial: answers.partial || own === undefined
	};
}

/** The key their answer goes under: `answer`, the key of their own answer the page showed, once
 *  read back as their answer to the event `rkey`, so they keep one answer, which both apps read as
 *  theirs; else the event's, as atmo writes it. A page that showed none while another app had one
 *  writes a second, and readers take the newest. */
async function answerKey(
	reader: SpaceReader,
	groupDid: string,
	memberDid: string,
	space: string,
	rkey: string,
	answer: string | null | undefined
): Promise<string> {
	if (!answer || answer === rkey) return rkey;
	const found = await reader.get({
		space,
		repo: memberDid,
		collection: RSVP_COLLECTION,
		rkey: answer
	});
	return found && answerOf(groupDid, space, found.value) === rkey ? answer : rkey;
}

/** `cid` is the event's as the page showed it, so no one answers a version they never saw. */
export async function putMembersOnlyRsvp(
	caller: CallerSession,
	groupDid: string,
	input: { rkey: string; status: RsvpStatus; cid: string | null; answer?: string | null }
): Promise<void> {
	if (!holdsGuestGrant(caller.scope)) throw new RsvpRefused('no-grant');
	const group = await pinnedGroup(groupDid).catch((e) => {
		console.error(`[groups] the group unread for an RSVP: ${errorKind(e)}`);
		throw new RsvpRefused('unchecked');
	});
	const space = calendarSpaceUri(groupDid);
	// At a host this site does not ask: there is no event there for it to answer.
	if (!group) throw new RsvpRefused('no-event');
	const reader = groups().person(caller).reader(group);
	const event = await readMembersOnlyEvent(reader, groupDid, input.rkey, space).catch((e) => {
		if (isUngranted(e)) throw new RsvpRefused('no-grant');
		if (isGroupsError(e, 'not-a-group-host')) throw new RsvpRefused('no-event');
		console.error(`[groups] a members-only event unread for an RSVP: ${errorKind(e)}`);
		throw new RsvpRefused('unchecked');
	});
	if (!event?.cid) throw new RsvpRefused('no-event');
	if (input.cid !== event.cid) throw new RsvpRefused('changed');
	// And the calendar's policy as published now: an answer goes in only while the calendar is for
	// its members alone, since it says who is going to what to whoever may read it.
	const [key, privacy] = await Promise.all([
		answerKey(reader, groupDid, caller.did, space, input.rkey, input.answer).catch((e) => {
			if (isUngranted(e)) throw new RsvpRefused('no-grant');
			console.error(`[groups] a member's answer unread for an RSVP: ${errorKind(e)}`);
			throw new RsvpRefused('unchecked');
		}),
		readCalendarPrivacy(reader, groupDid, space)
	]);
	if (privacy === 'public') throw new RsvpRefused('not-private');
	if (privacy !== 'private') throw new RsvpRefused('unchecked');
	try {
		await createSpaceRepo(caller).put(space, RSVP_COLLECTION, key, {
			$type: RSVP_COLLECTION,
			status: `${RSVP_COLLECTION}#${input.status}`,
			subject: { uri: membersOnlyEventUri(groupDid, input.rkey, space), cid: event.cid },
			createdAt: new Date().toISOString()
		});
	} catch (e) {
		console.error(`[groups] a members-only RSVP not saved: ${errorKind(e)}`);
		throw writeRefused(e);
	}
}

/** Takes back every answer of theirs to the event, whichever app wrote it, so none is left to read
 *  as theirs; with none found, nothing, so a record of another app's under the event's key stays. */
export async function deleteMembersOnlyRsvp(
	caller: CallerSession,
	groupDid: string,
	rkey: string
): Promise<void> {
	if (!holdsGuestGrant(caller.scope)) throw new RsvpRefused('no-grant');
	const group = await pinnedGroup(groupDid).catch((e) => {
		console.error(`[groups] the group unread to take back an RSVP: ${errorKind(e)}`);
		throw new RsvpRefused('unchecked');
	});
	// At a host this site does not ask: nothing of theirs was written there from here.
	if (!group) return;
	const space = calendarSpaceUri(groupDid);
	// Their answers to the event as read: only those are taken back. Kept out, which their own
	// answers cannot be read past, the one under the event's key, as atmo writes it.
	const keys = await readOwnAnswers(
		groups().person(caller).reader(group),
		groupDid,
		caller.did,
		space
	)
		.then((found) => {
			// Past the most read, an answer of theirs may be among those left, and would stay.
			if (found.cutOff) throw new RsvpRefused('unchecked');
			return (found.byEvent.get(rkey) ?? []).map((answer) => answer.key);
		})
		.catch((e) => {
			if (e instanceof RsvpRefused) throw e;
			if (isUngranted(e)) throw new RsvpRefused('no-grant');
			// Taken out of the group, or it is gone: their own repo still takes the delete.
			if (isKeptOut(e)) return [rkey];
			console.error(`[groups] a member's answers unread to take one back: ${errorKind(e)}`);
			throw new RsvpRefused('unchecked');
		});
	for (const key of keys) {
		try {
			await createSpaceRepo(caller).delete(space, RSVP_COLLECTION, key);
		} catch (e) {
			if (isRefusal(e, 'record-not-found')) continue;
			console.error(`[groups] a members-only RSVP not deleted: ${errorKind(e)}`);
			throw writeRefused(e);
		}
	}
}
