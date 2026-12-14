// A member's view of a members-only event, and their RSVP to it: a community.lexicon.calendar.rsvp
// written with their own session into their repo in the group's calendar space, as a guest answers
// a private event, never into their public repo, which would publish the event's address and who
// is going. The event is the group's own, or one a member wrote in their own repo there (as
// atmo.garden lets any member), named by its author and key. The server picks the space, the key
// (their existing answer's, else a fresh TID) and the subject (the event's URI and CID, read with
// the member's own access, which also proves the host lets them see it, and for a member's event
// only from a repo the calendar's authority lists as a writer).
import * as TID from '@atcute/tid';
import {
	isGroupsError,
	isRefusal,
	type GroupAt,
	type SpaceReader,
	type SpaceWriter
} from '@atmo-dev/groups';
import { createSpaceRepo, recordCid, type SpaceRepo } from '@atmo-dev/groups/space';
import { buildAttendee, type AttendeeInfo, type FlatEventRecord } from '#lib/contrail.js';
import { namePeople, type Person } from '#lib/private-events/server/events.js';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import { RSVP_COLLECTION, type RsvpStatus } from '#lib/private-events/ids.js';
import { holdsGuestGrant } from '#lib/private-events/scopes.js';
import { calendarSpaceUri, membersOnlyEventUri } from '../calendar';
import {
	answeredEventUri,
	isKeptOut,
	isUngranted,
	readCalendarPrivacy,
	readMembersOnlyEvent,
	readEventAnswers,
	readListedEventAnswers,
	readOwnAnswers,
	readOwnAnswersAtTheirServer,
	readWriters,
	OWN_ANSWERS_LIMIT,
	writesThere,
	type CalendarPrivacy,
	type OwnRecord
} from './calendar-read';
import { resolveGroup } from './group';
import { groups } from './groups';
import { errorKind, isLinkBroken, XrpcError } from './xrpc';

const REFUSALS = {
	'no-grant':
		"atmo doesn't have your permission to RSVP to members-only events yet, so nothing changed.",
	'no-event': "This event isn't there for you anymore, so nothing was saved.",
	changed: 'This event changed since you opened it, so nothing was saved. It now shows the latest.',
	'answer-changed':
		'Your RSVP was changed somewhere else since this page loaded, so nothing changed. It now shows as it is.',
	unchecked: "Your RSVP couldn't be saved just now. Try again shortly.",
	'not-private':
		"This event's calendar isn't members-only anymore, so atmo won't save your RSVP there.",
	refused: "Your server didn't take the change, so nothing changed.",
	'partly-removed':
		'Only part of your RSVP was removed, so it may still show. Try again to remove the rest.',
	'other-account':
		"You're signed in as another account now, so nothing changed. The page now shows that account's RSVP.",
	'not-cleaned':
		'Your RSVP was saved, but another of yours to this event could not be removed, and may show instead. Remove it, then RSVP again.',
	full: `You have ${OWN_ANSWERS_LIMIT.toLocaleString('en')} RSVPs in this group's calendar, the most atmo reads, so it won't add another. Remove one of them first.`,
	'over-limit': `You have more than ${OWN_ANSWERS_LIMIT.toLocaleString('en')} RSVPs in this group's calendar, more than atmo reads, so nothing changed. Remove some of them in another app first.`
} as const;

/** In words a page can show; a server's own message is never kept. */
export class RsvpRefused extends Error {
	constructor(readonly reason: keyof typeof REFUSALS) {
		super(REFUSALS[reason]);
		this.name = 'RsvpRefused';
	}
}

/** A failed write or read at their own server, in the page's words: a lost permission, a plain
 *  refusal, or else something worth trying again, such as an outage or a listing not read whole. */
function writeRefused(e: unknown): RsvpRefused {
	if (isUngranted(e) || isGroupsError(e, 'reauthorize') || isLinkBroken(e))
		return new RsvpRefused('no-grant');
	if (e instanceof XrpcError) {
		if (e.error === 'ScopeMissing' || e.error === 'ScopeMissingError')
			return new RsvpRefused('no-grant');
		if (e.status === 429 || e.status >= 500 || !e.error) return new RsvpRefused('unchecked');
		return new RsvpRefused('refused');
	}
	if (isGroupsError(e, 'unavailable') || !isGroupsError(e)) return new RsvpRefused('unchecked');
	return new RsvpRefused('refused');
}

/** Their record as it is now, against `seen` from the listing. Space writes take no swap CID
 *  (PDS 0.4.600), so this re-read is the check, and a change right after it still goes through. */
async function standing(
	repo: SpaceRepo,
	space: string,
	eventUri: string,
	seen: OwnRecord
): Promise<'same' | 'gone' | 'elsewhere' | 'changed'> {
	const now = await repo.get(space, RSVP_COLLECTION, seen.key);
	if (!now) return 'gone';
	// The package reads a missing value as an empty one, which would name no event.
	if ((await recordCid(now.value).catch(() => null)) !== now.cid) {
		throw new Error('their record was read back unlike its CID');
	}
	if (answeredEventUri(space, now.value.subject) !== eventUri) return 'elsewhere';
	return now.cid === seen.cid ? 'same' : 'changed';
}

/** Only the record not there: the package reads RepoNotFound and BlobNotFound the same way. */
const isGone = (e: unknown) => isRefusal(e, 'record-not-found') && e.error === 'RecordNotFound';

/** Refused when another tab has signed in as someone else since the page loaded. */
export function forTheViewer(caller: CallerSession, viewerDid: string): void {
	if (caller.did !== viewerDid) throw new RsvpRefused('other-account');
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
	const [ownRead, privacy, answers] = await Promise.all([
		// Their own, read once, for their RSVP and the roster alike: undefined when unread.
		readOwnAnswers(reader, caller.did, space).then(
			(found) => ({ answer: found.byEventUri.get(event.uri)?.[0] ?? null, cutOff: found.cutOff }),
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
	const own = ownRead?.answer;
	if (own) answers.byMember.set(caller.did, own.status);
	const named = await attendeesOf(answers.byMember, author === group.did ? null : author);
	return {
		event,
		host: named.host,
		viewerStatus: own?.status ?? null,
		viewerKey: own?.key ?? null,
		privacy,
		attendees: named.attendees,
		answersPartial: answers.partial || !ownRead || ownRead.cutOff
	};
}

/** `cid` is the event's as the page showed it, so no one answers a version they never saw. `author`
 *  is who posted it, the group by default. The subject is the event's space address and CID, as
 *  atmo.garden writes it, so each app counts the other's answers. Updates their answer under its
 *  own key, or makes one under a fresh TID, then deletes their other answers to the event. Gives
 *  the key it went under. */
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
	// An answer goes in only while the calendar is for its members alone, since it says who is
	// going to what to whoever may read it.
	const [own, privacy] = await Promise.all([
		readOwnAnswersAtTheirServer(caller, space).catch((e: unknown) => {
			console.error(`[groups] a member's answers unread for an RSVP: ${errorKind(e)}`);
			const refused = writeRefused(e);
			throw refused.reason === 'no-grant' ? refused : new RsvpRefused('unchecked');
		}),
		readCalendarPrivacy(reader, groupDid, space)
	]);
	if (privacy === 'public') throw new RsvpRefused('not-private');
	if (privacy !== 'private') throw new RsvpRefused('unchecked');
	// Their answer may be among the unread ones.
	if (own.cutOff) throw new RsvpRefused('over-limit');
	const theirs = own.byEventUri.get(eventUri)?.[0];
	// Past the limit, every later save and Remove would be refused.
	if (!theirs && own.total >= OWN_ANSWERS_LIMIT) throw new RsvpRefused('full');
	const key = theirs?.key ?? TID.now();
	const repo = createSpaceRepo(caller);
	const unchanged = theirs
		? await standing(repo, space, eventUri, theirs).catch((e: unknown) => {
				console.error(`[groups] a members-only RSVP unread before its save: ${errorKind(e)}`);
				throw writeRefused(e);
			})
		: 'same';
	if (unchanged !== 'same') throw new RsvpRefused('answer-changed');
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
	// One left over may show in place of the answer just saved, so the save says so.
	let left = 0;
	for (const other of own.recordsByEventUri.get(eventUri) ?? []) {
		if (other.key === key) continue;
		try {
			const now = await standing(repo, space, eventUri, other);
			if (now === 'gone' || now === 'elsewhere') continue;
			if (now === 'changed') {
				console.error('[groups] another members-only RSVP to the event changed, not deleted');
				left++;
				continue;
			}
			await repo.delete(space, RSVP_COLLECTION, other.key);
		} catch (e) {
			if (isGone(e)) continue;
			console.error(`[groups] another members-only RSVP to the event not deleted: ${errorKind(e)}`);
			left++;
		}
	}
	if (left > 0) throw new RsvpRefused('not-cleaned');
	return key;
}

/** Takes back every record of theirs naming the event (by `author`, the group by default), under
 *  any key and from any app, even one this site would not count. Read from their own server, so it
 *  works after the host keeps them out or the calendar is gone. */
export async function deleteMembersOnlyRsvp(
	caller: CallerSession,
	groupDid: string,
	rkey: string,
	author = groupDid
): Promise<void> {
	if (!holdsGuestGrant(caller.scope)) throw new RsvpRefused('no-grant');
	const space = calendarSpaceUri(groupDid);
	const eventUri = membersOnlyEventUri(groupDid, rkey, space, author);
	const found = await readOwnAnswersAtTheirServer(caller, space).catch((e: unknown) => {
		console.error(`[groups] a member's answers unread at their own server: ${errorKind(e)}`);
		throw writeRefused(e);
	});
	// An unread answer of theirs would stay.
	if (found.cutOff) throw new RsvpRefused('over-limit');
	const repo = createSpaceRepo(caller);
	let removed = 0;
	const stopped = (refusal: RsvpRefused) =>
		removed > 0 ? new RsvpRefused('partly-removed') : refusal;
	for (const seen of found.recordsByEventUri.get(eventUri) ?? []) {
		try {
			const now = await standing(repo, space, eventUri, seen);
			if (now === 'gone' || now === 'elsewhere') continue;
			if (now === 'changed') throw stopped(new RsvpRefused('answer-changed'));
			await repo.delete(space, RSVP_COLLECTION, seen.key);
			removed++;
		} catch (e) {
			if (e instanceof RsvpRefused) throw e;
			if (isGone(e)) continue;
			console.error(`[groups] a members-only RSVP not deleted: ${errorKind(e)}`);
			throw stopped(writeRefused(e));
		}
	}
}
